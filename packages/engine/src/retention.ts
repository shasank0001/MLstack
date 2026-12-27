import { existsSync, readdirSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  objectiveValue,
  resolveJobKind,
  type Comparison,
  type Protocol,
} from '@mlstack/contracts';
import { now, type Store } from './store.js';
import { finalPrimaryMetric, runDirectory, runWorkspaceRoot } from './core.js';
import { evidenceState } from './evidence.js';
import { verifiedSearchRun } from './finalists.js';
import { removeRunWorktree } from './worktree.js';
import type { Job, Run, Study } from './types.js';

export type RetentionProtectionReason =
  | 'root_baseline'
  | 'adopted_baseline'
  | 'current_baseline'
  | 'original_baseline'
  | 'frozen_finalist'
  | 'frozen_finalist_checkpoint'
  | 'cross_study_frozen_finalist'
  | 'cross_study_baseline'
  | 'comparison_reference'
  | 'promoted_comparison_reference'
  | 'confirmation_cohort'
  | 'confirmation_reference'
  | 'pending_ingestion'
  | 'non_terminal_run'
  | 'non_terminal_job'
  | 'checkpoint_consumer'
  | 'cross_study_checkpoint_consumer'
  | 'pending_checkpoint_eval'
  | 'cross_study_pending_checkpoint_eval'
  | 'pinned_run_checkpoint_dependency'
  | 'latest_run'
  | 'top_k'
  | 'conservative_unknown_objective';

export interface ProtectedRunInfo {
  run_id: string;
  reasons: RetentionProtectionReason[];
  checkpoint_bytes: number;
  worktree_bytes: number;
  total_bytes: number;
}

export interface EvictedRunInfo {
  run_id: string;
  checkpoints_evicted: boolean;
  partial_checkpoint_eviction?: boolean;
  evicted_checkpoint_paths: string[];
  remaining_checkpoint_paths?: string[];
  checkpoint_bytes: number;
  worktree_evicted: boolean;
  worktree_bytes: number;
  total_bytes: number;
  evicted_at: string | null;
}

export interface RetentionHooks {
  onBeforePrune?: (runId: string) => void;
  removePath?: (targetPath: string, kind: 'checkpoint' | 'worktree', runId: string) => void;
}

export interface RetentionOptions {
  keepTopK?: number;
  dryRun?: boolean;
  hooks?: RetentionHooks;
}

export interface RetentionResult {
  study_id: string;
  keep_top_k: number;
  dry_run: boolean;
  kept_checkpoints: string[];
  pruned_checkpoints: string[];
  kept_worktrees: string[];
  pruned_worktrees: string[];
  skipped_unarchived_worktrees: string[];
  bytes_freed: number;
  protected_bytes: number;
  protected_runs: ProtectedRunInfo[];
  evicted_runs: EvictedRunInfo[];
  skipped_concurrent_pins: string[];
}

const NON_TERMINAL_RUN_STATUSES = new Set<Run['status']>(['proposed', 'approved', 'active', 'unknown']);
const NON_TERMINAL_JOB_STATUSES = new Set<Job['status']>(['queued', 'starting', 'running', 'unreconciled']);

function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      try {
        if (entry.isDirectory()) total += dirBytes(p);
        else if (entry.isFile()) total += statSync(p).size;
      } catch { /* Ignore transient file removal during scan. */ }
    }
  } catch { /* Ignore unreadable directory during scan. */ }
  return total;
}

interface CheckpointFileEntry {
  absPath: string;
  relPath: string;
  sizeBytes: number;
}

function isPendingCheckpointFile(name: string): boolean {
  return name.startsWith('.') && name.endsWith('.tmp');
}

function scanCheckpointDir(
  root: string,
  dir: string,
  files: CheckpointFileEntry[],
): { hasPendingTmp: boolean } {
  let hasPendingTmp = false;
  if (!existsSync(dir)) return { hasPendingTmp };
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (scanCheckpointDir(root, p, files).hasPendingTmp) hasPendingTmp = true;
      } else if (entry.isFile()) {
        if (isPendingCheckpointFile(entry.name)) {
          hasPendingTmp = true;
          continue;
        }
        try {
          files.push({ absPath: p, relPath: relative(root, p), sizeBytes: statSync(p).size });
        } catch { /* Ignore transient file removal during scan. */ }
      }
    }
  } catch { /* Ignore unreadable directory during scan. */ }
  return { hasPendingTmp };
}

function listCheckpointFiles(store: Store, ckptDir: string): { files: CheckpointFileEntry[]; hasPendingTmp: boolean } {
  const files: CheckpointFileEntry[] = [];
  const { hasPendingTmp } = scanCheckpointDir(store.root, ckptDir, files);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files, hasPendingTmp };
}

function removeEmptySubdirs(dir: string): void {
  if (!existsSync(dir)) return;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) removeEmptySubdirs(join(dir, entry.name));
    }
    if (readdirSync(dir).length === 0) {
      rmdirSync(dir);
    }
  } catch { /* Ignore non-empty or concurrently modified directory. */ }
}

function matchesReferenceProtocol(
  run: Run,
  refMetric: string | undefined,
  refDirection: 'maximize' | 'minimize' | undefined,
  refProtocol: Protocol | undefined,
): boolean {
  if (refMetric && run.spec.metric !== refMetric) return false;
  if (refDirection && run.spec.direction !== refDirection) return false;
  if (refProtocol) {
    if (refProtocol.dataset && run.spec.protocol.dataset !== refProtocol.dataset) return false;
    if (refProtocol.split && run.spec.protocol.split !== refProtocol.split) return false;
    if (refProtocol.evaluation && run.spec.protocol.evaluation !== refProtocol.evaluation) return false;
  }
  return true;
}

interface RetentionPlan {
  study: Study;
  studyRuns: Run[];
  pinMap: Map<string, RetentionProtectionReason[]>;
}

function computeRetentionPlan(store: Store, studyId: string, keepTopK: number): RetentionPlan {
  const study = store.study(studyId);
  const currentEpoch = study.protocol_epoch ?? 1;
  const allStudies = store.list<Study>('studies');
  const allRuns = store.list<Run>('runs');
  const allJobs = store.list<Job>('jobs');
  const allComparisons = store.list<Comparison>('comparisons');

  const studyRuns = allRuns.filter(r => r.study_id === studyId);
  const allRunMap = new Map<string, Run>(allRuns.map(r => [r.id, r]));

  const pinMap = new Map<string, RetentionProtectionReason[]>();
  const addPin = (runId: string | null | undefined, reason: RetentionProtectionReason): void => {
    if (!runId || !allRunMap.has(runId)) return;
    const reasons = pinMap.get(runId);
    if (!reasons) {
      pinMap.set(runId, [reason]);
    } else if (!reasons.includes(reason)) {
      reasons.push(reason);
    }
  };

  // 1. Current & original baselines for this study.
  addPin(study.root_run_id, 'root_baseline');
  addPin(study.adopted_baseline_run_id, 'adopted_baseline');
  addPin(study.budget_exempt_baseline_id, 'original_baseline');
  for (const baseId of study.baseline_run_ids ?? []) addPin(baseId, 'current_baseline');
  for (const origId of study.original_baseline_run_ids ?? []) addPin(origId, 'original_baseline');

  // 2. Frozen finalists, cross-study baselines, and pending auto-mode checkpoint evaluations across all studies.
  for (const s of allStudies) {
    if (s.finalists?.runs) {
      for (const f of s.finalists.runs) {
        addPin(f.run_id, s.id === studyId ? 'frozen_finalist' : 'cross_study_frozen_finalist');
        for (const ckpt of f.checkpoints ?? []) {
          addPin(ckpt.run_id, s.id === studyId ? 'frozen_finalist_checkpoint' : 'cross_study_frozen_finalist');
        }
      }
    }
    if (s.id !== studyId) {
      for (const refId of [
        s.root_run_id,
        s.adopted_baseline_run_id,
        s.budget_exempt_baseline_id,
        ...(s.baseline_run_ids ?? []),
        ...(s.original_baseline_run_ids ?? []),
      ]) {
        if (!refId) continue;
        addPin(refId, 'cross_study_baseline');
      }
    }
    const autoState = store.getAutoModeCheckpointState(s.id);
    for (const ckpt of autoState?.pending_checkpoints ?? []) {
      addPin(ckpt.run_id, s.id === studyId ? 'pending_checkpoint_eval' : 'cross_study_pending_checkpoint_eval');
    }
  }

  // 3. Explicit comparison records and promoted comparison history.
  for (const cmp of allComparisons) {
    for (const id of cmp.run_ids) addPin(id, 'comparison_reference');
    for (const value of cmp.values) addPin(value.run_id, 'comparison_reference');
  }
  for (const type of ['study.candidate_promoted', 'study.comparison_decided']) {
    let cursor = 0;
    for (;;) {
      const events = store.events({ type, since_seq: cursor, limit: 500 });
      for (const event of events) {
        const payload = event.payload as Record<string, unknown> | null;
        const record = type === 'study.comparison_decided' ? payload?.gate : payload;
        if (!record || typeof record !== 'object') continue;
        for (const [key, value] of Object.entries(record)) {
          if (!['previous_root_run_id', 'promoted_run_id', 'previous_baseline_run_ids', 'candidate_run_ids', 'baseline_run_ids'].includes(key)) continue;
          for (const id of Array.isArray(value) ? value : [value]) {
            if (typeof id === 'string') addPin(id, 'promoted_comparison_reference');
          }
        }
      }
      if (events.length < 500) break;
      cursor = events.at(-1)!.seq;
    }
  }

  // 4. Declared confirmation cohorts and their parent/baseline/checkpoint references.
  for (const run of allRuns) {
    if (run.spec.purpose === 'confirmation') {
      addPin(run.id, 'confirmation_cohort');
      addPin(run.parent_run_id, 'confirmation_reference');
      addPin(run.spec.parent_run_id, 'confirmation_reference');
      addPin(run.spec.baseline_run_id, 'confirmation_reference');
      addPin(run.spec.checkpoint_ref?.run_id, 'confirmation_reference');
    }
  }

  // 5. Non-terminal runs, non-terminal jobs, and outstanding checkpoint consumers across the entire project.
  for (const run of allRuns) {
    if (run.status === 'completed' && run.ingestion === 'pending') addPin(run.id, 'pending_ingestion');
    if (!NON_TERMINAL_RUN_STATUSES.has(run.status)) continue;
    addPin(run.id, 'non_terminal_run');
    addPin(run.spec.checkpoint_ref?.run_id, run.study_id === studyId ? 'checkpoint_consumer' : 'cross_study_checkpoint_consumer');
  }
  for (const job of allJobs) {
    if (!NON_TERMINAL_JOB_STATUSES.has(job.status)) continue;
    addPin(job.run_id, 'non_terminal_job');
    if (job.checkpoint_ref?.run_id) {
      const jobRun = allRunMap.get(job.run_id);
      addPin(
        job.checkpoint_ref.run_id,
        !jobRun || jobRun.study_id === studyId ? 'checkpoint_consumer' : 'cross_study_checkpoint_consumer',
      );
    }
  }

  // 6. Discretionary latest_run & top_k ranking using ONLY eligible current-epoch validation runs.
  const refBaseline = [
    ...(study.baseline_run_ids ?? []),
    ...(study.original_baseline_run_ids ?? []),
    ...(study.root_run_id ? [study.root_run_id] : []),
  ]
    .map(id => allRunMap.get(id))
    .find(r => r && (r.protocol_epoch ?? 1) === currentEpoch);

  const refMetric = study.config?.metric ?? refBaseline?.spec.metric;
  const refDirection = study.config?.direction ?? refBaseline?.spec.direction;
  const refProtocol = study.config?.protocol ?? refBaseline?.spec.protocol;
  const refEvalCmd = study.config?.eval_command_template ?? refBaseline?.spec.eval_command;
  const sameEvalCmd = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean => {
    if (!a && !b) return true;
    if (!a || !b || a.length !== b.length) return false;
    return a.every((v, i) => v === b[i]);
  };

  const objective = study.config?.objective;
  const groups = new Map<string, { id: string; score: number }[]>();
  let latestId: string | undefined;
  for (const run of studyRuns) {
    if (!verifiedSearchRun(run) || resolveJobKind(run.spec) === 'eval' || (run.protocol_epoch ?? 1) !== currentEpoch ||
        !matchesReferenceProtocol(run, refMetric, refDirection, refProtocol) ||
        (refBaseline && refBaseline.spec.split_digest !== run.spec.split_digest) ||
        ((refEvalCmd !== undefined || refBaseline) && !sameEvalCmd(run.spec.eval_command, refEvalCmd)) ||
        !run.metrics_evidence || evidenceState(store, run.metrics_evidence) !== 'verified') continue;
    const quality = finalPrimaryMetric(store, run);
    if (quality === null || !Number.isFinite(quality)) continue;
    if (objective && objective.kind !== 'compute_at_quality' && objective.kind !== 'quality_at_fixed_time') {
      addPin(run.id, 'conservative_unknown_objective');
      continue;
    }
    latestId = run.id;
    const value = objectiveValue(run, quality, objective);
    if (value === null || !Number.isFinite(value)) continue;
    const { metric, direction, protocol, split_digest, eval_command } = run.spec;
    const key = JSON.stringify([metric, direction, protocol.dataset, protocol.split, protocol.evaluation, split_digest, eval_command ?? null]);
    const group = groups.get(key) ?? [];
    const minimize = objective?.kind === 'compute_at_quality' || direction === 'minimize';
    group.push({ id: run.id, score: minimize ? value : -value });
    groups.set(key, group);
  }
  addPin(latestId, 'latest_run');
  for (const group of groups.values()) {
    group.sort((a, b) => a.score - b.score);
    for (const item of group.slice(0, keepTopK)) addPin(item.id, 'top_k');
  }

  // 7. Transitive checkpoint dependencies of any pinned run in this study.
  // Map iteration includes newly inserted keys, and existing keys are never reinserted.
  for (const id of pinMap.keys()) {
    const run = allRunMap.get(id);
    addPin(run?.spec.checkpoint_ref?.run_id,
      run?.study_id === studyId ? 'pinned_run_checkpoint_dependency' : 'cross_study_checkpoint_consumer');
  }

  return { study, studyRuns, pinMap };
}

function measureRunArtifacts(store: Store, run: Run): {
  dir: string;
  ckptDir: string;
  ckptFiles: CheckpointFileEntry[];
  hasPendingTmp: boolean;
  hasCkpt: boolean;
  ckptBytes: number;
  wtPath: string | null;
  hasWt: boolean;
  wtBytes: number;
  wtArchived: boolean;
} {
  const dir = runDirectory(store, run.id);
  const ckptDir = join(dir, 'checkpoints');
  const { files: ckptFiles, hasPendingTmp } = listCheckpointFiles(store, ckptDir);
  const hasCkpt = ckptFiles.length > 0;
  const ckptBytes = ckptFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
  const wtPath = run.worktree_path ? runWorkspaceRoot(store, run) : null;
  const hasWt = !!(wtPath && existsSync(wtPath));
  const wtBytes = hasWt && wtPath ? dirBytes(wtPath) : 0;
  const hasDiff = existsSync(join(dir, 'diff.patch'));
  const hasDiag = existsSync(join(dir, 'diagnostics.json'));
  const hasMetrics = run.ingestion !== 'complete' || existsSync(join(dir, 'metrics.snapshot.json'));
  const wtArchived = hasDiff && hasDiag && hasMetrics;
  return { dir, ckptDir, ckptFiles, hasPendingTmp, hasCkpt, ckptBytes, wtPath, hasWt, wtBytes, wtArchived };
}

function buildProtectedSummary(
  store: Store,
  studyRuns: Run[],
  pinMap: Map<string, RetentionProtectionReason[]>,
): {
  protected_runs: ProtectedRunInfo[];
  protected_bytes: number;
  kept_checkpoints: string[];
  kept_worktrees: string[];
} {
  const protected_runs: ProtectedRunInfo[] = [];
  const kept_checkpoints: string[] = [];
  const kept_worktrees: string[] = [];
  let protected_bytes = 0;

  for (const run of studyRuns) {
    const reasons = pinMap.get(run.id);
    if (!reasons) continue;
    const m = measureRunArtifacts(store, run);
    const total = m.ckptBytes + m.wtBytes;
    protected_bytes += total;
    protected_runs.push({
      run_id: run.id,
      reasons: [...reasons],
      checkpoint_bytes: m.ckptBytes,
      worktree_bytes: m.wtBytes,
      total_bytes: total,
    });
    if (m.hasCkpt) kept_checkpoints.push(run.id);
    if (m.hasWt) kept_worktrees.push(run.id);
  }

  return { protected_runs, protected_bytes, kept_checkpoints, kept_worktrees };
}

/**
 * Worktree & checkpoint disk retention policy:
 * - Protects baselines (original & current), frozen finalists, comparison references,
 *   declared confirmation cohorts, non-terminal runs/jobs, cross-study checkpoint consumers,
 *   pending auto-mode checkpoint evaluations, latest eligible validation run, and top-K
 *   eligible current-epoch validation runs ranked under the study's declared objective.
 * - Serializes pin rechecks with deletion inside SQLite write transactions (`BEGIN IMMEDIATE`),
 *   journals partial outcomes, and records explicit eviction metadata on unpinned runs.
 * - Prunes losing worktrees ONLY after verifying diff.patch, metrics (if ingested), and
 *   diagnostics.json are archived.
 */
export function applyRetentionPolicy(
  store: Store,
  studyId: string,
  options: RetentionOptions = {},
): RetentionResult {
  const study = store.study(studyId);
  const rawKeepTopK = options.keepTopK ?? study.config?.keep_top_k ?? 2;
  if (!Number.isInteger(rawKeepTopK) || rawKeepTopK < 1) {
    throw new Error(`keep_top_k must be a positive integer (got ${rawKeepTopK})`);
  }
  const keepTopK = rawKeepTopK;
  const dryRun = !!options.dryRun;

  const initialPlan = computeRetentionPlan(store, studyId, keepTopK);

  const pruned_checkpoints: string[] = [];
  const pruned_worktrees: string[] = [];
  const skipped_unarchived_worktrees: string[] = [];
  const skipped_concurrent_pins: string[] = [];
  const evicted_runs: EvictedRunInfo[] = [];
  let bytes_freed = 0;

  function processRun(run: Run) {
    const m = measureRunArtifacts(store, run);
    const pruneWorktree = m.hasWt && m.wtArchived;
    if (m.hasWt && !m.wtArchived) skipped_unarchived_worktrees.push(run.id);
    if (!m.hasCkpt && !pruneWorktree) return;

    const record: EvictedRunInfo = {
      run_id: run.id, checkpoints_evicted: false, evicted_checkpoint_paths: [],
      checkpoint_bytes: 0, worktree_evicted: false, worktree_bytes: 0,
      total_bytes: 0, evicted_at: dryRun ? null : now(),
    };

    if (dryRun) {
      if (m.hasCkpt) {
        record.checkpoints_evicted = true;
        record.evicted_checkpoint_paths = m.ckptFiles.map(f => f.relPath);
        record.checkpoint_bytes = m.ckptBytes;
        pruned_checkpoints.push(run.id);
      }
      if (pruneWorktree && m.wtPath) {
        record.worktree_evicted = true;
        record.worktree_bytes = m.wtBytes;
        pruned_worktrees.push(run.id);
      }
      record.total_bytes = record.checkpoint_bytes + record.worktree_bytes;
      bytes_freed += record.total_bytes;
      evicted_runs.push(record);
      return;
    }

    store.event('study.retention_run_intent', studyId, {
      run_id: run.id,
      keep_top_k: keepTopK,
      planned_checkpoint_paths: m.ckptFiles.map(f => f.relPath),
      planned_checkpoint_bytes: m.ckptBytes,
      planned_worktree_path: pruneWorktree && m.wtPath ? relative(store.root, m.wtPath) : null,
      planned_worktree_bytes: pruneWorktree ? m.wtBytes : 0,
    });

    // A filesystem deletion cannot be rolled back with the SQLite transaction.
    // Reconcile per-file outcomes and commit any completed removal before propagating an error.
    let failure: Error | undefined;
    try {
      if (m.hasCkpt) {
        if (options.hooks?.removePath) {
          if (m.hasPendingTmp) {
            for (const file of m.ckptFiles) {
              options.hooks.removePath(file.absPath, 'checkpoint', run.id);
            }
          } else {
            options.hooks.removePath(m.ckptDir, 'checkpoint', run.id);
          }
        } else {
          for (const file of m.ckptFiles) {
            rmSync(file.absPath, { force: true });
          }
        }
        removeEmptySubdirs(m.ckptDir);
        const remaining = m.ckptFiles.filter(f => existsSync(f.absPath));
        if (remaining.length > 0) {
          throw new Error(`Retention could not remove checkpoint for ${run.id}`);
        }
      }
      if (pruneWorktree && m.wtPath) {
        if (options.hooks?.removePath) options.hooks.removePath(m.wtPath, 'worktree', run.id);
        else removeRunWorktree(store.root, m.wtPath, null);
        if (existsSync(m.wtPath)) {
          throw new Error(`Retention could not remove worktree for ${run.id}`);
        }
      }
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }

    if (m.hasCkpt) {
      const removedFiles = m.ckptFiles.filter(f => !existsSync(f.absPath));
      const remainingFiles = m.ckptFiles.filter(f => existsSync(f.absPath));
      if (removedFiles.length > 0) {
        record.checkpoints_evicted = true;
        record.evicted_checkpoint_paths = removedFiles.map(f => f.relPath);
        record.checkpoint_bytes = removedFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
        if (remainingFiles.length > 0) {
          record.partial_checkpoint_eviction = true;
          record.remaining_checkpoint_paths = remainingFiles.map(f => f.relPath);
        }
        pruned_checkpoints.push(run.id);
      }
    }
    if (pruneWorktree && m.wtPath && !existsSync(m.wtPath)) {
      record.worktree_evicted = true;
      record.worktree_bytes = m.wtBytes;
      pruned_worktrees.push(run.id);
    }

    if (record.checkpoints_evicted || record.worktree_evicted) {
      record.total_bytes = record.checkpoint_bytes + record.worktree_bytes;
      bytes_freed += record.total_bytes;
      evicted_runs.push(record);
      const prior = run.annotations?.retention_eviction as Partial<EvictedRunInfo> | undefined;
      const mergedEvictedPaths = [...new Set([
        ...(prior?.evicted_checkpoint_paths ?? []),
        ...record.evicted_checkpoint_paths,
      ])];
      const mergedCheckpointBytes = (prior?.checkpoint_bytes ?? 0) + record.checkpoint_bytes;
      const mergedWorktreeBytes = (prior?.worktree_bytes ?? 0) + record.worktree_bytes;
      const remainingPaths = record.checkpoints_evicted
        ? (record.remaining_checkpoint_paths ?? [])
        : (prior?.remaining_checkpoint_paths ?? []);
      const checkpointsEvicted = record.checkpoints_evicted || !!prior?.checkpoints_evicted;
      run.annotations = {
        ...run.annotations,
        retention_eviction: {
          ...record,
          reason: 'unpinned_retention_policy',
          checkpoints_evicted: checkpointsEvicted,
          ...(remainingPaths.length > 0 && checkpointsEvicted
            ? { partial_checkpoint_eviction: true, remaining_checkpoint_paths: remainingPaths }
            : { partial_checkpoint_eviction: false }),
          evicted_checkpoint_paths: mergedEvictedPaths,
          checkpoint_bytes: mergedCheckpointBytes,
          worktree_evicted: record.worktree_evicted || !!prior?.worktree_evicted,
          worktree_bytes: mergedWorktreeBytes,
          total_bytes: mergedCheckpointBytes + mergedWorktreeBytes,
        },
      };
      store.put('runs', run);
      store.event('study.retention_run_pruned', studyId, { ...record, keep_top_k: keepTopK });
    }
    return failure;
  }

  for (const candidate of initialPlan.studyRuns) {
    if (initialPlan.pinMap.has(candidate.id)) continue;
    if (dryRun) {
      processRun(candidate);
      continue;
    }
    if (listCheckpointFiles(store, join(runDirectory(store, candidate.id), 'checkpoints')).files.length === 0 &&
        !(candidate.worktree_path && existsSync(runWorkspaceRoot(store, candidate)))) continue;
    options.hooks?.onBeforePrune?.(candidate.id);
    try {
      const failure = store.transaction(() => {
        const fresh = computeRetentionPlan(store, studyId, keepTopK);
        if (fresh.pinMap.has(candidate.id)) {
          skipped_concurrent_pins.push(candidate.id);
          return;
        }
        return processRun(store.run(candidate.id));
      });
      if (failure) throw failure;
    } catch (error) {
      try {
        store.event('study.retention_interrupted', studyId, {
          keep_top_k: keepTopK, pruned_checkpoints, pruned_worktrees, skipped_unarchived_worktrees,
          skipped_concurrent_pins, bytes_freed, evicted_runs, failed_run_id: candidate.id,
          error: error instanceof Error ? error.message : String(error),
        });
      } catch { /* Preserve the original error if the ledger also failed. */ }
      throw error;
    }
  }

  const finalPlan = dryRun ? initialPlan : computeRetentionPlan(store, studyId, keepTopK);
  const summary = buildProtectedSummary(store, finalPlan.studyRuns, finalPlan.pinMap);
  const result = {
    ...summary, study_id: studyId, keep_top_k: keepTopK, dry_run: dryRun,
    kept_worktrees: [...new Set([...summary.kept_worktrees, ...skipped_unarchived_worktrees])],
    pruned_checkpoints, pruned_worktrees, skipped_unarchived_worktrees, skipped_concurrent_pins, bytes_freed, evicted_runs,
  };
  if (!dryRun) store.event('study.retention_applied', studyId, {
    keep_top_k: keepTopK, pruned_checkpoints, pruned_worktrees, skipped_unarchived_worktrees,
    skipped_concurrent_pins, bytes_freed, protected_bytes: summary.protected_bytes, evicted_runs,
  });
  return result;
}
