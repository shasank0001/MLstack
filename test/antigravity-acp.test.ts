import { GenericAcpAdapter } from '../integrations/agents/acp/adapter.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTurnEvent, StudyStatePacket } from '@mlstack/autonomy';
import {
  AntigravityAcpAdapter,
  discoverAntigravityAcpBinary,
  evaluateAcpPermission,
} from '../integrations/agents/antigravity/index.js';

function makeDummyPacket(studyId = 'study_mock'): StudyStatePacket {
  return {
    schema_version: 1,
    iteration: 1,
    can_continue: true,
    next_action: 'ready_for_iteration',
    next_action_reason: 'Ready',
    study: {
      id: studyId,
      title: 'Mock Study',
      hypothesis: 'Test ACP',
      mode: 'autonomous',
      status: 'active',
      protocol_epoch: 1,
      root_run_id: null,
      base_ref: 'mlstack/study-mock-base',
    },
    locks_and_budget: {
      command_template: ['python3', 'train.py'],
      eval_command_template: null,
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.py'],
      max_runs: 4,
      runs_used: 0,
      runs_remaining: 4,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 120,
      wall_time_used_sec: 0,
      wall_time_remaining_sec: 120,
      promote_after_seeds: 1,
      max_concurrent_runs: 2,
      effective_max_concurrent_runs: 2,
    },
    active_run_ids: [],
    best_run: null,
    latest_run: null,
    total_runs_in_study: 0,
    runs_tree_truncated: false,
    runs_tree: [],
    promotable_candidates: [],
    search_guidance: {
      stagnation_count: 0,
      pareto_frontier: [],
      dead_branches: [],
      recent_sibling_attempts: [],
      eval_peeks_warning: null,
      duplicate_digest_warning: null,
    },
    eval_peeks: [],
    research_summary: null,
    prompt: 'Propose next experiment',
  };
}

function writeMockAcpServer(dir: string): string {
  const scriptPath = join(dir, 'mock-acp-server.mjs');
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let permReqId = 100;
const pendingPerms = new Map();
let activeTimer = null;
let sessionCounter = 0;

function requestPerm(sessionId, toolCall) {
  const id = permReqId++;
  return new Promise((resolve) => {
    pendingPerms.set(id, resolve);
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
  });
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const fn = pendingPerms.get(msg.id);
    if (fn) {
      pendingPerms.delete(msg.id);
      fn(msg.result);
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-antigravity-acp', version: '0.1.0' },
        agentCapabilities: { loadSession: false },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    sessionCounter += 1;
    const sessionId = 'sess_' + process.pid + '_' + sessionCounter;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
    return;
  }

  if (msg.method === 'session/cancel') {
    if (activeTimer) clearTimeout(activeTimer);
    return;
  }

  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    const promptText = msg.params.prompt?.[0]?.text ?? '';

    if (promptText.includes('SLEEP_FOREVER')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Waiting...' } },
        },
      });
      activeTimer = setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 30_000);
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Analyzing baseline metrics.' } },
      },
    });

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'edit train.py', kind: 'edit', rawInput: { path: 'train.py' } },
      },
    });

    const permMutable = await requestPerm(sessionId, {
      toolCallId: 'tc_1',
      title: 'edit train.py',
      kind: 'edit',
      locations: [{ path: 'train.py' }],
    });

    const permImmutable = await requestPerm(sessionId, {
      toolCallId: 'tc_2',
      title: 'edit eval.py',
      kind: 'edit',
      locations: [{ path: 'eval.py' }],
    });

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc_1',
          title: 'edit train.py',
          status: 'completed',
          rawOutput: { mutable: permMutable?.outcome?.optionId, immutable: permImmutable?.outcome?.optionId },
        },
      },
    });

    const body = [
      'Proposed two candidates after reviewing baseline.',
      '\`\`\`mlstack-proposal',
      JSON.stringify([
        { name: 'cand-lr-low', seed: 11 },
        { name: 'cand-lr-high', seed: 12 },
      ]),
      '\`\`\`',
    ].join('\\n');

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: body } },
      },
    });

    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    });
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('Antigravity ACP binary discovery respects explicit override, env, PATH, and fails cleanly when absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-acp-disc-'));
  try {
    const fakeBin = join(dir, 'antigravity-acp');
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(fakeBin, 0o755);

    const explicit = discoverAntigravityAcpBinary({ executablePath: fakeBin, env: { PATH: '' }, homeDir: dir });
    assert.equal(explicit.source, 'explicit');
    assert.equal(explicit.executable, fakeBin);

    const fromEnv = discoverAntigravityAcpBinary({
      env: { MLSTACK_ANTIGRAVITY_ACP_BIN: fakeBin, PATH: '' },
      homeDir: dir,
    });
    assert.equal(fromEnv.source, 'env');
    assert.equal(fromEnv.executable, fakeBin);

    const fromPath = discoverAntigravityAcpBinary({ env: { PATH: dir }, homeDir: dir });
    assert.equal(fromPath.source, 'path');
    assert.equal(fromPath.executable, fakeBin);

    assert.throws(
      () => discoverAntigravityAcpBinary({ env: { PATH: '' }, homeDir: dir }),
      /Antigravity ACP binary not found/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity ACP permission evaluator enforces discuss/plan/act, immutable_paths, and containment fail-closed', () => {
  const root = '/tmp/mlstack-perm-test';
  const actPerms = {
    mode: 'act' as const,
    mutable_paths: ['train.py', 'models/'],
    immutable_paths: ['eval.py'],
    allow_execution: true,
  };
  const discussPerms = { ...actPerms, mode: 'discuss' as const, allow_execution: false };
  const planPerms = { ...actPerms, mode: 'plan' as const, allow_execution: false };

  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'edit', locations: [{ path: 'train.py' }] } }, actPerms, root).allowed,
    true,
  );
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'edit', locations: [{ path: 'eval.py' }] } }, actPerms, root).allowed,
    false,
  );
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'edit', locations: [{ path: '.mlstack/ledger.db' }] } }, actPerms, root).allowed,
    false,
  );
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'edit', locations: [{ path: '../escape.py' }] } }, actPerms, root).allowed,
    false,
  );
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'edit', locations: [{ path: 'train.py' }] } }, discussPerms, root).allowed,
    false,
  );
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'read', locations: [{ path: 'train.py' }] } }, discussPerms, root).allowed,
    true,
  );
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'edit', locations: [{ path: 'research/notes.md' }] } }, planPerms, root).allowed,
    true,
  );
  assert.equal(
    evaluateAcpPermission({ toolCall: { kind: 'edit', locations: [{ path: 'train.py' }] } }, planPerms, root).allowed,
    false,
  );
});

test('AntigravityAcpAdapter streams thoughts/tools, enforces permissions, resets sessions per turn, and supports cancel/timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-acp-e2e-'));
  try {
    mkdirSync(join(dir, '.mlstack'), { recursive: true });
    const mockServer = writeMockAcpServer(dir);

    const adapter = new AntigravityAcpAdapter({
      executablePath: process.execPath,
      args: [mockServer],
    });

    const streamed: AgentTurnEvent[] = [];
    const turn1 = await adapter.runTurn({
      worktreeDir: dir,
      statePacket: makeDummyPacket(),
      prompt: 'Propose next experiment',
      permissions: {
        mode: 'act',
        mutable_paths: ['train.py'],
        immutable_paths: ['eval.py'],
        allow_execution: true,
      },
      timeout: 15,
      maxProposedRuns: 2,
      onEvent: ev => streamed.push(ev),
    });

    assert.equal(turn1.status, 'proposed');
    assert.equal(turn1.proposedRuns?.length, 2);
    assert.equal(turn1.proposedRunSpec?.name, 'cand-lr-low');
    assert.ok(streamed.some(e => e.type === 'thought' && e.text.includes('Analyzing baseline')));
    assert.ok(streamed.some(e => e.type === 'tool_call' && e.name === 'edit train.py'));
    const permEvents = streamed.filter((e): e is Extract<AgentTurnEvent, { type: 'permission' }> => e.type === 'permission');
    assert.equal(permEvents.length, 2);
    assert.equal(permEvents[0]?.allowed, true);
    assert.equal(permEvents[1]?.allowed, false);
    assert.ok(turn1.transcriptRef && existsSync(join(dir, turn1.transcriptRef)));
    const transcriptLines = readFileSync(join(dir, turn1.transcriptRef), 'utf8').trim().split('\n');
    assert.ok(transcriptLines.length >= 4);

    // Fresh per-turn context: second turn spawns a new session with a distinct sessionId
    const turn2 = await adapter.runTurn({
      worktreeDir: dir,
      statePacket: makeDummyPacket(),
      prompt: 'Second fresh turn',
      permissions: {
        mode: 'act',
        mutable_paths: ['train.py'],
        immutable_paths: ['eval.py'],
        allow_execution: true,
      },
      timeout: 15,
    });
    const sess1 = turn1.events?.find(e => e.type === 'status' && e.state === 'session_started');
    const sess2 = turn2.events?.find(e => e.type === 'status' && e.state === 'session_started');
    assert.ok(sess1 && sess1.type === 'status' && sess2 && sess2.type === 'status');
    assert.notEqual(sess1.detail, sess2.detail);

    // Cancellation via AbortSignal
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const cancelledTurn = await adapter.runTurn({
      worktreeDir: dir,
      statePacket: makeDummyPacket(),
      prompt: 'SLEEP_FOREVER',
      permissions: {
        mode: 'act',
        mutable_paths: ['train.py'],
        immutable_paths: ['eval.py'],
        allow_execution: true,
      },
      timeout: 15,
      signal: ac.signal,
    });
    assert.equal(cancelledTurn.status, 'cancelled');

    // Timeout enforcement
    const timeoutTurn = await adapter.runTurn({
      worktreeDir: dir,
      statePacket: makeDummyPacket(),
      prompt: 'SLEEP_FOREVER',
      permissions: {
        mode: 'act',
        mutable_paths: ['train.py'],
        immutable_paths: ['eval.py'],
        allow_execution: true,
      },
      timeout: 1,
    });
    assert.equal(timeoutTurn.status, 'timeout');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP cancellation and timeout clear a SIGTERM-resistant helper after the leader exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-acp-group-'));
  const script = join(root, 'group.mjs');
  writeFileSync(script, `
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  const reply = result => console.log(JSON.stringify({ id, jsonrpc: '2.0', result }));
  if (method === 'initialize') reply({ protocolVersion: 1 });
  if (method === 'session/new') reply({ sessionId: 'group' });
  if (method === 'session/prompt') {
    const child = spawn(process.execPath, ['-e',
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('ready');"
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.once('data', () => console.log(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: 'group', update: { sessionUpdate: 'agent_message_chunk', text: String(child.pid) } }
    })));
  }
  if (method === 'session/cancel') process.exit(0);
});
`);
  const adapter = new AntigravityAcpAdapter({ executablePath: process.execPath, args: [script] });
  try {
    for (const expected of ['cancelled', 'timeout']) {
      const abort = new AbortController();
      let pid = 0;
      const running = () => {
        if (!pid) return false;
        try {
          // A reparented zombie may remain visible briefly after SIGKILL.
          return !/\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        }
      };
      try {
        const result = await adapter.runTurn({
          worktreeDir: root, statePacket: makeDummyPacket(), prompt: 'test cleanup',
          permissions: { mode: 'discuss', allow_execution: false, mutable_paths: [], immutable_paths: [] },
          signal: abort.signal, timeout: expected === 'timeout' ? 1 : 10,
          onEvent(event) {
            if (event.type === 'message') {
              pid = Number(event.text);
              if (expected === 'cancelled') abort.abort();
            }
          },
        });
        assert.equal(result.status, expected);
        assert.ok(pid > 1);
        for (let i = 0; i < 50 && running(); i++) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(running(), false, expected);
      } finally {
        if (running()) process.kill(pid, 'SIGKILL');
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ACP adapters refuse conflicting proposals even when streamed prose hides the summary', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-acp-conflict-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'conflict.mjs');
  const summary = '```mlstack-proposal\n{"name":"different","seed":2}\n```';
  writeFileSync(script, `
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  const reply = result => console.log(JSON.stringify({ id, jsonrpc: '2.0', result }));
  if (method === 'initialize') reply({ protocolVersion: 1 });
  if (method === 'session/new') reply({ sessionId: 'conflict' });
  if (method === 'session/prompt') {
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: 'conflict', update: { sessionUpdate: 'agent_message_chunk', text: 'Ready' } } }));
    reply({ stopReason: 'end_turn', proposedRuns: [{ name: 'first', seed: 1 }], summary: ${JSON.stringify(summary)} });
  }
});`);
  const binary = { executablePath: process.execPath, args: [script] };
  for (const adapter of [new AntigravityAcpAdapter(binary),
    new GenericAcpAdapter({ ...binary, provider: { id: 'mock', label: 'Mock' } })]) {
    const result = await adapter.runTurn({
      worktreeDir: root, statePacket: makeDummyPacket(), prompt: 'Propose', timeout: 10,
      permissions: { mode: 'act', allow_execution: false, mutable_paths: [], immutable_paths: [] },
    });
    assert.equal(result.status, 'failed');
    assert.match(result.summary, /conflicting/i);
    assert.equal(result.proposedRuns, undefined);
    assert.equal(result.proposedRunSpec, undefined);
  }
});
