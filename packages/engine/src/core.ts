import { evaluationRole } from '@mlstack/contracts';
import { realpathSync, existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import {
  externalImportToRunRecord,
  normalizeHumanApprovalDecision,
  parseMetricsJsonl,
  resolveEvidenceProvenance,
  resolveJobKind,
  validateExternalExperimentImport,
  validateMetrics,
  type ComparabilityTier,
  type Comparison,
  type HumanApprovalDecision,
  type HumanApprovalOutcome,
  type HumanApprovalResult,
  type MetricPoint,
  type RunSpec,
} from '@mlstack/contracts';
import { captureRunArtifacts, selectedArtifactPath } from './artifacts.js';
import { Store, id, now } from './store.js';
import { saveEvidence, readEvidence, readTail, verifyCheckpointRef } from './evidence.js';
import { digestSourceFiles, provenance, executionDigest, projectPath, runWorkspaceRoot, validateSpec } from './provenance.js';
import { assertSafeProjectPath } from './path-safety.js';
import type { Run, Study } from './types.js';

export { runWorkspaceRoot } from './provenance.js';
export { inferSplitRole, parseMetricsJsonl, validateMetrics, type Comparison } from '@mlstack/contracts';

export interface ApprovalRequest { kind: 'run' | 'stop' | 'command'; run_id?: string; spec?: RunSpec; command?: string; timeout?: number; }
export type Confirm = (message: string, request?: ApprovalRequest) => Promise<HumanApprovalResult>;

export function createStudy(store: Store, title: string, hypothesis: string): Study {
  if (!title.trim() || !hypothesis.trim()) throw new Error('Study title and hypothesis are required');
  const study: Study = {
    id: id('study'), title, hypothesis, created_at: now(),
    mode: 'interactive', workflow_mode: 'interactive', status: 'active', protocol_epoch: 1,
    base_ref: null, root_run_id: null, original_baseline_run_ids: null, last_transition: null,
    config: null, pending_unlock: null,
  };
  store.transaction(() => { store.put('studies', study); store.event('study.created', study.id, study); });
  return study;
}

export function buildProposedRun(
  store: Store,
  studyId: string,
  input: unknown,
  options?: { annotations?: Record<string, unknown> | null },
): Run {
  const study = store.study(studyId);
  const spec = validateSpec(input);
  const parentId = spec.parent_run_id ?? spec.baseline_run_id ?? null;
  if (spec.baseline_run_id) store.run(spec.baseline_run_id);
  if (spec.parent_run_id) store.run(spec.parent_run_id);
  for (const file of spec.artifacts ?? []) selectedArtifactPath(store.root, file);
  if (spec.metrics_file) assertSafeProjectPath(store.root, spec.metrics_file, { label: 'Metrics file', requireExisting: false });
  const annotations =
    options?.annotations && typeof options.annotations === 'object' && !Array.isArray(options.annotations) && Object.keys(options.annotations).length > 0
      ? { ...options.annotations }
      : null;
  const run: Run = {
    id: id('run'), study_id: studyId, kind: 'managed', evidence_provenance: 'managed', spec, provenance: provenance(store.root, spec),
    status: 'proposed', ingestion: 'pending', ingestion_error: null, approval_digest: null, approved_at: null,
    created_at: now(), parent_run_id: parentId, worktree_branch: null, worktree_path: null,
    protocol_epoch: study.protocol_epoch ?? 1, diff_stats: null,
    ...(annotations ? { annotations } : {}),
    mlflow: null, mlflow_error: null,
  };
  return run;
}

export function propose(...args: Parameters<typeof buildProposedRun>): Run {
  const [store] = args;
  const run = buildProposedRun(...args);
  store.transaction(() => { store.put('runs', run); store.event('run.proposed', run.id, run); });
  return run;
}

export function approve(store: Store, runId: string, expectedDigest?: string, expectedTransitionId?: string | null): Run {
  return store.transaction(() => {
    const run = store.run(runId);
    if (run.kind !== 'managed' || !['proposed', 'approved'].includes(run.status) || store.jobFor(runId)) throw new Error('Only unlaunched managed runs can be approved');
    if (expectedTransitionId !== undefined && (store.study(run.study_id).last_transition?.id ?? null) !== expectedTransitionId) {
      throw new Error('Study workflow changed while approval was pending. Review again.');
    }
    run.provenance = provenance(store.root, run.spec);
    const digest = executionDigest(run.spec, run.provenance);
    if (expectedDigest && digest !== expectedDigest) {
      throw new Error('Source changed while approval was pending. Review and approve again.');
    }
    run.approval_transition_id = store.study(run.study_id).last_transition?.id ?? null;
    run.approval_digest = digest;
    run.approved_at = now(); run.status = 'approved';
    store.put('runs', run); store.event('run.approved', run.id, { digest: run.approval_digest, author: 'user' });
    return run;
  });
}

const INLINE_EXEC_INTERPRETER_RE = /^(?:sh|bash|zsh|dash|fish|python(?:\d+(?:\.\d+)*)?|node|perl|ruby)$/;
const INLINE_EXEC_FLAG_RE = /^(?:-[a-zA-Z]*[ce]|--eval)$/;

export function formatRunApprovalReview(runId: string, projectRoot: string, spec: RunSpec, sourceDigest: string): string {
  const argvLines = spec.command.map((arg, idx) => `  [${idx}] ${arg}`).join('\n');
  const evalLines = spec.eval_command?.length
    ? `\nEval command argv:\n${spec.eval_command.map((arg, idx) => `  [${idx}] ${arg}`).join('\n')}`
    : '';
  const startupCmd = spec.startup_check?.enabled ? spec.startup_check.command : undefined;
  const startupLines = startupCmd?.length
    ? `\nStartup check command argv:\n${startupCmd.map((arg, idx) => `  [${idx}] ${arg}`).join('\n')}`
    : '';
  const warnings: string[] = [];
  const allCmds = [
    spec.command,
    ...(spec.eval_command ? [spec.eval_command] : []),
    ...(startupCmd?.length ? [startupCmd] : []),
  ];
  for (const cmd of allCmds) {
    const interpreters = cmd
      .map(a => a.split('/').at(-1) ?? '')
      .filter(base => INLINE_EXEC_INTERPRETER_RE.test(base));
    const hasInlineFlag = cmd.some(a => INLINE_EXEC_FLAG_RE.test(a));
    if (hasInlineFlag && interpreters.length > 0) {
      warnings.push(
        `WARNING: Command uses inline code execution (${interpreters[0]} with inline flag). Inspect carefully before confirming.`,
      );
    }
    if (cmd.some(a => a.length > 200)) {
      warnings.push('WARNING: Command contains a long argument (>200 chars). Scroll through the full argv before confirming.');
    }
  }
  const warningBlock = warnings.length ? `\n${[...new Set(warnings)].join('\n')}\n` : '';
  return `Approve run ${runId}?\nProject root: ${projectRoot}\nWorking directory: ${projectRoot}\nCommand argv (${spec.command.length} args):\n${argvLines}${evalLines}${startupLines}${warningBlock}\n${JSON.stringify(spec, null, 2)}\nSource digest: ${sourceDigest}\n`;
}

export const DEFAULT_APPROVAL_DECLINE_COOLDOWN_MS = 5 * 60 * 1000;

export function findRecentApprovalDecline(
  store: Store,
  _runId: string,
  digest: string,
  cooldownMs = DEFAULT_APPROVAL_DECLINE_COOLDOWN_MS,
  nowMs = Date.now(),
): { declined_at: string; digest: string } | null {
  if (cooldownMs <= 0) return null;
  // Query across the ledger (not just aggregate_id: runId) so re-proposing the exact same spec+source cannot bypass cooldown.
  const events = store.events({ type: 'run.declined', limit: 50 });
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    const payload = ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : null;
    if (!payload || payload.digest !== digest) continue;
    // Ignore any legacy/malformed non-refusal records if an explicit outcome was recorded.
    if (typeof payload.outcome === 'string' && payload.outcome !== 'refused') continue;
    const ts = typeof payload.declined_at === 'string' ? payload.declined_at : ev.created_at;
    const declinedMs = Date.parse(ts);
    if (Number.isFinite(declinedMs) && nowMs - declinedMs < cooldownMs) {
      return { declined_at: ts, digest };
    }
  }
  return null;
}

export function recordNonApprovedRunOutcome(
  store: Store,
  runId: string,
  digest: string,
  decision: HumanApprovalDecision,
): void {
  const stamp = now();
  store.transaction(() => {
    if (decision.outcome === 'refused') {
      store.event('run.declined', runId, {
        author: 'user',
        outcome: 'refused',
        digest,
        declined_at: stamp,
        ...(decision.reason ? { reason: decision.reason } : {}),
      });
      return;
    }
    const eventType =
      decision.outcome === 'expired'
        ? 'run.approval_expired'
        : decision.outcome === 'cancelled'
          ? 'run.approval_cancelled'
          : 'run.approval_display_failed';
    store.event(eventType, runId, {
      author: 'user',
      outcome: decision.outcome,
      digest,
      recorded_at: stamp,
      ...(decision.reason ? { reason: decision.reason } : {}),
      ...(decision.exit_code !== undefined ? { exit_code: decision.exit_code } : {}),
    });
  });
}

export interface RunApprovalOutcomeResult {
  approved: boolean;
  outcome: HumanApprovalOutcome;
  reason?: string;
  run?: Run;
}

export async function approveWithOutcome(
  store: Store,
  runId: string,
  confirm: Confirm,
  options: { declineCooldownMs?: number; nowMs?: number } = {},
): Promise<RunApprovalOutcomeResult> {
  const run = store.run(runId);
  if (run.kind !== 'managed' || !['proposed', 'approved'].includes(run.status) || store.jobFor(runId)) {
    throw new Error('Only unlaunched managed runs can be approved');
  }
  const source = provenance(store.root, run.spec);
  const digest = executionDigest(run.spec, source);
  const transitionId = store.study(run.study_id).last_transition?.id ?? null;
  const cooldownMs = options.declineCooldownMs ?? DEFAULT_APPROVAL_DECLINE_COOLDOWN_MS;
  const recentDecline = findRecentApprovalDecline(store, runId, digest, cooldownMs, options.nowMs);
  if (recentDecline) {
    throw new Error(
      `Approval for run ${runId} with this exact specification and source was recently declined (${recentDecline.declined_at}). Revise the run specification or source before requesting approval again.`,
    );
  }
  const decision = normalizeHumanApprovalDecision(
    await confirm(formatRunApprovalReview(runId, store.root, run.spec, source.source_digest), {
      kind: 'run',
      run_id: runId,
      spec: run.spec,
    }),
  );
  if (decision.outcome !== 'approved') {
    recordNonApprovedRunOutcome(store, runId, digest, decision);
    if (decision.outcome === 'display_failed') {
      throw Object.assign(
        new Error(decision.reason || 'The approval dialog could not display and confirm the complete review.'),
        { outcome: 'display_failed' as const },
      );
    }
    return {
      approved: false,
      outcome: decision.outcome,
      ...(decision.reason ? { reason: decision.reason } : {}),
    };
  }
  const approvedRun = approve(store, runId, digest, transitionId);
  return { approved: true, outcome: 'approved', run: approvedRun };
}

export async function approveWithConfirmation(
  store: Store,
  runId: string,
  confirm: Confirm,
  options: { declineCooldownMs?: number; nowMs?: number } = {},
): Promise<boolean> {
  const res = await approveWithOutcome(store, runId, confirm, options);
  return res.approved;
}

export function assertApproval(store: Store, run: Run): void {
  if (!run.approval_digest || !run.provenance || !run.approved_at) throw new Error('Explicit approval is required before launch');
  if (executionDigest(run.spec, provenance(store.root, run.spec)) !== run.approval_digest) throw new Error('Source or run specification changed since approval. Approve the run again.');
}

export const runDirectory = (store: Store, runId: string) => join(store.state, 'runs', runId);

export function metricsPath(store: Store, run: Run): string {
  const workspace = runWorkspaceRoot(store, run);
  return run.spec.metrics_file ? projectPath(workspace, run.spec.metrics_file) : join(runDirectory(store, run.id), 'metrics.json');
}

export function snapshotSource(store: Store, run: Run): void {
  const workspace = runWorkspaceRoot(store, run);
  const dest = join(runDirectory(store, run.id), 'source');
  for (const file of run.provenance?.files ?? []) {
    const source = projectPath(workspace, file);
    const target = join(dest, relative(workspace, source));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
  if (!run.provenance || digestSourceFiles(dest, run.provenance.files) !== run.provenance.source_digest) {
    throw new Error('Archived source changed during capture');
  }
  writeFileSync(join(runDirectory(store, run.id), 'spec.json'), JSON.stringify({ spec: run.spec, provenance: run.provenance, approved_at: run.approved_at }, null, 2));
}

export function captureAfterIngest(store: Store, runId: string): void {
  try { captureRunArtifacts(store, runId, { refresh: true }); }
  catch (error) { store.transaction(() => { const run = store.run(runId); run.capture_error = error instanceof Error ? error.message : String(error); store.put('runs', run); store.event('artifacts.error', runId, { error: run.capture_error }); }); }
}

export function metricsJsonlPath(store: Store, run: Run): string {
  if (run.spec.metrics_file?.endsWith('.jsonl')) {
    return projectPath(runWorkspaceRoot(store, run), run.spec.metrics_file);
  }
  return join(runDirectory(store, run.id), 'metrics.jsonl');
}

export function trainMetricsJsonlPath(store: Store, run: Run): string {
  return join(runDirectory(store, run.id), 'train.metrics.jsonl');
}

/**
 * Extract finite numeric metrics from captured stdout/stderr logs using opt-in `metrics_regex` patterns.
 * Supports named capture groups `(?<value>...)` (and optional `(?<step>\d+)`) or capture group 1.
 */
export function extractMetricsFromLogs(
  stdoutText: string,
  stderrText: string,
  metricsRegex: Record<string, string>,
): MetricPoint[] {
  const compiled = Object.entries(metricsRegex).map(([name, pattern]) => ({
    name,
    regex: new RegExp(pattern),
    autoStep: 0,
  }));
  const deduped = new Map<string, MetricPoint>();
  const combinedLines = [
    ...(stdoutText ? stdoutText.split(/\r?\n/) : []),
    ...(stderrText ? stderrText.split(/\r?\n/) : []),
  ];
  for (const line of combinedLines) {
    if (!line) continue;
    for (const entry of compiled) {
      const match = entry.regex.exec(line);
      if (!match) continue;
      const rawVal = match.groups?.value ?? match[1];
      if (rawVal === undefined) continue;
      const value = Number(rawVal);
      if (!Number.isFinite(value)) continue;
      let step: number;
      const rawStep = match.groups?.step;
      if (rawStep !== undefined && /^\d+$/.test(rawStep)) {
        const parsedStep = Number(rawStep);
        step = Number.isSafeInteger(parsedStep) && parsedStep >= 0 ? parsedStep : entry.autoStep++;
      } else {
        step = entry.autoStep++;
      }
      deduped.set(JSON.stringify([entry.name, step]), { name: entry.name, value, step });
    }
  }
  return [...deduped.values()];
}

function readBoundedLogFile(filePath: string): string {
  if (!existsSync(filePath)) return '';
  if (statSync(filePath).size > 32 * 1024 * 1024) throw new Error(`Log file exceeds 32 MiB: ${filePath}`);
  return readFileSync(filePath, 'utf8');
}

export function readLiveMetrics(store: Store, run: Run, overridePath?: string): MetricPoint[] {
  const defaultJsonl = metricsJsonlPath(store, run);
  const jsonl = overridePath ?? defaultJsonl;
  if (!existsSync(jsonl)) {
    if ((!overridePath || overridePath === defaultJsonl) && run.spec.metrics_regex) {
      try {
        const dir = runDirectory(store, run.id);
        return extractMetricsFromLogs(
          readTail(join(dir, 'stdout.log'), 262144).text,
          readTail(join(dir, 'stderr.log'), 262144).text,
          run.spec.metrics_regex,
        );
      } catch {
        return [];
      }
    }
    return [];
  }
  try {
    if (realpathSync(jsonl) !== jsonl || statSync(jsonl).nlink !== 1) return [];
    if (statSync(jsonl).size > 32 * 1024 * 1024) return [];
    const raw = readFileSync(jsonl, 'utf8');
    if (!raw.trim()) return [];
    // Tolerate partial trailing line and deduplicate (name, step) for live watchdog monitoring.
    const lines = raw.split(/\r?\n/);
    const deduped = new Map<string, MetricPoint>();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (!line) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { if (i === lines.length - 1) break; continue; }
      if (!parsed || typeof parsed !== 'object') continue;
      const obj = parsed as Record<string, unknown>;
      const items: Record<string, unknown>[] =
        'metrics' in obj && obj.metrics && typeof obj.metrics === 'object' && !Array.isArray(obj.metrics)
          ? Object.entries(obj.metrics as Record<string, unknown>).map(([name, value]) => ({ name, value, step: obj.step, timestamp: obj.timestamp }))
          : [obj];
      for (const p of items) {
        if (typeof p.name === 'string' && p.name.trim() && typeof p.value === 'number' && Number.isFinite(p.value) &&
            typeof p.step === 'number' && Number.isSafeInteger(p.step) && p.step >= 0) {
          deduped.set(JSON.stringify([p.name, p.step]), {
            name: p.name, value: p.value, step: p.step,
            ...(typeof p.timestamp === 'number' && Number.isSafeInteger(p.timestamp) && p.timestamp >= 0 ? { timestamp: p.timestamp } : {}),
          });
        }
      }
    }
    return [...deduped.values()];
  } catch {
    return [];
  }
}

export function ingest(store: Store, runId: string): { status: string; points: number; error?: string } {
  const run = store.run(runId);
  if (run.kind === 'imported') throw new Error('Imported evidence is read-only. Re-import to refresh it.');
  if (['proposed', 'approved', 'active'].includes(run.status)) throw new Error('Ingestion waits until execution has finished');
  const dir = runDirectory(store, run.id); mkdirSync(dir, { recursive: true });
  try {
    const jsonPath = metricsPath(store, run);
    const jsonlPath = metricsJsonlPath(store, run);
    const trainJsonlPath = trainMetricsJsonlPath(store, run);
    const isTwoPhase = !!(run.spec.eval_command && run.spec.eval_command.length > 0);
    const isConfiguredJsonl = !!run.spec.metrics_file?.endsWith('.jsonl');
    const hasJson = !isConfiguredJsonl && existsSync(jsonPath);
    const rawJsonl = existsSync(jsonlPath) ? (statSync(jsonlPath).size > 32 * 1024 * 1024 ? (() => { throw new Error('Metrics document exceeds 32 MiB'); })() : readFileSync(jsonlPath, 'utf8')) : '';
    const hasNonEmptyJsonl = rawJsonl.trim().length > 0;
    const hasJsonl = isConfiguredJsonl ? existsSync(jsonlPath) : hasNonEmptyJsonl;
    const rawTrainJsonl = isTwoPhase && existsSync(trainJsonlPath)
      ? (statSync(trainJsonlPath).size > 32 * 1024 * 1024 ? (() => { throw new Error('Train metrics document exceeds 32 MiB'); })() : readFileSync(trainJsonlPath, 'utf8'))
      : '';
    const hasTrainJsonl = rawTrainJsonl.trim().length > 0;

    const merged = new Map<string, MetricPoint>();
    const sources: string[] = [];
    if (hasTrainJsonl) {
      // In two-phase train -> eval mode, train phase may contribute auxiliary series (e.g. train_loss),
      // but can NEVER supply or overwrite the primary evaluation metric.
      const trainDoc = parseMetricsJsonl(rawTrainJsonl);
      for (const point of trainDoc.metrics) {
        if (point.name === run.spec.metric) continue;
        merged.set(JSON.stringify([point.name, point.step]), point);
      }
      sources.push(trainJsonlPath);
    }
    if (hasJsonl) {
      const jsonlDoc = parseMetricsJsonl(rawJsonl);
      for (const point of jsonlDoc.metrics) {
        merged.set(JSON.stringify([point.name, point.step]), point);
      }
      sources.push(jsonlPath);
    }
    if (hasJson) {
      if (statSync(jsonPath).size > 32 * 1024 * 1024) throw new Error('Metrics document exceeds 32 MiB');
      const jsonDoc = validateMetrics(JSON.parse(readFileSync(jsonPath, 'utf8')));
      for (const point of jsonDoc.metrics) {
        merged.set(JSON.stringify([point.name, point.step]), point);
      }
      sources.push(jsonPath);
    }
    if (merged.size === 0 && !hasJson && !hasJsonl && !hasTrainJsonl && run.spec.metrics_regex) {
      const stdoutText = readBoundedLogFile(join(dir, 'stdout.log'));
      const stderrText = readBoundedLogFile(join(dir, 'stderr.log'));
      const regexPoints = extractMetricsFromLogs(stdoutText, stderrText, run.spec.metrics_regex);
      for (const point of regexPoints) {
        merged.set(JSON.stringify([point.name, point.step]), point);
      }
      if (regexPoints.length > 0) {
        sources.push('stdout/stderr (metrics_regex)');
      }
    }
    if (merged.size === 0) {
      store.transaction(() => {
        const current = store.run(run.id); current.ingestion = 'not_available'; current.ingestion_error = null;
        if (current.mlflow) current.mlflow_error = 'Metric evidence is unavailable; MLflow still points to the previous captured revision';
        store.put('runs', current); store.event('metrics.unavailable', run.id, {});
        // Still record eval_peeks when a completed eval run ran to completion even without structured metrics.
        const datasetVersion = current.spec.protocol.dataset;
        const splitDigest = current.spec.split_digest ?? current.spec.protocol.split;
        const isEvalRun = resolveJobKind(current.spec) === 'eval' || Boolean(current.spec.eval_command?.length);
        if (current.status === 'completed' && isEvalRun && datasetVersion && splitDigest) {
          const role = evaluationRole(current.spec);
          store.recordEvalPeek(datasetVersion, splitDigest, role, current.id);
        }
      });
      captureAfterIngest(store, run.id);
      return { status: 'not_available', points: 0 };
    }
    const doc = validateMetrics({ schema_version: 1, metrics: [...merged.values()] });
    const sourceLabel = sources.join(' + ');
    const primaryPts = doc.metrics.filter(p => p.name === run.spec.metric).sort((a, b) => a.step - b.step);
    const primaryFinal = primaryPts.at(-1)?.value ?? null;
    const primaryBest = primaryPts.length > 0
      ? (run.spec.direction === 'maximize'
        ? Math.max(...primaryPts.map(p => p.value))
        : Math.min(...primaryPts.map(p => p.value)))
      : null;
    const jobForSummary = store.jobFor(run.id);
    let wallSecSummary: number | null = jobForSummary?.final_wall_time_sec ?? jobForSummary?.telemetry?.wall_time_sec ?? null;
    if (wallSecSummary === null && jobForSummary?.started_at && jobForSummary.finished_at) {
      const sMs = Date.parse(jobForSummary.started_at);
      const eMs = Date.parse(jobForSummary.finished_at);
      if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs >= sMs) {
        wallSecSummary = Math.round(((eMs - sMs) / 1000) * 100) / 100;
      }
    }

    writeFileSync(join(dir, 'metrics.snapshot.json'), JSON.stringify(doc, null, 2));
    const evidence = saveEvidence(store, run.id, 'metrics', doc);
    store.transaction(() => {
      const current = store.run(run.id);
      if (current.mlflow && current.metrics_evidence?.sha256 !== evidence.sha256) current.mlflow_error = 'Metric evidence changed; sync MLflow to publish the latest revision';
      current.metrics_evidence = evidence;
      current.ingestion = 'complete';
      current.ingestion_error = null;
      current.summary_metrics = {
        primary_final: primaryFinal,
        primary_best: primaryBest,
        wall_time_sec: wallSecSummary,
      };
      store.put('runs', current); store.event('metrics.ingested', run.id, { points: doc.metrics.length, source: sourceLabel });
      const datasetVersion = current.spec.protocol.dataset;
      const splitDigest = current.spec.split_digest ?? current.spec.protocol.split;
      const observedPrimary = doc.metrics.some(p => p.name === current.spec.metric);
      if (datasetVersion && splitDigest && (observedPrimary || current.status === 'completed')) {
        const role = evaluationRole(current.spec);
        store.recordEvalPeek(datasetVersion, splitDigest, role, current.id);
      }
    });
    captureAfterIngest(store, run.id);
    return { status: 'complete', points: doc.metrics.length };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    store.transaction(() => {
      const current = store.run(run.id); current.ingestion = 'error'; current.ingestion_error = message;
      if (current.mlflow) current.mlflow_error = 'Metric ingestion failed; MLflow still points to the previous captured revision';
      store.put('runs', current); store.event('metrics.error', run.id, { error: message });
    });
    captureAfterIngest(store, run.id);
    return { status: 'error', points: 0, error: message };
  }
}

export function metricPoints(store: Store, run: Run): MetricPoint[] {
  if (run.ingestion !== 'complete') return [];
  if (run.metrics_evidence) return validateMetrics(readEvidence(store, run.metrics_evidence)).metrics;
  const path = join(runDirectory(store, run.id), 'metrics.snapshot.json');
  return validateMetrics(JSON.parse(readFileSync(path, 'utf8'))).metrics;
}

export function finalPrimaryMetric(store: Store, run: Run): number | null {
  if (run.ingestion !== 'complete') return null;
  if (run.summary_metrics && run.summary_metrics.primary_final !== undefined) {
    return run.summary_metrics.primary_final;
  }
  try {
    const pts = metricPoints(store, run).filter(p => p.name === run.spec.metric).sort((a, b) => a.step - b.step);
    return pts.at(-1)?.value ?? null;
  } catch {
    return null;
  }
}

export function comparisonFacts(store: Store, leftId: string, rightId: string): Omit<Comparison, 'id' | 'created_at'> {
  if (leftId === rightId) throw new Error('Select two different runs');
  const runs = [store.run(leftId), store.run(rightId)] as const;
  const [left, right] = runs;
  const reasons: string[] = []; let mismatch = false; let missing = false;
  for (const field of ['dataset', 'split', 'evaluation'] as const) {
    const a = left.spec.protocol[field]; const b = right.spec.protocol[field];
    if (!a || !b) { missing = true; reasons.push(`Unknown ${field} identity`); }
    else if (a !== b) { mismatch = true; reasons.push(`Different ${field}: ${a} / ${b}`); }
  }
  const leftEpoch = left.protocol_epoch ?? 1;
  const rightEpoch = right.protocol_epoch ?? 1;
  if (leftEpoch !== rightEpoch) {
    mismatch = true; reasons.push(`Different protocol_epoch: ${leftEpoch} / ${rightEpoch}`);
  }
  if (left.spec.split_digest && right.spec.split_digest && left.spec.split_digest !== right.spec.split_digest) {
    mismatch = true; reasons.push(`Different split_digest: ${left.spec.split_digest} / ${right.spec.split_digest}`);
  }
  if (left.spec.metric !== right.spec.metric || left.spec.direction !== right.spec.direction) {
    mismatch = true; reasons.push('Different primary metric or optimization direction');
  }
  const warnings: string[] = [];
  const leftProv = resolveEvidenceProvenance(left);
  const rightProv = resolveEvidenceProvenance(right);
  if (leftProv === 'reported' || rightProv === 'reported') {
    warnings.push(
      `Includes unverified reported provenance (${left.id}=${leftProv}, ${right.id}=${rightProv}); reproduce under Engine before promotion.`,
    );
  } else if (leftProv !== rightProv) {
    warnings.push(`Mixed evidence provenance: ${left.id}=${leftProv} / ${right.id}=${rightProv}`);
  }
  if (Boolean(left.spec.split_digest) !== Boolean(right.spec.split_digest)) {
    warnings.push('Partial split_digest coverage: only one run declares split_digest');
  }
  const leftRole = evaluationRole(left.spec);
  const rightRole = evaluationRole(right.spec);
  if (leftRole !== rightRole) {
    warnings.push(`Holdout/split_role mismatch: ${leftRole} / ${rightRole}`);
  }
  let seedMismatch = false;
  if (left.spec.seed !== undefined && right.spec.seed !== undefined && left.spec.seed !== right.spec.seed) {
    seedMismatch = true;
    warnings.push(`Different seeds: ${left.spec.seed} / ${right.spec.seed}`);
  } else if ((left.spec.seed !== undefined) !== (right.spec.seed !== undefined)) {
    seedMismatch = true;
    warnings.push(`Seed mismatch: only one run declares a seed (${left.spec.seed ?? 'none'} / ${right.spec.seed ?? 'none'})`);
  }
  const values = runs.map(run => {
    let points: MetricPoint[] = [];
    try { points = metricPoints(store, run).filter(p => p.name === run.spec.metric).sort((a, b) => b.step - a.step); }
    catch (error) { reasons.push(`Metric evidence unreadable for ${run.id}: ${error instanceof Error ? error.message : String(error)}`); }
    const point = points[0];
    if (!point) { missing = true; reasons.push(`Primary metric unavailable for ${run.id}`); }
    if (run.status !== 'completed') { missing = true; reasons.push(`${run.id} execution is ${run.status}`); }
    return { run_id: run.id, metric: run.spec.metric, value: point?.value ?? null, step: point?.step ?? null };
  });
  const leftStep = values[0]?.step ?? null;
  const rightStep = values[1]?.step ?? null;
  const budgetDiffers = leftStep !== null && rightStep !== null && leftStep !== rightStep;
  if (budgetDiffers) {
    warnings.push(`Different evaluation step/budget: ${leftStep} / ${rightStep}`);
  }
  const compatibility = mismatch ? 'not_directly_comparable' : missing ? 'insufficient_information' : 'comparable';
  const comparabilityTier: ComparabilityTier = compatibility !== 'comparable'
    ? 'unmatched'
    : budgetDiffers
      ? 'label_matched_budget_differs'
      : seedMismatch
        ? 'label_matched_unpaired'
        : 'strict_matched';
  const a = values[0]?.value; const b = values[1]?.value;
  const delta = left.spec.metric === right.spec.metric && left.spec.direction === right.spec.direction && typeof a === 'number' && typeof b === 'number' ? b - a : null;
  let interpretation = 'Evidence does not support a direct improvement claim.';
  if (compatibility === 'comparable' && delta !== null) {
    const better = left.spec.direction === 'maximize' ? delta > 0 : delta < 0;
    interpretation = delta === 0 ? 'The selected final metric values are equal.' : `The second run has a ${better ? 'better' : 'worse'} final observed metric. This alone does not establish repeatability or statistical significance.`;
  }
  return { run_ids: [leftId, rightId], metric: left.spec.metric, compatibility, comparability_tier: comparabilityTier, warnings, reasons, values, delta, interpretation };
}

export function compare(store: Store, leftId: string, rightId: string): Comparison {
  const result: Comparison = { id: id('comparison'), created_at: now(), ...comparisonFacts(store, leftId, rightId) };
  store.transaction(() => { store.put('comparisons', result); store.event('comparison.created', result.id, result); });
  return result;
}

export interface FinalistImportBindingInput {
  study: Study;
  spec: Pick<RunSpec, 'protocol' | 'split_role' | 'split_digest' | 'seed' | 'parent_run_id'>;
  protocol_epoch: number;
  source_digest?: string;
  checkpoint_sha256?: string;
}

export interface FinalistImportBinding {
  source_digest: string;
  checkpoint_sha256: string | null;
  frozen_at: string;
}

/**
 * Shared Engine import policy enforced by both `importExternalRun` and external
 * tracking adapters (such as MLflow): binds post-freeze imports to a frozen finalist
 * and verifies that any recorded finalist checkpoint bytes remain intact on disk.
 */
export function validateFinalistImportBinding(
  store: Store,
  input: FinalistImportBindingInput,
): FinalistImportBinding | undefined {
  const { study, spec, protocol_epoch } = input;
  if (!study.finalists) return undefined;
  const role = evaluationRole(spec);
  const finalist = study.finalists.runs.find(f => f.run_id === spec.parent_run_id);
  if (role === 'validation' || study.finalists.protocol_epoch !== protocol_epoch || !finalist) {
    throw new Error('After freeze only protected imports linked to a frozen finalist are allowed');
  }
  const parent = store.run(finalist.run_id);
  if (finalist.checkpoints.length > 1 && new Set(finalist.checkpoints.map(c => c.sha256)).size > 1) {
    throw new Error(`Frozen finalist ${finalist.run_id} has ambiguous checkpoint hashes`);
  }
  const checkpoint = finalist.checkpoints[0]?.sha256;
  if (
    parent.provenance?.source_digest !== finalist.source_digest ||
    input.source_digest !== finalist.source_digest ||
    input.checkpoint_sha256 !== checkpoint ||
    parent.spec.protocol.dataset !== spec.protocol.dataset ||
    (spec.seed ?? null) !== finalist.seed
  ) {
    throw new Error('Protected import does not match frozen source, checkpoint, dataset or seed');
  }
  for (const ckpt of finalist.checkpoints) {
    const state = verifyCheckpointRef(store, ckpt);
    if (state !== 'verified') {
      throw new Error(`Frozen finalist ${finalist.run_id} checkpoint is ${state} on disk: ${ckpt.path}`);
    }
  }
  return {
    source_digest: finalist.source_digest,
    checkpoint_sha256: checkpoint ?? null,
    frozen_at: study.finalists.frozen_at,
  };
}

/** Record protected split access (`holdout` / `test`) inside an active import transaction. */
export function recordProtectedImportEvalPeek(store: Store, run: Pick<Run, 'id' | 'spec'>): void {
  const role = evaluationRole(run.spec);
  if (role !== 'validation') {
    store.recordEvalPeek(
      run.spec.protocol.dataset ?? 'unknown',
      run.spec.split_digest ?? run.spec.protocol.split ?? 'unknown',
      role,
      run.id,
    );
  }
}

/**
 * Validate and persist an externally supplied or historical experiment run into `ledger.db`
 * with explicit `evidence_provenance` (`reported` | `imported` | `reproduced`) and immutable
 * metric evidence. Keeps `kind: 'imported'` for backward compatibility with v2/v3 ledgers.
 */
export function importExternalRun(store: Store, studyId: string, input: unknown): Run {
  const study = store.study(studyId);
  const validated = validateExternalExperimentImport(input);
  if (validated.parent_run_id) store.run(validated.parent_run_id);
  const runId = id('run');
  const createdAt = now();
  const { run: baseRecord, metrics } = externalImportToRunRecord(validated, {
    runId,
    studyId,
    createdAt,
    defaultProtocolEpoch: study.protocol_epoch ?? 1,
  });
  const checkSelection = (fresh: Study) =>
    validateFinalistImportBinding(store, {
      study: fresh,
      spec: baseRecord.spec,
      protocol_epoch: baseRecord.protocol_epoch ?? 1,
      source_digest: validated.source_digest,
      checkpoint_sha256: validated.checkpoint_sha256,
    });
  checkSelection(study);
  const doc = validateMetrics({ schema_version: 1, metrics });
  const dir = runDirectory(store, runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'metrics.snapshot.json'), JSON.stringify(doc, null, 2));
  const evidence = saveEvidence(store, runId, 'metrics', doc);
  const run: Run = {
    ...baseRecord,
    metrics_evidence: evidence,
    approval_digest: null,
    approved_at: null,
    worktree_branch: null,
    worktree_path: null,
    diff_stats: null,
    mlflow: null,
    mlflow_error: null,
  };
  store.transaction(() => {
    const binding = checkSelection(store.study(studyId));
    if (binding) run.final_evaluation = binding;
    store.put('runs', run);
    recordProtectedImportEvalPeek(store, run);
    store.event('run.imported', run.id, {
      study_id: studyId,
      evidence_provenance: run.evidence_provenance,
      points: doc.metrics.length,
      import_source: run.import_source,
    });
  });
  return run;
}
