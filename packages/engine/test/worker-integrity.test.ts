import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, approve, createStudy, inspectRuns, launch, propose, runDirectory } from '@mlstack/engine';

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
