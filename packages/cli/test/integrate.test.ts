import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  INTEGRATED_SKILL_NAMES,
  integrateAntigravity,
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
    assert.ok(existsSync(join(res1.target_dir, 'rules', 'AGENTS.md')));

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
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
