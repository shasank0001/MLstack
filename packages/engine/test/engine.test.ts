import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Store,
  approve,
  createStudy,
  evaluatePromotionGate,
  evidenceState,
  inspectRuns,
  launch,
  metricPoints,
  propose,
  readEventWakeups,
  resolvePythonHelperDir,
  verifyCapture,
} from '@mlstack/engine';

function makeTempProject(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-engine-standalone-'));
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('@mlstack/engine runs a complete detached local experiment without Pi, Evaluate, or AI SDK', async () => {
  const { root, cleanup } = makeTempProject();
  const store = new Store(root);
  try {
    writeFileSync(
      join(root, 'train.mjs'),
      [
        "import { appendFileSync, writeFileSync, mkdirSync } from 'node:fs';",
        "import { dirname, join } from 'node:path';",
        "const jsonl = process.env.MLSTACK_METRICS_JSONL_PATH;",
        "mkdirSync(dirname(jsonl), { recursive: true });",
        "appendFileSync(jsonl, JSON.stringify({ step: 1, metrics: { train_loss: 0.9, val_loss: 0.8 } }) + '\\n');",
        "appendFileSync(jsonl, JSON.stringify({ step: 2, metrics: { train_loss: 0.5, val_loss: 0.4 } }) + '\\n');",
        "mkdirSync('outputs', { recursive: true });",
        "writeFileSync(join('outputs', 'model.txt'), 'weights-v1\\n');",
        "console.log('training complete');",
      ].join('\n'),
    );

    const study = createStudy(store, 'Standalone engine test', 'Verify detached execution without Pi or Evaluate');
    const run = propose(store, study.id, {
      name: 'baseline-standalone',
      command: [process.execPath, 'train.mjs'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'synthetic-v1', split: 'val', evaluation: 'mse' },
      timeout_seconds: 30,
      artifacts: ['outputs/model.txt'],
      source_files: ['train.mjs'],
      seed: 42,
    });

    const approved = approve(store, run.id);
    assert.equal(approved.status, 'approved');
    assert.ok(approved.approval_digest);

    const job = launch(store, run.id);
    assert.equal(job.run_id, run.id);

    // Wait for detached worker to finish via Engine inspection API.
    const inspected = await inspectRuns(store, { run_ids: [run.id], wait_seconds: 15, logs: true });
    const settled = store.run(run.id);
    assert.equal(settled.status, 'completed');
    assert.equal(settled.ingestion, 'complete');
    assert.ok(settled.metrics_evidence);
    assert.equal(evidenceState(store, settled.metrics_evidence), 'verified');

    const pts = metricPoints(store, settled);
    const valPts = pts.filter(p => p.name === 'val_loss').sort((a, b) => a.step - b.step);
    assert.equal(valPts.length, 2);
    assert.equal(valPts.at(-1)?.value, 0.4);

    // Verify frozen artifact capture and post-run diagnostics.
    const manifest = verifyCapture(store, settled);
    assert.ok(manifest.files.some(f => f.path === 'outputs/outputs/model.txt' && f.role === 'output'));
    assert.ok(settled.diagnostics);
    assert.equal(settled.diagnostics.run_id, run.id);
    assert.ok(settled.diagnostics.flags.includes('loss_decreasing'));

    // Verify SQLite event wakeup cursor sees run.settled.
    const wakeups = readEventWakeups(store, 0);
    assert.ok(wakeups.events.some(ev => ev.event === 'run.settled' && ev.job_id === job.id));
    assert.equal(inspected.runs.length, 1);

    // Verify Python mlstack_log.py helper directory resolves cleanly from @mlstack/engine/dist.
    const pyDir = resolvePythonHelperDir();
    assert.ok(existsSync(join(pyDir, 'mlstack_log.py')), `Expected mlstack_log.py in ${pyDir}`);
    assert.ok(readFileSync(join(pyDir, 'mlstack_log.py'), 'utf8').includes('MLSTACK_METRICS_JSONL_PATH'));
  } finally {
    store.close();
    cleanup();
  }
});

test('@mlstack/engine promotion gate works standalone with default or injected comparator', () => {
  const { root, cleanup } = makeTempProject();
  const store = new Store(root);
  try {
    writeFileSync(join(root, 'train.py'), 'print("ok")\n');
    const study = createStudy(store, 'Comparator port test', 'Engine evaluates promotion without importing Evaluate');
    const base = propose(store, study.id, {
      name: 'base',
      command: ['python3', 'train.py'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'mse' },
      timeout_seconds: 30,
      source_files: ['train.py'],
      seed: 1,
    });
    const cand = propose(store, study.id, {
      name: 'cand',
      command: ['python3', 'train.py'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'mse' },
      timeout_seconds: 30,
      source_files: ['train.py'],
      seed: 1,
    });
    store.transaction(() => {
      const s = store.study(study.id);
      s.root_run_id = base.id;
      s.baseline_run_ids = [base.id];
      store.put('studies', s);

      const b = store.run(base.id);
      b.status = 'completed';
      b.ingestion = 'complete';
      b.summary_metrics = { primary_final: 1.0, primary_best: 1.0, wall_time_sec: 1 };
      store.put('runs', b);

      const c = store.run(cand.id);
      c.status = 'completed';
      c.ingestion = 'complete';
      c.summary_metrics = { primary_final: 0.75, primary_best: 0.75, wall_time_sec: 1 };
      store.put('runs', c);
    });

    // Inject a custom comparator port (as @mlstack/evaluate will supply).
    const gate = evaluatePromotionGate(store, study.id, [cand.id], [base.id], () => ({
      compatibility: 'comparable',
      reasons: [],
      direction: 'minimize',
      baseline_mean: 1.0,
      candidate_mean: 0.75,
      delta: -0.25,
      n: 1,
      bootstrap_ci: null,
    }));
    assert.equal(gate.eligible, true);
    assert.equal(gate.delta, -0.25);
    assert.equal(gate.promoted_run_id, cand.id);
  } finally {
    store.close();
    cleanup();
  }
});
