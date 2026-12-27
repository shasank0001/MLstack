import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, approve, createStudy, evaluateTier2Watchdogs, ingest, loadPruningCurves, inspectRuns, launch, propose, requestCancellation, runDirectory, snapshotSource } from '@mlstack/engine';

function fixture(t: TestContext, train: string, evaluate = false) {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-integrity-'));
  const store = new Store(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(root, 'train.mjs'), "import * as fs from 'node:fs';\n" + train);
  if (evaluate) writeFileSync(join(root, 'eval.mjs'), "import {writeFileSync} from 'node:fs';writeFileSync('evaluated', 'yes')");
  const study = createStudy(store, 'Worker integrity', 'offline checks');
  const run = propose(store, study.id, {
    name: 'fixture', command: [process.execPath, 'train.mjs'],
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
