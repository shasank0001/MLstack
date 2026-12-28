import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  approveAutonomousStudy,
  createAutonomousStudy,
  createStudy,
  importExternalRun,
  propose,
  proposeStudyUnlock,
  Store,
} from '@mlstack/engine';
import type { AgentTurnRequest } from '@mlstack/autonomy';
import {
  acceptsPrivateNetworkConnection,
  createDaemonServer,
  isAllowedHostHeader,
  isLoopbackAddress,
  isPrivateIpAddress,
  readSecretFromFd,
  type FolderPickerResult,
} from '@mlstack/daemon';

function withIsolatedState(t: { after: (fn: () => void | Promise<void>) => void }): {
  dir: string;
  onCleanup: (fn: () => void | Promise<void>) => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-daemon-test-'));
  const prev = process.env.XDG_STATE_HOME;
  const stateHome = join(dir, 'xdg-state');
  process.env.XDG_STATE_HOME = stateHome;
  const cleanups: Array<() => void | Promise<void>> = [];
  const onCleanup = (fn: () => void | Promise<void>) => {
    cleanups.push(fn);
  };
  t.after(async () => {
    let firstError: unknown;
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        await cleanups[i]!();
      } catch (err) {
        if (firstError === undefined) firstError = err;
      }
    }
    if (prev === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prev;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (err) {
      if (firstError === undefined) firstError = err;
    }
    if (firstError !== undefined) throw firstError;
  });
  return { dir, onCleanup };
}

function initSampleRepo(dir: string): string {
  const repo = join(dir, 'repo');
  execFileSync('mkdir', ['-p', repo]);
  writeFileSync(join(repo, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(repo, 'train.py'), 'LR = 0.01\n');
  writeFileSync(join(repo, 'eval.py'), 'FIXED = 1\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Daemon Test'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'daemon@local'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
  return repo;
}

test('net filter accepts loopback and private CIDRs only and blocks DNS rebinding', () => {
  // Loopback
  for (const ip of ['127.0.0.1', '127.10.20.30', '::1', '::ffff:127.0.0.1', '::FFFF:127.0.0.2']) {
    assert.equal(isLoopbackAddress(ip), true, `expected loopback: ${ip}`);
    assert.equal(isPrivateIpAddress(ip), true, `expected private: ${ip}`);
    assert.equal(acceptsPrivateNetworkConnection(ip), true);
    assert.equal(acceptsPrivateNetworkConnection(ip, { allowPrivateNetwork: true }), true);
  }

  // Private / Tailscale / ULA / link-local
  for (const ip of [
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.42',
    '100.64.0.1',
    '100.127.255.254',
    '169.254.1.2',
    '::ffff:100.88.1.9',
    '::ffff:192.168.0.5',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1%eth0',
  ]) {
    assert.equal(isLoopbackAddress(ip), false, `should not be loopback: ${ip}`);
    assert.equal(isPrivateIpAddress(ip), true, `expected private: ${ip}`);
    assert.equal(acceptsPrivateNetworkConnection(ip), false, `loopback-only must reject ${ip}`);
    assert.equal(acceptsPrivateNetworkConnection(ip, { allowPrivateNetwork: true }), true, `private mode must accept ${ip}`);
  }

  // Public, wildcard, boundary out-of-range, and malformed addresses
  for (const ip of [
    undefined,
    '',
    'not-an-ip',
    '0.0.0.0',
    '::',
    '8.8.8.8',
    '1.1.1.1',
    '192.0.2.1',
    '172.15.255.255',
    '172.32.0.0',
    '100.63.255.255',
    '100.128.0.0',
    '192.169.0.1',
    '2001:db8::1',
    '::ffff:8.8.8.8',
  ]) {
    assert.equal(isLoopbackAddress(ip), false, `must reject loopback: ${String(ip)}`);
    assert.equal(isPrivateIpAddress(ip), false, `must reject private: ${String(ip)}`);
    assert.equal(acceptsPrivateNetworkConnection(ip, { allowPrivateNetwork: true }), false);
  }

  const fakeReq = (hosts: string[]) =>
    ({ headersDistinct: { host: hosts } }) as unknown as http.IncomingMessage;
  assert.equal(isAllowedHostHeader(fakeReq(['127.0.0.1:4173'])), true);
  assert.equal(isAllowedHostHeader(fakeReq(['localhost:4173'])), true);
  assert.equal(isAllowedHostHeader(fakeReq(['[::1]:4173'])), true);
  assert.equal(isAllowedHostHeader(fakeReq(['100.88.1.9:4173'])), false);
  assert.equal(isAllowedHostHeader(fakeReq(['100.88.1.9:4173']), { allowPrivateNetwork: true }), true);
  assert.equal(isAllowedHostHeader(fakeReq(['evil.example.com:4173']), { allowPrivateNetwork: true }), false);
  assert.equal(isAllowedHostHeader(fakeReq(['my-box.tail1234.ts.net:4173']), { allowPrivateNetwork: true }), false);
  assert.equal(
    isAllowedHostHeader(fakeReq(['my-box.tail1234.ts.net:4173']), {
      allowPrivateNetwork: true,
      allowedHosts: ['my-box.tail1234.ts.net'],
    }),
    true,
  );
  assert.equal(isAllowedHostHeader(fakeReq(['localhost', 'evil.example.com'])), false);
});

test('readSecretFromFd reads FD secrets strictly and rejects short or whitespace secrets', t => {
  const { dir } = withIsolatedState(t);
  const goodPath = join(dir, 'secret.txt');
  const expected = randomBytes(24).toString('hex');
  writeFileSync(goodPath, `${expected}\n`, { mode: 0o600 });
  const fd = openSync(goodPath, 'r');
  try {
    assert.equal(readSecretFromFd(fd, 'admin-token'), expected);
  } finally {
    closeSync(fd);
  }

  const badPath = join(dir, 'bad.txt');
  writeFileSync(badPath, 'short\n', { mode: 0o600 });
  const badFd = openSync(badPath, 'r');
  try {
    assert.throws(() => readSecretFromFd(badFd, 'admin-token'), /at least 16/);
  } finally {
    closeSync(badFd);
  }
});

test('scoped auth enforces desktop-admin, browser-local CSRF, remote-monitor 403, and headless 404', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initSampleRepo(dir);
  const staticDir = join(dir, 'static');
  execFileSync('mkdir', ['-p', staticDir]);
  writeFileSync(join(staticDir, 'index.html'), '<html><head><title>Test</title></head><body>ok</body></html>');

  const store = new Store(repo);
  const draftStudy = createAutonomousStudy(store, {
    title: 'Draft Study',
    hypothesis: 'Scope auth check',
    command_template: [process.execPath, '-e', 'process.exit(0)'],
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 3,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 90,
  });
  const unlockStudy = createAutonomousStudy(store, {
    title: 'Unlock Study',
    hypothesis: 'Unlock scope check',
    command_template: [process.execPath, '-e', 'process.exit(0)'],
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 3,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 90,
  });
  approveAutonomousStudy(store, unlockStudy.id);
  const patchPath = join(repo, 'unlock.patch');
  writeFileSync(
    patchPath,
    'diff --git a/eval.py b/eval.py\n--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-FIXED = 1\n+FIXED = 2\n',
  );
  proposeStudyUnlock(store, unlockStudy.id, 'unlock.patch', 'Test unlock', 'tester');
  const imported = importExternalRun(store, unlockStudy.id, {
    schema_version: 1,
    name: 'cand-1',
    evidence_provenance: 'imported',
    metric: 'acc',
    direction: 'maximize',
    protocol: { dataset: 'd', split: 'val', evaluation: 'e' },
    metrics: [{ name: 'acc', step: 1, value: 0.9 }],
    seed: 1,
  });
  store.close();

  const adminToken = randomBytes(32).toString('hex');
  const handle = await createDaemonServer({
    projectRoot: repo,
    port: 0,
    mockAcp: true,
    adminToken,
    browserLocal: true,
    staticDir,
  });
  onCleanup(() => handle.close());

  assert.equal(handle.headless, false);
  assert.equal(handle.authVersion, 1);
  assert.notEqual(handle.token, adminToken, 'browser-local token must be distinct from desktop-admin token');

  // 1. Static index.html injects ONLY browser-local token, never desktop-admin or coordinator token.
  const html = await (await fetch(`${handle.url}/`)).text();
  assert.ok(html.includes(handle.token), 'index.html should contain browser-local token');
  assert.ok(!html.includes(adminToken), 'index.html must NEVER contain desktop-admin token');
  assert.ok(!html.includes(handle.coordinatorToken), 'index.html must NEVER contain coordinator token');

  // 2. /api/health exposes auth_version and zero secrets.
  const healthRes = await fetch(`${handle.url}/api/health`);
  assert.equal(healthRes.headers.get('x-mlstack-auth-version'), '1');
  const healthBody = await healthRes.text();
  assert.ok(!healthBody.includes(adminToken));
  assert.ok(!healthBody.includes(handle.token));
  assert.ok(!healthBody.includes(handle.coordinatorToken));
  assert.equal((JSON.parse(healthBody) as { auth_version: number }).auth_version, 1);

  // 3. browser-local CSRF Origin and Sec-Fetch-Site enforcement.
  const csrfCases: Array<{ headers: Record<string, string>; label: string }> = [
    { headers: { 'Sec-Fetch-Site': 'cross-site' }, label: 'Sec-Fetch-Site cross-site' },
    { headers: { 'Sec-Fetch-Site': 'same-site' }, label: 'Sec-Fetch-Site same-site' },
    { headers: { Origin: 'https://evil.example' }, label: 'external Origin' },
    { headers: { Origin: 'http://127.0.0.1:9999' }, label: 'wrong port Origin' },
    { headers: { Origin: 'null' }, label: 'Origin null' },
  ];
  for (const c of csrfCases) {
    const res = await fetch(`${handle.url}/api/studies/${draftStudy.id}/pause`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-MLStack-Token': handle.token,
        ...c.headers,
      },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 403, `browser-local must reject ${c.label}`);
  }
  const okSameOrigin = await fetch(`${handle.url}/api/auth/session`, {
    headers: {
      'X-MLStack-Token': handle.token,
      Origin: handle.url,
      'Sec-Fetch-Site': 'same-origin',
    },
  });
  assert.equal(okSameOrigin.status, 200);
  const okSession = (await okSameOrigin.json()) as { role: string; auth_version: number; scopes: string[] };
  assert.equal(okSession.role, 'browser-local');
  assert.equal(okSession.auth_version, 1);
  assert.deepEqual(okSession.scopes.sort(), ['auto_start', 'pause', 'projects', 'read', 'resume', 'steer', 'stop', 'write']);

  // 4. remote-monitor scoped token: allowed on read/pause/steer/resume/stop, 403 on approve/unlock/apply/write/auto_start.
  const remote = handle.issueRemoteMonitorToken();
  assert.deepEqual(remote.scopes.sort(), ['pause', 'read', 'resume', 'steer', 'stop']);
  const remoteHeaders = {
    'Content-Type': 'application/json',
    'X-MLStack-Token': remote.token,
  };

  const remoteSessionRes = await fetch(`${handle.url}/api/auth/session`, { headers: remoteHeaders });
  assert.equal(remoteSessionRes.status, 200);
  assert.equal(((await remoteSessionRes.json()) as { role: string }).role, 'remote-monitor');

  for (const path of ['/api/status', `/api/studies/${draftStudy.id}`, '/api/events', `/api/studies/${draftStudy.id}/auto-mode`]) {
    const r = await fetch(`${handle.url}${path}`, { headers: remoteHeaders });
    assert.equal(r.status, 200, `remote-monitor should read ${path}`);
  }
  assert.equal(
    (await fetch(`${handle.url}/api/studies/${draftStudy.id}/pause`, { method: 'POST', headers: remoteHeaders, body: '{}' })).status,
    200,
  );
  assert.equal(
    (await fetch(`${handle.url}/api/studies/${draftStudy.id}/steer`, { method: 'POST', headers: remoteHeaders, body: JSON.stringify({ note: 'focus lr' }) })).status,
    200,
  );
  assert.equal(
    (await fetch(`${handle.url}/api/studies/${draftStudy.id}/resume`, { method: 'POST', headers: remoteHeaders, body: '{}' })).status,
    200,
  );
  assert.equal(
    (await fetch(`${handle.url}/api/studies/${draftStudy.id}/auto-mode/stop`, { method: 'POST', headers: remoteHeaders, body: '{}' })).status,
    200,
  );

  const humanDecisions: Array<[string, object]> = [
    [`/api/studies/${draftStudy.id}/approve/prepare`, {}],
    [`/api/studies/${draftStudy.id}/approve`, { confirmed: true }],
    [`/api/studies/${unlockStudy.id}/approve-unlock/prepare`, {}],
    [`/api/studies/${unlockStudy.id}/approve-unlock`, { confirmed: true }],
    [`/api/studies/${unlockStudy.id}/reject-unlock`, { confirmed: true }],
    [`/api/studies/${unlockStudy.id}/apply/prepare`, { run_id: imported.id }],
    [`/api/studies/${unlockStudy.id}/apply`, { confirmed: true, run_id: imported.id }],
  ];
  const forbiddenForRemote: Array<[string, object]> = [
    ['/api/reconcile', {}],
    [`/api/studies/${draftStudy.id}/auto-mode/start`, { max_turns: 1 }],
    ['/api/studies', { title: 'Blocked', hypothesis: 'No write scope' }],
    ['/api/chat/turn', { prompt: 'hi', mode: 'discuss' }],
    ['/api/projects', { root: repo, confirmed: true }],
  ];
  for (const [path, body] of forbiddenForRemote) {
    const res = await fetch(`${handle.url}${path}`, {
      method: 'POST',
      headers: remoteHeaders,
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 403, `remote-monitor MUST receive 403 on ${path}`);
  }

  // A caller can retrieve the browser credential from HTML and supply same-origin headers.
  const browserToken = html.match(/name="mlstack-session-token" content="([^"]+)"/)?.[1];
  assert.ok(browserToken);
  const browserHeaders = {
    'Content-Type': 'application/json', 'X-MLStack-Token': browserToken,
    Origin: handle.url, 'Sec-Fetch-Site': 'same-origin',
  };
  const registry = await fetch(handle.url + '/api/projects', { headers: browserHeaders });
  assert.equal(registry.status, 200);
  const { launch } = await registry.json() as { launch: string };
  const unprivilegedTokens: string[] = [browserToken, handle.coordinatorToken, remote.token];
  for (const [path, body] of humanDecisions) {
    for (const prefix of ['/api', `/api/projects/${launch}`]) {
      for (const token of unprivilegedTokens) {
        const res = await fetch(handle.url + path.replace('/api', prefix), {
          method: 'POST', headers: { ...browserHeaders, 'X-MLStack-Token': token }, body: JSON.stringify(body),
        });
        assert.equal(res.status, 403, `Only Desktop may call ${path}`);
        if (token === browserToken) assert.match(await res.text(), /Desktop.*--dialog/);
      }
    }
  }

  // 6. desktop-admin token holds full scopes including approve/unlock/apply.
  const adminHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${adminToken}`,
  };
  const prepAdmin = await fetch(`${handle.url}/api/studies/${draftStudy.id}/approve/prepare`, {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  });
  assert.equal(prepAdmin.status, 200);
  const prepJson = (await prepAdmin.json()) as { approval_id: string };
  // Even knowing an existing approval ID must not let the browser consume it.
  const browserCommit = await fetch(`${handle.url}/api/studies/${draftStudy.id}/approve`, {
    method: 'POST', headers: browserHeaders,
    body: JSON.stringify({ confirmed: true, approval_id: prepJson.approval_id }),
  });
  assert.equal(browserCommit.status, 403);
  const commitAdmin = await fetch(`${handle.url}/api/studies/${draftStudy.id}/approve`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ confirmed: true, approval_id: prepJson.approval_id }),
  });
  assert.equal(commitAdmin.status, 200);

  // 7. Headless mode (no staticDir) serves /api/* and returns 404 on /.
  const prevState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, 'xdg-state-headless');
  let headless: Awaited<ReturnType<typeof createDaemonServer>>;
  try {
    headless = await createDaemonServer({
      projectRoot: repo,
      port: 0,
      mockAcp: true,
      adminToken: randomBytes(32).toString('hex'),
      browserLocal: false,
      publishRuntimeFile: false,
    });
  } finally {
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
  }
  onCleanup(() => headless.close());
  assert.equal(headless.headless, true);
  assert.equal((await fetch(`${headless.url}/`)).status, 404);
  assert.equal((await fetch(`${headless.url}/api/health`)).status, 200);
});

test('POST /api/system/pick-folder enforces scopes, uses injected picker, handles cancel/headless, and works offline', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initSampleRepo(dir);
  const pickedDir = join(dir, 'other-repo');
  execFileSync('mkdir', ['-p', pickedDir]);

  let nextResult: FolderPickerResult = { cancelled: false, path: pickedDir };
  let capturedInitial: string | undefined;
  const adminToken = randomBytes(32).toString('hex');
  const handle = await createDaemonServer({
    projectRoot: repo,
    port: 0,
    mockAcp: true,
    adminToken,
    browserLocal: true,
    folderPicker: async opts => {
      capturedInitial = opts.initialPath;
      return nextResult;
    },
  });
  onCleanup(() => handle.close());

  const remote = handle.issueRemoteMonitorToken();

  // Unauthenticated and remote-monitor callers are rejected with 403.
  assert.equal(
    (await fetch(`${handle.url}/api/system/pick-folder`, { method: 'POST', body: '{}' })).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${handle.url}/api/system/pick-folder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': remote.token },
        body: '{}',
      })
    ).status,
    403,
  );
  // Non-POST returns 405.
  assert.equal(
    (
      await fetch(`${handle.url}/api/system/pick-folder`, {
        method: 'GET',
        headers: { 'X-MLStack-Token': handle.token },
      })
    ).status,
    405,
  );

  // Selected path via browser-local token.
  const okRes = await fetch(`${handle.url}/api/system/pick-folder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
    body: JSON.stringify({ initial_path: repo }),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { cancelled: false, path: pickedDir });
  assert.equal(capturedInitial, repo);

  // User cancel via desktop-admin token.
  nextResult = { cancelled: true, path: null };
  const cancelRes = await fetch(`${handle.url}/api/system/pick-folder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: '{}',
  });
  assert.equal(cancelRes.status, 200);
  assert.deepEqual(await cancelRes.json(), { cancelled: true, path: null });

  // Headless / unavailable returns 503 with clean fallback error.
  nextResult = { cancelled: false, path: null, unavailable: true, error: 'No DISPLAY available.' };
  const unavailableRes = await fetch(`${handle.url}/api/system/pick-folder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
    body: '{}',
  });
  assert.equal(unavailableRes.status, 503);
  assert.deepEqual(await unavailableRes.json(), {
    cancelled: false,
    path: null,
    unavailable: true,
    error: 'No DISPLAY available.',
  });

  // Still works when the launch project directory is removed (offline relink flow).
  nextResult = { cancelled: false, path: pickedDir };
  rmSync(repo, { recursive: true, force: true });
  const offlineRes = await fetch(`${handle.url}/api/system/pick-folder`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
    body: '{}',
  });
  assert.equal(offlineRes.status, 200);
  assert.deepEqual(await offlineRes.json(), { cancelled: false, path: pickedDir });
});

test('POST /api/chat/turn validates attachments, redacts secrets, avoids disk writes, and rejects spoofed/oversized files', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initSampleRepo(dir);
  const seenRequests: AgentTurnRequest[] = [];
  const handle = await createDaemonServer({
    projectRoot: repo,
    port: 0,
    mockAcp: true,
    adapter: {
      name: 'recording-adapter',
      async runTurn(request) {
        seenRequests.push(request);
        return { status: 'completed', summary: 'ok', transcriptRef: null, events: [] };
      },
    },
  });
  onCleanup(() => handle.close());

  const headers = { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token };
  // Minimal valid 1x1 PNG bytes.
  const pngBase64 = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]).toString('base64');

  const okRes = await fetch(`${handle.url}/api/chat/turn`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      prompt: 'Inspect these files',
      mode: 'discuss',
      attachments: [
        {
          name: 'notes.md',
          mime_type: 'text/markdown',
          kind: 'text',
          content: 'api_key=sk-supersecret1234567890\nloss=0.42',
        },
        {
          name: 'curve.png',
          mime_type: 'image/png',
          kind: 'image',
          content: pngBase64,
        },
      ],
    }),
  });
  assert.equal(okRes.status, 200);
  const okJson = (await okRes.json()) as {
    attachments?: Array<{ name: string; mime_type: string; kind: string; size_bytes: number; sha256: string; content?: string }>;
  };
  assert.equal(okJson.attachments?.length, 2);
  assert.equal(okJson.attachments?.[0]?.name, 'notes.md');
  assert.equal(okJson.attachments?.[1]?.name, 'curve.png');
  assert.equal('content' in (okJson.attachments?.[0] ?? {}), false);
  assert.equal('content' in (okJson.attachments?.[1] ?? {}), false);
  assert.equal(seenRequests.length, 1);
  assert.doesNotMatch(seenRequests[0]!.prompt, /sk-supersecret1234567890/);
  assert.match(seenRequests[0]!.prompt, /\[redacted\]/);
  assert.match(seenRequests[0]!.prompt, /loss=0\.42/);
  assert.equal(seenRequests[0]!.attachments?.length, 2);
  // Zero files written to .mlstack/ or project directory.
  assert.equal(existsSync(join(repo, '.mlstack')), false);
  assert.deepEqual(readdirSync(repo).sort(), ['.git', '.gitignore', 'eval.py', 'train.py']);

  const badCases: Array<{ label: string; attachments: unknown }> = [
    {
      label: 'too many attachments',
      attachments: Array.from({ length: 5 }, (_, i) => ({
        name: `f${i}.txt`,
        mime_type: 'text/plain',
        kind: 'text',
        content: 'hello',
      })),
    },
    {
      label: 'SVG image blocked',
      attachments: [
        { name: 'x.svg', mime_type: 'image/svg+xml', kind: 'image', content: Buffer.from('<svg/>').toString('base64') },
      ],
    },
    {
      label: 'text/html blocked',
      attachments: [{ name: 'x.html', mime_type: 'text/html', kind: 'text', content: '<b>hi</b>' }],
    },
    {
      label: 'path traversal filename',
      attachments: [{ name: '../secret.txt', mime_type: 'text/plain', kind: 'text', content: 'abc' }],
    },
    {
      label: 'spoofed PNG magic bytes',
      attachments: [
        { name: 'fake.png', mime_type: 'image/png', kind: 'image', content: Buffer.from('not-a-png').toString('base64') },
      ],
    },
    {
      label: 'oversized text attachment',
      attachments: [{ name: 'big.txt', mime_type: 'text/plain', kind: 'text', content: 'a'.repeat(256 * 1024 + 1) }],
    },
    {
      label: 'oversized total attachments',
      attachments: [
        { name: 'a.txt', mime_type: 'text/plain', kind: 'text', content: 'a'.repeat(200 * 1024) },
        { name: 'b.txt', mime_type: 'text/plain', kind: 'text', content: 'b'.repeat(200 * 1024) },
        { name: 'c.txt', mime_type: 'text/plain', kind: 'text', content: 'c'.repeat(200 * 1024) },
      ],
    },
    {
      label: 'NUL byte in text attachment',
      attachments: [{ name: 'nul.txt', mime_type: 'text/plain', kind: 'text', content: 'ok\0bad' }],
    },
  ];
  for (const c of badCases) {
    const res = await fetch(`${handle.url}/api/chat/turn`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'check', mode: 'discuss', attachments: c.attachments }),
    });
    assert.equal(res.status, 400, `expected 400 for ${c.label}, got ${res.status}`);
  }
});

test('mlstackd bin --no-browser-local suppresses HTML token injection and emits immediate --json ready line', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const launchHome = join(dir, 'home');
  mkdirSync(launchHome);
  execFileSync('git', ['init', '-b', 'main'], { cwd: launchHome, stdio: 'pipe' });
  const repo = initSampleRepo(launchHome);
  const staticDir = join(dir, 'static');
  execFileSync('mkdir', ['-p', staticDir]);
  writeFileSync(join(staticDir, 'index.html'), '<html><head><title>Desktop</title></head><body>ok</body></html>');

  const binPath = join(process.cwd(), 'dist', 'bin.js');
  const spawnCli = (extraArgs: string[], adminToken: string) => {
    const child = spawn(
      process.execPath,
      [binPath, '--port', '0', '--static-dir', staticDir, '--admin-token-stdin', '--mock-acp', '--json', ...extraArgs],
      {
        cwd: launchHome,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, HOME: launchHome, MLSTACK_PROJECT: '', XDG_STATE_HOME: join(dir, `xdg-${randomBytes(4).toString('hex')}`) },
      },
    );
    child.stdin.write(`${adminToken}\n`);
    child.stdin.end();
    return child;
  };

  const readReadyLine = async (child: ReturnType<typeof spawn>, adminToken: string) => {
    let stdout = '';
    let stderr = '';
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', chunk => {
      stderr += chunk;
    });
    const line = await new Promise<string>((resolveLine, rejectLine) => {
      const timer = setTimeout(() => {
        rejectLine(new Error(`Timed out waiting for mlstackd --json ready line. stderr=${stderr}`));
      }, 10_000);
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', chunk => {
        stdout += chunk;
        const nl = stdout.indexOf('\n');
        if (nl >= 0) {
          clearTimeout(timer);
          resolveLine(stdout.slice(0, nl).trim());
        }
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        rejectLine(new Error(`mlstackd exited early (code=${code}, signal=${signal}). stderr=${stderr}`));
      });
    });
    assert.ok(!line.includes(adminToken), 'ready JSON must NEVER include admin token');
    return JSON.parse(line) as { url: string; host: string; port: number; headless: boolean; project: string | null };
  };

  // 1. With --no-browser-local and --require-auth-for-reads: zero browser-local token in HTML, strict auth on reads.
  const adminToken = randomBytes(32).toString('hex');
  const child = spawnCli(['--project', repo, '--no-browser-local', '--require-auth-for-reads'], adminToken);
  onCleanup(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });
  const ready = await readReadyLine(child, adminToken);
  assert.equal(ready.headless, false);
  assert.equal(ready.project, repo);
  assert.ok(ready.port > 0);

  const html = await (await fetch(`${ready.url}/`)).text();
  assert.ok(!html.includes('mlstack-session-token'), 'index.html must NOT inject mlstack-session-token with --no-browser-local');
  assert.ok(!html.includes(adminToken), 'index.html must NEVER inject adminToken');

  assert.equal((await fetch(`${ready.url}/api/health`)).status, 403);
  assert.equal((await fetch(`${ready.url}/api/projects`)).status, 403);

  const authHeaders = { 'X-MLStack-Token': adminToken };
  assert.equal((await fetch(`${ready.url}/api/health`, { headers: authHeaders })).status, 200);
  const sessionRes = await fetch(`${ready.url}/api/auth/session`, { headers: authHeaders });
  assert.equal(sessionRes.status, 200);
  assert.equal(((await sessionRes.json()) as { role: string }).role, 'desktop-admin');
  assert.equal((await fetch(`${ready.url}/api/projects`, { headers: authHeaders })).status, 200);
  const dotGit = join(repo, '.git');
  renameSync(dotGit, `${dotGit}-offline`);
  try {
    assert.equal((await fetch(`${ready.url}/api/health`, { headers: authHeaders })).status, 200);
    assert.equal((await fetch(`${ready.url}/api/auth/session`, { headers: authHeaders })).status, 200);
    assert.equal((await fetch(`${ready.url}/api/health`)).status, 403);
    assert.equal((await fetch(`${ready.url}/api/status`, { headers: authHeaders })).status, 409);
  } finally {
    renameSync(`${dotGit}-offline`, dotGit);
  }

  const exitCode = await new Promise<number | null>(resolveExit => {
    child.once('exit', code => resolveExit(code));
    child.kill('SIGTERM');
  });
  assert.equal(exitCode, 0);

  // 2. Backwards compatibility: omitting --no-browser-local with --static-dir still injects browser-local (never adminToken).
  const adminToken2 = randomBytes(32).toString('hex');
  const child2 = spawnCli([], adminToken2);
  onCleanup(() => {
    if (child2.exitCode === null) child2.kill('SIGKILL');
  });
  const ready2 = await readReadyLine(child2, adminToken2);
  assert.equal(ready2.project, null);
  const adminHeaders2 = { 'X-MLStack-Token': adminToken2 };
  const registry = await (await fetch(`${ready2.url}/api/projects`, { headers: adminHeaders2 })).json();
  assert.equal(registry.launch, null);
  assert.deepEqual(registry.projects, []);
  const registration = await fetch(`${ready2.url}/api/projects`, {
    method: 'POST',
    headers: { ...adminHeaders2, 'Content-Type': 'application/json' },
    body: JSON.stringify({ root: repo, confirmed: true }),
  });
  assert.equal(registration.status, 201);
  const html2 = await (await fetch(`${ready2.url}/`)).text();
  const match = /name="mlstack-session-token" content="([^"]+)"/.exec(html2);
  assert.ok(match, 'default --static-dir mode must still inject browser-local meta token');
  assert.notEqual(match[1], adminToken2, 'injected meta token must never equal adminToken');
  const exitCode2 = await new Promise<number | null>(resolveExit => {
    child2.once('exit', code => resolveExit(code));
    child2.kill('SIGTERM');
  });
  assert.equal(exitCode2, 0);

  // 3. --parent-lifeline-fd triggers immediate clean shutdown on EOF without needing SIGTERM.
  const adminToken3 = randomBytes(32).toString('hex');
  const child3 = spawn(
    process.execPath,
    [
      binPath,
      '--project',
      repo,
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--static-dir',
      staticDir,
      '--admin-token-stdin',
      '--parent-lifeline-fd',
      '3',
      '--no-browser-local',
      '--require-auth-for-reads',
      '--mock-acp',
      '--json',
    ],
    {
      cwd: launchHome,
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { ...process.env, HOME: launchHome, MLSTACK_PROJECT: '', XDG_STATE_HOME: join(dir, `xdg-${randomBytes(4).toString('hex')}`) },
    },
  );
  child3.stdin.write(`${adminToken3}\n`);
  child3.stdin.end();
  onCleanup(() => {
    if (child3.exitCode === null) child3.kill('SIGKILL');
  });
  await readReadyLine(child3, adminToken3);
  const exitCode3 = await new Promise<number | null>((resolveExit, rejectExit) => {
    const timer = setTimeout(() => rejectExit(new Error('mlstackd did not exit on lifeline EOF')), 5000);
    child3.once('exit', code => {
      clearTimeout(timer);
      resolveExit(code);
    });
    const lifeline = child3.stdio[3];
    if (lifeline && 'end' in lifeline && typeof lifeline.end === 'function') {
      lifeline.end();
    }
  });
  assert.equal(exitCode3, 0);
});

test('GET /api/runs/:id/diff surfaces truncation metadata and supports ?full=1 retrieval', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(repo, 'train.py'), 'print(1)\n');

  const store = new Store(repo);
  let runId: string;
  const tailMarker = 'DAEMON_FULL_PATCH_TAIL_42';
  const largePatch = [
    'diff --git a/train.py b/train.py',
    '--- a/train.py',
    '+++ b/train.py',
    '@@ -1 +1,4500 @@',
    '-print(1)',
    ...Array.from({ length: 4498 }, (_, i) => `+v_${i} = "${'b'.repeat(64)}"`),
    `+# ${tailMarker}`,
    '',
  ].join('\n');
  try {
    const study = createStudy(store, 'Diff Truncation', 'Verify REST diff truncation');
    const run = propose(store, study.id, {
      name: 'large-diff',
      command: ['python3', 'train.py'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'bench', split: 'val', evaluation: 'mse' },
      timeout_seconds: 60,
    });
    runId = run.id;
    const runDir = join(repo, '.mlstack', 'runs', runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'diff.patch'), largePatch, 'utf8');
  } finally {
    store.close();
  }

  const adminToken = randomBytes(32).toString('hex');
  const handle = await createDaemonServer({
    projectRoot: repo,
    port: 0,
    adminToken,
    browserLocal: false,
    requireAuthForReads: true,
    mockAcp: true,
    publishRuntimeFile: false,
  });
  onCleanup(async () => {
    await handle.close();
  });

  const headers = { 'X-MLStack-Token': adminToken };
  const previewRes = await fetch(`${handle.url}/api/runs/${runId}/diff`, { headers });
  assert.equal(previewRes.status, 200);
  const preview = (await previewRes.json()) as {
    patch: string;
    patch_truncated: boolean;
    patch_bytes: number;
    patch_returned_bytes: number;
  };
  assert.equal(preview.patch_truncated, true);
  assert.equal(preview.patch_bytes, Buffer.byteLength(largePatch, 'utf8'));
  assert.equal(preview.patch_returned_bytes, 256 * 1024);
  assert.ok(preview.patch.startsWith('diff --git a/train.py b/train.py'));
  assert.equal(preview.patch.includes(tailMarker), false);

  const fullRes = await fetch(`${handle.url}/api/runs/${runId}/diff?full=1`, { headers });
  assert.equal(fullRes.status, 200);
  const full = (await fullRes.json()) as {
    patch: string;
    patch_truncated: boolean;
    patch_bytes: number;
    patch_returned_bytes: number;
  };
  assert.equal(full.patch_truncated, false);
  assert.equal(full.patch_bytes, Buffer.byteLength(largePatch, 'utf8'));
  assert.equal(full.patch_returned_bytes, Buffer.byteLength(largePatch, 'utf8'));
  assert.ok(full.patch.includes(tailMarker));
});

test('Phase 3: daemon report-evidence, report-html (JSON-only), and report-save validate inputs and enforce scopes', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(repo, 'train.py'), 'print(1)\n');
  const store = new Store(repo);
  let studyId = '';
  try {
    studyId = createStudy(store, 'Daemon Report Study', 'Verify daemon report endpoints').id;
  } finally {
    store.close();
  }

  const adminToken = randomBytes(32).toString('hex');
  const handle = await createDaemonServer({
    projectRoot: repo,
    port: 0,
    adminToken,
    browserLocal: false,
    requireAuthForReads: true,
    mockAcp: true,
    publishRuntimeFile: false,
  });
  onCleanup(async () => {
    await handle.close();
  });

  const remote = handle.issueRemoteMonitorToken();
  const adminHeaders = { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' };
  const remoteHeaders = { 'X-MLStack-Token': remote.token, 'Content-Type': 'application/json' };

  // 1. report-evidence validates sections and max_points strictly
  const badSec = await fetch(`${handle.url}/api/studies/${studyId}/report-evidence?sections=,,,`, { headers: adminHeaders });
  assert.equal(badSec.status, 400);
  const badMax = await fetch(`${handle.url}/api/studies/${studyId}/report-evidence?max_points=abc`, { headers: adminHeaders });
  assert.equal(badMax.status, 400);
  const lowMax = await fetch(`${handle.url}/api/studies/${studyId}/report-evidence?max_points=5`, { headers: adminHeaders });
  assert.equal(lowMax.status, 400);
  const okEv = await fetch(`${handle.url}/api/studies/${studyId}/report-evidence?sections=summary,compute&max_points=60`, { headers: adminHeaders });
  assert.equal(okEv.status, 200);
  const evJson = (await okEv.json()) as { study_id: string; evidence_digest: string; sections_included: string[] };
  assert.equal(evJson.study_id, studyId);
  assert.equal(evJson.evidence_digest.length, 64);
  assert.deepEqual(evJson.sections_included, ['summary', 'compute']);

  // 2. report-html returns application/json (never raw text/html) and matches evidence_digest
  const htmlRes = await fetch(`${handle.url}/api/studies/${studyId}/report-html`, { headers: remoteHeaders });
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type') ?? '', /application\/json/i);
  const htmlJson = (await htmlRes.json()) as { study_id: string; html: string; evidence_digest: string; saved_reports: unknown[] };
  assert.equal(htmlJson.study_id, studyId);
  assert.equal(htmlJson.evidence_digest, evJson.evidence_digest);
  assert.match(htmlJson.html, /<!doctype html>/i);
  assert.doesNotMatch(htmlJson.html, /<script\b/i);

  // 3. report-save enforces write scope (remote-monitor -> 403), validates name strictly (400), and saves cleanly (201)
  const forbiddenSave = await fetch(`${handle.url}/api/studies/${studyId}/report-save`, {
    method: 'POST',
    headers: remoteHeaders,
    body: JSON.stringify({ name: 'snap1' }),
  });
  assert.equal(forbiddenSave.status, 403);

  for (const badBody of [{ name: 123 }, { name: '   ' }, { name: '../escape' }]) {
    const badSave = await fetch(`${handle.url}/api/studies/${studyId}/report-save`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify(badBody),
    });
    assert.equal(badSave.status, 400);
  }

  const okSave = await fetch(`${handle.url}/api/studies/${studyId}/report-save`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ name: 'milestone_1' }),
  });
  assert.equal(okSave.status, 201);
  const saveJson = (await okSave.json()) as {
    study_id: string;
    name: string;
    evidence_digest: string;
    saved_reports: Array<{ file_name: string; relative_path: string }>;
  };
  assert.equal(saveJson.name, 'milestone_1');
  assert.equal(saveJson.evidence_digest, evJson.evidence_digest);
  assert.equal('out_path' in saveJson, false, 'must not expose absolute host path');
  assert.equal(saveJson.saved_reports.length, 1);
  assert.ok(saveJson.saved_reports[0]!.file_name.endsWith('-milestone_1.html'));

  // R1: Read-only POST /api/studies/:id/runs/preview works with read scope (remote-monitor) and never mutates ledger.
  const previewRes = await fetch(`${handle.url}/api/studies/${studyId}/runs/preview`, {
    method: 'POST',
    headers: { 'X-MLStack-Token': remote.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      proposal: {
        name: 'daemon-preview-bad',
        purpose: 'exploration',
        seed: 42,
        args: ['--width-mult', '2.0'],
      },
    }),
  });
  assert.equal(previewRes.status, 200);
  const previewJson = (await previewRes.json()) as {
    preview: {
      eligible: boolean;
      source_changes: { workspace_dir: string };
      errors: Array<{ code: string; field?: string }>;
      corrections: string[];
    };
  };
  assert.equal(previewJson.preview.eligible, false);
  assert.equal(previewJson.preview.source_changes.workspace_dir, '.', 'must not expose absolute host workspace_dir to remote-monitor');
  assert.ok(previewJson.preview.errors.some(e => e.code === 'unsupported_execution_field' && e.field === 'args'));
  assert.ok(previewJson.preview.corrections.length > 0);
});

test('activity projection exposes dispatch IDs and retry counters without private attempt or worktree data', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const root = join(dir, 'activity');
  mkdirSync(root);
  const store = new Store(root);
  const study = createStudy(store, 'Activity', 'Activity projection');
  const privateFields = { worktree_dir: '/private/path', provider: 'private-agent', grant_id: 'private-grant' };
  store.event('auto_mode.attempt', study.id, { ...privateFields, phase: 'backoff', retry_count: 1, retry_limit: 2 });
  store.event('auto_mode.job_dispatched', study.id, { ...privateFields, run_id: 'run-01234567-89a' });
  store.event('auto_mode.turn_started', study.id, { ...privateFields, max_proposed_runs: 2 });
  store.close();
  const daemon = await createDaemonServer({ projectRoot: root, port: 0, mockAcp: true });
  onCleanup(() => daemon.close());
  const response = await fetch(daemon.url + '/api/events?aggregate=' + study.id, {
    headers: { 'X-MLStack-Token': daemon.coordinatorToken },
  });
  assert.equal(response.status, 200);
  const { events } = await response.json() as { events: { type: string; payload: unknown }[] };
  assert.deepEqual(events.filter(e => e.type.startsWith('auto_mode.')).map(e => e.payload), [
    { phase: 'backoff', retry_count: 1, retry_limit: 2 }, { run_id: 'run-01234567-89a' }, { max_proposed_runs: 2 },
  ]);
});

test('run list preserves validation zeros and excludes protected scores from summary fallbacks', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initSampleRepo(dir);
  const store = new Store(repo);
  const study = createStudy(store, 'Inspection', 'Separate evaluation roles');
  try {
    for (const [name, split, role, value] of [
      ['baseline', 'val', 'validation', 0],
      ['explicit', 'private', 'test', 0.9345],
      ['named', 'holdout', 'validation', 0.9876],
    ] as const) {
      importExternalRun(store, study.id, {
        schema_version: 1, name, evidence_provenance: 'imported', metric: 'acc', direction: 'maximize',
        protocol: { dataset: 'd', split, evaluation: 'accuracy' }, split_role: role,
        metrics: [{ name: 'acc', step: 1, value }],
      });
    }
  } finally {
    store.close();
  }
  const handle = await createDaemonServer({ projectRoot: repo, port: 0, mockAcp: true, browserLocal: true });
  onCleanup(() => handle.close());
  const headers = { 'X-MLStack-Token': handle.token, Origin: handle.url, 'Sec-Fetch-Site': 'same-origin' };
  const { launch } = await (await fetch(handle.url + '/api/projects', { headers })).json() as { launch: string };
  const overview = await fetch(`${handle.url}/api/projects/${launch}/overview`, { headers });
  assert.equal(overview.status, 200);
  const { studies } = await overview.json() as { studies: { protocol_epoch: number; baseline_blocked: string | null }[] };
  assert.equal(studies[0]?.protocol_epoch, 1);
  assert.equal(studies[0]?.baseline_blocked, null);
  const response = await fetch(`${handle.url}/api/runs?study=${study.id}`);
  assert.equal(response.status, 200);
  const { runs } = await response.json() as { runs: {
    name: string; final_metric: unknown; final_value: number | null; split_role: string;
  }[] };
  assert.equal(runs.length, 3);
  assert.equal(runs.find(run => run.name === 'baseline')?.final_value, 0);
  for (const run of runs.filter(run => run.name !== 'baseline')) {
    assert.equal(run.final_metric, null);
    assert.equal(run.final_value, null);
    assert.equal(run.split_role, run.name === 'explicit' ? 'test' : 'holdout');
  }
});
