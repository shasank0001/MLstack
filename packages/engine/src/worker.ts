import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateStartupCheckReport,
  evaluationRole,
  resolveJobKind,
  type MetricPoint,
  type StartupCheckReport,
} from '@mlstack/contracts';
import type { Run, WatchdogConfig } from './types.js';
import { Store, now } from './store.js';
import { verifiedSearchRun } from './finalists.js';
import { verifyCheckpointRef } from './evidence.js';
import { createRenewedLease } from './scheduler.js';
import {
  metricPoints,
  metricsJsonlPath,
  metricsPath,
  readLiveMetrics,
  runDirectory,
  runWorkspaceRoot,
  snapshotSource,
  trainMetricsJsonlPath,
} from './core.js';
import { executionDigest, sourceSnapshot } from './provenance.js';
import { captureTrainingEnvironment } from './artifacts.js';
import {
  assertAutonomousRunMatchesStudy,
  assertAutonomousStudyReady,
  verifyWorktreeLocks,
} from './study.js';
import { runOutputDirectories } from './worktree.js';
import { identity } from './process.js';
import { TelemetryCollector } from './telemetry.js';
import { runPhase } from './worker-phase.js';
import { finalizeWorkerRun } from './worker-finalize.js';

export function resolvePythonHelperDir(): string {
  if (process.env.MLSTACK_PYTHON_DIR && existsSync(join(process.env.MLSTACK_PYTHON_DIR, 'mlstack_log.py'))) {
    return resolve(process.env.MLSTACK_PYTHON_DIR);
  }
  let selfPath = fileURLToPath(import.meta.url);
  try { selfPath = realpathSync(selfPath); } catch { /* Use raw path if realpath fails. */ }
  const selfDir = dirname(selfPath);
  for (const rel of ['../python', '../../../python', '../../python', '../../../../python']) {
    const candidate = resolve(selfDir, rel);
    if (existsSync(join(candidate, 'mlstack_log.py'))) return candidate;
  }
  return resolve(selfDir, '../python');
}

export function loadPruningCurves(store: Store, run: Run, rootId: string | null | undefined, watchdogs?: WatchdogConfig) {
  const peerCurves: MetricPoint[][] = [];
  let baselinePoints: MetricPoint[] = [];
  const usePeers = !!watchdogs?.asha_rungs?.length;
  const baselineId = watchdogs?.enable_baseline_pruning ? run.parent_run_id ?? rootId : null;
  const spec = run.spec;
  const { dataset, evaluation, split } = spec.protocol;
  if ((!usePeers && !baselineId) || evaluationRole(spec) !== 'validation' || !dataset || !evaluation || !split ||
      // Training metrics and post-training evaluator scores have different time bases.
      spec.eval_command?.length || resolveJobKind(spec) !== 'train') return { baselinePoints, peerCurves };

  for (const peer of store.runsForStudy(run.study_id)) {
    const other = peer.spec;
    if (peer.id === run.id || (!usePeers && peer.id !== baselineId) ||
        !verifiedSearchRun(peer) || !peer.metrics_evidence ||
        (peer.protocol_epoch ?? 1) !== (run.protocol_epoch ?? 1) ||
        other.eval_command?.length || resolveJobKind(other) !== 'train' || other.timeout_seconds !== spec.timeout_seconds ||
        other.metric !== spec.metric || other.direction !== spec.direction || other.split_digest !== spec.split_digest ||
        other.protocol.dataset !== dataset || other.protocol.split !== split || other.protocol.evaluation !== evaluation) continue;
    try {
      const points = metricPoints(store, peer);
      if (!points.some(point => point.name === spec.metric)) continue;
      if (peer.id === baselineId) baselinePoints = points;
      if (usePeers) peerCurves.push(points);
    } catch { /* Unreadable evidence cannot justify early termination. */ }
  }
  return { baselinePoints, peerCurves };
}

export async function runWorker(root: string, jobId: string): Promise<void> {
  const store = new Store(root);
  const claimed = store.transaction(() => {
    const job = store.job(jobId);
    if (job.status !== 'queued') return false;
    job.status = 'starting'; job.worker = identity(process.pid); job.heartbeat_at = now();
    job.lease = createRenewedLease(job.lease, `worker:${process.pid}`);
    store.putJob(job); store.event('job.claimed', job.id, {}); return true;
  });
  if (!claimed) { store.close(); return; }
  const job = store.job(jobId); const run = store.run(job.run_id);
  // Keep queued work under its original isolation and budget policy across handoffs.
  const study = store.study(run.study_id);
  if (run.worktree_path) study.mode = 'autonomous';
  else {
    study.mode = 'interactive';
    study.config = undefined;
  }
  const execCwd = runWorkspaceRoot(store, run);
  const handles: number[] = [];
  const telemetry = new TelemetryCollector();

  const { baselinePoints, peerCurves } = loadPruningCurves(store, run, study.root_run_id, study.config?.watchdogs);

  const verifyPreLaunch = (afterTraining = false) => {
    const freshStudy = store.study(run.study_id);
    if (run.worktree_path) {
      assertAutonomousStudyReady(store, freshStudy, {
        allowReturnedInteractiveQueuedWork: true,
      });
      assertAutonomousRunMatchesStudy(freshStudy, run);
      verifyWorktreeLocks(freshStudy, execCwd, store.root);
    } else if (!run.approved_at) {
      throw new Error('Explicit approval is required before launch');
    }
    const current = store.run(run.id);
    const expected = job.queued_digest;
    if (!expected || !run.provenance || current.approval_digest !== expected ||
        current.worktree_path !== run.worktree_path || executionDigest(current.spec, run.provenance) !== expected ||
        executionDigest(
          run.spec,
          sourceSnapshot(
            execCwd,
            run.spec,
            afterTraining ? run.provenance.files : undefined,
            afterTraining ? freshStudy.config?.allowed_output_paths : undefined,
          ),
        ) !== expected) {
      throw new Error('Source or run specification changed since approval. Refusing execution.');
    }
    if (store.job(jobId).cancel_requested) throw new Error('Cancelled before process launch');
  };

  let executionStart = Date.now();
  let skipIngest = false;
  let observedExit = false;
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

    const pythonHelperDir = resolvePythonHelperDir();
    const existingPyPath = process.env.PYTHONPATH;
    const jobKind = job.job_kind ?? resolveJobKind(run.spec);
    const isStandaloneEval = jobKind === 'eval';
    if (run.spec.checkpoint_ref) {
      const ckptState = verifyCheckpointRef(store, run.spec.checkpoint_ref);
      if (ckptState !== 'verified') {
        throw new Error(`Checkpoint integrity check failed (${ckptState}): ${run.spec.checkpoint_ref.path}`);
      }
    }
    const isTwoPhase = !isStandaloneEval && !!(run.spec.eval_command && run.spec.eval_command.length > 0);
    const trainJsonl = isTwoPhase ? trainMetricsJsonlPath(store, run) : jsonlPath;
    const trainMetricsJson = isTwoPhase ? join(dir, 'train.metrics.json') : output;
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONDONTWRITEBYTECODE: study.mode === 'autonomous' ? '1' : (process.env.PYTHONDONTWRITEBYTECODE ?? '1'),
      PYTHONPATH: existingPyPath ? `${existingPyPath}:${pythonHelperDir}` : pythonHelperDir,
      MLSTACK_RUN_ID: run.id,
      MLSTACK_JOB_KIND: jobKind,
      MLSTACK_DEVICE_IDS: (job.device_ids ?? []).join(','),
      MLSTACK_OUTPUT_DIR: outputsDir,
      MLSTACK_CHECKPOINT_DIR: checkpointsDir,
      MLSTACK_WORKTREE_DIR: execCwd,
      MLSTACK_ERROR_SLICES_PATH: join(dir, 'eval_slices.json'),
      ...(run.spec.seed !== undefined ? { MLSTACK_SEED: String(run.spec.seed) } : {}),
      ...(run.spec.checkpoint_ref
        ? {
            MLSTACK_CHECKPOINT_PATH: resolve(store.root, run.spec.checkpoint_ref.path),
            MLSTACK_CHECKPOINT_RUN_ID: run.spec.checkpoint_ref.run_id,
            MLSTACK_CHECKPOINT_STEP: String(run.spec.checkpoint_ref.step),
            MLSTACK_CHECKPOINT_SHA256: run.spec.checkpoint_ref.sha256,
          }
        : {}),
    };
    if (!run.spec.checkpoint_ref) {
      for (const key of ['PATH', 'RUN_ID', 'STEP', 'SHA256']) delete baseEnv['MLSTACK_CHECKPOINT_' + key];
    }
    if (Array.isArray(job.device_ids)) {
      // Explicit empty string hides host GPUs from PyTorch/CUDA in CPU-slot mode.
      baseEnv.CUDA_VISIBLE_DEVICES = job.device_ids.join(',');
    }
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

    // Optional R1 startup check inside the authorized isolated job before full training.
    // Uses dedicated log handles, isolated scratch output/checkpoint/slice paths, and a read-only
    // worktree mount so smoke-test outputs can never leak into real metrics, artifacts, or source.
    let startupAbortedResult: Awaited<ReturnType<typeof runPhase>> | null = null;
    if (!isStandaloneEval && run.spec.startup_check?.enabled) {
      const startupSpec = run.spec.startup_check;
      const preStartupDigest = sourceSnapshot(execCwd, run.spec).source_digest;
      const startupReportPath = join(dir, 'startup_check.json');
      const startupMetricsJson = join(dir, 'startup_check.metrics.json');
      const startupMetricsJsonl = join(dir, 'startup_check.metrics.jsonl');
      const startupSlicesPath = join(dir, 'startup_check.eval_slices.json');
      const startupOutputsDir = join(dir, 'startup_check_outputs');
      const startupCheckpointsDir = join(dir, 'startup_check_checkpoints');
      mkdirSync(startupOutputsDir, { recursive: true, mode: 0o700 });
      mkdirSync(startupCheckpointsDir, { recursive: true, mode: 0o700 });
      const startupStdoutFd = openSync(join(dir, 'startup_check.stdout.log'), 'a', 0o600);
      const startupStderrFd = openSync(join(dir, 'startup_check.stderr.log'), 'a', 0o600);
      const startupTimeout = Math.max(
        1,
        Math.min(startupSpec.timeout_seconds ?? 30, run.spec.timeout_seconds),
      );
      const startupEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        MLSTACK_PHASE: 'startup_check',
        MLSTACK_STARTUP_CHECK: '1',
        MLSTACK_STARTUP_REPORT_PATH: startupReportPath,
        MLSTACK_METRICS_PATH: startupMetricsJson,
        MLSTACK_METRICS_JSONL_PATH: startupMetricsJsonl,
        MLSTACK_OUTPUT_DIR: startupOutputsDir,
        MLSTACK_CHECKPOINT_DIR: startupCheckpointsDir,
        MLSTACK_ERROR_SLICES_PATH: startupSlicesPath,
      };
      let startupRes: Awaited<ReturnType<typeof runPhase>>;
      try {
        startupRes = await runPhase({
          verifyBeforeSpawn: verifyPreLaunch,
          store,
          jobId,
          run,
          study,
          command: startupSpec.command ?? run.spec.command,
          cwd: execCwd,
          env: startupEnv,
          handles: [startupStdoutFd, startupStderrFd],
          executionStart,
          timeoutSeconds: startupTimeout,
          // Mount worktree read-only in bwrap during startup check so smoke code cannot mutate mutable_paths.
          isEvalPhase: true,
          phaseEventName: 'job.startup_check_started',
          phaseMetricsJsonlPath: startupMetricsJsonl,
          telemetry,
          baselinePoints: [],
          peerCurves: [],
        });
      } finally {
        try { closeSync(startupStdoutFd); } catch { /* ignore */ }
        try { closeSync(startupStderrFd); } catch { /* ignore */ }
      }

      // Check all real metric/slice output paths regardless of pass/fail so smoke runs never contaminate real outputs.
      const contaminatedOutputs = [
        output,
        jsonlPath,
        trainMetricsJson,
        trainJsonl,
        join(dir, 'eval_slices.json'),
      ].filter(p => existsSync(p));
      const postStartupDigest = sourceSnapshot(execCwd, run.spec).source_digest;

      let report: StartupCheckReport;
      let abortReason: string | null = null;
      if (contaminatedOutputs.length > 0) {
        abortReason = 'Real metric or error-slice output appeared during startup check; refusing smoke-test contamination.';
        report = {
          schema_version: 1,
          status: 'error',
          checked_at: now(),
          mismatches: [],
          unverified_fields: [],
          error: abortReason,
        };
      } else if (postStartupDigest !== preStartupDigest) {
        abortReason = 'Source files changed during startup check; refusing to continue with mutated workspace.';
        report = {
          schema_version: 1,
          status: 'error',
          checked_at: now(),
          mismatches: [],
          unverified_fields: [],
          error: abortReason,
        };
      } else if (startupRes.stopReason || startupRes.error || startupRes.code !== 0) {
        abortReason =
          startupRes.stopReason ||
          startupRes.error ||
          `Startup check exited with code ${startupRes.code ?? 'null'}`;
        report = {
          schema_version: 1,
          status: 'error',
          checked_at: now(),
          mismatches: [],
          unverified_fields: [],
          error: abortReason,
        };
      } else if (existsSync(startupReportPath)) {
        try {
          const st = lstatSync(startupReportPath);
          if (st.isSymbolicLink() || !st.isFile() || st.size > 256 * 1024) {
            throw new Error('startup_check.json must be a regular file <= 256 KiB');
          }
          const parsed: unknown = JSON.parse(readFileSync(startupReportPath, 'utf8'));
          report = evaluateStartupCheckReport(parsed, startupSpec.expected, now());
        } catch (parseErr) {
          abortReason = `Startup check report invalid: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`;
          report = {
            schema_version: 1,
            status: 'error',
            checked_at: now(),
            mismatches: [],
            unverified_fields: [],
            error: abortReason,
          };
        }
      } else {
        // Unsupported trainer emitted no startup report -> mark explicitly as unverified, never fabricate verification.
        report = evaluateStartupCheckReport(null, startupSpec.expected, now());
      }

      writeFileSync(join(dir, 'startup_check_result.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
      store.transaction(() => {
        const current = store.run(run.id);
        current.startup_check_report = report;
        store.put('runs', current);
        store.event('run.startup_check', run.id, report);
      });

      if (!abortReason && report.status === 'mismatch' && startupSpec.stop_on_mismatch !== false) {
        abortReason = report.mismatches.map(m => m.message).join('; ');
      }
      if (abortReason) {
        skipIngest = true;
        startupAbortedResult = {
          code: startupRes.code === 0 ? 1 : startupRes.code,
          signal: startupRes.signal,
          error: abortReason,
          stopReason: startupRes.stopReason,
          watchdogTrigger: startupRes.watchdogTrigger,
        };
      } else {
        // Re-verify approval/locks and cancellation before starting full training.
        verifyPreLaunch();
        if (store.job(jobId).cancel_requested) {
          skipIngest = true;
          startupAbortedResult = {
            code: null,
            signal: null,
            stopReason: 'User requested cancellation',
            watchdogTrigger: null,
          };
        }
      }
    }

    const firstPhaseResult = startupAbortedResult
      ? startupAbortedResult
      : await runPhase({
          verifyBeforeSpawn: verifyPreLaunch,
          store,
          jobId,
          run,
          study,
          command: run.spec.command,
          cwd: execCwd,
          env: isStandaloneEval ? evalEnv : trainEnv,
          handles: [handles[0]!, handles[1]!],
          executionStart,
          timeoutSeconds: run.spec.timeout_seconds,
          isEvalPhase: isStandaloneEval,
          phaseMetricsJsonlPath: isStandaloneEval ? jsonlPath : trainJsonl,
          telemetry,
          baselinePoints,
          peerCurves,
        });

    let finalResult = firstPhaseResult;
    if (!firstPhaseResult.stopReason && !firstPhaseResult.error && firstPhaseResult.code === 0 && isTwoPhase && run.spec.eval_command?.length) {
      if (store.job(jobId).cancel_requested) {
        finalResult = { code: null, signal: null, stopReason: 'User requested cancellation', watchdogTrigger: null };
      } else {
        finalResult = await runPhase({
          verifyBeforeSpawn: () => verifyPreLaunch(true),
          store,
          jobId,
          run,
          study,
          command: run.spec.eval_command,
          cwd: execCwd,
          env: evalEnv,
          handles: [handles[0]!, handles[1]!],
          executionStart,
          timeoutSeconds: run.spec.timeout_seconds,
          isEvalPhase: true,
          phaseMetricsJsonlPath: jsonlPath,
          telemetry,
          baselinePoints,
          peerCurves,
        });
      }
    }

    // Once the process has returned, a persistence error is not a launch failure.
    const wallSec = (Date.now() - executionStart) / 1000;
    observedExit = true;
    store.transaction(() => {
      const finished = store.job(jobId);
      finished.finished_at = now();
      finished.final_wall_time_sec = wallSec;
      finished.telemetry = null; // A heartbeat is never a final measurement.
      finished.exit_code = finalResult.code;
      finished.signal = finalResult.signal;
      finished.reason = finalResult.stopReason || finalResult.error || null;
      finished.status = finalResult.stopReason ? 'terminated' : finalResult.code === 0 ? 'exited' : 'failed';
      finished.watchdog_trigger = finalResult.watchdogTrigger;
      finished.lease = null;
      finished.finalization = { skip_ingest: skipIngest };
      const current = store.run(run.id);
      current.status = finalResult.stopReason ? 'cancelled' : finalResult.code === 0 ? 'completed' : 'failed';
      store.putJob(finished);
      store.put('runs', current);
      store.event('job.exited', jobId, { code: finalResult.code, signal: finalResult.signal, reason: finished.reason, watchdog_trigger: finalResult.watchdogTrigger });
    });
    try {
      const finalLive = isTwoPhase
        ? [...readLiveMetrics(store, run, trainJsonl), ...readLiveMetrics(store, run, jsonlPath)]
        : readLiveMetrics(store, run, jsonlPath);
      const finalTel = telemetry.summary(finalLive, wallSec);
      writeFileSync(join(dir, 'telemetry.json'), JSON.stringify(finalTel, null, 2), { mode: 0o600 });
      store.transaction(() => {
        const finished = store.job(jobId);
        finished.telemetry = finalTel;
        store.putJob(finished);
      });
    } catch (error) {
      store.transaction(() => {
        const finished = store.job(jobId);
        finished.telemetry_error = error instanceof Error ? error.message : String(error);
        store.putJob(finished);
        store.event('telemetry.error', jobId, { run_id: run.id, error: finished.telemetry_error });
      });
    }
  } catch (error) {
    if (observedExit) {
      store.close();
      throw error;
    }
    store.transaction(() => {
      const failed = store.job(jobId); failed.status = failed.cancel_requested ? 'terminated' : 'failed'; failed.finished_at = now();
      failed.reason = error instanceof Error ? error.message : String(error);
      failed.telemetry = null;
      failed.lease = null;
      failed.finalization = { skip_ingest: skipIngest };
      const current = store.run(run.id); current.status = failed.cancel_requested ? 'cancelled' : 'failed';
      store.putJob(failed); store.put('runs', current); store.event('job.failed', jobId, { reason: failed.reason });
    });
  } finally {
    handles.forEach(handle => closeSync(handle));
  }
  finalizeWorkerRun(store, run, study, { skipIngest });
  store.close();
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();

if (isEntrypoint) {
  const [root, jobId] = process.argv.slice(2);
  if (!root || !jobId) {
    console.error(new Error('worker requires project and job ID'));
    process.exitCode = 1;
  } else {
    runWorker(root, jobId).catch(error => { console.error(error); process.exitCode = 1; });
  }
}
