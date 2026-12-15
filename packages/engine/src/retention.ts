import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from './store.js';
import { finalPrimaryMetric, runDirectory, runWorkspaceRoot } from './core.js';
import { removeRunWorktree } from './worktree.js';
import type { Run } from './types.js';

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
}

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

/**
 * Worktree & checkpoint disk retention policy:
 * - Keep checkpoints for: baseline (study.root_run_id) + top-K best completed runs + latest run + active runs.
 * - Prune losing worktrees ONLY after verifying diff.patch, metrics (if ingested), and diagnostics.json are archived.
 */
export function applyRetentionPolicy(
  store: Store,
  studyId: string,
  options: { keepTopK?: number; dryRun?: boolean } = {},
): RetentionResult {
  const study = store.study(studyId);
  const rawKeepTopK = options.keepTopK ?? study.config?.keep_top_k ?? 2;
  if (!Number.isInteger(rawKeepTopK) || rawKeepTopK < 1) {
    throw new Error(`keep_top_k must be a positive integer (got ${rawKeepTopK})`);
  }
  const keepTopK = rawKeepTopK;
  const dryRun = !!options.dryRun;
  const currentEpoch = study.protocol_epoch ?? 1;

  const runs = store.list<Run>('runs').filter(r => r.study_id === studyId);
  const latestRun = runs.at(-1);

  // Rank completed runs in the current protocol_epoch only, grouped by (metric, direction),
  // so stale pre-unlock runs with a buggy evaluator can never evict current-epoch top-K checkpoints.
  const groups = new Map<string, { run: Run; value: number }[]>();
  for (const r of runs) {
    if (r.status !== 'completed' || (r.protocol_epoch ?? 1) !== currentEpoch) continue;
    const value = finalPrimaryMetric(store, r);
    if (value === null) continue;
    const key = `${r.spec.metric}::${r.spec.direction}`;
    const arr = groups.get(key) ?? [];
    arr.push({ run: r, value });
    groups.set(key, arr);
  }
  const topKIds = new Set<string>();
  for (const arr of groups.values()) {
    const dir = arr[0]!.run.spec.direction;
    arr.sort((a, b) => (dir === 'maximize' ? b.value - a.value : a.value - b.value));
    for (const item of arr.slice(0, keepTopK)) topKIds.add(item.run.id);
  }

  const keepSet = new Set<string>();
  if (study.root_run_id) keepSet.add(study.root_run_id);
  for (const baseId of study.baseline_run_ids ?? []) keepSet.add(baseId);
  if (latestRun) keepSet.add(latestRun.id);
  for (const id of topKIds) keepSet.add(id);
  for (const run of runs) {
    // Protect 'unknown' runs too: supervisor may have died while an orphaned child is still running.
    if (['proposed', 'approved', 'active', 'unknown'].includes(run.status)) {
      keepSet.add(run.id);
      // Pin the source run's checkpoints while any non-terminal standalone eval job references them.
      if (run.spec.checkpoint_ref?.run_id) {
        keepSet.add(run.spec.checkpoint_ref.run_id);
      }
    }
  }

  const kept_checkpoints: string[] = [];
  const pruned_checkpoints: string[] = [];
  const kept_worktrees: string[] = [];
  const pruned_worktrees: string[] = [];
  const skipped_unarchived_worktrees: string[] = [];
  let bytes_freed = 0;

  for (const run of runs) {
    const dir = runDirectory(store, run.id);
    const ckptDir = join(dir, 'checkpoints');
    const hasCkpt = existsSync(ckptDir) && readdirSync(ckptDir).length > 0;
    const wtPath = run.worktree_path ? runWorkspaceRoot(store, run) : null;
    const hasWt = !!(wtPath && existsSync(wtPath));

    if (keepSet.has(run.id)) {
      if (hasCkpt) kept_checkpoints.push(run.id);
      if (hasWt) kept_worktrees.push(run.id);
      continue;
    }

    // Prune checkpoints of losing runs.
    if (hasCkpt) {
      const size = dirBytes(ckptDir);
      if (!dryRun) {
        rmSync(ckptDir, { recursive: true, force: true });
      }
      bytes_freed += size;
      pruned_checkpoints.push(run.id);
    }

    // Prune losing worktrees ONLY after verifying diff, metrics (if complete), and diagnostics are archived.
    if (hasWt && wtPath) {
      const hasDiff = existsSync(join(dir, 'diff.patch'));
      const hasDiag = existsSync(join(dir, 'diagnostics.json'));
      const hasMetrics = run.ingestion !== 'complete' || existsSync(join(dir, 'metrics.snapshot.json'));
      if (!hasDiff || !hasDiag || !hasMetrics) {
        skipped_unarchived_worktrees.push(run.id);
        kept_worktrees.push(run.id);
        continue;
      }
      const size = dirBytes(wtPath);
      if (!dryRun) {
        removeRunWorktree(store.root, wtPath, null); // Keep git branch ref for diff/tree history; remove working tree on disk!
      }
      bytes_freed += size;
      pruned_worktrees.push(run.id);
    }
  }

  if (!dryRun) {
    store.event('study.retention_applied', studyId, {
      keep_top_k: keepTopK,
      pruned_checkpoints,
      pruned_worktrees,
      bytes_freed,
    });
  }

  return {
    study_id: studyId,
    keep_top_k: keepTopK,
    dry_run: dryRun,
    kept_checkpoints,
    pruned_checkpoints,
    kept_worktrees,
    pruned_worktrees,
    skipped_unarchived_worktrees,
    bytes_freed,
  };
}
