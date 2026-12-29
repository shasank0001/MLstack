import { loginInvocation } from '../src/provider-login.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  IPC_CHANNELS,
  isTrustedSender,
  registerDesktopIpcHandlers,
  unregisterDesktopIpcHandlers,
  type IpcInvokeEventLike,
  type IpcMainLike,
} from '../src/ipc.js';
import { loadWindowState, saveWindowState } from '../src/window-state.js';

function makeFakeIpcMain() {
  const handlers = new Map<string, (event: IpcInvokeEventLike, ...args: unknown[]) => unknown>();
  const ipcMain: IpcMainLike = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };
  return { ipcMain, handlers };
}

test('isTrustedSender accepts only top-level frame with exact loopback daemon origin', () => {
  const origin = 'http://127.0.0.1:43210';

  assert.equal(isTrustedSender({ senderFrame: { url: `${origin}/`, parent: null } }, origin), true);
  assert.equal(isTrustedSender({ senderFrame: { url: `${origin}/study/123?tab=diff`, parent: undefined } }, origin), true);

  const rejectedCases: Array<[string, IpcInvokeEventLike | null | undefined, string]> = [
    ['missing event', null, origin],
    ['missing senderFrame', {}, origin],
    ['missing url', { senderFrame: { url: '' } }, origin],
    ['subframe with parent', { senderFrame: { url: `${origin}/`, parent: {} } }, origin],
    ['wrong port', { senderFrame: { url: 'http://127.0.0.1:9999/' } }, origin],
    ['localhost vs 127.0.0.1 mismatch', { senderFrame: { url: 'http://localhost:43210/' } }, origin],
    ['https scheme mismatch', { senderFrame: { url: 'https://127.0.0.1:43210/' } }, origin],
    ['file:// origin', { senderFrame: { url: 'file:///etc/passwd' } }, origin],
    ['about:blank', { senderFrame: { url: 'about:blank' } }, origin],
    ['data: URL', { senderFrame: { url: 'data:text/html,hi' } }, origin],
    ['foreign origin', { senderFrame: { url: 'http://evil.example:43210/' } }, origin],
    ['malformed sender url', { senderFrame: { url: 'not a url' } }, origin],
    ['non-loopback allowed origin', { senderFrame: { url: 'http://evil.example:43210/' } }, 'http://evil.example:43210'],
    ['missing port on allowed origin', { senderFrame: { url: 'http://127.0.0.1/' } }, 'http://127.0.0.1'],
  ];

  for (const [label, event, allowed] of rejectedCases) {
    assert.equal(isTrustedSender(event, allowed), false, `expected reject for ${label}`);
  }
});

test('registerDesktopIpcHandlers enforces sender checks and strict argument validation on every channel', async () => {
  const { ipcMain, handlers } = makeFakeIpcMain();
  const origin = 'http://127.0.0.1:45678';
  const trusted: IpcInvokeEventLike = { senderFrame: { url: `${origin}/`, parent: null } };
  const untrusted: IpcInvokeEventLike = { senderFrame: { url: 'http://evil.example:45678/', parent: null } };

  const calls: string[] = [];
  registerDesktopIpcHandlers(ipcMain, {
    getAllowedOrigin: () => origin,
    getBootstrap: () => {
      calls.push('getBootstrap');
      return { apiBaseUrl: origin, token: 'tok-1234567890abcdef', role: 'desktop-admin', version: '1.2.0' };
    },
    pickFolder: async opts => {
      calls.push(`pickFolder:${opts.initialPath ?? ''}`);
      return { cancelled: false, path: '/tmp/repo' };
    },
    openProviderLogin: async id => { calls.push('login:' + id); },
    probeEditors: async () => {
      calls.push('probeEditors');
      return [];
    },
    openInEditor: async opts => {
      calls.push(`openInEditor:${opts.editorId}:${opts.path}`);
      return { ok: true };
    },
    notify: payload => {
      calls.push(`notify:${payload.title}`);
    },
  });

  // Every channel rejects untrusted senders before touching handler deps.
  for (const channel of Object.values(IPC_CHANNELS)) {
    const fn = handlers.get(channel)!;
    assert.ok(fn, `handler registered for ${channel}`);
    await assert.rejects(async () => fn(untrusted, {}), /untrusted IPC sender/);
  }
  assert.deepEqual(calls, []);

  // Validation failures on trusted sender.
  await assert.rejects(
    async () => handlers.get(IPC_CHANNELS.pickFolder)!(trusted, { initialPath: 'relative/path' }),
    /absolute/,
  );
  await assert.rejects(
    async () => handlers.get(IPC_CHANNELS.pickFolder)!(trusted, { initialPath: '/tmp/../etc' }),
    /traversal/,
  );
  await assert.rejects(
    async () => handlers.get(IPC_CHANNELS.pickFolder)!(trusted, { initialPath: '/tmp/bad\u0000path' }),
    /control/,
  );
  await assert.rejects(
    async () => handlers.get(IPC_CHANNELS.openInEditor)!(trusted, { editorId: 'rm', path: '/tmp' }),
    /Invalid editorId/,
  );
  await assert.rejects(
    async () => handlers.get(IPC_CHANNELS.openInEditor)!(trusted, { editorId: 'vscode', path: '../repo' }),
    /absolute/,
  );
  await assert.rejects(
    async () => handlers.get(IPC_CHANNELS.notify)!(trusted, { title: '', body: 'hi' }),
    /title/,
  );
  await assert.rejects(
    async () => handlers.get(IPC_CHANNELS.notify)!(trusted, { title: 't'.repeat(121), body: 'hi' }),
    /title/,
  );
  await assert.rejects(
    async () => handlers.get(IPC_CHANNELS.notify)!(trusted, { title: 'ok', body: 'b'.repeat(501) }),
    /body/,
  );
  assert.deepEqual(calls, []);

  // Valid calls pass through cleanly.
  const boot = await handlers.get(IPC_CHANNELS.getBootstrap)!(trusted);
  assert.deepEqual(boot, { apiBaseUrl: origin, token: 'tok-1234567890abcdef', role: 'desktop-admin', version: '1.2.0' });
  assert.deepEqual(await handlers.get(IPC_CHANNELS.pickFolder)!(trusted, { initialPath: '/tmp' }), {
    cancelled: false,
    path: '/tmp/repo',
  });
  await handlers.get(IPC_CHANNELS.probeEditors)!(trusted);
  assert.deepEqual(
    await handlers.get(IPC_CHANNELS.openInEditor)!(trusted, { editorId: 'vscode', path: '/tmp' }),
    { ok: true },
  );
  await handlers.get(IPC_CHANNELS.notify)!(trusted, { title: 'Auto Mode Finished', body: 'Line 1\nLine 2' });
  assert.equal(calls.length, 5);
  for (const value of ['custom', '__proto__', 'codex login', ['codex'], { id: 'codex' }]) {
    await assert.rejects(async () => handlers.get(IPC_CHANNELS.openProviderLogin)!(trusted, value), /Unsupported provider/);
  }
  await handlers.get(IPC_CHANNELS.openProviderLogin)!(trusted, 'mistral-vibe');
  assert.equal(calls.at(-1), 'login:mistral-vibe');
  const vibeInv = loginInvocation('mistral-vibe', {
    env: { PATH: '/usr/bin' },
    homeDir: '/home/tester',
    isExecutable: p => p === '/home/tester/.local/bin/vibe' || p === '/usr/bin/gnome-terminal',
  });
  assert.equal(vibeInv.executable, '/usr/bin/gnome-terminal');
  assert.deepEqual(vibeInv.args, ['--', '/home/tester/.local/bin/vibe', '--setup']);
  const vibeAcpInv = loginInvocation('mistral-vibe', {
    env: { PATH: '/usr/bin', MLSTACK_MISTRAL_VIBE_ACP_BIN: '/opt/vibe-acp' },
    homeDir: '/home/tester',
    isExecutable: p => p === '/opt/vibe-acp' || p === '/usr/bin/kitty',
  });
  assert.equal(vibeAcpInv.executable, '/usr/bin/kitty');
  assert.deepEqual(vibeAcpInv.args, ['--', '/opt/vibe-acp', '--setup']);
  const claudeInv = loginInvocation('claude', {
    env: { PATH: '/usr/bin' },
    homeDir: '/home/tester',
    isExecutable: p => p === '/home/tester/.claude/local/claude' || p === '/usr/bin/xterm',
  });
  assert.equal(claudeInv.executable, '/usr/bin/xterm');
  assert.deepEqual(claudeInv.args, ['-e', '/home/tester/.claude/local/claude', 'auth', 'login']);
  assert.throws(
    () => loginInvocation('codex', { env: { PATH: '' }, homeDir: '/home/tester', isExecutable: () => false }),
    /Codex CLI not found/,
  );
  assert.throws(
    () => loginInvocation('codex', { env: { PATH: '/usr/bin' }, homeDir: '/home/tester', isExecutable: p => p === '/usr/bin/codex' }),
    /No supported terminal found/,
  );

  unregisterDesktopIpcHandlers(ipcMain);
  assert.equal(handlers.size, 0);
});

test('window-state persists mode 0600, clamps bounds, filters offscreen coords, and recovers corrupt JSON', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-winstate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'state', 'desktop-window.json');

  assert.deepEqual(loadWindowState(filePath), { width: 1400, height: 900, isMaximized: false });

  saveWindowState({ width: 99999, height: 100, x: 40, y: 50, isMaximized: true }, filePath);
  const mode = statSync(filePath).mode & 0o777;
  assert.equal(mode, 0o600);

  assert.deepEqual(
    loadWindowState(filePath, [{ x: 0, y: 0, width: 1920, height: 1080 }]),
    { width: 4096, height: 520, x: 40, y: 50, isMaximized: true },
  );

  // Offscreen coordinates are dropped while keeping valid dimensions.
  saveWindowState({ width: 1200, height: 800, x: 9000, y: 9000, isMaximized: false }, filePath);
  assert.deepEqual(
    loadWindowState(filePath, [{ x: 0, y: 0, width: 1920, height: 1080 }]),
    { width: 1200, height: 800, isMaximized: false },
  );
  assert.equal(statSync(filePath).mode & 0o777, 0o600);

  // Corrupt JSON recovers safely.
  writeFileSync(filePath, '{corrupt json', 'utf8');
  assert.deepEqual(loadWindowState(filePath), { width: 1400, height: 900, isMaximized: false });
});

test('compiled preload bundle is sandbox-safe and requires only electron', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const preloadPath = resolve(here, '..', '..', 'preload', 'preload.js');
  const preloadPkgPath = resolve(here, '..', '..', 'preload', 'package.json');
  const pkg = JSON.parse(readFileSync(preloadPkgPath, 'utf8')) as { type: string };
  assert.equal(pkg.type, 'commonjs');

  const source = readFileSync(preloadPath, 'utf8');
  const requires = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map(m => m[1]);
  assert.deepEqual(requires, ['electron']);

  for (const channel of Object.values(IPC_CHANNELS)) {
    assert.ok(source.includes(channel), `preload.js must wire channel ${channel}`);
  }
  assert.ok(!source.includes('nodeIntegration'), 'preload must not expose node internals');
});
