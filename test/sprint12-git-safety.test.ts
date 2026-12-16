import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyStudyRunToBranch, approveAutonomousStudy, approveStudyUnlock,
  createAutonomousStudy, prepareAutonomousRun, prepareStudyRunApply, proposeStudyUnlock, Store,
} from '@mlstack/engine';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-review-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.org');
  git('config', 'user.name', 'test');
  writeFileSync(join(root, 'train.py'), 'base\n');
  writeFileSync(join(root, 'eval.py'), 'original\n');
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  git('add', '.');
  git('commit', '-m', 'base');
  const store = new Store(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const study = createAutonomousStudy(store, {
    title: 'Git review', hypothesis: 'Compare candidates', metric: 'loss', direction: 'minimize',
    command_template: ['python3', 'train.py'], eval_command_template: ['python3', 'eval.py'],
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    immutable_paths: ['eval.py'], mutable_paths: ['train.py'],
    max_runs: 5, max_wall_time_sec: 60, max_total_wall_time_sec: 300, max_concurrent_runs: 2,
  });
  approveAutonomousStudy(store, study.id);
  function candidate(bytes: Buffer) {
    const run = prepareAutonomousRun(store, study.id, { name: 'candidate' });
    const cwd = join(root, run.worktree_path!);
    writeFileSync(join(cwd, 'train.py'), bytes);
    git('-C', cwd, 'commit', '-am', 'candidate');
    run.status = 'completed';
    store.put('runs', run);
    return run;
  }
  function hook(name: string, script: string) {
    writeFileSync(join(root, '.git', 'hooks', name), '#!/bin/sh\nset -eu\n' + script, { mode: 0o700 });
  }
  return { root, git, store, study, candidate, hook };
}

test('Apply preserves a branch created between review and publication', t => {
  const { git, store, study, candidate, hook } = fixture(t);
  const run = candidate(Buffer.from('candidate\n'));
  hook('post-checkout', 'git update-ref refs/heads/review main\n');
  assert.throws(() => applyStudyRunToBranch(store, study.id, run.id, { branchName: 'review' }), /update-ref/);
  assert.deepEqual(git('rev-parse', 'review'), git('rev-parse', 'main'));
});

test('Apply failure cannot delete another writer’s newly advanced branch', t => {
  const { git, store, study, candidate, hook } = fixture(t);
  const run = candidate(Buffer.from('candidate\n'));
  hook('post-checkout', 'git update-ref refs/heads/review main\n');
  hook('prepare-commit-msg', `git update-ref refs/heads/review ${run.worktree_branch} main\nexit 1\n`);
  assert.throws(() => applyStudyRunToBranch(store, study.id, run.id, { branchName: 'review' }));
  assert.deepEqual(git('rev-parse', 'review'), git('rev-parse', run.worktree_branch!));
});

test('Apply refuses lossy text previews and reproduces binary blobs exactly', t => {
  const { git, store, study, candidate } = fixture(t);
  const text = candidate(Buffer.from([0xff, 10]));
  assert.throws(() => prepareStudyRunApply(store, study.id, text.id), /invalid UTF-8/);
  const bytes = Buffer.from([0, 0xff, 0xca, 10]);
  const binary = candidate(bytes);
  const applied = applyStudyRunToBranch(store, study.id, binary.id);
  assert.deepEqual(git('show', applied.branch + ':train.py'), bytes);
  assert.deepEqual(git('show', 'main:train.py'), Buffer.from('base\n'));
});

test('overlapping unlock approvals preserve the first checkout and advance the epoch once', t => {
  const { git, root, store, study, hook } = fixture(t);
  writeFileSync(join(root, 'fix.patch'), '--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-original\n+fixed\n');
  proposeStudyUnlock(store, study.id, 'fix.patch', 'fix');
  // Pause the first checkout while a second process attempts the same unlock.
  const marker = join(root, 'entered');
  const helper = join(root, 'second.mjs');
  writeFileSync(helper, `
    import { Store, approveStudyUnlock } from ${JSON.stringify(import.meta.resolve('@mlstack/engine'))};
    const store = new Store(${JSON.stringify(root)});
    try { approveStudyUnlock(store, ${JSON.stringify(study.id)}); } finally { store.close(); }
  `);
  hook('post-checkout', `
    if [ ! -e "${marker}" ]; then
      touch "${marker}"
      unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_COMMON_DIR
      "${process.execPath}" "${helper}"
      cat eval.py > "${marker}"
    fi
  `);
  assert.throws(() => approveStudyUnlock(store, study.id));
  assert.equal(readFileSync(marker, 'utf8'), 'original\n');
  assert.equal(store.study(study.id).protocol_epoch, 2);
  assert.deepEqual(git('show', study.base_ref + ':eval.py'), Buffer.from('fixed\n'));
});

test('Apply rejects protected or malformed branches and symlinked patch storage', t => {
  const { root, store, study, candidate, git } = fixture(t);
  const run = candidate(Buffer.from('candidate\n'));
  for (const branchName of ['main', '-b', 'review.lock', 'broken//branch']) {
    assert.throws(() => applyStudyRunToBranch(store, study.id, run.id, { branchName }), /branch/);
  }
  const parent = join(store.state, 'studies');
  mkdirSync(parent, { recursive: true });
  symlinkSync(root, join(parent, study.id));
  assert.throws(() => applyStudyRunToBranch(store, study.id, run.id, { branchName: 'review' }), /Symlink/);
  assert.equal(git('branch', '--list', 'review').length, 0);
});
