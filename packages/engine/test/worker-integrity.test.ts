import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alive, type Job, previewExperimentProposal, resolveParentReference, Store, approve, createStudy, evaluateTier2Watchdogs, ingest, loadPruningCurves, inspectRuns, launch, propose, requestCancellation, runDirectory, snapshotSource } from '@mlstack/engine';

function openFixture(t: TestContext, root: string) {
  const store = new Store(root);
  t.after(async () => {
    // A terminal process status can precede the supervisor's last evidence writes.
    const workers = store.list<Job>('jobs').map(job => job.worker);
    store.close();
    const deadline = Date.now() + 5000;
    while (workers.some(alive) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(!workers.some(alive), 'Detached worker did not finish before fixture cleanup');
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return store;
}

function fixture(t: TestContext, train: string, evaluate = false, args: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-integrity-'));
  const store = openFixture(t, root);
  writeFileSync(join(root, 'train.mjs'), "import * as fs from 'node:fs';\n" + train);
  if (evaluate) writeFileSync(join(root, 'eval.mjs'), "import {writeFileSync} from 'node:fs';writeFileSync('evaluated', 'yes')");
  const study = createStudy(store, 'Worker integrity', 'offline checks');
  const run = propose(store, study.id, {
    name: 'fixture', command: [process.execPath, 'train.mjs', ...args],
    ...(evaluate ? { eval_command: [process.execPath, 'eval.mjs'] } : {}),
    metric: 'loss', direction: 'minimize', timeout_seconds: 15,
    protocol: { dataset: 'fixture', split: 'val', evaluation: 'mse' },
  });
  approve(store, run.id);
  return { store, run, root };
}

for (const code of [0, 7]) {
  test('telemetry write failure preserves process exit ' + code, async t => {
    const { store, run } = fixture(t, `fs.writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({
      schema_version: 1, metrics: [{ name: 'loss', value: 1, step: 1 }]
    })); process.exitCode = ${code};`);
    mkdirSync(join(runDirectory(store, run.id), 'telemetry.json'), { recursive: true });
    const { id } = launch(store, run.id);
    await inspectRuns(store, { run_ids: [run.id], wait_seconds: 15 });
    const job = store.job(id);
    assert.equal(job.exit_code, code);
    assert.equal(job.status, code ? 'failed' : 'exited');
    assert.equal(job.lease, null);
    assert.equal(store.run(run.id).status, code ? 'failed' : 'completed');
    if (!code) assert.equal(store.run(run.id).ingestion, 'complete');
    assert.equal(store.events({ aggregate_id: id, type: 'telemetry.error' }).length, 1);
  });
}

for (const drift of [false, true]) {
  test('interactive evaluation rechecks source after training, drift=' + drift, async t => {
    const { store, run, root } = fixture(t, drift ? "fs.appendFileSync('eval.mjs', '\\n// changed')" :
      "fs.mkdirSync('outputs', { recursive: true }); fs.writeFileSync('outputs/metrics.json', '{}')", true);
    const { id } = launch(store, run.id);
    await inspectRuns(store, { run_ids: [run.id], wait_seconds: 15 });
    assert.equal(existsSync(join(root, 'evaluated')), !drift);
    assert.equal(store.job(id).status, drift ? 'failed' : 'exited');
    if (drift) assert.match(store.job(id).reason ?? '', /changed/i);
  });
}

test('protected and incompatible curves cannot change pruning, while comparable peers can', t => {
  const { store, run } = fixture(t, '');
  const config = { asha_rungs: [0.5], enable_baseline_pruning: true };
  const add = (value: number) => {
    const peer = propose(store, run.study_id, run.spec);
    peer.status = 'completed';
    store.put('runs', peer);
    const dir = runDirectory(store, peer.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'metrics.json'), JSON.stringify({
      schema_version: 1, metrics: [{ name: 'loss', step: 1, value }],
    }));
    ingest(store, peer.id);
    return store.run(peer.id);
  };
  const decision = () => {
    const { peerCurves } = loadPruningCurves(store, run, null, config);
    return evaluateTier2Watchdogs({ config, peerCurves, direction: 'minimize', primaryMetric: 'loss',
      points: [{ name: 'loss', step: 1, value: 0.7 }], runElapsedSec: 8, maxWallTimeSec: 15 });
  };
  add(0.6);
  add(0.8);
  assert.equal(decision(), null);
  const peer = add(0.1);
  for (const change of [
    { kind: 'imported' },
    { spec: { ...peer.spec, split_role: 'test' } },
    { spec: { ...peer.spec, protocol: { ...peer.spec.protocol, evaluation: 'mae' } } },
    { spec: { ...peer.spec, direction: 'maximize' } },
    { spec: { ...peer.spec, timeout_seconds: 60 } },
    { startup_check_report: { status: 'mismatch' } },
  ]) {
    store.put('runs', { ...peer, ...change });
    assert.equal(decision(), null, JSON.stringify(change));
    assert.deepEqual(loadPruningCurves(store, run, peer.id, config).baselinePoints, []);
  }
  store.put('runs', peer);
  assert.equal(decision()?.code, 'baseline_pruned');
  assert.equal(loadPruningCurves(store, run, peer.id, config).baselinePoints.length, 1);
  const twoPhase = { ...run, spec: { ...run.spec, eval_command: ['node', 'eval.mjs'] } };
  for (const evaluator of ['eval.mjs', 'other.mjs']) {
    const twoPhasePeer = { ...peer, spec: { ...peer.spec, eval_command: ['node', evaluator] } };
    store.put('runs', twoPhasePeer);
    assert.deepEqual(loadPruningCurves(store, twoPhase, peer.id, config), { baselinePoints: [], peerCurves: [] });
  }
});

test('telemetry write failure does not erase cancellation or the termination signal', async t => {
  const { store, run } = fixture(t, 'setInterval(() => {}, 1000)');
  mkdirSync(join(runDirectory(store, run.id), 'telemetry.json'), { recursive: true });
  const { id } = launch(store, run.id);
  const deadline = Date.now() + 10000;
  while (!store.job(id).started_at && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(store.job(id).started_at);
  requestCancellation(store, run.id);
  await inspectRuns(store, { run_ids: [run.id], wait_seconds: 15 });
  const job = store.job(id);
  assert.equal(job.status, 'terminated');
  assert.equal(job.signal, 'SIGTERM');
  assert.match(job.reason ?? '', /cancellation/);
  assert.ok(job.telemetry_error);
  assert.equal(store.run(run.id).status, 'cancelled');
});

test('archive digest must match the approved source independently of the live workspace', t => {
  const { store, run, root } = fixture(t, '');
  const approved = store.run(run.id);
  writeFileSync(join(root, 'train.mjs'), '// drift during capture');
  assert.throws(() => snapshotSource(store, approved), /Archived source changed/);
  assert.equal(existsSync(join(runDirectory(store, run.id), 'spec.json')), false);
});

test('declared generated JSON on the training command does not invalidate evaluation', async t => {
  const { store, run, root } = fixture(t,
    "fs.mkdirSync('outputs', {recursive:true}); fs.writeFileSync(process.argv[2], '{}')", true, ['outputs/summary.json']);
  const { id } = launch(store, run.id);
  await inspectRuns(store, { run_ids: [run.id], wait_seconds: 15 });
  assert.equal(store.job(id).status, 'exited', store.job(id).reason ?? '');
  assert.ok(existsSync(join(root, 'evaluated')));
});

test('final elapsed time survives a failed telemetry write after a heartbeat', async t => {
  const { store, run } = fixture(t, `await new Promise(resolve => setTimeout(resolve, 3400));
    fs.writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({
      schema_version: 1, metrics: [{name:'loss', value:1, step:1}]
    }));`);
  mkdirSync(join(runDirectory(store, run.id), 'telemetry.json'), { recursive: true });
  const { id } = launch(store, run.id);
  await inspectRuns(store, { run_ids: [run.id], wait_seconds: 15 });
  const job = store.job(id);
  assert.ok(job.telemetry_error);
  assert.ok(job.finalization?.completed_at);
  assert.equal(job.finalization?.ingest, 'completed');
  assert.equal(job.finalization?.skip_ingest, false);
  const duration = store.run(run.id).summary_metrics?.wall_time_sec;
  assert.ok(duration && duration >= 3.4, 'partial heartbeat used as duration: ' + duration);
  assert.equal(duration, job.final_wall_time_sec);
});

test('preview distinguishes checkpoint inputs and rejects a mismatched automatic parent', t => {
  const { store, run } = fixture(t, '');
  const study = store.study(run.study_id);
  const ref = { run_id: 'previous', step: 1, path: 'checkpoint.pt', sha256: 'a'.repeat(64) };
  const proposal = { ...run.spec, parent_run_id: run.id };
  assert.equal(previewExperimentProposal(store, study.id, proposal).duplicate_matches.length, 1);
  const preview = previewExperimentProposal(store, study.id, { ...proposal, checkpoint_ref: ref });
  assert.deepEqual(preview.duplicate_matches, []);
  assert.ok(!preview.errors.some(e => e.code === 'unchanged_from_parent'));
  run.status = 'completed';
  store.put('runs', run);
  const dir = runDirectory(store, run.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'loss', value: 1, step: 1 }] }));
  ingest(store, run.id);
  assert.equal(resolveParentReference(store, study, 'best_verified').run?.id, run.id);
  study.root_run_id = run.id;
  const other = propose(store, study.id, { ...run.spec, name: 'wrong evaluator',
    protocol: { ...run.spec.protocol, evaluation: 'mae' } });
  const lowerLoss = { ...store.run(run.id), id: other.id, spec: other.spec, summary_metrics: { primary_final: 0.1 } };
  store.put('runs', lowerLoss);
  assert.equal(resolveParentReference(store, study, 'best_verified').run?.id, run.id);
  const mismatched = { ...store.run(run.id), startup_check_report: {status: 'mismatch'} };
  store.put('runs', mismatched);
  assert.equal(resolveParentReference(store, study, 'best_verified').run, null);

  // 'baseline' / 'root' fallback must not pick an imported or unverified run when root_run_id is unset.
  study.root_run_id = null;
  study.baseline_run_ids = null;
  store.put('studies', study);
  const importedRun = { ...store.run(run.id), id: 'imported-only', kind: 'imported' as const, evidence_provenance: 'imported' as const, startup_check_report: undefined };
  store.put('runs', importedRun);
  assert.equal(resolveParentReference(store, study, 'baseline').run?.id !== importedRun.id, true);
});

test('two-phase run passing phase-1 generated output on eval_command argv succeeds without false drift', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-twophase-argv-'));
  const store = openFixture(t, root);
  writeFileSync(join(root, 'train.mjs'),
    "import fs from 'node:fs'; fs.mkdirSync('outputs', {recursive:true}); fs.writeFileSync(process.argv[2], JSON.stringify({pred:1}));");
  writeFileSync(join(root, 'eval.mjs'),
    "import fs from 'node:fs'; const d = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); fs.writeFileSync('evaluated', String(d.pred));");
  const study = createStudy(store, 'Two-phase argv output', 'phase 1 generates output consumed by phase 2');
  const run = propose(store, study.id, {
    name: 'two-phase-preds',
    command: [process.execPath, 'train.mjs', 'outputs/preds.json'],
    eval_command: [process.execPath, 'eval.mjs', 'outputs/preds.json'],
    artifacts: ['outputs/preds.json'],
    metric: 'loss',
    direction: 'minimize',
    timeout_seconds: 15,
    protocol: { dataset: 'fixture', split: 'val', evaluation: 'mse' },
  });
  approve(store, run.id);
  const { id } = launch(store, run.id);
  await inspectRuns(store, { run_ids: [run.id], wait_seconds: 15 });
  assert.equal(store.job(id).status, 'exited', store.job(id).reason ?? '');
  assert.equal(existsSync(join(root, 'evaluated')), true);
});
