import './workbench-state.js';
import { pickPermissionOptionId } from '../integrations/agents/antigravity/permissions.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWorkbenchServer } from '../apps/workbench/server/index.js';
import { createUiEventStream, sanitizeInteractiveTurnResult, streamAutoModeTurn } from '@mlstack/daemon';
import {
  acceptScopedChatSseEvent, beginScopedChatTurn, createScopedChatState, finishScopedChatTurn,
  setScopedChatDraft, studyScopeKey,
} from '../apps/workbench/src/state.js';

const timestamp = '2026-12-16T00:00:00Z';
const user = { role: 'user', mode: 'discuss', id: 'u', timestamp, text: 'hello' } as const;

test('reconnect ignores replay and gaps, preserves repeated chunks and reconciles the origin once', () => {
  const a = studyScopeKey('A');
  const b = studyScopeKey('B');
  assert.notEqual(studyScopeKey('__onboarding__'), studyScopeKey(null));
  let state = beginScopedChatTurn(createScopedChatState(), a, 'turn', user);
  state = setScopedChatDraft(state, b, 'keep this');
  const push = (sequence: number, study_id = 'A', client_id = 'tab') => {
    state = acceptScopedChatSseEvent(state, {
      sequence, source: 'chat', study_id, client_id, turn_id: 'turn',
      event: { type: 'message', text: 'ha', timestamp },
    }, 'tab');
  };
  push(1, 'B');
  push(1, 'A', 'other');
  assert.equal(state.liveEventsByScope[a]?.length, 0);
  for (let i = 1; i <= 21; i++) push(i);
  push(21);
  push(23);
  assert.equal(state.liveEventsByScope[a]?.length, 21);
  const final = { ...user, id: 'a-turn', role: 'assistant' as const, text: 'ha'.repeat(23) };
  state = finishScopedChatTurn(state, a, 'turn', final);
  push(22);
  assert.equal(finishScopedChatTurn(state, a, 'turn', final), state);
  assert.deepEqual(state.messagesByScope[a], [user, final]);
  assert.deepEqual(state.liveEventsByScope[a], []);
  assert.equal(state.messagesByScope[b], undefined);
  assert.equal(state.draftByScope[b], 'keep this');
});

test('UI projection excludes split credentials, diagnostic text, tool payloads and reasoning', () => {
  const stream = createUiEventStream();
  const frames = ['hello Be', 'arer ', 'private', 'Value end '].map(text => stream({ type: 'message', text, timestamp }));
  assert.match(JSON.stringify(frames), /hello/);
  assert.doesNotMatch(JSON.stringify(frames), /private|Value/);
  const result = sanitizeInteractiveTurnResult({
    status: 'failed', summary: 'ACP RPC error private', transcriptRef: 'private',
    events: [
      { type: 'thought', text: 'private', timestamp },
      { type: 'tool_call', name: 'shell private', input: 'private', callId: 'private', timestamp },
      { type: 'permission', requestId: 'private', action: 'write:private', reason: 'private', allowed: false, timestamp },
      { type: 'tool_result', callId: 'private', output: 'private', timestamp },
    ],
  }, []);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(result.events.length, 3);
});

test('missing executable fails closed, explicit mock streams and can stop mid-answer', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'mlstack-chat-'));
  const original = process.env.MLSTACK_ANTIGRAVITY_ACP_BIN;
  process.env.MLSTACK_ANTIGRAVITY_ACP_BIN = join(projectRoot, 'missing');
  try {
    for (const mockAcp of [false, true]) {
      const server = await createWorkbenchServer({ projectRoot, mockAcp, port: 0 });
      const abort = new AbortController();
      try {
        const health = await (await fetch(server.url + '/api/health')).json() as { acp_mode: string; acp_available: boolean };
        assert.equal(health.acp_available, mockAcp);
        assert.equal(health.acp_mode, mockAcp ? 'mock' : 'antigravity');
        const post = (action: string) => fetch(server.url + '/api/chat/' + action, {
          method: 'POST', headers: { 'X-MLStack-Token': server.token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: 'edit baseline', client_id: 'tab', turn_id: 't', mode: 'discuss' }),
        });
        if (!mockAcp) {
          assert.equal((await post('turn')).status, 503);
          continue;
        }
        const response = await fetch(server.url + '/api/events/stream?client_id=tab&study=__none__',
          { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) });
        const reader = response.body!.getReader();
        const pending = post('turn');
        let output = '';
        while (!output.includes('"type":"message"')) {
          const part = await reader.read();
          assert.ok(!part.done);
          output += new TextDecoder().decode(part.value);
        }
        assert.match(output, /"sequence":1,/);
        assert.match(output, /"allowed":false/);
        await post('cancel');
        const result = await (await pending).json() as { result: { status: string } };
        assert.equal(result.result.status, 'cancelled');
      } finally {
        abort.abort();
        await server.close();
      }
    }
  } finally {
    if (original === undefined) delete process.env.MLSTACK_ANTIGRAVITY_ACP_BIN;
    else process.env.MLSTACK_ANTIGRAVITY_ACP_BIN = original;
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('explicit connection check requires CSRF, checks session auth and suppresses raw RPC output', async () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'mlstack-check-'));
  const original = process.env.MLSTACK_ANTIGRAVITY_ACP_BIN;
  const cli = join(projectRoot, 'agy');
  writeFileSync(cli, `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const { id, method } = JSON.parse(line);
  if (process.argv[2] !== 'acp') process.exit(1);
  const body = method === 'initialize' ? { result: { protocolVersion: 1 } }
    : method === 'session/new' ? { error: { code: -32000, message: 'Authentication required private' } }
    : { result: {} };
  console.log(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
});
`, { mode: 0o700 });
  process.env.MLSTACK_ANTIGRAVITY_ACP_BIN = cli;
  try {
    const handle = await createWorkbenchServer({ projectRoot, port: 0 });
    try {
      const url = handle.url + '/api/chat/check';
      assert.equal((await fetch(url, { method: 'POST' })).status, 403);
      const response = await fetch(url, { method: 'POST', headers: { 'X-MLStack-Token': handle.token } });
      const data = await response.text();
      assert.doesNotMatch(data, /private/);
      assert.equal(JSON.parse(data).state, 'auth_required');
    } finally {
      await handle.close();
    }
  } finally {
    if (original === undefined) delete process.env.MLSTACK_ANTIGRAVITY_ACP_BIN;
    else process.env.MLSTACK_ANTIGRAVITY_ACP_BIN = original;
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('ambiguous permission option IDs and labels never grant a persistent or refused action', () => {
  const persistent = { optionId: 'allow_once', kind: 'allow_always', name: 'Allow now' };
  assert.equal(pickPermissionOptionId([persistent], true), null);
  assert.equal(pickPermissionOptionId([persistent], false), null);
  assert.equal(pickPermissionOptionId([persistent, { optionId: 'allow_once', kind: 'allow_once' }], true), null);
  assert.equal(pickPermissionOptionId([{ optionId: 'yes', kind: 'allow_once' }], true), 'yes');
});

test('tool and permission positions refer only to the final visible answer', () => {
  const events = [
    { type: 'message' as const, text: '  Start.', timestamp },
    { type: 'tool_call' as const, callId: 'private', name: 'read', input: 'private', timestamp },
    { type: 'message' as const, text: 'Done. ', timestamp },
    { type: 'permission' as const, action: 'edit', allowed: false, reason: 'private', timestamp },
  ];
  const project = (summary: string) => sanitizeInteractiveTurnResult({ status: 'completed', transcriptRef: null, summary, events }, []);
  const result = project('Start.Done.');
  assert.deepEqual(result.events.map(e => e.textOffset), [6, 11]);
  assert.doesNotMatch(JSON.stringify(result.events), /Start|Done|private/);
  assert.equal(project('Different answer').events[0]!.textOffset, undefined);
});

test('streaming flushes buffered non-credential narration before tool calls without leaking split secrets', async () => {
  const published: Array<{ type: string; text?: string; name?: string }> = [];
  await streamAutoModeTurn(
    async emit => {
      emit({ type: 'message', text: 'Checking ', timestamp });
      emit({ type: 'message', text: 'split.py', timestamp });
      emit({ type: 'tool_call', callId: 'c1', name: 'read_file', status: 'in_progress', timestamp });
      emit({ type: 'message', text: ' Bearer ', timestamp });
      emit({ type: 'tool_call', callId: 'c2', name: 'search', status: 'in_progress', timestamp });
      emit({ type: 'message', text: 'secretTok ', timestamp });
      return { status: 'completed', summary: 'Checking split.py Bearer [redacted]', transcriptRef: null };
    },
    ev => published.push(ev),
  );
  const firstTool = published.findIndex(e => e.type === 'tool_call' && e.name === 'read_file');
  const textBeforeFirstTool = published
    .slice(0, firstTool)
    .map(e => (e.type === 'message' ? e.text : ''))
    .join('');
  assert.equal(textBeforeFirstTool, 'Checking split.py');
  assert.doesNotMatch(JSON.stringify(published), /secretTok/);
});
