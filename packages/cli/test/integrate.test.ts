import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  INTEGRATED_SKILL_NAMES,
  integrateAntigravity,
  integrateHostSkills,
  integrateT3CodePrint,
  runMlctl,
} from '@mlstack/cli';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const MLCTL_BIN = realpathSync(join(REPO_ROOT, 'dist', 'mlctl.js'));

test('mlctl integrate antigravity supports dry-run, idempotent project install, git exclude, global scope, and symlink refusal', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-integrate-test-')));
  const repo = join(work, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  const realRepo = realpathSync(repo);

  try {
    // 1. Dry-run is deterministic and writes nothing
    const dry1 = integrateAntigravity({ scope: 'project', projectRoot: realRepo, dryRun: true, mlctlEntrypoint: MLCTL_BIN });
    const dry2 = integrateAntigravity({ scope: 'project', projectRoot: realRepo, dryRun: true, mlctlEntrypoint: MLCTL_BIN });
    assert.deepEqual(dry1, dry2);
    assert.equal(dry1.written, false);
    assert.equal(dry1.dry_run, true);
    assert.equal(existsSync(dry1.target_dir), false);
    assert.equal(dry1.node_executable, realpathSync(process.execPath));
    assert.equal(dry1.mlctl_entrypoint, MLCTL_BIN);
    assert.deepEqual(dry1.mcp_config.mcpServers.mlstack.args, [MLCTL_BIN, 'mcp', '--project', realRepo]);

    // 2. First install writes plugin files and updates .git/info/exclude
    const res1 = integrateAntigravity({ scope: 'project', projectRoot: realRepo, mlctlEntrypoint: MLCTL_BIN });
    assert.equal(res1.written, true);
    assert.equal(res1.git_exclude_updated, true);
    assert.ok(existsSync(join(res1.target_dir, 'plugin.json')));
    assert.ok(existsSync(join(res1.target_dir, 'mcp_config.json')));
    assert.ok(existsSync(join(res1.target_dir, 'hooks.json')));
    assert.ok(existsSync(join(res1.target_dir, 'hooks', 'training-guard.mjs')));
    assert.ok(existsSync(join(res1.target_dir, 'rules', 'AGENTS.md')));

    const hooksJson = JSON.parse(readFileSync(join(res1.target_dir, 'hooks.json'), 'utf8')) as {
      'mlstack-training-guard': { enabled: boolean; PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
    };
    assert.equal(hooksJson['mlstack-training-guard'].enabled, false);
    assert.equal(hooksJson['mlstack-training-guard'].PreToolUse[0]?.matcher, 'run_command');
    assert.ok(
      hooksJson['mlstack-training-guard'].PreToolUse[0]?.hooks[0]?.command.includes(realpathSync(process.execPath)),
    );

    for (const skill of INTEGRATED_SKILL_NAMES) {
      const skillFile = join(res1.target_dir, 'skills', skill, 'SKILL.md');
      assert.ok(existsSync(skillFile), `Missing installed skill ${skill}`);
      const content = readFileSync(skillFile, 'utf8');
      assert.ok(content.startsWith(`---\nname: ${skill}\n`), `Invalid frontmatter for ${skill}`);
    }

    const mcpBefore = readFileSync(join(res1.target_dir, 'mcp_config.json'), 'utf8');
    const excludeAfter1 = readFileSync(join(realRepo, '.git', 'info', 'exclude'), 'utf8');
    assert.equal(
      excludeAfter1.split(/\r?\n/).filter(l => l.trim() === '.agents/plugins/mlstack/').length,
      1,
    );

    // 3. Re-running without --force refuses to overwrite
    assert.throws(
      () => integrateAntigravity({ scope: 'project', projectRoot: realRepo, mlctlEntrypoint: MLCTL_BIN }),
      /--force/,
    );

    // 4. Re-running with --force is idempotent and does not duplicate .git/info/exclude
    const res2 = integrateAntigravity({ scope: 'project', projectRoot: realRepo, force: true, mlctlEntrypoint: MLCTL_BIN });
    assert.equal(res2.written, true);
    assert.equal(res2.git_exclude_updated, false);
    assert.equal(readFileSync(join(res2.target_dir, 'mcp_config.json'), 'utf8'), mcpBefore);
    const excludeAfter2 = readFileSync(join(realRepo, '.git', 'info', 'exclude'), 'utf8');
    assert.equal(
      excludeAfter2.split(/\r?\n/).filter(l => l.trim() === '.agents/plugins/mlstack/').length,
      1,
    );

    // 5. Global scope omits --project pin and writes into custom target
    const globalTarget = join(work, 'global-agy', 'plugins', 'mlstack');
    const globalRes = integrateAntigravity({
      scope: 'global',
      targetDir: globalTarget,
      mlctlEntrypoint: MLCTL_BIN,
    });
    assert.equal(globalRes.pinned_project, null);
    assert.deepEqual(globalRes.mcp_config.mcpServers.mlstack.args, [MLCTL_BIN, 'mcp']);
    assert.ok(existsSync(join(globalTarget, 'mcp_config.json')));

    // 6. Symlinked target and .mlstack target are refused
    const realDest = join(work, 'real-dest');
    mkdirSync(realDest, { recursive: true });
    const symlinkTarget = join(work, 'sym-plugin');
    symlinkSync(realDest, symlinkTarget);
    assert.throws(
      () => integrateAntigravity({ scope: 'global', targetDir: symlinkTarget, force: true, mlctlEntrypoint: MLCTL_BIN }),
      /symlink/i,
    );
    assert.throws(
      () => integrateAntigravity({ scope: 'global', targetDir: join(realRepo, '.mlstack', 'plugin'), mlctlEntrypoint: MLCTL_BIN }),
      /\.mlstack/,
    );

    // 7. mlctl integrate t3code requires --print and emits exact registration payload without file writes
    await assert.rejects(() => runMlctl(['integrate', 't3code']), /--print/);
    const t3 = integrateT3CodePrint({ projectRoot: realRepo, mlctlEntrypoint: MLCTL_BIN });
    assert.equal(t3.server_name, 'mlstack');
    assert.equal(t3.server.command, realpathSync(process.execPath));
    assert.deepEqual(t3.server.args, [MLCTL_BIN, 'mcp', '--project', realRepo]);
    assert.match(t3.register_prompt, /t3_mcp_server_update/);

    const cliT3 = await runMlctl(['integrate', 't3code', '--print', '--project', realRepo]);
    assert.equal(cliT3.code, 0);
    assert.equal((cliT3.output as { server_name: string }).server_name, 'mlstack');

    // 8. Opt-in Antigravity training-guard hook stdin/stdout contract fixtures
    const hookScript = join(res1.target_dir, 'hooks', 'training-guard.mjs');
    const runHook = (stdinText: string) =>
      JSON.parse(execFileSync(process.execPath, [hookScript], { input: stdinText, encoding: 'utf8' })) as {
        decision: string;
        reason?: string;
      };
    for (const cmd of [
      'python3 train.py --epochs 20',
      'torchrun --nproc_per_node=2 finetune_llm.py',
      'accelerate launch eval_checkpoint.py',
      'nohup python run_experiment.py &',
      'nvidia-smi && python3 train.py --epochs 5',
      'echo start; python3 /home/user/mlstack/train.py',
      'pytest && torchrun train.py',
      'python3 train.py --help; python3 train.py',
    ]) {
      const verdict = runHook(JSON.stringify({ toolCall: { id: 't1', name: 'run_command', args: { CommandLine: cmd } } }));
      assert.equal(verdict.decision, 'ask', `Expected ask for: ${cmd}`);
      assert.match(verdict.reason ?? '', /mlstack_run_propose/);
      assert.deepEqual(Object.keys(verdict).sort(), ['decision', 'reason']);
    }
    for (const cmd of [
      'node dist/mlctl.js run approve run-1 --dialog --launch',
      'pytest tests/test_train.py',
      'python3 train.py --help',
      'git status -sb && pytest',
    ]) {
      const verdict = runHook(JSON.stringify({ toolCall: { id: 't2', name: 'run_command', args: { CommandLine: cmd } } }));
      assert.deepEqual(verdict, { decision: 'allow' }, `Expected allow for: ${cmd}`);
    }
    assert.deepEqual(runHook('not-json'), { decision: 'allow' });
    // Single-quoted node executable in generated hooks.json
    assert.match(
      hooksJson['mlstack-training-guard'].PreToolUse[0]?.hooks[0]?.command ?? '',
      /^'[^']+'\s+\.\/hooks\/training-guard\.mjs$/,
    );

    // 8b. Linked git worktree exclude resolves to common <main>/.git/info/exclude so git status stays clean
    const wtRepo = join(work, 'linked-wt');
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: realRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@mlstack.local'], { cwd: realRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: realRepo, stdio: 'ignore' });
    execFileSync('git', ['worktree', 'add', '-b', 'wt-integrate', wtRepo], { cwd: realRepo, stdio: 'ignore' });
    const realWt = realpathSync(wtRepo);
    const wtRes = integrateAntigravity({ scope: 'project', projectRoot: realWt, mlctlEntrypoint: MLCTL_BIN });
    assert.equal(wtRes.git_exclude_path, join(realRepo, '.git', 'info', 'exclude'));
    const wtGitStatus = execFileSync('git', ['status', '--short'], { cwd: realWt, encoding: 'utf8' }).trim();
    assert.equal(wtGitStatus, '', 'Linked worktree git status must stay clean via common info/exclude');

    // 8c. Reject --scope global combined with --project instead of silently ignoring --project
    assert.throws(
      () => integrateAntigravity({ scope: 'global', projectRoot: realRepo, mlctlEntrypoint: MLCTL_BIN }),
      /Cannot combine --scope global with --project/,
    );
    assert.throws(
      () => integrateHostSkills({ host: 'codex', scope: 'global', projectRoot: realRepo }),
      /Cannot combine --scope global with --project/,
    );

    // 9. mlctl integrate --skills codex|claude (dry-run, project install + exclude, force idempotency, global custom target)
    for (const host of ['codex', 'claude'] as const) {
      const drySkills = integrateHostSkills({ host, scope: 'project', projectRoot: realRepo, dryRun: true });
      assert.equal(drySkills.written, false);
      assert.equal(drySkills.skills.length, INTEGRATED_SKILL_NAMES.length);

      const inst = await runMlctl(['integrate', '--skills', host, '--scope', 'project', '--project', realRepo]);
      assert.equal(inst.code, 0);
      const out = inst.output as { target_dir: string; written: boolean; git_exclude_updated: boolean };
      assert.equal(out.written, true);
      assert.equal(out.git_exclude_updated, true);
      assert.ok(existsSync(join(out.target_dir, 'mlstack-external', 'SKILL.md')));

      assert.throws(() => integrateHostSkills({ host, scope: 'project', projectRoot: realRepo }), /--force/);
      const instForce = integrateHostSkills({ host, scope: 'project', projectRoot: realRepo, force: true });
      assert.equal(instForce.written, true);
      assert.equal(instForce.git_exclude_updated, false);

      const customTarget = join(work, `${host}-global-skills`);
      const glob = integrateHostSkills({ host, scope: 'global', targetDir: customTarget });
      assert.equal(glob.written, true);
      assert.ok(existsSync(join(customTarget, 'ml-design', 'SKILL.md')));
    }

    // 10. mlctl integrate t3code --write-t3-json preserves existing user scripts & supports --remote + --dry-run
    const t3Repo = join(work, 't3-proj');
    mkdirSync(t3Repo, { recursive: true });
    writeFileSync(
      join(t3Repo, 't3.json'),
      JSON.stringify({
        $schema: 'https://t3.codes/schema/t3.json',
        scripts: [{ name: 'My Custom Test', command: 'pytest', icon: 'play' }],
      }),
    );
    const t3Dry = await runMlctl([
      'integrate',
      't3code',
      '--print',
      '--write-t3-json',
      '--remote',
      '--dry-run',
      '--project',
      t3Repo,
    ]);
    assert.equal(t3Dry.code, 0);
    const t3DryOut = t3Dry.output as {
      t3_json: { written: boolean; scripts_added: string[]; scripts_preserved: string[] };
      remote_setup: { steps: string[] };
    };
    assert.equal(t3DryOut.t3_json.written, false);
    assert.ok(t3DryOut.t3_json.scripts_added.includes('MLStack Dashboard'));
    assert.ok(t3DryOut.t3_json.scripts_preserved.includes('My Custom Test'));
    assert.ok(t3DryOut.remote_setup.steps.length >= 3);

    const t3Write = await runMlctl([
      'integrate',
      't3code',
      '--print',
      '--write-t3-json',
      '--project',
      t3Repo,
    ]);
    assert.equal(t3Write.code, 0);
    const mergedT3 = JSON.parse(readFileSync(join(t3Repo, 't3.json'), 'utf8')) as {
      scripts: Array<{ name: string; previewUrl?: string; autoOpenPreview?: boolean }>;
    };
    assert.ok(mergedT3.scripts.some(s => s.name === 'My Custom Test'));
    const dash = mergedT3.scripts.find(s => s.name === 'MLStack Dashboard');
    assert.equal(dash?.previewUrl, 'http://127.0.0.1:4173');
    assert.equal(dash?.autoOpenPreview, true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
