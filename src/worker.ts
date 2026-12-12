import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, now } from './store.js';
import { assertApproval, ingest, metricPoints, metricsJsonlPath, metricsPath, readLiveMetrics, runDirectory, runWorkspaceRoot, snapshotSource, trainMetricsJsonlPath } from './core.js';
import { captureTrainingEnvironment } from './artifacts.js';
import {
  assertAutonomousRunMatchesStudy,
  assertAutonomousStudyReady,
  findPromotableCandidates,
  promoteCandidate,
  studyBudgetUsage,
  verifyWorktreeLocks,
} from './study.js';
import { groupMembers, sameProcess, type GroupMember } from './supervisor.js';
import { runOutputDirectories } from './worktree.js';
import { identity, alive } from './process.js';
import {
  TelemetryCollector,
  appendWakeup,
  createIdleTracker,
  evaluateTier1Watchdogs,
  evaluateTier2Watchdogs,
  readOutputBytes,
  readProcessGroupCpuTicks,
  sampleGpuTelemetryAsync,
} from './watchdogs.js';
import { computeAndSaveDiagnostics } from './diagnostics.js';
import { applyRetentionPolicy } from './retention.js';
import { dispatchAsyncSinks } from './telemetry-sink.js';
import { readTail } from './evidence.js';
import { isGpuCapableLauncher } from './provenance.js';
import { wrapCommandWithSandbox } from './sandbox.js';
import type { MetricPoint, Run, Study, WatchdogTrigger } from './types.js';

interface PhaseResult {
  code: number | null;
  signal: string | null;
  error?: string;
  stopReason: string | null;
  watchdogTrigger: WatchdogTrigger | null;
}

async function runPhase(
  store: Store,
  jobId: string,
  run: Run,
  study: Study,
  command: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  handles: [number, number],
  executionStart: number,
  timeoutSeconds: number,
  isEvalPhase: boolean,
  phaseMetricsJsonlPath: string,
  telemetry: TelemetryCollector,
  baselinePoints: MetricPoint[],
  peerCurves: MetricPoint[][],
): Promise<PhaseResult> {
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
          store.event(isEvalPhase ? 'job.eval_started' : 'job.started', jobId, { child: childRef });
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

          // Run watchdogs & non-blocking GPU telemetry on heartbeat cadence (2-5s) to keep WAL contention-free.
          if (!watchdogInFlight && nowMs - lastWatchdogCheckMs >= heartbeatIntervalMs) {
            lastWatchdogCheckMs = nowMs;
            watchdogInFlight = true;
            const pids = child.pid ? groupMembers(child.pid).map(m => m.pid) : undefined;
            void (async () => {
              try {
                if (phaseDone || stopReason) return;
                const gpuSample = shouldSampleGpu ? await sampleGpuTelemetryAsync(600, pids) : null;
                if (phaseDone || stopReason) return;
                telemetry.record(gpuSample);
                const livePoints = readLiveMetrics(store, run, jsonlPath);
                const rawJsonl = existsSync(jsonlPath) ? readTail(jsonlPath, 32000).text : '';
                const stdoutTail = readTail(stdoutPath, 4000).text;
                const stderrTail = readTail(stderrPath, 4000).text;
                const logTail = `${stdoutTail}\n${stderrTail}`;
                let stderrMtimeMs: number | undefined;
                try { if (existsSync(stderrPath)) stderrMtimeMs = statSync(stderrPath).mtimeMs; } catch { /* Ignore transient stat error. */ }
                let latestMetricStep: number | null = null;
                let latestMetricTimestampMs: number | null = null;
                for (const pt of livePoints) {
                  if (latestMetricStep === null || pt.step > latestMetricStep) latestMetricStep = pt.step;
                  if (pt.timestamp !== undefined && (latestMetricTimestampMs === null || pt.timestamp > latestMetricTimestampMs)) {
                    latestMetricTimestampMs = pt.timestamp;
                  }
                }
                const cpuTicks = child.pid ? readProcessGroupCpuTicks(child.pid) : null;
                const outputBytes = readOutputBytes([stdoutPath, stderrPath, jsonlPath]);
                const sampleNowMs = Date.now();
                const sampleTotalElapsedSec = (sampleNowMs - executionStart) / 1000;
                const samplePhaseElapsedSec = (sampleNowMs - phaseStartMs) / 1000;

                const t1 = evaluateTier1Watchdogs({
                  elapsedSec: samplePhaseElapsedSec,
                  timeoutSec: Math.max(1, timeoutSeconds - (phaseStartMs - executionStart) / 1000),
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
                  idle: idleTracker,
                  config: wdConfig,
                });
                if (t1) {
                  stop(t1.reason, t1);
                  return;
                }

                if (!isEvalPhase) {
                  const studyWallSec = study.mode === 'autonomous' ? studyBudgetUsage(store, study.id).total_wall_time_sec : undefined;
                  const t2 = evaluateTier2Watchdogs({
                    points: livePoints,
                    primaryMetric: run.spec.metric,
                    direction: run.spec.direction,
                    baselinePoints,
                    peerCurves,
                    runElapsedSec: samplePhaseElapsedSec,
                    maxWallTimeSec: study.config?.max_wall_time_sec ?? timeoutSeconds,
                    studyWallTimeSec: studyWallSec,
                    maxTotalWallTimeSec: study.config?.max_total_wall_time_sec,
                    config: wdConfig,
                  });
                  if (t2) {
                    stop(t2.reason, t2);
                    return;
                  }
                }

                if (sampleNowMs - lastHeartbeatMs >= heartbeatIntervalMs) {
                  lastHeartbeatMs = sampleNowMs;
                  const summary = telemetry.summary(livePoints, sampleTotalElapsedSec);
                  store.transaction(() => {
                    const current = store.job(jobId);
                    if (!['queued', 'starting', 'running'].includes(current.status)) return;
                    current.heartbeat_at = now();
                    current.telemetry = summary;
                    store.putJob(current);
                  });
                }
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

async function main() {
  const [root, jobId] = process.argv.slice(2);
  if (!root || !jobId) throw new Error('worker requires project and job ID');
  const store = new Store(root);
  const claimed = store.transaction(() => {
    const job = store.job(jobId);
    if (job.status !== 'queued') return false;
    job.status = 'starting'; job.worker = identity(process.pid); job.heartbeat_at = now();
    store.putJob(job); store.event('job.claimed', job.id, {}); return true;
  });
  if (!claimed) { store.close(); return; }
  const job = store.job(jobId); const run = store.run(job.run_id);
  const study = store.study(run.study_id);
  const execCwd = runWorkspaceRoot(store, run);
  const handles: number[] = [];
  const telemetry = new TelemetryCollector();

  // Load baseline points if opt-in baseline pruning is enabled.
  let baselinePoints: MetricPoint[] = [];
  if (study.config?.watchdogs?.enable_baseline_pruning) {
    const baseId = run.parent_run_id ?? study.root_run_id;
    if (baseId) {
      try {
        const baseRun = store.run(baseId);
        if ((baseRun.protocol_epoch ?? 1) === (run.protocol_epoch ?? 1) && baseRun.ingestion === 'complete') {
          baselinePoints = metricPoints(store, baseRun);
        }
      } catch { /* Baseline unavailable. */ }
    }
  }

  // Load peer curves if opt-in ASHA-lite rungs are enabled.
  const peerCurves: MetricPoint[][] = [];
  if (study.config?.watchdogs?.asha_rungs?.length) {
    const epoch = run.protocol_epoch ?? 1;
    for (const peer of store.runsForStudy(study.id)) {
      if (peer.id === run.id || peer.status !== 'completed' || peer.ingestion !== 'complete') continue;
      if ((peer.protocol_epoch ?? 1) !== epoch || peer.spec.metric !== run.spec.metric) continue;
      try { peerCurves.push(metricPoints(store, peer)); } catch { /* Skip unreadable peer. */ }
    }
  }

  const verifyPreLaunch = () => {
    if (study.mode === 'autonomous') {
      const freshStudy = store.study(run.study_id);
      assertAutonomousStudyReady(store, freshStudy);
      assertAutonomousRunMatchesStudy(freshStudy, run);
      verifyWorktreeLocks(freshStudy, execCwd);
    } else {
      assertApproval(store, run);
    }
  };

  let executionStart = Date.now();
  try {
    verifyPreLaunch();
    snapshotSource(store, run);
    verifyPreLaunch();
    const output = metricsPath(store, run);
    const jsonlPath = metricsJsonlPath(store, run);
    if (existsSync(output)) throw new Error('Metrics output appeared before launch; refusing stale evidence');
    mkdirSync(dirname(output), { recursive: true });
    mkdirSync(dirname(jsonlPath), { recursive: true });
    const dir = runDirectory(store, run.id);
    const { outputsDir, checkpointsDir } = runOutputDirectories(store, run.id);
    handles.push(openSync(join(dir, 'stdout.log'), 'a', 0o600), openSync(join(dir, 'stderr.log'), 'a', 0o600));
    if (store.job(jobId).cancel_requested) throw new Error('Cancelled before process launch');
    writeFileSync(join(dir, 'environment.json'), JSON.stringify(captureTrainingEnvironment(run.spec.command, execCwd, Math.min(5000, run.spec.timeout_seconds * 500)), null, 2));
    // The bounded probe is still an execution window: recheck approval/locks and cancellation
    // immediately before starting training, after any source or state changes during it.
    verifyPreLaunch();
    if (store.job(jobId).cancel_requested) throw new Error('Cancelled before process launch');
    // Start wall-time clock after environment probing completes.
    executionStart = Date.now();

    const pythonHelperDir = fileURLToPath(new URL('../../python', import.meta.url));
    const existingPyPath = process.env.PYTHONPATH;
    const isTwoPhase = !!(run.spec.eval_command && run.spec.eval_command.length > 0);
    const trainJsonl = isTwoPhase ? trainMetricsJsonlPath(store, run) : jsonlPath;
    const trainMetricsJson = isTwoPhase ? join(dir, 'train.metrics.json') : output;
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: study.mode === 'autonomous' ? '1' : (process.env.PYTHONDONTWRITEBYTECODE ?? '1'),
      PYTHONPATH: existingPyPath ? `${existingPyPath}:${pythonHelperDir}` : pythonHelperDir,
      MLSTACK_RUN_ID: run.id,
      MLSTACK_OUTPUT_DIR: outputsDir,
      MLSTACK_CHECKPOINT_DIR: checkpointsDir,
      MLSTACK_WORKTREE_DIR: execCwd,
      MLSTACK_ERROR_SLICES_PATH: join(dir, 'eval_slices.json'),
      ...(run.spec.seed !== undefined ? { MLSTACK_SEED: String(run.spec.seed) } : {}),
    };
    const trainEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      MLSTACK_PHASE: 'train',
      MLSTACK_METRICS_PATH: trainMetricsJson,
      MLSTACK_METRICS_JSONL_PATH: trainJsonl,
    };
    const evalEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      MLSTACK_PHASE: 'eval',
      MLSTACK_METRICS_PATH: output,
      MLSTACK_METRICS_JSONL_PATH: jsonlPath,
    };

    const trainResult = await runPhase(
      store, jobId, run, study, run.spec.command, execCwd, trainEnv,
      [handles[0]!, handles[1]!], executionStart, run.spec.timeout_seconds, false, trainJsonl, telemetry, baselinePoints, peerCurves,
    );

    let finalResult = trainResult;
    if (!trainResult.stopReason && !trainResult.error && trainResult.code === 0 && isTwoPhase && run.spec.eval_command?.length) {
      // Two-phase train -> eval: re-verify study readiness/approval, run match, and immutable locks before separate eval process.
      if (study.mode === 'autonomous') {
        const freshStudy = store.study(run.study_id);
        assertAutonomousStudyReady(store, freshStudy);
        assertAutonomousRunMatchesStudy(freshStudy, run);
        verifyWorktreeLocks(freshStudy, execCwd);
      }
      if (store.job(jobId).cancel_requested) {
        finalResult = { code: null, signal: null, stopReason: 'User requested cancellation', watchdogTrigger: null };
      } else {
        finalResult = await runPhase(
          store, jobId, run, study, run.spec.eval_command, execCwd, evalEnv,
          [handles[0]!, handles[1]!], executionStart, run.spec.timeout_seconds, true, jsonlPath, telemetry, baselinePoints, peerCurves,
        );
      }
    }

    const wallSec = (Date.now() - executionStart) / 1000;
    const finalLive = isTwoPhase
      ? [...readLiveMetrics(store, run, trainJsonl), ...readLiveMetrics(store, run, jsonlPath)]
      : readLiveMetrics(store, run, jsonlPath);
    const finalTel = telemetry.summary(finalLive, wallSec);
    writeFileSync(join(dir, 'telemetry.json'), JSON.stringify(finalTel, null, 2), { mode: 0o600 });

    store.transaction(() => {
      const finished = store.job(jobId);
      finished.finished_at = now();
      finished.exit_code = finalResult.code;
      finished.signal = finalResult.signal;
      finished.reason = finalResult.stopReason || finalResult.error || null;
      finished.status = finalResult.stopReason ? 'terminated' : finalResult.code === 0 ? 'exited' : 'failed';
      finished.telemetry = finalTel;
      finished.watchdog_trigger = finalResult.watchdogTrigger;
      const current = store.run(run.id);
      current.status = finalResult.stopReason ? 'cancelled' : finalResult.code === 0 ? 'completed' : 'failed';
      store.putJob(finished);
      store.put('runs', current);
      store.event('job.exited', jobId, { code: finalResult.code, signal: finalResult.signal, reason: finished.reason, watchdog_trigger: finalResult.watchdogTrigger });
    });
  } catch (error) {
    store.transaction(() => {
      const failed = store.job(jobId); failed.status = failed.cancel_requested ? 'terminated' : 'failed'; failed.finished_at = now();
      failed.reason = error instanceof Error ? error.message : String(error);
      const current = store.run(run.id); current.status = failed.cancel_requested ? 'cancelled' : 'failed';
      store.putJob(failed); store.put('runs', current); store.event('job.failed', jobId, { reason: failed.reason });
    });
  } finally {
    handles.forEach(handle => closeSync(handle));
  }
  ingest(store, run.id);
  const diag = computeAndSaveDiagnostics(store, run.id);
  if (study.mode === 'autonomous') {
    const freshStudy = store.study(study.id);
    if (freshStudy.config?.auto_promote) {
      try {
        const candidates = findPromotableCandidates(store, freshStudy.id);
        const best = candidates[0];
        if (best) promoteCandidate(store, freshStudy.id, best.run_ids);
      } catch { /* Best-effort post-run auto-promote. */ }
    }
    if (freshStudy.config?.auto_prune) {
      try { applyRetentionPolicy(store, freshStudy.id); } catch { /* Best-effort post-run auto-prune. */ }
    }
  }
  appendWakeup(store.state, {
    event: 'run.settled',
    run_id: run.id,
    study_id: run.study_id,
    status: store.run(run.id).status,
    flags: diag.flags,
  });
  // Non-blocking async telemetry sink publication (shipping async MLflow first).
  dispatchAsyncSinks(store, run.id);
  store.close();
}
main().catch(error => { console.error(error); process.exitCode = 1; });
