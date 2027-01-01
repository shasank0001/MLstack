import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { validateAutonomousStudyConfig } from '@mlstack/engine';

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
        assert.equal(config.split_role, 'validation');
        assert.match(config.split_digest, /^[a-f0-9]{64}$/);
        const validated = validateAutonomousStudyConfig(config);
        assert.equal(validated.split_digest, config.split_digest);
        assert.equal(validated.split_role, config.split_role);
        assert.equal(validated.max_runs, config.max_runs);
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
