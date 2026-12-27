import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Store,
  approve,
  approveAutonomousStudy,
  createAutonomousStudy,
  createStudy,
  launch,
  now,
  prepareAutonomousRun,
  propose,
  proposeStudyUnlock,
  revokeStudyGrant,
  runDirectory,
  stopStudy,
  verifyCapture,
  type Job,
} from '@mlstack/engine';
import { finalizeWorkerRun, isRunSettled } from '@mlstack/engine/worker-finalize';
import {
  opApproveStudyUnlock,
  opCancelRun,
  opPreflight,
  opWaitRun,
  runMlctl,
} from '@mlstack/cli';

const DEAD_WORKER = { pid: 999_999_999, start: '0', boot: 'dead-boot' };
const DEAD_CHILD = { pid: 999_999_998, start: '0', boot: 'dead-boot' };

function initGit(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r6-cli@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R6 CLI'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

function makeProject(t: TestContext): { root: string; grantsDir: string; store: Store } {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-cli-ops-'));
  const grantsDir = mkdtempSync(join(tmpdir(), 'mlstack-r6-cli-grants-'));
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
    try {
      store.close();
    } catch {
      /* already closed */
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(grantsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { root, grantsDir, store };
}

function createDefaultAutonomousStudy(store: Store, title: string) {
  return createAutonomousStudy(store, {
    title,
    hypothesis: `CLI ops test for ${title}`,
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
    child: DEAD_CHILD,
    created_at: new Date(Date.now() - 60_000).toISOString(),
    started_at: new Date(Date.now() - 55_000).toISOString(),
    finished_at: now(),
    heartbeat_at: new Date(Date.now() - 50_000).toISOString(),
    exit_code: 0,
    signal: null,
    reason: null,
    cancel_requested: false,
    backend: 'local',
    device_ids: [],
    lease: null,
    ...patch,
  };
  store.insertJob(job);
  return store.job(job.id);
}

test('M1: opCancelRun routes approved jobless run through cancelPreparedRun transactionally', async t => {
  const { grantsDir, store } = makeProject(t);
  const study = createDefaultAutonomousStudy(store, 'CLI Cancel Prepared Study');
  approveAutonomousStudy(store, study.id, undefined, { grantStoreDir: grantsDir });

  // Approved run with no job yet (prepared autonomous run).
  const preparedRun = prepareAutonomousRun(store, study.id, { name: 'cli-prep-cancel', seed: 1 }, { grantStoreDir: grantsDir });
  assert.equal(preparedRun.status, 'approved');
  assert.equal(store.jobFor(preparedRun.id), undefined);

  const res = await opCancelRun(store, preparedRun.id, { reason: 'Cancelled before spawn via CLI' });
  assert.equal(res.cancelled, true);
  assert.equal(res.job, null);
  assert.equal(res.run?.status, 'cancelled');
  assert.equal(res.run?.ingestion, 'not_available');

  const reloaded = store.run(preparedRun.id);
  assert.equal(reloaded.status, 'cancelled');
  assert.equal(reloaded.ingestion, 'not_available');
  assert.equal(store.jobFor(preparedRun.id), undefined);
  assert.equal(store.events({ aggregate_id: preparedRun.id, type: 'run.cancelled' }).length, 1);
  assert.throws(() => launch(store, preparedRun.id, { grantStoreDir: grantsDir }), /Approve this managed run/i);

  // Unapproved proposed run with no job still refuses cooperative cancellation.
  const interStudy = createStudy(store, 'Interactive', 'Proposed run cancel refusal');
  const proposedRun = propose(store, interStudy.id, {
    name: 'still-proposed',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    timeout_seconds: 30,
  });
  await assert.rejects(opCancelRun(store, proposedRun.id), /No active managed job to cancel/i);
});

test('M1: opWaitRun converges with isRunSettled across ingestion-to-capture window and skip_ingest', async t => {
  const { store } = makeProject(t);
  const study = createStudy(store, 'CLI Settlement Study', 'Verify opWaitRun matches isRunSettled');

  // Case 1: Post-ingest-to-capture window (ingestion='complete', capture missing, finalization incomplete) MUST wait.
  const captureRaceRun = propose(store, study.id, {
    name: 'capture-race',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    timeout_seconds: 30,
  });
  approve(store, captureRaceRun.id);
  const raceRec = store.run(captureRaceRun.id);
  raceRec.status = 'completed';
  raceRec.ingestion = 'complete';
  raceRec.capture = undefined;
  raceRec.capture_error = null;
  store.put('runs', raceRec);
  const raceJob = seedJob(store, captureRaceRun.id, {
    id: `job-${captureRaceRun.id.slice(-8)}`,
    status: 'exited',
    exit_code: 0,
    finalization: { skip_ingest: false, ingest: 'completed' },
  });

  assert.equal(isRunSettled(store.run(captureRaceRun.id), raceJob), false);
  const unsettledWait = await opWaitRun(store, captureRaceRun.id, 0.25);
  assert.equal(unsettledWait.code, 2);
  assert.equal(unsettledWait.output.settled, false);

  // Once finalization completes, opWaitRun converges to settled=true.
  raceJob.finalization = { ...raceJob.finalization!, completed_at: now() };
  store.putJob(raceJob);
  assert.equal(isRunSettled(store.run(captureRaceRun.id), raceJob), true);
  const settledWait = await opWaitRun(store, captureRaceRun.id, 1);
  assert.equal(settledWait.code, 0);
  assert.equal(settledWait.output.settled, true);

  // Case 2: skip_ingest (startup mismatch) stays unsettled while ingestion='pending', then settles cleanly without capture.
  const mismatchRun = propose(store, study.id, {
    name: 'skip-ingest-mismatch',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    timeout_seconds: 30,
  });
  approve(store, mismatchRun.id);
  const mismatchRec = store.run(mismatchRun.id);
  mismatchRec.status = 'failed';
  mismatchRec.ingestion = 'pending';
  store.put('runs', mismatchRec);
  const mismatchJob = seedJob(store, mismatchRun.id, {
    id: `job-${mismatchRun.id.slice(-8)}`,
    status: 'failed',
    exit_code: 1,
    reason: 'Startup check mismatch',
    finalization: { skip_ingest: true },
  });
  mkdirSync(runDirectory(store, mismatchRun.id), { recursive: true });

  const preFinalizeWait = await opWaitRun(store, mismatchRun.id, 0.25);
  assert.equal(preFinalizeWait.code, 2);
  assert.equal(preFinalizeWait.output.settled, false);

  finalizeWorkerRun(store, store.run(mismatchRun.id), study, { skipIngest: true });
  const postFinalizeWait = await opWaitRun(store, mismatchRun.id, 1);
  assert.equal(postFinalizeWait.code, 0);
  assert.equal(postFinalizeWait.output.settled, true);
  assert.equal(postFinalizeWait.output.run.ingestion, 'not_available');
  assert.equal(isRunSettled(postFinalizeWait.output.run, store.job(mismatchJob.id)), true);
});

test('H3: opApproveStudyUnlock rejects mid-review grant revocation and workflow transitions', async t => {
  const { root, grantsDir, store } = makeProject(t);
  const prevGrantsEnv = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  t.after(() => {
    if (prevGrantsEnv === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsEnv;
  });

  // Case 1: Grant revoked while CLI unlock confirmation dialog is open.
  const studyA = createDefaultAutonomousStudy(store, 'CLI Unlock Revoke TOCTOU');
  approveAutonomousStudy(store, studyA.id, undefined, { grantStoreDir: grantsDir });
  const patchA = writeUnlockPatch(root, 'cli-unlock-a.patch');
  proposeStudyUnlock(store, studyA.id, patchA, 'Fix eval A', 'agent');
  rmSync(patchA, { force: true });

  await assert.rejects(
    opApproveStudyUnlock(store, studyA.id, async () => {
      revokeStudyGrant(store, studyA.id, { reason: 'Revoked while dialog open', grantStoreDir: grantsDir });
      return { outcome: 'approved' };
    }),
    /revocation state changed|transition changed/i,
  );
  assert.equal(store.study(studyA.id).protocol_epoch ?? 1, 1);
  assert.ok(store.study(studyA.id).pending_unlock);

  // Case 2: Non-revocation workflow transition (stopStudy) while CLI unlock confirmation dialog is open.
  const studyB = createDefaultAutonomousStudy(store, 'CLI Unlock Transition TOCTOU');
  approveAutonomousStudy(store, studyB.id, undefined, { grantStoreDir: grantsDir });
  const patchB = writeUnlockPatch(root, 'cli-unlock-b.patch');
  proposeStudyUnlock(store, studyB.id, patchB, 'Fix eval B', 'agent');
  rmSync(patchB, { force: true });

  await assert.rejects(
    opApproveStudyUnlock(store, studyB.id, async () => {
      stopStudy(store, studyB.id, 'Stopped while dialog open');
      return { outcome: 'approved' };
    }),
    /transition changed/i,
  );
  assert.equal(store.study(studyB.id).protocol_epoch ?? 1, 1);
  assert.ok(store.study(studyB.id).pending_unlock);
});

test('M2: opPreflight leaves closed ledger without -wal/-shm and rejects --propose-calibration without --study', t => {
  const { root, store } = makeProject(t);
  const study = createStudy(store, 'Preflight Snapshot Study', 'Ensure preflight stays sidecar-free');
  const dbPath = store.dbPath;
  store.close();

  // Confirm closed ledger has no WAL/SHM sidecars before preflight.
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);

  const report = opPreflight(root, { studyId: study.id, availableGpuIds: [] });
  assert.ok(report);
  assert.equal(existsSync(`${dbPath}-wal`), false, 'opPreflight must not create ledger.db-wal on closed ledger');
  assert.equal(existsSync(`${dbPath}-shm`), false, 'opPreflight must not create ledger.db-shm on closed ledger');

  assert.throws(
    () => opPreflight(root, { proposeCalibration: true }),
    /--propose-calibration requires --study/i,
  );
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);
});

test('H3 re-review: CLI study reject-unlock rejects workflow transition occurring during confirmation dialog', async t => {
  const { root, grantsDir, store } = makeProject(t);
  const prevGrantsEnv = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  t.after(() => {
    if (prevGrantsEnv === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsEnv;
  });

  // Case 1: Study workflow transitions (stopStudy) while CLI reject-unlock dialog is open -> must fail!
  const studyA = createDefaultAutonomousStudy(store, 'CLI Reject-Unlock Transition TOCTOU');
  approveAutonomousStudy(store, studyA.id, undefined, { grantStoreDir: grantsDir });
  const patchA = writeUnlockPatch(root, 'cli-reject-unlock-a.patch');
  proposeStudyUnlock(store, studyA.id, patchA, 'Fix eval reject A', 'agent');
  rmSync(patchA, { force: true });

  await assert.rejects(
    runMlctl(
      ['study', 'reject-unlock', studyA.id, '--project', root, '--dialog', '--reason', 'Stale rejection'],
      {
        dialogRunner: async () => {
          stopStudy(store, studyA.id, 'Stopped while reject-unlock dialog open');
          return { outcome: 'approved' };
        },
      },
    ),
    /workflow transition changed/i,
  );
  assert.ok(store.study(studyA.id).pending_unlock, 'failed reject-unlock must leave pending unlock intact');

  // Case 2: Grant revoked while CLI reject-unlock dialog is open -> must also fail on transition conflict!
  const studyB = createDefaultAutonomousStudy(store, 'CLI Reject-Unlock Revoke TOCTOU');
  approveAutonomousStudy(store, studyB.id, undefined, { grantStoreDir: grantsDir });
  const patchB = writeUnlockPatch(root, 'cli-reject-unlock-b.patch');
  proposeStudyUnlock(store, studyB.id, patchB, 'Fix eval reject B', 'agent');
  rmSync(patchB, { force: true });

  await assert.rejects(
    runMlctl(
      ['study', 'reject-unlock', studyB.id, '--project', root, '--dialog', '--reason', 'Stale rejection B'],
      {
        dialogRunner: async () => {
          revokeStudyGrant(store, studyB.id, { reason: 'Revoked while reject-unlock dialog open', grantStoreDir: grantsDir });
          return { outcome: 'approved' };
        },
      },
    ),
    /workflow transition changed/i,
  );
  assert.ok(store.study(studyB.id).pending_unlock);

  // Case 3: Fresh CLI reject-unlock with no concurrent transition succeeds cleanly.
  const res = await runMlctl(
    ['study', 'reject-unlock', studyB.id, '--project', root, '--dialog', '--reason', 'Fresh rejection B'],
    {
      dialogRunner: async () => ({ outcome: 'approved' }),
    },
  );
  assert.equal(res.code, 0);
  assert.equal(store.study(studyB.id).pending_unlock, null);
});

test('CLI preflight keeps proposals separate from approval and requires captured checkpoints for estimates', async t => {
  const { root, store } = makeProject(t);
  const previousGpu = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = 'none';
  t.after(() => {
    if (previousGpu === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = previousGpu;
  });
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, 'data', 'sample.txt'), 'sample');
  writeFileSync(join(root, 'train.mjs'), `
    import { writeFileSync } from 'node:fs';
    if (process.env.MLSTACK_STARTUP_CHECK === '1') {
      writeFileSync(process.env.MLSTACK_STARTUP_REPORT_PATH, JSON.stringify({
        schema_version: 1, model: { arch: 'tiny' }, optimizer: { name: 'sgd' },
        scheduler: { name: 'constant' }, parameters: { lr: 0.01 }
      }));
    } else {
      writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'val_loss', step: 1, value: 0.4 }) + '\\n');
      writeFileSync('calibration.bin', 'fixture');
    }
  `);
  const study = createStudy(store, 'CLI calibration', 'Verify measured inputs');
  const cli = (...args: string[]) => runMlctl([...args, '--project', root, '--json']);
  const preview = await cli('preflight', '--study', study.id);
  assert.equal((preview.output as { read_only: boolean }).read_only, true);
  assert.equal(store.runsForStudy(study.id).length, 0);

  await assert.rejects(
    cli('preflight', '--study', study.id, '--propose-calibration', '--calibration-run', 'previous'),
    /cannot be combined/,
  );
  assert.equal(store.runsForStudy(study.id).length, 0);
  const result = await cli('preflight', '--study', study.id, '--propose-calibration', '--timeout', '20');
  const proposal = result.output as ReturnType<typeof opPreflight>;
  assert.ok('proposed_calibration' in proposal);
  assert.equal(proposal.read_only, false);
  assert.equal(proposal.safety.ledger_mutated, true);
  assert.equal(proposal.safety.code_executed, false);
  const id = proposal.proposed_calibration.run.id;
  assert.equal(store.run(id).spec.timeout_seconds, 20);
  assert.equal(store.run(id).approved_at, null);
  assert.equal(store.jobFor(id), undefined);
  assert.equal(existsSync(join(root, 'calibration.bin')), false);

  await runMlctl(['run', 'approve', id, '--project', root, '--dialog', '--launch'], {
    dialogRunner: async () => ({ outcome: 'approved' }),
  });
  assert.equal((await opWaitRun(store, id, 15)).code, 0);
  const inspect = async () => (await cli('preflight', '--calibration-run', id)).output as ReturnType<typeof opPreflight>;
  const missing = await inspect();
  assert.equal(missing.budget?.study_id, study.id);
  assert.equal(missing.calibration_evaluation?.separately_approved, true);
  assert.equal(missing.resource_estimate.calibrated, false);
  assert.equal(missing.calibration_evaluation?.calibrated_estimate, null);
  assert.equal(missing.status, 'blocked');

  await cli('checkpoint', 'save', id, '--step', '1', '--file', 'calibration.bin');
  const stale = await inspect();
  assert.equal(stale.calibration_evaluation?.checkpoint_capture.in_capture_manifest, false);
  assert.equal(stale.resource_estimate.calibrated, false);
  assert.ok(stale.next_steps.some(step => step.includes(`mlctl checkpoint capture ${id}`)));
  const original = verifyCapture(store, store.run(id));
  writeFileSync(join(runDirectory(store, id), 'stdout.log'), 'added after capture');
  const registered = store.run(id);
  const ref = registered.checkpoints![0]!;
  const mismatched = { ...registered, checkpoints: [{ ...ref, run_id: 'other-run' }] };
  store.put('runs', mismatched);
  await assert.rejects(cli('checkpoint', 'capture', id), /checkpoint integrity/i);
  assert.deepEqual(store.run(id).capture, registered.capture);
  store.put('runs', registered);
  await cli('checkpoint', 'capture', id);
  const captured = verifyCapture(store, store.run(id));
  assert.deepEqual(captured.files.filter(f => f.role !== 'checkpoint'), original.files);
  const eventSeq = store.latestEventSeq();
  await cli('checkpoint', 'capture', id);
  const verified = await inspect();
  assert.equal(store.latestEventSeq(), eventSeq);
  assert.equal(verified.calibration_evaluation?.checkpoint_capture.in_capture_manifest, true);
  assert.equal(verified.calibration_evaluation?.metrics.primary_final, 0.4);
  assert.equal(verified.resource_estimate.calibration_run_id, id);
  assert.equal(verified.resource_estimate.calibrated, true);
});

test('preflight checks the requested inputs even when other data and evaluators exist', async t => {
  const { root, store } = makeProject(t);
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, 'data', 'available.csv'), 'x\n1\n');
  writeFileSync(join(root, 'score.mjs'), 'export const metric = "val_loss";');
  const study = createStudy(store, 'Explicit inputs', 'Do not silently substitute files');
  const args = ['preflight', '--project', root, '--study', study.id, '--json'];
  const missing = [...args, '--dataset', 'data/missing.csv', '--evaluation', 'missing.mjs'];
  const report = (await runMlctl(missing)).output as ReturnType<typeof opPreflight>;
  assert.equal(report.data_access.status, 'fail');
  assert.equal(report.evaluator_integrity.status, 'fail');
  assert.equal(report.calibration_draft.available, false);
  await assert.rejects(runMlctl([...missing, '--propose-calibration']), /dataset|evaluator/i);
  assert.equal(store.runsForStudy(study.id).length, 0);

  const valid = await runMlctl([...args, '--dataset', 'data/available.csv', '--evaluation', 'score.mjs', '--propose-calibration']);
  const proposal = valid.output as ReturnType<typeof opPreflight>;
  assert.ok('proposed_calibration' in proposal);
  assert.deepEqual(proposal.proposed_calibration.run.spec.protocol, {
    dataset: 'data/available.csv', split: 'val', evaluation: 'score.mjs',
  });
});
