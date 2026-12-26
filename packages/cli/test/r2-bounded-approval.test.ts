import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  approveAutonomousStudy,
  createAutonomousStudy,
  createStudy,
  propose,
  Store,
} from '@mlstack/engine';
import {
  classifyZenityApprovalExit,
  diffScopedWorkspace,
  inspectMachineDoctor,
  listScopedWorkspaceFiles,
  opApproveAndLaunchRun,
  runMlctl,
} from '@mlstack/cli';

function initGit(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r2-cli@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R2 CLI'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

test('R2 Zenity exit classification distinguishes approved, refused, expired, cancelled, and display_failed', () => {
  assert.equal(classifyZenityApprovalExit(0, null, false).outcome, 'approved');
  assert.equal(classifyZenityApprovalExit(1, null, false).outcome, 'refused');
  assert.equal(classifyZenityApprovalExit(5, null, false).outcome, 'expired');
  assert.equal(classifyZenityApprovalExit(null, 'SIGINT', false).outcome, 'cancelled');
  assert.equal(classifyZenityApprovalExit(null, 'SIGTERM', false).outcome, 'cancelled');
  assert.equal(classifyZenityApprovalExit(2, null, false).outcome, 'display_failed');
  assert.equal(classifyZenityApprovalExit(0, null, true).outcome, 'display_failed');
});

test('R2 CLI opApproveAndLaunchRun distinguishes expiry from refusal and supports mlctl study revoke', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r2-cli-'));
  const grantsDir = mkdtempSync(join(tmpdir(), 'mlstack-r2-cli-grants-'));
  const prevGrantsEnv = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), "console.log('ok');\n");
    writeFileSync(join(root, 'eval.mjs'), '// immutable\n');
    initGit(root);

    const store = new Store(root);
    try {
      const iStudy = createStudy(store, 'CLI Outcomes', 'Verify expired vs refused CLI launch');
      const run = propose(store, iStudy.id, {
        name: 'cli-run',
        command: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'ds', split: 'val', evaluation: 'ev' },
        timeout_seconds: 30,
      });

      // Expired dialog leaves run proposed and does NOT trigger cooldown.
      const exp = await opApproveAndLaunchRun(store, run.id, async () => ({ outcome: 'expired', exit_code: 5 }));
      assert.equal(exp.launched, false);
      assert.equal(exp.outcome, 'expired');
      assert.equal(store.events({ type: 'run.declined', aggregate_id: run.id }).length, 0);
      assert.equal(store.events({ type: 'run.approval_expired', aggregate_id: run.id }).length, 1);

      // Reopening with explicit refusal DOES trigger refusal cooldown.
      const ref = await opApproveAndLaunchRun(store, run.id, async () => ({ outcome: 'refused', exit_code: 1 }));
      assert.equal(ref.launched, false);
      assert.equal(ref.outcome, 'refused');
      assert.equal(store.events({ type: 'run.declined', aggregate_id: run.id }).length, 1);

      await assert.rejects(
        () => opApproveAndLaunchRun(store, run.id, async () => ({ outcome: 'approved' })),
        /recently declined/i,
      );

      // Autonomous study revoke via mlctl study revoke + show surfaces authority cleanly.
      const aStudy = createAutonomousStudy(store, {
        title: 'CLI Grant Revoke',
        hypothesis: 'mlctl study revoke revokes external grant',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'ds', split: 'val', evaluation: 'ev' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 3,
        reserved_confirmations: 1,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
      });
      approveAutonomousStudy(store, aStudy.id, undefined, { grantStoreDir: grantsDir });
      store.close();

      const showBefore = await runMlctl(['study', 'show', aStudy.id, '--project', root, '--json']);
      assert.equal(showBefore.code, 0);
      const beforePayload = showBefore.output as { authority?: { grant_status: string; reserved_confirmations: number } };
      assert.equal(beforePayload.authority?.grant_status, 'active');
      assert.equal(beforePayload.authority?.reserved_confirmations, 1);

      const revoked = await runMlctl([
        'study',
        'revoke',
        aStudy.id,
        '--reason',
        'Operator stopped authority',
        '--project',
        root,
        '--json',
      ]);
      assert.equal(revoked.code, 0);

      const showAfter = await runMlctl(['study', 'show', aStudy.id, '--project', root, '--json']);
      const afterPayload = showAfter.output as { authority?: { grant_status: string; revoked_reason: string | null } };
      assert.equal(afterPayload.authority?.grant_status, 'revoked');
      assert.equal(afterPayload.authority?.revoked_reason, 'Operator stopped authority');

      const doc = await inspectMachineDoctor(root);
      assert.ok(doc.isolation_assessment);
      assert.equal(typeof doc.isolation_assessment.legacy_auto_degraded, 'boolean');
    } finally {
      try { store.close(); } catch { /* already closed */ }
    }
  } finally {
    if (prevGrantsEnv === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsEnv;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(grantsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R2 scoped workspace listing and diff enforce study boundaries, reject path escapes, symlinks, and secrets', () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r2-ws-'));
  const outside = mkdtempSync(join(tmpdir(), 'mlstack-r2-out-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n.env\n');
    writeFileSync(join(root, 'train.py'), 'lr = 0.01\n');
    writeFileSync(join(root, 'eval.py'), 'def evaluate(): return 1.0\n');
    writeFileSync(join(root, '.env'), 'OPENAI_API_KEY=sk-secret-1234567890abcdef\n');
    writeFileSync(join(outside, 'leak.txt'), 'outside secret\n');
    symlinkSync(join(outside, 'leak.txt'), join(root, 'escape.txt'));
    initGit(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Scoped Workspace Tools',
        hypothesis: 'Expose safe read-only file listing and diff',
        command_template: ['python3', 'train.py'],
        immutable_paths: ['eval.py'],
        mutable_paths: ['train.py'],
        max_runs: 2,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
      });

      const mutableList = listScopedWorkspaceFiles(root, { study, scope: 'mutable' });
      assert.deepEqual(
        mutableList.files.map(f => f.path),
        ['train.py'],
      );
      assert.equal(mutableList.files[0]?.tier, 'mutable');

      const allList = listScopedWorkspaceFiles(root, { study, scope: 'all' });
      assert.ok(allList.files.some(f => f.path === 'eval.py' && f.tier === 'immutable'));
      assert.equal(allList.files.some(f => f.path === '.env' || f.path === 'escape.txt'), false);

      assert.throws(() => listScopedWorkspaceFiles(root, { subdir: '../' }), /canonical project-relative path/i);
      assert.throws(() => listScopedWorkspaceFiles(root, { subdir: '.mlstack' }), /protected or secret/i);

      // Modify mutable train.py with an embedded token-like string to verify redaction + scoping.
      writeFileSync(join(root, 'train.py'), 'lr = 0.05\n# Authorization: Bearer tok_supersecret1234567890\n');
      const diff = diffScopedWorkspace(root, { study });
      assert.equal(diff.untrusted_output, true);
      assert.match(diff.patch, /lr = 0\.05/);
      assert.doesNotMatch(diff.patch, /tok_supersecret1234567890/);

      // Requesting diff on immutable path or path escape is rejected.
      assert.throws(() => diffScopedWorkspace(root, { study, path: 'eval.py' }), /outside study mutable_paths/i);
      assert.throws(() => diffScopedWorkspace(root, { path: '../outside' }), /canonical project-relative path/i);
      assert.throws(() => diffScopedWorkspace(root, { path: '.env' }), /protected or secret/i);

      // P1 #5 & P2 #13 regressions: nested secrets (.env, .npmrc, credentials.json) are excluded from unscoped & directory diffs,
      // and multi-byte UTF-8 truncation never splits a character into U+FFFD!
      execFileSync('mkdir', ['-p', join(root, 'src')]);
      writeFileSync(join(root, 'src', '.env'), 'NESTED_SECRET_PLAIN=topsecretvalue\n');
      writeFileSync(join(root, '.npmrc'), '//registry.npmjs.org/:_authToken=npm_plain_token\n');
      writeFileSync(join(root, 'credentials.json'), '{"password":"plain-json-password"}\n');
      writeFileSync(join(root, 'src', 'notes.txt'), 'ok\n');
      execFileSync('git', ['add', '-f', 'src/.env', '.npmrc', 'credentials.json', 'src/notes.txt'], { cwd: root, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'add tracked secret fixtures'], { cwd: root, stdio: 'ignore' });
      writeFileSync(join(root, 'src', '.env'), 'NESTED_SECRET_PLAIN=changed_secret_val\n');
      writeFileSync(join(root, '.npmrc'), '//registry.npmjs.org/:_authToken=changed_npm_val\n');
      writeFileSync(join(root, 'credentials.json'), '{"password":"changed-json-password"}\n');
      writeFileSync(join(root, 'src', 'notes.txt'), `${'αβγδε'.repeat(400)}\n`);

      const unscopedDiff = diffScopedWorkspace(root, { maxBytes: 1025 });
      assert.doesNotMatch(unscopedDiff.patch, /changed_secret_val/);
      assert.doesNotMatch(unscopedDiff.patch, /changed_npm_val/);
      assert.doesNotMatch(unscopedDiff.patch, /changed-json-password/);
      assert.equal(unscopedDiff.patch_truncated, true);
      assert.equal(unscopedDiff.patch.includes('\uFFFD'), false, 'UTF-8 truncation must never produce replacement char');
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
