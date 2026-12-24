import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStudy, propose, Store } from '@mlstack/engine';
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

  // Fail closed when serve status returns malformed JSON or non-root handlers (P1 #4)
  const badStatusManager = manageTailscaleServe({
    httpsPort: 443,
    runner: async args => {
      if (args[0] === 'status') {
        return { ok: true, stdout: JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'mlbox.tail1234.ts.net.' } }), stderr: '', exitCode: 0 };
      }
      return { ok: true, stdout: '{not-valid-json', stderr: '', exitCode: 0 };
    },
  });
  await assert.rejects(() => badStatusManager.start(4173), /malformed status JSON/i);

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
  writeFileSync(join(projectRoot, 'train.py'), 'print("hello")\n', 'utf8');
  const store = new Store(projectRoot);
  let studyId: string;
  try {
    opInit(store);
    const study = createStudy(store, 'Overnight GPU Study', 'Mobile supervision test');
    studyId = study.id;
    propose(store, studyId, {
      name: 'sensitive-cmd-run',
      command: ['python3', 'train.py', '--secret-arg', 'RAW_CMD_ARG_LEAK_CHECK'],
      source_files: ['train.py'],
      metric: 'val_loss',
      direction: 'minimize',
      timeout_seconds: 60,
      protocol: { dataset: 'bench', split: 'val', evaluation: 'mse' },
    });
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
  // First verify P0 #2: daemon with browserLocal: true MUST refuse Tailscale Serve (409)
  // and reject browser-local tokens carrying reverse-proxy headers.
  const unsafeDaemon = await createDaemonServer({
    projectRoot,
    port: 0,
    adminToken,
    browserLocal: true,
    requireAuthForReads: false,
    mockAcp: true,
    publishRuntimeFile: false,
    tailscaleRunner,
  });
  try {
    const refusedTs = await fetch(`${unsafeDaemon.url}/api/remote/tailscale/start`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(refusedTs.status, 409);

    const proxiedBrowser = await fetch(`${unsafeDaemon.url}/api/auth/session`, {
      headers: { 'X-MLStack-Token': unsafeDaemon.token, 'X-Forwarded-For': '100.64.0.9' },
    });
    assert.equal(proxiedBrowser.status, 403);
  } finally {
    await unsafeDaemon.close();
  }

  // Standard Desktop configuration: browserLocal: false + requireAuthForReads: true
  const daemon = await createDaemonServer({
    projectRoot,
    port: 0,
    adminToken,
    browserLocal: false,
    requireAuthForReads: true,
    mockAcp: true,
    publishRuntimeFile: false,
    tailscaleRunner,
    pairingTtlMs: 60_000,
    remoteSessionTtlMs: 60_000,
  });

  try {
    // 1. coordinator CANNOT start Tailscale Serve or issue pairing QR codes (403)
    const coordTs = await fetch(`${daemon.url}/api/remote/tailscale/start`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': daemon.coordinatorToken, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(coordTs.status, 403);

    const coordPair = await fetch(`${daemon.url}/api/remote/pairing`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': daemon.coordinatorToken, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(coordPair.status, 403);

    // P2 #2: Loopback-only daemon refuses QR pairing until Tailscale Serve or LAN bind is active (409)
    const loopbackPair = await fetch(`${daemon.url}/api/remote/pairing`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(loopbackPair.status, 409);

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
    const phoneRegistry = await fetch(daemon.url + '/api/projects', { headers: { Cookie: cookiePair } });
    assert.equal(phoneRegistry.status, 200);
    const registry = await phoneRegistry.json() as { session_role: string; acp_mode: string };
    assert.equal(registry.session_role, 'remote-monitor');
    assert.equal(registry.acp_mode, 'mock');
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

    // 5b. REST /api/events history MUST sanitize payloads using the same allowlist as SSE
    const eventsRes = await fetch(`${daemon.url}/api/events?limit=50`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(eventsRes.status, 200);
    const eventsText = await eventsRes.text();
    assert.equal(eventsText.includes('RAW_CMD_ARG_LEAK_CHECK'), false, 'REST /api/events must not expose raw command args');
    assert.equal(eventsText.includes('source_digest'), false, 'REST /api/events must not expose raw provenance');
    const eventsJson = JSON.parse(eventsText) as {
      count: number;
      events: Array<{ type: string; payload: Record<string, unknown> }>;
    };
    const proposedEv = eventsJson.events.find(e => e.type === 'run.proposed');
    assert.ok(proposedEv, 'expected run.proposed event in history');
    assert.equal('spec' in proposedEv.payload, false);
    assert.equal('provenance' in proposedEv.payload, false);
    assert.equal(proposedEv.payload.status, 'proposed');
    const pausedEv = eventsJson.events.find(e => e.type === 'study.status_changed' && e.payload.status === 'paused');
    assert.ok(pausedEv, 'expected study.status_changed (paused) event in history');
    assert.equal(pausedEv.payload.reason, 'Check GPU temps from phone');
    const steeredEv = eventsJson.events.find(e => e.type === 'study.steered');
    assert.ok(steeredEv, 'expected study.steered event in history');
    assert.equal(steeredEv.payload.note, 'Lower learning rate to 1e-4');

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

    // 7. Cross-site CSRF header AND missing-both-CSRF-headers on cookie mutation MUST fail closed (403)
    const crossSite = await fetch(`${daemon.url}/api/studies/${studyId}/pause`, {
      method: 'POST',
      headers: { Cookie: cookiePair, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ reason: 'CSRF attempt' }),
    });
    assert.equal(crossSite.status, 403);

    const missingCsrf = await fetch(`${daemon.url}/api/studies/${studyId}/pause`, {
      method: 'POST',
      headers: { Cookie: cookiePair, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Missing Origin and Sec-Fetch-Site' }),
    });
    assert.equal(missingCsrf.status, 403);

    // 8. Active remote-monitor SSE stream is immediately terminated when Desktop revokes sessions (P1 #5)
    const sseController = new AbortController();
    const sseRes = await fetch(`${daemon.url}/api/events/stream`, {
      headers: { Cookie: cookiePair },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);

    // Desktop revokes all phone sessions -> cookie immediately rejected (403) & SSE ends promptly
    const revokeRes = await fetch(`${daemon.url}/api/remote/sessions/revoke`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(revokeRes.status, 200);
    const revoked = (await revokeRes.json()) as { revoked_sessions: number };
    assert.equal(revoked.revoked_sessions, 1);

    const sseEnd = await Promise.race([
      reader.read(),
      new Promise<{ done: boolean }>(resolve => setTimeout(() => resolve({ done: false }), 1500)),
    ]);
    assert.equal(sseEnd.done, true, 'Revoked remote-monitor SSE stream must close immediately');
    sseController.abort();

    const afterRevoke = await fetch(`${daemon.url}/api/studies/${studyId}/pause`, {
      method: 'POST',
      headers: { Cookie: cookiePair, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ reason: 'Should fail after revoke' }),
    });
    assert.equal(afterRevoke.status, 403);

    // 9. Server-side remote session TTL expiry rejects expired credentials (P1 #5)
    const shortDaemon = await createDaemonServer({
      projectRoot,
      port: 0,
      adminToken,
      browserLocal: false,
      requireAuthForReads: true,
      mockAcp: true,
      publishRuntimeFile: false,
      tailscaleRunner,
      remoteSessionTtlMs: 1000,
    });
    try {
      await fetch(`${shortDaemon.url}/api/remote/tailscale/start`, {
        method: 'POST',
        headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
        body: '{}',
      });
      const p2 = await fetch(`${shortDaemon.url}/api/remote/pairing`, {
        method: 'POST',
        headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
        body: '{}',
      });
      const code2 = ((await p2.json()) as { code: string }).code;
      const r2 = await fetch(`${shortDaemon.url}/api/remote/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code2 }),
      });
      const cookie2 = (r2.headers.get('set-cookie') ?? '').split(';', 1)[0]!;
      await new Promise(resolve => setTimeout(resolve, 1100));
      const expired = await fetch(`${shortDaemon.url}/api/auth/session`, {
        headers: { Cookie: cookie2 },
      });
      assert.equal(expired.status, 403, 'Expired remote-monitor cookie must be rejected server-side');
    } finally {
      await shortDaemon.close();
    }
  } finally {
    await daemon.close();
    if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevStateHome;
    rmSync(work, { recursive: true, force: true });
  }
});
