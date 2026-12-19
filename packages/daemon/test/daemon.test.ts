import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  approveAutonomousStudy,
  createAutonomousStudy,
  importExternalRun,
  proposeStudyUnlock,
  Store,
} from '@mlstack/engine';
import {
  acceptsPrivateNetworkConnection,
  createDaemonServer,
  isAllowedHostHeader,
  isLoopbackAddress,
  isPrivateIpAddress,
  readSecretFromFd,
} from '@mlstack/daemon';

function withIsolatedState(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-daemon-test-'));
  const prev = process.env.XDG_STATE_HOME;
  const stateHome = join(dir, 'xdg-state');
  process.env.XDG_STATE_HOME = stateHome;
  t.after(() => {
    if (prev === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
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
  const dir = withIsolatedState(t);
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
  const dir = withIsolatedState(t);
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
  t.after(() => handle.close());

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
  const okSession = (await okSameOrigin.json()) as { role: string; auth_version: number };
  assert.equal(okSession.role, 'browser-local');
  assert.equal(okSession.auth_version, 1);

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

  const forbiddenForRemote: Array<[string, object]> = [
    [`/api/studies/${draftStudy.id}/approve/prepare`, {}],
    [`/api/studies/${draftStudy.id}/approve`, { confirmed: true }],
    [`/api/studies/${unlockStudy.id}/approve-unlock/prepare`, {}],
    [`/api/studies/${unlockStudy.id}/approve-unlock`, { confirmed: true }],
    [`/api/studies/${unlockStudy.id}/reject-unlock`, { confirmed: true }],
    [`/api/studies/${unlockStudy.id}/apply/prepare`, { run_id: imported.id }],
    [`/api/studies/${unlockStudy.id}/apply`, { confirmed: true, run_id: imported.id }],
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

  // 5. coordinator token cannot approve, unlock, or apply either.
  const coordHeaders = {
    'Content-Type': 'application/json',
    'X-MLStack-Token': handle.coordinatorToken,
  };
  for (const [path, body] of [
    [`/api/studies/${draftStudy.id}/approve/prepare`, {}],
    [`/api/studies/${unlockStudy.id}/approve-unlock/prepare`, {}],
    [`/api/studies/${unlockStudy.id}/apply/prepare`, { run_id: imported.id }],
  ] as const) {
    const res = await fetch(`${handle.url}${path}`, {
      method: 'POST',
      headers: coordHeaders,
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 403, `coordinator MUST receive 403 on ${path}`);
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
  t.after(() => headless.close());
  assert.equal(headless.headless, true);
  assert.equal((await fetch(`${headless.url}/`)).status, 404);
  assert.equal((await fetch(`${headless.url}/api/health`)).status, 200);
});
