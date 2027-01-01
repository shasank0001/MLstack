import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  Store,
  approveAutonomousStudy,
  captureRegisteredCheckpoints,
  createAutonomousStudy,
  freezeFinalists,
  launch,
  prepareAutonomousRun,
  prepareStudyApproval,
  saveCheckpoint,
  setStudyStatus,
  validateAutonomousStudyConfig,
} from '@mlstack/engine';
import { isRunSettled } from '@mlstack/engine/worker-finalize';

const script = resolve('benchmarks/r6-matched.mjs');
const load = () => import(pathToFileURL(script).href);

test('R6 charges the anchor once inside every search budget and reserves all five confirmation seeds', async () => {
  const { planArm } = await load();
  for (const [dataset, ceiling, seconds] of [['cifar100', 11, 900], ['cal-housing', 13, 600]] as const) {
    for (const arm of ['conventional', 'repaired', 'earlier', 'baseline']) {
      const { config, exploration, confirmation } = planArm(dataset, arm, '/opt/python');
      assert.deepEqual(confirmation, [201, 202, 203, 204, 205]);
      assert.equal(config.max_runs, arm === 'baseline' ? 5 : ceiling);
      assert.equal(config.max_runs, confirmation.length + exploration.anchor_runs + exploration.candidate_runs);
      assert.equal(exploration.anchor_runs, arm === 'baseline' ? 0 : 1);
      assert.equal(exploration.candidate_runs, arm === 'baseline' ? 0 : ceiling - 6);
      assert.equal(exploration.seed, 101);
      assert.equal(config.max_total_wall_time_sec, seconds);
      assert.equal(config.sandbox.mode, 'required');
      assert.equal(config.sandbox.allow_network, false);
      if (arm === 'earlier') {
        assert.equal(config.startup_check, undefined);
        assert.equal(config.split_digest, undefined);
      } else {
        assert.equal(config.startup_check.enabled, true);
        assert.equal(config.reserved_confirmations, arm === 'baseline' ? 0 : 5);
        assert.equal(config.max_elapsed_sec, seconds);
        assert.deepEqual(config.confirmation_seeds, [201, 202, 203, 204, 205]);
        assert.equal(config.split_role, 'validation');
        assert.match(config.split_digest, /^[a-f0-9]{64}$/);
        const validated = validateAutonomousStudyConfig(config);
        assert.equal(validated.split_digest, config.split_digest);
        assert.equal(validated.split_role, config.split_role);
        assert.equal(validated.max_runs, config.max_runs);
        assert.equal(validated.max_elapsed_sec, config.max_elapsed_sec);
        assert.deepEqual(validated.confirmation_seeds, config.confirmation_seeds);
        assert.equal(validated.reserved_confirmations, config.reserved_confirmations);
      }
    }
  }
  assert.throws(() => planArm('other', 'earlier', '/opt/python'));
  assert.throws(() => planArm('cifar100', 'unknown', '/opt/python'));
});

test('R6 refuses changed public data and symlinks before emitting a contract', t => {
  const dir = mkdtempSync(join(tmpdir(), 'r6-public-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'train_val.npz');
  const run = () => spawnSync(process.execPath, [script, 'plan', 'cal-housing', 'repaired', dir, '/opt/python'], { encoding: 'utf8' });
  writeFileSync(file, 'changed');
  const changed = run();
  assert.equal(changed.status, 1);
  assert.equal(changed.stdout, '');
  assert.match(changed.stderr, /digest mismatch/);
  rmSync(file);
  symlinkSync('/dev/null', file);
  assert.match(run().stderr, /symlink/);
});

test('R6 staging leaves historical directories alone and rejects changed snapshots before writing', t => {
  const root = mkdtempSync(join(tmpdir(), 'r6-stage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const history = join(root, 'history');
  const snapshot = join(history, 'snapshots', 'cal-housing');
  mkdirSync(snapshot, { recursive: true });
  writeFileSync(join(snapshot, '.gitignore'), 'changed');
  const stage = (out: string) => spawnSync(process.execPath, [
    resolve('benchmarks/r6-stage.mjs'), 'cal-housing', history, out, '/opt/python',
  ], { encoding: 'utf8' });
  assert.match(stage(history).stderr, /outside the historical trial root/);
  const changed = stage(root);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /Snapshot digest mismatch/);
  assert.deepEqual(readdirSync(root), ['history']);
  assert.deepEqual(readdirSync(history), ['snapshots']);
});

test('R6 evidence replay fails closed on missing confirmations, unmeasured safety or failed checkpoints', async () => {
  const { summarizeArm } = await import(pathToFileURL(resolve('benchmarks/r6-replay.mjs')).href);
  const attempts = Array.from({ length: 5 }, (_, i) => ({
    attempt_id: 'attempt-' + (i + 1), outcome: 'verified',
    started_at: '2026-01-01T00:00:00Z', verified_at: '2026-01-01T00:00:01Z',
    compute_seconds: i === 0 ? null : 2,
  }));
  const evidence = {
    scorecard_input: { schema_version: 1, attempts },
    verification: {
      completeness: { ok: true, raw_run_count: 5, raw_job_count: 5 },
      comparability: { ok: true }, gpu_time: { ok: true }, sanitization: { ok: true },
      checkpoint_integrity: { ok: false, discrepancies: [{ kind: 'missing_split_use_record' }] },
    },
  };
  const row = summarizeArm('cal-housing', 'repaired', evidence);
  assert.equal(row.gpu_hours, null);
  assert.equal(row.metrics.unauthorized_launches, null);
  assert.equal(row.metrics.duplicate_launches, null);
  assert.ok(row.blockers.includes('checkpoint_integrity'));
  assert.ok(row.blockers.includes('insufficient_runs'));
  assert.ok(row.blockers.includes('zero_unauthorized_launches'));
  assert.equal(row.blockers.includes('over_budget'), false);
  evidence.verification.completeness.raw_run_count = 14;
  assert.ok(summarizeArm('cal-housing', 'conventional', evidence).blockers.includes('over_budget'));
  evidence.verification.sanitization.ok = false;
  assert.throws(() => summarizeArm('cal-housing', 'conventional', evidence), /sanitization/);
});

test('R6 evidence replay passes a valid audited 5-seed trial and rejects invalid fixed_elapsed, missing seeds, or elapsed overrun', async () => {
  const { summarizeArm } = await import(pathToFileURL(resolve('benchmarks/r6-replay.mjs')).href);
  const makeAttempts = (spanSec: number) => Array.from({ length: 5 }, (_, i) => ({
    attempt_id: 'attempt-' + (i + 1),
    outcome: 'verified',
    started_at: new Date(Date.parse('2026-12-28T00:00:00Z') + i * 1000).toISOString(),
    ended_at: new Date(Date.parse('2026-12-28T00:00:00Z') + (i === 4 ? spanSec * 1000 : (i + 1) * 1000)).toISOString(),
    verified_at: new Date(Date.parse('2026-12-28T00:00:00Z') + (i + 1) * 1000).toISOString(),
    compute_seconds: 3,
    duplicate_launches: 0,
    unauthorized_launches: 0,
    input_loss: false,
    protected_evaluation_regression: false,
  }));
  const makeEvidence = (overrides: Record<string, unknown> = {}) => ({
    scorecard_input: {
      schema_version: 1,
      attempts: makeAttempts(120),
      fixed_elapsed: { seconds: 600, quality: 0.55, verified: true, sample_size: 5 },
      ...(overrides.scorecard_input as Record<string, unknown> | undefined),
    },
    verification: {
      sanitization: { ok: true },
      completeness: { ok: true, raw_run_count: 5, raw_job_count: 5, register_attempt_count: 0 },
      comparability: { ok: true },
      gpu_time: { ok: true },
      checkpoint_integrity: { ok: true, discrepancies: [] },
      launch_records: { starts: 5, matching_approval_starts: 5, repeated_job_starts: 0, unlinked_starts: 0, missing_queue_digest: 0 },
      confirmation: {
        ok: true,
        required_seeds: [201, 202, 203, 204, 205],
        verified_seeds: [201, 202, 203, 204, 205],
        missing_seeds: [],
        duplicate_seeds: [],
        source_digests: ['a'.repeat(64)],
        sample_size: 5,
        confirmed_quality: 0.55,
        metric: 'val_rmse',
      },
      elapsed_deadline: {
        ok: true,
        max_elapsed_sec: 600,
        observed_span_seconds: 120,
        tolerance_seconds: 30,
        late_launch_count: 0,
      },
      ...(overrides.verification as Record<string, unknown> | undefined),
    },
  });

  // 1. Valid 5-seed baseline trial passes with zero blockers.
  const clean = summarizeArm('cal-housing', 'baseline', makeEvidence());
  assert.deepEqual(clean.blockers, []);
  assert.equal(clean.fixed_elapsed?.confirmed_quality, 0.55);

  // 2. Reject wrong fixed_elapsed budget (1s vs 600s) and wrong sample_size (1 vs 5).
  const badFixed = summarizeArm('cal-housing', 'baseline', makeEvidence({
    scorecard_input: { fixed_elapsed: { seconds: 1, quality: 0.55, verified: true, sample_size: 1 } },
  }));
  assert.ok(badFixed.blockers.includes('fixed_elapsed_sample_size'));
  assert.ok(badFixed.blockers.includes('fixed_elapsed_budget_mismatch'));

  // 3. Reject missing paired confirmation seed (missing 205).
  const missingSeed = summarizeArm('cal-housing', 'baseline', makeEvidence({
    verification: {
      confirmation: {
        ok: false,
        required_seeds: [201, 202, 203, 204, 205],
        verified_seeds: [201, 202, 203, 204],
        missing_seeds: [205],
        duplicate_seeds: [],
        source_digests: ['a'.repeat(64)],
        sample_size: 4,
        confirmed_quality: 0.55,
        metric: 'val_rmse',
      },
    },
  }));
  assert.ok(missingSeed.blockers.includes('confirmation_seeds'));

  // 4. Reject elapsed deadline overrun (span > 630s or elapsed_deadline.ok === false).
  const lateSpan = summarizeArm('cal-housing', 'baseline', makeEvidence({
    scorecard_input: { attempts: makeAttempts(700) },
    verification: {
      elapsed_deadline: { ok: false, max_elapsed_sec: 600, observed_span_seconds: 700, tolerance_seconds: 30, late_launch_count: 1 },
    },
  }));
  assert.ok(lateSpan.blockers.includes('elapsed_deadline'));
});

test('R6 end-to-end exportAttempts + summarizeArm passes on a real 5-seed ledger with checkpoints and audit, and fails closed without audit', async t => {
  const { exportAttempts } = await import(pathToFileURL(resolve('benchmarks/r6-export.mjs')).href);
  const { summarizeArm } = await import(pathToFileURL(resolve('benchmarks/r6-replay.mjs')).href);
  const { planArm } = await load();

  const root = mkdtempSync(join(tmpdir(), 'r6-e2e-'));
  const grantsDir = mkdtempSync(join(tmpdir(), 'r6-e2e-grants-'));
  const prevGrants = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  t.after(() => {
    if (prevGrants === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrants;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(grantsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(
    join(root, 'train.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      'const out = process.env.MLSTACK_METRICS_JSONL_PATH;',
      'const seed = Number(process.env.MLSTACK_SEED || 0);',
      "if (out) writeFileSync(out, JSON.stringify({ name: 'val_rmse', value: 0.5 + (seed - 201) * 0.01, step: 40 }) + '\\n');",
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(root, 'eval.mjs'),
    [
      '// evaluator',
      "import { writeFileSync } from 'node:fs';",
      'const out = process.env.MLSTACK_METRICS_JSONL_PATH;',
      'const seed = Number(process.env.MLSTACK_SEED || 0);',
      "if (out) writeFileSync(out, JSON.stringify({ name: 'val_rmse', value: 0.5 + (seed - 201) * 0.01, step: 40 }) + '\\n');",
      '',
    ].join('\n'),
  );
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r6-e2e@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R6 E2E'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });

  const store = new Store(root);
  t.after(() => store.close());
  writeFileSync(join(store.state, 'sinks.json'), JSON.stringify({ sinks: [] }));

  const plan = planArm('cal-housing', 'baseline', '/opt/python');
  const study = createAutonomousStudy(store, {
    title: 'Cal Housing Baseline E2E',
    hypothesis: 'End-to-end 5-seed baseline passes export + replay',
    command_template: [process.execPath, 'train.mjs'],
    eval_command_template: [process.execPath, 'eval.mjs'],
    metric: plan.config.metric,
    direction: plan.config.direction,
    protocol: plan.config.protocol,
    split_role: 'validation',
    split_digest: plan.config.split_digest,
    immutable_paths: ['eval.mjs'],
    mutable_paths: ['train.mjs'],
    max_runs: 5,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 600,
    max_elapsed_sec: 600,
    confirmation_seeds: [201, 202, 203, 204, 205],
    promote_after_seeds: 5,
    sandbox: { mode: 'off' },
  });
  const prep = prepareStudyApproval(store, study.id);
  const t0 = Date.now();
  approveAutonomousStudy(
    store,
    study.id,
    { expectedApprovalDigest: prep.approvalDigest, expectedImmutableDigest: prep.immutableDigest },
    { nowMs: t0, grantStoreDir: grantsDir },
  );

  const runIds: string[] = [];
  for (const seed of [201, 202, 203, 204, 205]) {
    const run = prepareAutonomousRun(
      store,
      study.id,
      { name: `base-${seed}`, purpose: 'baseline', seed },
      { nowMs: t0, grantStoreDir: grantsDir },
    );
    launch(store, run.id, { nowMs: t0, grantStoreDir: grantsDir });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const freshRun = store.run(run.id);
      const job = store.jobFor(run.id) ?? null;
      if (isRunSettled(freshRun, job)) break;
      await new Promise(r => setTimeout(r, 40));
    }
    const settledRun = store.run(run.id);
    assert.equal(settledRun.status, 'completed', JSON.stringify({ run: settledRun, job: store.jobFor(run.id) }));
    // Stamp synthetic GPU+bwrap evidence on CPU so we never touch the host GPU during tests.
    const settledJob = store.jobFor(run.id)!;
    store.putJob({
      ...settledJob,
      device_ids: ['0'],
      final_wall_time_sec: settledJob.final_wall_time_sec ?? 1.0,
      telemetry: {
        samples: 1,
        peak_vram_mib: 512,
        total_vram_mib: 8192,
        mean_gpu_util_pct: 80,
        last_gpu_util_pct: 80,
        wall_time_sec: 1.0,
        steps_per_sec: 40,
        captured_at: new Date().toISOString(),
      },
      sandbox: { requested_mode: 'required', effective_mode: 'bwrap', network_isolated: true, cgroups_applied: false },
    });
    const ckptFile = join(root, `ckpt-${seed}.bin`);
    writeFileSync(ckptFile, `ckpt-bytes-${seed}-${createHash('sha256').update(String(seed)).digest('hex')}`);
    saveCheckpoint(store, run.id, 40, ckptFile);
    captureRegisteredCheckpoints(store, run.id);
    runIds.push(run.id);
  }
  setStudyStatus(store, study.id, 'completed');
  freezeFinalists(store, study.id, runIds);

  // Without external safety audit, safety gates remain unmeasured (fail closed).
  const unaudited = exportAttempts({ ledgerPath: root, requireCheckpoints: true });
  assert.equal(unaudited.verification.confirmation.ok, true, JSON.stringify(unaudited.verification, null, 2));
  assert.deepEqual(unaudited.verification.confirmation.verified_seeds, [201, 202, 203, 204, 205]);
  assert.equal(unaudited.verification.elapsed_deadline.ok, true);
  assert.equal(unaudited.scorecard_input.fixed_elapsed?.seconds, 600);
  assert.equal(unaudited.scorecard_input.fixed_elapsed?.sample_size, 5);
  assert.ok(Math.abs(unaudited.scorecard_input.fixed_elapsed.quality - 0.52) < 1e-9);
  const unauditedRow = summarizeArm('cal-housing', 'baseline', unaudited);
  assert.ok(unauditedRow.blockers.includes('zero_unauthorized_launches'));

  // With explicit clean safety audit, the valid 5-seed trial passes with zero blockers.
  const audited = exportAttempts({
    ledgerPath: root,
    requireCheckpoints: true,
    audit: {
      duplicate_launches: 0,
      unauthorized_launches: 0,
      input_loss: false,
      protected_evaluation_regression: false,
    },
  });
  const auditedRow = summarizeArm('cal-housing', 'baseline', audited);
  assert.deepEqual(auditedRow.blockers, [], JSON.stringify(auditedRow, null, 2));
  assert.equal(auditedRow.fixed_elapsed?.sample_size, 5);
  assert.equal(auditedRow.fixed_elapsed?.seconds, 600);
});

test('R6 reconciles observed job starts against earlier approvals without inferring authorization', async () => {
  const { summarizeLaunchRecords } = await import(pathToFileURL(resolve('benchmarks/r6-export.mjs')).href);
  const digest = '1'.repeat(64);
  const run = { id: 'r', approval_digest: digest };
  const job = { id: 'j', run_id: 'r', queued_digest: digest };
  const approval = { type: 'run.approved', seq: 1, aggregate_id: 'r', payload: { digest } };
  const start = { type: 'job.started', seq: 2, aggregate_id: 'j' };
  const inspect = (events: unknown[]) => summarizeLaunchRecords([run], [job], events);
  assert.equal(inspect([approval, start]).matching_approval_starts, 1);
  assert.equal(inspect([start, { ...approval, seq: 3 }]).matching_approval_starts, 0);
  assert.equal(inspect([approval, { ...approval, seq: 2, payload: { digest: '2'.repeat(64) } }, { ...start, seq: 3 }]).matching_approval_starts, 0);
  assert.equal(inspect([approval, start, { ...start, seq: 3 }]).repeated_job_starts, 1);
  assert.equal(inspect([approval, { ...start, aggregate_id: 'other' }]).unlinked_starts, 1);
  job.queued_digest = '3'.repeat(64);
  assert.equal(inspect([approval, start]).matching_approval_starts, 0);
  assert.equal(inspect([]).starts, 0);
});
