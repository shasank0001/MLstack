import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.js';
import { approve, ingest, propose, runDirectory } from '../src/core.js';
import { approveAutonomousStudy, createAutonomousStudy, evaluatePromotionGate, prepareAutonomousRun, promoteCandidate } from '../src/study.js';
import { launch } from '../src/supervisor.js';
import { createIdleTracker, evaluateTier1Watchdogs, evaluateTier2Watchdogs } from '../src/watchdogs.js';
import { computeAndSaveDiagnostics } from '../src/diagnostics.js';
import { applyRetentionPolicy } from '../src/retention.js';
import { publishToSinks, type TelemetrySink } from '../src/telemetry-sink.js';
import { runMlctl } from '../mlctl.js';
import { fixture, spec, settled, commitGitFixture } from './fixtures.js';

process.env.MLSTACK_PYTHON = '/nonexistent/mlstack-v07-tests';

test('Tier 1 watchdogs detect CUDA OOM, NaN/Inf, and sustained GPU+CPU/stdout idle with startup grace', () => {
  const idle = createIdleTracker(0);
  // CUDA OOM
  const oom = evaluateTier1Watchdogs({
    elapsedSec: 5, timeoutSec: 60, nowMs: 5000,
    logTail: 'RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB',
    rawMetricsJsonl: '', gpuSample: null, cpuTicks: 10, outputBytes: 100, hasStepOne: false, idle,
  });
  assert.equal(oom?.tier, 1);
  assert.equal(oom?.code, 'cuda_oom');

  // NaN/Inf in JSONL
  const nan = evaluateTier1Watchdogs({
    elapsedSec: 5, timeoutSec: 60, nowMs: 5000,
    logTail: '', rawMetricsJsonl: '{"name":"train_loss","value":NaN,"step":3}\n',
    gpuSample: null, cpuTicks: 10, outputBytes: 100, hasStepOne: true, idle,
  });
  assert.equal(nan?.tier, 1);
  assert.equal(nan?.code, 'nan_inf');

  // Idle watchdog respects startup grace and active CPU/stdout
  const idle2 = createIdleTracker(0);
  assert.equal(evaluateTier1Watchdogs({
    elapsedSec: 20, timeoutSec: 600, nowMs: 20000,
    logTail: '', rawMetricsJsonl: '', gpuSample: { gpu_util_pct: 0, vram_used_mib: 100, vram_total_mib: 8000 },
    cpuTicks: 50, outputBytes: 100, hasStepOne: false, idle: idle2,
    config: { startup_grace_sec: 60, idle_window_sec: 180 },
  }), null);
  // Still active because CPU ticks advanced
  assert.equal(evaluateTier1Watchdogs({
    elapsedSec: 250, timeoutSec: 600, nowMs: 250000,
    logTail: '', rawMetricsJsonl: '', gpuSample: { gpu_util_pct: 0, vram_used_mib: 100, vram_total_mib: 8000 },
    cpuTicks: 75, outputBytes: 100, hasStepOne: true, idle: idle2,
    config: { startup_grace_sec: 60, idle_window_sec: 180 },
  }), null);
  // Now stalled for 185s with GPU=0%, CPU unchanged, stdout unchanged -> triggers!
  const stalled = evaluateTier1Watchdogs({
    elapsedSec: 440, timeoutSec: 600, nowMs: 440000,
    logTail: '', rawMetricsJsonl: '', gpuSample: { gpu_util_pct: 0, vram_used_mib: 100, vram_total_mib: 8000 },
    cpuTicks: 75, outputBytes: 100, hasStepOne: true, idle: idle2,
    config: { startup_grace_sec: 60, idle_window_sec: 180 },
  });
  assert.equal(stalled?.tier, 1);
  assert.equal(stalled?.code, 'gpu_cpu_idle');
});

test('Tier 2 watchdogs detect divergence, flatlining, study wall-time cap, and opt-in 25% baseline pruning', () => {
  // Divergence
  const div = evaluateTier2Watchdogs({
    points: [
      { name: 'train_loss', value: 1.0, step: 1 },
      { name: 'train_loss', value: 0.9, step: 2 },
      { name: 'train_loss', value: 12.0, step: 3 },
      { name: 'train_loss', value: 15.0, step: 4 },
      { name: 'train_loss', value: 20.0, step: 5 },
    ],
    primaryMetric: 'val_loss', direction: 'minimize',
  });
  assert.equal(div?.tier, 2);
  assert.equal(div?.code, 'divergence');

  // Flatlining
  const flatPts = Array.from({ length: 12 }, (_, i) => ({ name: 'train_loss', value: 2.5, step: i + 1 }));
  const flat = evaluateTier2Watchdogs({ points: flatPts, primaryMetric: 'val_loss', direction: 'minimize' });
  assert.equal(flat?.tier, 2);
  assert.equal(flat?.code, 'flatline');

  // Study wall-time cap
  const cap = evaluateTier2Watchdogs({
    points: [], primaryMetric: 'val_loss', direction: 'minimize',
    studyWallTimeSec: 601, maxTotalWallTimeSec: 600,
  });
  assert.equal(cap?.code, 'study_wall_time');

  // Opt-in 25% baseline pruning: disabled by default, triggers when enabled
  const basePts = [
    { name: 'val_loss', value: 2.0, step: 25 },
    { name: 'val_loss', value: 1.5, step: 100 },
  ];
  const badPts = [{ name: 'val_loss', value: 3.0, step: 30 }];
  assert.equal(evaluateTier2Watchdogs({
    points: badPts, primaryMetric: 'val_loss', direction: 'minimize', baselinePoints: basePts,
  }), null, 'Baseline pruning must be opt-in');
  const pruned = evaluateTier2Watchdogs({
    points: badPts, primaryMetric: 'val_loss', direction: 'minimize', baselinePoints: basePts,
    config: { enable_baseline_pruning: true },
  });
  assert.equal(pruned?.code, 'baseline_pruned');
});

test('worker terminates run on live NaN log, writes diagnostics.json and wakeups.jsonl, and exposes mlctl runs tree', async () => {
  const f = fixture();
  try {
    const run = propose(f.store, f.study.id, spec(`
      console.log('step=1 train_loss=nan');
      setTimeout(() => {}, 30000);
    `));
    run.spec.timeout_seconds = 15;
    f.store.put('runs', run);
    approve(f.store, run.id);
    launch(f.store, run.id);
    const done = await settled(f.store, run.id, 15000);
    assert.equal(done.status, 'cancelled');
    const job = f.store.jobFor(run.id)!;
    assert.equal(job.watchdog_trigger?.code, 'nan_inf');
    assert.ok(existsSync(join(runDirectory(f.store, run.id), 'diagnostics.json')));
    assert.ok(done.diagnostics?.flags.includes('watchdog:nan_inf'));
    assert.ok(existsSync(join(f.store.state, 'wakeups.jsonl')));
    const wakeups = readFileSync(join(f.store.state, 'wakeups.jsonl'), 'utf8');
    assert.match(wakeups, /watchdog\.triggered/);
    assert.match(wakeups, /run\.settled/);

    const tree = (await runMlctl(['runs', 'tree', '--project', f.root, '--study', f.study.id])).output as {
      tree: { id: string; diagnostics_summary: { flags: string[] } | null }[];
    };
    assert.equal(tree.tree[0]?.id, run.id);
    assert.ok(tree.tree[0]?.diagnostics_summary?.flags.includes('watchdog:nan_inf'));
  } finally { f.cleanup(); }
});

test('multi-seed promotion gate, worktree/checkpoint retention policy, and pluggable telemetry sink', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-v07-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("train");\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    commitGitFixture(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Multi-seed Study', hypothesis: 'Confirm over 2 seeds',
        command_template: [process.execPath, 'train.mjs'],
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 10, max_wall_time_sec: 30, max_total_wall_time_sec: 300,
        promote_after_seeds: 2,
        keep_top_k: 1,
      });
      approveAutonomousStudy(store, study.id);

      const finish = (name: string, valAcc: number, seed: number, editTrain?: string) => {
        const run = prepareAutonomousRun(store, study.id, {
          name, metric: 'val_acc', direction: 'maximize', seed,
          protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
        });
        if (editTrain) {
          writeFileSync(join(resolve(root, run.worktree_path!), 'train.mjs'), editTrain);
        }
        const dir = runDirectory(store, run.id);
        mkdirSync(join(dir, 'checkpoints'), { recursive: true });
        writeFileSync(join(dir, 'checkpoints', 'model.bin'), 'x'.repeat(2048));
        writeFileSync(join(dir, 'diff.patch'), 'diff --git a/train.mjs b/train.mjs\n');
        writeFileSync(join(dir, 'metrics.json'), JSON.stringify({
          schema_version: 1,
          metrics: [
            { name: 'train_loss', value: 0.9, step: 1 },
            { name: 'train_loss', value: 0.3, step: 2 },
            { name: 'val_loss', value: 0.7, step: 2 },
            { name: 'val_acc', value: valAcc, step: 2 },
          ],
        }));
        run.status = 'completed';
        if (editTrain) {
          // Give edited runs a distinct source_digest from baseline.
          run.provenance = { ...run.provenance!, source_digest: `digest-${editTrain}` };
        }
        store.put('runs', run);
        ingest(store, run.id);
        computeAndSaveDiagnostics(store, run.id);
        return store.run(run.id);
      };

      const base = finish('baseline', 0.70, 1);
      const updatedStudy = store.study(study.id);
      updatedStudy.root_run_id = base.id;
      store.put('studies', updatedStudy);

      const loser = finish('loser', 0.65, 1, 'loser-code');
      const cand1 = finish('cand-s1', 0.85, 1, 'winner-code');
      const cand2 = finish('cand-s2', 0.87, 2, 'winner-code');

      // Diagnostics computed loss slope and train/val gap.
      assert.ok(cand1.diagnostics && cand1.diagnostics.loss_slope_overall! < 0);
      assert.equal(cand1.diagnostics?.train_val_gap, 0.4);
      assert.ok(cand1.diagnostics?.flags.includes('overfitting_gap'));

      // Single seed fails promote_after_seeds=2 gate.
      const singleGate = evaluatePromotionGate(store, study.id, [cand1.id]);
      assert.equal(singleGate.eligible, false);
      assert.match(singleGate.reasons.join(' '), /2 distinct seeds/);

      // Two distinct seeds with identical source_digest pass and update study.root_run_id!
      const promoted = promoteCandidate(store, study.id, [cand1.id, cand2.id]);
      assert.equal(promoted.gate.eligible, true);
      assert.equal(promoted.study.root_run_id, cand1.id);

      // Retention policy keeps baseline (cand1), top-1 (cand2), latest (cand2) and prunes loser's checkpoint & worktree!
      const dry = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: true });
      assert.ok(dry.pruned_checkpoints.includes(loser.id));
      assert.ok(dry.pruned_worktrees.includes(loser.id));
      assert.ok(existsSync(resolve(root, loser.worktree_path!)), 'dryRun must not delete files');

      const applied = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: false });
      assert.ok(applied.pruned_checkpoints.includes(loser.id));
      assert.ok(applied.pruned_worktrees.includes(loser.id));
      assert.ok(applied.bytes_freed >= 2048);
      assert.ok(!existsSync(join(runDirectory(store, loser.id), 'checkpoints')));
      assert.ok(!existsSync(resolve(root, loser.worktree_path!)));
      assert.ok(existsSync(join(runDirectory(store, cand1.id), 'checkpoints', 'model.bin')));

      // Pluggable telemetry sink publishes cleanly and records sink_status.
      const published: string[] = [];
      const mockSink: TelemetrySink = {
        name: 'mock-sink',
        async publish(_store, runId) {
          published.push(runId);
          return { sink: 'mock-sink', ok: true };
        },
      };
      const sinkRes = await publishToSinks(store, cand1.id, [mockSink]);
      assert.equal(sinkRes[0]?.ok, true);
      assert.deepEqual(published, [cand1.id]);
      assert.equal(store.run(cand1.id).sink_status?.['mock-sink']?.status, 'synced');
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
