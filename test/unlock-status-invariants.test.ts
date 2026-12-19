import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  adoptBaselineRun,
  approveAutonomousStudy,
  approveStudyUnlock,
  assertAutonomousStudyReady,
  completeStudy,
  consumeSteeringNotes,
  createAutonomousStudy,
  evaluateStudyReadiness,
  ingest,
  launch,
  pauseStudy,
  prepareAutonomousRun,
  prepareStudyApproval,
  prepareStudyUnlockApproval,
  proposeStudyUnlock,
  rejectStudyUnlock,
  resumeStudy,
  runDirectory,
  steerStudy,
  stopStudy,
  Store,
} from '@mlstack/engine';
import {
  buildStudyStatePacket,
  formatUnlockReviewPrompt,
  runAutoModeStudy,
  type AgentAdapter,
} from '@mlstack/autonomy';
import { createDaemonServer } from '@mlstack/daemon';

function initGitRepo(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack Test'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

function makeAutonomousRepo(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(root, '.gitignore'), '.mlstack/\nresults/\n');
  writeFileSync(
    join(root, 'train.mjs'),
    [
      "import { writeFileSync, mkdirSync } from 'node:fs';",
      "import { dirname } from 'node:path';",
      'const out = process.env.MLSTACK_METRICS_PATH;',
      'mkdirSync(dirname(out), { recursive: true });',
      "writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.75 }] }));",
    ].join('\n') + '\n',
  );
  writeFileSync(join(root, 'eval.mjs'), '// immutable eval v1\n');
  initGitRepo(root);
  return root;
}

function setupApprovedStudyWithBaseline(store: Store) {
  const study = createAutonomousStudy(store, {
    title: 'Unlock Invariant Study',
    hypothesis: 'Guard pending_unlock across pause/stop/resume',
    command_template: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
    immutable_paths: ['eval.mjs'],
    mutable_paths: ['train.mjs'],
    allowed_output_paths: ['results'],
    max_runs: 5,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 150,
  });
  approveAutonomousStudy(store, study.id);

  // Establish a verified completed baseline run so readiness passes before unlock proposal.
  const baseRun = prepareAutonomousRun(store, study.id, {
    name: 'verified-baseline',
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
    split_digest: 'a'.repeat(64),
    seed: 1,
  });
  const dir = runDirectory(store, baseRun.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'metrics.jsonl'), JSON.stringify({ name: 'val_acc', value: 0.75, step: 1 }) + '\n');
  baseRun.status = 'completed';
  store.put('runs', baseRun);
  ingest(store, baseRun.id);
  adoptBaselineRun(store, study.id, baseRun.id);
  return { study: store.study(study.id), baseRun };
}

function makeUnlockPatch(root: string, filename: string, oldLine: string, newLine: string): string {
  const patchPath = join(root, filename);
  writeFileSync(
    patchPath,
    [
      'diff --git a/eval.mjs b/eval.mjs',
      '--- a/eval.mjs',
      '+++ b/eval.mjs',
      '@@ -1 +1 @@',
      `-${oldLine}`,
      `+${newLine}`,
      '',
    ].join('\n'),
  );
  return patchPath;
}

function makePendingUnlock(t: TestContext) {
  const root = makeAutonomousRepo('mlstack-unlock-');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = new Store(root);
  t.after(() => store.close());
  const { study, baseRun } = setupApprovedStudyWithBaseline(store);
  assert.equal(evaluateStudyReadiness(store, study.id).can_start_auto_mode, true);
  const preparedRun = prepareAutonomousRun(store, study.id, {
    name: 'pre-unlock-run',
    parent_run_id: baseRun.id,
    seed: 2,
  });
  steerStudy(store, study.id, 'Focus on regularization', 'user');
  const patch = makeUnlockPatch(root, 'unlock.patch', '// immutable eval v1', '// immutable eval v2');
  const proposed = proposeStudyUnlock(store, study.id, patch, 'Fix evaluator', 'agent');
  assert.equal(proposed.status, 'paused_awaiting_approval');
  assert.ok(proposed.pending_unlock);
  return { root, store, study, baseRun, patch, preparedRun, unlockId: proposed.pending_unlock.id };
}

test('a pending unlock survives stop and can still be reviewed and decided', t => {
  const { store, study, patch, unlockId } = makePendingUnlock(t);
  for (const status of ['paused_awaiting_approval', 'stopped'] as const) {
    if (status === 'stopped') stopStudy(store, study.id);
    for (const transition of [pauseStudy, completeStudy, resumeStudy]) {
      assert.throws(() => transition(store, study.id), /paused awaiting unlock approval/i);
    }
    const current = store.study(study.id);
    assert.equal(current.status, status);
    assert.equal(current.pending_unlock?.id, unlockId);
  }

  assert.match(formatUnlockReviewPrompt(store, store.study(study.id)), /Fix evaluator/);
  assert.equal(prepareStudyUnlockApproval(store, study.id).proposal.id, unlockId);
  const rejected = rejectStudyUnlock(store, study.id, 'Keep the current evaluator');
  assert.equal(rejected.pending_unlock, null);
  assert.equal(rejected.status, 'stopped');
  assert.equal(resumeStudy(store, study.id).status, 'active');

  proposeStudyUnlock(store, study.id, patch, 'Revised decision', 'agent');
  stopStudy(store, study.id);
  const approved = approveStudyUnlock(store, study.id);
  assert.equal(approved.new_epoch, 2);
  assert.equal(approved.study.pending_unlock, null);
  assert.equal(approved.study.status, 'stopped');
});

test('an active ledger row with a pending unlock still blocks execution', async t => {
  const { store, study, baseRun, patch, preparedRun } = makePendingUnlock(t);
  const inconsistent = store.study(study.id);
  inconsistent.status = 'active';
  store.put('studies', inconsistent);

  const readiness = evaluateStudyReadiness(store, study.id);
  assert.equal(readiness.can_start_auto_mode, false);
  assert.equal(readiness.checks.find(c => c.id === 'study_status')?.status, 'fail');
  const blockedActions = [
    () => assertAutonomousStudyReady(store, inconsistent),
    () => prepareAutonomousRun(store, study.id, { name: 'blocked-run', seed: 3 }),
    () => launch(store, preparedRun.id),
    () => adoptBaselineRun(store, study.id, baseRun.id),
    () => prepareStudyApproval(store, study.id),
    () => approveAutonomousStudy(store, study.id),
  ];
  for (const act of blockedActions) {
    assert.throws(act, /paused awaiting unlock approval/i);
  }
  assert.throws(() => proposeStudyUnlock(store, study.id, patch, 'Duplicate'), /already has a pending unlock/i);
  assert.deepEqual(consumeSteeringNotes(store, study.id), []);

  const packet = buildStudyStatePacket(store, study.id);
  assert.equal(packet.can_continue, false);
  assert.equal(packet.next_action, 'paused_awaiting_unlock');
  const adapter: AgentAdapter = {
    name: 'should-not-run',
    async runTurn() {
      assert.fail('auto mode must wait for the unlock decision');
    },
  };
  const result = await runAutoModeStudy(store, study.id, adapter, { maxTurns: 1 });
  assert.equal(result.turns_executed, 0);
  assert.deepEqual(result.dispatched_runs, []);
  assert.equal(result.stopped_reason, 'paused_awaiting_unlock');
});

test('remote and coordinator study controls preserve a pending unlock', async t => {
  const { root, study, unlockId } = makePendingUnlock(t);
  const previousStateHome = process.env.XDG_STATE_HOME;
  const stateRoot = mkdtempSync(join(tmpdir(), 'mlstack-unlock-state-'));
  process.env.XDG_STATE_HOME = stateRoot;
  t.after(() => {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousStateHome;
    rmSync(stateRoot, { recursive: true, force: true });
  });
  const adminToken = randomBytes(24).toString('hex');
  const remoteToken = randomBytes(24).toString('hex');
  const coordinatorToken = randomBytes(24).toString('hex');
  const handle = await createDaemonServer({
    projectRoot: root,
    port: 0,
    host: '127.0.0.1',
    mockAcp: true,
    adminToken,
    remoteMonitorTokens: [remoteToken],
    coordinatorToken,
    browserLocal: false,
    publishRuntimeFile: false,
  });
  const post = (action: string, token: string, body: Record<string, unknown> = {}) =>
    fetch(`${handle.url}/api/studies/${study.id}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

  try {
    for (const token of [remoteToken, coordinatorToken]) {
      assert.equal((await post('approve-unlock/prepare', token)).status, 403);
      for (const action of ['pause', 'resume']) {
        const result = await post(action, token);
        assert.equal(result.status, 400);
        assert.match((await result.json()).error, /paused awaiting unlock approval/i);
      }
    }
    assert.equal((await post('auto-mode/start', coordinatorToken)).status, 400);

    const stop = await post('stop', remoteToken);
    assert.equal(stop.status, 200);
    const stopped = (await stop.json()).study;
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.pending_unlock.id, unlockId);
    for (const token of [remoteToken, coordinatorToken]) {
      const result = await post('resume', token);
      assert.equal(result.status, 400);
      assert.match((await result.json()).error, /paused awaiting unlock approval/i);
    }
    const start = await post('auto-mode/start', coordinatorToken);
    assert.equal(start.status, 400);
    assert.match((await start.json()).error, /resolve the pending unlock/i);

    const prepare = await post('approve-unlock/prepare', adminToken);
    assert.equal(prepare.status, 200);
    const { approval_id } = await prepare.json();
    assert.ok(approval_id);
    const reject = await post('reject-unlock', adminToken, { confirmed: true, approval_id });
    assert.equal(reject.status, 200);
    const rejected = (await reject.json()).study;
    assert.equal(rejected.pending_unlock, null);
    assert.equal(rejected.status, 'stopped');
    assert.equal((await post('resume', adminToken)).status, 200);
  } finally {
    await handle.close();
  }
});
