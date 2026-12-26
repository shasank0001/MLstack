import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.js';
import { createStudy, ingest, propose, runDirectory } from '../src/core.js';
import {
  approveAutonomousStudy,
  completeStudy,
  createAutonomousStudy,
  evaluatePromotionGate,
  prepareAutonomousRun,
  resumeStudy,
  stopStudy,
} from '../src/study.js';
import { computeAndSaveDiagnostics } from '../src/diagnostics.js';
import { buildStudyStatePacket } from '../src/study-driver.js';
import { compareRunsStatistical } from '../src/compare.js';
import { computeStepsPerSec, evaluateTier2Watchdogs, parseGpuCsv } from '../src/watchdogs.js';
import { probeSandboxCapabilities, wrapCommandWithSandbox } from '../src/sandbox.js';
import { launch } from '../src/supervisor.js';
import { readEventWakeups } from '@mlstack/engine';
import { publishToSinks, resolveConfiguredSinks, TrackioTelemetrySink } from '../src/telemetry-sink.js';
import { renderStudyReportHtml } from '../src/report.js';
import { runMlctl } from '../mlctl.js';
import { commitGitFixture } from './fixtures.js';

test('v1.0.1: per-metric throughput, CUDA_VISIBLE_DEVICES filtering, maximize metric slopes, and error_slices diagnostics', () => {
  // Mixed epoch-indexed val_loss (1..3) + step-indexed train_loss (100..500)
  const sps = computeStepsPerSec([
    { name: 'train_loss', value: 2.0, step: 100, timestamp: 1000 },
    { name: 'val_loss', value: 2.1, step: 1, timestamp: 2000 },
    { name: 'train_loss', value: 1.5, step: 500, timestamp: 5000 },
    { name: 'val_loss', value: 1.6, step: 2, timestamp: 6000 },
  ], 5);
  assert.equal(sps, 100); // 400 train steps / 4s = 100 steps/s

  // CUDA_VISIBLE_DEVICES filters multi-GPU nvidia-smi CSV
  const multiGpuCsv = '95, 7000, 8192\n12, 1024, 8192\n';
  const gpu1 = parseGpuCsv(multiGpuCsv, '1');
  assert.deepEqual(gpu1, { gpu_util_pct: 12, vram_used_mib: 1024, vram_total_mib: 8192 });

  // Maximize primary metric slopes + error_slices ingestion
  const root = mkdtempSync(join(tmpdir(), 'mlstack-v12-diag-'));
  try {
    writeFileSync(join(root, 'train.py'), '# dummy\n');
    const store = new Store(root);
    try {
      const study = createStudy(store, 'Maximize Metric', 'Verify accuracy slope & error slices');
      const run = propose(store, study.id, {
        name: 'acc-run',
        command: [process.execPath, '-e', '0'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'ds', split: 'val', evaluation: 'acc' },
        timeout_seconds: 30,
      });
      const cur = store.run(run.id);
      cur.status = 'completed';
      store.put('runs', cur);
      const dir = runDirectory(store, run.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'metrics.jsonl'), [
        JSON.stringify({ name: 'val_acc', value: 0.60, step: 1 }),
        JSON.stringify({ name: 'val_acc', value: 0.72, step: 2 }),
        JSON.stringify({ name: 'val_acc', value: 0.81, step: 3 }),
        JSON.stringify({ name: 'val_acc', value: 0.88, step: 4 }),
      ].join('\n') + '\n');
      writeFileSync(join(dir, 'eval_slices.json'), JSON.stringify({
        schema_version: 1,
        slices: [
          { slice: 'class_cat', metric: 'val_acc', value: 0.94, count: 120 },
          { slice: 'class_rare', metric: 'val_acc', value: 0.42, count: 18, worst_examples: ['img_91', 'img_44'] },
          { slice: 'class_dog', metric: 'val_acc', value: 0.89, count: 115 },
        ],
      }));
      ingest(store, run.id);
      const cached = store.run(run.id);
      assert.equal(cached.summary_metrics?.primary_final, 0.88);
      assert.equal(cached.summary_metrics?.primary_best, 0.88);

      const diag = computeAndSaveDiagnostics(store, run.id);
      assert.equal(diag.primary_metric, 'val_acc');
      assert.ok((diag.primary_metric_slope_overall ?? 0) > 0.08);
      assert.ok(diag.flags.includes('primary_metric_improving'));
      assert.ok(diag.flags.includes('has_error_slices'));
      assert.equal(diag.error_slices?.worst_slices[0]?.slice, 'class_rare');
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('v1.1: ledger v3 JSON indexes, events.seq wakeup cursor, and study lifecycle + mlctl commands', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-v12-ledger-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("ok");\n');
    writeFileSync(join(root, 'sample.csv'), 'a,b,label\n1,2,0\n3,4,1\n');
    commitGitFixture(root);

    const store = new Store(root);
    try {
      const schemaVer = store.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string };
      assert.equal(schemaVer.value, '3');
      const idxs = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]).map(r => r.name);
      assert.ok(idxs.includes('idx_runs_study_id'));
      assert.ok(idxs.includes('idx_events_agg_seq'));

      const study = createAutonomousStudy(store, {
        title: 'Lifecycle Study', hypothesis: 'Test stop/resume/complete',
        command_template: [process.execPath, 'train.mjs'],
        immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs'],
        max_runs: 3, max_wall_time_sec: 30, max_total_wall_time_sec: 120,
      });
      const seqBefore = store.latestEventSeq();
      stopStudy(store, study.id, 'pausing overnight');
      assert.equal(store.study(study.id).status, 'stopped');
      resumeStudy(store, study.id, 'resuming');
      assert.equal(store.study(study.id).status, 'active');
      completeStudy(store, study.id, 'done');
      assert.equal(store.study(study.id).status, 'completed');

      const wake = readEventWakeups(store, seqBefore);
      assert.equal(wake.events.filter(e => e.event === 'study.status_changed').length, 3);
      assert.ok(wake.nextSeq > seqBefore);
    } finally { store.close(); }

    // Canonical mlctl commands: dataset inspect, sink list, study candidates, reconcile
    const dsRes = await runMlctl(['--project', root, 'dataset', 'inspect', 'sample.csv', '--label', 'label', '--json']);
    assert.equal(dsRes.code, 0);
    assert.equal((dsRes.output as { format: string }).format, 'csv');

    const sinkRes = await runMlctl(['--project', root, 'sink', 'list', '--json']);
    assert.equal(sinkRes.code, 0);
    assert.deepEqual((sinkRes.output as { configured_sinks: string[] }).configured_sinks, ['mlflow']);

    const recRes = await runMlctl(['--project', root, 'reconcile', '--json']);
    assert.equal(recRes.code, 0);
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('v1.1: Linux bwrap sandbox enforces read-only immutable_paths and network isolation, and required mode fails closed when unavailable', async t => {
  const prevPy = process.env.MLSTACK_PYTHON;
  process.env.MLSTACK_PYTHON = '/nonexistent/mlstack-test-python';
  const root = mkdtempSync(join(tmpdir(), 'mlstack-v12-sandbox-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'eval.mjs'), '// immutable\n');
    writeFileSync(join(root, 'train.mjs'), [
      'import { writeFileSync } from "node:fs";',
      'let immutableBlocked = false;',
      'try { writeFileSync("eval.mjs", "hacked"); } catch { immutableBlocked = true; }',
      'writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: "val_loss", value: immutableBlocked ? 1.0 : 9.9, step: 1 }) + "\\n");',
    ].join('\n') + '\n');
    commitGitFixture(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Sandbox Test', hypothesis: 'Verify kernel RO lock on immutable_paths',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_loss', direction: 'minimize',
        immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs'],
        max_runs: 2, max_wall_time_sec: 30, max_total_wall_time_sec: 120,
        sandbox: { mode: 'auto', allow_network: false },
      });

      // Unit check: required mode fails closed when capabilities say bwrap is unavailable
      assert.throws(() => wrapCommandWithSandbox({
        command: [process.execPath, 'train.mjs'],
        env: process.env,
        cwd: root,
        projectRoot: root,
        runDir: join(store.state, 'runs', 'fake'),
        outputsDir: join(store.state, 'runs', 'fake', 'outputs'),
        checkpointsDir: join(store.state, 'runs', 'fake', 'checkpoints'),
        study: { ...study, config: { ...study.config!, sandbox: { mode: 'required' } } },
        phase: 'train',
        capabilities: { bwrap: false, bwrapNet: false, systemdScope: false, bwrapError: 'blocked' },
      }), /requires Linux sandbox/);

      // Auto mode gracefully falls back with fallback_reason when bwrap unavailable
      const fallback = wrapCommandWithSandbox({
        command: [process.execPath, 'train.mjs'],
        env: process.env,
        cwd: root,
        projectRoot: root,
        runDir: join(store.state, 'runs', 'fake'),
        outputsDir: join(store.state, 'runs', 'fake', 'outputs'),
        checkpointsDir: join(store.state, 'runs', 'fake', 'checkpoints'),
        study,
        phase: 'train',
        capabilities: { bwrap: false, bwrapNet: false, systemdScope: false, bwrapError: 'blocked' },
      });
      assert.equal(fallback.info.effective_mode, 'none');
      assert.match(fallback.info.fallback_reason ?? '', /bwrap unavailable/);

      await t.test('live bwrap isolation', async t => {
        try {
          execFileSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-net', '--die-with-parent', 'true'],
            { timeout: 5000, stdio: 'ignore' });
        } catch {
          return t.skip('Host cannot run bwrap with network isolation');
        }
        const caps = probeSandboxCapabilities(true);
        assert.ok(caps.bwrap && caps.bwrapNet);
        approveAutonomousStudy(store, study.id);
        const run = prepareAutonomousRun(store, study.id, {
          name: 'sandbox-live', command: [process.execPath, 'train.mjs'], metric: 'val_loss', direction: 'minimize',
          protocol: { dataset: 'synth', split: 'val', evaluation: 'loss' }, seed: 1, timeout_seconds: 30,
        });
        launch(store, run.id);
        const waitRes = await runMlctl(['--project', root, 'run', 'wait', run.id, '--timeout', '15', '--json']);
        assert.equal(waitRes.code, 0);
        const settled = store.run(run.id);
        const job = store.jobFor(run.id);
        assert.equal(settled.status, 'completed');
        assert.equal(settled.summary_metrics?.primary_final, 1.0, 'bwrap must kernel-block writes to immutable eval.mjs');
        assert.ok(job?.sandbox?.effective_mode === 'bwrap' || job?.sandbox?.effective_mode === 'bwrap+systemd');
        assert.equal(job?.sandbox?.network_isolated, true);
      });
    } finally { store.close(); }
  } finally {
    if (prevPy === undefined) delete process.env.MLSTACK_PYTHON;
    else process.env.MLSTACK_PYTHON = prevPy;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('v1.2: config-driven Trackio sink publishes via python/trackio_helper.py', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-v12-trackio-'));
  const prevPyPath = process.env.PYTHONPATH;
  try {
    const fakeSite = join(root, 'fake_site');
    mkdirSync(fakeSite, { recursive: true });
    const sinkOut = join(root, 'trackio_logged.json');
    writeFileSync(join(fakeSite, 'trackio.py'), [
      'import json, os',
      '_state = {"logs": []}',
      'class _Run:',
      '    id = "tr-mock-1"',
      'def init(**kwargs):',
      '    _state["init"] = kwargs',
      '    return _Run()',
      'def log(metrics, step=0):',
      '    _state["logs"].append({"step": step, "metrics": metrics})',
      'def finish():',
      `    with open(${JSON.stringify(sinkOut)}, "w") as f: json.dump(_state, f)`,
    ].join('\n') + '\n');
    process.env.PYTHONPATH = prevPyPath ? `${fakeSite}:${prevPyPath}` : fakeSite;

    writeFileSync(join(root, 'train.py'), '# dummy\n');
    const store = new Store(root);
    try {
      writeFileSync(join(store.state, 'sinks.json'), JSON.stringify({
        sinks: ['trackio'],
        trackio: { project: 'mlstack-test-proj', python: 'python3' },
      }));
      const study = createStudy(store, 'Trackio Sink', 'Verify config-driven Trackio sink');
      const run = propose(store, study.id, {
        name: 'trackio-run', command: ['python3', 'train.py'], metric: 'val_loss', direction: 'minimize',
        protocol: { dataset: 'ds', split: 'val', evaluation: 'loss' }, timeout_seconds: 30,
      });
      const r = store.run(run.id);
      r.status = 'completed';
      store.put('runs', r);
      const dir = runDirectory(store, run.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'metrics.jsonl'), JSON.stringify({ name: 'val_loss', value: 1.42, step: 1 }) + '\n');
      ingest(store, run.id);

      const sinks = resolveConfiguredSinks(store, run.id);
      assert.equal(sinks.length, 1);
      assert.ok(sinks[0] instanceof TrackioTelemetrySink);
      const results = await publishToSinks(store, run.id, sinks);
      assert.equal(results[0]?.ok, true);
      assert.equal(store.run(run.id).sink_status?.trackio?.status, 'synced');
      const logged = JSON.parse(readFileSync(sinkOut, 'utf8')) as { init: { project: string }; logs: { step: number; metrics: { val_loss: number } }[] };
      assert.equal(logged.init.project, 'mlstack-test-proj');
      assert.equal(logged.logs[0]?.metrics.val_loss, 1.42);
    } finally { store.close(); }
  } finally {
    if (prevPyPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prevPyPath;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('v1.2: rliable stats, promote_require_ci, wall-time ASHA-lite pruning, search_guidance, windowed runs_tree, and offline HTML report', async () => {
  // 1. Wall-time aligned baseline pruning & ASHA-lite rung pruning
  const wtTrigger = evaluateTier2Watchdogs({
    points: [
      { name: 'val_loss', value: 2.0, step: 1, timestamp: 1000 },
      { name: 'val_loss', value: 1.9, step: 2, timestamp: 4000 },
    ],
    primaryMetric: 'val_loss',
    direction: 'minimize',
    baselinePoints: [
      { name: 'val_loss', value: 2.0, step: 1, timestamp: 1000 },
      { name: 'val_loss', value: 1.2, step: 10, timestamp: 4000 },
      { name: 'val_loss', value: 1.0, step: 20, timestamp: 11000 },
    ],
    config: { enable_baseline_pruning: true, baseline_prune_align: 'wall_time', prune_after_fraction: 0.25, prune_margin_fraction: 0.25 },
  });
  assert.equal(wtTrigger?.code, 'baseline_pruned');

  const ashaTrigger = evaluateTier2Watchdogs({
    points: [{ name: 'val_loss', value: 1.9, step: 10, timestamp: 30_000 }],
    primaryMetric: 'val_loss',
    direction: 'minimize',
    peerCurves: [
      [{ name: 'val_loss', value: 1.4, step: 10, timestamp: 1000 }],
      [{ name: 'val_loss', value: 1.5, step: 10, timestamp: 1000 }],
      [{ name: 'val_loss', value: 1.6, step: 10, timestamp: 1000 }],
    ],
    runElapsedSec: 30,
    maxWallTimeSec: 100,
    config: { asha_rungs: [0.25, 0.5] },
  });
  assert.equal(ashaTrigger?.code, 'baseline_pruned');
  assert.match(ashaTrigger?.reason ?? '', /ASHA-lite/);

  // 2. rliable probability_of_improvement + paired_permutation_p_value + promote_require_ci + search_guidance + HTML report
  const root = mkdtempSync(join(tmpdir(), 'mlstack-v12-science-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("ok");\n');
    commitGitFixture(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Science & Report <Study>', hypothesis: 'Verify stats, Pareto steering, and HTML report',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_loss', direction: 'minimize',
        immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs'],
        max_runs: 40, max_wall_time_sec: 60, max_total_wall_time_sec: 1200,
        promote_after_seeds: 5,
        promote_require_ci: true,
        warn_eval_peeks: 5,
      });
      approveAutonomousStudy(store, study.id);

      const addRun = (name: string, seed: number, val: number, digest: string, wallSec: number, parentId?: string) => {
        const run = prepareAutonomousRun(store, study.id, {
          name, command: [process.execPath, 'train.mjs'], metric: 'val_loss', direction: 'minimize',
          protocol: { dataset: 'ds', split: 'val', evaluation: 'loss' }, seed, parent_run_id: parentId, timeout_seconds: 60,
        });
        const cur = store.run(run.id);
        cur.status = 'completed';
        cur.provenance = { ...cur.provenance!, source_digest: digest };
        cur.diff_stats = { lines_added: 3, lines_removed: 1, files_changed: 1 };
        store.put('runs', cur);
        const dir = runDirectory(store, run.id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'metrics.jsonl'), JSON.stringify({ name: 'val_loss', value: val, step: 1 }) + '\n');
        ingest(store, run.id);
        const updated = store.run(run.id);
        updated.summary_metrics = { primary_final: val, primary_best: val, wall_time_sec: wallSec };
        store.put('runs', updated);
        return updated;
      };

      // 5 baseline seeds vs 5 noisy candidate seeds (mean slightly better, but CI crosses 0 -> promote_require_ci blocks!)
      const baseRuns = [1, 2, 3, 4, 5].map((s, i) => addRun(`base-s${s}`, s, [1.50, 1.50, 1.50, 1.50, 1.50][i]!, 'dig-base', 20));
      const noisyRuns = [1, 2, 3, 4, 5].map((s, i) => addRun(`noisy-s${s}`, s, [1.22, 1.70, 1.25, 1.65, 1.66][i]!, 'dig-noisy', 10, baseRuns[0]!.id));
      const cleanRuns = [1, 2, 3, 4, 5].map((s, i) => addRun(`clean-s${s}`, s, [1.10, 1.11, 1.09, 1.12, 1.08][i]!, 'dig-clean', 30, baseRuns[0]!.id));

      const cmpClean = compareRunsStatistical(store, baseRuns.map(r => r.id), cleanRuns.map(r => r.id));
      assert.equal(cmpClean.probability_of_improvement, 1);
      assert.equal(cmpClean.paired, true);
      assert.ok((cmpClean.paired_permutation_p_value ?? 1) <= 0.0625);

      const noisyGate = evaluatePromotionGate(store, study.id, noisyRuns.map(r => r.id), baseRuns.map(r => r.id));
      assert.equal(noisyGate.eligible, false);
      assert.ok(noisyGate.reasons.some(r => /CI.*includes 0/i.test(r)));

      const cleanGate = evaluatePromotionGate(store, study.id, cleanRuns.map(r => r.id), baseRuns.map(r => r.id));
      assert.equal(cleanGate.eligible, true);

      // Add extra runs to exceed 24-node tree window and trigger stagnation + dead branches
      for (let i = 0; i < 12; i++) {
        addRun(`stagnant-${i}`, 100 + i, 1.85 + i * 0.01, `dig-stag-${i}`, 25, cleanRuns[0]!.id);
      }

      const packet = buildStudyStatePacket(store, study.id);
      assert.equal(packet.total_runs_in_study, 27);
      assert.equal(packet.runs_tree_truncated, true);
      assert.ok(packet.search_guidance.stagnation_count >= 12);
      assert.ok(packet.search_guidance.pareto_frontier.length >= 2, 'Should keep both fastest and lowest-loss Pareto runs');
      assert.ok(packet.search_guidance.dead_branches.some(b => b.parent_run_id === cleanRuns[0]!.id));
      assert.ok(packet.search_guidance.eval_peeks_warning !== null);
      assert.match(packet.prompt, /SEARCH DIVERSITY ALERT:/);
      assert.match(packet.prompt, /Pareto frontier/);

      // Offline HTML report (escaped title + inline SVGs)
      const html = renderStudyReportHtml(store, study.id);
      assert.match(html, /Science &amp; Report &lt;Study&gt;/);
      assert.match(html, /<svg viewBox="0 0 680 240"/);
      assert.match(html, /<svg viewBox="0 0 520 240"/);

      const outHtml = join(root, 'report.html');
      const repRes = await runMlctl(['--project', root, 'study', 'report', study.id, '--out', outHtml, '--json']);
      assert.equal(repRes.code, 0);
      assert.equal(existsSync(outHtml), true);
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});
