import type { ErrorSliceEntry, ErrorSlicesSummary, MetricPoint, RunDiagnostics } from '@mlstack/contracts';
import type { DiagnosticsInput } from './types.js';

/** Parse and rank a raw `eval_slices.json` payload (schema_version 1), returning the worst 3 slices. */
export function parseAndRankErrorSlices(
  raw: unknown,
  direction: 'maximize' | 'minimize',
  sourcePath = 'eval_slices.json',
): ErrorSlicesSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const doc = raw as { schema_version?: number; slices?: unknown[] };
  if (doc.schema_version !== 1 || !Array.isArray(doc.slices)) return null;
  const slices: ErrorSliceEntry[] = [];
  for (const item of doc.slices.slice(0, 64)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.slice !== 'string' || !obj.slice.trim() || typeof obj.metric !== 'string' || !obj.metric.trim()) continue;
    if (typeof obj.value !== 'number' || !Number.isFinite(obj.value)) continue;
    if (typeof obj.count !== 'number' || !Number.isInteger(obj.count) || obj.count < 0) continue;
    const entry: ErrorSliceEntry = {
      slice: obj.slice.slice(0, 80),
      metric: obj.metric.slice(0, 80),
      value: Math.round(obj.value * 1e6) / 1e6,
      count: obj.count,
      ...(Array.isArray(obj.worst_examples)
        ? { worst_examples: obj.worst_examples.slice(0, 5).map(x => String(x).slice(0, 120)) }
        : {}),
    };
    slices.push(entry);
  }
  if (slices.length === 0) return null;
  const worst = [...slices]
    .sort((a, b) => (direction === 'maximize' ? a.value - b.value : b.value - a.value))
    .slice(0, 3);
  return { schema_version: 1, slices, worst_slices: worst, source_path: sourcePath };
}

/** Ordinary least-squares linear slope of `value` vs `step`, rounded to 6 decimal places. */
export function linearSlope(points: MetricPoint[]): number | null {
  if (points.length < 2) return null;
  const n = points.length;
  let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
  for (const p of points) {
    sumX += p.step;
    sumY += p.value;
    sumXY += p.step * p.value;
    sumXX += p.step * p.step;
  }
  const denom = n * sumXX - sumX * sumX;
  if (Math.abs(denom) < 1e-12) return 0;
  return Math.round(((n * sumXY - sumX * sumY) / denom) * 1e6) / 1e6;
}

/** Pure step-throughput calculation from metric timestamps or fallback wall time. */
export function computeStepsPerSec(
  points: MetricPoint[],
  fallbackWallSec?: number | null,
  preferredMetric?: string,
): number | null {
  if (points.length < 2) return null;
  const byName = new Map<string, MetricPoint[]>();
  for (const p of points) {
    const arr = byName.get(p.name) ?? [];
    arr.push(p);
    byName.set(p.name, arr);
  }

  let bestSeries: MetricPoint[] | null = null;
  let bestSpan = 0;
  let bestPriority = -1;
  for (const [name, series] of byName.entries()) {
    if (series.length < 2) continue;
    const sorted = [...series].sort((a, b) => a.step - b.step);
    const span = sorted.at(-1)!.step - sorted[0]!.step;
    if (span <= 0) continue;
    const priority = name.startsWith('train_') ? 2 : name === preferredMetric ? 1 : 0;
    if (span > bestSpan || (span === bestSpan && priority > bestPriority)) {
      bestSpan = span;
      bestPriority = priority;
      bestSeries = sorted;
    }
  }
  if (!bestSeries || bestSpan <= 0) return null;

  const first = bestSeries[0]!;
  const last = bestSeries.at(-1)!;
  if (first.timestamp !== undefined && last.timestamp !== undefined && last.timestamp > first.timestamp) {
    const sec = (last.timestamp - first.timestamp) / 1000;
    return sec > 0 ? Math.round((bestSpan / sec) * 1000) / 1000 : null;
  }
  if (fallbackWallSec && fallbackWallSec > 0) {
    return Math.round((bestSpan / fallbackWallSec) * 1000) / 1000;
  }
  return null;
}

/**
 * Pure post-run diagnostics computation on supplied metric points, telemetry, and optional error slices.
 * Produces the exact `RunDiagnostics` schema without filesystem or SQLite access.
 */
export function computeRunDiagnostics(input: DiagnosticsInput): RunDiagnostics {
  const { run, points } = input;
  const telemetry = input.telemetry ?? null;
  const wallTimeSec: number | null = input.wall_time_sec !== undefined
    ? input.wall_time_sec
    : (input.final_wall_time_sec ?? telemetry?.wall_time_sec ?? null);
  const watchdogTrigger = input.watchdog_trigger ?? null;

  // Identify primary loss series for slope analysis
  const lossCandidates = ['train_loss', 'loss', 'val_loss'];
  let lossMetric: string | null = null;
  let lossSeries: MetricPoint[] = [];
  for (const name of lossCandidates) {
    const s = points.filter(p => p.name === name).sort((a, b) => a.step - b.step);
    if (s.length >= 2) {
      lossMetric = name;
      lossSeries = s;
      break;
    }
  }
  if (!lossMetric && run.spec.direction === 'minimize') {
    const s = points.filter(p => p.name === run.spec.metric).sort((a, b) => a.step - b.step);
    if (s.length >= 2) {
      lossMetric = run.spec.metric;
      lossSeries = s;
    }
  }

  const lossSlopeOverall = linearSlope(lossSeries);
  const mid = Math.ceil(lossSeries.length / 2);
  const lossSlopeEarly = lossSeries.length >= 4 ? linearSlope(lossSeries.slice(0, mid)) : lossSlopeOverall;
  const lossSlopeLate = lossSeries.length >= 4 ? linearSlope(lossSeries.slice(mid)) : lossSlopeOverall;

  // Also compute slopes for the run's declared primary metric (handles maximize metrics like accuracy/F1/throughput).
  const primarySeries = points.filter(p => p.name === run.spec.metric).sort((a, b) => a.step - b.step);
  const primarySlopeOverall = linearSlope(primarySeries);
  const pMid = Math.ceil(primarySeries.length / 2);
  const primarySlopeEarly = primarySeries.length >= 4 ? linearSlope(primarySeries.slice(0, pMid)) : primarySlopeOverall;
  const primarySlopeLate = primarySeries.length >= 4 ? linearSlope(primarySeries.slice(pMid)) : primarySlopeOverall;

  // Compute train/val gap (absolute and relative) when both train and val counterparts exist
  const latestOf = (name: string) => points.filter(p => p.name === name).sort((a, b) => a.step - b.step).at(-1)?.value ?? null;
  let trainValGap: number | null = null;
  let trainValRelativeGap: number | null = null;
  const trainLoss = latestOf('train_loss');
  const valLoss = latestOf('val_loss');
  if (trainLoss !== null && valLoss !== null) {
    trainValGap = Math.round((valLoss - trainLoss) * 1e6) / 1e6;
    if (Math.abs(trainLoss) > 1e-6) {
      trainValRelativeGap = Math.round(((valLoss - trainLoss) / Math.abs(trainLoss)) * 1e6) / 1e6;
    }
  } else {
    const trainAcc = latestOf('train_acc') ?? latestOf('train_accuracy');
    const valAcc = latestOf('val_acc') ?? latestOf('val_accuracy');
    if (trainAcc !== null && valAcc !== null) {
      trainValGap = Math.round((trainAcc - valAcc) * 1e6) / 1e6;
      if (Math.abs(trainAcc) > 1e-6) {
        trainValRelativeGap = Math.round(((trainAcc - valAcc) / Math.abs(trainAcc)) * 1e6) / 1e6;
      }
    }
  }

  let maxStep = 0;
  for (const p of points) {
    if (p.step > maxStep) maxStep = p.step;
  }
  const stepsPerSec = telemetry?.steps_per_sec ?? computeStepsPerSec(points, wallTimeSec, run.spec.metric);

  const flags: string[] = [];
  if (watchdogTrigger) {
    flags.push(`watchdog:${watchdogTrigger.code}`);
  }
  if (lossSlopeOverall !== null) {
    if (lossSlopeOverall < -1e-6) flags.push('loss_decreasing');
    else if (lossSlopeOverall > 1e-4) flags.push('loss_increasing');
    else flags.push('loss_flat');
  } else if (primarySlopeOverall !== null) {
    const improving = run.spec.direction === 'maximize' ? primarySlopeOverall > 1e-6 : primarySlopeOverall < -1e-6;
    const degrading = run.spec.direction === 'maximize' ? primarySlopeOverall < -1e-4 : primarySlopeOverall > 1e-4;
    if (improving) flags.push('primary_metric_improving');
    else if (degrading) flags.push('primary_metric_degrading');
    else flags.push('primary_metric_flat');
  }
  if (
    (trainValGap !== null && trainValGap > 0.25) ||
    (trainValRelativeGap !== null && trainValRelativeGap > 0.25 && (trainValGap ?? 0) > 0.05)
  ) {
    flags.push('overfitting_gap');
  }
  if (telemetry?.peak_vram_mib && telemetry.total_vram_mib && telemetry.peak_vram_mib / telemetry.total_vram_mib > 0.9) {
    flags.push('high_vram_utilization');
  }
  if (run.status === 'failed' && !watchdogTrigger) {
    flags.push('process_failed');
  }

  const errorSlices = input.error_slices !== undefined
    ? input.error_slices
    : (input.raw_error_slices !== undefined
      ? parseAndRankErrorSlices(input.raw_error_slices, run.spec.direction, input.error_slices_source_path)
      : null);
  if (errorSlices) flags.push('has_error_slices');

  return {
    schema_version: 1,
    run_id: run.id,
    generated_at: input.generated_at ?? new Date().toISOString(),
    loss_metric: lossMetric,
    loss_slope_overall: lossSlopeOverall,
    loss_slope_early: lossSlopeEarly,
    loss_slope_late: lossSlopeLate,
    primary_metric: primarySeries.length >= 2 ? run.spec.metric : null,
    primary_metric_slope_overall: primarySlopeOverall,
    primary_metric_slope_early: primarySlopeEarly,
    primary_metric_slope_late: primarySlopeLate,
    train_val_gap: trainValGap,
    train_val_relative_gap: trainValRelativeGap,
    total_steps: maxStep,
    steps_per_sec: stepsPerSec,
    wall_time_sec: wallTimeSec,
    peak_vram_mib: telemetry?.peak_vram_mib ?? null,
    mean_gpu_util_pct: telemetry?.mean_gpu_util_pct ?? null,
    watchdog_trigger: watchdogTrigger,
    ...(errorSlices ? { error_slices: errorSlices } : {}),
    flags,
  };
}
