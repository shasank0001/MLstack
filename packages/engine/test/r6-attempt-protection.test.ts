import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Store,
  alive,
  allocateSlotForRun,
  approve,
  approveAutonomousStudy,
  approveStudyUnlock,
  assertAutonomousStudyReady,
  cancelPreparedRun,
  createAutonomousStudy,
  createStudy,
  evaluatePromotionGate,
  externalGrantFilePath,
  findPromotableCandidates,
  generateApproverKeypair,
  getCheckpointEvalRecovery,
  getRegisteredPromotionEvaluator,
  getSlotPoolStatus,
  getStudyAuthorityStatus,
  identity,
  ingest,
  isJobQuarantiningDevices,
  launch,
  mintRemoteApprovalChallenge,
  now,
  prepareAutonomousRun,
  prepareStudyApproval,
  prepareStudyUnlockApproval,
  propose,
  proposeStudyUnlock,
  readExternalStudyGrant,
  readProcessStat,
  reconcile,
  registerPromotionEvaluator,
  rejectStudyUnlock,
  resolveHostMachineId,
  resolveJobDeviceOwnership,
  revokeStudyGrant,
  runDirectory,
  saveCheckpoint,
  signRemoteApprovalChallenge,
  stopStudy,
  studyBudgetUsage,
  trustApproverPublicKey,
  verifyAndExecuteRemoteApproval,
  verifyStudyGrantAuthority,
  writeExternalStudyGrant,
  type ExternalStudyGrantRecord,
  type Job,
  type Run,
  type SandboxCapabilities,
} from '@mlstack/engine';
import { finalizeWorkerRun, isRunSettled } from '@mlstack/engine/worker-finalize';
import { runPhase } from '@mlstack/engine/worker-phase';
import { TelemetryCollector } from '@mlstack/engine/telemetry';

const DEAD_WORKER = { pid: 999_999_999, start: '0', boot: 'dead-boot' };
const DEAD_CHILD = { pid: 999_999_998, start: '0', boot: 'dead-boot' };
const GOOD_SANDBOX: SandboxCapabilities = { bwrap: true, bwrapNet: true, systemdScope: false };

function initGit(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r6@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R6'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

function makeProject(t: TestContext): { root: string; grantsDir: string; store: Store } {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-attempt-'));
  const grantsDir = mkdtempSync(join(tmpdir(), 'mlstack-r6-grants-'));
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(
    join(root, 'train.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      'const out = process.env.MLSTACK_METRICS_PATH;',
      "if (out) writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.9, step: 1 }] }));",
      '',
    ].join('\n'),
  );
  writeFileSync(join(root, 'eval.mjs'), '// immutable evaluator v1\n');
  initGit(root);
  const store = new Store(root);
  writeFileSync(join(store.state, 'sinks.json'), JSON.stringify({ sinks: [] }));
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(grantsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { root, grantsDir, store };
}

function createDefaultAutonomousStudy(store: Store, title: string, overrides: Record<string, unknown> = {}) {
  return createAutonomousStudy(store, {
    title,
    hypothesis: `Test hypothesis for ${title}`,
    command_template: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    immutable_paths: ['eval.mjs'],
    mutable_paths: ['train.mjs'],
    max_runs: 6,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 300,
    max_concurrent_runs: 2,
    sandbox: { mode: 'off' },
    ...overrides,
  });
}

function writeUnlockPatch(root: string, name = 'unlock.patch'): string {
  const patchPath = join(root, name);
  writeFileSync(
    patchPath,
    [
      'diff --git a/eval.mjs b/eval.mjs',
      '--- a/eval.mjs',
      '+++ b/eval.mjs',
      '@@ -1 +1 @@',
      '-// immutable evaluator v1',
      '+// immutable evaluator v2',
      '',
    ].join('\n'),
  );
  return patchPath;
}

function seedJob(
  store: Store,
  runId: string,
  patch: Partial<Job> & Pick<Job, 'id' | 'status'>,
): Job {
  const job: Job = {
    run_id: runId,
    worker: DEAD_WORKER,
    child: null,
    created_at: new Date(Date.now() - 60_000).toISOString(),
    started_at: new Date(Date.now() - 55_000).toISOString(),
    finished_at: null,
    heartbeat_at: new Date(Date.now() - 50_000).toISOString(),
    exit_code: null,
    signal: null,
    reason: null,
    cancel_requested: false,
    backend: 'local',
    device_ids: ['0'],
    lease: null,
    ...patch,
  };
  store.insertJob(job);
  return store.job(job.id);
}

test('P1 #10: cross-study GPU device quarantine for unreconciled/dead-worker live or unresolved children vs confirmed dead child', async t => {
  const { grantsDir, store } = makeProject(t);
  const studyA = createDefaultAutonomousStudy(store, 'Study A');
  const studyB = createDefaultAutonomousStudy(store, 'Study B');
  approveAutonomousStudy(store, studyA.id, undefined, { grantStoreDir: grantsDir });
  approveAutonomousStudy(store, studyB.id, undefined, { grantStoreDir: grantsDir });

  // Case 1: Study A has an unreconciled job on GPU 0 with unresolved child (child: null).
  const runA1 = prepareAutonomousRun(store, studyA.id, { name: 'a-unresolved', seed: 1 }, { grantStoreDir: grantsDir });
  const jobA1 = seedJob(store, runA1.id, {
    id: 'job-a-unresolved',
    status: 'unreconciled',
    worker: DEAD_WORKER,
    child: null,
    device_ids: ['0'],
  });
  assert.equal(resolveJobDeviceOwnership(jobA1), 'quarantined_unresolved_child');
  assert.equal(isJobQuarantiningDevices(jobA1), true);

  // Study B on a 2-GPU host sees GPU 0 quarantined, GPU 1 free and allocatable.
  const poolB2 = getSlotPoolStatus(store, studyB.id, { availableGpuIds: ['0', '1'] });
  assert.deepEqual(poolB2.quarantined_device_ids, ['0']);
  assert.deepEqual(poolB2.free_device_ids, ['1']);
  assert.equal(poolB2.free_slots, 1);
  assert.throws(
    () => allocateSlotForRun(store, store.study(studyB.id), { requestedDeviceIds: ['0'], availableGpuIds: ['0', '1'] }),
    /quarantined/i,
  );
  const allocB = allocateSlotForRun(store, store.study(studyB.id), { availableGpuIds: ['0', '1'] });
  assert.deepEqual(allocB.device_ids, ['1']);

  // On a 1-GPU host (only GPU 0), Study B sees 0 free slots and cannot allocate.
  const poolB1 = getSlotPoolStatus(store, studyB.id, { availableGpuIds: ['0'] });
  assert.deepEqual(poolB1.free_device_ids, []);
  assert.equal(poolB1.free_slots, 0);
  assert.throws(
    () => allocateSlotForRun(store, store.study(studyB.id), { availableGpuIds: ['0'] }),
    /No free execution slot/i,
  );

  // Terminal job with started_at and missing child identity stays quarantined (H1);
  // clearing with a confirmed-dead child identity releases the device cleanly.
  jobA1.status = 'terminated';
  jobA1.finished_at = now();
  store.putJob(jobA1);
  assert.equal(resolveJobDeviceOwnership(store.job(jobA1.id)), 'quarantined_unresolved_child');
  jobA1.child = DEAD_WORKER;
  store.putJob(jobA1);
  assert.equal(resolveJobDeviceOwnership(store.job(jobA1.id)), 'released_terminal');

  const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    detached: true,
    stdio: 'ignore',
  });
  t.after(() => {
    try {
      if (orphan.pid) process.kill(-orphan.pid, 'SIGKILL');
    } catch {
      /* Already exited. */
    }
  });
  assert.ok(orphan.pid);
  const childId = identity(orphan.pid);
  assert.ok(childId && alive(childId));

  const runA2 = prepareAutonomousRun(store, studyA.id, { name: 'a-live-orphan', seed: 2 }, { grantStoreDir: grantsDir });
  const jobA2 = seedJob(store, runA2.id, {
    id: 'job-a-live-orphan',
    status: 'running',
    worker: DEAD_WORKER,
    child: childId,
    device_ids: ['0'],
  });
  assert.equal(resolveJobDeviceOwnership(jobA2), 'quarantined_live_child');
  const poolLive = getSlotPoolStatus(store, studyB.id, { availableGpuIds: ['0', '1'] });
  assert.deepEqual(poolLive.quarantined_device_ids, ['0']);
  assert.deepEqual(poolLive.free_device_ids, ['1']);
  assert.equal(poolLive.free_slots, 1);

  // Even after reconcile() transitions jobA2 to 'unreconciled', GPU 0 stays quarantined while child lives.
  reconcile(store);
  assert.equal(store.job(jobA2.id).status, 'unreconciled');
  const poolAfterReconcile = getSlotPoolStatus(store, studyB.id, { availableGpuIds: ['0', '1'] });
  assert.deepEqual(poolAfterReconcile.quarantined_device_ids, ['0']);
  assert.deepEqual(poolAfterReconcile.free_device_ids, ['1']);

  // Case 3: Confirmed dead child releases GPU 0 for Study B while Study A remains blocked on unreconciled outcome.
  const exited = new Promise<void>(resolve => orphan.once('exit', () => resolve()));
  process.kill(-orphan.pid, 'SIGKILL');
  await exited;
  assert.equal(alive(childId), false);
  assert.equal(resolveJobDeviceOwnership(store.job(jobA2.id)), 'released_child_exited');

  const poolAfterExit = getSlotPoolStatus(store, studyB.id, { availableGpuIds: ['0', '1'] });
  assert.deepEqual(poolAfterExit.quarantined_device_ids, []);
  assert.deepEqual(poolAfterExit.free_device_ids, ['0', '1']);
  assert.equal(poolAfterExit.free_slots, 2);
  const allocAfterExit = allocateSlotForRun(store, store.study(studyB.id), { availableGpuIds: ['0', '1'] });
  assert.deepEqual(allocAfterExit.device_ids, ['0']);

  // Study A itself is still blocked from further dispatch due to its unreconciled job.
  assert.throws(
    () => assertAutonomousStudyReady(store, store.study(studyA.id), { grantStoreDir: grantsDir }),
    /unreconciled/i,
  );

  // Case 4: Stale PID reuse (live PID = process.pid, wrong start ticks) is confirmed dead and releases GPU 0.
  const currentBoot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const reusedJob = store.job(jobA2.id);
  reusedJob.child = { pid: process.pid, start: '0', boot: currentBoot };
  store.putJob(reusedJob);
  assert.equal(alive(reusedJob.child), false);
  assert.equal(resolveJobDeviceOwnership(store.job(jobA2.id)), 'released_child_exited');
  assert.deepEqual(
    getSlotPoolStatus(store, studyB.id, { availableGpuIds: ['0', '1'] }).free_device_ids,
    ['0', '1'],
  );
});

test('Prep-to-launch cancellation, grant loss, revocation, and restart account for approved runs without jobs and never revive them', t => {
  const { root, grantsDir, store } = makeProject(t);
  const study = createDefaultAutonomousStudy(store, 'Prep-to-Launch Study', { max_runs: 10 });
  approveAutonomousStudy(store, study.id, undefined, { grantStoreDir: grantsDir });

  // Prepare Run 1 (approved, no job yet).
  const run1 = prepareAutonomousRun(store, study.id, { name: 'prep-cancel', seed: 1 }, { grantStoreDir: grantsDir });
  assert.equal(store.jobFor(run1.id), undefined);
  assert.deepEqual(
    getStudyAuthorityStatus(store, study.id, { grantStoreDir: grantsDir })?.prepared_run_ids,
    [run1.id],
  );
  assert.equal(studyBudgetUsage(store, study.id).runs_used, 1);

  // Explicit pre-launch cancellation transitions Run 1 to cancelled without a job, keeps budget charge,
  // and blocks launch/re-approval even after Store restart.
  const cancelled = cancelPreparedRun(store, run1.id, 'User cancelled before worker spawn');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.ingestion, 'not_available');
  assert.equal(store.events({ aggregate_id: run1.id, type: 'run.cancelled' }).length, 1);
  assert.deepEqual(
    getStudyAuthorityStatus(store, study.id, { grantStoreDir: grantsDir })?.prepared_run_ids,
    [],
  );
  assert.equal(studyBudgetUsage(store, study.id).runs_used, 1);
  assert.throws(() => launch(store, run1.id, { grantStoreDir: grantsDir }), /Approve this managed run/i);
  assert.throws(() => approve(store, run1.id), /Only unlaunched|cannot be approved|proposed/i);

  // Grant loss between preparation and launch.
  const run2 = prepareAutonomousRun(store, study.id, { name: 'prep-grant-loss', seed: 2 }, { grantStoreDir: grantsDir });
  rmSync(externalGrantFilePath(root, study.id, grantsDir), { force: true });

  // Simulate restart by opening a fresh Store instance.
  const restarted = new Store(root);
  t.after(() => restarted.close());
  assert.equal(restarted.run(run1.id).status, 'cancelled');
  const authAfterLoss = getStudyAuthorityStatus(restarted, study.id, { grantStoreDir: grantsDir });
  assert.equal(authAfterLoss?.grant_status, 'missing_external_grant');
  assert.equal(authAfterLoss?.can_dispatch_exploration, false);
  assert.deepEqual(authAfterLoss?.prepared_run_ids, [run2.id]);
  assert.throws(
    () => launch(restarted, run2.id, { grantStoreDir: grantsDir }),
    /External study grant record is missing/i,
  );
  assert.equal(restarted.jobFor(run2.id), undefined, 'failed launch on grant loss must not create a job');

  // Re-approving the study advances study.last_transition so stale pre-loss Run 2 still cannot launch!
  approveAutonomousStudy(restarted, study.id, undefined, { grantStoreDir: grantsDir });
  assert.throws(
    () => launch(restarted, run2.id, { grantStoreDir: grantsDir }),
    /workflow changed since run approval/i,
  );
  assert.equal(restarted.jobFor(run2.id), undefined);

  // Revocation between preparation and launch accounts for prepared runs & prevents checkpoint eval revival.
  const rawCkpt = join(runDirectory(restarted, run1.id), 'ckpt.bin');
  mkdirSync(runDirectory(restarted, run1.id), { recursive: true });
  writeFileSync(rawCkpt, 'checkpoint-bytes');
  const ckptRef = saveCheckpoint(restarted, run1.id, 1, rawCkpt);

  const run3 = prepareAutonomousRun(restarted, study.id, { name: 'prep-before-revoke', seed: 3 }, { grantStoreDir: grantsDir });
  const evalRun = prepareAutonomousRun(
    restarted,
    study.id,
    { name: 'prep-eval-before-revoke', job_kind: 'eval', checkpoint_ref: ckptRef, parent_run_id: run1.id },
    { grantStoreDir: grantsDir },
  );

  const revoked = revokeStudyGrant(restarted, study.id, { reason: 'Revoke before launch', grantStoreDir: grantsDir });
  assert.ok(revoked.prepared_run_ids?.includes(run3.id));
  assert.ok(revoked.prepared_run_ids?.includes(evalRun.id));
  assert.throws(() => launch(restarted, run3.id, { grantStoreDir: grantsDir }), /workflow changed|revoked/i);
  assert.throws(() => launch(restarted, evalRun.id, { grantStoreDir: grantsDir }), /workflow changed|revoked/i);

  // Checkpoint eval recovery must NOT revive an eval run prepared before revocation/transition.
  const recovery = getCheckpointEvalRecovery(restarted, restarted.study(study.id), restarted.runsForStudy(study.id));
  assert.equal(recovery.preparedEvalRunsByKey.size, 0);

  // Stopping study leaves it stopped across restart and never revives cancelled or stale runs.
  stopStudy(restarted, study.id, 'Stop study cleanly');
  const restarted2 = new Store(root);
  t.after(() => restarted2.close());
  assert.equal(restarted2.study(study.id).status, 'stopped');
  assert.equal(restarted2.run(run1.id).status, 'cancelled');
  assert.throws(() => approveAutonomousStudy(restarted2, study.id, undefined, { grantStoreDir: grantsDir }), /terminal study/i);
});

test('Interrupted approval between external grant write and ledger commit fails closed and supports explicit reconciliation', t => {
  const { root, grantsDir, store } = makeProject(t);
  const studyA = createDefaultAutonomousStudy(store, 'Interrupted Approval A');
  const preparedA = prepareStudyApproval(store, studyA.id, { sandboxCapabilities: GOOD_SANDBOX });

  // 1. Pre-commit hook failure leaves neither external grant nor ledger approval written.
  assert.throws(
    () =>
      approveAutonomousStudy(
        store,
        studyA.id,
        {
          expectedImmutableDigest: preparedA.immutableDigest,
          expectedApprovalDigest: preparedA.approvalDigest,
          expectedBaseRefSha: preparedA.baseRefSha,
        },
        {
          grantStoreDir: grantsDir,
          onBeforeCommit: () => {
            throw new Error('simulated pre-commit interruption');
          },
        },
      ),
    /simulated pre-commit interruption/,
  );
  assert.equal(existsSync(externalGrantFilePath(root, studyA.id, grantsDir)), false);
  assert.equal(
    getStudyAuthorityStatus(store, studyA.id, { grantStoreDir: grantsDir })?.grant_status,
    'unapproved',
  );

  // 2. Simulate crash/SIGKILL right after writeExternalStudyGrant before SQLite COMMIT:
  //    external grant exists on disk while ledger still has approved_at=null, grant_id=null.
  const orphanedRecord: ExternalStudyGrantRecord = {
    version: 1,
    grant_id: 'grant-orphaned-crash',
    host_id: resolveHostMachineId(),
    project_root: store.root,
    study_id: studyA.id,
    protocol_epoch: 1,
    approval_digest: preparedA.approvalDigest,
    immutable_digest: preparedA.immutableDigest,
    base_ref: studyA.base_ref!,
    base_ref_sha: preparedA.baseRefSha,
    approved_at: new Date().toISOString(),
    expires_at: null,
    revoked_at: null,
    revoked_reason: null,
    revoked_by: null,
    max_runs: studyA.config!.max_runs,
    reserved_confirmations: 0,
    max_wall_time_sec: studyA.config!.max_wall_time_sec,
    max_total_wall_time_sec: studyA.config!.max_total_wall_time_sec,
    allowed_tools: [],
    allowed_device_ids: null,
    network_isolated: true,
    isolation_mode: 'off',
    approver_channel: 'cli_dialog',
  };
  writeExternalStudyGrant(root, orphanedRecord, grantsDir);

  const verification = verifyStudyGrantAuthority(root, store.study(studyA.id), {
    expectedApprovalDigest: preparedA.approvalDigest,
    overrideDir: grantsDir,
  });
  assert.equal(verification.ok, false);
  assert.equal(verification.status, 'ledger_uncommitted');
  assert.equal(verification.external_grant_verified, false);
  assert.match(verification.reason ?? '', /ledger approval is uncommitted/i);

  const authStatus = getStudyAuthorityStatus(store, studyA.id, { grantStoreDir: grantsDir });
  assert.equal(authStatus?.grant_status, 'ledger_uncommitted');
  assert.equal(authStatus?.can_dispatch_exploration, false);
  assert.equal(authStatus?.can_dispatch_confirmation, false);
  assert.throws(
    () => assertAutonomousStudyReady(store, store.study(studyA.id), { grantStoreDir: grantsDir }),
    /ledger approval is uncommitted|not in autonomous mode/i,
  );

  // 3. Forging approved_at + deterministic approval_digest in SQLite WITHOUT the random grant_id MUST still fail closed!
  const forged = store.study(studyA.id);
  forged.mode = 'autonomous';
  forged.workflow_mode = 'autonomous';
  forged.config!.approved_at = orphanedRecord.approved_at;
  forged.config!.approval_digest = preparedA.approvalDigest;
  forged.config!.grant_id = null;
  store.put('studies', forged);
  const forgedCheck = verifyStudyGrantAuthority(root, store.study(studyA.id), {
    expectedApprovalDigest: preparedA.approvalDigest,
    overrideDir: grantsDir,
  });
  assert.equal(forgedCheck.ok, false);
  assert.equal(forgedCheck.status, 'scope_changed');
  assert.match(forgedCheck.reason ?? '', /grant_id/);

  // 4. Explicit reconciliation path A: revoking reconciles both external grant & ledger to 'revoked'.
  revokeStudyGrant(store, studyA.id, { reason: 'Reconcile orphaned crash grant', grantStoreDir: grantsDir });
  assert.equal(
    getStudyAuthorityStatus(store, studyA.id, { grantStoreDir: grantsDir })?.grant_status,
    'revoked',
  );

  // 5. Explicit reconciliation path B: fresh re-approval on a split-brain study commits a new consistent grant_id.
  const studyB = createDefaultAutonomousStudy(store, 'Interrupted Approval B');
  const preparedB = prepareStudyApproval(store, studyB.id, { sandboxCapabilities: GOOD_SANDBOX });
  writeExternalStudyGrant(
    root,
    {
      ...orphanedRecord,
      grant_id: 'grant-orphaned-b',
      study_id: studyB.id,
      approval_digest: preparedB.approvalDigest,
      immutable_digest: preparedB.immutableDigest,
      base_ref: studyB.base_ref!,
      base_ref_sha: preparedB.baseRefSha,
    },
    grantsDir,
  );
  assert.equal(
    getStudyAuthorityStatus(store, studyB.id, { grantStoreDir: grantsDir })?.grant_status,
    'ledger_uncommitted',
  );
  const reconciled = approveAutonomousStudy(store, studyB.id, undefined, { grantStoreDir: grantsDir });
  assert.notEqual(reconciled.config?.grant_id, 'grant-orphaned-b');
  const activeAuth = getStudyAuthorityStatus(store, studyB.id, { grantStoreDir: grantsDir });
  assert.equal(activeAuth?.grant_status, 'active');
  assert.equal(activeAuth?.external_grant_verified, true);
  assert.equal(activeAuth?.can_dispatch_exploration, true);
});

test('Unlock races: refuses active/unresolved workers, stale transitions, revocation mid-review, double decisions, and frozen studies', t => {
  const { root, grantsDir, store } = makeProject(t);
  const study = createDefaultAutonomousStudy(store, 'Unlock Guard Study');
  approveAutonomousStudy(store, study.id, undefined, { grantStoreDir: grantsDir });

  // Stale epoch / transition on proposeStudyUnlock is rejected.
  const patchPath = writeUnlockPatch(root);
  assert.throws(
    () => proposeStudyUnlock(store, study.id, patchPath, 'Wrong epoch', 'agent', { expectedProtocolEpoch: 99 }),
    /protocol_epoch changed/i,
  );
  assert.throws(
    () => proposeStudyUnlock(store, study.id, patchPath, 'Wrong trans', 'agent', { expectedTransitionId: 'trans-stale' }),
    /workflow transition changed/i,
  );

  // Seed an active job with live worker (current process) on this study.
  const run1 = prepareAutonomousRun(store, study.id, { name: 'active-before-unlock', seed: 1 }, { grantStoreDir: grantsDir });
  const liveWorker = identity(process.pid);
  assert.ok(liveWorker);
  const activeJob = seedJob(store, run1.id, {
    id: 'job-active-unlock',
    status: 'running',
    worker: liveWorker,
    child: null,
    heartbeat_at: now(),
    lease: { owner: 'live', expires_at: new Date(Date.now() + 60_000).toISOString() },
  });

  proposeStudyUnlock(store, study.id, patchPath, 'Fix eval while busy', 'agent');
  rmSync(patchPath, { force: true });

  // 1. Refuses applying unlock while an active job is running.
  assert.throws(
    () => approveStudyUnlock(store, study.id, undefined, { grantStoreDir: grantsDir }),
    /Wait for or stop active job/i,
  );
  assert.equal(store.study(study.id).protocol_epoch ?? 1, 1);

  // 2. Refuses applying unlock while an unresolved/unreconciled worker remains.
  activeJob.worker = DEAD_WORKER;
  activeJob.lease = null;
  store.putJob(activeJob);
  assert.throws(
    () => approveStudyUnlock(store, study.id, undefined, { grantStoreDir: grantsDir }),
    /unreconciled/i,
  );
  assert.equal(store.job(activeJob.id).status, 'unreconciled');
  assert.equal(store.study(study.id).protocol_epoch ?? 1, 1);

  // Clear job to terminal with a confirmed-dead child so we can test stale transitions & revocation races.
  const resolvedJob = store.job(activeJob.id);
  resolvedJob.status = 'exited';
  resolvedJob.child = DEAD_WORKER;
  resolvedJob.finished_at = now();
  store.putJob(resolvedJob);

  // 3. Revoking the study grant AFTER prepareStudyUnlockApproval invalidates the prepared unlock binding.
  const preparedUnlock = prepareStudyUnlockApproval(store, study.id);
  assert.equal(preparedUnlock.priorGrantRevokedAt, null);
  assert.ok(preparedUnlock.transitionId);

  revokeStudyGrant(store, study.id, { reason: 'Revoked during unlock review', grantStoreDir: grantsDir });
  assert.throws(
    () =>
      approveStudyUnlock(
        store,
        study.id,
        {
          expectedUnlockId: preparedUnlock.proposal.id,
          expectedTransitionId: preparedUnlock.transitionId,
          expectedPriorGrantRevokedAt: preparedUnlock.priorGrantRevokedAt,
        },
        { grantStoreDir: grantsDir },
      ),
    /revocation state changed|transition changed/i,
  );

  // 4. rejectStudyUnlock rejects stale transition ID, then accepts current transition, then rejects duplicate decision.
  assert.throws(
    () => rejectStudyUnlock(store, study.id, 'Stale reject', { expectedTransitionId: preparedUnlock.transitionId }),
    /workflow transition changed/i,
  );
  const currentTransitionId = store.study(study.id).last_transition?.id ?? null;
  const rejected = rejectStudyUnlock(store, study.id, 'Declined after revocation', {
    expectedUnlockId: preparedUnlock.proposal.id,
    expectedTransitionId: currentTransitionId,
  });
  assert.equal(rejected.pending_unlock, null);
  assert.throws(
    () => rejectStudyUnlock(store, study.id, 'Second reject'),
    /no pending unlock proposal/i,
  );
  assert.throws(
    () => approveStudyUnlock(store, study.id, undefined, { grantStoreDir: grantsDir }),
    /no pending unlock proposal/i,
  );

  // 5. Frozen finalists block proposeStudyUnlock, prepareStudyUnlockApproval, approveStudyUnlock, and rejectStudyUnlock.
  const frozenStudy = store.study(study.id);
  frozenStudy.finalists = {
    version: 1,
    frozen_at: now(),
    protocol_epoch: frozenStudy.protocol_epoch ?? 1,
    runs: [],
  };
  store.put('studies', frozenStudy);
  const patch2 = writeUnlockPatch(root, 'unlock2.patch');
  assert.throws(
    () => proposeStudyUnlock(store, study.id, patch2, 'After freeze', 'agent'),
    /Frozen finalist/i,
  );
  rmSync(patch2, { force: true });
  assert.throws(() => rejectStudyUnlock(store, study.id, 'After freeze'), /Frozen finalist/i);
});

test('P1 #11: settlement convergence for skipIngest (startup mismatch), pending ingestion surfacing, and normal capture race', t => {
  const { store } = makeProject(t);
  const study = createStudy(store, 'Settlement Study', 'Verify terminal settlement predicate convergence');

  // Helper to seed a terminal run + job before finalization.
  const makeTerminalRun = (name: string, opts: { skipIngest: boolean; runStatus: 'completed' | 'failed'; jobStatus: 'exited' | 'failed' }) => {
    const run = propose(store, study.id, {
      name,
      command: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
      timeout_seconds: 30,
    });
    approve(store, run.id);
    const cur = store.run(run.id);
    cur.status = opts.runStatus;
    cur.ingestion = 'pending';
    store.put('runs', cur);
    const job = seedJob(store, run.id, {
      id: `job-${run.id.slice(-8)}`,
      status: opts.jobStatus,
      worker: DEAD_WORKER,
      child: DEAD_CHILD,
      finished_at: now(),
      exit_code: opts.jobStatus === 'exited' ? 0 : 1,
      reason: opts.skipIngest ? 'Startup check mismatch on lr' : null,
      finalization: { skip_ingest: opts.skipIngest },
    });
    return { run: store.run(run.id), job };
  };

  // 1. Startup mismatch with skipIngest=true:
  //    - Before finalization (ingestion='pending'): MUST report unsettled!
  const mismatch = makeTerminalRun('startup-mismatch', {
    skipIngest: true,
    runStatus: 'failed',
    jobStatus: 'failed',
  });
  assert.equal(isRunSettled(mismatch.run, mismatch.job), false, 'pending ingestion must stay unsettled');
  assert.equal(isRunSettled(mismatch.run), false, 'pending ingestion must stay unsettled without job arg');

  //    - After finalizeWorkerRun with skipIngest=true: ingestion='not_available', no capture/capture_error,
  //      artifacts.capture_skipped event recorded, AND isRunSettled converges to TRUE!
  finalizeWorkerRun(store, mismatch.run, study, { skipIngest: true });
  const settledMismatch = store.run(mismatch.run.id);
  const settledMismatchJob = store.job(mismatch.job.id);
  assert.equal(settledMismatch.ingestion, 'not_available');
  assert.equal(settledMismatch.capture, undefined);
  assert.equal(settledMismatch.capture_error, undefined);
  assert.equal(settledMismatchJob.finalization?.ingest, 'skipped');
  assert.ok(settledMismatchJob.finalization?.completed_at);
  assert.equal(store.events({ aggregate_id: mismatch.run.id, type: 'artifacts.capture_skipped' }).length, 1);
  assert.equal(isRunSettled(settledMismatch, settledMismatchJob), true);
  assert.equal(isRunSettled(settledMismatch), true);

  // 2. Normal ingested managed run:
  //    - Before finalization (ingestion='pending'): unsettled.
  const normal = makeTerminalRun('normal-ingested', {
    skipIngest: false,
    runStatus: 'completed',
    jobStatus: 'exited',
  });
  const normalDir = runDirectory(store, normal.run.id);
  mkdirSync(normalDir, { recursive: true });
  writeFileSync(
    join(normalDir, 'metrics.json'),
    JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.91 }] }),
  );
  assert.equal(isRunSettled(normal.run, normal.job), false);

  //    - Simulated transient post-ingest race (ingestion='complete', capture not committed yet, finalization not complete):
  //      MUST still wait (unsettled)!
  const midRaceRun: Run = { ...normal.run, ingestion: 'complete', capture: undefined, capture_error: null };
  assert.equal(isRunSettled(midRaceRun, normal.job), false, 'normal ingested run must wait for capture');
  assert.equal(isRunSettled(midRaceRun), false, 'normal ingested run without job must wait for capture');

  //    - After reconcile() recovers post-exit finalization once: settles cleanly with capture!
  reconcile(store);
  const recoveredNormal = store.run(normal.run.id);
  const recoveredNormalJob = store.job(normal.job.id);
  assert.equal(recoveredNormal.ingestion, 'complete');
  assert.ok(recoveredNormal.capture);
  assert.ok(recoveredNormalJob.finalization?.completed_at);
  assert.equal(isRunSettled(recoveredNormal, recoveredNormalJob), true);
  assert.equal(isRunSettled(recoveredNormal), true);
});

test('Engine promotion parity: baseline startup-check verification and readable metrics evidence on baseline establishment', t => {
  const { store } = makeProject(t);

  // Helper to create a completed ingested run with optional startup_check & metrics.
  const makeRun = (
    studyId: string,
    opts: {
      name: string;
      seed: number;
      value: number;
      sourceDigest: string;
      startupEnabled?: boolean;
      startupStatus?: 'verified' | 'mismatch' | 'unverified' | 'error';
      metricName?: string;
      writeMetrics?: boolean;
    },
  ): Run => {
    const run = propose(store, studyId, {
      name: opts.name,
      command: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      seed: opts.seed,
      protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
      timeout_seconds: 30,
      ...(opts.startupEnabled ? { startup_check: { enabled: true } } : {}),
    });
    approve(store, run.id);
    const cur = store.run(run.id);
    cur.status = 'completed';
    cur.provenance = { ...cur.provenance!, source_digest: opts.sourceDigest };
    if (opts.startupStatus) {
      cur.startup_check_report = {
        schema_version: 1,
        status: opts.startupStatus,
        checked_at: now(),
        mismatches: opts.startupStatus === 'mismatch' ? [{ field: 'lr', expected: 0.01, observed: 0.1, message: 'lr mismatch' }] : [],
        unverified_fields: opts.startupStatus === 'unverified' ? ['lr'] : [],
      };
    }
    store.put('runs', cur);

    if (opts.writeMetrics !== false) {
      const dir = runDirectory(store, run.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'metrics.json'),
        JSON.stringify({
          schema_version: 1,
          metrics: [{ name: opts.metricName ?? 'val_acc', step: 1, value: opts.value }],
        }),
      );
      ingest(store, run.id);
    }
    return store.run(run.id);
  };

  // --- Part A: Baseline startup-check parity ---
  const studyA = createDefaultAutonomousStudy(store, 'Startup Check Parity');
  const baseMismatch = makeRun(studyA.id, {
    name: 'base-mismatch',
    seed: 1,
    value: 0.70,
    sourceDigest: 'dig-base-1',
    startupEnabled: true,
    startupStatus: 'mismatch',
  });
  const baseUnverified = makeRun(studyA.id, {
    name: 'base-unverified',
    seed: 1,
    value: 0.70,
    sourceDigest: 'dig-base-2',
    startupEnabled: true,
    startupStatus: 'unverified',
  });
  const baseVerified = makeRun(studyA.id, {
    name: 'base-verified',
    seed: 1,
    value: 0.70,
    sourceDigest: 'dig-base-3',
    startupEnabled: true,
    startupStatus: 'verified',
  });
  const candVerified = makeRun(studyA.id, {
    name: 'cand-verified',
    seed: 1,
    value: 0.90,
    sourceDigest: 'dig-cand-1',
    startupEnabled: true,
    startupStatus: 'verified',
  });

  const mismatchGate = evaluatePromotionGate(store, studyA.id, [candVerified.id], [baseMismatch.id]);
  assert.equal(mismatchGate.eligible, false);
  assert.ok(mismatchGate.reasons.some(r => r.includes(`Unverified implementation: ${baseMismatch.id}`)));

  const unverifiedGate = evaluatePromotionGate(store, studyA.id, [candVerified.id], [baseUnverified.id]);
  assert.equal(unverifiedGate.eligible, false);
  assert.ok(unverifiedGate.reasons.some(r => r.includes(`Unverified implementation: ${baseUnverified.id}`)));

  const verifiedGate = evaluatePromotionGate(store, studyA.id, [candVerified.id], [baseVerified.id]);
  assert.equal(verifiedGate.eligible, true);

  // Study-level startup_check enabled also rejects a baseline missing startup_check_report.
  const studyStrict = createDefaultAutonomousStudy(store, 'Study-Level Startup Check', {
    startup_check: { enabled: true },
  });
  const baseNoReport = makeRun(studyStrict.id, {
    name: 'base-no-report',
    seed: 1,
    value: 0.70,
    sourceDigest: 'dig-base-strict',
  });
  const candStrictVerified = makeRun(studyStrict.id, {
    name: 'cand-strict-verified',
    seed: 1,
    value: 0.90,
    sourceDigest: 'dig-cand-strict',
    startupEnabled: true,
    startupStatus: 'verified',
  });
  const strictBaseGate = evaluatePromotionGate(store, studyStrict.id, [candStrictVerified.id], [baseNoReport.id]);
  assert.equal(strictBaseGate.eligible, false);
  assert.ok(strictBaseGate.reasons.some(r => r.includes(`Unverified implementation: ${baseNoReport.id}`)));

  // --- Part B: Baseline establishment requires readable metrics evidence with finite primary metric ---
  const studyEst = createDefaultAutonomousStudy(store, 'Baseline Establishment Parity');

  // B1: Corrupted metrics evidence blob + cached summary_metrics must be rejected.
  const corruptCand = makeRun(studyEst.id, {
    name: 'corrupt-evidence',
    seed: 1,
    value: 0.88,
    sourceDigest: 'dig-est-corrupt',
  });
  assert.ok(corruptCand.metrics_evidence?.artifact);
  writeFileSync(join(store.root, corruptCand.metrics_evidence.artifact), '{corrupted-bytes');
  const corruptGate = evaluatePromotionGate(store, studyEst.id, [corruptCand.id], undefined, undefined, {
    allowBaselineEstablishment: true,
    strictAuto: true,
  });
  assert.equal(corruptGate.eligible, false);
  assert.ok(corruptGate.reasons.some(r => /metrics evidence is unreadable/i.test(r)));

  // B2: Missing metrics file with cached-only summary_metrics must be rejected.
  const cachedOnly = makeRun(studyEst.id, {
    name: 'cached-only',
    seed: 2,
    value: 0.89,
    sourceDigest: 'dig-est-cached',
    writeMetrics: false,
  });
  cachedOnly.ingestion = 'complete';
  cachedOnly.metrics_evidence = undefined;
  cachedOnly.summary_metrics = { primary_final: 0.89, primary_best: 0.89, wall_time_sec: 10 };
  store.put('runs', cachedOnly);
  const cachedOnlyGate = evaluatePromotionGate(store, studyEst.id, [cachedOnly.id], undefined, undefined, {
    allowBaselineEstablishment: true,
    strictAuto: true,
  });
  assert.equal(cachedOnlyGate.eligible, false);
  assert.ok(cachedOnlyGate.reasons.some(r => /metrics evidence is unreadable/i.test(r)));

  // B3: Readable metrics evidence missing the primary metric (only auxiliary metric) + cached summary must be rejected.
  const missingPrimary = makeRun(studyEst.id, {
    name: 'missing-primary',
    seed: 3,
    value: 0.25,
    metricName: 'train_loss',
    sourceDigest: 'dig-est-missing-primary',
  });
  missingPrimary.summary_metrics = { primary_final: 0.91, primary_best: 0.91, wall_time_sec: 10 };
  store.put('runs', missingPrimary);
  const missingPrimaryGate = evaluatePromotionGate(store, studyEst.id, [missingPrimary.id], undefined, undefined, {
    allowBaselineEstablishment: true,
    strictAuto: true,
  });
  assert.equal(missingPrimaryGate.eligible, false);
  assert.ok(missingPrimaryGate.reasons.some(r => /no readable finite primary metric/i.test(r)));

  // findPromotableCandidates must also exclude all 3 invalid candidates.
  assert.deepEqual(
    findPromotableCandidates(store, studyEst.id, undefined, { allowBaselineEstablishment: true, strictAuto: true }),
    [],
  );

  // B4: Intact readable metrics evidence establishes the baseline cleanly.
  const intactCand = makeRun(studyEst.id, {
    name: 'intact-baseline',
    seed: 4,
    value: 0.92,
    sourceDigest: 'dig-est-intact',
  });
  const intactGate = evaluatePromotionGate(store, studyEst.id, [intactCand.id], undefined, undefined, {
    allowBaselineEstablishment: true,
    strictAuto: true,
  });
  assert.equal(intactGate.eligible, true);
  assert.equal(intactGate.promotion_kind, 'baseline_establishment');
  assert.equal(intactGate.promoted_run_id, intactCand.id);
});

test('H1 / Neon #5: setpgid(0,0) grandchild keeps GPU quarantined after leader exits, and /proc failure fails closed', async t => {
  const { grantsDir, store } = makeProject(t);
  const studyA = createDefaultAutonomousStudy(store, 'Setpgid Study A');
  const studyB = createDefaultAutonomousStudy(store, 'Setpgid Study B');
  approveAutonomousStudy(store, studyA.id, undefined, { grantStoreDir: grantsDir });
  approveAutonomousStudy(store, studyB.id, undefined, { grantStoreDir: grantsDir });

  // Spawn a detached session leader that forks a grandchild which calls os.setpgid(0, 0)
  // (new process group, SAME session), prints grandchild PID, waits for stdin EOF, then exits.
  const leaderScript = [
    'import os, sys, time',
    'pid = os.fork()',
    'if pid == 0:',
    '  os.setpgid(0, 0)',
    '  time.sleep(30)',
    '  os._exit(0)',
    'for _ in range(100):',
    '  try:',
    '    if os.getpgid(pid) == pid:',
    '      break',
    '  except OSError:',
    '    pass',
    '  time.sleep(0.01)',
    'print(pid, flush=True)',
    'sys.stdin.read()',
  ].join('\n');
  const leader = spawn('python3', ['-c', leaderScript], {
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let grandchildPid: number | null = null;
  t.after(() => {
    try {
      if (grandchildPid) process.kill(grandchildPid, 'SIGKILL');
    } catch {
      /* Already exited. */
    }
    try {
      if (leader.pid) process.kill(-leader.pid, 'SIGKILL');
    } catch {
      /* Already exited. */
    }
  });
  assert.ok(leader.pid);

  grandchildPid = await new Promise<number>((resolvePid, rejectPid) => {
    let buf = '';
    const timer = setTimeout(() => rejectPid(new Error('Timed out waiting for grandchild PID')), 5000);
    leader.stdout!.on('data', chunk => {
      buf += String(chunk);
      const line = buf.split('\n')[0]?.trim();
      if (buf.includes('\n') && line && /^\d+$/.test(line)) {
        clearTimeout(timer);
        resolvePid(Number(line));
      }
    });
    leader.once('error', err => {
      clearTimeout(timer);
      rejectPid(err);
    });
  });

  const leaderId = identity(leader.pid);
  assert.ok(leaderId && alive(leaderId));
  const grandStat = readProcessStat(grandchildPid);
  assert.equal(grandStat.session, leader.pid, 'grandchild must remain in leader session');
  assert.equal(grandStat.group, grandchildPid, 'grandchild must have switched to its own process group');
  assert.notEqual(grandStat.group, leader.pid);

  // Let the session leader exit while the setpgid grandchild stays alive.
  const leaderExited = new Promise<void>(resolve => leader.once('exit', () => resolve()));
  leader.stdin!.end();
  await leaderExited;
  assert.equal(alive(leaderId), false, 'session leader must have exited');

  const runA = prepareAutonomousRun(store, studyA.id, { name: 'setpgid-orphan', seed: 1 }, { grantStoreDir: grantsDir });
  const jobA = seedJob(store, runA.id, {
    id: 'job-setpgid-orphan',
    status: 'unreconciled',
    worker: DEAD_WORKER,
    child: leaderId,
    device_ids: ['0'],
  });

  // H1: GPU 0 MUST stay quarantined while the setpgid grandchild lives in leader's session.
  assert.equal(resolveJobDeviceOwnership(jobA), 'quarantined_live_child');
  assert.equal(isJobQuarantiningDevices(jobA), true);
  const poolB = getSlotPoolStatus(store, studyB.id, { availableGpuIds: ['0', '1'] });
  assert.deepEqual(poolB.quarantined_device_ids, ['0']);
  assert.deepEqual(poolB.free_device_ids, ['1']);

  // Kill the grandchild and wait for /proc exit; GPU 0 must then release cleanly.
  process.kill(grandchildPid, 'SIGKILL');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const st = readProcessStat(grandchildPid);
      if (st.state === 'Z') break;
    } catch {
      break;
    }
    await new Promise(res => setTimeout(res, 25));
  }
  assert.equal(resolveJobDeviceOwnership(jobA), 'released_child_exited');

  // Neon #5: /proc inspection failure must fail closed to 'quarantined_unresolved_child', NEVER 'released_child_exited'.
  assert.equal(
    resolveJobDeviceOwnership(jobA, Date.now(), {
      listProcEntries: () => {
        throw Object.assign(new Error('EACCES: /proc unreadable'), { code: 'EACCES' });
      },
    }),
    'quarantined_unresolved_child',
  );
  assert.equal(
    resolveJobDeviceOwnership(jobA, Date.now(), {
      readBootId: () => null,
    }),
    'quarantined_unresolved_child',
  );
});

test('H1 re-review: terminal jobs with live setpgid grandchild stay quarantined, EACCES/EPERM stat errors fail closed, and worker-phase cleans up setpgid descendants', async t => {
  const { root, grantsDir, store } = makeProject(t);
  const studyA = createDefaultAutonomousStudy(store, 'H1 Terminal Setpgid A');
  const studyB = createDefaultAutonomousStudy(store, 'H1 Terminal Setpgid B');
  approveAutonomousStudy(store, studyA.id, undefined, { grantStoreDir: grantsDir });
  approveAutonomousStudy(store, studyB.id, undefined, { grantStoreDir: grantsDir });

  // Part A: Spawn leader that forks a setpgid(0,0) grandchild, then exits.
  const leaderScript = [
    'import os, sys, time',
    'pid = os.fork()',
    'if pid == 0:',
    '  os.setpgid(0, 0)',
    '  time.sleep(30)',
    '  os._exit(0)',
    'for _ in range(100):',
    '  try:',
    '    if os.getpgid(pid) == pid:',
    '      break',
    '  except OSError:',
    '    pass',
    '  time.sleep(0.01)',
    'print(pid, flush=True)',
    'sys.stdin.read()',
  ].join('\n');
  const leader = spawn('python3', ['-c', leaderScript], {
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let grandchildPid: number | null = null;
  t.after(() => {
    try {
      if (grandchildPid) process.kill(grandchildPid, 'SIGKILL');
    } catch {
      /* Already exited. */
    }
    try {
      if (leader.pid) process.kill(-leader.pid, 'SIGKILL');
    } catch {
      /* Already exited. */
    }
  });
  assert.ok(leader.pid);

  grandchildPid = await new Promise<number>((resolvePid, rejectPid) => {
    let buf = '';
    const timer = setTimeout(() => rejectPid(new Error('Timed out waiting for grandchild PID')), 5000);
    leader.stdout!.on('data', chunk => {
      buf += String(chunk);
      const line = buf.split('\n')[0]?.trim();
      if (buf.includes('\n') && line && /^\d+$/.test(line)) {
        clearTimeout(timer);
        resolvePid(Number(line));
      }
    });
    leader.once('error', err => {
      clearTimeout(timer);
      rejectPid(err);
    });
  });

  const leaderId = identity(leader.pid);
  assert.ok(leaderId && alive(leaderId));
  const leaderExited = new Promise<void>(resolve => leader.once('exit', () => resolve()));
  leader.stdin!.end();
  await leaderExited;
  assert.equal(alive(leaderId), false);

  // Even when job status is terminal ('exited', 'terminated', 'failed'), GPU 0 MUST stay quarantined
  // while the setpgid grandchild still lives in leader's session.
  const runA = prepareAutonomousRun(store, studyA.id, { name: 'terminal-setpgid', seed: 1 }, { grantStoreDir: grantsDir });
  const jobA = seedJob(store, runA.id, {
    id: 'job-terminal-setpgid',
    status: 'exited',
    finished_at: now(),
    exit_code: 0,
    worker: DEAD_WORKER,
    child: leaderId,
    device_ids: ['0'],
  });

  for (const terminalStatus of ['exited', 'terminated', 'failed'] as const) {
    jobA.status = terminalStatus;
    store.putJob(jobA);
    assert.equal(
      resolveJobDeviceOwnership(store.job(jobA.id)),
      'quarantined_live_child',
      `terminal ${terminalStatus} job with live setpgid grandchild must stay quarantined`,
    );
    assert.equal(isJobQuarantiningDevices(store.job(jobA.id)), true);
    const pool = getSlotPoolStatus(store, studyB.id, { availableGpuIds: ['0', '1'] });
    assert.deepEqual(pool.quarantined_device_ids, ['0']);
    assert.deepEqual(pool.free_device_ids, ['1']);
  }

  // Kill the grandchild and wait for /proc exit; terminal job must now release GPU 0.
  process.kill(grandchildPid, 'SIGKILL');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      const st = readProcessStat(grandchildPid);
      if (st.state === 'Z') break;
    } catch {
      break;
    }
    await new Promise(res => setTimeout(res, 25));
  }
  assert.equal(resolveJobDeviceOwnership(store.job(jobA.id)), 'released_terminal');

  // Part B: EACCES / EPERM while reading /proc/<pid>/stat must fail closed ('quarantined_unresolved_child'),
  // NOT silently fall through to 'released_child_exited' or 'released_terminal'.
  for (const errCode of ['EACCES', 'EPERM'] as const) {
    const restrictedProc = {
      readBootId: () => leaderId.boot,
      listProcEntries: () => [String(leaderId.pid + 1000)],
      readStat: (pid: number) => {
        if (pid === leaderId.pid) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        throw Object.assign(new Error(`${errCode}: permission denied`), { code: errCode });
      },
    };
    // Terminal job with device_ids
    jobA.status = 'exited';
    store.putJob(jobA);
    assert.equal(
      resolveJobDeviceOwnership(store.job(jobA.id), Date.now(), restrictedProc),
      'quarantined_unresolved_child',
      `terminal job with ${errCode} on /proc/<pid>/stat must fail closed`,
    );
    // Unreconciled job
    jobA.status = 'unreconciled';
    store.putJob(jobA);
    assert.equal(
      resolveJobDeviceOwnership(store.job(jobA.id), Date.now(), restrictedProc),
      'quarantined_unresolved_child',
      `unreconciled job with ${errCode} on /proc/<pid>/stat must fail closed`,
    );
  }
  jobA.status = 'exited';
  store.putJob(jobA);

  // Part C: worker-phase runPhase cleans up surviving setpgid(0,0) descendants on normal exit.
  const pidFile = join(root, 'phase-grandchild.pid');
  const spawnGrandchildScript = [
    'import os, time',
    'pid = os.fork()',
    'if pid == 0:',
    '  os.setpgid(0, 0)',
    '  time.sleep(30)',
    '  os._exit(0)',
    'for _ in range(100):',
    '  try:',
    '    if os.getpgid(pid) == pid:',
    '      break',
    '  except OSError:',
    '    pass',
    '  time.sleep(0.01)',
    `open(${JSON.stringify(pidFile)}, 'w').write(str(pid))`,
  ].join('\n');

  const phaseRun = prepareAutonomousRun(store, studyA.id, { name: 'phase-setpgid-cleanup', seed: 2 }, { grantStoreDir: grantsDir });
  const phaseJob = seedJob(store, phaseRun.id, {
    id: 'job-phase-setpgid',
    status: 'starting',
    worker: identity(process.pid),
    child: null,
    device_ids: [],
  });
  const dir = runDirectory(store, phaseRun.id);
  mkdirSync(dir, { recursive: true });
  const stdoutFd = openSync(join(dir, 'stdout.log'), 'a', 0o600);
  const stderrFd = openSync(join(dir, 'stderr.log'), 'a', 0o600);
  try {
    const res = await runPhase({
      verifyBeforeSpawn: () => {},
      store,
      jobId: phaseJob.id,
      run: phaseRun,
      study: store.study(studyA.id),
      command: ['python3', '-c', spawnGrandchildScript],
      cwd: root,
      env: process.env,
      handles: [stdoutFd, stderrFd],
      executionStart: Date.now(),
      timeoutSeconds: 30,
      isEvalPhase: false,
      phaseMetricsJsonlPath: join(dir, 'metrics.jsonl'),
      telemetry: new TelemetryCollector(),
      baselinePoints: [],
      peerCurves: [],
    });
    assert.equal(res.code, 0);
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }

  assert.equal(existsSync(pidFile), true);
  const spawnedGrandPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(spawnedGrandPid) && spawnedGrandPid > 0);
  t.after(() => {
    try {
      process.kill(spawnedGrandPid, 'SIGKILL');
    } catch {
      /* Already cleaned up by worker-phase. */
    }
  });
  // Grandchild must already have been terminated by runPhase cleanup.
  let stillAlive = false;
  try {
    const st = readProcessStat(spawnedGrandPid);
    stillAlive = st.state !== 'Z';
  } catch {
    stillAlive = false;
  }
  assert.equal(stillAlive, false, 'runPhase must terminate surviving setpgid descendants in the child session');
});

test('H2: allocateSlotForRun refuses explicit requestedDeviceIds when quarantined, leased, or availableGpuIds is empty', t => {
  const { grantsDir, store } = makeProject(t);
  const studyA = createDefaultAutonomousStudy(store, 'H2 Study A');
  const studyB = createDefaultAutonomousStudy(store, 'H2 Study B');
  approveAutonomousStudy(store, studyA.id, undefined, { grantStoreDir: grantsDir });
  approveAutonomousStudy(store, studyB.id, undefined, { grantStoreDir: grantsDir });

  // 1. No GPUs discovered (availableGpuIds: [], mode='cpu'): explicit GPU request MUST be refused.
  assert.throws(
    () => allocateSlotForRun(store, store.study(studyB.id), { requestedDeviceIds: ['0'], availableGpuIds: [] }),
    /no verified GPU devices are available/i,
  );
  // Explicit empty CPU request still succeeds in CPU mode.
  const cpuAlloc = allocateSlotForRun(store, store.study(studyB.id), { requestedDeviceIds: [], availableGpuIds: [] });
  assert.deepEqual(cpuAlloc.device_ids, []);

  // 2. Quarantined GPU 0 with availableGpuIds: [] MUST still be rejected as quarantined before mode check.
  const runA = prepareAutonomousRun(store, studyA.id, { name: 'h2-quarantined', seed: 1 }, { grantStoreDir: grantsDir });
  const jobA = seedJob(store, runA.id, {
    id: 'job-h2-quarantined',
    status: 'unreconciled',
    worker: DEAD_WORKER,
    child: null,
    device_ids: ['0'],
  });
  assert.throws(
    () => allocateSlotForRun(store, store.study(studyB.id), { requestedDeviceIds: ['0'], availableGpuIds: [] }),
    /quarantined/i,
  );

  // 3. Actively leased GPU 0 with availableGpuIds: [] MUST still be rejected as already leased before mode check.
  const liveWorker = identity(process.pid);
  assert.ok(liveWorker);
  jobA.status = 'running';
  jobA.worker = liveWorker;
  jobA.lease = { owner: 'live', expires_at: new Date(Date.now() + 60_000).toISOString() };
  store.putJob(jobA);
  assert.throws(
    () => allocateSlotForRun(store, store.study(studyB.id), { requestedDeviceIds: ['0'], availableGpuIds: [] }),
    /already leased/i,
  );
});

test('H3 / Neon #1: Daemon ApprovalBindingStore and Remote study_unlock carry prior_grant_revoked_at and transition_id TOCTOU guards', async t => {
  const prevEvaluator = getRegisteredPromotionEvaluator();
  t.after(() => registerPromotionEvaluator(prevEvaluator));
  const { ApprovalBindingStore } = await import('@mlstack/daemon/approvals');

  const { root, grantsDir, store } = makeProject(t);
  const prevGrantsEnv = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  t.after(() => {
    if (prevGrantsEnv === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsEnv;
  });

  // --- Part A: Daemon ApprovalBindingStore ---
  const daemonStudy = createDefaultAutonomousStudy(store, 'Daemon Unlock TOCTOU');
  approveAutonomousStudy(store, daemonStudy.id, undefined, { grantStoreDir: grantsDir });
  const patch1 = writeUnlockPatch(root, 'daemon-unlock.patch');
  proposeStudyUnlock(store, daemonStudy.id, patch1, 'Fix eval via daemon', 'agent');
  rmSync(patch1, { force: true });

  const approvals = new ApprovalBindingStore();
  const prepDaemonApprove = approvals.prepareUnlock(store, store.root, daemonStudy.id);
  assert.equal(prepDaemonApprove.binding.prior_grant_revoked_at, null);
  assert.ok(prepDaemonApprove.binding.transition_id);

  // Revoking the study mid-review MUST invalidate Daemon commitUnlockApproval.
  revokeStudyGrant(store, daemonStudy.id, { reason: 'Revoked mid-daemon-review', grantStoreDir: grantsDir });
  assert.throws(
    () =>
      approvals.commitUnlockApproval(store, store.root, daemonStudy.id, {
        approval_id: prepDaemonApprove.approval_id,
      }),
    /revocation state changed|transition changed/i,
  );
  assert.equal(store.study(daemonStudy.id).protocol_epoch ?? 1, 1);

  // Prepare fresh review for rejection, then stopStudy mid-review -> commitUnlockRejection MUST fail on transition_id!
  const prepDaemonReject = approvals.prepareUnlock(store, store.root, daemonStudy.id);
  assert.ok(prepDaemonReject.binding.prior_grant_revoked_at);
  stopStudy(store, daemonStudy.id, 'Stopped mid-rejection-review');
  assert.throws(
    () =>
      approvals.commitUnlockRejection(store, store.root, daemonStudy.id, {
        approval_id: prepDaemonReject.approval_id,
        reason: 'Stale rejection',
      }),
    /workflow transition changed/i,
  );
  assert.ok(store.study(daemonStudy.id).pending_unlock, 'stale rejection must leave pending unlock intact');

  // --- Part B: Remote study_unlock challenge & receipt ---
  const keyDir = mkdtempSync(join(tmpdir(), 'mlstack-r6-remote-keys-'));
  t.after(() => rmSync(keyDir, { recursive: true, force: true }));
  const keyPath = join(keyDir, 'approver.key');
  const trustStorePath = join(keyDir, 'trusted-approvers.pub');
  const kp = generateApproverKeypair({ keyPath, label: 'r6-test' });
  trustApproverPublicKey(kp.public_key_line, { trustStorePath });

  const remoteStudy = createDefaultAutonomousStudy(store, 'Remote Unlock TOCTOU');
  approveAutonomousStudy(store, remoteStudy.id, undefined, { grantStoreDir: grantsDir });
  const patch2 = writeUnlockPatch(root, 'remote-unlock.patch');
  proposeStudyUnlock(store, remoteStudy.id, patch2, 'Fix eval via remote', 'agent');
  rmSync(patch2, { force: true });

  const minted = mintRemoteApprovalChallenge(store, {
    action: 'study_unlock',
    targetId: remoteStudy.id,
  });
  assert.equal(minted.challenge.binding.expected_prior_grant_revoked_at, null);
  assert.equal(
    minted.challenge.binding.expected_transition_id,
    store.study(remoteStudy.id).last_transition?.id ?? null,
  );
  const signed = signRemoteApprovalChallenge(minted.challenge, { keyPath });

  // Revoke grant mid-review -> remote execution MUST reject on prior_grant_revoked_at / transition_id!
  revokeStudyGrant(store, remoteStudy.id, { reason: 'Revoked mid-remote-review', grantStoreDir: grantsDir });
  assert.throws(
    () => verifyAndExecuteRemoteApproval(store, signed.receipt_token, { trustStorePath }),
    /revocation state changed|transition changed/i,
  );
  assert.equal(store.study(remoteStudy.id).protocol_epoch ?? 1, 1);

  // Non-revocation transition mid-review (stopStudy) on an active study also invalidates remote unlock receipt.
  const remoteStudy2 = createDefaultAutonomousStudy(store, 'Remote Unlock Transition TOCTOU');
  approveAutonomousStudy(store, remoteStudy2.id, undefined, { grantStoreDir: grantsDir });
  const patch3 = writeUnlockPatch(root, 'remote-unlock-2.patch');
  proposeStudyUnlock(store, remoteStudy2.id, patch3, 'Fix eval via remote 2', 'agent');
  rmSync(patch3, { force: true });

  const minted2 = mintRemoteApprovalChallenge(store, {
    action: 'study_unlock',
    targetId: remoteStudy2.id,
  });
  const signed2 = signRemoteApprovalChallenge(minted2.challenge, { keyPath });
  stopStudy(store, remoteStudy2.id, 'Stopped mid-remote-review');
  assert.throws(
    () => verifyAndExecuteRemoteApproval(store, signed2.receipt_token, { trustStorePath }),
    /transition changed/i,
  );
  assert.equal(store.study(remoteStudy2.id).protocol_epoch ?? 1, 1);
});

test('H4: approveStudyUnlock refuses refreshing an invalid or scope-mismatched external grant into a newly valid grant', t => {
  const { root, grantsDir, store } = makeProject(t);

  // Case 1: External grant has mismatched grant_id / host_id.
  const studyA = createDefaultAutonomousStudy(store, 'H4 Tampered Grant ID');
  approveAutonomousStudy(store, studyA.id, undefined, { grantStoreDir: grantsDir });
  const loadedA = readExternalStudyGrant(root, studyA.id, grantsDir);
  assert.ok(loadedA.record);
  const tamperedA: ExternalStudyGrantRecord = {
    ...loadedA.record,
    grant_id: 'grant-tampered-id',
    host_id: 'other-host-id',
  };
  writeExternalStudyGrant(root, tamperedA, grantsDir);

  const preCheckA = verifyStudyGrantAuthority(root, store.study(studyA.id), {
    expectedApprovalDigest: store.study(studyA.id).config!.approval_digest!,
    overrideDir: grantsDir,
  });
  assert.equal(preCheckA.ok, false);
  assert.equal(preCheckA.status, 'scope_changed');

  const patchA = writeUnlockPatch(root, 'h4-a.patch');
  proposeStudyUnlock(store, studyA.id, patchA, 'Fix eval with mismatched grant', 'agent');
  rmSync(patchA, { force: true });

  const unlockedA = approveStudyUnlock(store, studyA.id, undefined, { grantStoreDir: grantsDir });
  assert.equal(unlockedA.new_epoch, 2);
  assert.equal(unlockedA.study.config?.approved_at, null, 'mismatched grant must not be refreshed on unlock');
  assert.equal(unlockedA.study.config?.approval_digest, null);
  assert.equal(unlockedA.study.config?.grant_id, null);

  // External grant file must NOT have been refreshed to epoch 2!
  const afterExtA = readExternalStudyGrant(root, studyA.id, grantsDir);
  assert.equal(afterExtA.record?.grant_id, 'grant-tampered-id');
  assert.equal(afterExtA.record?.protocol_epoch, 1);

  const authA = getStudyAuthorityStatus(store, studyA.id, { grantStoreDir: grantsDir });
  assert.equal(authA?.can_dispatch_exploration, false);
  assert.equal(authA?.external_grant_verified, false);
  assert.throws(
    () => prepareAutonomousRun(store, studyA.id, { name: 'blocked-after-h4-a', seed: 1 }, { grantStoreDir: grantsDir }),
    /re-approve|uncommitted|approval/i,
  );

  // Separate explicit study reapproval cleanly restores authority for epoch 2.
  approveAutonomousStudy(store, studyA.id, undefined, { grantStoreDir: grantsDir });
  const restoredA = getStudyAuthorityStatus(store, studyA.id, { grantStoreDir: grantsDir });
  assert.equal(restoredA?.grant_status, 'active');
  assert.equal(restoredA?.can_dispatch_exploration, true);

  // Case 2: External grant has mismatched scope (max_runs differs from ledger config).
  const studyB = createDefaultAutonomousStudy(store, 'H4 Mismatched Scope', { max_runs: 6 });
  approveAutonomousStudy(store, studyB.id, undefined, { grantStoreDir: grantsDir });
  const loadedB = readExternalStudyGrant(root, studyB.id, grantsDir);
  assert.ok(loadedB.record);
  writeExternalStudyGrant(root, { ...loadedB.record, max_runs: 2, base_ref_sha: '0'.repeat(40) }, grantsDir);

  const patchB = writeUnlockPatch(root, 'h4-b.patch');
  proposeStudyUnlock(store, studyB.id, patchB, 'Fix eval with mismatched scope', 'agent');
  rmSync(patchB, { force: true });

  const unlockedB = approveStudyUnlock(store, studyB.id, undefined, { grantStoreDir: grantsDir });
  assert.equal(unlockedB.new_epoch, 2);
  assert.equal(unlockedB.study.config?.approved_at, null);
  assert.equal(unlockedB.study.config?.approval_digest, null);
  assert.equal(unlockedB.study.config?.grant_id, null);
  assert.equal(readExternalStudyGrant(root, studyB.id, grantsDir).record?.protocol_epoch, 1);
  assert.throws(
    () => prepareAutonomousRun(store, studyB.id, { name: 'blocked-after-h4-b', seed: 1 }, { grantStoreDir: grantsDir }),
    /re-approve|uncommitted|approval/i,
  );

  // Case 3 (H4 re-review): external grant with empty base_ref_sha, non-hex base_ref_sha, empty base_ref,
  // or nonexistent branch MUST unconditionally fail verification with status='scope_changed' (NEVER skip!).
  const studyC = createDefaultAutonomousStudy(store, 'H4 Empty Base Binding');
  approveAutonomousStudy(store, studyC.id, undefined, { grantStoreDir: grantsDir });
  const loadedC = readExternalStudyGrant(root, studyC.id, grantsDir);
  assert.ok(loadedC.record);
  const origRecordC = loadedC.record;
  const origDigestC = store.study(studyC.id).config!.approval_digest!;

  // 3a. Empty base_ref_sha
  writeExternalStudyGrant(root, { ...origRecordC, base_ref_sha: '' }, grantsDir);
  const emptyShaCheck = verifyStudyGrantAuthority(root, store.study(studyC.id), {
    expectedApprovalDigest: origDigestC,
    overrideDir: grantsDir,
  });
  assert.equal(emptyShaCheck.ok, false);
  assert.equal(emptyShaCheck.status, 'scope_changed');
  assert.match(emptyShaCheck.reason ?? '', /base_ref_sha/);

  // 3b. Malformed (non-40-hex) base_ref_sha
  writeExternalStudyGrant(root, { ...origRecordC, base_ref_sha: 'not-a-valid-sha' }, grantsDir);
  const badShaCheck = verifyStudyGrantAuthority(root, store.study(studyC.id), {
    expectedApprovalDigest: origDigestC,
    overrideDir: grantsDir,
  });
  assert.equal(badShaCheck.ok, false);
  assert.equal(badShaCheck.status, 'scope_changed');
  assert.match(badShaCheck.reason ?? '', /base_ref_sha/);

  // 3c. Empty base_ref
  writeExternalStudyGrant(root, { ...origRecordC, base_ref: '' }, grantsDir);
  const emptyRefCheck = verifyStudyGrantAuthority(root, store.study(studyC.id), {
    expectedApprovalDigest: origDigestC,
    overrideDir: grantsDir,
  });
  assert.equal(emptyRefCheck.ok, false);
  assert.equal(emptyRefCheck.status, 'scope_changed');
  assert.match(emptyRefCheck.reason ?? '', /base_ref/);

  // 3d. Nonexistent branch on both study & external grant (must still fail because git rev-parse fails!)
  writeExternalStudyGrant(root, { ...origRecordC, base_ref: 'nonexistent-branch-h4' }, grantsDir);
  const missingBranchStudy = { ...store.study(studyC.id), base_ref: 'nonexistent-branch-h4' };
  const missingBranchCheck = verifyStudyGrantAuthority(root, missingBranchStudy, {
    expectedApprovalDigest: origDigestC,
    overrideDir: grantsDir,
  });
  assert.equal(missingBranchCheck.ok, false);
  assert.equal(missingBranchCheck.status, 'scope_changed');
  assert.match(missingBranchCheck.reason ?? '', /base_ref_sha/);

  // Restoring the valid external record restores ok=true.
  writeExternalStudyGrant(root, origRecordC, grantsDir);
  const validCheck = verifyStudyGrantAuthority(root, store.study(studyC.id), {
    expectedApprovalDigest: origDigestC,
    overrideDir: grantsDir,
  });
  assert.equal(validCheck.ok, true);
  assert.equal(validCheck.status, 'active');
});

test('Astra final H1 regression: unresolved spawned child markers stay quarantined on terminal jobs and fast-exiting leaders never clear job.child to null', async t => {
  const { grantsDir, store } = makeProject(t);
  const study = createDefaultAutonomousStudy(store, 'H1 Final Regression');
  approveAutonomousStudy(store, study.id, undefined, { grantStoreDir: grantsDir });

  // 1. Terminal GPU job with unresolved child marker stays quarantined.
  const runUnresolved = prepareAutonomousRun(store, study.id, { name: 'h1-unresolved-marker', seed: 11 }, { grantStoreDir: grantsDir });
  const jobUnresolved = seedJob(store, runUnresolved.id, {
    id: 'job-h1-unresolved-marker',
    status: 'exited',
    exit_code: 0,
    finished_at: now(),
    child: { pid: 999_999_997, start: 'unresolved', boot: 'unresolved' },
    device_ids: ['0'],
  });
  assert.equal(resolveJobDeviceOwnership(jobUnresolved), 'quarantined_unresolved_child');
  assert.equal(isJobQuarantiningDevices(jobUnresolved), true);

  // 2. Terminal GPU job with started_at set and child === null stays quarantined.
  const runMissingChild = prepareAutonomousRun(store, study.id, { name: 'h1-missing-child', seed: 12 }, { grantStoreDir: grantsDir });
  const jobMissingChild = seedJob(store, runMissingChild.id, {
    id: 'job-h1-missing-child',
    status: 'exited',
    exit_code: 0,
    started_at: now(),
    finished_at: now(),
    child: null,
    device_ids: ['1'],
  });
  assert.equal(resolveJobDeviceOwnership(jobMissingChild), 'quarantined_unresolved_child');
  assert.equal(isJobQuarantiningDevices(jobMissingChild), true);

  // 3. Real fast-exiting leader via runPhase never leaves active.child as null.
  const runFast = prepareAutonomousRun(store, study.id, { name: 'h1-fast-leader', seed: 13 }, { grantStoreDir: grantsDir });
  const runFastObj = store.run(runFast.id);
  const jobFast = seedJob(store, runFast.id, {
    id: 'job-h1-fast-leader',
    status: 'starting',
    worker: identity(process.pid),
    child: null,
    started_at: null,
    device_ids: ['2'],
  });
  const runDir = runDirectory(store, runFast.id);
  mkdirSync(runDir, { recursive: true });
  const stdoutFd = openSync(join(runDir, 'stdout.log'), 'w');
  const stderrFd = openSync(join(runDir, 'stderr.log'), 'w');
  try {
    const res = await runPhase({
      store,
      jobId: jobFast.id,
      run: runFastObj,
      study: store.study(study.id),
      command: [process.execPath, '-e', 'process.exit(0)'],
      cwd: store.root,
      env: { ...process.env },
      handles: [stdoutFd, stderrFd],
      executionStart: Date.now(),
      timeoutSeconds: 10,
      isEvalPhase: false,
      phaseMetricsJsonlPath: join(runDir, 'metrics.jsonl'),
      telemetry: new TelemetryCollector(),
      baselinePoints: [],
      peerCurves: [],
      verifyBeforeSpawn: () => {},
    });
    assert.equal(res.code, 0);
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }
  const afterFast = store.job(jobFast.id);
  assert.ok(afterFast.child, 'fast-exiting leader must persist non-null child identity (or unresolved marker)');
  assert.ok(afterFast.child.pid > 0);

  // 4. Subsequent phase (eval) MUST overwrite a prior dead train child with the new phase's identity,
  //    while an existing unresolved marker MUST remain sticky across subsequent phases.
  const stickyJob = store.job(jobFast.id);
  stickyJob.child = { pid: 999_999_996, start: 'unresolved', boot: 'unresolved' };
  store.putJob(stickyJob);
  const stdoutFd2 = openSync(join(runDir, 'stdout.log'), 'a');
  const stderrFd2 = openSync(join(runDir, 'stderr.log'), 'a');
  try {
    await runPhase({
      store,
      jobId: jobFast.id,
      run: runFastObj,
      study: store.study(study.id),
      command: [process.execPath, '-e', 'process.exit(0)'],
      cwd: store.root,
      env: { ...process.env },
      handles: [stdoutFd2, stderrFd2],
      executionStart: Date.now(),
      timeoutSeconds: 10,
      isEvalPhase: true,
      phaseMetricsJsonlPath: join(runDir, 'metrics.jsonl'),
      telemetry: new TelemetryCollector(),
      baselinePoints: [],
      peerCurves: [],
      verifyBeforeSpawn: () => {},
    });
  } finally {
    closeSync(stdoutFd2);
    closeSync(stderrFd2);
  }
  assert.equal(
    store.job(jobFast.id).child?.boot,
    'unresolved',
    'subsequent phase must never clear an existing unresolved child marker',
  );
});
