import './workbench-state.js';
import { createDaemonServer, streamAutoModeTurn, type SafeUiTurnEvent } from '@mlstack/daemon';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runMlctl } from '@mlstack/cli';
import { createWorkbenchServer } from '../apps/workbench/server/index.js';

test('workbench rejects non-loopback binds at both entry points before listening', async () => {
  let launches = 0;
  for (const host of ['0.0.0.0', '::', '::ffff:127.0.0.1', '192.0.2.1', 'example.org', '', '[::1]x']) {
    await assert.rejects(createWorkbenchServer({ projectRoot: tmpdir(), port: 0, mockAcp: true, host }), /loopback/);
    await assert.rejects(createDaemonServer({ projectRoot: tmpdir(), port: 0, mockAcp: true, host }), /loopback/);
    await assert.rejects(runMlctl(['ui', '--host', host], {
      extensions: { launchWorkbenchUi: async () => { launches++; } },
    }), /loopback/);
  }
  assert.equal(launches, 0);
});

// Use raw HTTP to exercise duplicate headers and bypass client Host normalization.
async function status(port: number, headers: string[]): Promise<number> {
  const socket = connect(port, '127.0.0.1');
  socket.end(['GET /api/health HTTP/1.0', ...headers, 'Connection: close', '', ''].join('\r\n'));
  let response = '';
  for await (const chunk of socket) response += chunk;
  return Number(response.split(' ')[1]);
}

test('workbench checks exact loopback authorities and publishes valid IPv6 URLs', async t => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'workbench-bind-'));
  let ui: Awaited<ReturnType<typeof createWorkbenchServer>> | undefined;
  let v6: Awaited<ReturnType<typeof createWorkbenchServer>> | undefined;
  t.after(async () => {
    let firstError: unknown;
    for (const server of [v6, ui]) {
      if (!server) continue;
      try {
        await server.close();
      } catch (err) {
        if (firstError === undefined) firstError = err;
      }
    }
    try {
      rmSync(projectRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (err) {
      if (firstError === undefined) firstError = err;
    }
    if (firstError !== undefined) throw firstError;
  });
  ui = await createWorkbenchServer({ projectRoot, port: 0, mockAcp: true, host: 'localhost' });
  assert.equal(ui.host, '127.0.0.1');
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.equal(await status(ui.port, [`Host: ${host}:${ui.port}`]), 200);
  }
  for (const headers of [
    [], ['Host: localhost', 'Host: evil.test'], ['Host: [::1].evil.test'],
    ['Host: [::1]:1:2'], ['Host: localhost:abc'], ['Host: localhost:99999'], ['Host: localhost:'],
  ]) {
    assert.ok([400, 403].includes(await status(ui.port, headers)), headers.join(', '));
  }
  v6 = await createWorkbenchServer({ projectRoot, port: 0, mockAcp: true, host: '::1' });
  assert.equal(v6.url, `http://[::1]:${v6.port}`);
  assert.equal((await fetch(v6.url + '/api/health')).status, 200);
});

test('autonomous streams redact credentials at every chunk boundary and isolate concurrent turns', async () => {
  const message = (text: string) => ({ type: 'message' as const, timestamp: '', text });
  const complete = { summary: '', status: 'completed' as const, transcriptRef: null };
  const chunks = ['token=fakevalue', 'Bearer fakevalue', 'api_key: fakevalue', 'ghp_123456789012345'];
  for (const credential of chunks) {
    await Promise.all(Array.from({ length: credential.length + 1 }, async (_, i) => {
      const events: SafeUiTurnEvent[] = [];
      await streamAutoModeTurn(async emit => {
        emit(message(`study-${i} ` + credential.slice(0, i)));
        await Promise.resolve();
        emit(message(credential.slice(i)));
        return complete;
      }, event => events.push(event));
      assert.equal(events.map(e => e.type === 'message' ? e.text : '').join(''), `study-${i} [redacted]`);
    }));
  }

  const emitted: string[] = [];
  const publish = (event: SafeUiTurnEvent) => { if (event.type === 'message') emitted.push(event.text); };
  for (const status of ['failed', 'timeout', 'cancelled', 'throw'] as const) {
    const abort = new AbortController();
    let late!: () => void;
    const turn = streamAutoModeTurn(async emit => {
      emit(message('pending'));
      late = () => emit(message('late '));
      if (status === 'throw') throw new Error('adapter error');
      if (status === 'cancelled') {
        abort.abort();
        late();
      }
      return { ...complete, status };
    }, publish, abort.signal);
    if (status === 'throw') await assert.rejects(turn, /adapter error/);
    else await turn;
    late();
  }
  await streamAutoModeTurn(async emit => {
    emit(message('next'));
    return complete;
  }, publish);
  assert.deepEqual(emitted, ['next']);
});
