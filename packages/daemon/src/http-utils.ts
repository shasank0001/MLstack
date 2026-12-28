import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename } from 'node:path';
import { evaluationRole, resolveJobKind } from '@mlstack/contracts';
import {
  metricsJsonlPath,
  metricsPath,
  readCaptureManifest,
  Store,
  validatePersistedAutonomousStudyConfig,
  validateRelativeWorktreePath,
  type Job,
  type Run,
  type Study,
} from '@mlstack/engine';
import {
  assembleStudyReportData,
  type AgentPermissionMode,
  type StudyStatePacket,
} from '@mlstack/autonomy';
import { opListRuns, opShowRun } from '@mlstack/cli';
import { sanitizeBrowserText } from './sanitize.js';

export const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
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

export function parseOptionalAgentConfigId(raw: unknown, field: 'provider' | 'model' | 'effort'): string | null {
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

export function sanitizeUri(raw: string): string {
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

export function projectBrowserJob(job: Job, fallbackJobKind?: ReturnType<typeof resolveJobKind>) {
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

export function sanitizeLedgerEventPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const obj = payload as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  if (typeof obj.reason_code === 'string' && obj.next_state && typeof obj.next_state === 'object') {
    const state = obj.next_state as Record<string, unknown>;
    safe.reason_code = sanitizeBrowserText(obj.reason_code).slice(0, 80);
    for (const key of ['workflow_mode', 'authority_mode', 'study_status']) {
      if (typeof state[key] === 'string') safe[key] = sanitizeBrowserText(state[key]).slice(0, 64);
    }
  }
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

export function projectLedgerEvent<
  T extends { seq: number; id: string; type: string; aggregate_id: string; payload: unknown; created_at: string },
>(ev: T) {
  const payload = sanitizeLedgerEventPayload(ev.payload);
  // Never expose the full attempt identity, grant, worktree or provider input.
  if (ev.type.startsWith('auto_mode.') && ev.payload && typeof ev.payload === 'object') {
    const raw = ev.payload as Record<string, unknown>;
    if (ev.type === 'auto_mode.attempt' && raw.phase === 'backoff' &&
        Number.isSafeInteger(raw.retry_count) && Number.isSafeInteger(raw.retry_limit)) {
      Object.assign(payload, { phase: 'backoff', retry_count: raw.retry_count, retry_limit: raw.retry_limit });
    }
    if (ev.type === 'auto_mode.turn_started' && Number.isSafeInteger(raw.max_proposed_runs)) {
      payload.max_proposed_runs = raw.max_proposed_runs;
    }
    if ((ev.type === 'auto_mode.job_dispatched' || ev.type === 'auto_mode.checkpoint_eval_dispatched') &&
        typeof raw.run_id === 'string' && /^run-[a-f0-9-]{12}$/.test(raw.run_id)) {
      payload.run_id = raw.run_id;
    }
  }
  return {
    seq: ev.seq,
    id: ev.id,
    type: ev.type,
    aggregate_id: ev.aggregate_id,
    payload,
    created_at: ev.created_at,
  };
}

export function resolveStepProvenance(store: Store, run: Run): 'training_step' | 'observation_order' {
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

export function buildRunsListPayload(
  store: Store,
  options: { studyId?: string; status?: string; limit?: number },
) {
  const listed = opListRuns(store, options);
  const runs = listed.runs.map(item => {
    const full = store.run(item.id);
    const role = evaluationRole(full.spec);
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
      protocol: {
        dataset: full.spec.protocol.dataset,
        split: full.spec.protocol.split,
        evaluation: full.spec.protocol.evaluation,
      },
      split_digest: full.spec.split_digest,
      split_role: role,
      kind: full.kind,
      evidence_provenance: full.evidence_provenance ?? (full.kind === 'imported' ? 'imported' : 'managed'),
      job_kind: resolveJobKind(full.spec),
      seed: full.spec.seed ?? null,
      created_at: full.created_at,
      ingestion_error: full.ingestion_error ? sanitizeBrowserText(full.ingestion_error) : null,
      wall_time_sec: full.summary_metrics?.wall_time_sec ?? full.diagnostics?.wall_time_sec ?? null,
      // Preserve opListRuns' protected-score boundary even for summary-only imports.
      final_value: role === 'validation' ? item.final_metric?.value ?? full.summary_metrics?.primary_final ?? null : null,
      final_step: item.final_metric?.step ?? null,
    };
  });
  return { total: listed.total, runs };
}

export function buildRunDetailPayload(store: Store, runId: string) {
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
  const eventMap = new Map<number, ReturnType<Store['events']>[number]>();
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
          ...(run.diagnostics.error_slices
            ? {
                error_slices: {
                  schema_version: run.diagnostics.error_slices.schema_version,
                  source_path: basename(run.diagnostics.error_slices.source_path),
                  slices: run.diagnostics.error_slices.slices.slice(0, 64).map(entry => ({
                    slice: sanitizeBrowserText(entry.slice).slice(0, 120),
                    metric: sanitizeBrowserText(entry.metric).slice(0, 80),
                    value: entry.value,
                    count: entry.count,
                    ...(entry.worst_examples
                      ? { worst_examples: entry.worst_examples.slice(0, 5).map(ex => sanitizeBrowserText(ex).slice(0, 160)) }
                      : {}),
                  })),
                  worst_slices: run.diagnostics.error_slices.worst_slices.slice(0, 16).map(entry => ({
                    slice: sanitizeBrowserText(entry.slice).slice(0, 120),
                    metric: sanitizeBrowserText(entry.metric).slice(0, 80),
                    value: entry.value,
                    count: entry.count,
                    ...(entry.worst_examples
                      ? { worst_examples: entry.worst_examples.slice(0, 5).map(ex => sanitizeBrowserText(ex).slice(0, 160)) }
                      : {}),
                  })),
                },
              }
            : {}),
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

export function sanitizeLogStream(stream: { text: string; truncated?: boolean; bytes?: number; error?: string }) {
  return {
    text: sanitizeBrowserText(stream.text),
    ...(stream.truncated !== undefined ? { truncated: stream.truncated } : {}),
    ...(stream.bytes !== undefined ? { bytes: stream.bytes } : {}),
    ...(stream.error ? { error: sanitizeBrowserText(stream.error) } : {}),
  };
}

export function buildStudyReportPayload(store: Store, studyId: string) {
  const reportData = assembleStudyReportData(store, studyId, { includeLiveMetrics: true });
  const runs = store.runsForStudy(studyId);
  const runIds = new Set(runs.map(r => r.id));
  const jobs = store
    .list<Job>('jobs')
    .filter(j => runIds.has(j.run_id))
    .map(j => projectBrowserJob(j));
  return { report: reportData, jobs };
}

export function parseMode(raw: unknown): AgentPermissionMode {
  if (raw === 'discuss' || raw === 'plan' || raw === 'act') return raw;
  throw Object.assign(new Error(`Invalid mode: ${String(raw)} (expected discuss, plan, or act)`), { statusCode: 400 });
}

export function emptyOnboardingPacket(): StudyStatePacket {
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

export function requireConfirmed(body: Record<string, unknown>, actionName: string): void {
  if (body.confirmed !== true) {
    throw Object.assign(
      new Error(`Explicit human confirmation (confirmed: true) is required for ${actionName}`),
      { statusCode: 400 },
    );
  }
}

export function decodeSegment(raw: string): string {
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

export function resolveValidatedChatStudyPaths(study: Study): { mutablePaths: string[]; immutablePaths: string[] } {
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
