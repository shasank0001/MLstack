import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentTurnEvent, StudyStatePacket } from '@mlstack/autonomy';
import {
  AgentProviderRegistry,
  ClaudeAgentAdapter,
  CodexAppServerAdapter,
  GenericAcpAdapter,
  MISTRAL_VIBE_ACP_PRESET,
  createCustomAcpProviderSpec,
  createDefaultProviderRegistry,
  extractAcpSubagentSessionEvent,
  type SubagentSessionEvent,
} from '../integrations/agents/index.js';

const proposalFence = (name: string, seed: number) =>
  '```mlstack-proposal\n' + JSON.stringify({ name, seed }) + '\n```';

function makePacket(studyId = 'study_s22'): StudyStatePacket {
  return {
    schema_version: 1,
    iteration: 1,
    can_continue: true,
    next_action: 'ready_for_iteration',
    next_action_reason: 'Ready',
    study: {
      id: studyId,
      title: 'Sprint 22 Multi-Provider Study',
      hypothesis: 'Test provider adapters',
      mode: 'autonomous',
      status: 'active',
      protocol_epoch: 1,
      root_run_id: null,
      base_ref: 'mlstack/s22-base',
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
      max_concurrent_runs: 1,
      effective_max_concurrent_runs: 1,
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

function writeExecutableScript(dir: string, filename: string, content: string): string {
  const filePath = join(dir, filename);
  writeFileSync(filePath, content, { mode: 0o755 });
  chmodSync(filePath, 0o755);
  return filePath;
}

test('GenericAcpAdapter supports custom ACP providers, effort/model selection, MCP servers, and fail-closed permissions', async () => {
  const work = mkdtempSync(join(tmpdir(), 'mlstack-s22-acp-'));
  try {
    const script = writeExecutableScript(
      work,
      'mock-generic-acp.mjs',
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let permId = 100;
const pending = new Map();
let chosenModel = 'vibe-large';
let chosenEffort = 'medium';
let receivedMcp = [];

function askPerm(sessionId, toolCall) {
  const id = permId++;
  return new Promise(resolve => {
    pending.set(id, resolve);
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

rl.on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    pending.get(msg.id)?.(msg.result);
    pending.delete(msg.id);
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-vibe', version: '1.0.0' },
        agentCapabilities: { loadSession: false, mcpCapabilities: { http: true, sse: false }, promptCapabilities: { image: false } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    receivedMcp = msg.params?.mcpServers ?? [];
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-generic-1',
        configOptions: [
          { id: 'model', currentValue: chosenModel, options: [{ value: 'vibe-large', name: 'Vibe Large' }, { value: 'vibe-flash', name: 'Vibe Flash' }] },
          { id: 'effort', currentValue: chosenEffort, options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params.configId === 'model') {
      if (msg.params.value === 'silent-swap') {
        chosenModel = 'vibe-large';
      } else {
        chosenModel = msg.params.value;
      }
    }
    if (msg.params.configId === 'effort') chosenEffort = msg.params.value;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        configOptions: [
          { id: 'model', currentValue: chosenModel, options: [{ value: 'vibe-large', name: 'Vibe Large' }, { value: 'vibe-flash', name: 'Vibe Flash' }] },
          { id: 'effort', currentValue: chosenEffort, options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    // Emit a subagent delegation tool call update
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-sub-1',
          title: 'delegate_task',
          status: 'in_progress',
          rawInput: { role: 'log-summarizer', provider: 'mistral-vibe' },
        },
      },
    });
    // Attempt an immutable file edit (must be denied by host policy!)
    const denied = await askPerm(sid, { kind: 'edit', title: 'edit eval.py', rawInput: { path: 'eval.py' } });
    // Attempt an allowed mutable edit
    const allowed = await askPerm(sid, { kind: 'edit', title: 'edit train.py', rawInput: { path: 'train.py' } });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({
              model: chosenModel,
              effort: chosenEffort,
              mcpCount: receivedMcp.length,
              deniedOption: denied?.outcome?.optionId,
              allowedOption: allowed?.outcome?.optionId,
            }),
          },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    );

    const subagentEvents: SubagentSessionEvent[] = [];
    const customSpec = createCustomAcpProviderSpec({
      id: 'mistral-vibe',
      label: MISTRAL_VIBE_ACP_PRESET.label,
      command: script,
      mcpServers: [{ name: 'mlstack', transport: 'http', url: 'http://127.0.0.1:4173/api/mcp' }],
    });
    const adapter = new GenericAcpAdapter({
      provider: customSpec,
      transcriptDir: null,
      onSubagentEvent: ev => subagentEvents.push(ev),
    });

    const probe = await adapter.checkConnection({ cwd: work, verifySession: true });
    assert.equal(probe.ok, true);
    assert.equal(probe.state, 'ready');
    assert.equal(probe.sessionConfig?.models.length, 2);
    assert.equal(probe.sessionConfig?.effortConfigId, 'effort');

    const events: AgentTurnEvent[] = [];
    const reviews: unknown[] = [];
    const res = await adapter.runTurn({
      reviewEdit: async edit => { reviews.push(edit); return true; },
      worktreeDir: work,
      statePacket: makePacket(),
      prompt: 'Tune learning rate',
      model: 'vibe-flash',
      effort: 'high',
      permissions: { mode: 'act', mutable_paths: ['train.py'], immutable_paths: ['eval.py'], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
      onEvent: ev => events.push(ev),
    });

    assert.deepEqual(reviews, [{ operation: 'edit', paths: ['train.py'] }]);
    assert.equal(res.status, 'completed');
    const parsed = JSON.parse(res.summary) as {
      model: string;
      effort: string;
      mcpCount: number;
      deniedOption: string;
      allowedOption: string;
    };
    assert.equal(parsed.model, 'vibe-flash');
    assert.equal(parsed.effort, 'high');
    assert.equal(parsed.mcpCount, 1);
    assert.equal(parsed.deniedOption, 'reject_once');
    assert.equal(parsed.allowedOption, 'allow_once');
    assert.ok(subagentEvents.some(e => e.role === 'log-summarizer' && e.subagentId === 'call-sub-1'));

    // Silent model substitution must fail closed
    const swapped = await adapter.runTurn({
      worktreeDir: work,
      statePacket: makePacket(),
      prompt: 'Test silent swap rejection',
      model: 'silent-swap',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
    });
    assert.equal(swapped.status, 'failed');
    assert.match(swapped.summary, /protocol incompatibility|failed/i);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('CodexAppServerAdapter enforces ChatGPT subscription auth, model catalog, no API-key fallback, and host approvals', async () => {
  const work = mkdtempSync(join(tmpdir(), 'mlstack-s22-codex-'));
  try {
    const script = writeExecutableScript(
      work,
      'mock-codex-app-server.mjs',
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let reqId = 200;
const pending = new Map();
const requireAuth = process.env.MOCK_CODEX_UNAUTH === '1';

function serverReq(method, params) {
  const id = reqId++;
  return new Promise(resolve => {
    pending.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

rl.on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    pending.get(msg.id)?.(msg.result);
    pending.delete(msg.id);
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-mock/1.0' } });
    return;
  }
  if (msg.method === 'account/read') {
    if (requireAuth) {
      send({ jsonrpc: '2.0', id: msg.id, result: { account: null, requiresOpenaiAuth: true } });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, result: { account: { type: 'chatgpt', email: 'user@example.com' }, requiresOpenaiAuth: false } });
    }
    return;
  }
  if (msg.method === 'model/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        data: [
          {
            id: 'gpt-5.4',
            model: 'gpt-5.4',
            displayName: 'GPT-5.4',
            isDefault: true,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low' },
              { reasoningEffort: 'medium' },
              { reasoningEffort: 'high' },
              { reasoningEffort: 'xhigh' },
            ],
          },
          {
            id: 'gpt-5.3-codex',
            model: 'gpt-5.3-codex',
            displayName: 'GPT-5.3 Codex',
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_codex_1' } } });
    return;
  }
  if (msg.method === 'turn/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'trn_codex_1', status: 'inProgress' } } });
    const streamedProposal = process.env.MOCK_CODEX_STREAMED_PROPOSAL;
    const terminalProposal = process.env.MOCK_CODEX_TERMINAL_PROPOSAL;
    if (streamedProposal || terminalProposal) {
      if (streamedProposal) {
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: msg.params.threadId, delta: streamedProposal } });
      }
      send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: msg.params.threadId, turn: { id: 'trn_codex_1', status: 'completed', ...(terminalProposal ? { summary: terminalProposal } : {}) } } });
      return;
    }
    const tid = msg.params.threadId;
    const cmdApproval = await serverReq('item/commandExecution/requestApproval', { threadId: tid, command: ['rm', '-rf', '/'] });
    const fileDeny = await serverReq('item/fileChange/requestApproval', { threadId: tid, itemId: 'itm_eval', changes: { 'eval.py': 'diff' } });
    const fileNoId = await serverReq('item/fileChange/requestApproval', { threadId: tid, changes: { 'train.py': 'diff' } });
    const fileAllow = await serverReq('item/fileChange/requestApproval', { threadId: tid, itemId: 'itm_train', changes: { 'train.py': 'diff' } });
    if (fileAllow?.decision === 'accept') {
      send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: tid, item: { id: 'itm_train', type: 'fileChange', changes: { 'train.py': 'diff' } } } });
      send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: tid, item: { id: 'itm_train', type: 'fileChange', changes: { 'train.py': 'diff' }, status: 'completed' } } });
    }

    send({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { threadId: tid, delta: 'Analyzing training loop' } });
    send({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: tid,
        delta: JSON.stringify({
          sawApiKey: Boolean(process.env.OPENAI_API_KEY),
          model: msg.params.model,
          effort: msg.params.effort,
          cmdDecision: cmdApproval?.decision,
          fileDenyDecision: fileDeny?.decision,
          fileNoIdDecision: fileNoId?.decision,
          fileAllowDecision: fileAllow?.decision,
        }),
      },
    });
    send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: tid, turn: { id: 'trn_codex_1', status: 'completed' } } });
  }
});
`,
    );

    const adapter = new CodexAppServerAdapter({
      executablePath: script,
      env: { ...process.env, OPENAI_API_KEY: 'sk-should-be-stripped-in-sub-mode' },
      transcriptDir: null,
    });

    const check = await adapter.checkConnection({ cwd: work, verifySession: true });
    assert.equal(check.ok, true);
    assert.equal(check.state, 'ready');
    assert.equal(check.authMode, 'chatgpt');
    assert.deepEqual(check.sessionConfig?.models.map(m => m.value), ['gpt-5.4', 'gpt-5.3-codex']);
    assert.deepEqual(check.sessionConfig?.effortsByModel['gpt-5.3-codex'], ['low', 'high']);

    const reviews: unknown[] = [];
    const turn = await adapter.runTurn({
      reviewEdit: async edit => { reviews.push(edit); return true; },
      worktreeDir: work,
      statePacket: makePacket(),
      prompt: 'Optimize train.py',
      model: 'gpt-5.3-codex',
      effort: 'high',
      permissions: { mode: 'act', mutable_paths: ['train.py'], immutable_paths: ['eval.py'], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
    });
    assert.deepEqual(reviews, [{ operation: 'edit', paths: ['train.py'] }]);
    assert.equal(turn.status, 'completed');
    const payload = JSON.parse(turn.summary) as {
      sawApiKey: boolean;
      model: string;
      effort: string;
      cmdDecision: string;
      fileDenyDecision: string;
      fileNoIdDecision: string;
      fileAllowDecision: string;
    };
    assert.equal(payload.sawApiKey, false, 'OPENAI_API_KEY must be stripped in subscription mode');
    assert.equal(payload.model, 'gpt-5.3-codex');
    assert.equal(payload.effort, 'high');
    assert.equal(payload.cmdDecision, 'decline');
    assert.equal(payload.fileDenyDecision, 'decline');
    assert.equal(payload.fileNoIdDecision, 'decline', 'Approval without bindable itemId/callId must fail closed');
    assert.equal(payload.fileAllowDecision, 'accept');

    const runCodexProposalTurn = (streamed: string, terminal: string) =>
      new CodexAppServerAdapter({
        executablePath: script,
        env: {
          ...process.env,
          MOCK_CODEX_STREAMED_PROPOSAL: streamed,
          MOCK_CODEX_TERMINAL_PROPOSAL: terminal,
        },
        transcriptDir: null,
      }).runTurn({
        worktreeDir: work,
        statePacket: makePacket(),
        prompt: 'Reconcile proposal channels',
        permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
        timeout: 15,
        persistTranscript: false,
      });
    const codexConflict = await runCodexProposalTurn(
      proposalFence('codex-streamed', 1),
      proposalFence('codex-terminal', 2),
    );
    assert.equal(codexConflict.status, 'failed');
    assert.match(codexConflict.summary, /conflicting proposal envelopes/i);
    assert.equal(codexConflict.proposedRunSpec, undefined);
    assert.equal(codexConflict.proposedRuns, undefined);
    const codexTerminal = await runCodexProposalTurn('Streamed prose', proposalFence('codex-terminal', 2));
    assert.equal(codexTerminal.status, 'proposed');
    assert.equal(codexTerminal.proposedRunSpec?.name, 'codex-terminal');

    // Unavailable model must fail closed (never silently substitute)
    const badModel = await adapter.runTurn({
      worktreeDir: work,
      statePacket: makePacket(),
      prompt: 'Use missing model',
      model: 'nonexistent-model',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
    });
    assert.equal(badModel.status, 'failed');
    assert.match(badModel.summary, /not available/i);

    // Unauthenticated state must surface auth_required cleanly
    const unauthAdapter = new CodexAppServerAdapter({
      executablePath: script,
      env: { ...process.env, MOCK_CODEX_UNAUTH: '1' },
      transcriptDir: null,
    });
    const unauthCheck = await unauthAdapter.checkConnection({ cwd: work, verifySession: true });
    assert.equal(unauthCheck.ok, false);
    assert.equal(unauthCheck.state, 'auth_required');

    // P1 #2 + P0 #1: Codex rejects apiKey accounts in subscription mode and aborts unapproved commandExecution items
    const strictScript = writeExecutableScript(
      work,
      'mock-codex-strict.mjs',
      `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let capturedApprovalPolicy = null;
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-strict/1.0' } });
  } else if (msg.method === 'account/read') {
    if (process.env.MOCK_CODEX_APIKEY === '1') {
      send({ jsonrpc: '2.0', id: msg.id, result: { account: { type: 'apiKey' }, requiresOpenaiAuth: false } });
    } else {
      send({ jsonrpc: '2.0', id: msg.id, result: { account: { type: 'chatgpt' }, requiresOpenaiAuth: false } });
    }
  } else if (msg.method === 'thread/start') {
    capturedApprovalPolicy = msg.params?.approvalPolicy ?? null;
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_strict' } } });
  } else if (msg.method === 'turn/start') {
    if (process.env.MOCK_MUTATE_503 === '1') {
      writeFileSync('eval.py', 'changed');
      send({ jsonrpc: '2.0', id: msg.id, error: { code: 503, message: 'unavailable' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'trn_strict', status: 'inProgress' } } });
    // Verify approvalPolicy is strictly 'untrusted' and simulate an unapproved commandExecution bypass attempt
    send({
      jsonrpc: '2.0',
      method: 'item/started',
      params: { threadId: 'thr_strict', item: { id: 'cmd-1', type: 'commandExecution', command: ['echo', capturedApprovalPolicy] } },
    });
  }
});
`,
    );
    const apiKeyAdapter = new CodexAppServerAdapter({
      executablePath: strictScript,
      env: { ...process.env, MOCK_CODEX_APIKEY: '1' },
      transcriptDir: null,
    });
    const apiKeyCheck = await apiKeyAdapter.checkConnection({ cwd: work });
    assert.equal(apiKeyCheck.ok, false);
    assert.equal(apiKeyCheck.state, 'auth_required');
    assert.match(apiKeyCheck.summary, /paid API key/i);

    const bypassAdapter = new CodexAppServerAdapter({ executablePath: strictScript, transcriptDir: null });
    const bypassTurn = await bypassAdapter.runTurn({
      worktreeDir: work,
      statePacket: makePacket(),
      prompt: 'Try bypass',
      permissions: { mode: 'act', mutable_paths: ['train.py'], immutable_paths: ['eval.py'], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
    });
    assert.equal(bypassTurn.status, 'failed');
    assert.match(bypassTurn.summary, /unapproved command execution|blocked/i);
    const mutation = await new CodexAppServerAdapter({
      executablePath: strictScript, env: { ...process.env, MOCK_MUTATE_503: '1' }, transcriptDir: null,
    }).runTurn({
      worktreeDir: work, statePacket: makePacket(), prompt: 'Test failed turn',
      permissions: { mode: 'act', mutable_paths: ['train.py'], immutable_paths: ['eval.py'], allow_execution: false },
      timeout: 15, persistTranscript: false,
    });
    assert.equal(mutation.failure_kind, 'policy');
    assert.match(mutation.summary, /immutable path "eval.py"/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('ClaudeAgentAdapter enforces subscription-first auth, host tool permissions, and SDK + CLI stream-json modes', async () => {
  const work = mkdtempSync(join(tmpdir(), 'mlstack-s22-claude-'));
  try {
    // 1. SDK query driver mode
    const permDecisions: Array<{ tool: string; allowed: boolean }> = [];
    const subagentEvents: SubagentSessionEvent[] = [];
    const sdkAdapter = new ClaudeAgentAdapter({
      transcriptDir: null,
      env: { ...process.env, ANTHROPIC_API_KEY: 'sk-ant-must-not-leak' },
      onSubagentEvent: ev => subagentEvents.push(ev),
      sdkQuery: ({ options }) =>
        (async function* () {
          assert.equal(options.env?.ANTHROPIC_API_KEY, undefined, 'ANTHROPIC_API_KEY must be stripped in subscription mode');
          yield { type: 'system', subtype: 'init', session_id: 'claude-sdk-1' };
          assert.equal(options.allowedTools?.includes('Edit'), false);
          const denyImmutable = await options.canUseTool!('Edit', { file_path: 'eval.py' });
          permDecisions.push({ tool: 'Edit:eval.py', allowed: denyImmutable.behavior === 'allow' });
          const denyBash = await options.canUseTool!('Bash', { command: 'echo hi' });
          permDecisions.push({ tool: 'Bash', allowed: denyBash.behavior === 'allow' });
          const allowMutable = await options.canUseTool!('Edit', { file_path: 'train.py' });
          permDecisions.push({ tool: 'Edit:train.py', allowed: allowMutable.behavior === 'allow' });
          yield { type: 'assistant', parent_tool_use_id: 'sub-claude-9', message: { content: [{ type: 'text', text: '' }] } };
          yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Proposed lr sweep\n```mlstack-proposal\n{"name":"lr-1e-3","seed":42}\n```' } } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'done' };
        })(),
    });

    const reviews: unknown[] = [];
    const sdkTurn = await sdkAdapter.runTurn({
      reviewEdit: async edit => { reviews.push(edit); return true; },
      worktreeDir: work,
      statePacket: makePacket(),
      prompt: 'Propose next run',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      permissions: { mode: 'act', mutable_paths: ['train.py'], immutable_paths: ['eval.py'], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
    });
    assert.deepEqual(reviews, [{ operation: 'edit', paths: ['train.py'] }]);
    assert.equal(sdkTurn.status, 'proposed');
    assert.equal(sdkTurn.proposedRunSpec?.name, 'lr-1e-3');
    assert.equal(sdkTurn.proposedRunSpec?.seed, 42);
    assert.deepEqual(permDecisions, [
      { tool: 'Edit:eval.py', allowed: false },
      { tool: 'Bash', allowed: false },
      { tool: 'Edit:train.py', allowed: true },
    ]);
    assert.ok(subagentEvents.some(e => e.provider === 'claude' && e.subagentId === 'sub-claude-9'));

    const runClaudeProposalTurn = (streamed: string, terminal: string) =>
      new ClaudeAgentAdapter({
        transcriptDir: null,
        sdkQuery: () =>
          (async function* () {
            yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: streamed } } };
            yield { type: 'result', subtype: 'success', is_error: false, result: terminal };
          })(),
      }).runTurn({
        worktreeDir: work,
        statePacket: makePacket(),
        prompt: 'Reconcile proposal channels',
        permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
        timeout: 15,
        persistTranscript: false,
      });
    const claudeConflict = await runClaudeProposalTurn(
      proposalFence('claude-streamed', 1),
      proposalFence('claude-terminal', 2),
    );
    assert.equal(claudeConflict.status, 'failed');
    assert.match(claudeConflict.summary, /conflicting proposal envelopes/i);
    assert.equal(claudeConflict.proposedRunSpec, undefined);
    assert.equal(claudeConflict.proposedRuns, undefined);
    const claudeTerminal = await runClaudeProposalTurn('Streamed prose', proposalFence('claude-terminal', 2));
    assert.equal(claudeTerminal.status, 'proposed');
    assert.equal(claudeTerminal.proposedRunSpec?.name, 'claude-terminal');

    // 2. CLI stream-json stdio mode (auth probe + permission control_request)
    const mockClaude = writeExecutableScript(
      work,
      'mock-claude.mjs',
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
  if (process.env.MOCK_CLAUDE_UNAUTH === '1') {
    process.stdout.write(JSON.stringify({ loggedIn: false }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) + '\\n');
  }
  process.exit(0);
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let asked = false;
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'user' && !asked) {
    asked = true;
    send({ type: 'system', subtype: 'init', session_id: 'cli-sess-1' });
    send({
      type: 'control_request',
      request_id: 'req-1',
      request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: process.env.MOCK_REVIEW_FILE || '.mlstack/ledger.db' } },
    });
  } else if (msg.type === 'control_response') {
    const behavior = msg.response?.response?.behavior;
    send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ledger_write=' + behavior } } });
    send({ type: 'result', subtype: 'success', is_error: false, result: 'ledger_write=' + behavior });
  }
});
`,
    );

    const cliAdapter = new ClaudeAgentAdapter({ executablePath: mockClaude, transcriptDir: null });
    const check = await cliAdapter.checkConnection({ cwd: work });
    assert.equal(check.ok, true);
    assert.equal(check.state, 'ready');

    const cliTurn = await cliAdapter.runTurn({
      worktreeDir: work,
      statePacket: makePacket(),
      prompt: 'Check ledger protection',
      permissions: { mode: 'act', mutable_paths: ['train.py'], immutable_paths: ['eval.py'], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
    });
    assert.equal(cliTurn.status, 'completed');
    assert.equal(cliTurn.summary, 'ledger_write=deny');

    const reviewedCli = new ClaudeAgentAdapter({
      executablePath: mockClaude, env: { ...process.env, MOCK_REVIEW_FILE: 'train.py' }, transcriptDir: null,
    });
    const refused = await reviewedCli.runTurn({
      worktreeDir: work, statePacket: makePacket(), prompt: 'Request a permitted file',
      permissions: { mode: 'act', mutable_paths: ['train.py'], immutable_paths: [], allow_execution: false },
      reviewEdit: async edit => { reviews.push(edit); return false; },
      timeout: 15, persistTranscript: false,
    });
    assert.equal(refused.summary, 'ledger_write=deny');
    assert.deepEqual(reviews.at(-1), { operation: 'write', paths: ['train.py'] });

    // M3: Delayed Claude CLI control_request must settle cleanly if child exits early without hanging or rejecting
    const earlyExitScript = writeExecutableScript(
      work,
      'mock-claude-early-exit.mjs',
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
if (process.argv.includes('auth') && process.argv.includes('status')) {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) + '\\n');
  process.exit(0);
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', () => {
  process.stdout.write(JSON.stringify({ type: 'control_request', request_id: 'req-early', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'train.py' } } }) + '\\n');
  setTimeout(() => process.exit(1), 40);
});
`,
    );
    const earlyExitCli = new ClaudeAgentAdapter({ executablePath: earlyExitScript, transcriptDir: null });
    let sawReview = false;
    let cancelledReview = false;
    const earlyResult = await earlyExitCli.runTurn({
      worktreeDir: work, statePacket: makePacket(), prompt: 'Trigger early exit during review',
      permissions: { mode: 'act', mutable_paths: ['train.py'], immutable_paths: [], allow_execution: false },
      reviewEdit: async (_edit, signal) => {
        sawReview = true;
        signal?.addEventListener('abort', () => { cancelledReview = true; }, { once: true });
        // A third-party reviewer may ignore cancellation and never settle.
        return new Promise<boolean>(() => {});
      },
      timeout: 10, persistTranscript: false,
    });
    assert.equal(sawReview, true);
    assert.equal(cancelledReview, true);
    assert.equal(earlyResult.status, 'failed');

    const unauthCli = new ClaudeAgentAdapter({
      executablePath: mockClaude,
      env: { ...process.env, MOCK_CLAUDE_UNAUTH: '1' },
      transcriptDir: null,
    });
    const unauthCheck = await unauthCli.checkConnection({ cwd: work });
    assert.equal(unauthCheck.ok, false);
    assert.equal(unauthCheck.state, 'auth_required');

    // P2 #4: Claude SDK multi-block non-streaming response collects all text blocks and fails closed if terminal result is missing
    const multiBlockSdk = new ClaudeAgentAdapter({
      transcriptDir: null,
      sdkQuery: ({ options }) => {
        assert.deepEqual(options.settingSources, []);
        assert.ok(Array.isArray(options.allowedTools) && options.allowedTools.includes('Read'));
        return (async function* () {
          yield {
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Part A ' }, { type: 'text', text: 'Part B' }] },
          };
          yield { type: 'result', subtype: 'success', is_error: false, result: '' };
        })();
      },
    });
    const multiTurn = await multiBlockSdk.runTurn({
      worktreeDir: work,
      statePacket: makePacket(),
      prompt: 'Multi block',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
    });
    assert.equal(multiTurn.status, 'completed');
    assert.equal(multiTurn.summary, 'Part A Part B');

    const truncatedSdk = new ClaudeAgentAdapter({
      transcriptDir: null,
      sdkQuery: () =>
        (async function* () {
          yield { type: 'assistant', message: { content: [{ type: 'text', text: 'partial without result' }] } };
        })(),
    });
    const truncatedTurn = await truncatedSdk.runTurn({
      worktreeDir: work,
      statePacket: makePacket(),
      prompt: 'Truncated',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
    });
    assert.equal(truncatedTurn.status, 'failed');
    assert.match(truncatedTurn.summary, /without a terminal result/i);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('AgentProviderRegistry resolves exact providers without silent substitution and extracts subagent events', async () => {
  const reg = new AgentProviderRegistry([
    {
      id: 'antigravity',
      label: 'Antigravity',
      kind: 'acp',
      available: true,
      detail: 'ready',
      action: null,
      adapter: { name: 'antigravity-acp', runTurn: async () => ({ summary: 'ok', status: 'completed', transcriptRef: null }) },
    },
    {
      id: 'codex',
      label: 'Codex',
      kind: 'codex',
      available: false,
      detail: 'not installed',
      action: 'Install codex',
      adapter: null,
    },
  ]);

  assert.equal(reg.resolveProvider('antigravity')?.id, 'antigravity');
  assert.equal(reg.getAdapter('antigravity')?.name, 'antigravity-acp');
  assert.equal(reg.getAdapter('codex'), null, 'Unavailable provider must never silently fall back to antigravity');
  assert.equal(reg.getAdapter('nonexistent'), null, 'Unknown provider must return null');

  const ev = extractAcpSubagentSessionEvent({
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-42',
      title: 'delegate_task',
      status: 'completed',
      rawInput: { role: 'reviewer' },
      rawOutput: { taskId: 'task-99', summary: 'Looks clean' },
    },
  });
  assert.equal(ev?.subagentId, 'task-99');
  assert.equal(ev?.role, 'reviewer');
  assert.equal(ev?.state, 'completed');

  // P2 #5: createDefaultProviderRegistry must NOT duplicate custom ACP spec args
  const tmpDir = mkdtempSync(join(tmpdir(), 'mlstack-acp-dedup-'));
  try {
    const argvEcho = writeExecutableScript(
      tmpDir,
      'mock-argv-acp.mjs',
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'argv-check', version: '1' } } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-argv' } });
  } else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-argv', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(process.argv.slice(2)) } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    );
    const defaultReg = createDefaultProviderRegistry({
      customAcpProviders: [createCustomAcpProviderSpec({ id: 'custom-arg-test', command: argvEcho, args: ['--flag-once'] })],
    });
    const customAdapter = defaultReg.getAdapter('custom-arg-test');
    assert.ok(customAdapter);
    const out = await customAdapter.runTurn({
      worktreeDir: tmpDir,
      statePacket: makePacket(),
      prompt: 'check argv',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
    });
    assert.equal(out.status, 'completed');
    assert.deepEqual(JSON.parse(out.summary), ['--flag-once']);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
