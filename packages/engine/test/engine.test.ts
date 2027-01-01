import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Store,
  alive,
  approve,
  approveAutonomousStudy,
  approveStudyUnlock,
  assertApproval,
  assertBranchNotCheckedOutInAnyWorktree,
  captureRunArtifacts,
  createAutonomousStudy,
  createStudy,
  defaultPromotionComparison,
  detectAvailableGpuIds,
  dispatchAsyncSinks,
  evaluatePromotionGate,
  evaluateStudyReadiness,
  evidenceState,
  executionDigest,
  extractMetricsFromLogs,
  getSlotPoolStatus,
  ingest,
  inspectRuns,
  launch,
  listRunCheckpoints,
  metricPoints,
  prepareAutonomousRun,
  prepareStudyUnlockApproval,
  propose,
  proposeStudyUnlock,
  provenance,
  readCaptureManifest,
  readEventWakeups,
  reconcile,
  resolvePythonHelperDir,
  resolveStudyConcurrency,
  runDirectory,
  saveCheckpoint,
  setAsyncSinkRunnerScript,
  studyBaseRefName,
  validateAutonomousStudyConfig,
  validatePersistedAutonomousStudyConfig,
  validateSandboxConfig,
  validateWatchdogConfig,
  verifyCapture,
  verifyCheckpointRef,
} from '@mlstack/engine';

function completeRunWithMetric(store: Store, runId: string, value: number, status: 'completed' | 'failed' = 'completed'): void {
  const r = store.run(runId);
  r.status = status;
  store.put('runs', r);
  const dir = runDirectory(store, runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: r.spec.metric, value, step: 1 }] }));
  ingest(store, runId);
}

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

    // Inspection can return after ingestion, before diagnostics and run.settled.
    const inspected = await inspectRuns(store, { run_ids: [run.id], wait_seconds: 15, logs: true });
    await waitForJobWorkerExit(store, run.id);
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
    });
    completeRunWithMetric(store, base.id, 1.0);
    completeRunWithMetric(store, cand.id, 0.75);

    // 1. Default standalone comparator works without Evaluate.
    const defaultGate = evaluatePromotionGate(store, study.id, [cand.id], [base.id]);
    assert.equal(defaultGate.eligible, true);
    assert.equal(defaultGate.delta, -0.25);
    assert.equal(defaultGate.promoted_run_id, cand.id);

    // 2. Default comparator enforces non-overlapping groups, failed baseline status, and null delta on mismatch.
    assert.throws(() => defaultPromotionComparison(store, [base.id], [base.id]), /cannot appear in both/);
    const badBase = propose(store, study.id, {
      name: 'bad-base',
      command: ['python3', 'train.py'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'd2', split: 'val', evaluation: 'mse' },
      timeout_seconds: 30,
      source_files: ['train.py'],
      seed: 2,
    });
    completeRunWithMetric(store, badBase.id, 2.0, 'failed');
    const mismatched = defaultPromotionComparison(store, [base.id, badBase.id], [cand.id]);
    assert.equal(mismatched.compatibility, 'not_directly_comparable');
    assert.equal(mismatched.delta, null);
    assert.ok(mismatched.reasons.some(r => /Different dataset/i.test(r)));
    assert.ok(mismatched.reasons.some(r => /status is failed/i.test(r)));

    // 3. Fail-closed when promote_require_ci=true and n >= 5 without a statistical comparator.
    const fiveBases: string[] = [];
    const fiveCands: string[] = [];
    for (let s = 10; s < 15; s++) {
      const rb = propose(store, study.id, {
        name: `b-${s}`, command: ['python3', 'train.py'], metric: 'val_loss', direction: 'minimize',
        protocol: { dataset: 'd1', split: 'val', evaluation: 'mse' }, timeout_seconds: 30, source_files: ['train.py'], seed: s,
      });
      const rc = propose(store, study.id, {
        name: `c-${s}`, command: ['python3', 'train.py'], metric: 'val_loss', direction: 'minimize',
        protocol: { dataset: 'd1', split: 'val', evaluation: 'mse' }, timeout_seconds: 30, source_files: ['train.py'], seed: s,
      });
      completeRunWithMetric(store, rb.id, 1.0);
      completeRunWithMetric(store, rc.id, 0.9);
      fiveBases.push(rb.id);
      fiveCands.push(rc.id);
    }
    store.transaction(() => {
      const s = store.study(study.id);
      s.config = {
        command_template: ['python3', 'train.py'],
        immutable_paths: ['train.py'],
        mutable_paths: ['train.py'],
        immutable_digest: 'd',
        max_runs: 20,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 300,
        promote_require_ci: true,
        approved_at: null,
        approval_digest: null,
      };
      store.put('studies', s);
    });
    const ciFailClosed = evaluatePromotionGate(store, study.id, fiveCands, fiveBases);
    assert.equal(ciFailClosed.eligible, false);
    assert.ok(ciFailClosed.reasons.some(r => /Bootstrap 95% CI unavailable/i.test(r)));

    // 4. E1: Fail-closed when promote_require_ci=true and n < 5, and pass when custom comparator provides valid CI with n >= 5.
    const lowNGate = evaluatePromotionGate(store, study.id, [cand.id], [base.id], () => ({
      compatibility: 'comparable',
      reasons: [],
      direction: 'minimize',
      baseline_mean: 1.0,
      candidate_mean: 0.75,
      delta: -0.25,
      n: 1,
      bootstrap_ci: null,
    }));
    assert.equal(lowNGate.eligible, false);
    assert.ok(lowNGate.reasons.some(r => /requires n >= 5/i.test(r)));

    const gate = evaluatePromotionGate(store, study.id, fiveCands, fiveBases, () => ({
      compatibility: 'comparable',
      comparability_tier: 'strict_matched',
      paired: true,
      reasons: [],
      direction: 'minimize',
      baseline_mean: 1.0,
      candidate_mean: 0.75,
      delta: -0.25,
      n: 5,
      bootstrap_ci: { lower: -0.3, upper: -0.2 },
    }));
    assert.equal(gate.eligible, true);
    assert.equal(gate.delta, -0.25);
    assert.equal(gate.promoted_run_id, fiveCands[0]);

    // R2: custom comparator cannot forge n=5 over 1 run or omit paired under promote_require_ci=true
    const forgedN = evaluatePromotionGate(store, study.id, [cand.id], [base.id], () => ({
      compatibility: 'comparable',
      comparability_tier: 'strict_matched',
      paired: true,
      reasons: [],
      direction: 'minimize',
      baseline_mean: 1.0,
      candidate_mean: 0.75,
      delta: -0.25,
      n: 5,
      bootstrap_ci: { lower: -0.3, upper: -0.2 },
    }));
    assert.equal(forgedN.eligible, false);
    assert.ok(forgedN.reasons.some(r => /exceeds supplied evidence count/i.test(r)));

    const missingPaired = evaluatePromotionGate(store, study.id, fiveCands, fiveBases, () => ({
      compatibility: 'comparable',
      comparability_tier: 'strict_matched',
      reasons: [],
      direction: 'minimize',
      baseline_mean: 1.0,
      candidate_mean: 0.75,
      delta: -0.25,
      n: 5,
      bootstrap_ci: { lower: -0.3, upper: -0.2 },
    }));
    assert.equal(missingPaired.eligible, false);
    assert.ok(missingPaired.reasons.some(r => /Paired baseline and candidate seeds are required/i.test(r)));
  } finally {
    store.close();
    cleanup();
  }
});

test('@mlstack/engine dispatchAsyncSinks records error instead of stuck pending when runner script is missing', () => {
  const { root, cleanup } = makeTempProject();
  const store = new Store(root);
  try {
    writeFileSync(join(root, 'train.py'), 'print("ok")\n');
    const study = createStudy(store, 'Sink runner test', 'Missing runner must not leave stuck pending');
    const run = propose(store, study.id, {
      name: 'sink-run',
      command: ['python3', 'train.py'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'mse' },
      timeout_seconds: 30,
      source_files: ['train.py'],
    });
    setAsyncSinkRunnerScript('/nonexistent/mlstack-missing-sink-runner.js');
    try {
      dispatchAsyncSinks(store, run.id);
    } finally {
      setAsyncSinkRunnerScript(null);
    }
    const updated = store.run(run.id);
    assert.equal(updated.sink_status?.mlflow?.status, 'error');
    assert.match(updated.sink_status?.mlflow?.error ?? '', /runner script not found/i);
  } finally {
    store.close();
    cleanup();
  }
});

test('@mlstack/engine approval digest covers .mjs, .cjs, and command-referenced project scripts', () => {
  const { root, cleanup } = makeTempProject();
  const store = new Store(root);
  try {
    writeFileSync(join(root, 'train.mjs'), 'console.log("v1");\n');
    writeFileSync(join(root, 'helper.cjs'), 'module.exports = 1;\n');
    writeFileSync(join(root, 'run_custom'), '#!/bin/sh\necho v1\n');
    const study = createStudy(store, 'Approval coverage', 'Source changes must invalidate approval');

    // 1. .mjs modification invalidates approval and changes source_digest
    const r1 = propose(store, study.id, {
      name: 'mjs-run',
      command: [process.execPath, 'train.mjs'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'mse' },
      timeout_seconds: 30,
    });
    assert.ok(r1.provenance?.files.includes('train.mjs'));
    assert.ok(r1.provenance?.files.includes('helper.cjs'));
    approve(store, r1.id);
    assertApproval(store, store.run(r1.id));

    writeFileSync(join(root, 'train.mjs'), 'console.log("v2");\n');
    assert.throws(() => assertApproval(store, store.run(r1.id)), /changed since approval/i);

    const pAfter = provenance(root, r1.spec);
    assert.notEqual(pAfter.source_digest, r1.provenance?.source_digest);

    // 2. Extensionless script referenced in spec.command is also hashed
    const r2 = propose(store, study.id, {
      name: 'custom-script-run',
      command: ['/bin/sh', 'run_custom'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'mse' },
      timeout_seconds: 30,
    });
    assert.ok(r2.provenance?.files.includes('run_custom'));
    approve(store, r2.id);
    writeFileSync(join(root, 'run_custom'), '#!/bin/sh\necho v2\n');
    assert.throws(() => assertApproval(store, store.run(r2.id)), /changed since approval/i);
  } finally {
    store.close();
    cleanup();
  }
});

async function waitForJobWorkerExit(store: Store, runId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    reconcile(store);
    const run = store.run(runId);
    const job = store.jobFor(runId);
    if (run.status !== 'active' && run.ingestion !== 'pending' && !alive(job?.worker ?? null)) {
      return;
    }
    await new Promise(res => setTimeout(res, 50));
  }
  assert.fail(`Timed out waiting for run ${runId} to settle and its worker to exit`);
}

test('@mlstack/engine supports job_kind and immutable checkpoint_ref with checkpoint_saved event and capture role', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-engine-ckpt-'));
  const store = new Store(root);
  try {
    writeFileSync(join(root, 'eval.mjs'), 'process.exit(0);\n');
    const study = createStudy(store, 'Checkpoint Study', 'Verify immutable checkpoints and eval job_kind');
    const trainRun = propose(store, study.id, {
      name: 'train-run',
      command: [process.execPath, 'eval.mjs'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'mse' },
      timeout_seconds: 30,
      job_kind: 'train',
    });
    const rawCkptPath = join(root, 'weights_step100.bin');
    writeFileSync(rawCkptPath, Buffer.from('immutable-checkpoint-bytes-v1'));

    const ref = saveCheckpoint(store, trainRun.id, 100, rawCkptPath);
    assert.equal(ref.run_id, trainRun.id);
    assert.equal(ref.step, 100);
    assert.match(ref.sha256, /^[a-f0-9]{64}$/);
    assert.equal(verifyCheckpointRef(store, ref), 'verified');
    assert.equal(listRunCheckpoints(store, trainRun.id).length, 1);

    const ckptEvents = store.events({ aggregate_id: trainRun.id, type: 'checkpoint_saved' });
    assert.equal(ckptEvents.length, 1);
    assert.deepEqual(ckptEvents[0]!.payload, ref);

    // Mark trainRun completed and verify captureRunArtifacts includes checkpoint with role='checkpoint'
    store.transaction(() => {
      const r = store.run(trainRun.id);
      r.status = 'completed';
      store.put('runs', r);
    });
    const cap = captureRunArtifacts(store, trainRun.id, { refresh: true });
    assert.equal(cap.status, 'complete');
    const manifest = readCaptureManifest(store, store.run(trainRun.id));
    assert.ok(manifest);
    const ckptFile = manifest.files.find(f => f.role === 'checkpoint');
    assert.ok(ckptFile);
    assert.equal(ckptFile.sha256, ref.sha256);
    verifyCapture(store, store.run(trainRun.id));

    // Launch a standalone eval job referencing the immutable checkpoint
    const evalRun = propose(store, study.id, {
      name: 'eval-step-100',
      command: [process.execPath, 'eval.mjs'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'mse' },
      timeout_seconds: 30,
      job_kind: 'eval',
      checkpoint_ref: ref,
    });
    approve(store, evalRun.id);
    const evalJob = launch(store, evalRun.id);
    assert.equal(evalJob.job_kind, 'eval');
    assert.deepEqual(evalJob.checkpoint_ref, ref);
    await waitForJobWorkerExit(store, evalRun.id, 10_000);
    assert.equal(store.run(evalRun.id).status, 'completed');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('@mlstack/engine progressive zero-edit adoption: metrics_regex, clean log-only capture, and digest stability', async () => {
  const { root, cleanup } = makeTempProject();
  const store = new Store(root);
  try {
    // Existing training script with ZERO MLStack instrumentation: only prints metrics and writes an artifact.
    writeFileSync(
      join(root, 'legacy_train.mjs'),
      `import { writeFileSync } from 'node:fs';
console.log('epoch=0 train_loss=1.2500 val_loss=1.1000');
console.log('epoch=1 train_loss=0.8200 val_loss=0.7400');
console.error('summary val_acc=0.875');
writeFileSync('model.txt', 'weights-v1\\n');
`,
    );
    const study = createStudy(store, 'Zero-Edit Onboarding', 'Run existing script without edits');

    // 1. Unit check on extractMetricsFromLogs (named groups + group 1 + ignores NaN)
    const extracted = extractMetricsFromLogs(
      'step=10 val_loss=0.95\nstep=20 val_loss=NaN\nstep=30 val_loss=0.62\n',
      'acc=0.81\n',
      {
        val_loss: 'step=(?<step>\\d+)\\s+val_loss=(?<value>\\S+)',
        acc: 'acc=([0-9.]+)',
      },
    );
    assert.deepEqual(extracted, [
      { name: 'val_loss', value: 0.95, step: 10 },
      { name: 'val_loss', value: 0.62, step: 30 },
      { name: 'acc', value: 0.81, step: 0 },
    ]);

    // 2. Zero-edit run WITH metrics_regex: extracts metrics from stdout/stderr into immutable evidence.
    const regexRun = propose(store, study.id, {
      name: 'zero-edit-regex',
      command: [process.execPath, 'legacy_train.mjs'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'local-v1', split: 'val', evaluation: 'ce' },
      timeout_seconds: 30,
      artifacts: ['model.txt'],
      metrics_regex: {
        val_loss: 'epoch=(?<step>\\d+).*val_loss=(?<value>[0-9.eE+-]+)',
        val_acc: 'val_acc=([0-9.eE+-]+)',
      },
    });
    approve(store, regexRun.id);
    launch(store, regexRun.id);
    const deadline1 = Date.now() + 10_000;
    while (Date.now() < deadline1) {
      reconcile(store);
      const r = store.run(regexRun.id);
      if (r.status !== 'active' && r.ingestion !== 'pending' && r.capture) break;
      await new Promise(res => setTimeout(res, 50));
    }
    const settledRegex = store.run(regexRun.id);
    assert.equal(settledRegex.status, 'completed');
    assert.equal(settledRegex.ingestion, 'complete');
    assert.equal(settledRegex.summary_metrics?.primary_final, 0.74);
    assert.equal(settledRegex.summary_metrics?.primary_best, 0.74);
    const pts = metricPoints(store, settledRegex);
    assert.equal(pts.length, 3);
    assert.deepEqual(
      pts.filter(p => p.name === 'val_loss').sort((a, b) => a.step - b.step),
      [
        { name: 'val_loss', value: 1.1, step: 0 },
        { name: 'val_loss', value: 0.74, step: 1 },
      ],
    );
    assert.equal(pts.find(p => p.name === 'val_acc')?.value, 0.875);
    assert.equal(evidenceState(store, settledRegex.metrics_evidence!), 'verified');
    const regexManifest = readCaptureManifest(store, settledRegex);
    assert.ok(regexManifest?.files.some(f => f.role === 'output' && f.path === 'outputs/model.txt'));

    // 3. Zero-edit log-only run (NO metrics_regex, NO metrics.jsonl): clean not_available + logs & artifacts captured.
    const logOnlyRun = propose(store, study.id, {
      name: 'zero-edit-log-only',
      command: [process.execPath, 'legacy_train.mjs'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'local-v1', split: 'val', evaluation: 'ce' },
      timeout_seconds: 30,
      artifacts: ['model.txt'],
    });
    // Digest binds metrics_regex (adding metrics_regex produces a distinct executionDigest)
    assert.notEqual(
      executionDigest(regexRun.spec, regexRun.provenance!),
      executionDigest(logOnlyRun.spec, logOnlyRun.provenance!),
    );
    approve(store, logOnlyRun.id);
    launch(store, logOnlyRun.id);
    const deadline2 = Date.now() + 10_000;
    while (Date.now() < deadline2) {
      reconcile(store);
      const r = store.run(logOnlyRun.id);
      if (r.status !== 'active' && r.ingestion !== 'pending' && r.capture) break;
      await new Promise(res => setTimeout(res, 50));
    }
    const settledLogOnly = store.run(logOnlyRun.id);
    assert.equal(settledLogOnly.status, 'completed');
    assert.equal(settledLogOnly.ingestion, 'not_available');
    assert.equal(settledLogOnly.ingestion_error, null);
    const logOnlyManifest = readCaptureManifest(store, settledLogOnly);
    assert.ok(logOnlyManifest?.files.some(f => f.role === 'log' && f.path.endsWith('stdout.log')));
    assert.ok(logOnlyManifest?.files.some(f => f.role === 'output' && f.path === 'outputs/model.txt'));
  } finally {
    store.close();
    cleanup();
  }
});

test('@mlstack/engine evaluateStudyReadiness classifies blocked, partially_ready, and ready states', () => {
  const { root, cleanup } = makeTempProject();
  const store = new Store(root);
  try {
    writeFileSync(join(root, 'eval.py'), 'print("eval")\n');
    writeFileSync(join(root, 'train.py'), 'print("train")\n');

    // 1. Interactive study with no contract -> blocked
    const interactive = createStudy(store, 'Interactive', 'Explore baseline');
    const rInteractive = evaluateStudyReadiness(store, interactive.id);
    assert.equal(rInteractive.readiness, 'blocked');
    assert.equal(rInteractive.ready_for_auto_mode, false);
    assert.equal(rInteractive.checks.find(c => c.id === 'study_contract')?.status, 'fail');
    assert.equal(rInteractive.checks.find(c => c.id === 'baseline_run')?.status, 'fail');
    assert.ok(rInteractive.next_steps.length > 0);

    // 2. Autonomous study with regex-only baseline -> blocked on structured metrics gate
    const regexBase = propose(store, interactive.id, {
      name: 'regex-base',
      command: ['python3', 'train.py'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'mse' },
      timeout_seconds: 30,
      metrics_regex: { val_loss: 'val_loss=([0-9.]+)' },
    });
    const rDir = runDirectory(store, regexBase.id);
    mkdirSync(rDir, { recursive: true });
    writeFileSync(join(rDir, 'stdout.log'), 'val_loss=0.92\n');
    store.transaction(() => {
      const r = store.run(regexBase.id);
      r.status = 'completed';
      store.put('runs', r);
    });
    ingest(store, regexBase.id);

    const studyWithRegexBase = store.study(interactive.id);
    studyWithRegexBase.mode = 'autonomous';
    studyWithRegexBase.root_run_id = regexBase.id;
    studyWithRegexBase.config = {
      command_template: ['python3', 'train.py'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'mse' },
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.py'],
      max_runs: 5,
      max_wall_time_sec: 60,
      max_total_wall_time_sec: 300,
      max_concurrent_runs: 4,
      immutable_digest: '',
      approved_at: null,
      approval_digest: null,
    };
    store.put('studies', studyWithRegexBase);

    const prevGpuIds = process.env.MLSTACK_GPU_IDS;
    process.env.MLSTACK_GPU_IDS = '0';
    try {
      const rRegexBlocked = evaluateStudyReadiness(store, studyWithRegexBase.id);
      assert.equal(rRegexBlocked.readiness, 'blocked');
      assert.equal(rRegexBlocked.ready_for_auto_mode, false);
      assert.equal(rRegexBlocked.checks.find(c => c.id === 'metrics_and_protocol')?.status, 'fail');
      assert.match(rRegexBlocked.checks.find(c => c.id === 'metrics_and_protocol')?.message ?? '', /metrics_regex/);
      assert.equal(rRegexBlocked.effective_max_concurrent_runs, 1);
      assert.equal(rRegexBlocked.checks.find(c => c.id === 'concurrency_and_gpus')?.status, 'warn');
    } finally {
      if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
      else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    }

    // 3. Upgrade baseline to structured metrics (without split_digest, unapproved) -> partially_ready
    const structBase = propose(store, interactive.id, {
      name: 'struct-base',
      command: ['python3', 'train.py'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'd1', split: 'val', evaluation: 'mse' },
      timeout_seconds: 30,
      split_digest: 'sha256:split-v1',
    });
    completeRunWithMetric(store, structBase.id, 0.85);
    studyWithRegexBase.root_run_id = structBase.id;
    studyWithRegexBase.config!.max_concurrent_runs = 1;
    store.put('studies', studyWithRegexBase);

    const rPartial = evaluateStudyReadiness(store, studyWithRegexBase.id);
    assert.equal(rPartial.readiness, 'partially_ready');
    assert.equal(rPartial.ready_for_auto_mode, true);
    assert.equal(rPartial.summary.fail, 0);
    assert.equal(rPartial.checks.find(c => c.id === 'study_approval')?.status, 'warn');

    // 4. Overlapping paths -> blocked
    studyWithRegexBase.config!.mutable_paths = ['train.py', 'eval.py'];
    store.put('studies', studyWithRegexBase);
    const rOverlap = evaluateStudyReadiness(store, studyWithRegexBase.id);
    assert.equal(rOverlap.readiness, 'blocked');
    assert.equal(rOverlap.checks.find(c => c.id === 'path_boundaries')?.status, 'fail');
  } finally {
    store.close();
    cleanup();
  }
});

test('@mlstack/engine multi-GPU/CPU slot scheduler allocates distinct CUDA_VISIBLE_DEVICES, leases, and runs mid-training eval jobs', async () => {
  const { root, cleanup } = makeTempProject();
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  try {
    // 1. Unit checks for GPU detection & concurrency resolution
    assert.deepEqual(detectAvailableGpuIds({ MLSTACK_GPU_IDS: '0,1,2' }), ['0', '1', '2']);
    assert.deepEqual(detectAvailableGpuIds({ MLSTACK_GPU_IDS: '' }), []);
    assert.deepEqual(detectAvailableGpuIds({ MLSTACK_GPU_IDS: 'none' }), []);

    const gpuClamped = resolveStudyConcurrency(
      { max_concurrent_runs: 4 } as Parameters<typeof resolveStudyConcurrency>[0],
      { availableGpuIds: ['0', '1'] },
    );
    assert.equal(gpuClamped.mode, 'gpu');
    assert.equal(gpuClamped.effective_max_concurrent_runs, 2);
    assert.match(gpuClamped.note ?? '', /effective_max_concurrent_runs=2/);

    const cpuSlots = resolveStudyConcurrency(
      { max_concurrent_runs: 3 } as Parameters<typeof resolveStudyConcurrency>[0],
      { availableGpuIds: [] },
    );
    assert.equal(cpuSlots.mode, 'cpu');
    assert.equal(cpuSlots.effective_max_concurrent_runs, 3);
    assert.equal(cpuSlots.note, null);

    // 2. End-to-end parallel multi-GPU execution with MLSTACK_GPU_IDS=0,1 + mid-training standalone eval job
    process.env.MLSTACK_GPU_IDS = '0,1';
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(
      join(root, 'train.mjs'),
      `import { existsSync, writeFileSync } from 'node:fs';
const out = process.env.MLSTACK_METRICS_PATH;
const readyFlag = process.env.MLSTACK_OUTPUT_DIR + '/ready.txt';
const ckptFile = process.env.MLSTACK_CHECKPOINT_DIR + '/raw-step1.pt';
writeFileSync(ckptFile, JSON.stringify({ weights: 42, cuda: process.env.CUDA_VISIBLE_DEVICES }));
writeFileSync(readyFlag, process.env.CUDA_VISIBLE_DEVICES ?? 'none');
// Stay alive briefly so a concurrent slot & mid-training eval can run in parallel.
const stopAt = Date.now() + 1800;
while (Date.now() < stopAt) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  if (existsSync(process.env.MLSTACK_OUTPUT_DIR + '/done.flag')) break;
}
writeFileSync(out, JSON.stringify({
  schema_version: 1,
  metrics: [{ name: 'val_acc', value: 0.72, step: 2 }],
}));
`,
    );
    writeFileSync(
      join(root, 'eval.mjs'),
      `import { readFileSync, writeFileSync } from 'node:fs';
const ckptPath = process.env.MLSTACK_CHECKPOINT_PATH || (process.env.MLSTACK_CHECKPOINT_DIR + '/raw-step1.pt');
const ckpt = JSON.parse(readFileSync(ckptPath, 'utf8'));
writeFileSync(process.env.MLSTACK_OUTPUT_DIR + '/eval_cuda.txt', String(process.env.CUDA_VISIBLE_DEVICES ?? 'none'));
writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({
  schema_version: 1,
  metrics: [{ name: 'val_acc', value: ckpt.weights === 42 ? 0.68 : 0.0, step: Number(process.env.MLSTACK_CHECKPOINT_STEP || 2) }],
}));
`,
    );

    execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['add', '-A'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Multi-GPU Study',
        hypothesis: 'Run training and mid-training eval concurrently across 2 GPUs',
        command_template: [process.execPath, 'train.mjs'],
        eval_command_template: [process.execPath, 'eval.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'bench', split: 'val', evaluation: 'acc' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 4,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
        max_concurrent_runs: 2,
        sandbox: { mode: 'off' },
      });
      approveAutonomousStudy(store, study.id);

      const poolBefore = getSlotPoolStatus(store, study.id);
      assert.equal(poolBefore.mode, 'gpu');
      assert.equal(poolBefore.free_slots, 2);
      assert.deepEqual(poolBefore.free_device_ids, ['0', '1']);

      // Launch training run on GPU 0 (note: no eval_command on this run; we test standalone mid-training eval)
      const trainRun = prepareAutonomousRun(store, study.id, {
        name: 'train-slot-0',
        seed: 1,
        eval_command: [process.execPath, 'eval.mjs'],
      });
      const trainJob = launch(store, trainRun.id);
      assert.deepEqual(trainJob.device_ids, ['0']);
      assert.ok(trainJob.lease?.expires_at);

      // Wait for training run to write raw checkpoint on GPU 0 while still alive
      const readyPath = join(runDirectory(store, trainRun.id), 'outputs', 'ready.txt');
      const rawCkptPath = join(runDirectory(store, trainRun.id), 'checkpoints', 'raw-step1.pt');
      const waitReady = Date.now() + 5000;
      while (Date.now() < waitReady && (!existsSync(readyPath) || !existsSync(rawCkptPath))) {
        await new Promise(res => setTimeout(res, 40));
      }
      assert.equal(readFileSync(readyPath, 'utf8'), '0');

      // Save immutable checkpoint while training is still active
      const ckptRef = saveCheckpoint(store, trainRun.id, 1, rawCkptPath);
      assert.equal(verifyCheckpointRef(store, ckptRef), 'verified');

      // Slot pool should show GPU 0 leased and GPU 1 free
      const poolMid = getSlotPoolStatus(store, study.id);
      assert.equal(poolMid.free_slots, 1);
      assert.deepEqual(poolMid.leased_device_ids, ['0']);
      assert.deepEqual(poolMid.free_device_ids, ['1']);

      // Launch standalone mid-training eval job on GPU 1 without interrupting training
      const evalRun = prepareAutonomousRun(store, study.id, {
        name: 'eval-step1-slot-1',
        parent_run_id: trainRun.id,
        job_kind: 'eval',
        checkpoint_ref: ckptRef,
        split_digest: 'sha256:val-v1',
      });
      const evalJob = launch(store, evalRun.id);
      assert.equal(evalJob.job_kind, 'eval');
      assert.deepEqual(evalJob.device_ids, ['1']);
      assert.deepEqual(evalJob.checkpoint_ref, ckptRef);

      // Third concurrent launch must fail closed while both slots are occupied
      const thirdRun = prepareAutonomousRun(store, study.id, {
        name: 'blocked-slot-2',
        seed: 2,
      });
      assert.throws(() => launch(store, thirdRun.id), /No free execution slot available/);

      // Wait for standalone eval and its detached worker to exit cleanly while training is still running
      await waitForJobWorkerExit(store, evalRun.id, 8_000);
      const settledEval = store.run(evalRun.id);
      assert.equal(settledEval.status, 'completed');
      assert.equal(settledEval.ingestion, 'complete');
      assert.equal(metricPoints(store, settledEval)[0]?.value, 0.68);
      assert.equal(readFileSync(join(runDirectory(store, evalRun.id), 'outputs', 'eval_cuda.txt'), 'utf8'), '1');

      // Signal training run to wrap up and wait for its detached worker to exit cleanly
      writeFileSync(join(runDirectory(store, trainRun.id), 'outputs', 'done.flag'), '1');
      await waitForJobWorkerExit(store, trainRun.id, 8_000);
      assert.equal(store.run(trainRun.id).status, 'completed');

      // After both finish, all slots and leases are released
      const poolAfter = getSlotPoolStatus(store, study.id);
      assert.equal(poolAfter.free_slots, 2);
      assert.deepEqual(poolAfter.leased_device_ids, []);
      assert.equal(store.job(trainJob.id).lease, null);
      assert.equal(store.job(evalJob.id).lease, null);
    } finally {
      store.close();
    }
  } finally {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    cleanup();
  }
});

test('@mlstack/engine unlock rollback CAS preserves concurrent third commit, handles normal rollback, and enforces canonical non-checked-out study branch', () => {
  const { root, cleanup } = makeTempProject();
  const linkedWtDir = mkdtempSync(join(tmpdir(), 'mlstack-engine-linked-wt-'));
  rmSync(linkedWtDir, { recursive: true, force: true });
  const nonGitDir = mkdtempSync(join(tmpdir(), 'mlstack-engine-nongit-'));

  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  try {
    writeFileSync(join(root, 'eval.py'), 'SCORE_OFFSET = 0.0\n', 'utf8');
    writeFileSync(join(root, 'train.py'), 'LR = 0.01\n', 'utf8');
    git(root, ['init', '-b', 'main']);
    git(root, ['config', 'user.name', 'Engine Unlock Test']);
    git(root, ['config', 'user.email', 'engine-unlock@local']);
    git(root, ['add', '-A']);
    git(root, ['commit', '-m', 'initial']);
    const mainHead = git(root, ['rev-parse', 'HEAD']);

    // Shared pure autonomous config validator matches createAutonomousStudy rules
    assert.throws(
      () => validateAutonomousStudyConfig({ command_template: null, immutable_paths: ['eval.py'], mutable_paths: ['train.py'], max_runs: 3, max_wall_time_sec: 60, max_total_wall_time_sec: 180 }),
      /command_template/i,
    );
    assert.throws(
      () => validateAutonomousStudyConfig({ command_template: ['python3', 'train.py'], eval_command_template: 'oops', immutable_paths: ['eval.py'], mutable_paths: ['train.py'], max_runs: 3, max_wall_time_sec: 60, max_total_wall_time_sec: 180 }),
      /eval_command_template/i,
    );
    assert.throws(
      () => validateAutonomousStudyConfig({ command_template: ['python3', 'train.py'], immutable_paths: ['eval.py'], mutable_paths: ['train.py'], max_runs: -2, max_wall_time_sec: 60, max_total_wall_time_sec: 180 }),
      /max_runs/i,
    );

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Unlock CAS & Worktree Guard',
        hypothesis: 'Verify safe CAS rollback and canonical branch worktree guards',
        command_template: ['python3', 'train.py'],
        immutable_paths: ['eval.py'],
        mutable_paths: ['train.py'],
        max_runs: 4,
        max_wall_time_sec: 60,
        max_total_wall_time_sec: 240,
      });
      approveAutonomousStudy(store, study.id);

      const canonicalBranch = studyBaseRefName(study.id);
      const canonicalFullRef = `refs/heads/${canonicalBranch}`;
      assert.equal(study.base_ref, canonicalBranch);
      const oldBaseSha = git(root, ['rev-parse', canonicalFullRef]);

      const patchFile = join(root, 'fix-eval.patch');
      writeFileSync(
        patchFile,
        '--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-SCORE_OFFSET = 0.0\n+SCORE_OFFSET = 0.25\n',
        'utf8',
      );
      proposeStudyUnlock(store, study.id, 'fix-eval.patch', 'Fix eval offset', 'tester');
      rmSync(patchFile, { force: true });

      // 1. Non-canonical study.base_ref is rejected at preparation and commit; main untouched
      const originalStudyRow = JSON.parse(JSON.stringify(store.study(study.id)));
      const tampered = store.study(study.id);
      tampered.base_ref = 'main';
      store.put('studies', tampered);
      assert.throws(() => prepareStudyUnlockApproval(store, study.id), /canonical study branch/i);
      assert.throws(() => approveStudyUnlock(store, study.id), /canonical study branch/i);
      assert.equal(git(root, ['rev-parse', 'refs/heads/main']), mainHead);
      store.put('studies', originalStudyRow);

      // 2. Symbolic ref masquerading as canonical branch is rejected; main untouched
      git(root, ['symbolic-ref', canonicalFullRef, 'refs/heads/main']);
      try {
        assert.throws(() => prepareStudyUnlockApproval(store, study.id), /symbolic ref/i);
        assert.throws(() => approveStudyUnlock(store, study.id), /symbolic ref/i);
        assert.equal(git(root, ['rev-parse', 'refs/heads/main']), mainHead);
      } finally {
        git(root, ['update-ref', '--no-deref', canonicalFullRef, oldBaseSha]);
      }

      // 3. Worktree inspection fails closed on unreadable / non-git directory
      assert.throws(
        () => assertBranchNotCheckedOutInAnyWorktree(nonGitDir, canonicalFullRef),
        /failed to inspect Git worktrees/i,
      );
      assert.throws(
        () => assertBranchNotCheckedOutInAnyWorktree(root, 'refs/tags/not-a-branch'),
        /not a canonical local branch/i,
      );

      // 4. Canonical branch checked out in MAIN worktree BEFORE preparation -> rejected; HEAD/index/files untouched
      git(root, ['checkout', canonicalBranch]);
      try {
        writeFileSync(join(root, 'train.py'), 'LR = 0.09 # local edit\n', 'utf8');
        git(root, ['add', 'train.py']);
        const headBefore = git(root, ['rev-parse', 'HEAD']);
        const indexBefore = git(root, ['diff', '--cached']);
        const evalBefore = readFileSync(join(root, 'eval.py'), 'utf8');

        assert.throws(() => prepareStudyUnlockApproval(store, study.id), /currently checked out/i);
        assert.throws(() => approveStudyUnlock(store, study.id), /currently checked out/i);
        assert.equal(git(root, ['rev-parse', 'HEAD']), headBefore);
        assert.equal(git(root, ['rev-parse', canonicalFullRef]), oldBaseSha);
        assert.equal(git(root, ['diff', '--cached']), indexBefore);
        assert.equal(readFileSync(join(root, 'eval.py'), 'utf8'), evalBefore);
      } finally {
        git(root, ['reset', '--hard', 'HEAD']);
        git(root, ['checkout', 'main']);
      }

      // 5. Canonical branch checked out in LINKED worktree BEFORE preparation -> rejected; HEAD/index/files untouched
      git(root, ['worktree', 'add', linkedWtDir, canonicalBranch]);
      try {
        const wtHeadBefore = git(linkedWtDir, ['rev-parse', 'HEAD']);
        const wtStatusBefore = git(linkedWtDir, ['status', '--porcelain=v1']);
        const wtEvalBefore = readFileSync(join(linkedWtDir, 'eval.py'), 'utf8');

        assert.throws(() => prepareStudyUnlockApproval(store, study.id), /currently checked out/i);
        assert.equal(git(linkedWtDir, ['rev-parse', 'HEAD']), wtHeadBefore);
        assert.equal(git(linkedWtDir, ['status', '--porcelain=v1']), wtStatusBefore);
        assert.equal(readFileSync(join(linkedWtDir, 'eval.py'), 'utf8'), wtEvalBefore);
        assert.equal(git(root, ['rev-parse', canonicalFullRef]), oldBaseSha);
      } finally {
        git(root, ['worktree', 'remove', '--force', linkedWtDir]);
      }

      // 6. Canonical branch checked out in MAIN worktree AFTER preparation -> rejected before ref change
      const prepBeforeMainCheckout = prepareStudyUnlockApproval(store, study.id);
      assert.equal(prepBeforeMainCheckout.baseRefSha, oldBaseSha);
      git(root, ['checkout', canonicalBranch]);
      try {
        assert.throws(
          () => approveStudyUnlock(store, study.id, { expectedBaseRefSha: prepBeforeMainCheckout.baseRefSha }),
          /currently checked out/i,
        );
        assert.equal(git(root, ['rev-parse', canonicalFullRef]), oldBaseSha);
        assert.equal(git(root, ['rev-parse', 'HEAD']), oldBaseSha);
        assert.equal(readFileSync(join(root, 'eval.py'), 'utf8'), 'SCORE_OFFSET = 0.0\n');
        assert.equal(store.study(study.id).protocol_epoch, 1);
      } finally {
        git(root, ['checkout', 'main']);
      }

      // 7. Canonical branch checked out in LINKED worktree AFTER preparation (immediately before ref change inside txn!)
      const origStudyRead = store.study.bind(store);
      let readCount = 0;
      let checkedOutInHook = false;
      (store as unknown as { study: typeof store.study }).study = (sid: string) => {
        readCount += 1;
        // First read is prepareStudyUnlockApproval; second read is inside store.transaction right before ref update.
        if (readCount === 2 && !checkedOutInHook) {
          checkedOutInHook = true;
          git(root, ['worktree', 'add', linkedWtDir, canonicalBranch]);
        }
        return origStudyRead(sid);
      };
      try {
        assert.throws(() => approveStudyUnlock(store, study.id), /currently checked out/i);
        assert.equal(checkedOutInHook, true);
        assert.equal(git(root, ['rev-parse', canonicalFullRef]), oldBaseSha);
        assert.equal(git(linkedWtDir, ['rev-parse', 'HEAD']), oldBaseSha);
        assert.equal(git(linkedWtDir, ['status', '--porcelain=v1']), '');
        assert.equal(readFileSync(join(linkedWtDir, 'eval.py'), 'utf8'), 'SCORE_OFFSET = 0.0\n');
        assert.equal(store.study(study.id).protocol_epoch, 1);
      } finally {
        (store as unknown as { study: typeof store.study }).study = origStudyRead;
        if (existsSync(linkedWtDir)) {
          git(root, ['worktree', 'remove', '--force', linkedWtDir]);
        }
      }

      // 8. Normal rollback: store.put throws after ref CAS -> CAS rolls canonical branch cleanly back to oldBaseSha
      const origPut = store.put.bind(store);
      const normalRollbackCause = new Error('Simulated SQLite store.put failure (normal rollback)');
      let sawUpdatedRefBeforeNormalThrow = false;
      (store as unknown as { put: typeof store.put }).put = (table, record) => {
        if (table === 'studies') {
          const currentRefDuringPut = git(root, ['rev-parse', canonicalFullRef]);
          sawUpdatedRefBeforeNormalThrow = currentRefDuringPut !== oldBaseSha;
          throw normalRollbackCause;
        }
        return origPut(table, record);
      };
      try {
        assert.throws(
          () => approveStudyUnlock(store, study.id),
          (err: unknown) => err === normalRollbackCause,
        );
        assert.equal(sawUpdatedRefBeforeNormalThrow, true, 'ref must have been updated before store.put threw');
        assert.equal(git(root, ['rev-parse', canonicalFullRef]), oldBaseSha, 'normal CAS rollback must restore oldBaseSha');
        assert.equal(git(root, ['cat-file', '-t', oldBaseSha]), 'commit');
        assert.equal(git(root, ['show', `${canonicalFullRef}:eval.py`]), 'SCORE_OFFSET = 0.0');
        assert.equal(store.study(study.id).protocol_epoch, 1);
        assert.equal(store.study(study.id).status, 'paused_awaiting_approval');
        assert.ok(store.study(study.id).pending_unlock);
      } finally {
        (store as unknown as { put: typeof store.put }).put = origPut;
      }

      // 9. P0 Concurrent update during store.put -> rollback CAS failure must NEVER force-overwrite thirdSha
      const thirdCommitTree = git(root, ['rev-parse', `${oldBaseSha}^{tree}`]);
      const thirdSha = git(root, ['commit-tree', thirdCommitTree, '-p', oldBaseSha, '-m', 'concurrent third commit']);
      assert.notEqual(thirdSha, oldBaseSha);

      const concurrentCause = new Error('Simulated store.put failure after concurrent ref advance');
      let advancedToThird = false;
      (store as unknown as { put: typeof store.put }).put = (table, record) => {
        if (table === 'studies') {
          // Advance canonical ref to thirdSha while unlock transaction is in flight, then fail store.put.
          git(root, ['update-ref', '--no-deref', canonicalFullRef, thirdSha]);
          advancedToThird = true;
          throw concurrentCause;
        }
        return origPut(table, record);
      };
      try {
        let caught: unknown = null;
        try {
          approveStudyUnlock(store, study.id);
        } catch (err) {
          caught = err;
        }
        assert.equal(advancedToThird, true);
        assert.ok(caught instanceof Error, 'must throw explicit reconciliation error');
        assert.match(caught.message, /rollback CAS.*failed/i);
        assert.match(caught.message, /reconciliation/i);
        assert.match(caught.message, /Simulated store\.put failure after concurrent ref advance/);
        assert.equal((caught as Error & { cause?: unknown }).cause, concurrentCause);
        assert.equal(
          git(root, ['rev-parse', canonicalFullRef]),
          thirdSha,
          'concurrent thirdSha MUST be retained and never force-overwritten by git branch -f',
        );
        assert.equal(git(root, ['cat-file', '-t', thirdSha]), 'commit');
        assert.equal(store.study(study.id).protocol_epoch, 1);
        assert.equal(store.study(study.id).status, 'paused_awaiting_approval');
      } finally {
        (store as unknown as { put: typeof store.put }).put = origPut;
        // Restore canonical branch to oldBaseSha for the clean unlock check below.
        git(root, ['update-ref', '--no-deref', canonicalFullRef, oldBaseSha]);
      }

      // 10. Clean unlock succeeds when canonical branch is not checked out anywhere, leaving main untouched
      const unlocked = approveStudyUnlock(store, study.id);
      assert.equal(unlocked.old_epoch, 1);
      assert.equal(unlocked.new_epoch, 2);
      assert.equal(store.study(study.id).protocol_epoch, 2);
      assert.equal(store.study(study.id).status, 'active');
      assert.equal(store.study(study.id).pending_unlock, null);
      assert.notEqual(git(root, ['rev-parse', canonicalFullRef]), oldBaseSha);
      assert.equal(git(root, ['show', `${canonicalFullRef}:eval.py`]), 'SCORE_OFFSET = 0.25');
      assert.equal(git(root, ['rev-parse', 'refs/heads/main']), mainHead);
      assert.equal(git(root, ['rev-parse', 'HEAD']), mainHead);
      assert.equal(git(root, ['status', '--porcelain=v1', '--', ':(exclude).mlstack']), '');
      assert.equal(readFileSync(join(root, 'eval.py'), 'utf8'), 'SCORE_OFFSET = 0.0\n');
    } finally {
      store.close();
    }
  } finally {
    rmSync(linkedWtDir, { recursive: true, force: true });
    rmSync(nonGitDir, { recursive: true, force: true });
    cleanup();
  }
});

test('@mlstack/engine separates creation vs persisted autonomous study config validation and validates WatchdogConfig and approval/digest fields', () => {
  const validShaA = 'a'.repeat(64);
  const validShaB = 'b'.repeat(64);
  const validIso = '2026-12-15T12:34:56.789Z';

  const baseCreation = {
    command_template: ['python3', 'train.py'],
    eval_command_template: ['python3', 'eval.py'],
    metric: 'val_loss',
    direction: 'minimize' as const,
    protocol: { dataset: 'tinyshakespeare-v1', split: 'val', evaluation: 'loss' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 8,
    max_wall_time_sec: 120,
    max_total_wall_time_sec: 600,
    sandbox: { mode: 'auto' as const, allow_network: false, memory_max: '16G', cpu_quota: '400%', tasks_max: 256 },
    sinks: ['mlflow'],
    watchdogs: {
      heartbeat_interval_ms: 2500,
      startup_grace_sec: 45,
      idle_window_sec: 120,
      nan_inf_enabled: true,
      oom_enabled: true,
      divergence_enabled: true,
      flatline_steps: 12,
      enable_baseline_pruning: true,
      prune_after_fraction: 0.25,
      prune_margin_fraction: 0.25,
      baseline_prune_align: 'wall_time' as const,
      asha_rungs: [0.25, 0.5],
    },
  };

  // 1. Creation validator accepts valid creation input (including all WatchdogConfig members and defaults)
  const validatedCreation = validateAutonomousStudyConfig(baseCreation);
  assert.deepEqual(validatedCreation.watchdogs, baseCreation.watchdogs);
  assert.deepEqual(validatedCreation.sandbox, baseCreation.sandbox);

  // Legitimate edge WatchdogConfig values & historical Sprint 0 shapes
  assert.deepEqual(validateWatchdogConfig({}), {});
  assert.deepEqual(validateWatchdogConfig({ heartbeat_interval_ms: 2000 }), { heartbeat_interval_ms: 2000 });
  assert.deepEqual(
    validateWatchdogConfig({ heartbeat_interval_ms: 2500, startup_grace_sec: 45, idle_window_sec: 120 }),
    { heartbeat_interval_ms: 2500, startup_grace_sec: 45, idle_window_sec: 120 },
  );
  assert.deepEqual(
    validateWatchdogConfig({
      heartbeat_interval_ms: 5000,
      startup_grace_sec: 0,
      idle_window_sec: 1,
      nan_inf_enabled: false,
      oom_enabled: false,
      divergence_enabled: false,
      flatline_steps: 0,
      enable_baseline_pruning: false,
      prune_after_fraction: 1,
      prune_margin_fraction: 0,
      baseline_prune_align: 'step',
      asha_rungs: [],
    }),
    {
      heartbeat_interval_ms: 5000,
      startup_grace_sec: 0,
      idle_window_sec: 1,
      nan_inf_enabled: false,
      oom_enabled: false,
      divergence_enabled: false,
      flatline_steps: 0,
      enable_baseline_pruning: false,
      prune_after_fraction: 1,
      prune_margin_fraction: 0,
      baseline_prune_align: 'step',
      asha_rungs: [],
    },
  );
  assert.deepEqual(validateWatchdogConfig({ flatline_steps: 4, prune_margin_fraction: 1.5 }), {
    flatline_steps: 4,
    prune_margin_fraction: 1.5,
  });

  // 2. WatchdogConfig rejects bad types, ranges, non-finite numbers, invalid enums, and unknown keys
  const badWatchdogs: Array<[unknown, RegExp]> = [
    [null, /watchdogs must be a non-null object/i],
    [[], /watchdogs must be a non-null object/i],
    [{ unknown_field: true }, /Unknown watchdogs field/i],
    [{ heartbeat_interval_ms: 1999 }, /heartbeat_interval_ms/i],
    [{ heartbeat_interval_ms: 5001 }, /heartbeat_interval_ms/i],
    [{ heartbeat_interval_ms: 2500.5 }, /heartbeat_interval_ms/i],
    [{ heartbeat_interval_ms: Number.NaN }, /heartbeat_interval_ms/i],
    [{ heartbeat_interval_ms: Number.POSITIVE_INFINITY }, /heartbeat_interval_ms/i],
    [{ heartbeat_interval_ms: '2500' }, /heartbeat_interval_ms/i],
    [{ startup_grace_sec: -1 }, /startup_grace_sec/i],
    [{ startup_grace_sec: 604801 }, /startup_grace_sec/i],
    [{ startup_grace_sec: Number.NaN }, /startup_grace_sec/i],
    [{ startup_grace_sec: Number.POSITIVE_INFINITY }, /startup_grace_sec/i],
    [{ startup_grace_sec: '60' }, /startup_grace_sec/i],
    [{ idle_window_sec: 0 }, /idle_window_sec/i],
    [{ idle_window_sec: -10 }, /idle_window_sec/i],
    [{ idle_window_sec: 604801 }, /idle_window_sec/i],
    [{ idle_window_sec: Number.NaN }, /idle_window_sec/i],
    [{ idle_window_sec: Number.POSITIVE_INFINITY }, /idle_window_sec/i],
    [{ idle_window_sec: '180' }, /idle_window_sec/i],
    [{ nan_inf_enabled: 'yes' }, /nan_inf_enabled/i],
    [{ oom_enabled: 'no' }, /oom_enabled/i],
    [{ divergence_enabled: 1 }, /divergence_enabled/i],
    [{ enable_baseline_pruning: 0 }, /enable_baseline_pruning/i],
    [{ flatline_steps: -1 }, /flatline_steps/i],
    [{ flatline_steps: 1 }, /flatline_steps/i],
    [{ flatline_steps: 3 }, /flatline_steps/i],
    [{ flatline_steps: 4.5 }, /flatline_steps/i],
    [{ flatline_steps: Number.NaN }, /flatline_steps/i],
    [{ flatline_steps: '12' }, /flatline_steps/i],
    [{ prune_after_fraction: 0 }, /prune_after_fraction/i],
    [{ prune_after_fraction: -0.25 }, /prune_after_fraction/i],
    [{ prune_after_fraction: 1.01 }, /prune_after_fraction/i],
    [{ prune_after_fraction: Number.NaN }, /prune_after_fraction/i],
    [{ prune_after_fraction: Number.POSITIVE_INFINITY }, /prune_after_fraction/i],
    [{ prune_margin_fraction: -0.01 }, /prune_margin_fraction/i],
    [{ prune_margin_fraction: Number.NaN }, /prune_margin_fraction/i],
    [{ prune_margin_fraction: Number.POSITIVE_INFINITY }, /prune_margin_fraction/i],
    [{ baseline_prune_align: 'epoch' }, /baseline_prune_align/i],
    [{ baseline_prune_align: null }, /baseline_prune_align/i],
    [{ asha_rungs: 'oops' }, /asha_rungs/i],
    [{ asha_rungs: [0] }, /asha_rungs/i],
    [{ asha_rungs: [1] }, /asha_rungs/i],
    [{ asha_rungs: [-0.25] }, /asha_rungs/i],
    [{ asha_rungs: [0.25, 1.2] }, /asha_rungs/i],
    [{ asha_rungs: [Number.NaN] }, /asha_rungs/i],
    [{ asha_rungs: [Number.POSITIVE_INFINITY] }, /asha_rungs/i],
    [{ asha_rungs: ['0.25'] }, /asha_rungs/i],
  ];
  for (const [bad, pattern] of badWatchdogs) {
    assert.throws(() => validateWatchdogConfig(bad), pattern);
    assert.throws(() => validateAutonomousStudyConfig({ ...baseCreation, watchdogs: bad }), pattern);
  }

  // 3. SandboxConfig and sinks reject unknown fields, control chars, and empty entries
  assert.throws(() => validateSandboxConfig({ unknown_opt: true }), /Unknown sandbox field/i);
  assert.throws(() => validateSandboxConfig({ memory_max: '16G\nBad=1' }), /memory_max/i);
  assert.throws(() => validateSandboxConfig({ cpu_quota: '200%\0' }), /cpu_quota/i);
  assert.throws(() => validateAutonomousStudyConfig({ ...baseCreation, sinks: [''] }), /sinks/i);

  // 4. Creation validator rejects persisted-only digest/approval fields
  assert.throws(() => validateAutonomousStudyConfig({ ...baseCreation, immutable_digest: validShaA }), /persisted field "immutable_digest"/i);
  assert.throws(() => validateAutonomousStudyConfig({ ...baseCreation, approved_at: null }), /persisted field "approved_at"/i);
  assert.throws(() => validateAutonomousStudyConfig({ ...baseCreation, approval_digest: null }), /persisted field "approval_digest"/i);

  // 5. Persisted validator accepts valid draft and valid approved configs, and rejects missing/bad digests or approvals
  const validDraft = {
    ...baseCreation,
    immutable_digest: validShaA,
    approved_at: null,
    approval_digest: null,
  };
  const validApproved = {
    ...baseCreation,
    immutable_digest: validShaA,
    approved_at: validIso,
    approval_digest: validShaB,
  };
  assert.equal(validatePersistedAutonomousStudyConfig(validDraft).approved_at, null);
  assert.equal(validatePersistedAutonomousStudyConfig(validDraft).approval_digest, null);
  assert.equal(validatePersistedAutonomousStudyConfig(validApproved).approved_at, validIso);
  assert.equal(validatePersistedAutonomousStudyConfig(validApproved).approval_digest, validShaB);

  const badPersisted: Array<[Record<string, unknown>, RegExp]> = [
    [(() => { const c = { ...validDraft } as Record<string, unknown>; delete c.immutable_digest; return c; })(), /requires immutable_digest/i],
    [{ ...validDraft, immutable_digest: 'oops' }, /immutable_digest must be a 64-character/i],
    [{ ...validDraft, immutable_digest: null }, /immutable_digest must be a 64-character/i],
    [{ ...validDraft, immutable_digest: 'a'.repeat(63) }, /immutable_digest must be a 64-character/i],
    [{ ...validDraft, immutable_digest: 'A'.repeat(64) }, /immutable_digest must be a 64-character/i],
    [(() => { const c = { ...validDraft } as Record<string, unknown>; delete c.approved_at; return c; })(), /requires approved_at/i],
    [{ ...validDraft, approved_at: 123 }, /approved_at must be a valid ISO-8601/i],
    [{ ...validDraft, approved_at: 'not-a-date' }, /approved_at must be a valid ISO-8601/i],
    [{ ...validDraft, approved_at: '2026-12-15' }, /approved_at must be a valid ISO-8601/i],
    [{ ...validDraft, approved_at: '2026-02-31T00:00:00.000Z' }, /approved_at must be a valid ISO-8601/i],
    [(() => { const c = { ...validDraft } as Record<string, unknown>; delete c.approval_digest; return c; })(), /requires approval_digest/i],
    [{ ...validDraft, approval_digest: 'oops' }, /approval_digest must be a 64-character/i],
    [{ ...validDraft, approval_digest: 123 }, /approval_digest must be a 64-character/i],
    [{ ...validDraft, approved_at: validIso, approval_digest: null }, /must both be null.*or both be non-null/i],
    [{ ...validDraft, approved_at: null, approval_digest: validShaB }, /must both be null.*or both be non-null/i],
    [{ ...validDraft, watchdogs: { asha_rungs: 'oops' } }, /asha_rungs/i],
    [{ ...validDraft, watchdogs: { oom_enabled: 'no' } }, /oom_enabled/i],
  ];
  for (const [bad, pattern] of badPersisted) {
    assert.throws(() => validatePersistedAutonomousStudyConfig(bad), pattern);
  }

  // 6. End-to-end createAutonomousStudy + approveAutonomousStudy produce valid persisted configs and reject bad watchdogs at creation
  const { root, cleanup } = makeTempProject();
  try {
    writeFileSync(join(root, 'eval.py'), 'SCORE = 1.0\n', 'utf8');
    writeFileSync(join(root, 'train.py'), 'LR = 0.01\n', 'utf8');
    execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['add', '-A'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });

    const store = new Store(root);
    try {
      assert.throws(
        () =>
          createAutonomousStudy(store, {
            title: 'Bad Watchdog Study',
            hypothesis: 'Should reject bad watchdogs at creation',
            ...baseCreation,
            watchdogs: { oom_enabled: 'no' as unknown as boolean },
          }),
        /oom_enabled/i,
      );
      const created = createAutonomousStudy(store, {
        title: 'Valid Persisted Study',
        hypothesis: 'Draft and approved configs pass persisted validator',
        ...baseCreation,
      });
      const validatedDraft = validatePersistedAutonomousStudyConfig(created.config);
      assert.equal(validatedDraft.approved_at, null);
      assert.equal(validatedDraft.approval_digest, null);
      assert.match(validatedDraft.immutable_digest, /^[a-f0-9]{64}$/);

      const approved = approveAutonomousStudy(store, created.id);
      const validatedApproved = validatePersistedAutonomousStudyConfig(approved.config);
      assert.ok(validatedApproved.approved_at);
      assert.match(validatedApproved.approval_digest!, /^[a-f0-9]{64}$/);
    } finally {
      store.close();
    }
  } finally {
    cleanup();
  }
});
