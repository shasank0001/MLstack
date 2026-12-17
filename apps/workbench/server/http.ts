import { History, conflict, type Project } from './history.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveEvidenceProvenance, resolveJobKind, type MetricPoint } from '@mlstack/contracts';
import {
  alive,
  type Job,
  detectAvailableGpuIds,
  finalPrimaryMetric,
  metricPoints,
  metricsJsonlPath,
  metricsPath,
  readCaptureManifest,
  readLiveMetrics,
  Store,
  validatePersistedAutonomousStudyConfig,
  validateRelativeWorktreePath,
  type Run,
  type Study,
} from '@mlstack/engine';
import {
  buildReportData,
  type AggregationPoint,
  type ExperimentResult,
} from '@mlstack/evaluate';
import {
  buildDecisionReportPreview,
  buildStudyStatePacket,
  type AgentAdapter,
  type AgentPermissionMode,
  type AgentTurnEvent,
  type AutoModeEvent,
  type StudyStatePacket,
} from '@mlstack/autonomy';
import {
  workbenchBindAddress,
  opAdoptBaseline,
  opInit,
  opCancelRun,
  opCompareRuns,
  opCreateStudy,
  opListEvents,
  opListRuns,
  opListStudies,
  opPauseStudy,
  opReconcile,
  opResumeStudy,
  opRunDiff,
  opRunLogs,
  opRunTree,
  opShowRun,
  opShowStudy,
  opStatus,
  opSteerStudy,
  opStopStudy,
  opStudyReadiness,
  opStudyStep,
} from '@mlstack/cli';
import {
  AntigravityAcpAdapter,
  discoverAntigravityAcpBinary,
  type AcpSessionConfigSummary,
} from '../../../integrations/agents/antigravity/index.js';
import { ApprovalBindingStore } from './approvals.js';
import { AutoModeController } from './auto-mode-controller.js';
import { MockAntigravityAcpAdapter, MOCK_ACP_SESSION_CONFIG } from './mock-acp.js';
import {
  sanitizeAutoModeEvent,
  sanitizeBrowserText,
  createUiEventStream,
  sanitizeInteractiveTurnResult,
  sanitizePublicFailureMessage,
} from './sanitize.js';

function parseOptionalAgentConfigId(raw: unknown, field: 'model' | 'effort'): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error(`Invalid ${field}: must be a string`), { statusCode: 400 });
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^[A-Za-z0-9._:/-]{1,80}$/.test(trimmed)) {
    throw Object.assign(new Error(`Invalid ${field} identifier`), { statusCode: 400 });
  }
  return trimmed;
}

export interface WorkbenchServerOptions {
  projectRoot: string;
  host?: string;
  port?: number;
  /** Force offline mock ACP mode (zero live provider calls). */
  mockAcp?: boolean;
  /** Optional explicit AgentAdapter override (primarily for tests). */
  adapter?: AgentAdapter;
  /** Optional explicit path to the built static web directory (defaults to apps/workbench/dist/web). */
  staticDir?: string;
  /** SSE SQLite WAL polling interval in ms (default 250ms). */
  ssePollIntervalMs?: number;
  /** Optional TTL in ms for server-prepared human approval bindings (default 10 minutes). */
  approvalTtlMs?: number;
  /** Optional per-turn interactive chat timeout in seconds (default 120s). */
  chatTurnTimeoutSec?: number;
}

export interface WorkbenchServerHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  token: string;
  acpMode: 'antigravity' | 'mock';
  acpDetail: string;
  storageWarning?: string;
  close: () => Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

function defaultStaticDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Compiled path: <repoRoot>/dist/apps/workbench/server/http.js -> <repoRoot>/apps/workbench/dist/web
  const fromDist = resolve(here, '../../../../apps/workbench/dist/web');
  if (existsSync(fromDist)) return fromDist;
  // Fallback when invoked from source tree
  return resolve(here, '../dist/web');
}

function isAllowedHostHeader(req: IncomingMessage): boolean {
  // Node's normalized headers silently discard duplicate Host fields.
  const hosts = req.headersDistinct.host;
  if (hosts?.length !== 1) return false;
  const match = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?$/i.exec(hosts[0]!);
  return !!match && (match[1] === undefined || (Number(match[1]) > 0 && Number(match[1]) <= 65535));
}

function tokensMatch(expected: string, actual: string | undefined): boolean {
  if (!actual) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body exceeds 1 MiB limit'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('Request body must be a JSON object'), { statusCode: 400 });
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Error && 'statusCode' in err) throw err;
    throw Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 });
  }
}

function resolveAdapter(options: WorkbenchServerOptions): {
  adapter: AgentAdapter | null;
  acpMode: 'antigravity' | 'mock';
  acpDetail: string;
} {
  if (options.adapter) {
    return {
      adapter: options.adapter,
      acpMode: options.mockAcp ? 'mock' : 'antigravity',
      acpDetail: `Custom adapter (${options.adapter.name})`,
    };
  }
  if (options.mockAcp) {
    return {
      adapter: new MockAntigravityAcpAdapter({ delayMs: 75 }),
      acpMode: 'mock',
      acpDetail: 'Offline mock ACP mode (--mock-acp)',
    };
  }
  try {
    const found = discoverAntigravityAcpBinary();
    return {
      adapter: new AntigravityAcpAdapter({ executablePath: found.executable, args: found.args }),
      acpMode: 'antigravity',
      acpDetail: `CLI found via ${found.source}. Each turn opens a fresh ACP session. Sign in with agy before use.`,
    };
  } catch {
    return {
      adapter: null,
      acpMode: 'antigravity',
      acpDetail: 'ACP unavailable. Install agy on PATH, sign in and restart, or explicitly launch with --mock-acp.',
    };
  }
}

function sanitizeUri(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^file:/i.test(trimmed) || trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? '';
    const clean = withoutQuery.replace(/^file:\/\//i, '');
    const name = basename(clean);
    return name ? `local://${name}` : '[local path withheld]';
  }
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return sanitizeBrowserText(parsed.toString());
  } catch {
    const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? '';
    return sanitizeBrowserText(withoutQuery);
  }
}

function projectBrowserJob(job: Job, fallbackJobKind?: ReturnType<typeof resolveJobKind>) {
  return {
    id: job.id,
    run_id: job.run_id,
    job_kind: job.job_kind ?? fallbackJobKind,
    checkpoint_ref: job.checkpoint_ref
      ? {
          run_id: job.checkpoint_ref.run_id,
          step: job.checkpoint_ref.step,
          path: basename(job.checkpoint_ref.path),
          sha256: job.checkpoint_ref.sha256,
        }
      : null,
    status: job.status,
    created_at: job.created_at,
    started_at: job.started_at,
    finished_at: job.finished_at,
    heartbeat_at: job.heartbeat_at,
    exit_code: job.exit_code,
    signal: job.signal,
    reason: job.reason ? sanitizeBrowserText(job.reason).slice(0, 240) : null,
    cancel_requested: job.cancel_requested,
    device_ids: job.device_ids ?? null,
    backend: job.backend,
    lease: job.lease ?? null,
    sandbox: job.sandbox
      ? {
          requested_mode: job.sandbox.requested_mode,
          effective_mode: job.sandbox.effective_mode,
          network_isolated: job.sandbox.network_isolated,
          cgroups_applied: job.sandbox.cgroups_applied,
          fallback_reason: job.sandbox.fallback_reason ? sanitizeBrowserText(job.sandbox.fallback_reason).slice(0, 240) : null,
        }
      : null,
    telemetry: job.telemetry ?? null,
    watchdog_trigger: job.watchdog_trigger
      ? {
          tier: job.watchdog_trigger.tier,
          code: job.watchdog_trigger.code,
          reason: sanitizeBrowserText(job.watchdog_trigger.reason).slice(0, 240),
          triggered_at: job.watchdog_trigger.triggered_at,
        }
      : null,
  };
}

function sanitizeLedgerEventPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const obj = payload as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  if (typeof obj.code === 'string') safe.code = obj.code;
  if (typeof obj.tier === 'number') safe.tier = obj.tier;
  if (typeof obj.status === 'string') safe.status = obj.status;
  if (typeof obj.sink === 'string') safe.sink = obj.sink;
  if (typeof obj.step === 'number') safe.step = obj.step;
  if (typeof obj.sha256 === 'string') safe.sha256 = obj.sha256;
  if (typeof obj.triggered_at === 'string') safe.triggered_at = obj.triggered_at;
  if (typeof obj.reason === 'string') safe.reason = sanitizeBrowserText(obj.reason).slice(0, 240);
  if (typeof obj.note === 'string') safe.note = sanitizeBrowserText(obj.note).slice(0, 240);
  if (typeof obj.error === 'string') safe.error = sanitizeBrowserText(obj.error).slice(0, 240);
  return safe;
}

function resolveStepProvenance(store: Store, run: Run): 'training_step' | 'observation_order' {
  const regexMap = run.spec.metrics_regex;
  if (!regexMap || Object.keys(regexMap).length === 0) return 'training_step';
  let hasStructured = false;
  try {
    hasStructured = existsSync(metricsJsonlPath(store, run)) || existsSync(metricsPath(store, run));
  } catch {
    hasStructured = false;
  }
  if (hasStructured) return 'training_step';
  const primaryPattern = regexMap[run.spec.metric] ?? Object.values(regexMap)[0] ?? '';
  return /\(\?<step>/.test(primaryPattern) ? 'training_step' : 'observation_order';
}

function buildRunsListPayload(
  store: Store,
  options: { studyId?: string; status?: string; limit?: number },
) {
  const listed = opListRuns(store, options);
  const runs = listed.runs.map(item => {
    const full = store.run(item.id);
    const diffStats = item.diff_stats
      ? {
          files_changed: item.diff_stats.files_changed,
          lines_added: item.diff_stats.lines_added,
          lines_removed: item.diff_stats.lines_removed,
        }
      : null;
    return {
      ...item,
      diff_stats: diffStats,
      direction: full.spec.direction,
      kind: full.kind,
      evidence_provenance: full.evidence_provenance ?? (full.kind === 'imported' ? 'imported' : 'managed'),
      job_kind: resolveJobKind(full.spec),
      seed: full.spec.seed ?? null,
      created_at: full.created_at,
      ingestion_error: full.ingestion_error ? sanitizeBrowserText(full.ingestion_error) : null,
      wall_time_sec: full.summary_metrics?.wall_time_sec ?? full.diagnostics?.wall_time_sec ?? null,
      final_value: item.final_metric?.value ?? full.summary_metrics?.primary_final ?? null,
      final_step: item.final_metric?.step ?? null,
    };
  });
  return { total: listed.total, runs };
}

function buildRunDetailPayload(store: Store, runId: string) {
  const detail = opShowRun(store, runId);
  const { run, job } = detail;
  let capturedFiles: Array<{ path: string; role: string; size_bytes: number; sha256: string }> = [];
  let captureManifestError: string | null = null;
  if (run.capture) {
    try {
      const manifest = readCaptureManifest(store, run);
      if (manifest) {
        capturedFiles = manifest.files.map(file => ({
          path: file.path,
          role: file.role,
          size_bytes: file.size_bytes,
          sha256: file.sha256,
        }));
      }
    } catch {
      captureManifestError = 'Artifact manifest unavailable or failed integrity verification';
    }
  }
  const eventMap = new Map<number, ReturnType<typeof store.events>[number]>();
  for (const ev of store.events({ aggregate_id: runId, limit: 50 })) {
    eventMap.set(ev.seq, ev);
  }
  if (job?.id) {
    for (const ev of store.events({ aggregate_id: job.id, limit: 50 })) {
      eventMap.set(ev.seq, ev);
    }
  }
  const watchdogEvents = [...eventMap.values()]
    .filter(ev => ev.type.includes('watchdog') || ev.type === 'checkpoint_saved')
    .sort((a, b) => a.seq - b.seq)
    .slice(-20)
    .map(ev => {
      const payload =
        ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
          ? (ev.payload as Record<string, unknown>)
          : {};
      return {
        seq: ev.seq,
        type: ev.type,
        aggregate_id: ev.aggregate_id,
        created_at: ev.created_at,
        ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
        ...(typeof payload.tier === 'number' ? { tier: payload.tier } : {}),
        ...(typeof payload.reason === 'string' ? { reason: sanitizeBrowserText(payload.reason).slice(0, 240) } : {}),
        ...(typeof payload.triggered_at === 'string' ? { triggered_at: payload.triggered_at } : {}),
        ...(typeof payload.step === 'number' ? { step: payload.step } : {}),
        ...(typeof payload.sha256 === 'string' ? { sha256: payload.sha256 } : {}),
      };
    });

  const safeRun = {
    id: run.id,
    study_id: run.study_id,
    kind: run.kind,
    evidence_provenance: run.evidence_provenance ?? (run.kind === 'imported' ? 'imported' : 'managed'),
    spec: {
      name: run.spec.name,
      job_kind: resolveJobKind(run.spec),
      metric: run.spec.metric,
      direction: run.spec.direction,
      protocol: run.spec.protocol,
      ...(run.spec.seed !== undefined ? { seed: run.spec.seed } : {}),
      ...(run.spec.split_digest ? { split_digest: run.spec.split_digest } : {}),
      ...(run.spec.split_role ? { split_role: run.spec.split_role } : {}),
      ...(run.spec.parent_run_id ? { parent_run_id: run.spec.parent_run_id } : {}),
    },
    provenance: run.provenance
      ? {
          source_digest: run.provenance.source_digest,
          files: run.provenance.files,
          git_commit: run.provenance.git_commit,
          git_dirty: run.provenance.git_dirty,
          platform: run.provenance.platform,
          captured_at: run.provenance.captured_at,
        }
      : null,
    status: run.status,
    ingestion: run.ingestion,
    ingestion_error: run.ingestion_error ? sanitizeBrowserText(run.ingestion_error) : null,
    created_at: run.created_at,
    parent_run_id: run.parent_run_id ?? null,
    protocol_epoch: run.protocol_epoch ?? 1,
    worktree_branch: run.worktree_branch ?? null,
    diff_stats: run.diff_stats
      ? {
          files_changed: run.diff_stats.files_changed,
          lines_added: run.diff_stats.lines_added,
          lines_removed: run.diff_stats.lines_removed,
        }
      : null,
    summary_metrics: run.summary_metrics ?? null,
    diagnostics: run.diagnostics
      ? {
          total_steps: run.diagnostics.total_steps,
          steps_per_sec: run.diagnostics.steps_per_sec,
          wall_time_sec: run.diagnostics.wall_time_sec,
          peak_vram_mib: run.diagnostics.peak_vram_mib,
          mean_gpu_util_pct: run.diagnostics.mean_gpu_util_pct,
          train_val_gap: run.diagnostics.train_val_gap,
          loss_slope_overall: run.diagnostics.loss_slope_overall,
          watchdog_trigger: run.diagnostics.watchdog_trigger
            ? {
                tier: run.diagnostics.watchdog_trigger.tier,
                code: run.diagnostics.watchdog_trigger.code,
                reason: sanitizeBrowserText(run.diagnostics.watchdog_trigger.reason).slice(0, 240),
                triggered_at: run.diagnostics.watchdog_trigger.triggered_at,
              }
            : null,
          flags: run.diagnostics.flags,
        }
      : null,
    ...(run.metrics_evidence
      ? {
          metrics_evidence: {
            run_id: run.metrics_evidence.run_id,
            kind: run.metrics_evidence.kind,
            artifact: basename(run.metrics_evidence.artifact),
            sha256: run.metrics_evidence.sha256,
            captured_at: run.metrics_evidence.captured_at,
          },
        }
      : {}),
    checkpoints: (run.checkpoints ?? []).map(ckpt => ({
      run_id: ckpt.run_id,
      step: ckpt.step,
      path: basename(ckpt.path),
      sha256: ckpt.sha256,
    })),
    ...(run.capture
      ? {
          capture: {
            sha256: run.capture.sha256,
            captured_at: run.capture.captured_at,
            status: run.capture.status,
            errors: run.capture.errors.map(e => sanitizeBrowserText(e).slice(0, 240)),
          },
        }
      : {}),
    capture_error: run.capture_error ? sanitizeBrowserText(run.capture_error) : null,
    ...(run.import_source
      ? {
          import_source: {
            uri: sanitizeUri(run.import_source.uri),
            run_id: run.import_source.run_id,
            captured_at: run.import_source.captured_at,
          },
        }
      : {}),
    mlflow: run.mlflow
      ? { uri: sanitizeUri(run.mlflow.uri), run_id: run.mlflow.run_id }
      : null,
    mlflow_error: run.mlflow_error ? sanitizeBrowserText(run.mlflow_error) : null,
    sink_status: Object.fromEntries(
      Object.entries(run.sink_status ?? {}).map(([name, info]) => [
        name,
        {
          status: info.status,
          updated_at: info.updated_at,
          ...(info.error ? { error: sanitizeBrowserText(info.error).slice(0, 240) } : {}),
        },
      ]),
    ),
  };

  const safeJob = job ? projectBrowserJob(job, resolveJobKind(run.spec)) : null;

  return {
    run: safeRun,
    job: safeJob,
    metrics: detail.metrics,
    ...(detail.metric_error ? { metric_error: sanitizeBrowserText(detail.metric_error) } : {}),
    live: detail.live,
    step_provenance: resolveStepProvenance(store, run),
    captured_files: capturedFiles,
    ...(captureManifestError ? { capture_manifest_error: captureManifestError } : {}),
    watchdog_events: watchdogEvents,
  };
}

function sanitizeLogStream(stream: { text: string; truncated?: boolean; bytes?: number; error?: string }) {
  return {
    text: sanitizeBrowserText(stream.text),
    ...(stream.truncated !== undefined ? { truncated: stream.truncated } : {}),
    ...(stream.bytes !== undefined ? { bytes: stream.bytes } : {}),
    ...(stream.error ? { error: sanitizeBrowserText(stream.error) } : {}),
  };
}

function buildStudyReportPayload(store: Store, studyId: string) {
  const study = store.study(studyId);
  const runs = store.list<Run>('runs').filter(r => r.study_id === studyId);
  const results: ExperimentResult[] = runs.map(run => {
    let pts: MetricPoint[] = [];
    try {
      pts = run.ingestion === 'complete' ? metricPoints(store, run) : readLiveMetrics(store, run);
    } catch {
      pts = [];
    }
    return { run, metrics: pts };
  });
  let packet: ReturnType<typeof buildStudyStatePacket> | null = null;
  try {
    packet = buildStudyStatePacket(store, studyId);
  } catch {
    packet = null;
  }
  const reportData = buildReportData({
    study,
    results,
    best_run: packet?.best_run
      ? { metric: packet.best_run.metric, value: packet.best_run.value }
      : null,
  });
  const jobs = store
    .list<Job>('jobs')
    .filter(j => runs.some(r => r.id === j.run_id))
    .map(j => projectBrowserJob(j));
  return { report: reportData, jobs };
}

function parseMode(raw: unknown): AgentPermissionMode {
  if (raw === 'discuss' || raw === 'plan' || raw === 'act') return raw;
  throw Object.assign(new Error(`Invalid mode: ${String(raw)} (expected discuss, plan, or act)`), { statusCode: 400 });
}

function emptyOnboardingPacket(): StudyStatePacket {
  return {
    schema_version: 1,
    iteration: 0,
    can_continue: false,
    next_action: 'study_inactive',
    next_action_reason: 'Interactive onboarding session (no active study selected)',
    study: {
      id: 'onboarding',
      title: 'Workspace Onboarding',
      hypothesis: '',
      mode: 'interactive',
      status: 'active',
      protocol_epoch: 1,
      root_run_id: null,
      base_ref: null,
    },
    locks_and_budget: null,
    active_run_ids: [],
    best_run: null,
    recent_runs: [],
    run_tree_summary: [],
    eval_peeks_count: 0,
    search_guidance: null,
    prompt: '',
  } as unknown as StudyStatePacket;
}

function requireConfirmed(body: Record<string, unknown>, actionName: string): void {
  if (body.confirmed !== true) {
    throw Object.assign(
      new Error(`Explicit human confirmation (confirmed: true) is required for ${actionName}`),
      { statusCode: 400 },
    );
  }
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw Object.assign(new Error('Invalid URL encoding'), { statusCode: 400 });
  }
}

function pathMatchesTier(filePath: string, patterns: string[]): boolean {
  for (const pattern of patterns) {
    const clean = pattern.endsWith('/') ? pattern.slice(0, -1) : pattern;
    if (filePath === clean || filePath.startsWith(`${clean}/`)) return true;
  }
  return false;
}

function validateStudyPathArray(raw: unknown, label: string, requireNonEmpty: boolean): string[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Malformed study configuration: ${label} must be an array of relative paths`);
  }
  if (requireNonEmpty && raw.length === 0) {
    throw new Error(`Malformed study configuration: ${label} must be a non-empty array of relative paths`);
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || item !== item.trim()) {
      throw new Error(`Malformed study configuration: ${label} contains an invalid path entry`);
    }
    const clean = validateRelativeWorktreePath(item);
    if (seen.has(clean)) {
      throw new Error(`Malformed study configuration: ${label} contains duplicate path "${clean}"`);
    }
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized;
}

function resolveValidatedChatStudyPaths(study: Study): { mutablePaths: string[]; immutablePaths: string[] } {
  const mode = study.mode ?? 'interactive';
  if (mode === 'autonomous') {
    const validated = validatePersistedAutonomousStudyConfig(study.config);
    return {
      mutablePaths: validated.mutable_paths,
      immutablePaths: validated.immutable_paths,
    };
  }
  if (mode === 'interactive') {
    if (study.config === undefined || study.config === null) {
      return { mutablePaths: [], immutablePaths: [] };
    }
    const cfg = study.config as unknown;
    if (typeof cfg !== 'object' || Array.isArray(cfg)) {
      throw new Error('Malformed interactive study: invalid study.config');
    }
    const cfgObj = cfg as Record<string, unknown>;
    const mutablePaths =
      cfgObj.mutable_paths === undefined
        ? []
        : validateStudyPathArray(cfgObj.mutable_paths, 'mutable_paths', false);
    const immutablePaths =
      cfgObj.immutable_paths === undefined
        ? []
        : validateStudyPathArray(cfgObj.immutable_paths, 'immutable_paths', false);
    for (const imm of immutablePaths) {
      if (pathMatchesTier(imm, mutablePaths)) {
        throw new Error(`Malformed study configuration: path "${imm}" overlaps mutable_paths and immutable_paths`);
      }
    }
    for (const mut of mutablePaths) {
      if (pathMatchesTier(mut, immutablePaths)) {
        throw new Error(`Malformed study configuration: path "${mut}" overlaps mutable_paths and immutable_paths`);
      }
    }
    return { mutablePaths, immutablePaths };
  }
  throw new Error(`Malformed study configuration: unsupported study mode "${String(mode)}"`);
}

/**
 * Create and start the thin local MLStack Workbench HTTP/SSE server.
 * Binds strictly to 127.0.0.1 by default, requires a per-launch random CSRF token on all
 * mutating endpoints, and reads all durable state directly from SQLite WAL.
 */
export async function createWorkbenchServer(
  options: WorkbenchServerOptions,
): Promise<WorkbenchServerHandle> {
  if (options.projectRoot.split('/').includes('..')) conflict('Use a canonical launch directory');
  const launchRoot = resolve(options.projectRoot);
  const host = workbenchBindAddress(options.host);
  const requestedPort = options.port ?? 4173;
  const staticDir = resolve(options.staticDir ?? defaultStaticDir());
  const ssePollMs = Math.max(50, options.ssePollIntervalMs ?? 250);
  const chatTurnTimeoutSec = Math.max(1, options.chatTurnTimeoutSec ?? 120);
  const token = randomBytes(32).toString('hex');
  const { adapter, acpMode, acpDetail } = resolveAdapter(options);
  const serveStatic = (pathname: string, res: ServerResponse): void => {
    if (!existsSync(staticDir)) {
      sendJson(res, 503, {
        error: `Workbench frontend bundle not found at ${staticDir}. Run "npm run build" first.`,
      });
      return;
    }

    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidate = resolve(staticDir, normalize(rel));
    if (candidate !== staticDir && !candidate.startsWith(staticDir + sep)) {
      sendJson(res, 403, { error: 'Forbidden path' });
      return;
    }

    let filePath = candidate;
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      // SPA fallback to index.html for non-API routes.
      filePath = join(staticDir, 'index.html');
      if (!existsSync(filePath)) {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }
    }

    const ext = extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';

    if (filePath === join(staticDir, 'index.html')) {
      const html = readFileSync(filePath, 'utf8');
      const metaTag = `<meta name="mlstack-session-token" content="${token}" />`;
      const injected = html.includes('</head>')
        ? html.replace('</head>', `  ${metaTag}\n  </head>`)
        : `${metaTag}\n${html}`;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(injected);
      return;
    }

    const content = readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(content);
  };


  const streamKey = randomBytes(32).toString('hex');
  const history = new History(launchRoot, token, streamKey);
  let launch: Project;
  try {
    launch = history.projects().find(p => p.root === launchRoot) ?? history.register(launchRoot);
  } catch (error) {
    history.db.close();
    throw error;
  }
  const contexts = new Map<string, ReturnType<typeof context>>();

  function jobs(p: Project, gpuOnly = false) {
    if (!history.online(p)) return true;
    if (!existsSync(join(p.root, '.mlstack/ledger.db'))) return false;
    const store = new Store(p.root, { readOnly: true });
    try {
      return store.list<Job>('jobs').some(j =>
        (!['exited', 'failed', 'terminated'].includes(j.status) || alive(j.worker)) && (!gpuOnly || j.device_ids?.length !== 0));
    } finally { store.close(); }
  }

  function context(project: Project) {
    const projectRoot = project.root;
    const autoMode = new AutoModeController();
    const reviews = new Map<string, ApprovalBindingStore>();
    const verify = () => {
      if (!history.online(project) || !history.projects().some(p => p.id === project.id && p.identity === project.identity))
        conflict('Project offline. Relink the checkout before continuing.');
    };
    const canSchedule = () => {
      verify();
      return !history.projects().some(p => p.id !== project.id &&
        (contexts.get(p.id)?.ownsGpu() || jobs(p, true)));
    };


    // Active SSE clients (scoped by optional tab client_id and study filter) and interactive chat turns.
    interface SseClient {
      thread: string | null;
      res: ServerResponse;
      clientId: string | null;
      studyId: string | null;
      onboardingOnly: boolean;
    }
    interface ActiveChatTurn {
      thread: string | null;
      turnId: string;
      clientId: string | null;
      studyId: string | null;
      controller: AbortController;
    }
    const sseClients = new Set<SseClient>();
    const sseTimers = new Set<ReturnType<typeof setInterval>>();
    const activeChatTurns = new Map<string, ActiveChatTurn>();

    const broadcastSse = (
      eventName: string,
      data: object,
      scope: { thread?: string | null; studyId?: string | null; clientId?: string | null; interactive?: boolean } = {},
    ) => {
      const frame = `event: ${eventName}\ndata: ${JSON.stringify({ project_id: project.id, source: "auto_mode", ...data })}\n\n`;
      for (const client of sseClients) {
        if (scope.interactive) {
          if (client.thread !== scope.thread) continue;
          // Strict tab isolation for interactive chat turn events:
          // scoped turns go only to matching client_id; unscoped turns go only to unscoped listeners.
          if (scope.clientId !== undefined) {
            if (client.clientId !== scope.clientId) continue;
          }
        }
        if (scope.studyId !== undefined) {
          if (client.onboardingOnly) {
            if (scope.studyId !== null) continue;
          } else if (client.studyId !== null && client.studyId !== scope.studyId) {
            continue;
          }
        }
        try {
          client.res.write(frame);
        } catch {
          sseClients.delete(client);
        }
      }
    };

    let cachedAgentConfig: AcpSessionConfigSummary | null | undefined = undefined;

    const withReadStore = <T>(fn: (store: Store) => T): T => {
      verify();
      const store = new Store(projectRoot, { readOnly: true });
      try {
        return fn(store);
      } finally {
        store.close();
      }
    };

    // A normal read-only SQLite connection can create WAL files on an idle ledger.
    // Only use immutable reads for a stable, checkpointed synchronous snapshot.
    const chatSnapshot = (fn: (store: Store) => void) => {
      verify();
      const file = join(projectRoot, '.mlstack/ledger.db');
      if (!existsSync(file)) return withReadStore(fn);
      const before = statSync(file, { bigint: true });
      const live = existsSync(file + '-wal');
      if (live && !existsSync(file + '-shm')) conflict('Ledger needs WAL recovery before chat');
      const store = new Store(projectRoot, { snapshot: !live, readOnly: true });
      try {
        fn(store);
        if (!live && (existsSync(file + '-wal') || statSync(file, { bigint: true }).ctimeNs !== before.ctimeNs))
          conflict('Ledger changed during chat snapshot');
      } finally { store.close(); }
    };

    const withWriteStore = <T>(fn: (store: Store) => T): T => {
      verify();
      const store = new Store(projectRoot);
      try {
        return fn(store);
      } finally {
        store.close();
      }
    };

    const withWriteStoreAsync = async <T>(fn: (store: Store) => Promise<T>): Promise<T> => {
      verify();
      const store = new Store(projectRoot);
      try {
        return await fn(store);
      } finally {
        store.close();
      }
    };

    const handleSseStream = (req: IncomingMessage, res: ServerResponse, urlObj: URL): void => {
      const sinceParam = req.headers['last-event-id'] ?? urlObj.searchParams.get('since');
      let lastSeq = 0;
      if (sinceParam !== null && sinceParam !== undefined && sinceParam !== '') {
        const parsed = Number(sinceParam);
        if (Number.isInteger(parsed) && parsed >= 0) lastSeq = parsed;
      }
      const rawClientId = urlObj.searchParams.get('client_id')?.trim() ?? '';
      const clientId = rawClientId ? rawClientId : null;
      const rawStudy = urlObj.searchParams.get('study')?.trim() ?? '';
      const onboardingOnly = rawStudy === '__none__' || rawStudy === '__onboarding__';
      const studyFilter = rawStudy && !onboardingOnly ? rawStudy : null;

      const thread = urlObj.searchParams.get('thread_id');
      if (thread && (!clientId || !rawStudy || history.thread(project, thread).study_id !== studyFilter)) conflict('Wrong thread study');
      const client: SseClient = { thread, res, clientId, studyId: studyFilter, onboardingOnly };

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(
        `event: connected\ndata: ${JSON.stringify({
          project: projectRoot,
          project_id: project.id, thread_id: thread, source: "ledger", since_seq: lastSeq,
          acp_mode: acpMode,
          client_id: clientId,
          study: onboardingOnly ? null : studyFilter,
        })}\n\n`,
      );
      sseClients.add(client);

      const pollOnce = () => {
        try {
          const result = withReadStore(store => {
            const listed = opListEvents(store, { since_seq: lastSeq, limit: 100 });
            if (onboardingOnly) {
              return { events: [], maxSeq: listed.events.at(-1)?.seq ?? lastSeq };
            }
            if (!listed.events.length) return { events: [], maxSeq: lastSeq };
            const runs = studyFilter ? store.runsForStudy(studyFilter) : store.list<Run>('runs');
            const owners = new Map<string, Run>();
            for (const run of runs) {
              owners.set(run.id, run);
              const job = store.jobFor(run.id);
              if (job) owners.set(job.id, run);
            }
            const events = listed.events.flatMap(ev => {
              const run = owners.get(ev.aggregate_id);
              if (studyFilter && !run && ev.aggregate_id !== studyFilter) return [];
              return [{ ...ev, study_id: run?.study_id ?? studyFilter ??
                (ev.type.startsWith('study.') ? ev.aggregate_id : null), run_id: run?.id ?? null }];
            });
            return { events, maxSeq: listed.events.at(-1)!.seq };
          });
          if (result.maxSeq > lastSeq) lastSeq = result.maxSeq;
          for (const ev of result.events) {
            res.write(
              `id: ${ev.seq}\nevent: mlstack\ndata: ${JSON.stringify({
                ...ev,
                payload: sanitizeLedgerEventPayload(ev.payload),
                project_id: project.id,
                source: 'ledger',
              })}\n\n`,
            );
          }
        } catch {
          // Ledger may not be initialized yet; keep stream alive until created.
        }
      };

      pollOnce();
      let ticks = 0;
      const timer = setInterval(() => {
        if (!history.online(project)) { res.end(); cleanup(); return; }
        ticks += 1;
        pollOnce();
        if (ticks % Math.max(1, Math.round(15_000 / ssePollMs)) === 0) {
          try {
            res.write(': keepalive\n\n');
          } catch {
            cleanup();
          }
        }
      }, ssePollMs);
      sseTimers.add(timer);

      const cleanup = () => {
        clearInterval(timer);
        sseTimers.delete(timer);
        sseClients.delete(client);
      };

      req.on('close', cleanup);
      req.on('error', cleanup);
    };

    const handleApi = async (req: IncomingMessage, res: ServerResponse, urlObj: URL, scoped: boolean): Promise<void> => {
      const method = (req.method ?? 'GET').toUpperCase();
      const pathname = urlObj.pathname;

      // Enforce per-launch CSRF session token on all mutating endpoints.
      if (method !== 'GET' && method !== 'HEAD') {
        const headerToken = Array.isArray(req.headers['x-mlstack-token'])
          ? req.headers['x-mlstack-token'][0]
          : req.headers['x-mlstack-token'];
        if (!tokensMatch(token, headerToken)) {
          sendJson(res, 403, { error: 'Missing or invalid session token (X-MLStack-Token)' });
          return;
        }
      }

      verify();
      const tab = JSON.stringify([scoped, req.headers['x-mlstack-client'] ?? '']);
      const approvals = reviews.get(tab) ?? new ApprovalBindingStore({ ttlMs: options.approvalTtlMs });
      reviews.set(tab, approvals);
      if (pathname === '/api/navigation' && method === 'POST') {
        reviews.delete(tab);
        return sendJson(res, 200, {});
      }
      if (scoped && pathname === '/api/overview' && method === 'GET') {
        const initialized = existsSync(join(projectRoot, '.mlstack/ledger.db'));
        const studies: object[] = [];
        if (initialized) chatSnapshot(store => {
          const runs = store.list<Run>('runs');
          for (const study of store.list<Study>('studies')) {
            const auto = autoMode.getStatusForStudy(study.id, study.status);
            studies.push({
              id: study.id, title: study.title, mode: study.mode, baseline: study.root_run_id,
              active: runs.some(run => run.study_id === study.id && run.status === 'active'),
              coordinator: auto.loop_active ? auto.queue_reason ? 'Queued' : auto.state : null,
              review: study.status === 'paused_awaiting_approval' ? 'Unlock review' :
                study.mode === 'autonomous' && !study.config?.approved_at ? 'Draft contract' : null,
            });
          }
        });
        const threads = history.threads(project).map(({ id, title, study_id, archived }) => ({
          id, title, study_id, archived,
          responding: [...activeChatTurns.values()].some(turn => turn.thread === id),
        }));
        return sendJson(res, 200, { project_id: project.id, initialized, studies, threads });
      }
      const threadRoute = /^\/api\/threads(?:\/([^/]+)(?:\/([a-z]+))?)?$/.exec(pathname);
      if (threadRoute) {
        if (!scoped) return sendJson(res, 404, {});
        const body = method === 'POST' ? await readJsonBody(req) : {};
        verify();
        const [, id, action] = threadRoute;
        if (method === 'GET' && !id) return sendJson(res, 200, { threads: history.threads(project) });
        if (method === 'POST' && !id) {
          const study = body.study_id ?? null;
          if (study !== null) {
            if (typeof study !== 'string' || !study.trim()) conflict('Invalid study');
            withReadStore(store => store.study(study));
          }
          return sendJson(res, 201, history.create(project, study, typeof body.title === 'string' ? body.title : 'Conversation'));
        }
        const t = history.thread(project, id);
        if (method === 'POST' && action) history.edit(t, action, body);
        else if (method !== 'GET' || action) conflict('Invalid thread operation');
        return sendJson(res, 200, history.view(history.thread(project, id)));
      }

      // --- Read endpoints ---
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          project: projectRoot,
          acp_mode: acpMode,
          acp_detail: acpDetail,
          acp_available: adapter !== null,
          version: '1.2.0',
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/events/stream') {
        if (!scoped && urlObj.searchParams.has('thread_id'))
          return sendJson(res, 403, { error: 'Private streams require a scoped session' });
        handleSseStream(req, res, urlObj);
        return;
      }

      if (method === 'GET' && pathname === '/api/status') {
        const studyId = urlObj.searchParams.get('study') ?? undefined;
        const status = withReadStore(store => {
          const base = opStatus(store, studyId);
          const enrichedStudies = base.studies.map(study => {
            const baselineId = study.root_run_id ?? study.adopted_baseline_run_id ?? null;
            let baseline_run: {
              id: string;
              name: string;
              status: string;
              provenance: string;
              protocol_epoch: number;
              metric: string;
              direction: 'maximize' | 'minimize';
              value: number | null;
            } | null = null;
            if (baselineId) {
              try {
                const run = store.run(baselineId);
                baseline_run = {
                  id: run.id,
                  name: run.spec.name,
                  status: run.status,
                  provenance: resolveEvidenceProvenance(run),
                  protocol_epoch: run.protocol_epoch ?? 1,
                  metric: run.spec.metric,
                  direction: run.spec.direction,
                  value: finalPrimaryMetric(store, run),
                };
              } catch {
                baseline_run = null;
              }
            }
            return { ...study, baseline_run };
          });
          return {
            ...base,
            studies: enrichedStudies,
            jobs: base.jobs.map(job => projectBrowserJob(job)),
          };
        });
        const statusById = new Map(status.studies.map(s => [s.id, s.status ?? 'active']));
        sendJson(res, 200, { ...status, auto_mode: autoMode.getAllStatuses(statusById) });
        return;
      }

      if (method === 'GET' && pathname === '/api/studies') {
        const studies = withReadStore(store => opListStudies(store, true));
        const statusById = new Map(studies.map(s => [s.id, s.status ?? 'active']));
        sendJson(res, 200, { studies, auto_mode: autoMode.getAllStatuses(statusById) });
        return;
      }

      if (method === 'GET' && pathname === '/api/runs') {
        const hasStudyParam = urlObj.searchParams.has('study');
        const studyId = urlObj.searchParams.get('study')?.trim() || undefined;
        if (hasStudyParam && !studyId) {
          sendJson(res, 400, { error: 'study query parameter must be non-empty when provided' });
          return;
        }
        const status = urlObj.searchParams.get('status') ?? undefined;
        const limitParam = urlObj.searchParams.get('limit');
        const limit = limitParam ? Number(limitParam) : undefined;
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
          sendJson(res, 400, { error: 'limit must be a positive integer' });
          return;
        }
        sendJson(res, 200, withReadStore(store => buildRunsListPayload(store, { studyId, status, limit })));
        return;
      }

      if (method === 'GET' && pathname === '/api/compare') {
        const hasStudyParam = urlObj.searchParams.has('study');
        const requestedStudy = urlObj.searchParams.get('study')?.trim() ?? '';
        if (hasStudyParam && !requestedStudy) {
          sendJson(res, 400, { error: 'study query parameter must be non-empty when provided' });
          return;
        }
        const baseRaw = urlObj.searchParams.get('baseline') ?? '';
        const candRaw = urlObj.searchParams.get('candidate') ?? '';
        const baselineIds = baseRaw.split(',').map(s => s.trim()).filter(Boolean);
        const candidateIds = candRaw.split(',').map(s => s.trim()).filter(Boolean);
        if (baselineIds.length === 0 || candidateIds.length === 0) {
          sendJson(res, 400, { error: 'baseline and candidate query parameters are required' });
          return;
        }
        const agg = (urlObj.searchParams.get('aggregation') ?? 'final') as AggregationPoint;
        if (!['final', 'best', 'mean'].includes(agg)) {
          sendJson(res, 400, { error: 'aggregation must be final, best, or mean' });
          return;
        }
        sendJson(res, 200, withReadStore(store => {
          if (requestedStudy) {
            let studyRecord: { root_run_id?: string | null; adopted_baseline_run_id?: string | null } | null = null;
            try {
              studyRecord = store.study(requestedStudy);
            } catch {
              conflict(`Unknown study: ${requestedStudy}`);
            }
            const adoptedBaselineId = studyRecord.root_run_id ?? studyRecord.adopted_baseline_run_id ?? null;
            for (const id of [...baselineIds, ...candidateIds]) {
              let run: Run;
              try {
                run = store.run(id);
              } catch {
                conflict(`Unknown run for study ${requestedStudy}: ${id}`);
              }
              if (run.study_id !== requestedStudy && id !== adoptedBaselineId) {
                conflict(`Run ${id} does not belong to study ${requestedStudy}`);
              }
            }
          }
          return opCompareRuns(store, baselineIds, candidateIds, { aggregation: agg });
        }));
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        const limit = urlObj.searchParams.get('limit') ? Number(urlObj.searchParams.get('limit')) : 100;
        const since = urlObj.searchParams.get('since') ? Number(urlObj.searchParams.get('since')) : undefined;
        const aggregate = urlObj.searchParams.get('aggregate') ?? undefined;
        const type = urlObj.searchParams.get('type') ?? undefined;
        sendJson(res, 200, withReadStore(store => opListEvents(store, { limit, since_seq: since, aggregate_id: aggregate, type })));
        return;
      }

      // Read-only server-prepared approval review routes: /api/studies/:id/(approve|approve-unlock|apply)/prepare
      const prepareMatch = /^\/api\/studies\/([^/]+)\/(approve|approve-unlock|apply)\/prepare$/.exec(pathname);
      if (prepareMatch && method === 'POST') {
        const studyId = decodeSegment(prepareMatch[1]!);
        const kind = prepareMatch[2]!;
        if (kind === 'approve') {
          const prepared = withReadStore(store => approvals.prepareStudy(store, projectRoot, studyId));
          sendJson(res, 200, prepared);
          return;
        }
        if (kind === 'approve-unlock') {
          const prepared = withReadStore(store => approvals.prepareUnlock(store, projectRoot, studyId));
          sendJson(res, 200, prepared);
          return;
        }
        const body = await readJsonBody(req);
        const runId = typeof body.run_id === 'string' ? body.run_id.trim() : '';
        if (!runId) {
          sendJson(res, 400, { error: 'run_id is required' });
          return;
        }
        const branchName = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined;
        const prepared = withReadStore(store => approvals.prepareApply(store, projectRoot, studyId, runId, branchName));
        sendJson(res, 200, prepared);
        return;
      }

      // Study-scoped routes: /api/studies/:id[/:action]
      const studyMatch = /^\/api\/studies\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathname);
      if (studyMatch) {
        const studyId = decodeSegment(studyMatch[1]!);
        const action = studyMatch[2];

        if (method === 'GET' && !action) {
          const data = withReadStore(store => opShowStudy(store, studyId));
          sendJson(res, 200, { ...data, auto_mode: autoMode.getStatusForStudy(studyId, data.study.status) });
          return;
        }
        if (method === 'GET' && action === 'readiness') {
          sendJson(res, 200, withReadStore(store => opStudyReadiness(store, studyId)));
          return;
        }
        if (method === 'GET' && action === 'tree') {
          sendJson(res, 200, withReadStore(store => opRunTree(store, studyId)));
          return;
        }
        if (method === 'GET' && action === 'report-data') {
          sendJson(res, 200, withReadStore(store => buildStudyReportPayload(store, studyId)));
          return;
        }
        if (method === 'GET' && action === 'step') {
          sendJson(res, 200, withReadStore(store => opStudyStep(store, studyId)));
          return;
        }
        if (method === 'GET' && action === 'decision') {
          const runId = urlObj.searchParams.get('run') ?? undefined;
          if (runId && withReadStore(store => store.run(runId).study_id) !== studyId) conflict("Wrong candidate");
          const preview = withReadStore(store => buildDecisionReportPreview(store, studyId, { candidateRunId: runId }));
          sendJson(res, 200, {
            ...preview,
            patch: preview.patch !== null ? sanitizeBrowserText(preview.patch) : null,
          });
          return;
        }

        if (method === 'POST' && action === 'approve') {
          const body = await readJsonBody(req);
          if (reviews.get(tab) !== approvals) conflict('Review invalidated by navigation');
          requireConfirmed(body, 'approve study');
          const result = withWriteStore(store => approvals.commitStudyApproval(store, projectRoot, studyId, body));
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && action === 'approve-unlock') {
          const body = await readJsonBody(req);
          if (reviews.get(tab) !== approvals) conflict('Review invalidated by navigation');
          requireConfirmed(body, 'approve study unlock');
          const result = withWriteStore(store => approvals.commitUnlockApproval(store, projectRoot, studyId, body));
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && action === 'reject-unlock') {
          const body = await readJsonBody(req);
          if (reviews.get(tab) !== approvals) conflict('Review invalidated by navigation');
          requireConfirmed(body, 'reject study unlock');
          const result = withWriteStore(store => approvals.commitUnlockRejection(store, projectRoot, studyId, body));
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && action === 'pause') {
          const body = await readJsonBody(req);
          const reason = typeof body.reason === 'string' ? body.reason : undefined;
          const study = withWriteStore(store => opPauseStudy(store, studyId, reason));
          sendJson(res, 200, { study, auto_mode: autoMode.getStatusForStudy(studyId, study.status) });
          return;
        }
        if (method === 'POST' && action === 'steer') {
          const body = await readJsonBody(req);
          const note = typeof body.note === 'string' ? body.note.trim() : '';
          if (!note) {
            sendJson(res, 400, { error: 'Steering note is required' });
            return;
          }
          const by = typeof body.by === 'string' && body.by.trim() ? body.by.trim() : 'workbench';
          sendJson(res, 200, withWriteStore(store => opSteerStudy(store, studyId, note, by)));
          return;
        }
        if (method === 'POST' && action === 'resume') {
          const body = await readJsonBody(req);
          const reason = typeof body.reason === 'string' ? body.reason : undefined;
          const study = withWriteStore(store => opResumeStudy(store, studyId, reason));
          sendJson(res, 200, { study, auto_mode: autoMode.getStatusForStudy(studyId, study.status) });
          return;
        }
        if (method === 'POST' && action === 'stop') {
          const body = await readJsonBody(req);
          const reason = typeof body.reason === 'string' ? body.reason : undefined;
          // Persist study status=stopped BEFORE awaiting Auto Mode stop so in-flight turns cannot dispatch.
          // Detached jobs stay independent and are cancelled only via POST /api/runs/:id/cancel.
          const study = withWriteStore(store => opStopStudy(store, studyId, reason));
          await autoMode.stopAndWait(studyId);
          sendJson(res, 200, { study, auto_mode: autoMode.getStatusForStudy(studyId, study.status) });
          return;
        }
        if (method === 'POST' && action === 'adopt-baseline') {
          const body = await readJsonBody(req);
          const runId = typeof body.run_id === 'string' ? body.run_id.trim() : '';
          if (!runId) {
            sendJson(res, 400, { error: 'run_id is required' });
            return;
          }
          sendJson(res, 200, { study: withWriteStore(store => opAdoptBaseline(store, studyId, runId)) });
          return;
        }
        if (method === 'POST' && action === 'apply') {
          const body = await readJsonBody(req);
          if (reviews.get(tab) !== approvals) conflict('Review invalidated by navigation');
          requireConfirmed(body, 'apply study run');
          const result = withWriteStore(store => approvals.commitApplyApproval(store, projectRoot, studyId, body));
          sendJson(res, 200, result);
          return;
        }
      }

      // Auto Mode lifecycle routes: /api/studies/:id/auto-mode/(start|stop)
      const autoModeMatch = /^\/api\/studies\/([^/]+)\/auto-mode\/(start|stop)$/.exec(pathname);
      if (autoModeMatch && method === 'POST') {
        const studyId = decodeSegment(autoModeMatch[1]!);
        const sub = autoModeMatch[2]!;
        if (sub === 'start') {
          if (!adapter) return sendJson(res, 503, { error: acpDetail });
          const body = await readJsonBody(req);
          const maxTurns = typeof body.max_turns === 'number' && Number.isInteger(body.max_turns) ? body.max_turns : undefined;
          const waitOnPause = typeof body.wait_on_pause === 'boolean' ? body.wait_on_pause : true;
          const model = parseOptionalAgentConfigId(body.model, 'model');
          const effort = parseOptionalAgentConfigId(body.effort, 'effort');
          verify();
          if (history.warning) conflict('Auto Mode requires a private project registry');
          let autoTurn: string | null = null;
          let sequence = 0;
          const status = autoMode.start(projectRoot, studyId, adapter, {
            verify, canSchedule: detectAvailableGpuIds().length ? canSchedule : undefined,
            maxTurns,
            waitOnPause,
            model,
            effort,
            onAutoModeEvent: (sid: string, ev: AutoModeEvent) => {
              if (ev.type === 'turn_started') {
                autoTurn = randomBytes(16).toString('hex');
                sequence = 0;
              }
              broadcastSse('auto_mode_event', { study_id: sid, turn_id: autoTurn,
                run_id: 'run_id' in ev ? ev.run_id : null, event: sanitizeAutoModeEvent(ev) }, { studyId: sid });
              if (ev.type === 'turn_completed') autoTurn = null;
            },
            onTurnEvent: (sid, safeEv) => {
              broadcastSse('auto_mode_turn_event', { study_id: sid, turn_id: autoTurn, sequence: ++sequence, source: 'auto_mode', event: safeEv }, { studyId: sid });
            },
          });
          sendJson(res, 200, { auto_mode: status });
          return;
        }
        const stopped = await autoMode.stopAndWait(studyId);
        let liveStudyStatus: string | null = null;
        try {
          liveStudyStatus = withReadStore(store => store.study(studyId).status ?? null);
        } catch {
          liveStudyStatus = null;
        }
        sendJson(res, 200, { stopped, auto_mode: autoMode.getStatusForStudy(studyId, liveStudyStatus) });
        return;
      }

      // Create study: POST /api/studies
      if (method === 'POST' && pathname === '/api/studies') {
        const body = await readJsonBody(req);
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        const hypothesis = typeof body.hypothesis === 'string' ? body.hypothesis.trim() : '';
        if (!title || !hypothesis) {
          sendJson(res, 400, { error: 'title and hypothesis are required' });
          return;
        }
        const mode = body.mode === 'autonomous' ? 'autonomous' : 'interactive';
        const config = body.config && typeof body.config === 'object' ? (body.config as Record<string, unknown>) : undefined;
        const rootRunId = typeof body.root_run_id === 'string' ? body.root_run_id : undefined;
        const study = withWriteStore(store => opCreateStudy(store, { title, hypothesis, mode, config, rootRunId }));
        sendJson(res, 201, { study });
        return;
      }

      // Reconcile: POST /api/reconcile
      if (method === 'POST' && pathname === '/api/reconcile') {
        sendJson(res, 200, withWriteStore(store => opReconcile(store)));
        return;
      }

      // Run-scoped routes: /api/runs/:id[/:action]
      const runMatch = /^\/api\/runs\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathname);
      if (runMatch) {
        const runId = decodeSegment(runMatch[1]!);
        const owner = urlObj.searchParams.get('study');
        const action = runMatch[2];
        if (owner !== null && method === 'GET') {
          const allowed = withReadStore(store => {
            const run = store.run(runId);
            if (run.study_id === owner) return true;
            try {
              const st = store.study(owner);
              const adoptedId = st.root_run_id ?? st.adopted_baseline_run_id ?? null;
              return adoptedId === runId;
            } catch {
              return false;
            }
          });
          if (!allowed) conflict('Wrong study for run');
        }

        if (method === 'GET' && !action) {
          sendJson(res, 200, withReadStore(store => buildRunDetailPayload(store, runId)));
          return;
        }
        if (method === 'GET' && action === 'diff') {
          sendJson(res, 200, withReadStore(store => {
            const raw = opRunDiff(store, runId);
            return {
              run_id: raw.run_id,
              parent_run_id: raw.parent_run_id,
              worktree_branch: raw.worktree_branch,
              diff_stats: raw.diff_stats
                ? {
                    files_changed: raw.diff_stats.files_changed,
                    lines_added: raw.diff_stats.lines_added,
                    lines_removed: raw.diff_stats.lines_removed,
                  }
                : null,
              mutable_diff: raw.mutable_diff,
              patch: raw.patch !== null ? sanitizeBrowserText(raw.patch) : null,
            };
          }));
          return;
        }
        if (method === 'GET' && action === 'logs') {
          const tailParam = urlObj.searchParams.get('tail');
          const tailBytes = tailParam ? Math.min(65536, Math.max(256, Number(tailParam))) : 6000;
          sendJson(res, 200, withReadStore(store => {
            const raw = opRunLogs(store, runId, tailBytes);
            return {
              run_id: raw.run_id,
              status: raw.status,
              stdout: sanitizeLogStream(raw.stdout),
              stderr: sanitizeLogStream(raw.stderr),
              supervisor: sanitizeLogStream(raw.supervisor),
              ...(raw.live_metrics ? { live_metrics: raw.live_metrics } : {}),
            };
          }));
          return;
        }
        if (method === 'POST' && action === 'cancel') {
          const body = await readJsonBody(req);
          if (body.orphan === true) {
            conflict('Orphaned process group cancellation requires explicit CLI confirmation (mlctl cancel <run_id> --orphan)');
          }
          const bodyProjectId = typeof body.project_id === 'string' && body.project_id.trim() ? body.project_id.trim() : null;
          if (bodyProjectId && bodyProjectId !== project.id) {
            conflict(`Wrong project for run cancellation: expected ${project.id}, received ${bodyProjectId}`);
          }
          const bodyStudyId = typeof body.study_id === 'string' && body.study_id.trim() ? body.study_id.trim() : null;
          if (owner !== null && bodyStudyId && owner !== bodyStudyId) {
            conflict('Mismatched study ownership parameters for run cancellation');
          }
          const expectedStudy = owner ?? bodyStudyId;
          const resCancel = await withWriteStoreAsync(async store => {
            const run = store.run(runId);
            if (expectedStudy !== null && run.study_id !== expectedStudy) {
              conflict('Wrong study for run');
            }
            const cancelled = await opCancelRun(store, runId);
            if (!cancelled.cancelled) {
              return {
                cancelled: false as const,
                cancellation_state: 'not_requested' as const,
                run_id: runId,
                study_id: run.study_id,
                project_id: project.id,
              };
            }
            const job = projectBrowserJob(cancelled.job, resolveJobKind(run.spec));
            const terminal = job.status === 'exited' || job.status === 'terminated' || job.status === 'failed';
            return {
              cancelled: true as const,
              cancellation_state: terminal ? ('terminated' as const) : ('requested' as const),
              run_id: runId,
              study_id: run.study_id,
              project_id: project.id,
              job,
            };
          });
          sendJson(res, 200, resCancel);
          return;
        }
      }

      // Read available model & effort level options without sending a prompt: GET /api/chat/options
      if (method === 'GET' && pathname === '/api/chat/options') {
        if (acpMode === 'mock') {
          sendJson(res, 200, { available: true, config: MOCK_ACP_SESSION_CONFIG });
          return;
        }
        if (!(adapter instanceof AntigravityAcpAdapter)) {
          sendJson(res, 200, { available: false, config: null });
          return;
        }
        if (cachedAgentConfig !== undefined) {
          sendJson(res, 200, { available: cachedAgentConfig !== null, config: cachedAgentConfig });
          return;
        }
        try {
          const check = await adapter.checkConnection({
            cwd: projectRoot,
            verifySession: true,
            timeoutMs: 8000,
          });
          cachedAgentConfig = check.ok ? (check.sessionConfig ?? null) : null;
          sendJson(res, 200, { available: check.ok && cachedAgentConfig !== null, config: cachedAgentConfig });
        } catch {
          sendJson(res, 200, { available: false, config: null });
        }
        return;
      }

      // Explicit setup check only. Never send a prompt, return provider text or
      // rediscover a different executable from the environment.
      if (method === 'POST' && pathname === '/api/chat/check') {
        if (!(adapter instanceof AntigravityAcpAdapter) || acpMode === 'mock') return sendJson(res, 409, { error: 'No local ACP launch configuration to check.' });
        try {
          const check = await adapter.checkConnection({
            cwd: projectRoot, verifySession: true,
          });
          if (check.ok) cachedAgentConfig = check.sessionConfig ?? null;
          const detail = {
            ready: 'ACP v1 session opened successfully. The test session has closed.',
            auth_required: 'Sign in with agy in a terminal, then check again.',
            not_configured: 'Verify the configured executable and restart the workbench.',
            protocol_error: 'Expected ACP v1. Verify that the CLI supports agy acp.',
            timeout: 'ACP timed out. Check the local CLI and authentication.',
            failed: 'Session failed. Check agy acp and sign in with agy.',
          }[check.state];
          sendJson(res, 200, { state: check.state, detail, config: check.sessionConfig ?? null });
        } catch {
          sendJson(res, 502, { error: 'Could not check ACP setup.' });
        }
        return;
      }

      // Cancel an in-flight interactive chat turn (does not stop Auto Mode or detached jobs): POST /api/chat/cancel
      if (method === 'POST' && pathname === '/api/chat/cancel') {
        const body = await readJsonBody(req);
        const turnId = typeof body.turn_id === 'string' && body.turn_id.trim() ? body.turn_id.trim() : null;
        const clientId = typeof body.client_id === 'string' && body.client_id.trim() ? body.client_id.trim() : null;
        const hasStudyFilter = body.study_id !== undefined;
        const studyFilter =
          body.study_id === null
            ? null
            : typeof body.study_id === 'string' && body.study_id.trim()
              ? body.study_id.trim()
              : null;
        if (!turnId && !clientId) {
          sendJson(res, 400, { error: 'turn_id or client_id is required to cancel an interactive chat turn' });
          return;
        }
        verify();
        const thread = scoped ? history.thread(project, body.thread_id).id : null;
        if (scoped && (!turnId || !clientId || !hasStudyFilter || body.study_id !== studyFilter)) conflict('Missing cancellation scope');
        const cancelledIds: string[] = [];
        for (const active of activeChatTurns.values()) {
          if (active.thread !== thread) continue;
          if (turnId && active.turnId !== turnId) continue;
          if (clientId && active.clientId !== clientId) continue;
          if (hasStudyFilter && active.studyId !== studyFilter) continue;
          active.controller.abort();
          cancelledIds.push(active.turnId);
        }
        sendJson(res, 200, { cancelled: cancelledIds.length > 0, turn_ids: cancelledIds });
        return;
      }

      // Interactive Antigravity / Mock ACP chat turn: POST /api/chat/turn
      if (method === 'POST' && pathname === '/api/chat/turn') {
        if (!adapter) return sendJson(res, 503, { error: acpDetail });
        const body = await readJsonBody(req);
        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (!prompt) {
          sendJson(res, 400, { error: 'prompt is required' });
          return;
        }
        const mode = parseMode(body.mode ?? 'discuss');
        const model = parseOptionalAgentConfigId(body.model, 'model');
        const effort = parseOptionalAgentConfigId(body.effort, 'effort');
        const clientId = typeof body.client_id === 'string' && body.client_id.trim() ? body.client_id.trim() : null;
        const turnId =
          typeof body.turn_id === 'string' && body.turn_id.trim()
            ? body.turn_id.trim()
            : `turn-${randomBytes(8).toString('hex')}`;
        // Explicit no-study onboarding is permitted only when study_id is omitted or null.
        // Any supplied invalid, missing, or unreadable study context fails closed.
        let studyId: string | null = null;
        if (body.study_id !== undefined && body.study_id !== null) {
          if (typeof body.study_id !== 'string' || !body.study_id.trim()) {
            sendJson(res, 400, {
              error: 'Invalid study_id: must be a non-empty string, or omit/null study_id for explicit onboarding',
            });
            return;
          }
          studyId = body.study_id.trim();
        }

        let statePacket: ReturnType<typeof buildStudyStatePacket> | null = null;
        let mutablePaths: string[] = [];
        let immutablePaths: string[] = [];
        if (studyId !== null) {
          try {
            chatSnapshot(store => {
              const study = store.study(studyId);
              const validated = resolveValidatedChatStudyPaths(study);
              mutablePaths = validated.mutablePaths;
              immutablePaths = validated.immutablePaths;
              statePacket = buildStudyStatePacket(store, studyId);
            });
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            const isMissing = /not found|must be a real project-local directory/i.test(msg);
            sendJson(res, isMissing ? 404 : 500, {
              error: `Failed to load study context "${studyId}": ${msg}`,
            });
            return;
          }
        }

        verify();
        const t = scoped ? history.thread(project, body.thread_id) : null;
        if (t && (t.study_id !== studyId || !clientId || body.turn_id !== turnId || !/^[a-zA-Z0-9_-]{1,128}$/.test(turnId)))
          conflict('Missing or mismatched turn scope');
        const thread = t?.id ?? null;
        const key = JSON.stringify([thread, studyId, clientId, turnId]);
        const priorMessages = t ? history.view(t).messages.slice(-8).map(m => ({
          role: m.role === 'user' ? 'user' as const : 'assistant' as const, text: m.text.slice(0, 512),
        })) : [];
        const packet: StudyStatePacket = statePacket ?? emptyOnboardingPacket();
        const record = t ? history.begin(t, turnId, clientId, prompt, mode, packet.active_run_ids) : null;
        const envelope = { project_id: project.id, thread_id: thread, adapter: adapter.name,
          acp_mode: acpMode, mode, study_id: studyId, client_id: clientId, turn_id: turnId };
        if (record?.existing) {
          const { status, answer } = record.existing;
          return sendJson(res, status === 'running' ? 202 : 200, { ...envelope, result: { status, summary: answer }, events: [] });
        }
        if (activeChatTurns.has(key)) conflict('Turn already active');
        const turnController = new AbortController();
        const activeTurn: ActiveChatTurn = { thread, turnId, clientId, studyId, controller: turnController };
        activeChatTurns.set(key, activeTurn);
        const onDisconnect = () => {
          if (!res.writableEnded) {
            turnController.abort();
          }
        };
        res.once('close', onDisconnect);

        const projectEvent = createUiEventStream();
        let sequence = 0;
        const turnEvents: AgentTurnEvent[] = [];
        let result: Awaited<ReturnType<AgentAdapter['runTurn']>>;
        try {
          result = await adapter.runTurn({
            worktreeDir: projectRoot,
            statePacket: packet, priorMessages,
            prompt,
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            permissions: {
              mode,
              // Interactive chat turns never auto-execute commands; execution remains gated.
              allow_execution: false,
              mutable_paths: mutablePaths,
              immutable_paths: immutablePaths,
            },
            timeout: chatTurnTimeoutSec,
            // Never persist interactive chat transcripts into the repository for any outcome.
            persistTranscript: false,
            signal: turnController.signal,
            onEvent: (ev) => {
              if (activeChatTurns.get(key) !== activeTurn || turnController.signal.aborted) return;
              turnEvents.push(ev);
              const safeEv = projectEvent(ev);
              if (!safeEv) return;
              broadcastSse(
                'chat_event',
                { thread_id: thread, study_id: studyId, source: 'chat', client_id: clientId, turn_id: turnId, mode, sequence: ++sequence, event: safeEv },
                { thread, studyId, clientId, interactive: true },
              );
            },
          });
        } catch {
          if (record?.turn) history.finish(record.turn, 'failed', sanitizePublicFailureMessage('chat_turn'));
          if (!res.writableEnded) {
            sendJson(res, 502, { error: sanitizePublicFailureMessage('chat_turn') });
          }
          return;
        } finally {
          res.removeListener('close', onDisconnect);
          activeChatTurns.delete(key);
        }

        if (!history.online(project) || turnController.signal.aborted) {
          result = { status: 'cancelled', summary: '', transcriptRef: null };
          turnEvents.length = 0;
        }
        const sanitized = sanitizeInteractiveTurnResult(result, turnEvents);
        if (record?.turn) history.finish(record.turn, sanitized.result.status, sanitized.result.summary, sanitized.events);
        if (!res.writableEnded) sendJson(res, 200, { ...envelope, ...sanitized });
        return;
      }

      sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
    };

    const close = async () => {
      for (const active of activeChatTurns.values()) {
        active.controller.abort();
      }
      activeChatTurns.clear();
      await autoMode.stopAll();
      for (const timer of sseTimers) clearInterval(timer);
      sseTimers.clear();
      for (const client of sseClients) {
        try {
          client.res.end();
        } catch { /* ignore */ }
      }
      sseClients.clear();
    };
    return { handleApi, close, ownsGpu: () => autoMode.ownsGpu(),
      busy: () => activeChatTurns.size > 0 || Object.values(autoMode.getAllStatuses()).some(s => s.loop_active) };
  }

  async function route(req: IncomingMessage, res: ServerResponse, url: URL) {
    const match = /^\/api\/projects(?:\/([^/]+)(\/.*)?)?$/.exec(url.pathname);
    if (match) {
      const authenticated = tokensMatch(token, String(req.headers['x-mlstack-token'] ?? ''));
      if (!authenticated && !(req.method === 'GET' && match[2] === '/events/stream' &&
        tokensMatch(streamKey, url.searchParams.get('access') ?? ''))) return sendJson(res, 403, { error: 'Session required' });
      if (!match[1]) {
        if (req.method === 'GET') return sendJson(res, 200, { launch: launch.id, access: streamKey,
          warning: history.warning, projects: history.projects().map(p => ({ id: p.id, root: p.root, online: history.online(p) })) });
        if (req.method !== 'POST') conflict('Invalid method');
        const body = await readJsonBody(req);
        requireConfirmed(body, 'register project');
        const p = history.register(String(body.root ?? ''));
        return sendJson(res, 201, { id: p.id });
      }
    }
    const p = history.projects().find(p => p.id === (match?.[1] ?? launch.id));
    if (!p) return sendJson(res, 404, { error: 'Unknown project' });
    const suffix = match?.[2];
    if (suffix === '/forget' || suffix === '/relink' || suffix === '/setup') {
      if (req.method !== 'POST') conflict('POST required');
      const body = await readJsonBody(req);
      requireConfirmed(body, suffix);
      if (!history.projects().some(row => row.id === p.id && row.identity === p.identity && row.root === p.root))
        conflict('Project changed during request');
      const current = contexts.get(p.id);
      if (current?.busy() || (history.online(p) && jobs(p))) conflict('Project has active work');
      if (suffix === '/setup') {
        if (!history.online(p) || existsSync(join(p.root, '.mlstack')))
          conflict('Setup requires an unchanged directory without existing .mlstack state. Inspect existing state with mlctl.');
        const store = new Store(p.root);
        try { opInit(store); } finally { store.close(); }
        history.acceptSetup(p);
      } else if (suffix === '/forget') {
        if (!history.online(p)) conflict('Relink to verify outstanding jobs before forgetting');
        history.forget(p);
      } else {
        if (history.online(p)) conflict('Only offline projects can be relinked');
        history.register(String(body.root ?? ''), p.id);
      }
      contexts.delete(p.id);
      await current?.close();
      return sendJson(res, 200, {});
    }
    if (match) url.pathname = '/api' + (suffix ?? '');
    const ctx = contexts.get(p.id) ?? context(p);
    contexts.set(p.id, ctx);
    await ctx.handleApi(req, res, url, !!match);
  }

  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (!isAllowedHostHeader(req)) {
          sendJson(res, 403, { error: 'Forbidden Host header (localhost only)' });
          return;
        }
        const urlObj = new URL(req.url ?? '/', 'http://localhost');
        if (urlObj.pathname.startsWith('/api/')) {
          await route(req, res, urlObj);
        } else {
          serveStatic(urlObj.pathname, res);
        }
      } catch (error) {
        const statusCode =
          error && typeof error === 'object' && 'statusCode' in error && typeof (error as { statusCode: unknown }).statusCode === 'number'
            ? (error as { statusCode: number }).statusCode
            : 400;
        const msg = error instanceof Error ? error.message : String(error);
        if (!res.headersSent) {
          sendJson(res, statusCode, { error: msg });
        } else {
          res.end();
        }
      }
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  }).catch(error => { history.db.close(); throw error; });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
  const url = `http://${host === '::1' ? '[::1]' : host}:${actualPort}`;

  const close = async () => {
    await Promise.all([...contexts.values()].map(c => c.close()));
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close(err => (err ? rejectClose(err) : resolveClose()));
    });
    history.db.close();
  };

  return {
    server,
    host,
    port: actualPort,
    url,
    token,
    acpMode,
    acpDetail,
    storageWarning: history.warning,
    close,
  };
}
