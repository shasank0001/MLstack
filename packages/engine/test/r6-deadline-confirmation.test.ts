import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Store,
  approveAutonomousStudy,
  createAutonomousStudy,
  ensureStudyElapsedClockStarted,
  evaluatePromotionGate,
  getStudyAuthorityStatus,
  launch,
  prepareAutonomousRun,
  prepareStudyApproval,
  studyConfirmationSeedProgress,
  studyElapsedStatus,
  validateAutonomousStudyConfig,
  type CreateAutonomousStudyInput,
} from '@mlstack/engine';
import { isRunSettled } from '@mlstack/engine/worker-finalize';

function initGit(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r6-deadline@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R6 Deadline Test'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

function makeProject(t: TestContext): { root: string; grantsDir: string; store: Store } {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-deadline-'));
  const grantsDir = mkdtempSync(join(tmpdir(), 'mlstack-r6-deadline-grants-'));
  const prevGrantsDir = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(
    join(root, 'train.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      'const out = process.env.MLSTACK_METRICS_JSONL_PATH;',
      'const seed = Number(process.env.MLSTACK_SEED || 0);',
      "if (out) writeFileSync(out, JSON.stringify({ name: 'val_acc', value: 0.8 + (seed % 10) * 0.001, step: 1 }) + '\\n');",
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(root, 'eval.mjs'),
    [
      '// immutable evaluator',
      "import { writeFileSync } from 'node:fs';",
      'const out = process.env.MLSTACK_METRICS_JSONL_PATH;',
      'const seed = Number(process.env.MLSTACK_SEED || 0);',
      "if (out) writeFileSync(out, JSON.stringify({ name: 'val_acc', value: 0.8 + (seed % 10) * 0.001, step: 1 }) + '\\n');",
      '',
    ].join('\n'),
  );
  initGit(root);
  const store = new Store(root);
  writeFileSync(join(store.state, 'sinks.json'), JSON.stringify({ sinks: [] }));
  t.after(() => {
    if (prevGrantsDir === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsDir;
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

function baseStudyInput(overrides: Partial<CreateAutonomousStudyInput> = {}): CreateAutonomousStudyInput {
  return {
    title: 'Deadline & Confirmation Study',
    hypothesis: 'Elapsed wall-clock deadlines and paired confirmation seeds survive restarts',
    command_template: [process.execPath, 'train.mjs'],
    eval_command_template: [process.execPath, 'eval.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-r6-v2', split: 'val_5k', evaluation: 'top1' },
    immutable_paths: ['eval.mjs'],
    mutable_paths: ['train.mjs'],
    max_runs: 11,
    reserved_confirmations: 5,
    confirmation_seeds: [201, 202, 203, 204, 205],
    promote_after_seeds: 5,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 900,
    max_elapsed_sec: 600,
    sandbox: { mode: 'off' },
    ...overrides,
  };
}

async function waitForSettled(store: Store, runId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = store.run(runId);
    const job = store.jobFor(runId) ?? null;
    if (isRunSettled(run, job)) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for run ${runId} to settle`);
}

test('validateAutonomousStudyConfig validates max_elapsed_sec and confirmation_seeds invariants', () => {
  const valid = validateAutonomousStudyConfig(baseStudyInput());
  assert.equal(valid.max_elapsed_sec, 600);
  assert.deepEqual(valid.confirmation_seeds, [201, 202, 203, 204, 205]);

  assert.throws(
    () => validateAutonomousStudyConfig(baseStudyInput({ max_elapsed_sec: 10 })),
    /max_elapsed_sec must be an integer >= max_wall_time_sec/,
  );
  assert.throws(
    () => validateAutonomousStudyConfig(baseStudyInput({ confirmation_seeds: [201, 201, 203, 204, 205] })),
    /duplicate seeds/,
  );
  assert.throws(
    () => validateAutonomousStudyConfig(baseStudyInput({ confirmation_seeds: [201, 202, 203] })),
    /must equal reserved_confirmations/,
  );
});

test('elapsed wall-clock deadline persists across store restarts and blocks late launches', t => {
  const { root, grantsDir, store } = makeProject(t);
  const study = createAutonomousStudy(store, baseStudyInput());
  const prep = prepareStudyApproval(store, study.id);
  const t0 = Date.parse('2027-01-01T10:00:00.000Z');
  approveAutonomousStudy(
    store,
    study.id,
    { expectedApprovalDigest: prep.approvalDigest, expectedImmutableDigest: prep.immutableDigest },
    { nowMs: t0, grantStoreDir: grantsDir },
  );

  const started = ensureStudyElapsedClockStarted(store, study.id, t0);
  assert.equal(started.elapsed_started_at, '2027-01-01T10:00:00.000Z');
  assert.equal(started.elapsed_deadline_at, '2027-01-01T10:10:00.000Z');

  // Simulate restart: close and reopen SQLite Store, then re-invoke clock starter 5 minutes later.
  store.close();
  const restarted = new Store(root);
  t.after(() => restarted.close());

  const afterRestart = ensureStudyElapsedClockStarted(restarted, study.id, t0 + 300_000);
  assert.equal(afterRestart.elapsed_started_at, '2027-01-01T10:00:00.000Z');
  assert.equal(afterRestart.elapsed_deadline_at, '2027-01-01T10:10:00.000Z');

  const midStatus = studyElapsedStatus(restarted.study(study.id), t0 + 300_000);
  assert.equal(midStatus.elapsed_expired, false);
  assert.equal(midStatus.elapsed_remaining_sec, 300);

  // At t0 + 601s (past deadline), authority and new run preparation are blocked.
  const expiredAuth = getStudyAuthorityStatus(restarted, study.id, {
    nowMs: t0 + 601_000,
    grantStoreDir: grantsDir,
  });
  assert.ok(expiredAuth);
  assert.equal(expiredAuth.elapsed_remaining_sec, 0);
  assert.equal(expiredAuth.can_dispatch_exploration, false);
  assert.equal(expiredAuth.can_dispatch_confirmation, false);
  assert.ok(expiredAuth.blocking_reasons.some(r => /Elapsed wall-clock deadline reached/.test(r)));

  assert.throws(
    () =>
      prepareAutonomousRun(
        restarted,
        study.id,
        { name: 'late-run', purpose: 'exploration', seed: 101 },
        { nowMs: t0 + 601_000, grantStoreDir: grantsDir },
      ),
    /max_elapsed_sec deadline/,
  );
});

test('paired confirmation seeds are enforced against non-protocol seeds, duplicates across restarts, and incomplete promotion', async t => {
  const { root, grantsDir, store } = makeProject(t);
  const study = createAutonomousStudy(store, baseStudyInput());
  const prep = prepareStudyApproval(store, study.id);
  const t0 = Date.now();
  approveAutonomousStudy(
    store,
    study.id,
    { expectedApprovalDigest: prep.approvalDigest, expectedImmutableDigest: prep.immutableDigest },
    { nowMs: t0, grantStoreDir: grantsDir },
  );

  // Launch an exploration parent run on seed 101.
  const explore = prepareAutonomousRun(
    store,
    study.id,
    { name: 'explore-1', purpose: 'exploration', seed: 101 },
    { nowMs: t0, grantStoreDir: grantsDir },
  );
  launch(store, explore.id, { nowMs: t0, grantStoreDir: grantsDir });
  await waitForSettled(store, explore.id);

  // Confirmation run with non-confirmation seed 101 is rejected.
  assert.throws(
    () =>
      prepareAutonomousRun(
        store,
        study.id,
        { name: 'bad-conf', purpose: 'confirmation', parent_run_id: explore.id, seed: 101 },
        { nowMs: t0 + 1000, grantStoreDir: grantsDir },
      ),
    /configured confirmation_seeds/,
  );

  // Run first 2 confirmation seeds (201, 202).
  const confIds: string[] = [];
  for (const seed of [201, 202]) {
    const run = prepareAutonomousRun(
      store,
      study.id,
      { name: `conf-${seed}`, purpose: 'confirmation', parent_run_id: explore.id, seed },
      { nowMs: t0 + 2000, grantStoreDir: grantsDir },
    );
    launch(store, run.id, { nowMs: t0 + 2000, grantStoreDir: grantsDir });
    await waitForSettled(store, run.id);
    confIds.push(run.id);
  }

  // Simulate restart: close and reopen Store.
  store.close();
  const restarted = new Store(root);
  t.after(() => restarted.close());

  const progressMid = studyConfirmationSeedProgress(restarted, restarted.study(study.id));
  assert.deepEqual(progressMid.completed_confirmation_seeds, [201, 202]);
  assert.deepEqual(progressMid.missing_confirmation_seeds, [203, 204, 205]);

  // Duplicate confirmation seed 201 after restart is rejected.
  assert.throws(
    () =>
      prepareAutonomousRun(
        restarted,
        study.id,
        { name: 'dup-conf-201', purpose: 'confirmation', parent_run_id: explore.id, seed: 201 },
        { nowMs: t0 + 3000, grantStoreDir: grantsDir },
      ),
    /already completed.*refusing duplicate confirmation launch/,
  );

  // Complete remaining 3 confirmation seeds (203, 204, 205).
  for (const seed of [203, 204, 205]) {
    const run = prepareAutonomousRun(
      restarted,
      study.id,
      { name: `conf-${seed}`, purpose: 'confirmation', parent_run_id: explore.id, seed },
      { nowMs: t0 + 4000, grantStoreDir: grantsDir },
    );
    launch(restarted, run.id, { nowMs: t0 + 4000, grantStoreDir: grantsDir });
    await waitForSettled(restarted, run.id);
    confIds.push(run.id);
  }

  const progressDone = studyConfirmationSeedProgress(restarted, restarted.study(study.id));
  assert.deepEqual(progressDone.completed_confirmation_seeds, [201, 202, 203, 204, 205]);
  assert.deepEqual(progressDone.missing_confirmation_seeds, []);

  // Promotion gate rejects partial cohort (missing seed 205) and accepts complete 5-seed cohort.
  const partialGate = evaluatePromotionGate(restarted, study.id, confIds.slice(0, 4), [], undefined, {
    allowBaselineEstablishment: true,
  });
  assert.equal(partialGate.eligible, false);
  assert.ok(partialGate.reasons.some(r => /missing: 205/.test(r)));

  const fullGate = evaluatePromotionGate(restarted, study.id, confIds, [], undefined, {
    allowBaselineEstablishment: true,
  });
  assert.equal(fullGate.eligible, true, JSON.stringify(fullGate.reasons));
});
