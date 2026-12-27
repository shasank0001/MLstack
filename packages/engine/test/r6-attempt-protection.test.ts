import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
  getCheckpointEvalRecovery,
  getSlotPoolStatus,
  getStudyAuthorityStatus,
  identity,
  ingest,
  isJobQuarantiningDevices,
  launch,
  now,
  prepareAutonomousRun,
  prepareStudyApproval,
  prepareStudyUnlockApproval,
  propose,
  proposeStudyUnlock,
  reconcile,
  rejectStudyUnlock,
  resolveHostMachineId,
  resolveJobDeviceOwnership,
  revokeStudyGrant,
  runDirectory,
  saveCheckpoint,
  stopStudy,
  studyBudgetUsage,
  verifyStudyGrantAuthority,
  writeExternalStudyGrant,
  type ExternalStudyGrantRecord,
  type Job,
  type Run,
  type SandboxCapabilities,
} from '@mlstack/engine';
import { finalizeWorkerRun, isRunSettled } from '@mlstack/engine/worker-finalize';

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

  // Mark jobA1 terminal to clear Case 1 and test Case 2: dead worker + REAL live orphan child.
  jobA1.status = 'terminated';
  jobA1.finished_at = now();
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

  // Clear job to terminal so we can test stale transitions & revocation races.
  const resolvedJob = store.job(activeJob.id);
  resolvedJob.status = 'exited';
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
