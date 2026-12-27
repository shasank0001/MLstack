import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  evaluationRole,
  objectiveValue,
  resolveEvidenceProvenance,
  type Comparison,
  type Protocol,
  type StudyObjective,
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
  evicted_checkpoint_paths: string[];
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

function hasCheckpointFiles(ckptDir: string): boolean {
  if (!existsSync(ckptDir)) return false;
  try {
    return readdirSync(ckptDir).length > 0;
  } catch {
    return false;
  }
}

function isVerifiedMetricsEvidence(store: Store, run: Run): boolean {
  if (!run.metrics_evidence) return true;
  return evidenceState(store, run.metrics_evidence) === 'verified';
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
  const studyRunMap = new Map<string, Run>(studyRuns.map(r => [r.id, r]));
  const allRunMap = new Map<string, Run>(allRuns.map(r => [r.id, r]));

  const pinMap = new Map<string, RetentionProtectionReason[]>();
  const addPin = (runId: string | null | undefined, reason: RetentionProtectionReason): void => {
    if (!runId || !studyRunMap.has(runId)) return;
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
  const otherStudyPinnedRuns = new Set<string>();
  for (const s of allStudies) {
    if (s.finalists?.runs) {
      for (const f of s.finalists.runs) {
        addPin(f.run_id, s.id === studyId ? 'frozen_finalist' : 'cross_study_frozen_finalist');
        if (s.id !== studyId) otherStudyPinnedRuns.add(f.run_id);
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
        otherStudyPinnedRuns.add(refId);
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
    for (const id of cmp.run_ids ?? []) {
      addPin(id, 'comparison_reference');
      const r = allRunMap.get(id);
      if (r && r.study_id !== studyId) otherStudyPinnedRuns.add(id);
    }
    for (const val of cmp.values ?? []) {
      addPin(val.run_id, 'comparison_reference');
    }
  }
  const promotedEvents = store.events({ aggregate_id: studyId, type: 'study.candidate_promoted', limit: 500 });
  for (const ev of promotedEvents) {
    const payload = ev.payload as Record<string, unknown> | null;
    if (!payload || typeof payload !== 'object') continue;
    if (typeof payload.previous_root_run_id === 'string') {
      addPin(payload.previous_root_run_id, 'promoted_comparison_reference');
    }
    if (typeof payload.promoted_run_id === 'string') {
      addPin(payload.promoted_run_id, 'promoted_comparison_reference');
    }
    if (Array.isArray(payload.previous_baseline_run_ids)) {
      for (const id of payload.previous_baseline_run_ids) {
        if (typeof id === 'string') addPin(id, 'promoted_comparison_reference');
      }
    }
    if (Array.isArray(payload.candidate_run_ids)) {
      for (const id of payload.candidate_run_ids) {
        if (typeof id === 'string') addPin(id, 'promoted_comparison_reference');
      }
    }
  }

  // 4. Declared confirmation cohorts and their parent/baseline/checkpoint references.
  for (const run of studyRuns) {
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
    const isNonTerminal = NON_TERMINAL_RUN_STATUSES.has(run.status);
    if (run.study_id === studyId && isNonTerminal) {
      addPin(run.id, 'non_terminal_run');
    }
    const ckptRunId = run.spec.checkpoint_ref?.run_id;
    if (ckptRunId) {
      if (isNonTerminal) {
        addPin(ckptRunId, run.study_id === studyId ? 'checkpoint_consumer' : 'cross_study_checkpoint_consumer');
      } else if (run.study_id !== studyId && otherStudyPinnedRuns.has(run.id)) {
        addPin(ckptRunId, 'cross_study_checkpoint_consumer');
      }
    }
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
    .map(id => studyRunMap.get(id))
    .find(r => r && (r.protocol_epoch ?? 1) === currentEpoch);

  const refMetric = study.config?.metric ?? refBaseline?.spec.metric;
  const refDirection = study.config?.direction ?? refBaseline?.spec.direction;
  const refProtocol = study.config?.protocol ?? refBaseline?.spec.protocol;

  const isEligibleLatest = (r: Run): boolean =>
    r.kind === 'managed' &&
    !['reported', 'imported'].includes(resolveEvidenceProvenance(r)) &&
    evaluationRole(r.spec) === 'validation' &&
    (r.protocol_epoch ?? 1) === currentEpoch &&
    (!(r.spec.startup_check?.enabled || r.startup_check_report) || r.startup_check_report?.status === 'verified') &&
    matchesReferenceProtocol(r, refMetric, refDirection, refProtocol) &&
    isVerifiedMetricsEvidence(store, r);

  const latestEligible = studyRuns.filter(isEligibleLatest).at(-1);
  if (latestEligible) addPin(latestEligible.id, 'latest_run');

  const objective = study.config?.objective as StudyObjective | { kind: string } | undefined;
  const isKnownObjective =
    !objective || objective.kind === 'compute_at_quality' || objective.kind === 'quality_at_fixed_time';

  const groups = new Map<string, { run: Run; rawValue: number; objValue: number | null }[]>();
  for (const r of studyRuns) {
    if (!verifiedSearchRun(r)) continue;
    if ((r.protocol_epoch ?? 1) !== currentEpoch) continue;
    if (!matchesReferenceProtocol(r, refMetric, refDirection, refProtocol)) continue;
    if (!isVerifiedMetricsEvidence(store, r)) continue;
    const rawValue = finalPrimaryMetric(store, r);
    if (rawValue === null || !Number.isFinite(rawValue)) continue;
    if (!isKnownObjective) {
      // Conservatively pin eligible completed runs if an unrecognized objective kind is declared.
      addPin(r.id, 'conservative_unknown_objective');
      continue;
    }
    const objVal = objective ? objectiveValue(r, rawValue, objective as StudyObjective) : rawValue;
    const key = `${r.spec.metric}::${r.spec.direction}`;
    const arr = groups.get(key) ?? [];
    arr.push({ run: r, rawValue, objValue: objVal !== null && Number.isFinite(objVal) ? objVal : null });
    groups.set(key, arr);
  }

  if (isKnownObjective) {
    for (const arr of groups.values()) {
      const dir = arr[0]!.run.spec.direction;
      const sortByRaw = (a: { rawValue: number }, b: { rawValue: number }) =>
        dir === 'maximize' ? b.rawValue - a.rawValue : a.rawValue - b.rawValue;

      if (!objective) {
        arr.sort(sortByRaw);
        for (const item of arr.slice(0, keepTopK)) addPin(item.run.id, 'top_k');
      } else if (objective.kind === 'compute_at_quality') {
        const qualified = arr
          .filter((item): item is { run: Run; rawValue: number; objValue: number } => item.objValue !== null)
          .sort((a, b) => a.objValue - b.objValue);
        for (const item of qualified.slice(0, keepTopK)) addPin(item.run.id, 'top_k');
        if (qualified.length < keepTopK) {
          // Conservatively retain closest-to-threshold progress when fewer than K runs have reached the threshold.
          const qualifiedIds = new Set(qualified.map(q => q.run.id));
          const remaining = arr.filter(item => !qualifiedIds.has(item.run.id)).sort(sortByRaw);
          for (const item of remaining.slice(0, keepTopK - qualified.length)) addPin(item.run.id, 'top_k');
        }
      } else if (objective.kind === 'quality_at_fixed_time') {
        const qualified = arr
          .filter((item): item is { run: Run; rawValue: number; objValue: number } => item.objValue !== null)
          .sort((a, b) => (dir === 'maximize' ? b.objValue - a.objValue : a.objValue - b.objValue));
        for (const item of qualified.slice(0, keepTopK)) addPin(item.run.id, 'top_k');
      }
    }
  }

  // 7. Transitive checkpoint dependencies of any pinned run in this study.
  const queue = [...pinMap.keys()];
  const visited = new Set<string>(queue);
  while (queue.length > 0) {
    const id = queue.shift()!;
    const run = studyRunMap.get(id);
    const depId = run?.spec.checkpoint_ref?.run_id;
    if (depId && studyRunMap.has(depId)) {
      addPin(depId, 'pinned_run_checkpoint_dependency');
      if (!visited.has(depId)) {
        visited.add(depId);
        queue.push(depId);
      }
    }
  }

  return { study, studyRuns, pinMap };
}

function measureRunArtifacts(store: Store, run: Run): {
  dir: string;
  ckptDir: string;
  hasCkpt: boolean;
  ckptBytes: number;
  wtPath: string | null;
  hasWt: boolean;
  wtBytes: number;
  wtArchived: boolean;
} {
  const dir = runDirectory(store, run.id);
  const ckptDir = join(dir, 'checkpoints');
  const hasCkpt = hasCheckpointFiles(ckptDir);
  const ckptBytes = hasCkpt ? dirBytes(ckptDir) : 0;
  const wtPath = run.worktree_path ? runWorkspaceRoot(store, run) : null;
  const hasWt = !!(wtPath && existsSync(wtPath));
  const wtBytes = hasWt && wtPath ? dirBytes(wtPath) : 0;
  const hasDiff = existsSync(join(dir, 'diff.patch'));
  const hasDiag = existsSync(join(dir, 'diagnostics.json'));
  const hasMetrics = run.ingestion !== 'complete' || existsSync(join(dir, 'metrics.snapshot.json'));
  const wtArchived = hasDiff && hasDiag && hasMetrics;
  return { dir, ckptDir, hasCkpt, ckptBytes, wtPath, hasWt, wtBytes, wtArchived };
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

  if (dryRun) {
    const summary = buildProtectedSummary(store, initialPlan.studyRuns, initialPlan.pinMap);
    const kept_worktrees = [...summary.kept_worktrees];
    const pruned_checkpoints: string[] = [];
    const pruned_worktrees: string[] = [];
    const skipped_unarchived_worktrees: string[] = [];
    const evicted_runs: EvictedRunInfo[] = [];
    let bytes_freed = 0;

    for (const run of initialPlan.studyRuns) {
      if (initialPlan.pinMap.has(run.id)) continue;
      const m = measureRunArtifacts(store, run);
      let runCkptBytes = 0;
      let runWtBytes = 0;
      let ckptEvicted = false;
      let wtEvicted = false;

      if (m.hasCkpt) {
        runCkptBytes = m.ckptBytes;
        bytes_freed += m.ckptBytes;
        pruned_checkpoints.push(run.id);
        ckptEvicted = true;
      }

      if (m.hasWt && m.wtPath) {
        if (!m.wtArchived) {
          skipped_unarchived_worktrees.push(run.id);
          kept_worktrees.push(run.id);
        } else {
          runWtBytes = m.wtBytes;
          bytes_freed += m.wtBytes;
          pruned_worktrees.push(run.id);
          wtEvicted = true;
        }
      }

      if (ckptEvicted || wtEvicted) {
        evicted_runs.push({
          run_id: run.id,
          checkpoints_evicted: ckptEvicted,
          evicted_checkpoint_paths: ckptEvicted ? (run.checkpoints ?? []).map(c => c.path) : [],
          checkpoint_bytes: runCkptBytes,
          worktree_evicted: wtEvicted,
          worktree_bytes: runWtBytes,
          total_bytes: runCkptBytes + runWtBytes,
          evicted_at: null,
        });
      }
    }

    return {
      study_id: studyId,
      keep_top_k: keepTopK,
      dry_run: true,
      kept_checkpoints: summary.kept_checkpoints,
      pruned_checkpoints,
      kept_worktrees,
      pruned_worktrees,
      skipped_unarchived_worktrees,
      bytes_freed,
      protected_bytes: summary.protected_bytes,
      protected_runs: summary.protected_runs,
      evicted_runs,
      skipped_concurrent_pins: [],
    };
  }

  const pruned_checkpoints: string[] = [];
  const pruned_worktrees: string[] = [];
  const skipped_unarchived_worktrees: string[] = [];
  const skipped_concurrent_pins: string[] = [];
  const evicted_runs: EvictedRunInfo[] = [];
  let bytes_freed = 0;

  const candidates = initialPlan.studyRuns.filter(r => !initialPlan.pinMap.has(r.id));

  for (const candidate of candidates) {
    const pre = measureRunArtifacts(store, candidate);
    if (!pre.hasCkpt && !pre.hasWt) continue;

    options.hooks?.onBeforePrune?.(candidate.id);

    try {
      const outcome = store.transaction(() => {
        const freshPlan = computeRetentionPlan(store, studyId, keepTopK);
        if (freshPlan.pinMap.has(candidate.id)) {
          return { skippedConcurrent: true as const };
        }
        const freshRun = store.run(candidate.id);
        const m = measureRunArtifacts(store, freshRun);
        let ckptEvicted = false;
        let wtEvicted = false;
        let runCkptBytes = 0;
        let runWtBytes = 0;
        let skippedUnarchived = false;
        const evictedCheckpointEntries = (freshRun.checkpoints ?? []).map(c => ({
          step: c.step,
          path: c.path,
          sha256: c.sha256,
          state: 'evicted' as const,
        }));

        if (m.hasCkpt) {
          if (options.hooks?.removePath) {
            options.hooks.removePath(m.ckptDir, 'checkpoint', freshRun.id);
          } else {
            rmSync(m.ckptDir, { recursive: true, force: true });
          }
          runCkptBytes = m.ckptBytes;
          ckptEvicted = true;
        }

        if (m.hasWt && m.wtPath) {
          if (!m.wtArchived) {
            skippedUnarchived = true;
          } else {
            if (options.hooks?.removePath) {
              options.hooks.removePath(m.wtPath, 'worktree', freshRun.id);
            } else {
              // Keep git branch ref for diff/tree history; remove working tree on disk.
              removeRunWorktree(store.root, m.wtPath, null);
            }
            runWtBytes = m.wtBytes;
            wtEvicted = true;
          }
        }

        const evictedAt = ckptEvicted || wtEvicted ? now() : null;
        if (evictedAt) {
          const priorEviction =
            freshRun.annotations &&
            typeof freshRun.annotations.retention_eviction === 'object' &&
            freshRun.annotations.retention_eviction !== null
              ? (freshRun.annotations.retention_eviction as Record<string, unknown>)
              : {};
          freshRun.annotations = {
            ...(freshRun.annotations ?? {}),
            retention_eviction: {
              ...priorEviction,
              evicted_at: evictedAt,
              study_id: studyId,
              reason: 'unpinned_retention_policy',
              checkpoints_evicted: ckptEvicted || Boolean(priorEviction.checkpoints_evicted),
              evicted_checkpoints: ckptEvicted
                ? evictedCheckpointEntries
                : (priorEviction.evicted_checkpoints ?? []),
              worktree_evicted: wtEvicted || Boolean(priorEviction.worktree_evicted),
              bytes_freed:
                (typeof priorEviction.bytes_freed === 'number' ? priorEviction.bytes_freed : 0) +
                runCkptBytes +
                runWtBytes,
            },
          };
          store.put('runs', freshRun);
          store.event('study.retention_run_pruned', studyId, {
            run_id: freshRun.id,
            keep_top_k: keepTopK,
            checkpoints_evicted: ckptEvicted,
            evicted_checkpoints: ckptEvicted ? evictedCheckpointEntries : [],
            worktree_evicted: wtEvicted,
            bytes_freed: runCkptBytes + runWtBytes,
            evicted_at: evictedAt,
          });
        }

        return {
          skippedConcurrent: false as const,
          ckptEvicted,
          wtEvicted,
          skippedUnarchived,
          runCkptBytes,
          runWtBytes,
          evictedPaths: ckptEvicted ? evictedCheckpointEntries.map(c => c.path) : [],
          evictedAt,
        };
      });

      if (outcome.skippedConcurrent) {
        skipped_concurrent_pins.push(candidate.id);
        continue;
      }
      if (outcome.ckptEvicted) {
        pruned_checkpoints.push(candidate.id);
        bytes_freed += outcome.runCkptBytes;
      }
      if (outcome.wtEvicted) {
        pruned_worktrees.push(candidate.id);
        bytes_freed += outcome.runWtBytes;
      }
      if (outcome.skippedUnarchived) {
        skipped_unarchived_worktrees.push(candidate.id);
      }
      if (outcome.ckptEvicted || outcome.wtEvicted) {
        evicted_runs.push({
          run_id: candidate.id,
          checkpoints_evicted: outcome.ckptEvicted,
          evicted_checkpoint_paths: outcome.evictedPaths,
          checkpoint_bytes: outcome.runCkptBytes,
          worktree_evicted: outcome.wtEvicted,
          worktree_bytes: outcome.runWtBytes,
          total_bytes: outcome.runCkptBytes + outcome.runWtBytes,
          evicted_at: outcome.evictedAt,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        store.event('study.retention_interrupted', studyId, {
          keep_top_k: keepTopK,
          pruned_checkpoints,
          pruned_worktrees,
          skipped_unarchived_worktrees,
          skipped_concurrent_pins,
          bytes_freed,
          failed_run_id: candidate.id,
          error: message,
        });
      } catch { /* Preserve original deletion error if journaling also fails. */ }
      throw error;
    }
  }

  const finalPlan = computeRetentionPlan(store, studyId, keepTopK);
  const finalSummary = buildProtectedSummary(store, finalPlan.studyRuns, finalPlan.pinMap);
  const kept_worktrees = [...new Set([...finalSummary.kept_worktrees, ...skipped_unarchived_worktrees])];

  store.event('study.retention_applied', studyId, {
    keep_top_k: keepTopK,
    pruned_checkpoints,
    pruned_worktrees,
    skipped_unarchived_worktrees,
    skipped_concurrent_pins,
    bytes_freed,
    protected_bytes: finalSummary.protected_bytes,
    evicted_runs,
  });

  return {
    study_id: studyId,
    keep_top_k: keepTopK,
    dry_run: false,
    kept_checkpoints: finalSummary.kept_checkpoints,
    pruned_checkpoints,
    kept_worktrees,
    pruned_worktrees,
    skipped_unarchived_worktrees,
    bytes_freed,
    protected_bytes: finalSummary.protected_bytes,
    protected_runs: finalSummary.protected_runs,
    evicted_runs,
    skipped_concurrent_pins,
  };
}
