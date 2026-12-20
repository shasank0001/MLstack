import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStudy, Store } from '@mlstack/engine';
import { opInit } from '@mlstack/cli';
import {
  createDaemonServer,
  encodeQrMatrix,
  manageTailscaleServe,
  renderQrSvg,
  type TailscaleRunner,
} from '@mlstack/daemon';

test('QR encoder produces valid matrix and SVG for pairing URLs', () => {
  const url = 'https://gpu-box.tail9a8b.ts.net/pair?code=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
  const matrix = encodeQrMatrix(url);
  assert.ok(matrix.size >= 29 && matrix.size <= 57);
  assert.equal(matrix.modules.length, matrix.size);
  const svg = renderQrSvg(url);
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('</svg>'));
  assert.ok(svg.includes('<path d="M'));
});

test('TailscaleServeManager checks ownership, repairs dropped routes, and cleans up owned routes only', async () => {
  const calls: string[][] = [];
  let serveConfig: Record<string, unknown> = {};

  const runner: TailscaleRunner = async args => {
    calls.push(args);
    if (args[0] === 'status' && args[1] === '--json') {
      return {
        ok: true,
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: { DNSName: 'mlbox.tail1234.ts.net.' },
        }),
        stderr: '',
        exitCode: 0,
      };
    }
    if (args[0] === 'serve' && args[1] === 'status' && args[2] === '--json') {
      return { ok: true, stdout: JSON.stringify(serveConfig), stderr: '', exitCode: 0 };
    }
    if (args[0] === 'serve' && args[1] === '--bg') {
      serveConfig = {
        Web: {
          'mlbox.tail1234.ts.net:443': {
            Handlers: { '/': { Proxy: args[3] } },
          },
        },
      };
      return { ok: true, stdout: '', stderr: '', exitCode: 0 };
    }
    if (args[0] === 'serve' && args[2] === 'off') {
      serveConfig = {};
      return { ok: true, stdout: '', stderr: '', exitCode: 0 };
    }
    return { ok: false, stdout: '', stderr: 'unexpected args', exitCode: 1 };
  };

  // Refuse to clobber another service already bound to port 443
  serveConfig = {
    Web: { 'mlbox.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:9999' } } } },
  };
  const manager = manageTailscaleServe({ runner, httpsPort: 443 });
  await assert.rejects(() => manager.start(4173), /another local service/i);

  // Clear unrelated service and start cleanly
  serveConfig = {};
  const started = await manager.start(4173);
  assert.equal(started.running, true);
  assert.equal(started.dns_host, 'mlbox.tail1234.ts.net');
  assert.equal(started.https_url, 'https://mlbox.tail1234.ts.net');
  assert.equal(started.owned_by_mlstack, true);

  // Simulate dropped route and verify checkAndRepair restores it
  serveConfig = {};
  await manager.checkAndRepair();
  assert.ok(
    calls.filter(c => c[0] === 'serve' && c[1] === '--bg' && c[3] === 'http://127.0.0.1:4173').length === 2,
    'checkAndRepair should re-apply dropped owned route',
  );

  const stopped = await manager.stop();
  assert.equal(stopped.running, false);
  assert.equal(stopped.owned_by_mlstack, false);
  assert.ok(calls.some(c => c[0] === 'serve' && c[1] === '--https=443' && c[2] === 'off'));
});

test('QR pairing enforces desktop-admin issuance, single-use redemption, and strict remote-monitor cookie scopes', async () => {
  const work = mkdtempSync(join(tmpdir(), 'mlstack-remote-test-'));
  const prevStateHome = process.env.XDG_STATE_HOME;
  const stateHome = join(work, 'xdg-state');
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  process.env.XDG_STATE_HOME = stateHome;

  const projectRoot = join(work, 'repo');
  mkdirSync(projectRoot, { recursive: true });
  const store = new Store(projectRoot);
  let studyId: string;
  try {
    opInit(store);
    const study = createStudy(store, 'Overnight GPU Study', 'Mobile supervision test');
    studyId = study.id;
  } finally {
    store.close();
  }

  let serveActive = false;
  const tailscaleRunner: TailscaleRunner = async args => {
    if (args[0] === 'status' && args[1] === '--json') {
      return {
        ok: true,
        stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'rig.tail42.ts.net.' } }),
        stderr: '',
        exitCode: 0,
      };
    }
    if (args[0] === 'serve' && args[1] === 'status') {
      return {
        ok: true,
        stdout: serveActive
          ? JSON.stringify({ Web: { 'rig.tail42.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${daemon.port}` } } } } })
          : '{}',
        stderr: '',
        exitCode: 0,
      };
    }
    if (args[0] === 'serve' && args[1] === '--bg') {
      serveActive = true;
      return { ok: true, stdout: '', stderr: '', exitCode: 0 };
    }
    if (args[0] === 'serve' && args[2] === 'off') {
      serveActive = false;
      return { ok: true, stdout: '', stderr: '', exitCode: 0 };
    }
    return { ok: false, stdout: '', stderr: 'bad cmd', exitCode: 1 };
  };

  const adminToken = 'd'.repeat(40);
  const daemon = await createDaemonServer({
    projectRoot,
    port: 0,
    adminToken,
    browserLocal: true,
    mockAcp: true,
    publishRuntimeFile: false,
    tailscaleRunner,
    pairingTtlMs: 60_000,
  });

  try {
    // 1. browser-local and coordinator CANNOT start Tailscale Serve or issue pairing QR codes (403)
    const browserTs = await fetch(`${daemon.url}/api/remote/tailscale/start`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': daemon.token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(browserTs.status, 403);

    const browserPair = await fetch(`${daemon.url}/api/remote/pairing`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': daemon.token, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(browserPair.status, 403);

    const coordPair = await fetch(`${daemon.url}/api/remote/pairing`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': daemon.coordinatorToken, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(coordPair.status, 403);

    // 2. desktop-admin starts Tailscale Serve and generates a single-use QR pairing grant
    const tsStart = await fetch(`${daemon.url}/api/remote/tailscale/start`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(tsStart.status, 200);
    const tsData = (await tsStart.json()) as { tailscale: { running: boolean; https_url: string } };
    assert.equal(tsData.tailscale.running, true);
    assert.equal(tsData.tailscale.https_url, 'https://rig.tail42.ts.net');

    const pairRes = await fetch(`${daemon.url}/api/remote/pairing`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(pairRes.status, 201);
    const pairedGrant = (await pairRes.json()) as {
      pairing_url: string;
      code: string;
      qr_svg: string;
      scopes: string[];
    };
    assert.ok(pairedGrant.pairing_url.startsWith('https://rig.tail42.ts.net/pair?code='));
    assert.ok(pairedGrant.qr_svg.includes('<svg'));
    assert.deepEqual(pairedGrant.scopes, ['read', 'pause', 'steer', 'resume', 'stop']);

    // 3. GET /pair serves safe redemption page without leaking any secret tokens
    const pairPage = await fetch(`${daemon.url}/pair?code=${encodeURIComponent(pairedGrant.code)}`);
    assert.equal(pairPage.status, 200);
    const html = await pairPage.text();
    assert.ok(html.includes('/api/remote/pair/redeem'));
    assert.equal(html.includes(adminToken), false);

    // 4. Phone redeems single-use code -> receives port-scoped HttpOnly; SameSite=Lax; Secure cookie
    const redeem1 = await fetch(`${daemon.url}/api/remote/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairedGrant.code }),
    });
    assert.equal(redeem1.status, 200);
    const setCookie = redeem1.headers.get('set-cookie') ?? '';
    assert.ok(setCookie.startsWith(`mlstack_remote_${daemon.port}=`));
    assert.ok(/HttpOnly/i.test(setCookie));
    assert.ok(/SameSite=Lax/i.test(setCookie));
    assert.ok(/Secure/i.test(setCookie));
    const cookiePair = setCookie.split(';', 1)[0]!;

    // Replay of the exact same single-use pairing code MUST fail closed (403)
    const redeemReplay = await fetch(`${daemon.url}/api/remote/pair/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairedGrant.code }),
    });
    assert.equal(redeemReplay.status, 403);

    // 5. Paired phone cookie CAN read, pause, steer, resume
    const phoneSession = await fetch(`${daemon.url}/api/auth/session`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(phoneSession.status, 200);
    const sessionInfo = (await phoneSession.json()) as { role: string; scopes: string[] };
    assert.equal(sessionInfo.role, 'remote-monitor');
    assert.deepEqual(sessionInfo.scopes, ['read', 'pause', 'steer', 'resume', 'stop']);

    const pauseRes = await fetch(`${daemon.url}/api/studies/${studyId}/pause`, {
      method: 'POST',
      headers: { Cookie: cookiePair, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ reason: 'Check GPU temps from phone' }),
    });
    assert.equal(pauseRes.status, 200);

    const steerRes = await fetch(`${daemon.url}/api/studies/${studyId}/steer`, {
      method: 'POST',
      headers: { Cookie: cookiePair, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ note: 'Lower learning rate to 1e-4', by: 'phone' }),
    });
    assert.equal(steerRes.status, 200);

    const resumeRes = await fetch(`${daemon.url}/api/studies/${studyId}/resume`, {
      method: 'POST',
      headers: { Cookie: cookiePair, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ reason: 'Resuming from phone' }),
    });
    assert.equal(resumeRes.status, 200);

    // 6. Paired phone cookie MUST receive HTTP 403 on approve, unlock, apply, chat, auto-mode/start, pairing
    for (const [path, payload] of [
      [`/api/studies/${studyId}/approve/prepare`, {}],
      [`/api/studies/${studyId}/approve`, { confirmed: true }],
      [`/api/studies/${studyId}/approve-unlock/prepare`, {}],
      [`/api/studies/${studyId}/apply/prepare`, { run_id: 'r1' }],
      [`/api/studies/${studyId}/apply`, { confirmed: true }],
      [`/api/studies/${studyId}/auto-mode/start`, {}],
      ['/api/chat/turn', { prompt: 'hello', mode: 'discuss' }],
      ['/api/remote/pairing', {}],
    ] as const) {
      const blocked = await fetch(`${daemon.url}${path}`, {
        method: 'POST',
        headers: { Cookie: cookiePair, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
        body: JSON.stringify(payload),
      });
      assert.equal(blocked.status, 403, `Paired phone cookie must get 403 on ${path}`);
    }

    // 7. Cross-site CSRF header on cookie session MUST fail closed (403)
    const crossSite = await fetch(`${daemon.url}/api/studies/${studyId}/pause`, {
      method: 'POST',
      headers: { Cookie: cookiePair, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ reason: 'CSRF attempt' }),
    });
    assert.equal(crossSite.status, 403);

    // 8. Desktop revokes all phone sessions -> cookie immediately rejected (403)
    const revokeRes = await fetch(`${daemon.url}/api/remote/sessions/revoke`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(revokeRes.status, 200);
    const revoked = (await revokeRes.json()) as { revoked_sessions: number };
    assert.equal(revoked.revoked_sessions, 1);

    const afterRevoke = await fetch(`${daemon.url}/api/studies/${studyId}/pause`, {
      method: 'POST',
      headers: { Cookie: cookiePair, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Should fail after revoke' }),
    });
    assert.equal(afterRevoke.status, 403);
  } finally {
    await daemon.close();
    if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevStateHome;
    rmSync(work, { recursive: true, force: true });
  }
});
