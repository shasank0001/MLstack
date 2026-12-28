import type { EvalPeek } from '@mlstack/contracts';
import type { Run, Study } from '@mlstack/engine';

export interface ParetoEntry {
  run_id: string;
  name: string;
  metric: string;
  value: number;
  wall_time_sec: number | null;
  diff_lines: number | null;
}

export interface SearchGuidance {
  stagnation_count: number;
  pareto_frontier: ParetoEntry[];
  dead_branches: { parent_run_id: string; failed_or_regressed_children: number }[];
  recent_sibling_attempts: {
    run_id: string;
    name: string;
    status: Run['status'];
    final_value: number | null;
    delta_vs_parent: number | null;
    diff_lines: number | null;
  }[];
  eval_peeks_warning: string | null;
  duplicate_digest_warning: string | null;
}

export interface SearchStrategyContext {
  study: Study;
  currentEpoch: number;
  studyRuns: Run[];
  runById: Map<string, Run>;
  epochCompletedAll: { run: Run; val: number }[];
  bestRun: {
    id: string;
    name: string;
    metric: string;
    value: number;
    protocol_epoch: number;
  } | null;
  latest: Run | null;
  evalPeeks: EvalPeek[];
  getPrimaryMetric: (run: Run) => number | null;
}

/**
 * Pluggable search guidance strategy interface.
 * Isolates prescriptive search heuristics (such as dead-branch flagging, stagnation
 * detection, and Pareto frontier selection) from state packet assembly and execution
 * authority so strategies can be swapped, disabled, or benchmarked independently.
 */
export interface SearchStrategy {
  readonly name: string;
  computeGuidance(context: SearchStrategyContext): SearchGuidance;
}

export function computeParetoFrontier(
  entries: { run: Run; val: number; wallSec: number | null; diffLines: number | null }[],
  direction: 'maximize' | 'minimize',
  maxItems = 5,
  metricOverride?: string,
): ParetoEntry[] {
  const frontier: typeof entries = [];
  for (const a of entries) {
    let dominated = false;
    for (const b of entries) {
      if (a.run.id === b.run.id) continue;
      const bBetterMetric = direction === 'maximize' ? b.val >= a.val : b.val <= a.val;
      const bStrictlyBetterMetric = direction === 'maximize' ? b.val > a.val : b.val < a.val;
      const bFast =
        a.wallSec === null ? true : b.wallSec !== null && b.wallSec <= a.wallSec;
      const bStrictlyFast =
        b.wallSec !== null && a.wallSec !== null && b.wallSec < a.wallSec;
      const bSimple =
        a.diffLines === null ? true : b.diffLines !== null && b.diffLines <= a.diffLines;
      const bStrictlySimple =
        b.diffLines !== null && a.diffLines !== null && b.diffLines < a.diffLines;
      if (bBetterMetric && bFast && bSimple && (bStrictlyBetterMetric || bStrictlyFast || bStrictlySimple)) {
        dominated = true;
        break;
      }
    }
    if (!dominated) frontier.push(a);
  }
  frontier.sort((a, b) => (direction === 'maximize' ? b.val - a.val : a.val - b.val));
  return frontier.slice(0, maxItems).map(e => ({
    run_id: e.run.id,
    name: e.run.spec.name,
    metric: metricOverride ?? e.run.spec.metric,
    value: e.val,
    wall_time_sec: e.wallSec,
    diff_lines: e.diffLines,
  }));
}

/**
 * Compute consecutive non-improving comparable completed runs in the current protocol epoch.
 * Independent of optional prescriptive search guidance so early-stop rules still trigger
 * when search guidance is disabled.
 */
export function computeStagnationCount(
  context: Pick<
    SearchStrategyContext,
    'study' | 'currentEpoch' | 'studyRuns' | 'runById' | 'epochCompletedAll' | 'bestRun' | 'latest' | 'getPrimaryMetric'
  >,
): number {
  const { study, currentEpoch, studyRuns, runById, epochCompletedAll, bestRun, latest, getPrimaryMetric } = context;
  const refRun = (bestRun ? runById.get(bestRun.id) : undefined) ?? epochCompletedAll[0]?.run ?? latest;
  const targetMetric = study.config?.metric ?? refRun?.spec.metric ?? null;
  const targetDir: 'maximize' | 'minimize' =
    study.config?.objective?.kind === 'compute_at_quality'
      ? 'minimize'
      : study.config?.direction ?? refRun?.spec.direction ?? 'minimize';
  const epochChrono = studyRuns.filter(
    r => (r.protocol_epoch ?? 1) === currentEpoch && r.status !== 'proposed' && r.status !== 'approved' && r.status !== 'active',
  );
  let bestSoFar: number | null = null;
  let stagnationCount = 0;
  for (const r of epochChrono) {
    const val = r.status === 'completed' && (!targetMetric || r.spec.metric === targetMetric) ? getPrimaryMetric(r) : null;
    if (val !== null) {
      const improved = bestSoFar === null || (targetDir === 'maximize' ? val > bestSoFar : val < bestSoFar);
      if (improved) {
        bestSoFar = val;
        stagnationCount = 0;
      } else {
        stagnationCount += 1;
      }
    }
  }
  return stagnationCount;
}

/**
 * Default branch-aware quality-diversity search guidance strategy.
 * Only flags a parent as a dead branch when it has >= 2 measured regressions,
 * zero improved children, and is not an ancestor of `best_run` (A1).
 */
export const defaultSearchStrategy: SearchStrategy = {
  name: 'default',
  computeGuidance(context: SearchStrategyContext): SearchGuidance {
    const { study, currentEpoch, studyRuns, runById, epochCompletedAll, bestRun, latest, evalPeeks, getPrimaryMetric } = context;
    const refRun = (bestRun ? runById.get(bestRun.id) : undefined) ?? epochCompletedAll[0]?.run ?? latest;
    const targetMetric = study.config?.metric ?? refRun?.spec.metric ?? null;
    const targetDir: 'maximize' | 'minimize' =
      study.config?.objective?.kind === 'compute_at_quality'
        ? 'minimize'
        : study.config?.direction ?? refRun?.spec.direction ?? 'minimize';
    const epochChrono = studyRuns.filter(
      r => (r.protocol_epoch ?? 1) === currentEpoch && r.status !== 'proposed' && r.status !== 'approved' && r.status !== 'active',
    );
    const stagnationCount = computeStagnationCount(context);

    const paretoInputs = epochCompletedAll
      .filter(x => !targetMetric || x.run.spec.metric === targetMetric)
      .map(x => ({
        run: x.run,
        val: x.val,
        wallSec: x.run.diagnostics?.wall_time_sec ?? x.run.summary_metrics?.wall_time_sec ?? null,
        diffLines: x.run.diff_stats ? x.run.diff_stats.lines_added + x.run.diff_stats.lines_removed : null,
      }));
    const paretoFrontier = computeParetoFrontier(
      paretoInputs,
      targetDir,
      5,
      study.config?.objective?.kind === 'compute_at_quality' ? 'wall_time_sec' : undefined,
    );

    const failedByParent = new Map<string, number>();
    const improvedByParent = new Set<string>();
    for (const r of epochChrono) {
      if (!r.parent_run_id) continue;
      const parent = runById.get(r.parent_run_id);
      const val = getPrimaryMetric(r);
      const parentVal = parent ? getPrimaryMetric(parent) : null;
      const improved =
        r.status === 'completed' &&
        val !== null &&
        parentVal !== null &&
        (targetDir === 'maximize' ? val > parentVal : val < parentVal);
      if (improved) {
        improvedByParent.add(r.parent_run_id);
      }
      const regressed =
        r.status === 'completed' &&
        (val !== null && parentVal !== null && (targetDir === 'maximize' ? val <= parentVal : val >= parentVal));
      if (regressed) failedByParent.set(r.parent_run_id, (failedByParent.get(r.parent_run_id) ?? 0) + 1);
    }
    const bestAncestors = new Set<string>();
    let ancCur: string | null | undefined = bestRun?.id;
    while (ancCur && !bestAncestors.has(ancCur)) {
      bestAncestors.add(ancCur);
      ancCur = runById.get(ancCur)?.parent_run_id ?? null;
    }
    const deadBranches = [...failedByParent.entries()]
      .filter(([parentId, count]) => count >= 2 && !improvedByParent.has(parentId) && !bestAncestors.has(parentId))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([parent_run_id, failed_or_regressed_children]) => ({ parent_run_id, failed_or_regressed_children }));

    const siblingAnchor = study.root_run_id ?? latest?.parent_run_id ?? null;
    const recentSiblingAttempts = siblingAnchor
      ? epochChrono
          .filter(r => r.parent_run_id === siblingAnchor)
          .slice(-3)
          .map(r => {
            const val = getPrimaryMetric(r);
            const p = runById.get(siblingAnchor);
            const pVal = p ? getPrimaryMetric(p) : null;
            return {
              run_id: r.id,
              name: r.spec.name,
              status: r.status,
              final_value: val,
              delta_vs_parent: val !== null && pVal !== null ? Math.round((val - pVal) * 1e6) / 1e6 : null,
              diff_lines: r.diff_stats ? r.diff_stats.lines_added + r.diff_stats.lines_removed : null,
            };
          })
      : [];

    const warnPeeks = study.config?.warn_eval_peeks ?? 30;
    const hotPeek = evalPeeks.find(p => p.peek_count >= warnPeeks);
    const evalPeeksWarning = hotPeek
      ? `Split ${hotPeek.dataset_version}/${hotPeek.split_role} has been evaluated ${hotPeek.peek_count} times (threshold ${warnPeeks}); verify generalization on a clean holdout split before finalizing.`
      : null;

    let duplicateDigestWarning: string | null = null;
    if (latest?.provenance?.source_digest) {
      const priorDup = studyRuns.find(
        r =>
          r.id !== latest.id &&
          (r.protocol_epoch ?? 1) === (latest.protocol_epoch ?? 1) &&
          r.provenance?.source_digest === latest.provenance!.source_digest &&
          (r.spec.seed ?? null) === (latest.spec.seed ?? null),
      );
      if (priorDup) {
        duplicateDigestWarning = `Latest run ${latest.id} duplicated code digest and seed (${latest.spec.seed ?? 'none'}) of earlier run ${priorDup.id}.`;
      }
    }

    return {
      stagnation_count: stagnationCount,
      pareto_frontier: paretoFrontier,
      dead_branches: deadBranches,
      recent_sibling_attempts: recentSiblingAttempts,
      eval_peeks_warning: evalPeeksWarning,
      duplicate_digest_warning: duplicateDigestWarning,
    };
  },
};

/**
 * Neutral no-op strategy that disables prescriptive search heuristics so they can be
 * turned off or benchmarked independently against `defaultSearchStrategy`.
 */
export const nullSearchStrategy: SearchStrategy = {
  name: 'disabled',
  computeGuidance(): SearchGuidance {
    return {
      stagnation_count: 0,
      pareto_frontier: [],
      dead_branches: [],
      recent_sibling_attempts: [],
      eval_peeks_warning: null,
      duplicate_digest_warning: null,
    };
  },
};

export type SearchStrategyName = 'default' | 'none';

export function resolveSearchStrategy(name?: string | null): SearchStrategy {
  if (!name || name === 'default') return defaultSearchStrategy;
  if (name === 'none' || name === 'disabled') return nullSearchStrategy;
  throw new Error(`Unknown search strategy "${name}". Available: default, none`);
}
