import { evaluationRole } from '@mlstack/contracts';
import type { MetricPoint } from '@mlstack/contracts';
import {
  computeMutableDiffStats,
  gitRefExists,
  metricPoints,
  registerPromotionComparator,
  registerPromotionEvaluator,
  resolveCurrentEpochBaselineIds,
  studyTreatmentContext,
  Store,
  type PromotionGateOptions,
  type PromotionGateResult,
  type Run,
  type Study,
} from '@mlstack/engine';
import {
  buildRunTreeFromResults,
  compareExperimentGroups,
  evaluatePromotionEligibility,
  type AggregationPoint,
  type ExperimentResult,
  type RunTreeNode,
  type StatisticalComparison,
  type TieBreakerDiff,
} from '@mlstack/evaluate';

export function loadExperimentResult(store: Store, run: Run, needMetrics = true): ExperimentResult {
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
 * Engine-backed adapter for statistical run comparison: loads runs, metric points, and mutable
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

export function buildRunTree(store: Store, studyId?: string, visibleRuns?: Run[]): RunTreeNode[] {
  const runs = visibleRuns ?? (studyId ? store.runsForStudy(studyId) : store.list<Run>('runs'));
  const results = runs.filter(run => evaluationRole(run.spec) === 'validation').map(run => {
    const hasSummary = run.summary_metrics && run.summary_metrics.primary_final !== undefined;
    return loadExperimentResult(store, run, !hasSummary);
  });
  return buildRunTreeFromResults(results);
}

/**
 * Canonical Engine + Evaluate promotion gate adapter: loads study policy and run evidence
 * from `Store`, then delegates scientific eligibility to `@mlstack/evaluate`'s
 * `evaluatePromotionEligibility`.
 */
export function evaluateStudyPromotionGate(
  store: Store,
  studyId: string,
  candidateRunIds: string[],
  baselineRunIds?: string[],
  options?: PromotionGateOptions,
): PromotionGateResult {
  const study = store.study(studyId);
  const currentEpoch = study.protocol_epoch ?? 1;
  const uniqueCandIds = [...new Set(candidateRunIds)];
  if (uniqueCandIds.length === 0) {
    throw new Error('At least one candidate run ID is required for promotion');
  }
  const resolvedBase = resolveCurrentEpochBaselineIds(store, study);
  if (baselineRunIds === undefined && resolvedBase.missingIds.length > 0) {
    return {
      eligible: false,
      promotion_kind: 'competitive_promotion',
      readiness: 'blocked_integrity_failure',
      reasons: [
        `Configured study baseline record(s) are missing or unreadable: ${resolvedBase.missingIds.join(', ')}`,
      ],
      warnings: [],
      warning_codes: [],
      required_seeds: Math.max(1, study.config?.promote_after_seeds ?? 1),
      observed_distinct_seeds: 0,
      candidate_run_ids: uniqueCandIds,
      baseline_run_ids: [],
      promoted_run_id: null,
      delta: null,
    };
  }
  const baseIds = baselineRunIds !== undefined
    ? [...new Set(baselineRunIds)]
    : resolvedBase.baselineIds;

  const candidateResults = uniqueCandIds.map(id => loadExperimentResult(store, store.run(id)));
  const baselineResults = baseIds.map(id => loadExperimentResult(store, store.run(id)));

  return evaluatePromotionEligibility({
    study: {
      id: study.id,
      protocol_epoch: currentEpoch,
      root_run_id: resolvedBase.baselineIds[0] ?? null,
      baseline_run_ids: resolvedBase.baselineIds.length > 0 ? resolvedBase.baselineIds : null,
      objective: study.config?.objective,
      metric: study.config?.metric,
      direction: study.config?.direction,
      promote_after_seeds: study.config?.promote_after_seeds,
      promote_require_ci: study.config?.promote_require_ci,
      allow_budget_mismatch: study.config?.allow_budget_mismatch,
      startup_check_enabled: Boolean(study.config?.startup_check?.enabled),
    },
    candidates: candidateResults,
    baseline: baselineResults,
    allow_baseline_establishment: options?.allowBaselineEstablishment,
    strict_auto: options?.strictAuto,
  }, studyTreatmentContext(study, options?.treatmentContext));
}

// Wire canonical Evaluate promotion eligibility and statistical comparison into Engine,
// keeping @mlstack/engine free of Evaluate dependencies.
registerPromotionComparator(compareRunsStatistical);
registerPromotionEvaluator(evaluateStudyPromotionGate);
