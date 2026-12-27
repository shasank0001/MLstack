import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  approve,
  approveAutonomousStudy,
  captureRegisteredCheckpoints,
  captureRunArtifacts,
  createAutonomousStudy,
  createStudy,
  evaluateCalibrationResult,
  executionDigest,
  ingest,
  launch,
  propose,
  proposeCalibrationRun,
  runDirectory,
  runExperimentPreflight,
  saveCheckpoint,
  Store,
} from '@mlstack/engine';

function initRepo(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r6@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R6'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

async function waitForTerminal(store: Store, runId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = store.run(runId);
    if (r.status !== 'active' && r.status !== 'approved' && r.status !== 'proposed') {
      const j = store.jobFor(runId);
      const finalized = !j?.finalization || Boolean(j.finalization.completed_at);
      if (finalized && r.ingestion !== 'pending' && (r.status !== 'completed' || Boolean(r.capture || r.capture_error))) {
        return;
      }
    }
    await new Promise(res => setTimeout(res, 50));
  }
  throw new Error(`Timed out waiting for run ${runId}`);
}

test('R6 preflight detects Python, PyTorch, Lightning, Hugging Face Trainer, and Node entry points & evaluators', () => {
  const fixtures: Array<{
    label: string;
    files: Record<string, string>;
    expectedPath: string;
    expectedFramework: string;
    expectedEvalPath?: string;
  }> = [
    {
      label: 'PyTorch',
      files: {
        'src/train.py': [
          'import torch',
          'import torch.nn as nn',
          'batch_size = 64',
          'epochs = 10',
          'def train():',
          '    loss.backward()',
          '    optimizer.step()',
          'if __name__ == "__main__":',
          '    train()',
        ].join('\n'),
        'eval.py': 'def evaluate(): return 0.9\n',
        'data/train.csv': 'x,y\n1,2\n',
      },
      expectedPath: 'src/train.py',
      expectedFramework: 'pytorch',
      expectedEvalPath: 'eval.py',
    },
    {
      label: 'PyTorch Lightning',
      files: {
        'train.py': [
          'import torch',
          'import lightning.pytorch as L',
          'class LitModel(L.LightningModule): pass',
          'if __name__ == "__main__":',
          '    trainer = L.Trainer(max_epochs=5)',
          '    trainer.fit(LitModel())',
        ].join('\n'),
        'evaluate.py': 'print("eval")\n',
      },
      expectedPath: 'train.py',
      expectedFramework: 'pytorch_lightning',
      expectedEvalPath: 'evaluate.py',
    },
    {
      label: 'Hugging Face Trainer',
      files: {
        'finetune.py': [
          'from transformers import AutoModelForCausalLM, Trainer, TrainingArguments',
          'args = TrainingArguments(output_dir="out", bf16=True, per_device_train_batch_size=8)',
          'model = AutoModelForCausalLM.from_pretrained("gpt2")',
          'trainer = Trainer(model=model, args=args)',
          'if __name__ == "__main__":',
          '    trainer.train()',
        ].join('\n'),
      },
      expectedPath: 'finetune.py',
      expectedFramework: 'huggingface_trainer',
    },
    {
      label: 'Generic Python',
      files: {
        'main.py': [
          'import argparse',
          'def main():',
          '    print("running")',
          'if __name__ == "__main__":',
          '    main()',
        ].join('\n'),
      },
      expectedPath: 'main.py',
      expectedFramework: 'python',
    },
    {
      label: 'Node.js',
      files: {
        'train.mjs': [
          'import { writeFileSync } from "node:fs";',
          'console.log("MLSTACK_METRICS_JSONL_PATH");',
        ].join('\n'),
        'eval.mjs': 'export function score() { return 1; }\n',
      },
      expectedPath: 'train.mjs',
      expectedFramework: 'node',
      expectedEvalPath: 'eval.mjs',
    },
  ];

  for (const fx of fixtures) {
    const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-preflight-fx-'));
    try {
      for (const [rel, content] of Object.entries(fx.files)) {
        const full = join(root, rel);
        mkdirSync(join(full, '..'), { recursive: true });
        writeFileSync(full, content);
      }

      const report = runExperimentPreflight(root, { availableGpuIds: ['0'] });
      assert.equal(report.read_only, true, `${fx.label}: must be read_only`);
      assert.equal(report.safety.code_executed, false, `${fx.label}: must not execute code`);
      assert.equal(report.safety.ledger_mutated, false, `${fx.label}: must not mutate ledger`);
      assert.equal(existsSync(join(root, '.mlstack')), false, `${fx.label}: must not create .mlstack`);

      assert.ok(report.recommended_entry_point, `${fx.label}: expected entry point`);
      assert.equal(report.recommended_entry_point.path, fx.expectedPath, `${fx.label}: path`);
      assert.equal(report.recommended_entry_point.framework, fx.expectedFramework, `${fx.label}: framework`);

      if (fx.expectedEvalPath) {
        const ev = report.evaluators.find(e => e.path === fx.expectedEvalPath);
        assert.ok(ev, `${fx.label}: expected evaluator ${fx.expectedEvalPath}`);
        assert.equal(ev.exists, true);
        assert.equal(ev.hashable, true);
        assert.match(ev.sha256 ?? '', /^[a-f0-9]{64}$/);
        assert.equal(
          report.entry_points.some(ep => ep.path === fx.expectedEvalPath),
          false,
          `${fx.label}: evaluator must not be listed as training entry point`,
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

test('R6 preflight skips secret files/dirs and rejects symlinks escaping project root', () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-preflight-sec-'));
  const outside = mkdtempSync(join(tmpdir(), 'mlstack-r6-preflight-out-'));
  try {
    writeFileSync(join(outside, 'evil_train.py'), 'import torch\nif __name__ == "__main__": pass\n');
    writeFileSync(join(outside, 'secret_data.csv'), 'secret,val\n1,2\n');

    writeFileSync(join(root, '.env'), 'API_KEY=super-secret-value\n');
    writeFileSync(join(root, 'secrets.json'), '{"token": "never-expose"}\n');
    writeFileSync(join(root, 'api_key.py'), 'SECRET = "12345"\n');
    writeFileSync(join(root, 'id_rsa'), 'PRIVATE KEY\n');
    writeFileSync(join(root, 'train.py'), 'import torch\nif __name__ == "__main__":\n    print("ok")\n');
    writeFileSync(join(root, 'eval.py'), 'print("eval")\n');

    // Escaping symlinks + in-project symlink
    symlinkSync(join(outside, 'evil_train.py'), join(root, 'linked_train.py'));
    symlinkSync(outside, join(root, 'linked_data'));
    symlinkSync(join(root, 'train.py'), join(root, 'local_alias_train.py'));

    const report = runExperimentPreflight(root, {
      availableGpuIds: [],
      datasetPaths: ['.env', 'linked_data'],
      evaluatorPaths: ['.env', 'linked_train.py'],
    });

    // Secret files never leak into entry points, evaluators, or data access.
    assert.ok(report.safety.secret_paths_skipped >= 4);
    assert.equal(report.entry_points.some(e => e.path.includes('api_key') || e.path.includes('linked_train')), false);
    assert.equal(report.entry_points.some(e => e.path === 'local_alias_train.py'), false);
    assert.equal(report.recommended_entry_point?.path, 'train.py');

    // Escaping symlinks explicitly rejected.
    assert.ok(report.safety.rejected_symlinks.some(s => s.path === 'linked_train.py' && s.reason === 'symlink_escapes_root'));
    assert.ok(report.safety.rejected_symlinks.some(s => s.path === 'linked_data' && s.reason === 'symlink_escapes_root'));
    assert.ok(report.safety.skipped_symlinks.includes('local_alias_train.py'));

    // Explicit secret & escaping dataset/evaluator paths fail safely.
    assert.equal(report.data_access.status, 'fail');
    const envData = report.data_access.items.find(i => i.path === '.env');
    assert.equal(envData?.accessible, false);
    assert.equal(envData?.kind, 'rejected');
    const escapeData = report.data_access.items.find(i => i.path === 'linked_data');
    assert.equal(escapeData?.accessible, false);
    assert.equal(escapeData?.kind, 'rejected');

    assert.equal(report.evaluator_integrity.status, 'fail');
    const envEval = report.evaluators.find(e => e.path === '.env');
    assert.equal(envEval?.hashable, false);
    const escapeEval = report.evaluators.find(e => e.path === 'linked_train.py');
    assert.equal(escapeEval?.hashable, false);

    // Ensure secret contents never appear anywhere in serialized output.
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes('super-secret-value'), false);
    assert.equal(serialized.includes('never-expose'), false);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R6 preflight is strictly read-only, labels heuristic estimates & uncertainty, reports study budget, and calibration draft requires separate approval', () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-preflight-ro-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(
      join(root, 'train.mjs'),
      "import { writeFileSync } from 'node:fs'; writeFileSync('EXECUTED.marker', 'must-never-run');\n",
    );
    writeFileSync(join(root, 'eval.mjs'), 'export const VERSION = 1;\n');
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'val.jsonl'), '{"x":1}\n');

    // 1. Uninitialized project: zero files created, zero code executed.
    const uninitReport = runExperimentPreflight(root, {
      availableGpuIds: ['0', '1'],
      gpuInfo: [
        { id: '0', name: 'RTX 4090', total_vram_mib: 24576 },
        { id: '1', name: 'RTX 4090', total_vram_mib: 24576 },
      ],
    });
    assert.equal(existsSync(join(root, 'EXECUTED.marker')), false, 'preflight must never execute project code');
    assert.equal(existsSync(join(root, '.mlstack')), false, 'preflight must never create .mlstack');
    assert.equal(uninitReport.device.mode, 'gpu');
    assert.deepEqual(uninitReport.device.available_device_ids, ['0', '1']);
    assert.equal(uninitReport.device.total_vram_mib, 24576);
    assert.equal(uninitReport.data_access.status, 'pass');
    assert.equal(uninitReport.budget, null);

    // Labeled pre-calibration resource estimates.
    assert.equal(uninitReport.resource_estimate.source, 'pre_calibration_heuristic');
    assert.equal(uninitReport.resource_estimate.calibrated, false);
    assert.equal(uninitReport.resource_estimate.uncertainty_level, 'high');
    assert.ok(uninitReport.resource_estimate.assumptions.length >= 3);
    assert.ok(uninitReport.resource_estimate.assumptions.some(a => a.toLowerCase().includes('pre-calibration')));
    assert.ok(uninitReport.resource_estimate.estimated_wall_time_sec !== null);
    assert.ok(uninitReport.resource_estimate.estimated_peak_vram_mib !== null);

    // Calibration draft requires explicit approval and never auto-approves or launches.
    assert.equal(uninitReport.calibration_draft.available, true);
    assert.equal(uninitReport.calibration_draft.approval_required, true);
    assert.equal(uninitReport.calibration_draft.auto_approved, false);
    assert.equal(uninitReport.calibration_draft.auto_launched, false);
    assert.equal(uninitReport.calibration_draft.approval_command, 'mlctl run approve <id> --dialog --launch');
    assert.equal(uninitReport.calibration_draft.spec?.purpose, 'exploration');
    assert.equal(uninitReport.calibration_draft.spec?.startup_check?.enabled, true);

    // 2. With initialized Store + autonomous study: zero ledger mutation, reports budget & immutable digest.
    initRepo(root);
    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'R6 Preflight Study',
        hypothesis: 'Test budget and preflight inspection',
        command_template: [process.execPath, 'train.mjs'],
        eval_command_template: [process.execPath, 'eval.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'data/val.jsonl', split: 'val', evaluation: 'eval.mjs' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 8,
        reserved_confirmations: 2,
        max_wall_time_sec: 120,
        max_total_wall_time_sec: 600,
        sandbox: { mode: 'off' },
      });
      approveAutonomousStudy(store, study.id);

      const runsBefore = store.runsForStudy(study.id).length;
      const eventsBefore = store.latestEventSeq();

      const studyReport = runExperimentPreflight(root, {
        store,
        studyId: study.id,
        availableGpuIds: ['0'],
      });

      assert.equal(existsSync(join(root, 'EXECUTED.marker')), false);
      assert.equal(store.runsForStudy(study.id).length, runsBefore, 'preflight must not add runs');
      assert.equal(store.latestEventSeq(), eventsBefore, 'preflight must not emit events');
      assert.equal(studyReport.evaluator_integrity.immutable_digest_verified, true);
      assert.equal(studyReport.budget?.runs_remaining, 8);
      assert.equal(studyReport.budget?.reserved_confirmations, 2);
      assert.equal(studyReport.budget?.exploration_runs_remaining, 6);
      assert.equal(studyReport.budget?.wall_time_remaining_sec, 600);
      assert.deepEqual(studyReport.calibration_draft.spec?.command, [process.execPath, 'train.mjs']);
      assert.equal(studyReport.calibration_draft.spec?.timeout_seconds, 60);

      rmSync(join(root, 'data', 'val.jsonl'));
      const missingInput = runExperimentPreflight(root, { store, studyId: study.id, availableGpuIds: [] });
      assert.equal(missingInput.data_access.status, 'fail', 'the parent directory cannot satisfy a missing study input');
      writeFileSync(join(root, 'data', 'val.jsonl'), '{"x":1}\n');

      // 3. H14 / Neon #7: proposeCalibrationRun REFUSES autonomous studies so no unlaunchable
      // worktree-less run is created or study budget consumed.
      const runsBeforeAutoCal = store.runsForStudy(study.id).length;
      const eventsBeforeAutoCal = store.latestEventSeq();
      assert.throws(
        () => proposeCalibrationRun(store, study.id, { availableGpuIds: ['0'] }),
        /autonomous study.*interactive study/i,
      );
      assert.equal(store.runsForStudy(study.id).length, runsBeforeAutoCal, 'refused autonomous calibration must create zero runs');
      assert.equal(store.latestEventSeq(), eventsBeforeAutoCal, 'refused autonomous calibration must emit zero events');
      assert.equal(existsSync(join(root, 'EXECUTED.marker')), false, 'refused calibration must never execute code');

      // 4. On an interactive study, proposeCalibrationRun stamps calibration provenance and leaves
      // the run 'proposed' with NO approval and NO job.
      const interactiveStudy = createStudy(store, 'Interactive Preflight Study', 'Verify interactive calibration proposal');
      const proposed = proposeCalibrationRun(store, interactiveStudy.id, { availableGpuIds: ['0'] });
      assert.equal(proposed.status, 'proposed');
      assert.equal(proposed.approved, false);
      assert.equal(proposed.launched, false);
      assert.equal(proposed.approval_required, true);
      assert.equal(proposed.approval_command, `mlctl run approve ${proposed.run.id} --dialog --launch --project '${root}'`);
      assert.equal(proposed.run.status, 'proposed');
      assert.equal(proposed.run.approved_at, null);
      assert.equal(proposed.run.approval_digest, null);
      assert.equal(proposed.run.annotations?.preflight_calibration, true);
      assert.equal(proposed.run.annotations?.calibration, true);
      assert.equal(proposed.run.annotations?.calibration_study_id, interactiveStudy.id);
      assert.equal(store.jobFor(proposed.run.id), undefined, 'proposing calibration must create zero jobs');
      assert.equal(existsSync(join(root, 'EXECUTED.marker')), false, 'proposing calibration must never execute code');
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R6 evaluateCalibrationResult verifies device, provenance, observed parameters, metrics, checkpoint capture, and calibrated estimates on a completed separately-approved run', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-calibration-eval-'));
  const prevGpu = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = 'none';
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\nckpt.bin\n');
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'train.jsonl'), '{"id":1}\n{"id":2}\n');
    writeFileSync(join(root, 'eval.mjs'), 'export const EVAL = "top1";\n');
    writeFileSync(
      join(root, 'train.mjs'),
      [
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "import { dirname } from 'node:path';",
        'if (process.env.MLSTACK_STARTUP_CHECK === "1" && process.env.MLSTACK_STARTUP_REPORT_PATH) {',
        '  const report = {',
        '    schema_version: 1,',
        '    model: { arch: "tiny_cnn", width: 32 },',
        '    optimizer: { name: "adamw", lr: 0.001 },',
        '    scheduler: { name: "cosine" },',
        '    parameters: { lr: 0.001, batch_size: 16 },',
        '    batch_loss: 0.62,',
        '    grad_norm: 1.15,',
        '    estimated_vram_mib: 1024,',
        '  };',
        '  mkdirSync(dirname(process.env.MLSTACK_STARTUP_REPORT_PATH), { recursive: true });',
        '  writeFileSync(process.env.MLSTACK_STARTUP_REPORT_PATH, JSON.stringify(report));',
        '  process.exit(0);',
        '}',
        'const metricsPath = process.env.MLSTACK_METRICS_JSONL_PATH;',
        'mkdirSync(dirname(metricsPath), { recursive: true });',
        'const lines = [',
        '  JSON.stringify({ name: "train_loss", step: 1, value: 0.61 }),',
        '  JSON.stringify({ name: "val_loss", step: 1, value: 0.54 }),',
        '  JSON.stringify({ name: "val_loss", step: 2, value: 0.42 }),',
        '];',
        'writeFileSync(metricsPath, lines.join("\\n") + "\\n");',
        'writeFileSync("ckpt.bin", Buffer.from("calibration-checkpoint-weights-v1"));',
      ].join('\n') + '\n',
    );
    initRepo(root);

    const store = new Store(root);
    try {
      const study = createStudy(store, 'R6 Calibration Verification', 'Verify calibration workflow end-to-end');

      // Propose calibration run (uses process.execPath via explicit override or detected node).
      const proposed = proposeCalibrationRun(store, study.id, {
        availableGpuIds: [],
        calibrationTimeoutSec: 30,
      });
      assert.equal(proposed.run.status, 'proposed');
      assert.equal(store.jobFor(proposed.run.id), undefined);

      // An unapproved proposed run must fail evaluateCalibrationResult.
      const preApprovalEval = evaluateCalibrationResult(store, proposed.run.id);
      assert.equal(preApprovalEval.ready_for_baseline, false);
      assert.equal(preApprovalEval.separately_approved, false);
      assert.equal(preApprovalEval.status, 'failed');

      // Separately approve and launch the calibration run.
      approve(store, proposed.run.id);
      launch(store, proposed.run.id);
      await waitForTerminal(store, proposed.run.id);

      // Register checkpoint and refresh capture so checkpoint integrity + manifest reference are verified.
      const ckpt = saveCheckpoint(store, proposed.run.id, 2, 'ckpt.bin');
      captureRunArtifacts(store, proposed.run.id, { refresh: true });

      const calEval = evaluateCalibrationResult(store, proposed.run.id);
      assert.equal(calEval.separately_approved, true);
      assert.equal(calEval.ready_for_baseline, true);
      assert.equal(calEval.status, 'verified');
      assert.equal(calEval.summary.fail, 0);

      // Device recorded
      assert.equal(calEval.device.recorded, true);
      assert.equal(calEval.device.mode, 'cpu');
      assert.deepEqual(calEval.device.device_ids, []);

      // Provenance & capture verified
      assert.equal(calEval.inputs_and_provenance.provenance_present, true);
      assert.match(calEval.inputs_and_provenance.source_digest ?? '', /^[a-f0-9]{64}$/);
      assert.equal(calEval.inputs_and_provenance.capture_verified, true);

      // Observed startup parameters verified
      assert.equal(calEval.observed_parameters.startup_check_present, true);
      assert.equal(calEval.observed_parameters.startup_check_status, 'verified');
      assert.equal(calEval.observed_parameters.observed?.batch_loss, 0.62);
      assert.equal(calEval.observed_parameters.observed?.estimated_vram_mib, 1024);

      // Structured metrics ingested
      assert.equal(calEval.metrics.ingestion, 'complete');
      assert.equal(calEval.metrics.primary_metric, 'val_loss');
      assert.equal(calEval.metrics.primary_final, 0.42);
      assert.equal(calEval.metrics.evidence_state, 'verified');
      assert.ok(calEval.metrics.point_count >= 3);

      // Checkpoint capture verified
      assert.equal(calEval.checkpoint_capture.checkpoints_present, true);
      assert.equal(calEval.checkpoint_capture.total, 1);
      assert.equal(calEval.checkpoint_capture.verified, 1);
      assert.equal(calEval.checkpoint_capture.failed, 0);
      assert.equal(calEval.checkpoint_capture.in_capture_manifest, true);

      // Calibrated estimates replace heuristics and label their measured assumptions.
      assert.ok(calEval.calibrated_estimate);
      assert.equal(calEval.calibrated_estimate.source, 'calibrated_run');
      assert.equal(calEval.calibrated_estimate.calibrated, true);
      assert.equal(calEval.calibrated_estimate.calibration_run_id, proposed.run.id);
      assert.ok(typeof calEval.calibrated_estimate.estimated_wall_time_sec === 'number');
      assert.equal(calEval.calibrated_estimate.estimated_peak_vram_mib, 1024);
      assert.ok(calEval.calibrated_estimate.assumptions.some(a => a.includes(proposed.run.id)));
      assert.ok(calEval.calibrated_estimate.assumptions.some(a => a.includes('1024 MiB')));

      // Preflight automatically picks up the completed calibration run and updates resource_estimate!
      const postPreflight = runExperimentPreflight(root, {
        store,
        studyId: study.id,
        availableGpuIds: [],
        expectedFullRunMultiplier: 10,
      });
      assert.equal(postPreflight.resource_estimate.source, 'calibrated_run');
      assert.equal(postPreflight.resource_estimate.calibrated, true);
      assert.equal(postPreflight.resource_estimate.calibration_run_id, proposed.run.id);
      assert.equal(postPreflight.resource_estimate.uncertainty_level, 'medium');
      assert.ok(postPreflight.resource_estimate.assumptions.some(a => a.includes('10x')));
      assert.equal(postPreflight.calibration_evaluation?.run_id, proposed.run.id);

      // Mutating the captured immutable checkpoint must fail checkpoint verification!
      const ckptAbs = join(root, ckpt.path);
      chmodSync(ckptAbs, 0o600);
      writeFileSync(ckptAbs, Buffer.from('corrupted-checkpoint-bytes'));
      const tamperedEval = evaluateCalibrationResult(store, proposed.run.id);
      const beforeRetry = store.run(proposed.run.id).capture;
      assert.throws(() => captureRegisteredCheckpoints(store, proposed.run.id), /checkpoint integrity/i);
      assert.deepEqual(store.run(proposed.run.id).capture, beforeRetry);
      assert.equal(tamperedEval.calibrated_estimate, null);
      assert.equal(tamperedEval.ready_for_baseline, false);
      assert.equal(tamperedEval.checkpoint_capture.failed, 1);
      assert.equal(tamperedEval.checkpoint_capture.items[0]?.state, 'changed');
    } finally {
      store.close();
    }
  } finally {
    if (prevGpu === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpu;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('H14 / Neon #7: evaluateCalibrationResult rejects wrong-study/epoch runs, unannotated runs, missing approval events, missing startup_check_report, auxiliary-only cached metrics, and missing required checkpoints', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-h14-cal-'));
  const prevGpu = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = 'none';
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'val.jsonl'), '{"id":1}\n');
    writeFileSync(join(root, 'eval.mjs'), 'export const EVAL = 1;\n');
    writeFileSync(
      join(root, 'train.mjs'),
      [
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "import { dirname } from 'node:path';",
        'if (process.env.MLSTACK_STARTUP_CHECK === "1" && process.env.MLSTACK_STARTUP_REPORT_PATH) {',
        '  mkdirSync(dirname(process.env.MLSTACK_STARTUP_REPORT_PATH), { recursive: true });',
        '  writeFileSync(process.env.MLSTACK_STARTUP_REPORT_PATH, JSON.stringify({',
        '    schema_version: 1,',
        '    model: { arch: "mlp" },',
        '    optimizer: { name: "adamw" },',
        '    scheduler: { name: "cosine" },',
        '    parameters: { lr: 0.001 },',
        '  }));',
        '  process.exit(0);',
        '}',
        'const metricsPath = process.env.MLSTACK_METRICS_JSONL_PATH;',
        'mkdirSync(dirname(metricsPath), { recursive: true });',
        'writeFileSync(metricsPath, JSON.stringify({ name: "val_loss", step: 1, value: 0.5 }) + "\\n");',
      ].join('\n') + '\n',
    );
    initRepo(root);

    const store = new Store(root);
    try {
      const studyA = createStudy(store, 'Study A', 'Calibration source study');
      const studyB = createStudy(store, 'Study B', 'Different target study');

      // 1. Complete a valid calibration run on studyA (no checkpoints saved)
      const calProp = proposeCalibrationRun(store, studyA.id, { availableGpuIds: [], calibrationTimeoutSec: 30 });
      assert.equal(calProp.run.annotations?.calibration, true);
      assert.equal(calProp.run.annotations?.calibration_study_id, studyA.id);
      approve(store, calProp.run.id);
      launch(store, calProp.run.id);
      await waitForTerminal(store, calProp.run.id);

      // Baseline positive control on studyA (without requireCheckpoint) passes with warning on checkpoints
      const okEval = evaluateCalibrationResult(store, calProp.run.id, { studyId: studyA.id });
      assert.equal(okEval.ready_for_baseline, true);
      assert.equal(okEval.status, 'verified_with_warnings');

      // 1a. requireCheckpoint=true fails when no verified checkpoint exists
      const needCkptEval = evaluateCalibrationResult(store, calProp.run.id, {
        studyId: studyA.id,
        requireCheckpoint: true,
      });
      assert.equal(needCkptEval.ready_for_baseline, false);
      assert.equal(needCkptEval.checks.find(c => c.id === 'calibration_checkpoints')?.status, 'fail');

      // 1b. Wrong-study run fails when studyId=studyB.id is passed
      const wrongStudyEval = evaluateCalibrationResult(store, calProp.run.id, { studyId: studyB.id });
      assert.equal(wrongStudyEval.ready_for_baseline, false);
      assert.equal(wrongStudyEval.checks.find(c => c.id === 'calibration_provenance')?.status, 'fail');

      // 1c. Protocol epoch mismatch fails
      const sA = store.study(studyA.id);
      sA.protocol_epoch = 2;
      store.put('studies', sA);
      const wrongEpochEval = evaluateCalibrationResult(store, calProp.run.id, { studyId: studyA.id });
      assert.equal(wrongEpochEval.ready_for_baseline, false);
      assert.equal(wrongEpochEval.checks.find(c => c.id === 'calibration_provenance')?.status, 'fail');
      // Restore epoch for subsequent checks
      sA.protocol_epoch = 1;
      store.put('studies', sA);

      // 2. Unannotated ordinary run fails calibration provenance even when completed & approved
      const ordinary = propose(store, studyA.id, {
        name: 'ordinary-train',
        command: [process.execPath, 'train.mjs'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'data/val.jsonl', split: 'val', evaluation: 'eval.mjs' },
        startup_check: { enabled: true, timeout_seconds: 15 },
        timeout_seconds: 30,
      });
      approve(store, ordinary.id);
      launch(store, ordinary.id);
      await waitForTerminal(store, ordinary.id);
      const unannotatedEval = evaluateCalibrationResult(store, ordinary.id, { studyId: studyA.id });
      assert.equal(unannotatedEval.ready_for_baseline, false);
      assert.equal(unannotatedEval.checks.find(c => c.id === 'calibration_provenance')?.status, 'fail');

      // 3. Missing approval event: run has approved_at & approval_digest stamped on DB record,
      //    but NO run.approved event in ledger -> must fail explicit approval check!
      const forged = proposeCalibrationRun(store, studyA.id, { availableGpuIds: [], calibrationTimeoutSec: 30 });
      const forgedRun = store.run(forged.run.id);
      forgedRun.status = 'completed';
      forgedRun.approved_at = new Date().toISOString();
      forgedRun.approval_digest = 'f'.repeat(64);
      forgedRun.startup_check_report = {
        schema_version: 1,
        status: 'verified',
        checked_at: new Date().toISOString(),
        mismatches: [],
        unverified_fields: [],
        error: null,
      };
      store.put('runs', forgedRun);
      const ts = new Date().toISOString();
      store.putJob({
        id: 'job-forged-1',
        run_id: forgedRun.id,
        status: 'exited',
        worker: null,
        child: null,
        created_at: ts,
        started_at: ts,
        finished_at: ts,
        heartbeat_at: ts,
        exit_code: 0,
        signal: null,
        reason: null,
        cancel_requested: false,
        device_ids: [],
      });
      const forgedDir = runDirectory(store, forgedRun.id);
      mkdirSync(forgedDir, { recursive: true });
      writeFileSync(join(forgedDir, 'metrics.jsonl'), JSON.stringify({ name: 'val_loss', step: 1, value: 0.5 }) + '\n');
      assert.equal(ingest(store, forgedRun.id).status, 'complete');

      const missingEventEval = evaluateCalibrationResult(store, forgedRun.id, { studyId: studyA.id });
      assert.equal(missingEventEval.separately_approved, false);
      assert.equal(missingEventEval.ready_for_baseline, false);
      assert.equal(missingEventEval.checks.find(c => c.id === 'calibration_execution')?.status, 'fail');

      // 4. Missing startup_check_report when startup_check is enabled -> must FAIL (not warn)
      const noStartupRun = store.run(calProp.run.id);
      const savedStartupReport = noStartupRun.startup_check_report;
      delete noStartupRun.startup_check_report;
      store.put('runs', noStartupRun);
      const missingStartupEval = evaluateCalibrationResult(store, calProp.run.id, { studyId: studyA.id });
      assert.equal(missingStartupEval.ready_for_baseline, false);
      assert.equal(missingStartupEval.checks.find(c => c.id === 'calibration_observed_parameters')?.status, 'fail');
      // Restore startup report
      noStartupRun.startup_check_report = savedStartupReport;
      store.put('runs', noStartupRun);

      // 5. Auxiliary-only metrics with stale cached summary_metrics -> primaryFinal MUST be null and check MUST fail!
      const auxProp = proposeCalibrationRun(store, studyA.id, { availableGpuIds: [], calibrationTimeoutSec: 30 });
      approve(store, auxProp.run.id);
      const auxRun = store.run(auxProp.run.id);
      auxRun.status = 'completed';
      auxRun.startup_check_report = savedStartupReport;
      store.put('runs', auxRun);
      const auxTs = new Date().toISOString();
      store.putJob({
        id: 'job-aux-only',
        run_id: auxRun.id,
        status: 'exited',
        worker: null,
        child: null,
        created_at: auxTs,
        started_at: auxTs,
        finished_at: auxTs,
        heartbeat_at: auxTs,
        exit_code: 0,
        signal: null,
        reason: null,
        cancel_requested: false,
        device_ids: [],
      });
      const auxDir = runDirectory(store, auxRun.id);
      mkdirSync(auxDir, { recursive: true });
      writeFileSync(join(auxDir, 'metrics.jsonl'), JSON.stringify({ name: 'train_loss', step: 1, value: 0.33 }) + '\n');
      assert.equal(ingest(store, auxRun.id).status, 'complete');
      const auxWithCache = store.run(auxRun.id);
      auxWithCache.summary_metrics = { primary_final: 0.41, primary_best: 0.41, wall_time_sec: 5 };
      store.put('runs', auxWithCache);

      const auxEval = evaluateCalibrationResult(store, auxRun.id, { studyId: studyA.id });
      assert.equal(auxEval.metrics.primary_final, null, 'must never fall back to cached summary_metrics');
      assert.equal(auxEval.ready_for_baseline, false);
      assert.equal(auxEval.checks.find(c => c.id === 'calibration_metrics')?.status, 'fail');
    } finally {
      store.close();
    }
  } finally {
    if (prevGpu === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpu;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('H14 re-review: evaluateCalibrationResult rejects empty run.approved payload, mismatched approval_digest, nonexistent/modified source files, and local-only metrics.snapshot.json without metrics_evidence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-h14-rereview-'));
  const prevGpu = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = 'none';
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(join(root, 'data', 'val.jsonl'), '{"id":1}\n');
    writeFileSync(join(root, 'eval.mjs'), 'export const EVAL = 1;\n');
    writeFileSync(
      join(root, 'train.mjs'),
      [
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "import { dirname } from 'node:path';",
        'if (process.env.MLSTACK_STARTUP_CHECK === "1" && process.env.MLSTACK_STARTUP_REPORT_PATH) {',
        '  mkdirSync(dirname(process.env.MLSTACK_STARTUP_REPORT_PATH), { recursive: true });',
        '  writeFileSync(process.env.MLSTACK_STARTUP_REPORT_PATH, JSON.stringify({',
        '    schema_version: 1,',
        '    model: { arch: "mlp" },',
        '    optimizer: { name: "adamw" },',
        '    scheduler: { name: "cosine" },',
        '    parameters: { lr: 0.001 },',
        '  }));',
        '  process.exit(0);',
        '}',
        'const metricsPath = process.env.MLSTACK_METRICS_JSONL_PATH;',
        'mkdirSync(dirname(metricsPath), { recursive: true });',
        'writeFileSync(metricsPath, JSON.stringify({ name: "val_loss", step: 1, value: 0.48 }) + "\\n");',
      ].join('\n') + '\n',
    );
    initRepo(root);

    const store = new Store(root);
    try {
      const study = createStudy(store, 'H14 Re-review Study', 'Verify cryptographic approval, source provenance, and immutable metric evidence');

      // Positive control: real approve() + launch() + ingest() passes evaluateCalibrationResult
      const validProp = proposeCalibrationRun(store, study.id, { availableGpuIds: [], calibrationTimeoutSec: 30 });
      approve(store, validProp.run.id);
      launch(store, validProp.run.id);
      await waitForTerminal(store, validProp.run.id);

      const validEval = evaluateCalibrationResult(store, validProp.run.id, { studyId: study.id });
      assert.equal(validEval.ready_for_baseline, true);
      assert.equal(validEval.separately_approved, true);
      assert.equal(validEval.metrics.evidence_state, 'verified');

      const validStartupReport = store.run(validProp.run.id).startup_check_report;
      assert.ok(validStartupReport);

      // 1. Empty run.approved payload `{}` MUST fail even when approval_digest, provenance, and metrics_evidence are valid
      const emptyPayloadProp = proposeCalibrationRun(store, study.id, { availableGpuIds: [], calibrationTimeoutSec: 30 });
      const emptyPayloadRun = store.run(emptyPayloadProp.run.id);
      assert.ok(emptyPayloadRun.provenance);
      const realDigest = executionDigest(emptyPayloadRun.spec, emptyPayloadRun.provenance);
      emptyPayloadRun.status = 'completed';
      emptyPayloadRun.approved_at = new Date().toISOString();
      emptyPayloadRun.approval_digest = realDigest;
      emptyPayloadRun.startup_check_report = validStartupReport;
      store.put('runs', emptyPayloadRun);
      store.event('run.approved', emptyPayloadRun.id, {});
      const ts1 = new Date().toISOString();
      store.putJob({
        id: 'job-empty-approval-payload',
        run_id: emptyPayloadRun.id,
        status: 'exited',
        worker: null,
        child: null,
        created_at: ts1,
        started_at: ts1,
        finished_at: ts1,
        heartbeat_at: ts1,
        exit_code: 0,
        signal: null,
        reason: null,
        cancel_requested: false,
        device_ids: [],
      });
      const emptyPayloadDir = runDirectory(store, emptyPayloadRun.id);
      mkdirSync(emptyPayloadDir, { recursive: true });
      writeFileSync(join(emptyPayloadDir, 'metrics.jsonl'), JSON.stringify({ name: 'val_loss', step: 1, value: 0.45 }) + '\n');
      assert.equal(ingest(store, emptyPayloadRun.id).status, 'complete');

      const emptyPayloadEval = evaluateCalibrationResult(store, emptyPayloadRun.id, { studyId: study.id });
      assert.equal(emptyPayloadEval.separately_approved, false);
      assert.equal(emptyPayloadEval.ready_for_baseline, false);
      assert.equal(emptyPayloadEval.checks.find(c => c.id === 'calibration_execution')?.status, 'fail');
      assert.equal(emptyPayloadEval.checks.find(c => c.id === 'calibration_inputs_provenance')?.status, 'pass');
      assert.equal(emptyPayloadEval.checks.find(c => c.id === 'calibration_metrics')?.status, 'pass');

      // 2. Mismatched approval_digest (unrelated digest even with a matching run.approved event) MUST fail
      const mismatchProp = proposeCalibrationRun(store, study.id, { availableGpuIds: [], calibrationTimeoutSec: 30 });
      const mismatchRun = store.run(mismatchProp.run.id);
      const bogusDigest = 'a'.repeat(64);
      mismatchRun.status = 'completed';
      mismatchRun.approved_at = new Date().toISOString();
      mismatchRun.approval_digest = bogusDigest;
      mismatchRun.startup_check_report = validStartupReport;
      store.put('runs', mismatchRun);
      store.event('run.approved', mismatchRun.id, { digest: bogusDigest, author: 'user' });
      const ts2 = new Date().toISOString();
      store.putJob({
        id: 'job-mismatch-approval-digest',
        run_id: mismatchRun.id,
        status: 'exited',
        worker: null,
        child: null,
        created_at: ts2,
        started_at: ts2,
        finished_at: ts2,
        heartbeat_at: ts2,
        exit_code: 0,
        signal: null,
        reason: null,
        cancel_requested: false,
        device_ids: [],
      });
      const mismatchDir = runDirectory(store, mismatchRun.id);
      mkdirSync(mismatchDir, { recursive: true });
      writeFileSync(join(mismatchDir, 'metrics.jsonl'), JSON.stringify({ name: 'val_loss', step: 1, value: 0.46 }) + '\n');
      assert.equal(ingest(store, mismatchRun.id).status, 'complete');

      const mismatchEval = evaluateCalibrationResult(store, mismatchRun.id, { studyId: study.id });
      assert.equal(mismatchEval.separately_approved, false);
      assert.equal(mismatchEval.ready_for_baseline, false);
      assert.equal(mismatchEval.checks.find(c => c.id === 'calibration_execution')?.status, 'fail');

      // 3a. Nonexistent source provenance file MUST fail even with matching approval_digest and run.approved event
      const missingSrcProp = proposeCalibrationRun(store, study.id, { availableGpuIds: [], calibrationTimeoutSec: 30 });
      const missingSrcRun = store.run(missingSrcProp.run.id);
      missingSrcRun.provenance = {
        files: ['nonexistent_train.mjs'],
        source_digest: 'b'.repeat(64),
        git_commit: null,
        git_dirty: null,
        platform: process.platform,
        captured_at: new Date().toISOString(),
      };
      const missingSrcApprovalDigest = executionDigest(missingSrcRun.spec, missingSrcRun.provenance);
      missingSrcRun.status = 'completed';
      missingSrcRun.approved_at = new Date().toISOString();
      missingSrcRun.approval_digest = missingSrcApprovalDigest;
      missingSrcRun.startup_check_report = validStartupReport;
      store.put('runs', missingSrcRun);
      store.event('run.approved', missingSrcRun.id, { digest: missingSrcApprovalDigest, author: 'user' });
      const ts3 = new Date().toISOString();
      store.putJob({
        id: 'job-nonexistent-source',
        run_id: missingSrcRun.id,
        status: 'exited',
        worker: null,
        child: null,
        created_at: ts3,
        started_at: ts3,
        finished_at: ts3,
        heartbeat_at: ts3,
        exit_code: 0,
        signal: null,
        reason: null,
        cancel_requested: false,
        device_ids: [],
      });
      const missingSrcDir = runDirectory(store, missingSrcRun.id);
      mkdirSync(missingSrcDir, { recursive: true });
      writeFileSync(join(missingSrcDir, 'metrics.jsonl'), JSON.stringify({ name: 'val_loss', step: 1, value: 0.47 }) + '\n');
      assert.equal(ingest(store, missingSrcRun.id).status, 'complete');

      const missingSrcEval = evaluateCalibrationResult(store, missingSrcRun.id, { studyId: study.id });
      assert.equal(missingSrcEval.ready_for_baseline, false);
      assert.equal(missingSrcEval.checks.find(c => c.id === 'calibration_inputs_provenance')?.status, 'fail');

      // 3b. Modified archived source file on a completed calibration run MUST fail source provenance verification
      const archivedTrain = join(runDirectory(store, validProp.run.id), 'source', 'train.mjs');
      assert.equal(existsSync(archivedTrain), true);
      const origArchivedTrain = readFileSync(archivedTrain, 'utf8');
      writeFileSync(archivedTrain, origArchivedTrain + '\n// tampered after run\n');
      const tamperedSrcEval = evaluateCalibrationResult(store, validProp.run.id, { studyId: study.id });
      assert.equal(tamperedSrcEval.ready_for_baseline, false);
      assert.equal(tamperedSrcEval.checks.find(c => c.id === 'calibration_inputs_provenance')?.status, 'fail');
      writeFileSync(archivedTrain, origArchivedTrain);
      assert.equal(evaluateCalibrationResult(store, validProp.run.id, { studyId: study.id }).ready_for_baseline, true);

      // 4. Missing metrics_evidence with readable local metrics.snapshot.json MUST fail
      const noEvidenceRun = store.run(validProp.run.id);
      const savedMetricsEvidence = noEvidenceRun.metrics_evidence;
      assert.ok(savedMetricsEvidence);
      const localSnapshotPath = join(runDirectory(store, validProp.run.id), 'metrics.snapshot.json');
      assert.equal(existsSync(localSnapshotPath), true, 'local metrics.snapshot.json must exist and be readable');
      delete noEvidenceRun.metrics_evidence;
      store.put('runs', noEvidenceRun);

      const noEvidenceEval = evaluateCalibrationResult(store, validProp.run.id, { studyId: study.id });
      assert.equal(noEvidenceEval.metrics.evidence_state, 'absent');
      assert.equal(noEvidenceEval.ready_for_baseline, false);
      assert.equal(noEvidenceEval.checks.find(c => c.id === 'calibration_metrics')?.status, 'fail');

      // Restore metrics_evidence and confirm positive control passes again
      noEvidenceRun.metrics_evidence = savedMetricsEvidence;
      store.put('runs', noEvidenceRun);
      const restoredEval = evaluateCalibrationResult(store, validProp.run.id, { studyId: study.id });
      assert.equal(restoredEval.ready_for_baseline, true);
      assert.equal(restoredEval.metrics.evidence_state, 'verified');

      // 5. Astra final H14 regression: nonhuman/arbitrary approval payloads MUST fail
      //    ({ channel: 'background' }, { author: 'bot', digest }, { channel: 'cli_dialog' } without digest)
      const nonhumanPayloads: Array<Record<string, unknown>> = [
        { channel: 'background' },
        { channel: 'background', digest: noEvidenceRun.approval_digest },
        { author: 'bot', digest: noEvidenceRun.approval_digest },
        { channel: 'cli_dialog' },
        { author: 'user', channel: 'background', digest: noEvidenceRun.approval_digest },
      ];
      for (const badPayload of nonhumanPayloads) {
        store.db
          .prepare("DELETE FROM events WHERE aggregate_id=? AND type='run.approved'")
          .run(validProp.run.id);
        store.event('run.approved', validProp.run.id, badPayload);
        const badEval = evaluateCalibrationResult(store, validProp.run.id, { studyId: study.id });
        assert.equal(
          badEval.ready_for_baseline,
          false,
          `approval payload ${JSON.stringify(badPayload)} must be rejected`,
        );
        assert.equal(
          badEval.checks.find(c => c.id === 'calibration_execution')?.status,
          'fail',
          `calibration_execution must fail for ${JSON.stringify(badPayload)}`,
        );
      }

      // Restore legitimate human approval event with matching digest and confirm pass again
      store.db
        .prepare("DELETE FROM events WHERE aggregate_id=? AND type='run.approved'")
        .run(validProp.run.id);
      store.event('run.approved', validProp.run.id, {
        digest: noEvidenceRun.approval_digest,
        author: 'user',
      });
      assert.equal(
        evaluateCalibrationResult(store, validProp.run.id, { studyId: study.id }).ready_for_baseline,
        true,
      );
    } finally {
      store.close();
    }
  } finally {
    if (prevGpu === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpu;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
