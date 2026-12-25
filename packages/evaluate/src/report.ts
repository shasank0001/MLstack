import { resolveFinalPrimaryMetric } from './compare.js';
import type {
  ReportData,
  ReportEpochSeries,
  ReportInput,
  ReportParetoPoint,
  ReportRunRow,
  ReportTrajectoryPoint,
} from './types.js';

function computeParetoRunIds(
  points: { runId: string; value: number; wallSec: number | null; epoch: number }[],
  currentEpoch: number,
  direction: 'maximize' | 'minimize',
): Set<string> {
  const candidates = points.filter(
    (p): p is { runId: string; value: number; wallSec: number; epoch: number } =>
      p.epoch === currentEpoch && p.wallSec !== null && Number.isFinite(p.wallSec),
  );
  const pareto = new Set<string>();
  for (const a of candidates) {
    let dominated = false;
    for (const b of candidates) {
      if (a.runId === b.runId) continue;
      const bBetterOrEqMetric = direction === 'maximize' ? b.value >= a.value : b.value <= a.value;
      const bStrictlyBetterMetric = direction === 'maximize' ? b.value > a.value : b.value < a.value;
      const bBetterOrEqWall = b.wallSec <= a.wallSec;
      const bStrictlyBetterWall = b.wallSec < a.wallSec;
      if (bBetterOrEqMetric && bBetterOrEqWall && (bStrictlyBetterMetric || bStrictlyBetterWall)) {
        dominated = true;
        break;
      }
    }
    if (!dominated) pareto.add(a.runId);
  }
  return pareto;
}

/**
 * Pure report data construction from supplied study metadata and `ExperimentResult`s.
 * Contains no SQLite, filesystem, or HTML rendering dependencies.
 */
export function buildReportData(input: ReportInput): ReportData {
  const { study, results } = input;
  const runs = results.map(r => r.run);
  const currentEpoch = study.protocol_epoch ?? 1;
  const metric = input.best_run?.metric ?? study.config?.metric ?? runs.at(-1)?.spec.metric ?? 'metric';
  const direction = study.config?.direction ?? runs.at(-1)?.spec.direction ?? 'minimize';

  const valueById = new Map<string, number | null>();
  const runById = new Map(runs.map(r => [r.id, r]));
  for (const item of results) {
    valueById.set(item.run.id, resolveFinalPrimaryMetric(item));
  }

  const completedPts: ReportTrajectoryPoint[] = [];
  const completedWithEpoch: { runId: string; value: number; wallSec: number | null; epoch: number }[] = [];
  let completedIdx = 0;
  for (const item of results) {
    const r = item.run;
    if (r.status !== 'completed' || r.spec.metric !== metric) continue;
    const val = valueById.get(r.id) ?? null;
    if (val === null) continue;
    completedIdx += 1;
    const epoch = r.protocol_epoch ?? 1;
    const wallSec = r.diagnostics?.wall_time_sec ?? r.summary_metrics?.wall_time_sec ?? null;
    completedPts.push({
      idx: completedIdx,
      runId: r.id,
      name: r.spec.name,
      protocol_epoch: epoch,
      value: val,
      wallSec,
    });
    completedWithEpoch.push({
      runId: r.id,
      value: val,
      wallSec,
      epoch,
    });
  }

  const paretoIds = input.pareto_run_ids
    ? new Set(input.pareto_run_ids)
    : computeParetoRunIds(completedWithEpoch, currentEpoch, direction);

  const paretoPoints: ReportParetoPoint[] = completedPts
    .filter((p): p is ReportTrajectoryPoint & { wallSec: number } => p.wallSec !== null && Number.isFinite(p.wallSec))
    .map(p => ({
      runId: p.runId,
      name: p.name,
      protocol_epoch: p.protocol_epoch,
      value: p.value,
      wallSec: p.wallSec,
      isPareto: paretoIds.has(p.runId),
      isRoot: p.runId === study.root_run_id,
    }));

  // Group trajectory and Pareto series strictly by protocol_epoch so cross-epoch runs are never visually connected (R1).
  const epochSet = new Set<number>(completedPts.map(p => p.protocol_epoch));
  const sortedEpochs = [...epochSet].sort((a, b) => a - b);
  const epochs: ReportEpochSeries[] = sortedEpochs.map(ep => {
    const epTraj = completedPts
      .filter(p => p.protocol_epoch === ep)
      .map((p, i) => ({ ...p, idx: i + 1 }));
    const epParetoIds = ep === currentEpoch && input.pareto_run_ids
      ? paretoIds
      : computeParetoRunIds(completedWithEpoch, ep, direction);
    const epPareto: ReportParetoPoint[] = epTraj
      .filter((p): p is ReportTrajectoryPoint & { wallSec: number } => p.wallSec !== null && Number.isFinite(p.wallSec))
      .map(p => ({
        runId: p.runId,
        name: p.name,
        protocol_epoch: ep,
        value: p.value,
        wallSec: p.wallSec,
        isPareto: epParetoIds.has(p.runId),
        isRoot: p.runId === study.root_run_id,
      }));
    return {
      protocol_epoch: ep,
      trajectory_points: epTraj,
      pareto_points: epPareto,
    };
  });

  const rows: ReportRunRow[] = runs.map(r => {
    const val = valueById.get(r.id) ?? null;
    const parent = r.parent_run_id ? runById.get(r.parent_run_id) : undefined;
    const pVal = parent ? (valueById.get(parent.id) ?? null) : null;
    const delta = val !== null && pVal !== null && (parent?.protocol_epoch ?? 1) === (r.protocol_epoch ?? 1)
      ? val - pVal
      : null;
    return {
      id: r.id,
      name: r.spec.name,
      seed: r.spec.seed ?? null,
      parent_run_id: r.parent_run_id ?? null,
      protocol_epoch: r.protocol_epoch ?? 1,
      status: r.status,
      value: val,
      delta_vs_parent: delta,
      wall_time_sec: r.diagnostics?.wall_time_sec ?? r.summary_metrics?.wall_time_sec ?? null,
      peak_vram_mib: r.diagnostics?.peak_vram_mib ?? null,
      source_digest: r.provenance?.source_digest ?? null,
      evidence_provenance: r.evidence_provenance ?? null,
      diff_stats: r.diff_stats ?? null,
      flags: r.diagnostics?.flags ?? [],
      is_root: r.id === study.root_run_id,
      is_pareto: paretoIds.has(r.id),
    };
  });

  let bestValue: number | null = null;
  if (input.best_run !== undefined) {
    bestValue = input.best_run?.value ?? null;
  } else {
    const currentEpochPts = completedWithEpoch.filter(p => p.epoch === currentEpoch);
    for (const pt of currentEpochPts) {
      if (bestValue === null) {
        bestValue = pt.value;
      } else if (direction === 'maximize' ? pt.value > bestValue : pt.value < bestValue) {
        bestValue = pt.value;
      }
    }
  }

  const totalWallTimeSec = input.total_wall_time_sec !== undefined && input.total_wall_time_sec !== null
    ? input.total_wall_time_sec
    : runs.reduce((acc, r) => acc + (r.diagnostics?.wall_time_sec ?? r.summary_metrics?.wall_time_sec ?? 0), 0);

  const promotions = input.promotions ?? [];

  return {
    study: {
      id: study.id,
      title: study.title,
      hypothesis: study.hypothesis,
      mode: study.mode ?? 'interactive',
      status: study.status ?? 'active',
      protocol_epoch: currentEpoch,
      root_run_id: study.root_run_id ?? null,
    },
    metric,
    direction,
    best_value: bestValue,
    runs_count: runs.length,
    total_wall_time_sec: totalWallTimeSec,
    promotions_count: promotions.length,
    stagnation_count: input.stagnation_count ?? 0,
    trajectory_points: completedPts,
    pareto_points: paretoPoints,
    epochs,
    rows,
    eval_peeks: input.eval_peeks ?? [],
    eval_peeks_warning: input.eval_peeks_warning ?? null,
    promotions,
  };
}
