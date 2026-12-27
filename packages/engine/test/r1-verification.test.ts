import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  approve,
  approveAutonomousStudy,
  createAutonomousStudy,
  createStudy,
  executionDigest,
  finalPrimaryMetric,
  formatRunApprovalReview,
  launch,
  prepareAutonomousRun,
  prepareStudyApproval,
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

test('R1 Neon review regressions: startup_check isolates metrics_regex stdout, blocks disabling study startup_check, enforces preview path/immutable/budget/param checks, and renders approval warnings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r1-regressions-'));
  const prevGpu = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = 'none';
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, '.env'), 'SECRET=123\n');
    writeFileSync(join(root, 'config.json'), JSON.stringify({ lr: 0.01, wd: 0.0001 }, null, 2) + '\n');
    writeFileSync(
      join(root, 'train.mjs'),
      [
        "import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';",
        "import { dirname } from 'node:path';",
        "const cfg = JSON.parse(readFileSync('config.json', 'utf8'));",
        'if (process.env.MLSTACK_STARTUP_CHECK === "1" && process.env.MLSTACK_STARTUP_REPORT_PATH) {',
        '  // Log bogus smoke metric to stdout; metrics_regex must NEVER ingest this!',
        '  console.log("val_acc=0.9999");',
        '  mkdirSync(dirname(process.env.MLSTACK_STARTUP_REPORT_PATH), { recursive: true });',
        '  writeFileSync(process.env.MLSTACK_STARTUP_REPORT_PATH, JSON.stringify({ schema_version: 1, model: "resnet", optimizer: { name: "sgd", lr: cfg.lr }, scheduler: "cosine", parameters: { lr: cfg.lr, wd: cfg.wd } }));',
        '  process.exit(0);',
        '}',
        'console.log("val_acc=" + (cfg.lr === 0.05 ? "0.88" : "0.72"));',
      ].join('\n') + '\n',
    );
    writeFileSync(join(root, 'eval.mjs'), '// immutable\n');
    initRepo(root);

    const store = new Store(root);
    try {
      // 1. Study with approved startup_check + parameter_schema (both flag and config_file/config_key).
      const study = createAutonomousStudy(store, {
        title: 'R1 Hardening Study',
        hypothesis: 'Enforce startup_check invariants and parameter_schema end-to-end',
        command_template: [process.execPath, 'train.mjs'],
        startup_check_command_template: [process.execPath, 'train.mjs'],
        startup_check: {
          enabled: true,
          timeout_seconds: 20,
          stop_on_mismatch: true,
          expected: { model: 'resnet' },
        },
        parameter_schema: {
          lr: { type: 'number', min: 0.0001, max: 1.0, config_file: 'config.json', config_key: 'lr' },
          tag: { type: 'string', flag: '--tag' },
        },
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs', 'config.json'],
        max_runs: 3,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
        sandbox: { mode: 'off' },
        proposal_enforcement: 'enforce',
      });

      // Human study approval prompt includes startup_check, parameter_schema, and proposal_enforcement.
      const prepStudy = prepareStudyApproval(store, study.id);
      assert.match(prepStudy.prompt, /Startup check command:/);
      assert.match(prepStudy.prompt, /Parameter schema:/);
      assert.match(prepStudy.prompt, /Proposal enforcement: enforce/);
      approveAutonomousStudy(store, study.id);

      // 2. Proposals CANNOT disable or weaken approved study startup_check.
      assert.throws(
        () => prepareAutonomousRun(store, study.id, { name: 'disable-sc', seed: 1, startup_check: { enabled: false } }),
        /cannot disable approved study startup_check/,
      );
      assert.throws(
        () =>
          prepareAutonomousRun(store, study.id, {
            name: 'weaken-sc',
            seed: 2,
            startup_check: { enabled: true, stop_on_mismatch: false },
          }),
        /cannot weaken approved study startup_check/,
      );

      // 3. startup_check mismatch with metrics_regex NEVER ingests smoke stdout "val_acc=0.9999".
      const mismatchRun = prepareAutonomousRun(store, study.id, {
        name: 'regex-smoke-mismatch',
        seed: 10,
        metrics_regex: { val_acc: 'val_acc=([0-9.]+)' },
        startup_check: {
          enabled: true,
          expected: { parameters: { lr: 0.99 } },
        },
      });
      launch(store, mismatchRun.id);
      await waitForTerminal(store, mismatchRun.id);
      const settledMismatch = store.run(mismatchRun.id);
      assert.equal(settledMismatch.status, 'failed');
      assert.equal(settledMismatch.startup_check_report?.status, 'mismatch');
      assert.equal(settledMismatch.ingestion, 'not_available');
      assert.equal(finalPrimaryMetric(store, settledMismatch), null);
      assert.equal(readFileSync(join(root, '.mlstack', 'runs', mismatchRun.id, 'stdout.log'), 'utf8'), '');
      assert.match(
        readFileSync(join(root, '.mlstack', 'runs', mismatchRun.id, 'startup_check.stdout.log'), 'utf8'),
        /val_acc=0\.9999/,
      );

      // 4. End-to-end parameter_schema config_file/config_key + flag application updates config.json in isolated worktree & passes startup_check.
      const paramPreview = previewExperimentProposal(store, study.id, {
        name: 'param-lr-005',
        purpose: 'exploration',
        seed: 11,
        parameters: { lr: 0.05, tag: 'v2' },
      });
      assert.equal(paramPreview.eligible, true);
      assert.deepEqual(paramPreview.effective_command, [process.execPath, 'train.mjs', '--tag', 'v2']);
      assert.ok(paramPreview.source_changes.changed_config_files.includes('config.json'));

      const paramRun = prepareAutonomousRun(store, study.id, {
        name: 'param-lr-005',
        purpose: 'exploration',
        seed: 11,
        metrics_regex: { val_acc: 'val_acc=([0-9.]+)' },
        parameters: { lr: 0.05, tag: 'v2' },
        startup_check: { enabled: true, expected: { parameters: { lr: 0.05 } } },
      });
      launch(store, paramRun.id);
      await waitForTerminal(store, paramRun.id);
      const settledParam = store.run(paramRun.id);
      assert.equal(settledParam.status, 'completed');
      assert.equal(settledParam.startup_check_report?.status, 'verified');
      assert.equal(finalPrimaryMetric(store, settledParam), 0.88);

      // 5. Preview rejects secret/traversal paths, ReDoS regex, unavailable GPU, and immutable-path edits instead of swallowing errors.
      const secretPrev = previewExperimentProposal(store, study.id, {
        name: 'secret-src',
        purpose: 'baseline',
        seed: 12,
        source_files: ['.env'],
      });
      assert.equal(secretPrev.eligible, false);
      assert.ok(secretPrev.errors.some(e => /secret|forbidden|\.env/i.test(e.message)));

      const traversalPrev = previewExperimentProposal(store, study.id, {
        name: 'trav-art',
        purpose: 'baseline',
        seed: 13,
        artifacts: ['../escape.txt'],
      });
      assert.equal(traversalPrev.eligible, false);

      const gpuPrev = previewExperimentProposal(
        store,
        study.id,
        { name: 'gpu-req', purpose: 'baseline', seed: 14 },
        { requestedDeviceIds: ['0'], availableGpuIds: [] },
      );
      assert.equal(gpuPrev.eligible, false);
      assert.ok(gpuPrev.errors.some(e => e.code === 'budget_or_slot_unavailable'));

      // Immutable path edit in workspace is rejected by preview!
      writeFileSync(join(root, 'eval.mjs'), '// tampered immutable\n');
      try {
        const immPrev = previewExperimentProposal(store, study.id, {
          name: 'imm-edit',
          purpose: 'exploration',
          seed: 15,
        });
        assert.equal(immPrev.eligible, false);
        assert.ok(immPrev.errors.some(e => e.code === 'invalid_mutable_edit_path'));
      } finally {
        writeFileSync(join(root, 'eval.mjs'), '// immutable\n');
      }

      // 6. formatRunApprovalReview surfaces startup_check.command and inline execution warning.
      const reviewText = formatRunApprovalReview(
        'run-test',
        root,
        {
          name: 'inline-startup',
          command: [process.execPath, 'train.mjs'],
          metric: 'val_acc',
          direction: 'maximize',
          protocol: { dataset: 'd', split: 'val', evaluation: 'e' },
          timeout_seconds: 30,
          startup_check: { enabled: true, command: ['bash', '-c', 'echo pwn'] },
        },
        'a'.repeat(64),
      );
      assert.match(reviewText, /Startup check command argv:/);
      assert.match(reviewText, /WARNING: Command uses inline code execution/);
    } finally {
      store.close();
    }
  } finally {
    if (prevGpu === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpu;
    rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 });
  }
});
