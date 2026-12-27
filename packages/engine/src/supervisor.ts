import { evaluationRole } from '@mlstack/contracts';
import { assertDispatchLease } from './controller-lease.js';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { resolveJobKind, type Provenance, type RunSpec } from '@mlstack/contracts';
import { Store, id, now } from './store.js';
import { assertApproval, ingest, metricsPath, runDirectory } from './core.js';
import { provenance, executionDigest, validateSpec } from './provenance.js';
import { assertSafeProjectPath } from './path-safety.js';
import { selectedArtifactPath } from './artifacts.js';
import { assertAutonomousRunMatchesStudy, assertAutonomousStudyReady, verifyWorktreeLocks } from './study.js';
import { archiveRunDiff, commitWorktreeSnapshot, gitRefExists } from './worktree.js';
import { alive, identity, readProcessStat } from './process.js';
import { reconcileLocalJob, localNodeId, needsPostExitFinalizationRecovery, type ExecutionBackend } from './backend.js';
import { recoverJobFinalization } from './worker-finalize.js';
import { allocateSlotForRun } from './scheduler.js';
import { probeSandboxCapabilities, type SandboxCapabilities } from './sandbox.js';
import { verifyCheckpointRef } from './evidence.js';
import { getAsyncSinkRunnerScript, reconcileSinkDeadlines } from './telemetry-sink.js';
import type { Job, ProcessIdentity, Run, Study } from './types.js';

let configuredWorkerScript: string | null = null;

/** Configure an alternate detached worker entrypoint (e.g. root wrapper that wires Evaluate/sinks). */
export function setWorkerScript(scriptPath: string | null): void {
  configuredWorkerScript = scriptPath;
}

export function getWorkerScript(): string | null {
  return configuredWorkerScript ?? process.env.MLSTACK_WORKER_SCRIPT ?? null;
}

export interface WorkerSpawnSpec {
  command: string;
  args: string[];
  mode: 'direct' | 'systemd-scope';
}

/**
 * Construct the argv used to spawn a detached MLStack worker supervisor.
 * Defaults to direct detached Node spawn; setting `MLSTACK_WORKER_SYSTEMD_SCOPE=1`
 * opts into `systemd-run --user --scope` so workers survive host cgroup/subreaper teardown.
 */
export function buildWorkerSpawnSpec(
  workerEntry: string,
  storeRoot: string,
  jobId: string,
  options: { useSystemdScope?: boolean; systemdAvailable?: boolean } = {},
): WorkerSpawnSpec {
  const useSystemdScope = options.useSystemdScope ?? process.env.MLSTACK_WORKER_SYSTEMD_SCOPE === '1';
  if (!useSystemdScope) {
    return {
      command: process.execPath,
      args: [workerEntry, storeRoot, jobId],
      mode: 'direct',
    };
  }
  const available = options.systemdAvailable ?? probeSandboxCapabilities().systemdScope;
  if (!available) {
    throw new Error(
      'MLSTACK_WORKER_SYSTEMD_SCOPE=1 was requested, but `systemd-run --user --scope` is unavailable on this host. Unset MLSTACK_WORKER_SYSTEMD_SCOPE to use direct detached launch.',
    );
  }
  const unit = `mlstack-worker-${jobId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return {
    command: 'systemd-run',
    args: ['--user', '--scope', '--quiet', '--unit', unit, '--', process.execPath, workerEntry, storeRoot, jobId],
    mode: 'systemd-scope',
  };
}

function resolveWorkerEntrypoint(): string {
  const workerOverride = getWorkerScript();
  return workerOverride && existsSync(workerOverride)
    ? workerOverride
    : fileURLToPath(new URL('./worker.js', import.meta.url));
}

function markQueuedJobSpawnFailed(store: Store, runId: string, jobId: string, reason: string): void {
  try {
    store.transaction(() => {
      const current = store.job(jobId);
      if (current.status !== 'queued') return;
      current.status = 'failed';
      current.reason = reason;
      current.finished_at = now();
      current.lease = null;
      const run = store.run(runId);
      run.status = 'failed';
      store.putJob(current);
      store.put('runs', run);
      store.event('job.failed', jobId, { reason });
    });
  } catch { /* A closed client database will be reconciled on the next open. */ }
}

export const localPosixBackend: ExecutionBackend = {
  name: 'local',
  nodeId: localNodeId(),
  spawnWorker(store: Store, runId: string, job: Job): void {
    const dir = runDirectory(store, runId); mkdirSync(dir, { recursive: true });
    const sinkRunner = getAsyncSinkRunnerScript();
    const env: NodeJS.ProcessEnv = sinkRunner ? { ...process.env, MLSTACK_SINK_RUNNER: sinkRunner } : process.env;
    const workerEntry = resolveWorkerEntrypoint();
    let log: number | null = null;
    try {
      const spawnSpec = buildWorkerSpawnSpec(workerEntry, store.root, job.id);
      log = openSync(join(dir, 'supervisor.log'), 'a', 0o600);
      const child = spawn(
        spawnSpec.command,
        spawnSpec.args,
        { detached: true, stdio: ['ignore', log, log], cwd: store.root, env },
      );
      child.on('error', error => {
        markQueuedJobSpawnFailed(store, runId, job.id, `Supervisor launch failed: ${error.message}`);
      });
      child.on('exit', (code, signal) => {
        if ((code !== null && code !== 0) || signal) {
          markQueuedJobSpawnFailed(
            store,
            runId,
            job.id,
            `Supervisor exited before claiming job (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
          );
        }
      });
      child.unref();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      markQueuedJobSpawnFailed(store, runId, job.id, `Supervisor launch failed: ${msg}`);
      throw error;
    } finally {
      if (log !== null) closeSync(log);
    }
  },
  isJobAlive(job: Job): boolean {
    return alive(job.worker);
  },
  reconcileJob: reconcileLocalJob,
};

function isStaleLaunchLock(lockPath: string): boolean {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (raw) {
      const parsed = JSON.parse(raw) as { owner?: ProcessIdentity | null; created_at?: string };
      if (parsed.owner && typeof parsed.owner.pid === 'number') {
        return !alive(parsed.owner);
      }
      if (parsed.created_at && Date.now() - Date.parse(parsed.created_at) > 60_000) {
        return true;
      }
      return false;
    }
    return Date.now() - statSync(lockPath).mtimeMs > 5_000;
  } catch {
    try { return Date.now() - statSync(lockPath).mtimeMs > 5_000; }
    catch { return false; }
  }
}

function withLaunchLock<T>(store: Store, runId: string, fn: () => T): T {
  const dir = runDirectory(store, runId);
  mkdirSync(dir, { recursive: true });
  const lockPath = join(dir, '.launch.lock');
  let lockFd: number | null = null;
  const deadline = Date.now() + 15_000;
  while (lockFd === null) {
    try {
      lockFd = openSync(lockPath, 'wx', 0o600);
      writeFileSync(lockFd, JSON.stringify({ owner: identity(process.pid), created_at: now() }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (isStaleLaunchLock(lockPath)) {
        rmSync(lockPath, { force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for launch lock on ${runId}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
  try {
    return fn();
  } finally {
    closeSync(lockFd);
    rmSync(lockPath, { force: true });
  }
}

export interface LaunchOptions {
  controllerLeaseToken?: string;
  deviceIds?: string[];
  leaseOwner?: string;
  leaseTtlMs?: number;
  nowMs?: number;
  grantStoreDir?: string;
  sandboxCapabilities?: SandboxCapabilities;
}

// Called inside the caller's launch lock and ledger transaction. A failed
// precondition or slot allocation must roll back the entire queue operation.
function queueApprovedJob(store: Store, study: Study, run: Run, options: LaunchOptions): Job {
  assertDispatchLease(store, study.id, options.controllerLeaseToken, options.nowMs);
  if (study.finalists || evaluationRole(run.spec) !== 'validation')
    throw new Error('Protected evaluation requires frozen finalists and an external evaluator');
  const runId = run.id;
  if (existsSync(metricsPath(store, run))) throw new Error('Metrics output already exists. Use a new output path to avoid stale evidence.');
  if (run.spec.checkpoint_ref) {
    const ckptState = verifyCheckpointRef(store, run.spec.checkpoint_ref);
    if (ckptState !== 'verified') {
      throw new Error(`Checkpoint integrity check failed (${ckptState}): ${run.spec.checkpoint_ref.path}`);
    }
  }
  const jobKind = resolveJobKind(run.spec);
  const jobId = id('job');
  const slot = allocateSlotForRun(store, study, {
    requestedDeviceIds: options.deviceIds,
    leaseOwner: options.leaseOwner ?? `job:${jobId}`,
    leaseTtlMs: options.leaseTtlMs,
  });
  if (!run.approval_digest) throw new Error('Missing approved execution digest');
  const record: Job = {
    queued_digest: run.approval_digest,
    id: jobId, run_id: runId, job_kind: jobKind,
    ...(run.spec.checkpoint_ref ? { checkpoint_ref: run.spec.checkpoint_ref } : {}),
    status: 'queued', worker: null, child: null, created_at: now(),
    started_at: null, finished_at: null, heartbeat_at: null, exit_code: null, signal: null, reason: null, cancel_requested: false,
    backend: localPosixBackend.name,
    node_id: localPosixBackend.nodeId,
    device_ids: slot.device_ids,
    lease: slot.lease,
  };
  store.insertJob(record);
  run.status = 'active';
  store.put('runs', run);
  store.event('job.queued', record.id, { run_id: runId, job_kind: jobKind, backend: record.backend, node_id: record.node_id, device_ids: record.device_ids, lease: record.lease });
  return record;
}

export interface PreparedInteractiveRunLaunch {
  study: Study;
  run: Run;
  spec: RunSpec;
  provenance: Provenance;
  sourceDigest: string;
  approvalDigest: string;
  prompt: string;
}

export interface InteractiveRunLaunchBinding {
  expectedTransitionId?: string | null;
  expectedStudyId: string;
  expectedProtocolEpoch: number;
  expectedSourceDigest: string;
  expectedApprovalDigest: string;
  expectedSpecJson?: string;
}

export interface InteractiveRunLaunchResult {
  run: Run;
  job: Job;
  already_launched: boolean;
}

function assertInteractiveStudyActive(study: Study): void {
  if ((study.mode ?? 'interactive') !== 'interactive') {
    throw new Error('Only interactive studies support per-run interactive launch');
  }
  if ((study.status ?? 'active') !== 'active') {
    throw new Error(`Study ${study.id} is ${study.status}; interactive launch requires an active study`);
  }
  if (study.pending_unlock) {
    throw new Error('Study has a pending unlock proposal; resolve it before launching runs');
  }
}

function validateInteractiveRunSpec(store: Store, run: Run): RunSpec {
  const validated = validateSpec(run.spec);
  const rawObj = run.spec as unknown as Record<string, unknown>;
  for (const key of Object.keys(rawObj)) {
    if (!Object.hasOwn(validated, key)) {
      throw new Error(`Run specification contains unexpected field: ${key}`);
    }
  }
  for (const file of validated.artifacts ?? []) selectedArtifactPath(store.root, file);
  if (validated.metrics_file) assertSafeProjectPath(store.root, validated.metrics_file, { label: 'Metrics file', requireExisting: false });
  if (validated.baseline_run_id) store.run(validated.baseline_run_id);
  if (validated.parent_run_id) store.run(validated.parent_run_id);
  return validated;
}

/**
 * Read-only TOCTOU preparation for approving and launching a proposed managed run
 * inside an active interactive study. Does not approve or queue work.
 */
export function prepareInteractiveRunLaunch(
  store: Store,
  studyId: string,
  runId: string,
): PreparedInteractiveRunLaunch {
  const study = store.study(studyId);
  assertInteractiveStudyActive(study);
  const run = store.run(runId);
  if (run.study_id !== study.id) {
    throw new Error(`Run ${run.id} belongs to study ${run.study_id}, not ${study.id}`);
  }
  if (run.kind !== 'managed') {
    throw new Error('Only managed runs can be launched');
  }
  if (run.worktree_path || run.worktree_branch) {
    throw new Error('Interactive launch does not support worktree-backed autonomous runs');
  }
  const existingJob = store.jobFor(runId);
  if (existingJob) {
    throw new Error(`Run ${run.id} already has a managed job (${existingJob.id}) and cannot be prepared for launch`);
  }
  if (run.status !== 'proposed') {
    throw new Error(`Only proposed managed runs can be prepared for interactive launch (current status: ${run.status})`);
  }
  if ((run.protocol_epoch ?? 1) !== (study.protocol_epoch ?? 1)) {
    throw new Error('Propose a new run for the current protocol epoch.');
  }
  const spec = validateInteractiveRunSpec(store, run);
  if (existsSync(metricsPath(store, run))) {
    throw new Error('Metrics output already exists. Use a new output path to avoid stale evidence.');
  }
  if (spec.checkpoint_ref) {
    const ckptState = verifyCheckpointRef(store, spec.checkpoint_ref);
    if (ckptState !== 'verified') {
      throw new Error(`Checkpoint integrity check failed (${ckptState}): ${spec.checkpoint_ref.path}`);
    }
  }
  const liveProvenance = provenance(store.root, run.spec);
  const approvalDigest = executionDigest(run.spec, liveProvenance);
  const prompt = [
    `Approve and launch run ${run.id} (${run.spec.name}) in study ${study.id} (${study.title})?`,
    `Command: ${JSON.stringify(run.spec.command)}`,
    ...(run.spec.eval_command ? [`Eval command: ${JSON.stringify(run.spec.eval_command)}`] : []),
    ...(run.spec.startup_check?.enabled
      ? [
          `Startup check: enabled${run.spec.startup_check.command ? ` (${JSON.stringify(run.spec.startup_check.command)})` : ''}`,
        ]
      : []),
    `Source digest: ${liveProvenance.source_digest}`,
    `Approval digest: ${approvalDigest}`,
    `Working directory: ${store.root}`,
  ].join('\n');
  return {
    study,
    run,
    spec,
    provenance: liveProvenance,
    sourceDigest: liveProvenance.source_digest,
    approvalDigest,
    prompt,
  };
}

/**
 * Atomically verify launch bindings, approve and queue one job. Spawn its detached worker after commit
 * for an interactive managed run. Rolls back approval completely if any launch precondition fails,
 * and handles concurrent duplicate launches for the exact same approved snapshot without creating a second job.
 */
export function approveAndLaunchInteractiveRun(
  store: Store,
  studyId: string,
  runId: string,
  binding: InteractiveRunLaunchBinding,
  options: LaunchOptions & { onBeforeCommit?: () => void } = {},
): InteractiveRunLaunchResult {
  const prepared = withLaunchLock(store, runId, () => {
    return store.transaction(() => {
      const study = store.study(studyId);
      if (study.id !== binding.expectedStudyId) {
        throw new Error(`Study mismatch: expected ${binding.expectedStudyId}, got ${study.id}`);
      }
      assertInteractiveStudyActive(study);
      if ((study.last_transition?.id ?? null) !== (binding.expectedTransitionId ?? null)) {
        throw new Error('Study workflow changed while launch approval was pending. Review again.');
      }
      const run = store.run(runId);
      if (run.study_id !== study.id) {
        throw new Error(`Run ${run.id} belongs to study ${run.study_id}, not ${study.id}`);
      }
      if (run.kind !== 'managed' || run.worktree_path || run.worktree_branch) {
        throw new Error('Only interactive managed runs can be launched');
      }

      const existingJob = store.jobFor(runId);
      if (existingJob) {
        if (
          (study.protocol_epoch ?? 1) !== binding.expectedProtocolEpoch ||
          (run.protocol_epoch ?? 1) !== binding.expectedProtocolEpoch ||
          run.approval_digest !== binding.expectedApprovalDigest ||
          run.provenance?.source_digest !== binding.expectedSourceDigest ||
          (binding.expectedSpecJson !== undefined && JSON.stringify(run.spec) !== binding.expectedSpecJson)
        ) {
          throw new Error(
            `Run ${run.id} already has a managed job (${existingJob.id}) launched under different state or digests; refusing duplicate launch`,
          );
        }
        return { run, job: existingJob, created: false as const };
      }

      if ((study.protocol_epoch ?? 1) !== binding.expectedProtocolEpoch || (run.protocol_epoch ?? 1) !== binding.expectedProtocolEpoch) {
        throw new Error('Study protocol_epoch changed while launch approval was pending. Review and approve again.');
      }
      if (run.status !== 'proposed') {
        throw new Error(`Only proposed managed runs can be approved for interactive launch (current status: ${run.status})`);
      }
      validateInteractiveRunSpec(store, run);
      if (binding.expectedSpecJson !== undefined && JSON.stringify(run.spec) !== binding.expectedSpecJson) {
        throw new Error('Run specification changed while launch approval was pending. Review and approve again.');
      }
      const liveProvenance = provenance(store.root, run.spec);
      const liveApprovalDigest = executionDigest(run.spec, liveProvenance);
      if (liveProvenance.source_digest !== binding.expectedSourceDigest) {
        throw new Error('Source files changed while launch approval was pending. Review and approve again.');
      }
      if (liveApprovalDigest !== binding.expectedApprovalDigest) {
        throw new Error('Run specification or source changed while launch approval was pending. Review and approve again.');
      }
      // Pre-validate worker spawn configuration (e.g. MLSTACK_WORKER_SYSTEMD_SCOPE=1) before committing to SQLite.
      buildWorkerSpawnSpec(resolveWorkerEntrypoint(), store.root, 'preflight');
      options.onBeforeCommit?.();
      run.provenance = liveProvenance;
      run.approval_digest = liveApprovalDigest;
      run.approved_at = now();
      run.status = 'approved';
      assertApproval(store, run);
      store.event('run.approved', run.id, { digest: run.approval_digest, author: 'user' });
      const job = queueApprovedJob(store, study, run, options);
      return { run, job, created: true as const };
    });
  });

  if (!prepared.created) {
    return { run: prepared.run, job: prepared.job, already_launched: true };
  }
  localPosixBackend.spawnWorker(store, runId, prepared.job);
  return { run: prepared.run, job: prepared.job, already_launched: false };
}

export function launch(store: Store, runId: string, options: LaunchOptions = {}): Job {
  const existing = store.jobFor(runId);
  if (existing) return existing;

  // Serialize per-run prepare + git snapshot + DB insert with an exclusive lockfile so
  // concurrent launch() calls for the same autonomous run never race on git index.lock or diff.patch,
  // while keeping slow git work outside SQLite BEGIN IMMEDIATE.
  const prepared = withLaunchLock(store, runId, () => {
    const lockedExisting = store.jobFor(runId);
    if (lockedExisting) return { job: lockedExisting, created: false as const };

    const initialRun = store.run(runId);
    if (initialRun.kind !== 'managed' || initialRun.status !== 'approved') {
      throw new Error('Approve this managed run before launching it');
    }
    const initialStudy = store.study(initialRun.study_id);
    let preparedDiffStats = initialRun.diff_stats ?? null;
    let preparedProvenance = initialRun.provenance;
    let preparedDigest = initialRun.approval_digest;

    if (initialStudy.pending_unlock) throw new Error('Study is paused awaiting unlock approval');
    if ((initialRun.approval_transition_id ?? null) !== (initialStudy.last_transition?.id ?? null)) {
      throw new Error('Study workflow changed since run approval. Review again.');
    }
    if (initialStudy.mode === 'autonomous') {
      assertAutonomousStudyReady(store, initialStudy, {
        runPurpose: initialRun.spec.purpose ?? null,
        nowMs: options.nowMs,
        grantStoreDir: options.grantStoreDir,
        checkIsolation: true,
        forceIsolationProbe: !options.sandboxCapabilities,
        sandboxCapabilities: options.sandboxCapabilities,
      });
      assertAutonomousRunMatchesStudy(initialStudy, initialRun);
      if (!initialRun.worktree_path || !initialRun.worktree_branch) {
        throw new Error('Autonomous runs require an isolated git worktree');
      }
      const wtPath = resolve(store.root, initialRun.worktree_path);
      if (!existsSync(wtPath)) throw new Error(`Run worktree is missing: ${initialRun.worktree_path}`);
      const verified = verifyWorktreeLocks(initialStudy, wtPath, store.root);
      if (initialRun.attempt_id && executionDigest(initialRun.spec, provenance(wtPath, initialRun.spec)) !== initialRun.approval_digest) {
        throw new Error('Prepared dispatch source changed. Inspect the worktree before continuing.');
      }
      let parentRef = initialStudy.base_ref!;
      if (initialRun.parent_run_id) {
        const parent = store.run(initialRun.parent_run_id);
        if ((parent.protocol_epoch ?? 1) === (initialStudy.protocol_epoch ?? 1) && parent.worktree_branch && gitRefExists(store.root, parent.worktree_branch)) {
          parentRef = parent.worktree_branch;
        }
      }
      commitWorktreeSnapshot(wtPath, initialRun.id, verified.modified_mutable_files);
      preparedDiffStats = archiveRunDiff(store, initialRun, parentRef, wtPath);
      preparedProvenance = provenance(wtPath, initialRun.spec);
      preparedDigest = executionDigest(initialRun.spec, preparedProvenance);
    } else {
      if (initialRun.worktree_path || initialRun.worktree_branch) throw new Error('Autonomous run requires autonomous control');
      assertApproval(store, initialRun);
    }

    const job = store.transaction(() => {
      const duplicate = store.jobFor(runId);
      if (duplicate) return duplicate;
      const run = store.run(runId);
      if (run.kind !== 'managed' || run.status !== 'approved') throw new Error('Approve this managed run before launching it');
      const study = store.study(run.study_id);
      if (study.last_transition?.id !== initialStudy.last_transition?.id || study.mode !== initialStudy.mode) {
        throw new Error('Study workflow changed before dispatch');
      }
      if (study.mode === 'autonomous') {
        if (run.attempt_id && (run.approval_digest !== preparedDigest || run.dispatch_id !== initialRun.dispatch_id ||
            executionDigest(run.spec, preparedProvenance!) !== preparedDigest)) {
          throw new Error('Prepared dispatch changed before queueing');
        }
        assertAutonomousStudyReady(store, study, {
          runPurpose: run.spec.purpose ?? null,
          nowMs: options.nowMs,
          grantStoreDir: options.grantStoreDir,
          checkIsolation: true,
          sandboxCapabilities: options.sandboxCapabilities,
        });
        assertAutonomousRunMatchesStudy(study, run);
        run.diff_stats = preparedDiffStats;
        run.provenance = preparedProvenance;
        run.approval_digest = preparedDigest;
      } else if (run.approval_digest !== initialRun.approval_digest) {
        throw new Error('Run approval changed concurrently; retry launch');
      }
      // Pre-validate worker spawn configuration (e.g. MLSTACK_WORKER_SYSTEMD_SCOPE=1) before mutating SQLite or leasing a slot.
      buildWorkerSpawnSpec(resolveWorkerEntrypoint(), store.root, 'preflight');
      return queueApprovedJob(store, study, run, options);
    });
    return { job, created: true as const };
  });
  const job = prepared.job;
  if (!prepared.created) return job;
  // Multiple clients may race to spawn workers; the worker itself claims the queued job transactionally.
  localPosixBackend.spawnWorker(store, runId, job);
  return job;
}

export function reconcile(store: Store, backend: ExecutionBackend = localPosixBackend): Job[] {
  const pendingFinalizationIds: string[] = [];
  store.transaction(() => {
    reconcileSinkDeadlines(store);
    for (const original of store.list<Job>('jobs')) {
      const job = store.job(original.id);
      backend.reconcileJob(store, job);
      if (needsPostExitFinalizationRecovery(job, j => backend.isJobAlive(j))) {
        pendingFinalizationIds.push(job.id);
      }
    }
  });
  // Recover terminal dead workers outside any SQLite transaction so each finalization
  // phase can commit independently without nested transactions.
  for (const jobId of pendingFinalizationIds) {
    recoverJobFinalization(store, jobId, backend);
  }
  return store.list<Job>('jobs');
}

export function requestCancellation(store: Store, runId: string): Job {
  return store.transaction(() => {
    const job = store.jobFor(runId);
    if (!job || !['queued', 'starting', 'running'].includes(job.status)) throw new Error('No active managed job to cancel');
    job.cancel_requested = true; store.putJob(job); store.event('job.cancel_requested', job.id, { author: 'user' });
    return job;
  });
}

export interface GroupMember extends ProcessIdentity { group: number; session: number; }

function groupMember(pid: number, boot: string): GroupMember | null {
  try {
    const { state, start, group, session } = readProcessStat(pid);
    if (state === 'Z' || !start) return null;
    return { pid, start, boot, group, session };
  } catch { return null; }
}

export function groupMembers(group: number): GroupMember[] {
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  return readdirSync('/proc').filter(name => /^\d+$/.test(name))
    .map(name => groupMember(Number(name), boot))
    .filter((member): member is GroupMember => !!member && member.group === group);
}

export const sameProcess = (a: ProcessIdentity, b: ProcessIdentity) => a.pid === b.pid && a.start === b.start && a.boot === b.boot;

/** Caller must obtain human approval before invoking this operation. */
export async function stopManagedRun(store: Store, runId: string): Promise<Job> {
  const run = store.run(runId);
  if (run.kind !== 'managed') throw new Error('Only managed runs can be stopped');
  const job = store.jobFor(runId);
  if (!job) throw new Error('No managed job to stop');
  if (['queued', 'starting', 'running'].includes(job.status)) return requestCancellation(store, runId);
  if (job.status !== 'unreconciled') throw new Error('No active or unreconciled managed job to stop');
  if (alive(job.worker)) throw new Error('Supervisor is alive. Refresh job status before requesting cancellation.');
  const child = job.child;
  if (!child || !alive(child)) throw new Error('No live child identity can be verified. Inspect the recorded job and logs; its original outcome remains unknown.');
  const leader = groupMember(child.pid, child.boot);
  if (!leader || !sameProcess(leader, child) || leader.group !== child.pid || leader.session !== child.pid) {
    throw new Error('Recorded child is not its managed process group/session leader. Inspect the process manually; no signal was sent.');
  }
  // Keep living identities as anchors: a numeric process group alone is unsafe after PID reuse.
  let anchors = groupMembers(child.pid);
  if (!anchors.some(member => sameProcess(member, child))) throw new Error('Child exited before its managed group could be verified. Inspect job logs; no signal was sent.');
  const verifiedMembers = () => {
    const members = groupMembers(child.pid);
    if (!members.length) return members;
    if (members.some(member => member.session !== child.pid) || !members.some(member => anchors.some(anchor => sameProcess(member, anchor)))) {
      throw new Error('Managed process group identity can no longer be verified; no further signal was sent. Inspect remaining processes manually.');
    }
    anchors = members;
    return members;
  };
  const signalGroup = (signal: NodeJS.Signals) => {
    const members = verifiedMembers();
    if (!members.length) return;
    // Recheck a live identity immediately before signalling the detached group.
    if (!members.some(member => alive(member))) throw new Error('Managed process identities changed before signalling. Inspect the job manually.');
    try { process.kill(-child.pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    store.event('job.orphan_signal', job.id, { signal, process_group: child.pid, child });
  };
  const waitForExit = async (milliseconds: number) => {
    const deadline = Date.now() + milliseconds;
    while (verifiedMembers().length) {
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return true;
  };
  store.transaction(() => {
    const current = store.job(job.id);
    if (current.status !== 'unreconciled' || alive(current.worker) || !current.child || !sameProcess(current.child, child)) {
      throw new Error('Job identity or status changed. Refresh before stopping.');
    }
    current.cancel_requested = true;
    store.putJob(current); store.event('job.orphan_stop_requested', job.id, { author: 'user', child });
  });
  try {
    signalGroup('SIGTERM');
    if (!await waitForExit(1500)) {
      signalGroup('SIGKILL');
      if (!await waitForExit(1500)) throw new Error('Managed processes remain after SIGKILL. Inspect their OS state manually.');
    }
    store.transaction(() => {
      const current = store.job(job.id);
      current.status = 'terminated'; current.finished_at = now(); current.exit_code = null; current.signal = null;
      current.reason = 'User approved stopping the orphaned managed process group. Original exit code and termination signal are unknown.';
      const stopped = store.run(runId); stopped.status = 'cancelled';
      store.putJob(current); store.put('runs', stopped);
      store.event('job.orphan_stopped', job.id, { child, exit_code: null, reason: current.reason });
    });
    ingest(store, runId);
    return store.job(job.id);
  } catch (error) {
    store.transaction(() => {
      const current = store.job(job.id);
      current.reason = `Orphan stop could not be confirmed: ${error instanceof Error ? error.message : String(error)}`;
      store.putJob(current); store.event('job.orphan_stop_failed', job.id, { reason: current.reason });
    });
    throw error;
  }
}
