import {
  aggregateMetric,
  bootstrapDeltaCI,
  buildRunTreeFromResults,
  compareExperimentGroups,
  compareRunPair,
  pairedPermutationPValue,
  probabilityOfImprovement,
  resolveFinalPrimaryMetric,
  type AggregationPoint,
  type BootstrapCI,
  type ComparisonRunValue,
  type ExperimentResult,
  type RunTreeNode,
  type StatisticalComparison,
  type TieBreakerDiff,
} from '@mlstack/evaluate';
import { Store } from './store.js';
import { metricPoints } from './core.js';
import { computeMutableDiffStats, gitRefExists } from './worktree.js';
import type { MetricPoint, Run, Study } from './types.js';

export {
  aggregateMetric,
  bootstrapDeltaCI,
  buildRunTreeFromResults,
  compareExperimentGroups,
  compareRunPair,
  pairedPermutationPValue,
  probabilityOfImprovement,
  resolveFinalPrimaryMetric,
};
export type {
  AggregationPoint,
  BootstrapCI,
  ComparisonRunValue,
  ExperimentResult,
  RunTreeNode,
  StatisticalComparison,
  TieBreakerDiff,
};

function loadExperimentResult(store: Store, run: Run, needMetrics = true): ExperimentResult {
  let metrics: MetricPoint[] | undefined;
  let metricsError: string | null = null;
  if (needMetrics && run.ingestion === 'complete') {
    try {
      metrics = metricPoints(store, run);
    } catch (error) {
      metricsError = error instanceof Error ? error.message : String(error);
    }
  }
  return {
    run,
    ...(metrics !== undefined ? { metrics } : {}),
    ...(metricsError !== null ? { metrics_error: metricsError } : {}),
    worktree_branch: run.worktree_branch ?? null,
  };
}

export function runMutableDiffVsParent(store: Store, run: Run): TieBreakerDiff | null {
  const study: Study = store.study(run.study_id);
  const mutablePaths = study.config?.mutable_paths ?? null;
  if (run.worktree_branch && gitRefExists(store.root, run.worktree_branch)) {
    let parentRef: string | null = study.base_ref ?? null;
    if (run.parent_run_id) {
      try {
        const parent = store.run(run.parent_run_id);
        if (
          (parent.protocol_epoch ?? 1) === (run.protocol_epoch ?? 1) &&
          parent.worktree_branch &&
          gitRefExists(store.root, parent.worktree_branch)
        ) {
          parentRef = parent.worktree_branch;
        }
      } catch { /* Fall back to study base_ref. */ }
    }
    if (parentRef && gitRefExists(store.root, parentRef)) {
      const stats = computeMutableDiffStats(store.root, parentRef, run.worktree_branch, mutablePaths);
      if (stats) {
        return {
          run_id: run.id,
          parent_run_id: run.parent_run_id ?? null,
          ...stats,
          mutable_paths_only: !!(mutablePaths && mutablePaths.length > 0),
        };
      }
    }
  }
  if (run.diff_stats) {
    return {
      run_id: run.id,
      parent_run_id: run.parent_run_id ?? null,
      lines_added: run.diff_stats.lines_added,
      lines_removed: run.diff_stats.lines_removed,
      files_changed: run.diff_stats.files_changed,
      mutable_paths_only: !!(mutablePaths && mutablePaths.length > 0),
    };
  }
  return null;
}

/**
 * Engine-backed adapter for `mlctl compare`: loads runs, metric points, and mutable
 * git diff tie-breaker from `Store`, then delegates statistical analysis to `@mlstack/evaluate`.
 */
export function compareRunsStatistical(
  store: Store,
  baselineIds: string[],
  candidateIds: string[],
  options: { aggregation?: AggregationPoint; rngSeed?: number } = {},
): StatisticalComparison {
  if (!baselineIds.length || !candidateIds.length) {
    throw new Error('Both baseline and candidate run IDs are required');
  }
  const uniqueBase = new Set(baselineIds);
  const uniqueCand = new Set(candidateIds);
  if (uniqueBase.size !== baselineIds.length || uniqueCand.size !== candidateIds.length) {
    throw new Error('Duplicate run IDs are not allowed within baseline or candidate groups');
  }
  for (const id of uniqueBase) {
    if (uniqueCand.has(id)) throw new Error(`Run ${id} cannot appear in both baseline and candidate groups`);
  }

  const baselineRuns = baselineIds.map(id => store.run(id));
  const candidateRuns = candidateIds.map(id => store.run(id));
  const baselineResults = baselineRuns.map(run => loadExperimentResult(store, run));
  const candidateResults = candidateRuns.map(run => loadExperimentResult(store, run));

  let tieBreakerTarget: Run | null = null;
  if (candidateRuns.length === 1) {
    tieBreakerTarget = candidateRuns[0]!;
  } else if (candidateRuns.length > 1) {
    const digests = new Set(candidateRuns.map(r => r.provenance?.source_digest).filter((d): d is string => !!d));
    if (digests.size === 1) tieBreakerTarget = candidateRuns[0]!;
  }
  const tieBreakerDiff = tieBreakerTarget ? runMutableDiffVsParent(store, tieBreakerTarget) : null;

  return compareExperimentGroups(baselineResults, candidateResults, {
    ...options,
    tieBreakerDiff,
  });
}

export function buildRunTree(store: Store, studyId?: string): RunTreeNode[] {
  const runs = studyId ? store.runsForStudy(studyId) : store.list<Run>('runs');
  const results = runs.map(run => {
    const hasSummary = run.summary_metrics && run.summary_metrics.primary_final !== undefined;
    return loadExperimentResult(store, run, !hasSummary);
  });
  return buildRunTreeFromResults(results);
}
