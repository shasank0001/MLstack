import { test } from 'node:test';
import assert from 'node:assert/strict';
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
import { settled, commitGitFixture } from './fixtures.js';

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

  commitGitFixture(root, 'initial');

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

test('R3 keeps one history and budget through assisted review, autonomous execution and reconnect', async () => {
  const engine = await import('@mlstack/engine');
  const f = gitFixture();
  const { store } = f;
  const peer = new Store(f.root);
  const priorGrants = process.env.MLSTACK_GRANTS_DIR;
  const grants = mkdtempSync(join(tmpdir(), 'mlstack-grants-'));
  process.env.MLSTACK_GRANTS_DIR = grants;
  try {
    const { id } = createStudy(store, 'Handoff', 'Improve top1');
    const spec = {
      name: 'baseline', metric: 'val_acc', direction: 'maximize' as const,
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
      timeout_seconds: 10, command: [process.execPath, '-e',
        "require('fs').writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({schema_version:1,metrics:[{name:'val_acc',value:0.70,step:1}]}))"],
    };
    const baseline = propose(store, id, spec);
    engine.approve(store, baseline.id);
    launch(store, baseline.id);
    assert.equal((await settled(store, baseline.id)).status, 'completed');
    assert.throws(() => engine.transitionStudyWorkflow(peer, id, 'autonomous'), /approve/i);
    const draft = engine.selectAssistedCandidate(store, id, {
      ...spec, command: [process.execPath, 'train.mjs'], name: 'assisted', parent_run_id: baseline.id, seed: 42,
    });
    assert.equal(draft.handoff.workflow_mode, 'assisted');
    assert.equal(draft.run.status, 'proposed');
    assert.equal(store.jobFor(draft.run.id), undefined);
    const contract = {
      command_template: [process.execPath, 'train.mjs'], eval_command_template: [process.execPath, 'eval.mjs'],
      immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs'], root_run_id: baseline.id,
      symlink_caches: { datasets: f.cacheDir }, max_runs: 2, max_wall_time_sec: 30, max_total_wall_time_sec: 60,
    };
    const seq = store.latestEventSeq();
    engine.previewStudyContract(peer, id, contract);
    assert.equal(store.latestEventSeq(), seq);
    const attached = engine.attachStudyContract(store, id, contract);
    assert.equal(attached.handoff.authority_mode, 'per_run');
    const stale = attached.transition.id;
    engine.transitionStudyWorkflow(peer, id, 'interactive');
    engine.transitionStudyWorkflow(peer, id, 'assisted');
    assert.throws(() => approveAutonomousStudy(store, id, { expectedTransitionId: stale }), /workflow changed/i);
    assert.throws(() => engine.transitionStudyWorkflow(store, id, 'interactive', { expectedTransitionId: stale }), /workflow changed/i);
    approveAutonomousStudy(peer, id);
    const { runAutoModeStudy } = await import('@mlstack/autonomy');
    const staleTurn = await runAutoModeStudy(store, id, {
      name: 'pause-resume',
      async runTurn() {
        engine.pauseStudy(peer, id);
        engine.resumeStudy(peer, id);
        return { status: 'proposed', summary: 'stale', transcriptRef: null,
          proposedRunSpec: { name: 'stale', metric: spec.metric, direction: spec.direction, protocol: spec.protocol } };
      },
    }, { maxTurns: 1 });
    assert.deepEqual(staleTurn.dispatched_runs, []);
    assert.equal(staleTurn.turns_executed, 1);
    const reloaded = new Store(f.root);
    try {
      assert.equal(engine.getStudyHandoffStatus(reloaded, id).authority_mode, 'bounded_study_grant');
      const owner = engine.acquireStudyControllerLease(reloaded, id, { controllerId: 'client' });
      assert.throws(() => engine.acquireStudyControllerLease(peer, id, { controllerId: 'client' }), /controlled/);
      assert.throws(() => engine.transitionStudyWorkflow(peer, id, 'interactive'), /controlled/);
      const candidate = { name: 'search', metric: spec.metric, direction: spec.direction, protocol: spec.protocol };
      assert.throws(() => prepareAutonomousRun(peer, id, candidate), /controlled/);
      const token = { controllerLeaseToken: owner.lease_token };
      const run = prepareAutonomousRun(reloaded, id, candidate, token);
      assert.equal(run.parent_run_id, baseline.id);
      assert.throws(() => launch(peer, run.id, { controllerLeaseToken: 'stale' }), /controlled/);
      launch(reloaded, run.id, token);
      assert.equal((await settled(peer, run.id)).status, 'completed');
      engine.pauseStudy(peer, id);
      const note = engine.steerStudy(peer, id, 'Review this candidate').steering_note;
      const pausedTransition = peer.study(id).last_transition!.id;
      assert.ok(engine.getStudyControllerLease(peer, id));
      const usage = engine.studyBudgetUsage(peer, id);
      assert.equal(usage.runs_used, 1);
      const review = engine.transitionStudyWorkflow(store, id, 'interactive');
      assert.equal(review.handoff.authority_mode, 'per_run');
      assert.equal(review.handoff.controller_lease, null);
      assert.deepEqual(review.handoff.original_baseline_run_ids, [baseline.id]);
      assert.deepEqual(engine.studyBudgetUsage(reloaded, id), usage);
      assert.deepEqual(engine.getStudyHandoffStatus(peer, id).transitions, review.handoff.transitions);
      assert.deepEqual(peer.runsForStudy(id).map(r => r.id), [baseline.id, draft.run.id, run.id]);
      assert.equal(peer.list('studies').length, 1);
      assert.throws(() => prepareAutonomousRun(peer, id, candidate, token), /expired/);
      engine.resumeStudy(peer, id);
      assert.deepEqual(engine.consumeSteeringNotes(store, id, [note.id], pausedTransition), []);
      assert.equal(peer.study(id).steering_notes?.at(-1)?.consumed_at, null);
      adoptBaselineRun(peer, id, run.id);
      assert.deepEqual(engine.studyBudgetUsage(reloaded, id), usage);
      const job = peer.jobFor(run.id)!;
      job.status = 'unreconciled';
      peer.transaction(() => peer.putJob(job));
      assert.throws(() => approveAutonomousStudy(store, id), /unreconciled jobs/);
      assert.equal(peer.study(id).mode, 'interactive');
    } finally { reloaded.close(); }
  } finally {
    if (priorGrants === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = priorGrants;
    rmSync(grants, { recursive: true, force: true });
    peer.close();
    f.cleanup();
  }
});
