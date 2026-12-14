import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MetricPoint, WatchdogTrigger } from '@mlstack/contracts';
import { now } from './store.js';
import type { GpuSample } from './telemetry.js';
import type { WatchdogConfig } from './types.js';

export {
  collectProcessTreePids,
  computeStepsPerSec,
  parseGpuCsv,
  readOutputBytes,
  readProcessCpuTicks,
  readProcessGroupCpuTicks,
  sampleGpuTelemetryAsync,
  TelemetryCollector,
  type GpuSample,
} from './telemetry.js';

export interface IdleTrackerState {
  lastActiveAtMs: number;
  lastCpuTicks: number | null;
  lastOutputBytes: number;
  seenStepOne: boolean;
  oomObservedStep?: number | null;
}

export function createIdleTracker(startMs: number, initialOutputBytes = 0): IdleTrackerState {
  return { lastActiveAtMs: startMs, lastCpuTicks: null, lastOutputBytes: initialOutputBytes, seenStepOne: false };
}

export interface Tier1Input {
  elapsedSec: number;
  timeoutSec: number;
  nowMs: number;
  logTail: string;
  stdoutTail?: string;
  stderrTail?: string;
  stderrMtimeMs?: number;
  rawMetricsJsonl: string;
  latestMetricStep?: number | null;
  latestMetricTimestampMs?: number | null;
  gpuSample: GpuSample | null;
  cpuTicks: number | null;
  outputBytes: number;
  hasStepOne: boolean;
  idle: IdleTrackerState;
  config?: WatchdogConfig;
}

const OOM_PATTERNS = [
  /CUDA out of memory/gi,
  /torch\.OutOfMemoryError/gi,
  /OutOfMemoryError:\s*CUDA/gi,
  /CUDNN_STATUS_ALLOC_FAILED/gi,
  /HIP out of memory/gi,
];

const OOM_RECOVERY_PATTERN = /\b(?:recover(?:ed|ing)?|retrying|retry\s+with|reduced?\s+batch)\b|^\s*(?:step|epoch|iter)\s*[=:]\s*\d+/mi;

function extractMaxMetricProgress(rawMetricsJsonl: string): { maxStep: number | null; maxTimestampMs: number | null } {
  let maxStep: number | null = null;
  let maxTimestampMs: number | null = null;
  if (!rawMetricsJsonl) return { maxStep, maxTimestampMs };
  for (const line of rawMetricsJsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      if (typeof parsed.step === 'number' && Number.isSafeInteger(parsed.step) && parsed.step >= 0) {
        maxStep = maxStep === null ? parsed.step : Math.max(maxStep, parsed.step);
      }
      if (typeof parsed.timestamp === 'number' && Number.isSafeInteger(parsed.timestamp) && parsed.timestamp > 0) {
        maxTimestampMs = maxTimestampMs === null ? parsed.timestamp : Math.max(maxTimestampMs, parsed.timestamp);
      }
    } catch { /* Ignore partial/non-JSON lines. */ }
  }
  return { maxStep, maxTimestampMs };
}

function findLastOomMatch(text: string): { matchText: string; afterNewline: string } | null {
  if (!text) return null;
  let lastMatchText: string | null = null;
  let lastMatchEnd = -1;
  for (const re of OOM_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const end = m.index + m[0].length;
      if (end > lastMatchEnd) {
        lastMatchEnd = end;
        lastMatchText = m[0];
      }
    }
  }
  if (lastMatchText === null) return null;
  const nlIdx = text.indexOf('\n', lastMatchEnd);
  const afterNewline = nlIdx === -1 ? '' : text.slice(nlIdx + 1);
  return { matchText: lastMatchText, afterNewline };
}

const NAN_INF_LOG_PATTERNS = [
  /\b(?:train_|val_|eval_)?loss\s*[=:]\s*(?:nan|inf|-inf)\b/i,
  /Metric\s+['"][^'"]+['"]\s+at step\s+\d+\s+is not finite/i,
];

const NON_FINITE_STRINGS = new Set(['nan', 'infinity', '-infinity', 'inf', '-inf']);

function isLossLikeKey(name: string): boolean {
  return /(?:^|_)(?:loss|nll|bpb|ppl|perplexity)(?:$|_)/i.test(name);
}

function isNonFiniteMetricValue(val: unknown, isLossKey: boolean): boolean {
  if (typeof val === 'number') return !Number.isFinite(val);
  if (typeof val === 'string') return NON_FINITE_STRINGS.has(val.trim().toLowerCase());
  if (val === null) return isLossKey;
  return false;
}

function jsonlLineHasNonFinite(trimmed: string): boolean {
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const obj = parsed as Record<string, unknown>;
    if ('value' in obj && typeof obj.name === 'string') {
      if (isNonFiniteMetricValue(obj.value, isLossLikeKey(obj.name))) return true;
    }
    if ('metrics' in obj && obj.metrics && typeof obj.metrics === 'object' && !Array.isArray(obj.metrics)) {
      for (const [key, val] of Object.entries(obj.metrics as Record<string, unknown>)) {
        if (isNonFiniteMetricValue(val, isLossLikeKey(key))) return true;
      }
    }
    return false;
  } catch {
    // Bare Python NaN/Infinity/-Infinity tokens are invalid JSON; detect them directly.
    if (/"value"\s*:\s*(?:NaN|Infinity|-Infinity)\b/i.test(trimmed)) return true;
    if (/"metrics"\s*:\s*\{[^}]*:\s*(?:NaN|Infinity|-Infinity)\b/i.test(trimmed)) return true;
    return false;
  }
}

/** Tier 1 process-local watchdogs: OOM, NaN/Inf, sustained GPU+CPU/stdout idle with startup grace, per-run wall-time. */
export function evaluateTier1Watchdogs(input: Tier1Input): WatchdogTrigger | null {
  const cfg = input.config ?? {};
  const oomEnabled = cfg.oom_enabled ?? true;
  const nanInfEnabled = cfg.nan_inf_enabled ?? true;
  const startupGraceSec = cfg.startup_grace_sec ?? 60;
  const idleWindowSec = cfg.idle_window_sec ?? 180;

  // 1. Per-run wall-time limit
  if (input.elapsedSec >= input.timeoutSec) {
    return {
      tier: 1,
      code: 'wall_time',
      reason: `Approved wall-time limit reached (${Math.round(input.elapsedSec)}s >= ${input.timeoutSec}s)`,
      triggered_at: now(),
      evidence: { elapsed_sec: Math.round(input.elapsedSec), timeout_sec: input.timeoutSec },
    };
  }

  // 2. CUDA OOM detection: require recovery strictly after a newline following the OOM line
  //    OR a newer metric step logged in metrics.jsonl after OOM was first observed (handles stderr OOM + stdout/metrics recovery).
  if (oomEnabled) {
    const oomMatch = (input.stderrTail !== undefined || input.stdoutTail !== undefined)
      ? (findLastOomMatch(input.stderrTail ?? '') ?? findLastOomMatch(input.stdoutTail ?? ''))
      : findLastOomMatch(input.logTail);
    if (oomMatch !== null) {
      const parsedProgress = extractMaxMetricProgress(input.rawMetricsJsonl);
      const currentStep = input.latestMetricStep !== undefined ? input.latestMetricStep : parsedProgress.maxStep;
      const currentTs = input.latestMetricTimestampMs !== undefined ? input.latestMetricTimestampMs : parsedProgress.maxTimestampMs;
      const sameStreamRecovered = OOM_RECOVERY_PATTERN.test(oomMatch.afterNewline);
      const stepAdvancedAfterOom =
        input.idle.oomObservedStep !== undefined &&
        currentStep !== null &&
        (input.idle.oomObservedStep === null || currentStep > input.idle.oomObservedStep);
      const metricLoggedAfterStderrOom =
        input.stderrMtimeMs !== undefined &&
        currentTs !== null &&
        currentTs > input.stderrMtimeMs;
      if (input.idle.oomObservedStep === undefined) {
        input.idle.oomObservedStep = currentStep;
      }
      if (!sameStreamRecovered && !stepAdvancedAfterOom && !metricLoggedAfterStderrOom) {
        return {
          tier: 1,
          code: 'cuda_oom',
          reason: `CUDA OOM detected in process logs: ${oomMatch.matchText}`,
          triggered_at: now(),
          evidence: { match: oomMatch.matchText },
        };
      }
    }
  }

  // 3. NaN / Inf loss detection (in raw metrics.jsonl or logs)
  if (nanInfEnabled) {
    if (input.rawMetricsJsonl) {
      for (const line of input.rawMetricsJsonl.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (jsonlLineHasNonFinite(trimmed)) {
          return {
            tier: 1,
            code: 'nan_inf',
            reason: 'Non-finite (NaN/Inf) metric detected in metrics.jsonl',
            triggered_at: now(),
            evidence: { line: trimmed.slice(0, 200) },
          };
        }
      }
    }
    if (input.logTail) {
      for (const re of NAN_INF_LOG_PATTERNS) {
        const m = input.logTail.match(re);
        if (m) {
          return {
            tier: 1,
            code: 'nan_inf',
            reason: `NaN/Inf loss detected in process logs: ${m[0]}`,
            triggered_at: now(),
            evidence: { match: m[0] },
          };
        }
      }
    }
  }

  // 4. Sustained GPU + CPU/stdout idle with startup grace
  if (input.hasStepOne) input.idle.seenStepOne = true;
  // Detect both CPU tick advances AND downward transitions (e.g. DataLoader worker subprocesses exiting cleanly)
  // so an exiting worker never leaves lastCpuTicks artificially high and triggers false-positive idle kills.
  const cpuChanged = input.cpuTicks !== null && input.idle.lastCpuTicks !== null && input.cpuTicks !== input.idle.lastCpuTicks;
  const outputAdvanced = input.outputBytes > input.idle.lastOutputBytes;
  // When per-PID GPU ownership is known and false, unrelated processes on the GPU must not mask a hung job.
  const gpuActive =
    input.gpuSample !== null &&
    input.gpuSample.gpu_util_pct > 2 &&
    input.gpuSample.process_on_gpu !== false;

  if (input.idle.lastCpuTicks === null && input.cpuTicks !== null) {
    input.idle.lastCpuTicks = input.cpuTicks;
    input.idle.lastActiveAtMs = input.nowMs;
    input.idle.lastOutputBytes = Math.max(input.idle.lastOutputBytes, input.outputBytes);
  } else if (cpuChanged || outputAdvanced || gpuActive) {
    input.idle.lastActiveAtMs = input.nowMs;
    if (input.cpuTicks !== null) input.idle.lastCpuTicks = input.cpuTicks;
    input.idle.lastOutputBytes = Math.max(input.idle.lastOutputBytes, input.outputBytes);
  }

  const pastGrace = input.elapsedSec >= startupGraceSec || input.idle.seenStepOne;
  const idleSec = (input.nowMs - input.idle.lastActiveAtMs) / 1000;
  if (pastGrace && idleSec >= idleWindowSec) {
    return {
      tier: 1,
      code: 'gpu_cpu_idle',
      reason: `Sustained GPU+CPU/stdout stall detected for ${Math.round(idleSec)}s (threshold ${idleWindowSec}s)`,
      triggered_at: now(),
      evidence: {
        idle_sec: Math.round(idleSec),
        idle_window_sec: idleWindowSec,
        gpu_util_pct: input.gpuSample?.gpu_util_pct ?? null,
        output_bytes: input.outputBytes,
      },
    };
  }

  return null;
}

export interface Tier2Input {
  points: MetricPoint[];
  primaryMetric: string;
  direction: 'maximize' | 'minimize';
  baselinePoints?: MetricPoint[];
  peerCurves?: MetricPoint[][];
  runElapsedSec?: number;
  maxWallTimeSec?: number;
  studyWallTimeSec?: number;
  maxTotalWallTimeSec?: number;
  config?: WatchdogConfig;
}

function selectSingleSeries(points: MetricPoint[], candidates: string[]): MetricPoint[] {
  for (const name of candidates) {
    const series = points.filter(p => p.name === name).sort((a, b) => a.step - b.step);
    if (series.length > 0) return series;
  }
  return [];
}

/** Tier 2 study watchdogs: divergence, flatlining, study wall-time cap, and opt-in 25% baseline pruning. */
export function evaluateTier2Watchdogs(input: Tier2Input): WatchdogTrigger | null {
  const cfg = input.config ?? {};

  // 1. Study cumulative wall-time cap
  if (input.studyWallTimeSec !== undefined && input.maxTotalWallTimeSec !== undefined &&
      input.studyWallTimeSec >= input.maxTotalWallTimeSec) {
    return {
      tier: 2,
      code: 'study_wall_time',
      reason: `Study max_total_wall_time_sec cap reached (${Math.round(input.studyWallTimeSec)}s >= ${input.maxTotalWallTimeSec}s)`,
      triggered_at: now(),
      evidence: { study_wall_time_sec: input.studyWallTimeSec, max_total_wall_time_sec: input.maxTotalWallTimeSec },
    };
  }

  // 2. Divergence detection on a single consistent loss series (never mixing distinct metric names)
  if (cfg.divergence_enabled ?? true) {
    const lossNames = input.direction === 'minimize'
      ? ['train_loss', 'loss', input.primaryMetric]
      : ['train_loss', 'loss'];
    const lossSeries = selectSingleSeries(input.points, lossNames);
    if (lossSeries.length >= 4) {
      const initial = Math.abs(lossSeries[0]!.value);
      let minLoss = Infinity;
      for (let i = 0; i < lossSeries.length - 3; i++) {
        const absVal = Math.abs(lossSeries[i]!.value);
        if (absVal < minLoss) minLoss = absVal;
      }
      if (initial > 1e-6 || (Number.isFinite(minLoss) && minLoss > 1e-6)) {
        const threshold = Math.max(initial * 5, Number.isFinite(minLoss) ? minLoss * 10 : 0);
        const tail3 = lossSeries.slice(-3);
        if (threshold > 0 && tail3.every(p => p.value > threshold)) {
          return {
            tier: 2,
            code: 'divergence',
            reason: `Training loss (${tail3[0]!.name}) diverged (last 3 values > ${threshold.toFixed(4)}: ${tail3.map(p => p.value).join(', ')})`,
            triggered_at: now(),
            evidence: { metric: tail3[0]!.name, initial_loss: lossSeries[0]!.value, threshold, recent: tail3 },
          };
        }
      }
    }
  }

  // 3. Flatlining detection on a single consistent metric series (never mixing distinct metrics)
  const flatSteps = cfg.flatline_steps ?? 12;
  if (flatSteps >= 4) {
    const series = selectSingleSeries(input.points, ['train_loss', 'loss', input.primaryMetric]);
    if (series.length >= flatSteps) {
      const tail = series.slice(-flatSteps);
      let minVal = Infinity;
      let maxVal = -Infinity;
      for (const p of tail) {
        if (p.value < minVal) minVal = p.value;
        if (p.value > maxVal) maxVal = p.value;
      }
      if (maxVal - minVal < 1e-9) {
        return {
          tier: 2,
          code: 'flatline',
          reason: `Metric ${tail[0]!.name} flatlined at ${tail[0]!.value} for ${flatSteps} consecutive steps`,
          triggered_at: now(),
          evidence: { metric: tail[0]!.name, value: tail[0]!.value, consecutive_steps: flatSteps },
        };
      }
    }
  }

  // 4. Opt-in 25% baseline pruning (disabled by default; sign-safe; supports step or wall_time alignment)
  if (cfg.enable_baseline_pruning && input.baselinePoints && input.baselinePoints.length > 0) {
    const frac = cfg.prune_after_fraction ?? 0.25;
    const margin = cfg.prune_margin_fraction ?? 0.25;
    const align = cfg.baseline_prune_align ?? 'step';
    const baseSeries = input.baselinePoints.filter(p => p.name === input.primaryMetric).sort((a, b) => a.step - b.step);
    const curSeries = input.points.filter(p => p.name === input.primaryMetric).sort((a, b) => a.step - b.step);
    if (baseSeries.length > 0 && curSeries.length > 0) {
      const curLatest = curSeries.at(-1)!;
      let baseRef: MetricPoint | null = null;
      let passedThreshold = false;
      if (align === 'wall_time' && baseSeries[0]!.timestamp !== undefined && baseSeries.at(-1)!.timestamp !== undefined &&
          curSeries[0]!.timestamp !== undefined && curLatest.timestamp !== undefined) {
        const baseSpanMs = baseSeries.at(-1)!.timestamp! - baseSeries[0]!.timestamp!;
        const curElapsedMs = curLatest.timestamp! - curSeries[0]!.timestamp!;
        if (baseSpanMs > 0 && curElapsedMs >= baseSpanMs * frac) {
          passedThreshold = true;
          for (const bp of baseSeries) {
            if ((bp.timestamp ?? 0) - baseSeries[0]!.timestamp! <= curElapsedMs) baseRef = bp;
            else break;
          }
        }
      } else {
        const baseMaxStep = baseSeries.at(-1)!.step;
        if (baseMaxStep > 0 && curLatest.step >= baseMaxStep * frac) {
          passedThreshold = true;
          for (const bp of baseSeries) {
            if (bp.step <= curLatest.step) baseRef = bp;
            else break;
          }
        }
      }
      if (passedThreshold && baseRef && Math.abs(baseRef.value) > 1e-12) {
        const baseVal = baseRef.value;
        const curVal = curLatest.value;
        const deltaMargin = Math.abs(baseVal) * margin;
        const worse = input.direction === 'minimize'
          ? curVal > baseVal + deltaMargin
          : curVal < baseVal - deltaMargin;
        if (worse) {
          return {
            tier: 2,
            code: 'baseline_pruned',
            reason: `Opt-in baseline pruning (${align}): ${input.primaryMetric}=${curVal} at step ${curLatest.step} is >${Math.round(margin * 100)}% worse than baseline ${baseVal} (step ${baseRef.step})`,
            triggered_at: now(),
            evidence: {
              align,
              metric: input.primaryMetric,
              step: curLatest.step,
              baseline_step: baseRef.step,
              current_value: curVal,
              baseline_value: baseVal,
              margin_fraction: margin,
            },
          };
        }
      }
    }
  }

  // 5. Opt-in wall-time rung ASHA-lite pruning against >=3 completed peer curves in the same epoch
  if (cfg.asha_rungs && cfg.asha_rungs.length > 0 && input.peerCurves && input.peerCurves.length >= 3 &&
      input.runElapsedSec !== undefined && input.maxWallTimeSec && input.maxWallTimeSec > 0) {
    const curSeries = input.points.filter(p => p.name === input.primaryMetric).sort((a, b) => a.step - b.step);
    const curLatest = curSeries.at(-1);
    if (curLatest) {
      const sortedRungs = [...cfg.asha_rungs].filter(r => r > 0 && r < 1).sort((a, b) => a - b);
      for (const rung of sortedRungs) {
        const rungSec = input.maxWallTimeSec * rung;
        if (input.runElapsedSec < rungSec) continue;
        const peerVals: number[] = [];
        for (const peerPts of input.peerCurves) {
          const ps = peerPts.filter(p => p.name === input.primaryMetric).sort((a, b) => a.step - b.step);
          if (ps.length === 0) continue;
          const t0 = ps[0]!.timestamp;
          let ref: MetricPoint | null = null;
          if (t0 !== undefined) {
            for (const pt of ps) {
              if (pt.timestamp !== undefined && (pt.timestamp - t0) / 1000 <= rungSec) ref = pt;
            }
          }
          ref = ref ?? ps[Math.min(ps.length - 1, Math.floor((ps.length - 1) * rung))]!;
          peerVals.push(ref.value);
        }
        if (peerVals.length < 3) continue;
        peerVals.sort((a, b) => a - b);
        const median = peerVals[Math.floor(peerVals.length / 2)]!;
        const bottomHalf = input.direction === 'minimize' ? curLatest.value > median : curLatest.value < median;
        if (bottomHalf) {
          return {
            tier: 2,
            code: 'baseline_pruned',
            reason: `ASHA-lite rung (${Math.round(rung * 100)}% wall time): ${input.primaryMetric}=${curLatest.value} trails peer median ${median} across ${peerVals.length} peers`,
            triggered_at: now(),
            evidence: {
              asha_rung: rung,
              metric: input.primaryMetric,
              current_value: curLatest.value,
              peer_median: median,
              peer_count: peerVals.length,
            },
          };
        }
      }
    }
  }

  return null;
}

const MAX_WAKEUPS_BYTES = 1024 * 1024;
const KEEP_WAKEUPS_BYTES = 256 * 1024;

/** Append compact wakeup notification to `.mlstack/wakeups.jsonl` for Pi UI / external listeners (auto-rotates >1 MiB). */
export function appendWakeup(stateDir: string, entry: Record<string, unknown>): void {
  try {
    const filePath = join(stateDir, 'wakeups.jsonl');
    if (existsSync(filePath) && statSync(filePath).size > MAX_WAKEUPS_BYTES) {
      const raw = readFileSync(filePath, 'utf8');
      const tailSlice = raw.slice(-KEEP_WAKEUPS_BYTES);
      const nl = tailSlice.indexOf('\n');
      writeFileSync(filePath, nl >= 0 ? tailSlice.slice(nl + 1) : '', { mode: 0o600 });
    }
    appendFileSync(filePath, JSON.stringify({ timestamp: now(), ...entry }) + '\n', { mode: 0o600 });
  } catch { /* Best-effort wakeup logging. */ }
}
