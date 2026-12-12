import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.js';
import { comparisonFacts, createStudy, ingest, metricPoints, propose, runDirectory } from '../src/core.js';
import {
  adoptBaselineRun,
  approveAutonomousStudy,
  approveStudyUnlock,
  createAutonomousStudy,
  prepareAutonomousRun,
  proposeStudyUnlock,
  rejectStudyUnlock,
  verifyWorktreeLocks,
} from '../src/study.js';
import { computeMutableDiffStats, gitRefExists } from '../src/worktree.js';
import { launch } from '../src/supervisor.js';
import { settled } from './fixtures.js';

process.env.MLSTACK_PYTHON = '/nonexistent/mlstack-autonomous-tests';

function gitFixture() {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-auto-'));
  const cacheDir = mkdtempSync(join(tmpdir(), 'mlstack-cache-'));
  writeFileSync(join(cacheDir, 'dataset.txt'), 'readonly-data-v1\n');
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(root, 'train.mjs'), [
    "import { writeFileSync, readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "const scale = 1;",
    "const data = readFileSync('datasets/dataset.txt', 'utf8').trim();",
    "writeFileSync(join(process.env.MLSTACK_CHECKPOINT_DIR, 'model.json'), JSON.stringify({ scale, data }));",
  ].join('\n') + '\n');
  writeFileSync(join(root, 'eval.mjs'), [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "const ckpt = JSON.parse(readFileSync(join(process.env.MLSTACK_CHECKPOINT_DIR, 'model.json'), 'utf8'));",
    "const score = ckpt.scale === 2 ? 0.91 : 0.75;",
    "writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: score, step: 1 }] }));",
  ].join('\n') + '\n');
  writeFileSync(join(root, 'README.md'), '# Benchmark Repo\n');

  const git = (args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'user.email', 'test@local']);
  git(['add', '.']);
  git(['commit', '-m', 'initial']);

  const store = new Store(root);
  return {
    root,
    cacheDir,
    store,
    cleanup() {
      store.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('autonomous study enforces clean repo, base ref, baseline adoption, template, and caps', () => {
  const f = gitFixture();
  try {
    // Dirty repo is rejected before creating base ref.
    writeFileSync(join(f.root, 'README.md'), '# Dirty\n');
    assert.throws(() => createAutonomousStudy(f.store, {
      title: 'Auto', hypothesis: 'Test',
      command_template: [process.execPath, 'train.mjs'],
      immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs'],
      max_runs: 2, max_wall_time_sec: 30, max_total_wall_time_sec: 60,
    }), /clean/i);
    writeFileSync(join(f.root, 'README.md'), '# Benchmark Repo\n');

    // Create an interactive baseline run first and adopt it as root_run_id.
    const interactiveStudy = createStudy(f.store, 'Interactive', 'Baseline');
    const baseline = propose(f.store, interactiveStudy.id, {
      name: 'baseline', command: [process.execPath, '-e', '0'], metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' }, timeout_seconds: 10,
    });
    baseline.status = 'completed';
    f.store.put('runs', baseline);
    mkdirSync(runDirectory(f.store, baseline.id), { recursive: true });
    writeFileSync(join(runDirectory(f.store, baseline.id), 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.70, step: 1 }] }));
    ingest(f.store, baseline.id);

    const study = createAutonomousStudy(f.store, {
      title: 'Autonomous CIFAR', hypothesis: 'Tune scale',
      command_template: [process.execPath, 'train.mjs'],
      eval_command_template: [process.execPath, 'eval.mjs'],
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      symlink_caches: { datasets: f.cacheDir },
      max_runs: 1, max_wall_time_sec: 30, max_total_wall_time_sec: 60,
      root_run_id: baseline.id,
    });
    assert.equal(study.mode, 'autonomous');
    assert.equal(study.root_run_id, baseline.id);
    assert.ok(study.base_ref && gitRefExists(f.root, study.base_ref));

    // Must approve study before preparing autonomous runs.
    assert.throws(() => prepareAutonomousRun(f.store, study.id, {
      name: 'r1', metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
    }), /study-level approval/i);

    approveAutonomousStudy(f.store, study.id);

    // Mismatched command template or timeout > max_wall_time_sec is rejected.
    assert.throws(() => prepareAutonomousRun(f.store, study.id, {
      name: 'bad-cmd', command: [process.execPath, 'other.mjs'], metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
    }), /command_template/);
    assert.throws(() => prepareAutonomousRun(f.store, study.id, {
      name: 'bad-timeout', timeout_seconds: 99, metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
    }), /max_wall_time_sec/);

    // First run succeeds and inherits root_run_id as parent_run_id.
    const r1 = prepareAutonomousRun(f.store, study.id, {
      name: 'r1', metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
    });
    assert.equal(r1.parent_run_id, baseline.id);
    assert.ok(r1.worktree_branch && r1.worktree_path);

    // Second run hits max_runs = 1 cap.
    assert.throws(() => prepareAutonomousRun(f.store, study.id, {
      name: 'r2', metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
    }), /max_runs/);

    // adoptBaselineRun can update root_run_id cleanly.
    const updated = adoptBaselineRun(f.store, study.id, baseline.id);
    assert.equal(updated.root_run_id, baseline.id);
  } finally { f.cleanup(); }
});

test('worktree isolation, symlink caches, file-tier locks, two-phase train->eval, and parent-child diff', async () => {
  const f = gitFixture();
  try {
    const study = createAutonomousStudy(f.store, {
      title: 'Two-phase Study', hypothesis: 'Scale=2 improves val_acc',
      command_template: [process.execPath, 'train.mjs'],
      eval_command_template: [process.execPath, 'eval.mjs'],
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      allowed_output_paths: ['tmp_out'],
      symlink_caches: { datasets: f.cacheDir },
      max_runs: 5, max_wall_time_sec: 30, max_total_wall_time_sec: 120,
    });
    approveAutonomousStudy(f.store, study.id);

    const r1 = prepareAutonomousRun(f.store, study.id, {
      name: 'run-1', metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
    });
    const wt1 = resolve(f.root, r1.worktree_path!);
    assert.ok(existsSync(join(wt1, 'datasets', 'dataset.txt')));

    // File-tier lock checks:
    // 1. Untracked file outside allowed_output_paths & mutable_paths is rejected.
    writeFileSync(join(wt1, 'rogue.txt'), 'nope');
    assert.throws(() => verifyWorktreeLocks(f.store.study(study.id), wt1), /Untracked file/);
    rmSync(join(wt1, 'rogue.txt'));

    // 2. Editing non-mutable file (README.md) is rejected.
    writeFileSync(join(wt1, 'README.md'), 'edited');
    assert.throws(() => verifyWorktreeLocks(f.store.study(study.id), wt1), /outside mutable_paths/);
    writeFileSync(join(wt1, 'README.md'), '# Benchmark Repo\n');

    // 3. Editing immutable file (eval.mjs) is rejected.
    const origEval = readFileSync(join(wt1, 'eval.mjs'), 'utf8');
    writeFileSync(join(wt1, 'eval.mjs'), origEval + '// tampered\n');
    assert.throws(() => verifyWorktreeLocks(f.store.study(study.id), wt1), /Immutable file integrity/);
    writeFileSync(join(wt1, 'eval.mjs'), origEval);

    // 4. Editing mutable file (train.mjs) is allowed and launches two-phase train -> eval!
    writeFileSync(join(wt1, 'train.mjs'), readFileSync(join(wt1, 'train.mjs'), 'utf8').replace('const scale = 1;', 'const scale = 2;'));
    const verified = verifyWorktreeLocks(f.store.study(study.id), wt1);
    assert.deepEqual(verified.modified_mutable_files, ['train.mjs']);

    launch(f.store, r1.id);
    const done1 = await settled(f.store, r1.id);
    assert.equal(done1.status, 'completed');
    assert.equal(done1.ingestion, 'complete');
    assert.equal(metricPoints(f.store, done1)[0]?.value, 0.91);
    assert.ok(done1.diff_stats && done1.diff_stats.lines_added === 1 && done1.diff_stats.lines_removed === 1);
    assert.ok(done1.diff_stats?.patch_path && existsSync(resolve(f.root, done1.diff_stats.patch_path)));
    // Verify eval phase ran in separate event.
    const events = f.store.events({ aggregate_id: f.store.jobFor(r1.id)!.id });
    assert.ok(events.some(e => e.type === 'job.started'));
    assert.ok(events.some(e => e.type === 'job.eval_started'));
    // Verify mutable diff stats helper works against base_ref.
    const mutStats = computeMutableDiffStats(f.root, study.base_ref!, done1.worktree_branch!, ['train.mjs']);
    assert.deepEqual(mutStats, { lines_added: 1, lines_removed: 1, files_changed: 1 });
  } finally { f.cleanup(); }
});

test('unlock escape hatch pauses study, applies patch, bumps protocol_epoch, marks cross-epoch incomparable, and preserves eval_peeks', async () => {
  const f = gitFixture();
  try {
    const study = createAutonomousStudy(f.store, {
      title: 'Unlock Study', hypothesis: 'Test unlock flow',
      command_template: [process.execPath, 'train.mjs'],
      eval_command_template: [process.execPath, 'eval.mjs'],
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      symlink_caches: { datasets: f.cacheDir },
      max_runs: 5, max_wall_time_sec: 30, max_total_wall_time_sec: 120,
    });
    approveAutonomousStudy(f.store, study.id);

    // Run 1 in protocol_epoch 1.
    const r1 = prepareAutonomousRun(f.store, study.id, {
      name: 'epoch1-run', metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
      split_digest: 'sha256:split-abc', split_role: 'validation',
    });
    launch(f.store, r1.id);
    const done1 = await settled(f.store, r1.id);
    assert.equal(done1.status, 'completed');
    assert.equal(done1.protocol_epoch, 1);
    assert.equal(f.store.getEvalPeek('bench-v1', 'sha256:split-abc', 'validation')?.peek_count, 1);

    // Create a valid unified patch for eval.mjs.
    const patchFile = join(f.root, 'fix-eval.patch');
    writeFileSync(patchFile, [
      'diff --git a/eval.mjs b/eval.mjs',
      '--- a/eval.mjs',
      '+++ b/eval.mjs',
      '@@ -1,5 +1,5 @@',
      " import { readFileSync, writeFileSync } from 'node:fs';",
      " import { join } from 'node:path';",
      " const ckpt = JSON.parse(readFileSync(join(process.env.MLSTACK_CHECKPOINT_DIR, 'model.json'), 'utf8'));",
      '-const score = ckpt.scale === 2 ? 0.91 : 0.75;',
      '+const score = ckpt.scale === 2 ? 0.95 : 0.80;',
      " writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: score, step: 1 }] }));",
      '',
    ].join('\n'));

    // Propose unlock -> paused_awaiting_approval.
    const paused = proposeStudyUnlock(f.store, study.id, patchFile, 'Fix eval metric bug');
    assert.equal(paused.status, 'paused_awaiting_approval');
    assert.ok(paused.pending_unlock);

    // Reject path works and restores active.
    const rejected = rejectStudyUnlock(f.store, study.id, 'Not yet');
    assert.equal(rejected.status, 'active');
    assert.equal(rejected.pending_unlock, null);

    // Propose again and verify new runs are blocked while paused.
    proposeStudyUnlock(f.store, study.id, patchFile, 'Fix eval metric bug');
    assert.throws(() => prepareAutonomousRun(f.store, study.id, {
      name: 'blocked', metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
    }), /paused awaiting unlock approval/i);

    // Approve unlock -> applies patch, bumps protocol_epoch 1 -> 2, updates immutable_digest.
    const unlocked = approveStudyUnlock(f.store, study.id);
    assert.equal(unlocked.old_epoch, 1);
    assert.equal(unlocked.new_epoch, 2);
    assert.notEqual(unlocked.old_immutable_digest, unlocked.new_immutable_digest);
    assert.equal(unlocked.study.status, 'active');

    // Run 2 in protocol_epoch 2 gets the patched eval.mjs (score 0.80 instead of 0.75).
    const r2 = prepareAutonomousRun(f.store, study.id, {
      name: 'epoch2-run', metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
      split_digest: 'sha256:split-abc', split_role: 'validation',
    });
    assert.equal(r2.protocol_epoch, 2);
    launch(f.store, r2.id);
    const done2 = await settled(f.store, r2.id);
    assert.equal(done2.status, 'completed');
    assert.equal(metricPoints(f.store, done2)[0]?.value, 0.80);

    // Cross-epoch runs are marked not_directly_comparable!
    const cmp = comparisonFacts(f.store, done1.id, done2.id);
    assert.equal(cmp.compatibility, 'not_directly_comparable');
    assert.ok(cmp.reasons.some(r => r.includes('protocol_epoch')));

    // Eval-peek counter was NOT reset on protocol_epoch bump (now 2)!
    assert.equal(f.store.getEvalPeek('bench-v1', 'sha256:split-abc', 'validation')?.peek_count, 2);
  } finally { f.cleanup(); }
});
