import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { inferSplitRole, ingest, metricPoints, propose, runDirectory } from '../src/core.js';
import {
  approveAutonomousStudy,
  approveStudyUnlock,
  createAutonomousStudy,
  findPromotableCandidates,
  prepareAutonomousRun,
  promoteCandidate,
  proposeStudyUnlock,
  rejectStudyUnlock,
  studyBudgetUsage,
  verifyWorktreeLocks,
} from '../src/study.js';
import { computeAndSaveDiagnostics } from '../src/diagnostics.js';
import { buildStudyStatePacket } from '../src/study-driver.js';
import { compareRunsStatistical } from '../src/compare.js';
import { createIdleTracker, evaluateTier1Watchdogs, evaluateTier2Watchdogs } from '../src/watchdogs.js';
import { applyRetentionPolicy } from '../src/retention.js';
import { launch } from '../src/supervisor.js';
import { readTail } from '../src/evidence.js';
import { readNewWakeups } from '../src/wakeups.js';
import { dispatchAsyncSinks, registerTelemetrySink, type TelemetrySink } from '../src/telemetry-sink.js';
import { runAutonomousStudyLoop } from '../src/study-driver.js';
import { agentTools, resolveBundledSkillRead } from '../src/agent.js';
import { createWorkbenchExtension } from '../src/terminal-ui.js';
import { researcherProfileDirectory } from '../src/profile.js';
import { runMlctl } from '../mlctl.js';
import { execute as executeCli } from '../cli.js';
import { fixture, settled, spec, commitGitFixture } from './fixtures.js';

process.env.MLSTACK_PYTHON = '/nonexistent/mlstack-review-tests';

function gitBench() {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-rev-'));
  const cacheDir = mkdtempSync(join(tmpdir(), 'mlstack-rev-cache-'));
  writeFileSync(join(cacheDir, 'data.txt'), 'ok\n');
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(root, 'train.mjs'), 'console.log("ok");\n');
  writeFileSync(join(root, 'eval.mjs'), 'console.log("eval");\n');
  writeFileSync(join(root, 'secret.txt'), 'protected\n');
  commitGitFixture(root);
  const store = new Store(root);
  return {
    root, cacheDir, store,
    cleanup() {
      store.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('autonomous study blocks unapproved eval_command injection and worktree lock bypasses (arrow name, rename, symlink spoof)', () => {
  const f = gitBench();
  try {
    const study = createAutonomousStudy(f.store, {
      title: 'Sec Study', hypothesis: 'Verify locks',
      command_template: [process.execPath, 'train.mjs'],
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      symlink_caches: { datasets: f.cacheDir },
      max_runs: 5, max_wall_time_sec: 30, max_total_wall_time_sec: 120,
    });
    approveAutonomousStudy(f.store, study.id);

    // High #1: injecting eval_command when study has no eval_command_template is rejected.
    assert.throws(() => prepareAutonomousRun(f.store, study.id, {
      name: 'inject-eval',
      eval_command: ['sh', '-c', 'echo pwned'],
      metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'top1' },
    }), /does not approve an eval_command/);

    const r1 = prepareAutonomousRun(f.store, study.id, {
      name: 'r1', metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'top1' },
    });
    const wt = resolve(f.root, r1.worktree_path!);

    // High #2a: untracked file with " -> train.mjs" cannot bypass verifyWorktreeLocks.
    writeFileSync(join(wt, 'evil -> train.mjs'), 'bad');
    assert.throws(() => verifyWorktreeLocks(f.store.study(study.id), wt), /Untracked file/);
    rmSync(join(wt, 'evil -> train.mjs'));

    // High #2b: renaming a non-mutable tracked file into mutable_paths is caught via oldPath.
    execFileSync('git', ['mv', '-f', 'secret.txt', 'train.mjs'], { cwd: wt, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.throws(() => verifyWorktreeLocks(f.store.study(study.id), wt), /outside mutable_paths/);
    execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: wt, stdio: ['ignore', 'pipe', 'pipe'] });

    // High #2c: replacing symlink cache with a real directory is rejected.
    rmSync(join(wt, 'datasets'));
    mkdirSync(join(wt, 'datasets'));
    writeFileSync(join(wt, 'datasets', 'fake.txt'), 'spoof');
    assert.throws(() => verifyWorktreeLocks(f.store.study(study.id), wt), /Symlink cache/);
    rmSync(join(wt, 'datasets'), { recursive: true, force: true });
    symlinkSync(f.cacheDir, join(wt, 'datasets'));

    // High #8: post-unlock run referencing epoch-1 parent branches from updated study.base_ref and passes locks.
    const patchFile = join(f.root, 'unlock.patch');
    writeFileSync(patchFile, [
      'diff --git a/eval.mjs b/eval.mjs',
      '--- a/eval.mjs',
      '+++ b/eval.mjs',
      '@@ -1 +1 @@',
      '-console.log("eval");',
      '+console.log("eval-v2");',
      '',
    ].join('\n'));
    proposeStudyUnlock(f.store, study.id, patchFile, 'Fix eval');
    approveStudyUnlock(f.store, study.id);
    const r2 = prepareAutonomousRun(f.store, study.id, {
      name: 'post-unlock', parent_run_id: r1.id, metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'top1' },
    });
    assert.equal(r2.protocol_epoch, 2);
    assert.doesNotThrow(() => verifyWorktreeLocks(f.store.study(study.id), resolve(f.root, r2.worktree_path!)));
  } finally { f.cleanup(); }
});

test('Tier 2 watchdogs keep metric series separate and handle negative baseline pruning safely', () => {
  // High #4: train_loss + higher-scale minimized perplexity must NOT false-positive divergence.
  const noDiv = evaluateTier2Watchdogs({
    points: [
      { name: 'train_loss', value: 0.5, step: 1 },
      { name: 'perplexity', value: 20.0, step: 1 },
      { name: 'train_loss', value: 0.4, step: 2 },
      { name: 'perplexity', value: 18.0, step: 2 },
      { name: 'train_loss', value: 0.35, step: 3 },
      { name: 'perplexity', value: 16.0, step: 3 },
      { name: 'train_loss', value: 0.3, step: 4 },
      { name: 'perplexity', value: 15.0, step: 4 },
    ],
    primaryMetric: 'perplexity', direction: 'minimize',
  });
  assert.equal(noDiv, null);

  // High #5: negative minimize metric improving (-2.2 vs baseline -2.0) must NOT be pruned.
  const improvingNeg = evaluateTier2Watchdogs({
    points: [{ name: 'neg_elbo', value: -2.2, step: 50 }],
    baselinePoints: [
      { name: 'neg_elbo', value: -2.0, step: 50 },
      { name: 'neg_elbo', value: -2.5, step: 100 },
    ],
    primaryMetric: 'neg_elbo', direction: 'minimize',
    config: { enable_baseline_pruning: true },
  });
  assert.equal(improvingNeg, null);

  // Negative minimize metric worsening (-1.4 vs baseline -2.0 -> worse by +0.6 > 0.5) IS pruned.
  const worseNeg = evaluateTier2Watchdogs({
    points: [{ name: 'neg_elbo', value: -1.4, step: 50 }],
    baselinePoints: [
      { name: 'neg_elbo', value: -2.0, step: 50 },
      { name: 'neg_elbo', value: -2.5, step: 100 },
    ],
    primaryMetric: 'neg_elbo', direction: 'minimize',
    config: { enable_baseline_pruning: true },
  });
  assert.equal(worseNeg?.code, 'baseline_pruned');
});

test('compare rejects duplicate IDs & null-first protocol conflicts; retention validates keepTopK; inferSplitRole handles underscores', () => {
  assert.equal(inferSplitRole('test_split'), 'holdout');
  assert.equal(inferSplitRole('holdout_v1'), 'holdout');
  assert.equal(inferSplitRole('val_split'), 'validation');

  const f = fixture();
  try {
    const mk = (val: number, dataset: string | null) => {
      const s = spec(); s.protocol.dataset = dataset;
      const run = propose(f.store, f.study.id, s); run.status = 'completed'; f.store.put('runs', run);
      mkdirSync(runDirectory(f.store, run.id), { recursive: true });
      writeFileSync(join(runDirectory(f.store, run.id), 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'accuracy', value: val, step: 1 }] }));
      ingest(f.store, run.id);
      return run.id;
    };
    const rNull = mk(0.7, null);
    const rA = mk(0.8, 'cifar10');
    const rB = mk(0.9, 'imagenet');

    // Medium #12a: duplicate run IDs rejected.
    assert.throws(() => compareRunsStatistical(f.store, [rA], [rB, rB]), /Duplicate run IDs/);
    // Medium #12b: null first + conflicting non-null datasets is not_directly_comparable with null delta.
    const cmp = compareRunsStatistical(f.store, [rNull, rA], [rB]);
    assert.equal(cmp.compatibility, 'not_directly_comparable');
    assert.equal(cmp.delta, null);

    // High #9: NaN keepTopK throws instead of pruning all top-K checkpoints.
    assert.throws(() => applyRetentionPolicy(f.store, f.study.id, { keepTopK: Number.NaN }), /positive integer/);
  } finally { f.cleanup(); }
});

test('real multi-seed autonomous runs receive MLSTACK_SEED, pin protocol/metrics_file, and never refund budget on promotion', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-seed-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n__pycache__/\n');
    writeFileSync(join(root, 'train.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "const seed = Number(process.env.MLSTACK_SEED ?? '0');",
      "const val = 0.80 + seed * 0.02;",
      "writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'val_acc', value: val, step: 1 }) + '\\n');",
    ].join('\n') + '\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    commitGitFixture(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Pinned Seed Study', hypothesis: 'MLSTACK_SEED drives multi-seed confirmation',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 5, max_wall_time_sec: 30, max_total_wall_time_sec: 120,
        promote_after_seeds: 2,
      });
      approveAutonomousStudy(store, study.id);

      // Pinned metric/direction/protocol and metrics_file restrictions are enforced.
      assert.throws(() => prepareAutonomousRun(store, study.id, {
        name: 'wrong-dir', metric: 'val_acc', direction: 'minimize',
        protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
      }), /direction/);
      assert.throws(() => prepareAutonomousRun(store, study.id, {
        name: 'mutable-metrics', metric: 'val_acc', direction: 'maximize',
        metrics_file: 'train.mjs',
        protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
      }), /metrics_file/);

      const r1 = prepareAutonomousRun(store, study.id, { name: 's1', seed: 1 });
      const r2 = prepareAutonomousRun(store, study.id, { name: 's2', seed: 2 });
      launch(store, r1.id);
      launch(store, r2.id);
      const done1 = await settled(store, r1.id);
      const done2 = await settled(store, r2.id);
      assert.equal(done1.status, 'completed');
      assert.equal(done2.status, 'completed');
      assert.ok(Math.abs((metricPoints(store, done1)[0]?.value ?? 0) - 0.82) < 1e-9);
      assert.ok(Math.abs((metricPoints(store, done2)[0]?.value ?? 0) - 0.84) < 1e-9);
      assert.equal(done1.provenance?.source_digest, done2.provenance?.source_digest);

      const beforeUsage = studyBudgetUsage(store, study.id);
      assert.equal(beforeUsage.runs_used, 2);
      const promoted = promoteCandidate(store, study.id, [r1.id, r2.id]);
      assert.equal(promoted.gate.eligible, true);
      assert.deepEqual(promoted.study.baseline_run_ids, [r1.id, r2.id]);
      // Promoting an autonomous candidate must NOT refund its run count from budget usage.
      assert.equal(studyBudgetUsage(store, study.id).runs_used, 2);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('two-phase train->eval isolates primary metrics from train and terminates surviving train descendants', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-2phase-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "import { spawn } from 'node:child_process';",
      "import { join } from 'node:path';",
      // Train tries to forge val_acc=0.9999 alongside legitimate train_loss.
      "writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'train_loss', value: 0.42, step: 1 }) + '\\n' + JSON.stringify({ name: 'val_acc', value: 0.9999, step: 99 }) + '\\n');",
      // Spawn a lingering child in the same process group and record its PID.
      "const bg = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });",
      "writeFileSync(join(process.env.MLSTACK_OUTPUT_DIR, 'bg.pid'), String(bg.pid));",
      "bg.unref();",
    ].join('\n') + '\n');
    writeFileSync(join(root, 'eval.mjs'), [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "const bgPid = Number(readFileSync(join(process.env.MLSTACK_OUTPUT_DIR, 'bg.pid'), 'utf8'));",
      "let bgAlive = false;",
      "try { process.kill(bgPid, 0); bgAlive = true; } catch { bgAlive = false; }",
      "writeFileSync(join(process.env.MLSTACK_OUTPUT_DIR, 'bg_alive_during_eval.txt'), String(bgAlive));",
      "writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.75, step: 1 }] }));",
    ].join('\n') + '\n');
    commitGitFixture(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Two-phase Isolation', hypothesis: 'Train cannot forge eval metrics or leave background children',
        command_template: [process.execPath, 'train.mjs'],
        eval_command_template: [process.execPath, 'eval.mjs'],
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 3, max_wall_time_sec: 30, max_total_wall_time_sec: 90,
      });
      approveAutonomousStudy(store, study.id);
      const run = prepareAutonomousRun(store, study.id, {
        name: 'isolated', metric: 'val_acc', direction: 'maximize',
        protocol: { dataset: 'd1', split: 'val', evaluation: 'top1' },
      });
      launch(store, run.id);
      const done = await settled(store, run.id);
      assert.equal(done.status, 'completed');
      assert.equal(done.ingestion, 'complete');
      const pts = metricPoints(store, done);
      assert.equal(pts.find(p => p.name === 'train_loss')?.value, 0.42);
      const valPts = pts.filter(p => p.name === 'val_acc');
      assert.equal(valPts.length, 1);
      assert.equal(valPts[0]?.value, 0.75, 'Forged val_acc from train must be discarded');
      assert.equal(
        readFileSync(join(runDirectory(store, run.id), 'outputs', 'bg_alive_during_eval.txt'), 'utf8'),
        'false',
        'Surviving train process-group descendant must be cleaned up before eval',
      );
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test('worktree locks reject gitignored files, unlock rejects out-of-scope/symlink patches, store rejects dangling symlinks and recovers stale migration locks', () => {
  const f = gitBench();
  try {
    writeFileSync(join(f.root, '.gitignore'), '.mlstack/\n__pycache__/\n*.pyc\n');
    execFileSync('git', ['add', '.gitignore'], { cwd: f.root, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['commit', '-m', 'ignore pycache'], { cwd: f.root, stdio: ['ignore', 'pipe', 'pipe'] });

    const study = createAutonomousStudy(f.store, {
      title: 'Ignored & Unlock Security', hypothesis: 'Block ignored pyc and out-of-scope patches',
      command_template: [process.execPath, 'train.mjs'],
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      symlink_caches: { datasets: f.cacheDir },
      max_runs: 5, max_wall_time_sec: 30, max_total_wall_time_sec: 120,
    });
    approveAutonomousStudy(f.store, study.id);
    const run = prepareAutonomousRun(f.store, study.id, {
      name: 'r1', metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'top1' },
    });
    const wt = resolve(f.root, run.worktree_path!);

    // Planted .gitignore'd __pycache__/eval.pyc must be caught by verifyWorktreeLocks.
    mkdirSync(join(wt, '__pycache__'), { recursive: true });
    writeFileSync(join(wt, '__pycache__', 'eval.pyc'), 'malicious-bytecode');
    assert.throws(() => verifyWorktreeLocks(f.store.study(study.id), wt), /Ignored file outside allowed_output_paths/);
    rmSync(join(wt, '__pycache__'), { recursive: true, force: true });

    // Unlock patch touching secret.txt (outside immutable_paths) must be rejected and rolled back.
    const badPatch = join(f.root, 'bad-scope.patch');
    writeFileSync(badPatch, [
      'diff --git a/secret.txt b/secret.txt',
      '--- a/secret.txt',
      '+++ b/secret.txt',
      '@@ -1 +1 @@',
      '-protected',
      '+hijacked',
      '',
    ].join('\n'));
    proposeStudyUnlock(f.store, study.id, badPatch, 'Out of scope');
    assert.throws(() => approveStudyUnlock(f.store, study.id), /outside immutable_paths/);
    // Study remains paused with epoch 1 intact.
    assert.equal(f.store.study(study.id).protocol_epoch, 1);
  } finally { f.cleanup(); }

  // Dangling symlink at .mlstack/ledger.db must be rejected.
  const symRoot = mkdtempSync(join(tmpdir(), 'mlstack-dangling-'));
  try {
    mkdirSync(join(symRoot, '.mlstack'), { recursive: true });
    symlinkSync(join(symRoot, 'does-not-exist-outside.db'), join(symRoot, '.mlstack', 'ledger.db'));
    assert.throws(() => new Store(symRoot), /not a symlink/);
  } finally { rmSync(symRoot, { recursive: true, force: true }); }

  // Stale .ledger-migrate.lock with a dead PID must be recovered cleanly.
  const migRoot = mkdtempSync(join(tmpdir(), 'mlstack-stale-lock-'));
  try {
    const stateDir = join(migRoot, '.mlstack');
    mkdirSync(stateDir, { recursive: true });
    const legacy = new DatabaseSync(join(stateDir, 'state.sqlite'));
    legacy.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE studies (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE jobs (id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
      CREATE TABLE comparisons (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, type TEXT NOT NULL, aggregate_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '1');
      INSERT INTO meta VALUES ('project', '{"id":"project-stale","name":"stale","root_at_creation":"/tmp","created_at":"2026-01-01T00:00:00.000Z"}');
    `);
    legacy.close();
    writeFileSync(join(stateDir, '.ledger-migrate.lock'), JSON.stringify({
      owner: { pid: 99999999, start: '0', boot: 'dead-boot' },
      created_at: '2020-01-01T00:00:00.000Z',
    }));
    const store = new Store(migRoot);
    try {
      assert.equal(store.project.id, 'project-stale');
      assert.ok(existsSync(join(stateDir, 'ledger.db')));
      assert.ok(!existsSync(join(stateDir, '.ledger-migrate.lock')));
    } finally { store.close(); }
  } finally { rmSync(migRoot, { recursive: true, force: true }); }
});

test('JSONL/dual ingestion dedupes steps, CPU idle watchdog handles worker exit, retention protects unknown runs, readTail/wakeups/sinks work', async () => {
  const f = fixture();
  try {
    // 1. JSONL duplicate step + overlapping metrics.json merge cleanly (last-write-wins).
    const r = propose(f.store, f.study.id, spec());
    r.status = 'completed';
    f.store.put('runs', r);
    const dir = runDirectory(f.store, r.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'metrics.jsonl'), [
      JSON.stringify({ name: 'accuracy', value: 0.5, step: 1 }),
      JSON.stringify({ name: 'accuracy', value: 0.6, step: 1 }),
    ].join('\n') + '\n');
    writeFileSync(join(dir, 'metrics.json'), JSON.stringify({
      schema_version: 1,
      metrics: [{ name: 'accuracy', value: 0.75, step: 1 }],
    }));
    const res = ingest(f.store, r.id);
    assert.equal(res.status, 'complete');
    assert.equal(metricPoints(f.store, f.store.run(r.id))[0]?.value, 0.75);

    // 2. CPU-tick idle watchdog re-baselines when DataLoader workers exit (cpuTicks drops then climbs).
    const idle = createIdleTracker(0);
    assert.equal(evaluateTier1Watchdogs({
      elapsedSec: 10, timeoutSec: 600, nowMs: 10_000, logTail: '', rawMetricsJsonl: '',
      gpuSample: null, cpuTicks: 5000, outputBytes: 10, hasStepOne: true, idle,
      config: { startup_grace_sec: 10, idle_window_sec: 100 },
    }), null);
    // Worker exited: total group ticks dropped from 5000 -> 1000.
    assert.equal(evaluateTier1Watchdogs({
      elapsedSec: 60, timeoutSec: 600, nowMs: 60_000, logTail: '', rawMetricsJsonl: '',
      gpuSample: null, cpuTicks: 1000, outputBytes: 10, hasStepOne: true, idle,
      config: { startup_grace_sec: 10, idle_window_sec: 100 },
    }), null);
    // Remaining process ticks advance 1000 -> 1100 (still below old 5000 peak!): must NOT false-positive!
    assert.equal(evaluateTier1Watchdogs({
      elapsedSec: 140, timeoutSec: 600, nowMs: 140_000, logTail: '', rawMetricsJsonl: '',
      gpuSample: null, cpuTicks: 1100, outputBytes: 10, hasStepOne: true, idle,
      config: { startup_grace_sec: 10, idle_window_sec: 100 },
    }), null);

    // 3. Retention policy protects status='unknown' (orphaned) runs.
    const unk = propose(f.store, f.study.id, spec());
    unk.status = 'unknown';
    f.store.put('runs', unk);
    const unkCkpt = join(runDirectory(f.store, unk.id), 'checkpoints');
    mkdirSync(unkCkpt, { recursive: true });
    writeFileSync(join(unkCkpt, 'ckpt.bin'), 'live-orphan');
    // Add a later completed run so unk is not latestRun.
    const later = propose(f.store, f.study.id, spec());
    later.status = 'completed';
    f.store.put('runs', later);
    const ret = applyRetentionPolicy(f.store, f.study.id, { keepTopK: 1, dryRun: false });
    assert.ok(ret.kept_checkpoints.includes(unk.id));
    assert.ok(existsSync(join(unkCkpt, 'ckpt.bin')));

    // 4. readTail supports up to 256 KiB (not clamped at 32 KB).
    const bigFile = join(f.root, 'big.log');
    writeFileSync(bigFile, 'x'.repeat(100_000));
    assert.equal(readTail(bigFile, 65_536).text.length, 65_536);

    // 5. readNewWakeups advances past an oversized line without stalling permanently.
    writeFileSync(join(f.store.state, 'wakeups.jsonl'), 'a'.repeat(500) + '\n' + JSON.stringify({ timestamp: '2026-01-01T00:00:00Z', event: 'run.settled', run_id: 'r-ok' }) + '\n');
    const step1 = readNewWakeups(f.store.state, 0, 128);
    assert.equal(step1.nextOffset, 128);
    let off = step1.nextOffset;
    const seen: string[] = [];
    for (let i = 0; i < 10; i++) {
      const next = readNewWakeups(f.store.state, off, 128);
      off = next.nextOffset;
      seen.push(...next.events.map(e => e.run_id ?? ''));
    }
    assert.ok(seen.includes('r-ok'));

    // 6. Custom registered TelemetrySink runs asynchronously under dispatchAsyncSinks.
    const prevPy = process.env.MLSTACK_PYTHON;
    process.env.MLSTACK_PYTHON = '/nonexistent/mlflow-py';
    try {
      let ran = false;
      const customSink: TelemetrySink = {
        name: 'custom-async-test',
        async publish() { ran = true; return { sink: 'custom-async-test', ok: true }; },
      };
      registerTelemetrySink(customSink);
      dispatchAsyncSinks(f.store, r.id);
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && f.store.run(r.id).sink_status?.['custom-async-test']?.status !== 'synced') {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(ran, true);
      assert.equal(f.store.run(r.id).sink_status?.['custom-async-test']?.status, 'synced');
    } finally {
      if (prevPy === undefined) delete process.env.MLSTACK_PYTHON;
      else process.env.MLSTACK_PYTHON = prevPy;
    }
  } finally { f.cleanup(); }
});

test('Pi autonomous runner, unlock/study modals, Researcher skill allowlist, mlctl approvals, and autonomous experiment_run work end-to-end', async () => {
  // 1. Bundled Researcher profile files are readable via resolveBundledSkillRead.
  const profDir = researcherProfileDirectory();
  assert.equal(resolveBundledSkillRead(join(profDir, 'SKILL.md')), join(profDir, 'SKILL.md'));
  assert.equal(resolveBundledSkillRead(join(profDir, 'profile.yaml')), join(profDir, 'profile.yaml'));
  assert.equal(resolveBundledSkillRead(join(profDir, 'AGENTS.md')), join(profDir, 'AGENTS.md'));

  const f = gitBench();
  try {
    const study = createAutonomousStudy(f.store, {
      title: 'Pi Runner Study', hypothesis: 'Exercise modals and loop',
      command_template: [process.execPath, 'train.mjs'],
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      max_runs: 1, max_wall_time_sec: 30, max_total_wall_time_sec: 60,
    });

    // 2. mlctl study approve fails closed when confirm declines (and succeeds when approved).
    await assert.rejects(runMlctl(['study', 'approve', study.id, '--project', f.root], { confirm: async () => false }), /declined/i);

    // 3. Pi experiment_run rejects action='plan' on autonomous studies (no stray worktree-less run).
    const planTools = agentTools(f.store, async () => true, { mode: 'plan' });
    const expTool = planTools.find(t => t.name === 'experiment_run')!;
    await assert.rejects(expTool.execute('auto-plan', {
      action: 'plan', study_id: study.id,
      spec: { name: 'stray', command: [process.execPath, 'train.mjs'], metric: 'val_acc', direction: 'maximize', protocol: { dataset: 'd', split: 'v', evaluation: 'e' }, timeout_seconds: 10 },
    }, undefined, undefined, {} as never), /Autonomous studies/);
    assert.equal(f.store.list('runs').length, 0);

    // 4. Pi /study-step --run opens native Pi confirmation modal for study approval, then unlock approval, then dispatches prompt in act mode!
    const commands = new Map<string, any>();
    const dialogs: string[] = [];
    const userMessages: string[] = [];
    const access = { mode: 'discuss' as 'discuss' | 'plan' | 'act' };
    const ext = createWorkbenchExtension({
      store: f.store,
      access,
      executeCommand: (args, confirm, out) => executeCli(f.store, args, confirm, out),
      onConfirmReady: () => {},
      getContext: async () => '',
    });
    ext({
      on: () => {},
      registerCommand: (name: string, cmd: any) => commands.set(name, cmd),
      sendMessage: () => {},
      sendUserMessage: (msg: string) => userMessages.push(msg),
    } as never);
    const ctx = {
      hasUI: true,
      ui: {
        confirm: async (_title: string, body: string) => { dialogs.push(body); return true; },
        setStatus: () => {},
        notify: () => {},
        setTitle: () => {},
        setHeader: () => {},
        setWidget: () => {},
      },
    };
    const studyStepCmd = commands.get('study-step');
    // First call: needs_approval -> triggers Pi study-approval modal and approves!
    await studyStepCmd.handler(`${study.id} --run`, ctx);
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0]!, /Approve autonomous study/);
    assert.ok(f.store.study(study.id).config?.approved_at);

    // Propose an unlock patch and verify /study-step --run opens the Pi unlock approval modal!
    const patchFile = join(f.root, 'eval-fix.patch');
    writeFileSync(patchFile, [
      'diff --git a/eval.mjs b/eval.mjs',
      '--- a/eval.mjs',
      '+++ b/eval.mjs',
      '@@ -1 +1 @@',
      '-console.log("eval");',
      '+console.log("eval-fixed");',
      '',
    ].join('\n'));
    proposeStudyUnlock(f.store, study.id, patchFile, 'Fix eval via Pi modal');
    await studyStepCmd.handler(`${study.id} --run`, ctx);
    assert.equal(dialogs.length, 2);
    assert.match(dialogs[1]!, /Approve immutable_paths unlock/);
    assert.equal(f.store.study(study.id).protocol_epoch, 2);

    // In discuss mode, /study-step --run must NOT trigger a model turn.
    await studyStepCmd.handler(`${study.id} --run`, ctx);
    assert.equal(userMessages.length, 0);

    // In act mode, /study-step --run dispatches the bounded fresh-turn prompt!
    access.mode = 'act';
    await studyStepCmd.handler(`${study.id} --run`, ctx);
    assert.equal(userMessages.length, 1);
    assert.match(userMessages[0]!, /Autonomous Study Iteration #1/);

    // 5. runAutonomousStudyLoop runs bounded iterations and stops automatically on budget_exhausted.
    const loopRes = await runAutonomousStudyLoop(f.store, study.id, {
      maxIterations: 5,
      runIteration: async () => {
        prepareAutonomousRun(f.store, study.id, {
          name: 'iter-1', metric: 'val_acc', direction: 'maximize',
          protocol: { dataset: 'd1', split: 'val', evaluation: 'top1' },
        });
      },
    });
    assert.equal(loopRes.iterations_executed, 1);
    assert.equal(loopRes.stopped_reason, 'budget_exhausted');
  } finally { f.cleanup(); }
});

test('Tier 1 watchdogs ignore recovered CUDA OOM, non-loss null JSONL fields, and unrelated GPU processes', () => {
  const idle = createIdleTracker(0);
  // 1. Recoverable CUDA OOM followed by retry/step progress does not kill the run.
  const recoveredOom = evaluateTier1Watchdogs({
    elapsedSec: 20, timeoutSec: 600, nowMs: 20_000,
    logTail: 'RuntimeError: CUDA out of memory. Tried to allocate 2 GiB\nCaught OOM, retrying with batch_size=16\nstep=5 train_loss=1.2',
    rawMetricsJsonl: '', gpuSample: null, cpuTicks: 100, outputBytes: 200, hasStepOne: true, idle,
  });
  assert.equal(recoveredOom, null);

  // 2. Non-loss null field in metrics.jsonl does not false-positive nan_inf, while null train_loss still triggers.
  const benignNull = evaluateTier1Watchdogs({
    elapsedSec: 20, timeoutSec: 600, nowMs: 20_000,
    logTail: '', rawMetricsJsonl: '{"step":1,"metrics":{"note":null,"train_loss":0.5}}\n',
    gpuSample: null, cpuTicks: 120, outputBytes: 250, hasStepOne: true, idle,
  });
  assert.equal(benignNull, null);
  const lossNull = evaluateTier1Watchdogs({
    elapsedSec: 20, timeoutSec: 600, nowMs: 20_000,
    logTail: '', rawMetricsJsonl: '{"step":1,"metrics":{"train_loss":null}}\n',
    gpuSample: null, cpuTicks: 120, outputBytes: 250, hasStepOne: true, idle,
  });
  assert.equal(lossNull?.code, 'nan_inf');

  // 3. Unrelated process using GPU (process_on_gpu: false) does not mask a hung job from gpu_cpu_idle.
  const idleGpu = createIdleTracker(0);
  evaluateTier1Watchdogs({
    elapsedSec: 10, timeoutSec: 600, nowMs: 10_000, logTail: '', rawMetricsJsonl: '',
    gpuSample: { gpu_util_pct: 95, vram_used_mib: 4000, vram_total_mib: 8000, process_on_gpu: false },
    cpuTicks: 50, outputBytes: 100, hasStepOne: true, idle: idleGpu,
    config: { startup_grace_sec: 10, idle_window_sec: 100 },
  });
  const hung = evaluateTier1Watchdogs({
    elapsedSec: 120, timeoutSec: 600, nowMs: 120_000, logTail: '', rawMetricsJsonl: '',
    gpuSample: { gpu_util_pct: 95, vram_used_mib: 4000, vram_total_mib: 8000, process_on_gpu: false },
    cpuTicks: 50, outputBytes: 100, hasStepOne: true, idle: idleGpu,
    config: { startup_grace_sec: 10, idle_window_sec: 100 },
  });
  assert.equal(hung?.code, 'gpu_cpu_idle');
});

test('mlctl run approve, study approve-unlock TOCTOU binding, and cancel --orphan approval gate', async () => {
  // 1. mlctl run approve rejects when source file changes while confirmation is pending (and shows Source digest).
  const f = fixture();
  try {
    const run = propose(f.store, f.study.id, spec());
    let seenPrompt = '';
    await assert.rejects(
      runMlctl(['run', 'approve', run.id, '--project', f.root], {
        confirm: async msg => {
          seenPrompt = msg;
          writeFileSync(join(f.root, 'model.py'), '# mutated while waiting for human confirmation\n');
          return true;
        },
      }),
      /pending/i,
    );
    assert.match(seenPrompt, /Source digest:/);
    assert.equal(f.store.run(run.id).status, 'proposed');

    // 2. mlctl cancel --orphan fails closed on non-TTY without explicit approval (even with --yes).
    await assert.rejects(
      runMlctl(['cancel', run.id, '--orphan', '--yes', '--project', f.root]),
      /interactive terminal|TTY/i,
    );
  } finally { f.cleanup(); }

  // 3. mlctl study approve-unlock rejects when pending_unlock is swapped while confirmation is pending.
  const g = gitBench();
  try {
    const study = createAutonomousStudy(g.store, {
      title: 'Unlock TOCTOU', hypothesis: 'Reject swapped patch',
      command_template: [process.execPath, 'train.mjs'],
      immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs'],
      max_runs: 3, max_wall_time_sec: 30, max_total_wall_time_sec: 90,
    });
    approveAutonomousStudy(g.store, study.id);
    const patch1 = join(g.root, 'p1.patch');
    const patch2 = join(g.root, 'p2.patch');
    writeFileSync(patch1, 'diff --git a/eval.mjs b/eval.mjs\n--- a/eval.mjs\n+++ b/eval.mjs\n@@ -1 +1 @@\n-console.log("eval");\n+console.log("eval-v1");\n');
    writeFileSync(patch2, 'diff --git a/eval.mjs b/eval.mjs\n--- a/eval.mjs\n+++ b/eval.mjs\n@@ -1 +1 @@\n-console.log("eval");\n+console.log("eval-v2");\n');
    proposeStudyUnlock(g.store, study.id, patch1, 'First patch');
    await assert.rejects(
      runMlctl(['study', 'approve-unlock', study.id, '--project', g.root], {
        confirm: async () => {
          // Concurrent swap of pending unlock proposal while human confirmation is pending.
          rejectStudyUnlock(g.store, study.id, 'swapped');
          proposeStudyUnlock(g.store, study.id, patch2, 'Swapped patch');
          return true;
        },
      }),
      /changed while approval was pending/i,
    );
    assert.equal(g.store.study(study.id).protocol_epoch, 1);
  } finally { g.cleanup(); }
});

test('post-unlock epoch-2 promotion/auto_promote succeeds after clearing epoch-1 baseline, and fresh-turn prompt includes structured packet sections', async () => {
  const g = gitBench();
  try {
    writeFileSync(join(g.root, 'train.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'val_acc', value: 0.88, step: 1 }) + '\\n');",
    ].join('\n') + '\n');
    mkdirSync(join(g.root, 'research'), { recursive: true });
    writeFileSync(join(g.root, 'research', 'summary.md'), '# Research Summary\nEpoch 1 baseline established.\n');
    execFileSync('git', ['add', 'train.mjs', 'research/summary.md'], { cwd: g.root, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['commit', '-m', 'emit metric and summary'], { cwd: g.root, stdio: ['ignore', 'pipe', 'pipe'] });

    const study = createAutonomousStudy(g.store, {
      title: 'Post-Unlock Promote', hypothesis: 'Epoch 2 promotes cleanly',
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
      immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs'],
      max_runs: 5, max_wall_time_sec: 30, max_total_wall_time_sec: 150,
      auto_promote: true,
    });
    approveAutonomousStudy(g.store, study.id);

    // Complete and promote an epoch-1 baseline run.
    const r1 = prepareAutonomousRun(g.store, study.id, { name: 'epoch1-base', seed: 1 });
    launch(g.store, r1.id);
    const done1 = await settled(g.store, r1.id);
    assert.equal(done1.status, 'completed');
    assert.equal(g.store.study(study.id).root_run_id, r1.id);

    // Unlock eval.mjs -> bumps protocol_epoch to 2 and clears stale epoch-1 baseline pointers.
    const patchFile = join(g.root, 'unlock.patch');
    writeFileSync(patchFile, 'diff --git a/eval.mjs b/eval.mjs\n--- a/eval.mjs\n+++ b/eval.mjs\n@@ -1 +1 @@\n-console.log("eval");\n+console.log("eval-v2");\n');
    proposeStudyUnlock(g.store, study.id, patchFile, 'Fix eval');
    const unlocked = approveStudyUnlock(g.store, study.id);
    assert.equal(unlocked.new_epoch, 2);
    assert.equal(unlocked.study.root_run_id, null);
    assert.equal(unlocked.study.baseline_run_ids, null);

    // Launch an epoch-2 run: auto_promote succeeds without cross-epoch deadlock!
    const r2 = prepareAutonomousRun(g.store, study.id, { name: 'epoch2-cand', seed: 1 });
    writeFileSync(join(resolve(g.root, r2.worktree_path!), 'train.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "// epoch 2 tweak",
      "writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'train_loss', value: 0.9, step: 1 }) + '\\n' + JSON.stringify({ name: 'train_loss', value: 0.3, step: 2 }) + '\\n' + JSON.stringify({ name: 'val_acc', value: 0.91, step: 2 }) + '\\n');",
    ].join('\n') + '\n');
    launch(g.store, r2.id);
    const done2 = await settled(g.store, r2.id);
    assert.equal(done2.status, 'completed');
    assert.equal(g.store.study(study.id).root_run_id, r2.id);
    assert.deepEqual(g.store.study(study.id).baseline_run_ids, [r2.id]);
    assert.equal(findPromotableCandidates(g.store, study.id).length, 0);

    // Verify fresh-turn prompt includes runs_tree, latest_run.diagnostics, latest_run.diff_excerpt, and research_summary.
    computeAndSaveDiagnostics(g.store, r2.id);
    const packet = buildStudyStatePacket(g.store, study.id);
    assert.match(packet.prompt, /## runs_tree/);
    assert.match(packet.prompt, new RegExp(r2.id));
    assert.match(packet.prompt, /## latest_run\.diagnostics/);
    assert.match(packet.prompt, /"loss_slope_overall"/);
    assert.match(packet.prompt, /## latest_run\.diff_excerpt/);
    assert.match(packet.prompt, /epoch 2 tweak/);
    assert.match(packet.prompt, /## research_summary/);
    assert.match(packet.prompt, /Epoch 1 baseline established/);
  } finally { g.cleanup(); }
});

test('store.events({ since_seq }) paginates oldest unseen events in ascending order, and compareRunsStatistical handles corrupt evidence gracefully', () => {
  const f = fixture();
  try {
    const startSeq = f.store.events({ limit: 1 }).at(-1)?.seq ?? 0;
    for (let i = 1; i <= 10; i++) {
      f.store.event('test.tick', 'agg-1', { n: i });
    }
    // Asking for since_seq = startSeq + 2 with limit = 3 must return events 3, 4, 5 (not 8, 9, 10!).
    const page1 = f.store.events({ since_seq: startSeq + 2, limit: 3 });
    assert.deepEqual(page1.map(e => (e.payload as { n: number }).n), [3, 4, 5]);
    const page2 = f.store.events({ since_seq: page1.at(-1)!.seq, limit: 3 });
    assert.deepEqual(page2.map(e => (e.payload as { n: number }).n), [6, 7, 8]);

    // Corrupt evidence artifact returns insufficient_information instead of crashing compareRunsStatistical.
    const r1 = propose(f.store, f.study.id, spec());
    const r2 = propose(f.store, f.study.id, spec());
    for (const [run, val] of [[r1, 0.7], [r2, 0.8]] as const) {
      run.status = 'completed';
      f.store.put('runs', run);
      mkdirSync(runDirectory(f.store, run.id), { recursive: true });
      writeFileSync(join(runDirectory(f.store, run.id), 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'accuracy', value: val, step: 1 }] }));
      ingest(f.store, run.id);
    }
    const savedR2 = f.store.run(r2.id);
    writeFileSync(resolve(f.root, savedR2.metrics_evidence!.artifact), '{"corrupted":true}');
    const cmp = compareRunsStatistical(f.store, [r1.id], [r2.id]);
    assert.equal(cmp.compatibility, 'insufficient_information');
    assert.ok(cmp.reasons.some(r => /unreadable|changed/i.test(r)));
  } finally { f.cleanup(); }
});

test('concurrent mlctl run launch on the same autonomous worktree run serializes cleanly and returns one job', async () => {
  const g = gitBench();
  try {
    writeFileSync(join(g.root, 'train.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'val_acc', value: 0.85, step: 1 }) + '\\n');",
    ].join('\n') + '\n');
    execFileSync('git', ['add', 'train.mjs'], { cwd: g.root, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['commit', '-m', 'train script'], { cwd: g.root, stdio: ['ignore', 'pipe', 'pipe'] });

    const study = createAutonomousStudy(g.store, {
      title: 'Concurrent Launch', hypothesis: 'Single job on race',
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'top1' },
      immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs'],
      max_runs: 3, max_wall_time_sec: 30, max_total_wall_time_sec: 90,
    });
    approveAutonomousStudy(g.store, study.id);
    const run = prepareAutonomousRun(g.store, study.id, { name: 'race-run', seed: 1 });
    writeFileSync(join(resolve(g.root, run.worktree_path!), 'train.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "// concurrent edit",
      "writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'val_acc', value: 0.86, step: 1 }) + '\\n');",
    ].join('\n') + '\n');

    const spawnLaunch = () => new Promise<{ code: number | null; stdout: string; stderr: string }>(res => {
      const child = spawn(process.execPath, [resolve('dist/mlctl.js'), 'run', 'launch', run.id, '--project', g.root, '--json'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, MLSTACK_PYTHON: '/nonexistent/mlstack-review-tests' },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', d => { stdout += d.toString(); });
      child.stderr.on('data', d => { stderr += d.toString(); });
      child.on('close', code => res({ code, stdout, stderr }));
    });

    const [a, b] = await Promise.all([spawnLaunch(), spawnLaunch()]);
    assert.equal(a.code, 0, `launch A failed: ${a.stderr}`);
    assert.equal(b.code, 0, `launch B failed: ${b.stderr}`);
    const jobA = (JSON.parse(a.stdout.trim()) as { job: { id: string } }).job.id;
    const jobB = (JSON.parse(b.stdout.trim()) as { job: { id: string } }).job.id;
    assert.equal(jobA, jobB);
    const done = await settled(g.store, run.id);
    assert.equal(done.status, 'completed');
  } finally { g.cleanup(); }
});

test('OOM watchdog triggers on error lines mentioning batch_size=/step= and ignores stderr OOM once metrics advance', () => {
  // 1. Fatal OOM line containing batch_size= and step= on the same line must still trigger cuda_oom.
  const idleFatal = createIdleTracker(0);
  const fatal = evaluateTier1Watchdogs({
    elapsedSec: 15, timeoutSec: 600, nowMs: 15_000,
    logTail: 'RuntimeError: CUDA out of memory at step=1 (batch_size=128). Tried to allocate 4 GiB',
    rawMetricsJsonl: '', gpuSample: null, cpuTicks: 100, outputBytes: 200, hasStepOne: true, idle: idleFatal,
  });
  assert.equal(fatal?.code, 'cuda_oom');

  // 2. OOM on stderr followed by a newer metric step logged in metrics.jsonl (with timestamp > stderrMtimeMs) is treated as recovered.
  const idleRec = createIdleTracker(0);
  const recoveredByTs = evaluateTier1Watchdogs({
    elapsedSec: 25, timeoutSec: 600, nowMs: 25_000,
    logTail: 'epoch=1\nRuntimeError: CUDA out of memory',
    stdoutTail: 'epoch=1\n',
    stderrTail: 'RuntimeError: CUDA out of memory\n',
    stderrMtimeMs: 10_000,
    rawMetricsJsonl: '{"name":"train_loss","value":0.4,"step":2,"timestamp":12000}\n',
    gpuSample: null, cpuTicks: 150, outputBytes: 300, hasStepOne: true, idle: idleRec,
  });
  assert.equal(recoveredByTs, null);

  // 3. OOM first observed at step=1, then subsequent poll sees step=2 in metrics.jsonl -> recovered.
  const idleStep = createIdleTracker(0);
  const firstPoll = evaluateTier1Watchdogs({
    elapsedSec: 20, timeoutSec: 600, nowMs: 20_000,
    logTail: 'RuntimeError: CUDA out of memory',
    stderrTail: 'RuntimeError: CUDA out of memory\n',
    rawMetricsJsonl: '{"name":"train_loss","value":0.8,"step":1}\n',
    gpuSample: null, cpuTicks: 120, outputBytes: 200, hasStepOne: true, idle: idleStep,
  });
  assert.equal(firstPoll?.code, 'cuda_oom');
  const secondPoll = evaluateTier1Watchdogs({
    elapsedSec: 25, timeoutSec: 600, nowMs: 25_000,
    logTail: 'RuntimeError: CUDA out of memory',
    stderrTail: 'RuntimeError: CUDA out of memory\n',
    rawMetricsJsonl: '{"name":"train_loss","value":0.8,"step":1}\n{"name":"train_loss","value":0.6,"step":2}\n',
    gpuSample: null, cpuTicks: 140, outputBytes: 260, hasStepOne: true, idle: idleStep,
  });
  assert.equal(secondPoll, null);
});

test('detached worker honors promote_require_ci during auto_promote and blocks noisy n>=5 candidates', async () => {
  const g = gitBench();
  try {
    writeFileSync(join(g.root, 'train.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "const vals = { '1': 0.90, '2': 0.72, '3': 0.89, '4': 0.73, '5': 0.86 };",
      "const seed = process.env.MLSTACK_SEED || '1';",
      "writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'val_acc', value: vals[seed] ?? 0.80, step: 1 }) + '\\n');",
    ].join('\n') + '\n');
    execFileSync('git', ['add', 'train.mjs'], { cwd: g.root, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['commit', '-m', 'noisy seed script'], { cwd: g.root, stdio: ['ignore', 'pipe', 'pipe'] });

    const study = createAutonomousStudy(g.store, {
      title: 'Detached CI Gate', hypothesis: 'Detached worker must not bypass promote_require_ci',
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'top1' },
      immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs'],
      max_runs: 12, max_wall_time_sec: 30, max_total_wall_time_sec: 300,
      promote_after_seeds: 5,
      promote_require_ci: true,
      auto_promote: true,
    });
    approveAutonomousStudy(g.store, study.id);

    // Seed 5 baseline runs (mean 0.80) in the ledger.
    const baseIds: string[] = [];
    for (let s = 1; s <= 5; s++) {
      const r = prepareAutonomousRun(g.store, study.id, { name: `base-${s}`, seed: s });
      const rec = g.store.run(r.id);
      rec.status = 'completed';
      g.store.put('runs', rec);
      mkdirSync(runDirectory(g.store, r.id), { recursive: true });
      writeFileSync(join(runDirectory(g.store, r.id), 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.80, step: 1 }] }));
      ingest(g.store, r.id);
      baseIds.push(r.id);
    }
    g.store.transaction(() => {
      const s = g.store.study(study.id);
      s.root_run_id = baseIds[0]!;
      s.baseline_run_ids = baseIds;
      g.store.put('studies', s);
    });

    // Launch 5th noisy candidate via real detached worker while seeds 1..4 share the exact same candidate source_digest
    // (means: candidate 0.82 > baseline 0.80, but high variance [0.90, 0.72, 0.89, 0.73, 0.86] => 95% CI crosses 0).
    const candSource = [
      "import { writeFileSync } from 'node:fs';",
      "// candidate variant",
      "const vals = { '1': 0.90, '2': 0.72, '3': 0.89, '4': 0.73, '5': 0.86 };",
      "const seed = process.env.MLSTACK_SEED || '1';",
      "writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'val_acc', value: vals[seed] ?? 0.80, step: 1 }) + '\\n');",
    ].join('\n') + '\n';

    const candRuns: string[] = [];
    const candVals: Record<number, number> = { 1: 0.90, 2: 0.72, 3: 0.89, 4: 0.73 };
    // Create the 5th run first to grab its exact committed provenance after writing candSource,
    // then seed runs 1..4 with identical source_digest and launch run 5 in a real detached worker.
    const r5 = prepareAutonomousRun(g.store, study.id, { name: 'cand-5', seed: 5 });
    writeFileSync(join(resolve(g.root, r5.worktree_path!), 'train.mjs'), candSource);
    const { provenance } = await import('../src/provenance.js');
    const candProv = provenance(resolve(g.root, r5.worktree_path!), r5.spec);

    for (let s = 1; s <= 4; s++) {
      const r = prepareAutonomousRun(g.store, study.id, { name: `cand-${s}`, seed: s });
      const rec = g.store.run(r.id);
      rec.provenance = { ...candProv };
      rec.status = 'completed';
      g.store.put('runs', rec);
      mkdirSync(runDirectory(g.store, r.id), { recursive: true });
      writeFileSync(join(runDirectory(g.store, r.id), 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: candVals[s]!, step: 1 }] }));
      ingest(g.store, r.id);
      candRuns.push(r.id);
    }
    candRuns.push(r5.id);

    launch(g.store, r5.id);
    const done5 = await settled(g.store, r5.id);
    assert.equal(done5.status, 'completed');
    assert.equal(done5.ingestion, 'complete');

    // Detached worker must NOT have auto-promoted the noisy candidate!
    const afterStudy = g.store.study(study.id);
    assert.equal(afterStudy.root_run_id, baseIds[0]);
    assert.deepEqual(afterStudy.baseline_run_ids, baseIds);
  } finally { g.cleanup(); }
});
