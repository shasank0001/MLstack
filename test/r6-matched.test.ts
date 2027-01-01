import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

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
