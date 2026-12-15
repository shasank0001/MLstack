import { existsSync, statSync } from 'node:fs';
import type { MetricPoint, WatchdogTrigger } from '@mlstack/contracts';
import { Store, now } from './store.js';
import { readLiveMetrics } from './core.js';
import { readTail } from './evidence.js';
import { studyBudgetUsage } from './study.js';
import { createRenewedLease } from './scheduler.js';
import {
  readOutputBytes,
  readProcessGroupCpuTicks,
  sampleGpuTelemetryAsync,
  type TelemetryCollector,
} from './telemetry.js';
import {
  evaluateTier1Watchdogs,
  evaluateTier2Watchdogs,
  type IdleTrackerState,
} from './watchdogs.js';
import type { Run, Study, WatchdogConfig } from './types.js';

export interface PhaseMonitorContext {
  store: Store;
  jobId: string;
  run: Run;
  study: Study;
  childPid: number | undefined;
  pids: number[] | undefined;
  shouldSampleGpu: boolean;
  isEvalPhase: boolean;
  stdoutPath: string;
  stderrPath: string;
  jsonlPath: string;
  executionStart: number;
  phaseStartMs: number;
  timeoutSeconds: number;
  heartbeatIntervalMs: number;
  telemetry: TelemetryCollector;
  idleTracker: IdleTrackerState;
  baselinePoints: MetricPoint[];
  peerCurves: MetricPoint[][];
  wdConfig?: WatchdogConfig;
  lastHeartbeatMs: number;
  isStoppedOrDone: () => boolean;
  onStop: (reason: string, trigger?: WatchdogTrigger | null) => void;
}

/**
 * Execute one non-blocking monitoring & watchdog cycle:
 * sample GPU/CPU/logs/metrics, evaluate Tier 1 & Tier 2 watchdogs, and persist heartbeat telemetry.
 */
export async function runWatchdogPoll(ctx: PhaseMonitorContext): Promise<number> {
  if (ctx.isStoppedOrDone()) return ctx.lastHeartbeatMs;
  const gpuSample = ctx.shouldSampleGpu ? await sampleGpuTelemetryAsync(600, ctx.pids) : null;
  if (ctx.isStoppedOrDone()) return ctx.lastHeartbeatMs;
  ctx.telemetry.record(gpuSample);

  const livePoints = readLiveMetrics(ctx.store, ctx.run, ctx.jsonlPath);
  const rawJsonl = existsSync(ctx.jsonlPath) ? readTail(ctx.jsonlPath, 32000).text : '';
  const stdoutTail = readTail(ctx.stdoutPath, 4000).text;
  const stderrTail = readTail(ctx.stderrPath, 4000).text;
  const logTail = `${stdoutTail}\n${stderrTail}`;
  let stderrMtimeMs: number | undefined;
  try { if (existsSync(ctx.stderrPath)) stderrMtimeMs = statSync(ctx.stderrPath).mtimeMs; } catch { /* Ignore transient stat error. */ }

  let latestMetricStep: number | null = null;
  let latestMetricTimestampMs: number | null = null;
  for (const pt of livePoints) {
    if (latestMetricStep === null || pt.step > latestMetricStep) latestMetricStep = pt.step;
    if (pt.timestamp !== undefined && (latestMetricTimestampMs === null || pt.timestamp > latestMetricTimestampMs)) {
      latestMetricTimestampMs = pt.timestamp;
    }
  }
  const cpuTicks = ctx.childPid ? readProcessGroupCpuTicks(ctx.childPid) : null;
  const outputBytes = readOutputBytes([ctx.stdoutPath, ctx.stderrPath, ctx.jsonlPath]);
  const sampleNowMs = Date.now();
  const sampleTotalElapsedSec = (sampleNowMs - ctx.executionStart) / 1000;
  const samplePhaseElapsedSec = (sampleNowMs - ctx.phaseStartMs) / 1000;

  const t1 = evaluateTier1Watchdogs({
    elapsedSec: samplePhaseElapsedSec,
    timeoutSec: Math.max(1, ctx.timeoutSeconds - (ctx.phaseStartMs - ctx.executionStart) / 1000),
    nowMs: sampleNowMs,
    logTail,
    stdoutTail,
    stderrTail,
    stderrMtimeMs,
    rawMetricsJsonl: rawJsonl,
    latestMetricStep,
    latestMetricTimestampMs,
    gpuSample,
    cpuTicks,
    outputBytes,
    hasStepOne: livePoints.some(p => p.step >= 1),
    idle: ctx.idleTracker,
    config: ctx.wdConfig,
  });
  if (t1) {
    ctx.onStop(t1.reason, t1);
    return ctx.lastHeartbeatMs;
  }

  if (!ctx.isEvalPhase) {
    const studyWallSec = ctx.study.mode === 'autonomous' ? studyBudgetUsage(ctx.store, ctx.study.id).total_wall_time_sec : undefined;
    const t2 = evaluateTier2Watchdogs({
      points: livePoints,
      primaryMetric: ctx.run.spec.metric,
      direction: ctx.run.spec.direction,
      baselinePoints: ctx.baselinePoints,
      peerCurves: ctx.peerCurves,
      runElapsedSec: samplePhaseElapsedSec,
      maxWallTimeSec: ctx.study.config?.max_wall_time_sec ?? ctx.timeoutSeconds,
      studyWallTimeSec: studyWallSec,
      maxTotalWallTimeSec: ctx.study.config?.max_total_wall_time_sec,
      config: ctx.wdConfig,
    });
    if (t2) {
      ctx.onStop(t2.reason, t2);
      return ctx.lastHeartbeatMs;
    }
  }

  if (sampleNowMs - ctx.lastHeartbeatMs >= ctx.heartbeatIntervalMs) {
    const summary = ctx.telemetry.summary(livePoints, sampleTotalElapsedSec);
    ctx.store.transaction(() => {
      const current = ctx.store.job(ctx.jobId);
      if (!['queued', 'starting', 'running'].includes(current.status)) return;
      current.heartbeat_at = now();
      current.telemetry = summary;
      current.lease = createRenewedLease(current.lease, `worker:${process.pid}`);
      ctx.store.putJob(current);
    });
    return sampleNowMs;
  }
  return ctx.lastHeartbeatMs;
}
