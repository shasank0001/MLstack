import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openInEditor, probeEditors, type VersionProbeResult } from '../src/editors.js';

function makeRunner(table: Record<string, VersionProbeResult>) {
  return async (executable: string): Promise<VersionProbeResult> =>
    table[executable] ?? { exitCode: null, stdout: '', stderr: 'ENOENT' };
}

test('probeEditors detects genuine VS Code, Cursor, Antigravity, and Zed and rejects impostors', async () => {
  const valid = await probeEditors({
    probeRunner: makeRunner({
      code: { exitCode: 0, stdout: '1.129.1\n8a7abeba6e03ea3af87bfbce9a1b7e48fed567b8\nx64\n', stderr: '' },
      cursor: { exitCode: 0, stdout: '3.32.10\n0d3b96e46ce65af82ed74bc6f14883b33e1a0590\nx64\n', stderr: '' },
      agy: { exitCode: 0, stdout: '1.6.1\n', stderr: '' },
      zed: { exitCode: 0, stdout: 'Zed 1.26.2 c4273271092b0287f7d181f616bd5171e0a2f70c\n', stderr: '' },
    }),
  });
  assert.deepEqual(
    valid.map(e => ({ id: e.id, exe: e.executable, available: e.available })),
    [
      { id: 'vscode', exe: 'code', available: true },
      { id: 'cursor', exe: 'cursor', available: true },
      { id: 'antigravity', exe: 'agy', available: true },
      { id: 'zed', exe: 'zed', available: true },
    ],
  );

  // Impostor outputs (e.g. ZFS Event Daemon `/usr/sbin/zed`, generic shell tool usage text, non-zero exit).
  const impostors = await probeEditors({
    probeRunner: makeRunner({
      code: { exitCode: 0, stdout: 'GNU coreutils 9.4\n', stderr: '' },
      cursor: { exitCode: 1, stdout: '3.32.10\n0d3b96e46ce65af82ed74bc6f14883b33e1a0590\nx64\n', stderr: '' },
      'antigravity-ide': { exitCode: 0, stdout: 'Usage: wrapper --help\n', stderr: '' },
      agy: { exitCode: 0, stdout: 'fake tool v1.0.0\n', stderr: '' },
      zed: { exitCode: 0, stdout: 'zfs-2.2.2-1ubuntu1 (ZFS Event Daemon)\n', stderr: '' },
    }),
  });
  assert.equal(impostors.every(e => !e.available), true);
});

test('openInEditor validates canonical directory targets and launches with argument array only', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-editors-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projectDir = join(dir, 'repo');
  const fileTarget = join(dir, 'notes.txt');
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(fileTarget, 'hello');

  const launched: Array<{ executable: string; targetDir: string }> = [];
  const probeRunner = makeRunner({
    code: { exitCode: 0, stdout: '1.129.1\n8a7abeba6e03ea3af87bfbce9a1b7e48fed567b8\nx64\n', stderr: '' },
  });
  const launchRunner = async (executable: string, targetDir: string) => {
    launched.push({ executable, targetDir });
  };

  assert.equal((await openInEditor({ editorId: 'notepad', path: projectDir }, { probeRunner, launchRunner })).ok, false);
  assert.equal((await openInEditor({ editorId: 'vscode', path: 'relative/path' }, { probeRunner, launchRunner })).ok, false);
  assert.equal((await openInEditor({ editorId: 'vscode', path: `${dir}/../repo` }, { probeRunner, launchRunner })).ok, false);
  assert.equal((await openInEditor({ editorId: 'vscode', path: fileTarget }, { probeRunner, launchRunner })).ok, false);
  assert.equal((await openInEditor({ editorId: 'vscode', path: join(dir, 'missing') }, { probeRunner, launchRunner })).ok, false);
  assert.equal((await openInEditor({ editorId: 'cursor', path: projectDir }, { probeRunner, launchRunner })).ok, false);
  assert.equal(launched.length, 0);

  const ok = await openInEditor({ editorId: 'vscode', path: projectDir }, { probeRunner, launchRunner });
  assert.deepEqual(ok, { ok: true });
  assert.deepEqual(launched, [{ executable: 'code', targetDir: realpathSync(projectDir) }]);
});
