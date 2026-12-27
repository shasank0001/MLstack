import { spawn } from 'node:child_process';
import { join } from 'node:path';
import type { MetricPoint, WatchdogTrigger } from '@mlstack/contracts';
import { Store, now } from './store.js';
import { studyBudgetUsage } from './study.js';
import { runDirectory } from './core.js';
import { groupMembers, sameProcess, type GroupMember } from './supervisor.js';
import { runOutputDirectories } from './worktree.js';
import { alive, identity } from './process.js';
import { isGpuCapableLauncher } from './provenance.js';
import { wrapCommandWithSandbox } from './sandbox.js';
import { readOutputBytes, type TelemetryCollector } from './telemetry.js';
import { appendWakeup, createIdleTracker } from './watchdogs.js';
import { runWatchdogPoll } from './worker-monitor.js';
import type { Run, Study } from './types.js';

export interface PhaseResult {
  code: number | null;
  signal: string | null;
  error?: string;
  stopReason: string | null;
  watchdogTrigger: WatchdogTrigger | null;
}

export interface RunPhaseInput {
  verifyBeforeSpawn: () => void;
  store: Store;
  jobId: string;
  run: Run;
  study: Study;
  command: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  handles: [number, number];
  executionStart: number;
  timeoutSeconds: number;
  isEvalPhase: boolean;
  phaseEventName?: 'job.started' | 'job.eval_started' | 'job.startup_check_started';
  phaseMetricsJsonlPath: string;
  telemetry: TelemetryCollector;
  baselinePoints: MetricPoint[];
  peerCurves: MetricPoint[][];
}

/** Execute one managed phase (train or eval) inside its sandbox and process group with live monitoring. */
export async function runPhase(input: RunPhaseInput): Promise<PhaseResult> {
  const {
    store,
    jobId,
    run,
    study,
    command,
    cwd,
    env,
    handles,
    executionStart,
    timeoutSeconds,
    isEvalPhase,
    phaseEventName,
    phaseMetricsJsonlPath,
    telemetry,
    baselinePoints,
    peerCurves,
  } = input;

  let pollTimer: NodeJS.Timeout | undefined;
  let escalation: NodeJS.Timeout | undefined;
  let stopReason: string | null = null;
  let watchdogTrigger: WatchdogTrigger | null = null;
  let groupAnchors: GroupMember[] = [];

  const dir = runDirectory(store, run.id);
  const stdoutPath = join(dir, 'stdout.log');
  const stderrPath = join(dir, 'stderr.log');
  const jsonlPath = phaseMetricsJsonlPath;

  const wdConfig = study.config?.watchdogs;
  const heartbeatIntervalMs = Math.max(2000, Math.min(5000, wdConfig?.heartbeat_interval_ms ?? 2500));
  const phaseStartMs = Date.now();
  const initialOutBytes = readOutputBytes([stdoutPath, stderrPath, jsonlPath]);
  const idleTracker = createIdleTracker(phaseStartMs, initialOutBytes);
  const shouldSampleGpu = isGpuCapableLauncher(command[0] ?? '');
  let lastHeartbeatMs = phaseStartMs;
  let lastWatchdogCheckMs = phaseStartMs;
  let watchdogInFlight = false;
  let phaseDone = false;

  const { outputsDir, checkpointsDir } = runOutputDirectories(store, run.id);
  const wrapped = wrapCommandWithSandbox({
    command,
    env,
    cwd,
    projectRoot: store.root,
    runDir: dir,
    outputsDir,
    checkpointsDir,
    metricsOutputPath: env.MLSTACK_METRICS_PATH,
    study,
    phase: isEvalPhase ? 'eval' : 'train',
  });
  store.transaction(() => {
    const active = store.job(jobId);
    active.sandbox = wrapped.info;
    store.putJob(active);
    if (wrapped.info.fallback_reason) {
      store.event('sandbox.fallback', jobId, { run_id: run.id, phase: isEvalPhase ? 'eval' : 'train', ...wrapped.info });
    }
  });

  input.verifyBeforeSpawn();
  const child = spawn(wrapped.command[0]!, wrapped.command.slice(1), {
    cwd,
    detached: true,
    stdio: ['ignore', handles[0], handles[1]],
    env: wrapped.env,
  });
  let childRef = child.pid ? identity(child.pid) : null;

  const verifiedLivingGroup = (groupPid: number): GroupMember[] => {
    const members = groupMembers(groupPid);
    if (!members.length) return [];
    if (members.some(m => m.session !== groupPid)) return [];
    if (groupAnchors.length > 0 && !members.some(m => groupAnchors.some(a => sameProcess(m, a)))) return [];
    groupAnchors = members;
    return members;
  };

  const stop = (reason: string, trigger: WatchdogTrigger | null = null) => {
    if (stopReason) return;
    stopReason = reason;
    watchdogTrigger = trigger;
    if (trigger) {
      try {
        store.event('watchdog.triggered', jobId, { run_id: run.id, ...trigger });
        appendWakeup(store.state, { event: 'watchdog.triggered', run_id: run.id, job_id: jobId, ...trigger });
      } catch { /* Best-effort watchdog event logging. */ }
    }
    if (child.pid && alive(childRef)) {
      const pid = child.pid;
      groupAnchors = groupMembers(pid);
      if (groupAnchors.length > 0 && groupAnchors.every(m => m.session === pid)) {
        try { process.kill(-pid, 'SIGTERM'); } catch { /* Already exited. */ }
        escalation = setTimeout(() => {
          // PID-reuse-safe SIGKILL: re-verify living anchored group members in the exact same session.
          const remaining = verifiedLivingGroup(pid);
          if (remaining.length > 0 && remaining.some(m => alive(m))) {
            try { process.kill(-pid, 'SIGKILL'); } catch { /* Group exited. */ }
          }
        }, 1500);
      }
    }
  };
  const onTerm = () => stop('Supervisor received termination signal');
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onTerm);

  try {
    const result = await new Promise<{ code: number | null; signal: string | null; error?: string }>(resolve => {
      child.once('error', error => resolve({ code: null, signal: null, error: error.message }));
      child.once('spawn', () => {
        childRef = identity(child.pid!);
        store.transaction(() => {
          const active = store.job(jobId);
          active.child = childRef;
          active.status = 'running';
          if (!active.started_at) active.started_at = now();
          active.heartbeat_at = now();
          store.putJob(active);
          store.event(phaseEventName ?? (isEvalPhase ? 'job.eval_started' : 'job.started'), jobId, { child: childRef });
        });
      });
      child.once('close', (code, signal) => resolve({ code, signal }));

      // Check cancel/wall-time every 500ms (read-only), write SQLite heartbeat + sample telemetry every 2-5s.
      pollTimer = setInterval(() => {
        try {
          const nowMs = Date.now();
          const totalElapsedSec = (nowMs - executionStart) / 1000;
          const active = store.job(jobId);
          if (active.cancel_requested) {
            stop('User requested cancellation');
            return;
          }
          if (totalElapsedSec >= timeoutSeconds) {
            stop('Approved wall-time limit reached', {
              tier: 1,
              code: 'wall_time',
              reason: `Approved wall-time limit reached (${Math.round(totalElapsedSec)}s >= ${timeoutSeconds}s)`,
              triggered_at: now(),
              evidence: { elapsed_sec: Math.round(totalElapsedSec), timeout_sec: timeoutSeconds },
            });
            return;
          }

          if (study.mode === 'autonomous' && study.config) {
            const total = studyBudgetUsage(store, study.id).total_wall_time_sec;
            const limit = study.config.max_total_wall_time_sec;
            if (total >= limit) {
              stop('Study wall-time limit reached', {
                tier: 2, code: 'study_wall_time', reason: 'Study wall-time limit reached', triggered_at: now(),
                evidence: { study_wall_time_sec: total, max_total_wall_time_sec: limit },
              });
              return;
            }
          }
          // Run watchdogs & non-blocking GPU telemetry on heartbeat cadence (2-5s) to keep WAL contention-free.
          if (!watchdogInFlight && nowMs - lastWatchdogCheckMs >= heartbeatIntervalMs) {
            lastWatchdogCheckMs = nowMs;
            watchdogInFlight = true;
            const pids = child.pid ? groupMembers(child.pid).map(m => m.pid) : undefined;
            void (async () => {
              try {
                lastHeartbeatMs = await runWatchdogPoll({
                  store,
                  jobId,
                  run,
                  study,
                  childPid: child.pid,
                  pids,
                  shouldSampleGpu,
                  isEvalPhase,
                  stdoutPath,
                  stderrPath,
                  jsonlPath,
                  executionStart,
                  phaseStartMs,
                  timeoutSeconds,
                  heartbeatIntervalMs,
                  telemetry,
                  idleTracker,
                  baselinePoints,
                  peerCurves,
                  wdConfig,
                  lastHeartbeatMs,
                  isStoppedOrDone: () => phaseDone || !!stopReason,
                  onStop: stop,
                });
              } catch (error) {
                console.error(error);
                stop('Supervisor state failure');
              } finally {
                watchdogInFlight = false;
              }
            })();
          }
        } catch (error) { console.error(error); stop('Supervisor state failure'); }
      }, 500);
    });
    if (pollTimer) clearInterval(pollTimer);
    // Wait up to 1.6s only while verified descendants still exist in the managed process group; clear SIGKILL timer once empty.
    if (escalation && child.pid) {
      const waitDeadline = Date.now() + 1600;
      while (Date.now() < waitDeadline && verifiedLivingGroup(child.pid).length > 0) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      clearTimeout(escalation);
      escalation = undefined;
    }
    // Even on normal exit, ensure no lingering background descendants survive in the detached process group
    // (critical for two-phase train -> eval so surviving train children cannot mutate eval.py or metrics).
    if (!stopReason && child.pid) {
      const pid = child.pid;
      const leftovers = groupMembers(pid).filter(m => m.session === pid);
      if (leftovers.length > 0) {
        groupAnchors = leftovers;
        try { process.kill(-pid, 'SIGTERM'); } catch { /* Already exited. */ }
        const termDeadline = Date.now() + 1500;
        while (Date.now() < termDeadline && verifiedLivingGroup(pid).length > 0) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        const stillAlive = verifiedLivingGroup(pid);
        if (stillAlive.length > 0 && stillAlive.some(m => alive(m))) {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* Already exited. */ }
          const killDeadline = Date.now() + 1500;
          while (Date.now() < killDeadline && verifiedLivingGroup(pid).length > 0) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        }
      }
    }
    return { ...result, stopReason, watchdogTrigger };
  } finally {
    phaseDone = true;
    if (pollTimer) clearInterval(pollTimer);
    if (escalation) clearTimeout(escalation);
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onTerm);
  }
}
