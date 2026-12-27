import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MetricPoint, WatchdogTrigger } from '@mlstack/contracts';
import { Store, now } from './store.js';
import { studyBudgetUsage } from './study.js';
import { runDirectory } from './core.js';
import { groupMembers, sameProcess, type GroupMember } from './supervisor.js';
import { runOutputDirectories } from './worktree.js';
import { alive, identity, readProcessStat } from './process.js';
import { isGpuCapableLauncher } from './provenance.js';
import { wrapCommandWithSandbox } from './sandbox.js';
import { readOutputBytes, type TelemetryCollector } from './telemetry.js';
import { appendWakeup, createIdleTracker } from './watchdogs.js';
import { runWatchdogPoll } from './worker-monitor.js';
import type { ProcessIdentity, Run, Study } from './types.js';

function sessionMembers(leader: ProcessIdentity | null): GroupMember[] {
  if (!leader) return [];
  let boot: string;
  try {
    boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return [];
  }
  if (!boot || boot !== leader.boot) return [];
  let leaderStartTicks: bigint;
  try {
    leaderStartTicks = BigInt(leader.start);
  } catch {
    return [];
  }
  // If another process now occupies leader.pid with a different start time, the PID was reused
  // and Linux has already released the session.
  try {
    const stat = readProcessStat(leader.pid);
    if (stat.state !== 'Z' && stat.start && stat.start !== leader.start) {
      return [];
    }
  } catch {
    /* Leader exited; continue scanning for surviving session descendants. */
  }
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return [];
  }
  const members: GroupMember[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const stat = readProcessStat(pid);
      if (stat.state === 'Z' || !stat.start) continue;
      if (stat.session === leader.pid && BigInt(stat.start) >= leaderStartTicks) {
        members.push({ pid, start: stat.start, boot, group: stat.group, session: stat.session });
      }
    } catch {
      /* Process exited during scan. */
    }
  }
  return members;
}

function signalDetachedSessionMembers(members: GroupMember[], leaderPid: number, signal: NodeJS.Signals): void {
  for (const member of members) {
    if (member.group === leaderPid) continue;
    try {
      const stat = readProcessStat(member.pid);
      if (stat.state === 'Z' || stat.start !== member.start || stat.session !== leaderPid) continue;
      process.kill(member.pid, signal);
    } catch {
      /* Already exited. */
    }
  }
}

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
    if (child.pid) {
      const pid = child.pid;
      const allSession = sessionMembers(childRef);
      groupAnchors = allSession.length > 0
        ? allSession.filter(m => m.group === pid)
        : alive(childRef)
          ? groupMembers(pid)
          : [];
      const hasValidGroup = groupAnchors.length > 0 && groupAnchors.every(m => m.session === pid);
      const hasDetachedSession = allSession.some(m => m.group !== pid);
      if (hasValidGroup) {
        try { process.kill(-pid, 'SIGTERM'); } catch { /* Already exited. */ }
      }
      if (hasDetachedSession) {
        signalDetachedSessionMembers(allSession, pid, 'SIGTERM');
      }
      if (hasValidGroup || hasDetachedSession) {
        escalation = setTimeout(() => {
          // PID-reuse-safe SIGKILL: re-verify living anchored group members and session descendants.
          const remaining = verifiedLivingGroup(pid);
          if (remaining.length > 0 && remaining.some(m => alive(m))) {
            try { process.kill(-pid, 'SIGKILL'); } catch { /* Group exited. */ }
          }
          const remainingSession = sessionMembers(childRef);
          if (remainingSession.length > 0) {
            signalDetachedSessionMembers(remainingSession, pid, 'SIGKILL');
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
        const spawnedId = child.pid ? identity(child.pid) : null;
        if (spawnedId) {
          childRef = spawnedId;
        }
        const persistedChild: ProcessIdentity | null =
          childRef ?? (child.pid ? { pid: child.pid, start: 'unresolved', boot: 'unresolved' } : null);
        store.transaction(() => {
          const active = store.job(jobId);
          // Once a job records an unresolved child marker, never let a later phase clear it;
          // otherwise always persist the current phase's identity (including an unresolved marker
          // if a subsequent phase such as eval exits before /proc capture).
          if (persistedChild && active.child?.boot !== 'unresolved') {
            active.child = persistedChild;
          }
          active.status = 'running';
          if (!active.started_at) active.started_at = now();
          active.heartbeat_at = now();
          store.putJob(active);
          store.event(phaseEventName ?? (isEvalPhase ? 'job.eval_started' : 'job.started'), jobId, {
            child: active.child ?? persistedChild,
          });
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
    // Wait up to 1.6s only while verified descendants still exist in the managed process group or session; clear SIGKILL timer once empty.
    if (escalation && child.pid) {
      const waitDeadline = Date.now() + 1600;
      while (
        Date.now() < waitDeadline &&
        (verifiedLivingGroup(child.pid).length > 0 || sessionMembers(childRef).length > 0)
      ) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      clearTimeout(escalation);
      escalation = undefined;
    }
    // Ensure no lingering background descendants survive in either the detached process group OR
    // elsewhere in the child's session (e.g. descendants that moved via setpgid).
    // Critical both after normal exit (train -> eval isolation) and after stop/cancellation.
    if (child.pid) {
      const pid = child.pid;
      const collectLeftovers = () => {
        const groupLeft = groupMembers(pid).filter(m => m.session === pid);
        const sessionLeft = sessionMembers(childRef);
        return { groupLeft, sessionLeft };
      };
      const initial = collectLeftovers();
      if (initial.groupLeft.length > 0 || initial.sessionLeft.length > 0) {
        if (initial.groupLeft.length > 0) {
          groupAnchors = initial.groupLeft;
          try { process.kill(-pid, 'SIGTERM'); } catch { /* Already exited. */ }
        }
        if (initial.sessionLeft.length > 0) {
          signalDetachedSessionMembers(initial.sessionLeft, pid, 'SIGTERM');
        }
        const termDeadline = Date.now() + 1500;
        while (
          Date.now() < termDeadline &&
          (verifiedLivingGroup(pid).length > 0 || sessionMembers(childRef).length > 0)
        ) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        const stillGroup = verifiedLivingGroup(pid);
        const stillSession = sessionMembers(childRef);
        if (stillGroup.length > 0 && stillGroup.some(m => alive(m))) {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* Already exited. */ }
        }
        if (stillSession.length > 0) {
          signalDetachedSessionMembers(stillSession, pid, 'SIGKILL');
        }
        if (stillGroup.length > 0 || stillSession.length > 0) {
          const killDeadline = Date.now() + 1500;
          while (
            Date.now() < killDeadline &&
            (verifiedLivingGroup(pid).length > 0 || sessionMembers(childRef).length > 0)
          ) {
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
