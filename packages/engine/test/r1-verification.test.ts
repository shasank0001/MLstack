import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  approve,
  approveAutonomousStudy,
  createAutonomousStudy,
  createStudy,
  executionDigest,
  finalPrimaryMetric,
  launch,
  prepareAutonomousRun,
  previewExperimentProposal,
  propose,
  provenance,
  Store,
} from '@mlstack/engine';

function initRepo(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r1@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R1'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

async function waitForTerminal(store: Store, runId: string, timeoutMs = 12_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = store.run(runId);
    if (r.status !== 'active' && r.status !== 'approved' && r.status !== 'proposed') {
      if (r.status !== 'completed' || r.ingestion !== 'pending') return;
    }
    await new Promise(res => setTimeout(res, 50));
  }
  throw new Error(`Timed out waiting for run ${runId}`);
}

test('R1 previewExperimentProposal is side-effect-free and never executes project code or mutates ledger/worktrees', () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r1-preview-ro-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(
      join(root, 'train.mjs'),
      "import { writeFileSync } from 'node:fs'; writeFileSync('EXECUTED.marker', 'bad');\n",
    );
    writeFileSync(join(root, 'eval.mjs'), '// immutable\n');
    initRepo(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'R1 Preview Safety',
        hypothesis: 'Preview never runs project code',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth-v1', split: 'val', evaluation: 'top1' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 5,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
        sandbox: { mode: 'off' },
      });
      approveAutonomousStudy(store, study.id);

      const runsBefore = store.runsForStudy(study.id).length;
      const eventsBefore = store.latestEventSeq();
      const preview = previewExperimentProposal(store, study.id, {
        name: 'baseline-s1',
        purpose: 'baseline',
        seed: 1,
        hypothesis: 'Establish baseline',
      });

      assert.equal(preview.eligible, true);
      assert.equal(existsSync(join(root, 'EXECUTED.marker')), false, 'preview must never execute project code');
      assert.equal(store.runsForStudy(study.id).length, runsBefore, 'preview must not create runs');
      assert.equal(store.latestEventSeq(), eventsBefore, 'preview must not emit ledger events');
      assert.equal(preview.dataset_version.dataset, 'synth-v1');
      assert.equal(preview.evaluator.metric, 'val_acc');
      assert.equal(preview.limits.runs_remaining, 5);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R1 startup check stops on observable mismatch before full training, verifies matching trainers, marks unsupported trainers unverified, and isolates smoke metrics', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r1-startup-'));
  const prevGpu = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = 'none';
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'config.json'), JSON.stringify({ lr: 0.01, mixup_alpha: 0.2 }, null, 2) + '\n');
    writeFileSync(
      join(root, 'train.mjs'),
      [
        "import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';",
        "import { dirname, join } from 'node:path';",
        "const cfg = JSON.parse(readFileSync('config.json', 'utf8'));",
        'const EFFECTIVE_MIXUP = 0.0; // silently ignored bug!',
        'const WIDTH_MULT = 1.0;',
        'if (process.env.MLSTACK_STARTUP_CHECK === "1" && process.env.MLSTACK_STARTUP_REPORT_PATH) {',
        '  // Write a bogus smoke metric to MLSTACK_METRICS_PATH to verify isolation from real metrics.',
        '  if (process.env.MLSTACK_METRICS_PATH) {',
        '    mkdirSync(dirname(process.env.MLSTACK_METRICS_PATH), { recursive: true });',
        '    writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({ schema_version: 1, metrics: [{ name: "val_acc", step: 1, value: 0.9999 }] }));',
        '  }',
        '  const report = {',
        '    schema_version: 1,',
        '    model: { arch: "resnet", width_mult: WIDTH_MULT },',
        '    optimizer: { name: "sgd", lr: cfg.lr },',
        '    scheduler: { name: "cosine" },',
        '    parameters: { mixup_alpha: EFFECTIVE_MIXUP, lr: cfg.lr, width_mult: WIDTH_MULT },',
        '  };',
        '  mkdirSync(dirname(process.env.MLSTACK_STARTUP_REPORT_PATH), { recursive: true });',
        '  writeFileSync(process.env.MLSTACK_STARTUP_REPORT_PATH, JSON.stringify(report));',
        '  process.exit(0);',
        '}',
        'if (process.env.MLSTACK_OUTPUT_DIR) {',
        '  mkdirSync(process.env.MLSTACK_OUTPUT_DIR, { recursive: true });',
        '  writeFileSync(join(process.env.MLSTACK_OUTPUT_DIR, "full_train_ran.txt"), "yes");',
        '}',
        'const out = process.env.MLSTACK_METRICS_JSONL_PATH;',
        'mkdirSync(dirname(out), { recursive: true });',
        'writeFileSync(out, JSON.stringify({ name: "val_acc", step: 1, value: 0.78 }) + "\\n");',
      ].join('\n') + '\n',
    );
    writeFileSync(
      join(root, 'plain_train.mjs'),
      [
        "import { writeFileSync, mkdirSync } from 'node:fs';",
        "import { dirname } from 'node:path';",
        '// Does NOT implement MLSTACK_STARTUP_REPORT_PATH.',
        'if (process.env.MLSTACK_STARTUP_CHECK === "1") process.exit(0);',
        'const out = process.env.MLSTACK_METRICS_JSONL_PATH;',
        'mkdirSync(dirname(out), { recursive: true });',
        'writeFileSync(out, JSON.stringify({ name: "val_acc", step: 1, value: 0.75 }) + "\\n");',
      ].join('\n') + '\n',
    );
    writeFileSync(join(root, 'eval.mjs'), '// immutable\n');
    initRepo(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'R1 Startup Check Study',
        hypothesis: 'Catch ignored parameters at startup before full training',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth-v1', split: 'val', evaluation: 'top1' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs', 'config.json'],
        max_runs: 5,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 180,
        sandbox: { mode: 'off' },
      });
      approveAutonomousStudy(store, study.id);

      // 1. Mismatch: expects mixup_alpha=0.2, trainer actually constructs EFFECTIVE_MIXUP=0.0 -> MUST stop before full training!
      const mismatchRun = prepareAutonomousRun(store, study.id, {
        name: 'ignored-mixup',
        seed: 1,
        startup_check: {
          enabled: true,
          timeout_seconds: 15,
          expected: {
            model: { arch: 'resnet', width_mult: 1.0 },
            optimizer: 'sgd',
            scheduler: 'cosine',
            parameters: { mixup_alpha: 0.2 },
          },
        },
      });
      launch(store, mismatchRun.id);
      await waitForTerminal(store, mismatchRun.id);

      const settledMismatch = store.run(mismatchRun.id);
      assert.equal(settledMismatch.status, 'failed');
      assert.equal(settledMismatch.startup_check_report?.status, 'mismatch');
      assert.equal(settledMismatch.startup_check_report?.mismatches.length, 1);
      assert.equal(settledMismatch.startup_check_report?.mismatches[0]?.field, 'parameters.mixup_alpha');
      // Full training never ran and bogus 0.9999 smoke score never leaked into real metrics!
      assert.equal(
        existsSync(join(root, '.mlstack', 'runs', mismatchRun.id, 'outputs', 'full_train_ran.txt')),
        false,
        'full training must not run after startup check mismatch',
      );
      assert.equal(finalPrimaryMetric(store, settledMismatch), null);

      // 2. Verified: expected values match observed trainer -> runs full training and ingests real 0.78 metric (NOT 0.9999 smoke score).
      const verifiedRun = prepareAutonomousRun(store, study.id, {
        name: 'verified-run',
        seed: 2,
        startup_check: {
          enabled: true,
          timeout_seconds: 15,
          expected: {
            model: { arch: 'resnet', width_mult: 1.0 },
            optimizer: { name: 'sgd', lr: 0.01 },
            scheduler: 'cosine',
            parameters: { mixup_alpha: 0.0 },
          },
        },
      });
      launch(store, verifiedRun.id);
      await waitForTerminal(store, verifiedRun.id);

      const settledVerified = store.run(verifiedRun.id);
      assert.equal(settledVerified.status, 'completed');
      assert.equal(settledVerified.startup_check_report?.status, 'verified');
      assert.equal(settledVerified.startup_check_report?.mismatches.length, 0);
      assert.equal(
        existsSync(join(root, '.mlstack', 'runs', verifiedRun.id, 'outputs', 'full_train_ran.txt')),
        true,
      );
      assert.equal(finalPrimaryMetric(store, settledVerified), 0.78);

      // 3. Unverified: unsupported trainer emits no startup report -> marked explicitly unverified and proceeds cleanly.
      const interactiveStudy = createStudy(store, 'Plain Interactive', 'Unsupported startup check trainer');
      const unverifiedRun = propose(store, interactiveStudy.id, {
        name: 'plain-unverified',
        command: [process.execPath, 'plain_train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth-v1', split: 'val', evaluation: 'top1' },
        timeout_seconds: 30,
        seed: 3,
        startup_check: {
          enabled: true,
          expected: { model: 'resnet', parameters: { lr: 0.01 } },
        },
      });
      approve(store, unverifiedRun.id);
      launch(store, unverifiedRun.id);
      await waitForTerminal(store, unverifiedRun.id);

      const settledUnverified = store.run(unverifiedRun.id);
      assert.equal(settledUnverified.status, 'completed');
      assert.equal(settledUnverified.startup_check_report?.status, 'unverified');
      assert.ok(settledUnverified.startup_check_report?.unverified_fields.includes('model'));
      assert.ok(settledUnverified.startup_check_report?.unverified_fields.includes('parameters.lr'));
      assert.equal(finalPrimaryMetric(store, settledUnverified), 0.75);
    } finally {
      store.close();
    }
  } finally {
    if (prevGpu === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpu;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R1 changing command, config file, source file, or parameters invalidates stale approval digest', () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r1-digest-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("v1");\n');
    writeFileSync(join(root, 'config.json'), JSON.stringify({ lr: 0.01 }) + '\n');
    initRepo(root);

    const store = new Store(root);
    try {
      const study = createStudy(store, 'Digest Invalidation', 'Config/command/source changes invalidate approval');
      const baseSpec = {
        name: 'run-a',
        command: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize' as const,
        protocol: { dataset: 'd', split: 'val', evaluation: 'top1' },
        timeout_seconds: 30,
        parameters: { lr: 0.01 },
      };
      const run = propose(store, study.id, baseSpec);
      approve(store, run.id);
      const originalDigest = store.run(run.id).approval_digest!;

      // Mutating config.json invalidates approval at launch!
      writeFileSync(join(root, 'config.json'), JSON.stringify({ lr: 0.05 }) + '\n');
      assert.throws(() => launch(store, run.id), /changed|approval/i);

      // Restoring config.json restores digest; changing parameters or command produces a distinct executionDigest.
      writeFileSync(join(root, 'config.json'), JSON.stringify({ lr: 0.01 }) + '\n');
      const provNow = provenance(root, store.run(run.id).spec);
      assert.equal(executionDigest(store.run(run.id).spec, provNow), originalDigest);
      assert.notEqual(
        executionDigest({ ...store.run(run.id).spec, parameters: { lr: 0.05 } }, provNow),
        originalDigest,
      );
      assert.notEqual(
        executionDigest({ ...store.run(run.id).spec, command: [process.execPath, 'train.mjs', '--fast'] }, provNow),
        originalDigest,
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
