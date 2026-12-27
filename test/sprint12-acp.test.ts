import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { AgentTurnEvent, StudyStatePacket } from '@mlstack/autonomy';
import {
  AntigravityAcpAdapter,
  buildAcpTurnPrompt,
  detectSnapOrDesktopIde,
  discoverAntigravityAcpBinary,
  evaluateAcpPermission,
  inspectAntigravityAcpDiscovery,
  isAutonomousTurnRequest,
  probeAntigravityAcp,
  sanitizeDiagnosticText,
} from '../integrations/agents/antigravity/index.js';

function makeStudyPacket(overrides: Partial<StudyStatePacket> = {}): StudyStatePacket {
  return {
    schema_version: 1,
    iteration: 2,
    can_continue: true,
    next_action: 'ready_for_iteration',
    next_action_reason: 'Ready for next candidate',
    study: {
      id: 'study_lr_sweep',
      title: 'Learning rate sweep',
      hypothesis: 'Higher learning rate converges faster at epoch 12',
      mode: 'autonomous',
      status: 'active',
      protocol_epoch: 1,
      root_run_id: 'run_base',
      base_ref: 'mlstack/study-lr-base',
    },
    locks_and_budget: {
      command_template: ['python3', 'train.py'],
      eval_command_template: null,
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.py'],
      max_runs: 6,
      runs_used: 2,
      runs_remaining: 4,
      max_wall_time_sec: 120,
      max_total_wall_time_sec: 600,
      wall_time_used_sec: 45,
      wall_time_remaining_sec: 555,
      promote_after_seeds: 3,
      max_concurrent_runs: 2,
      effective_max_concurrent_runs: 2,
    },
    active_run_ids: ['run_cand2'],
    best_run: {
      id: 'run_cand1',
      name: 'cand-lr-0.1',
      metric: 'val_accuracy',
      value: 0.71875,
      protocol_epoch: 1,
    },
    latest_run: {
      id: 'run_cand2',
      name: 'cand-lr-0.2',
      status: 'active',
      protocol_epoch: 1,
      final_value: 0.625,
      stop_reason: null,
      ingestion_error: null,
      error_excerpt: null,
      diagnostics: null,
      diff_excerpt: null,
    },
    total_runs_in_study: 2,
    runs_tree_truncated: false,
    runs_tree: [
      {
        id: 'run_base',
        name: 'baseline',
        study_id: 'study_lr_sweep',
        parent_run_id: null,
        status: 'completed',
        protocol_epoch: 1,
        metric: 'val_accuracy',
        final_value: 0.484375,
        delta_vs_parent: null,
        worktree_branch: null,
        diff_stats: null,
        diagnostics_summary: null,
        children: [
          {
            id: 'run_cand1',
            name: 'cand-lr-0.1',
            study_id: 'study_lr_sweep',
            parent_run_id: 'run_base',
            status: 'completed',
            protocol_epoch: 1,
            metric: 'val_accuracy',
            final_value: 0.71875,
            delta_vs_parent: 0.234375,
            worktree_branch: null,
            diff_stats: null,
            diagnostics_summary: null,
            children: [],
          },
        ],
      },
    ],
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
    prompt: '# Autonomous Study Iteration #2 (study_lr_sweep)\nREADY TO PROMOTE: test directive',
    ...overrides,
  };
}

function makeSparseOnboardingPacket(): StudyStatePacket {
  return {
    schema_version: 1,
    iteration: 0,
    can_continue: false,
    next_action: 'study_inactive',
    next_action_reason: 'Interactive onboarding session (no active study selected)',
    study: {
      id: 'onboarding',
      title: 'Workspace Onboarding',
      hypothesis: '',
      mode: 'interactive',
      status: 'active',
      protocol_epoch: 1,
      root_run_id: null,
      base_ref: null,
    },
    locks_and_budget: null,
    active_run_ids: [],
    best_run: null,
    prompt: '',
  } as unknown as StudyStatePacket;
}

function writeConfigurableFakeAcp(dir: string, filename = 'fake-acp-s12.mjs'): string {
  const scriptPath = join(dir, filename);
  writeFileSync(
    scriptPath,
    `#!${process.execPath}
import { createInterface } from 'node:readline';

const scenario = process.env.FAKE_ACP_SCENARIO || 'ok';
const argv = process.argv.slice(2);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let reqSeq = 500;
const pendingClientReqs = new Map();
let activeTimer = null;
let sawCancel = false;
let initCapabilitiesSeen = null;
let sessionCount = 0;

function sendServerReq(method, params) {
  const id = reqSeq++;
  return new Promise((resolve) => {
    pendingClientReqs.set(id, resolve);
    send({ jsonrpc: '2.0', id, method, params });
  });
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const fn = pendingClientReqs.get(msg.id);
    if (fn) {
      pendingClientReqs.delete(msg.id);
      fn(msg);
    }
    return;
  }

  if (msg.method === 'initialize') {
    initCapabilitiesSeen = msg.params?.clientCapabilities ?? null;

    if (scenario === 'require_acp_arg' && argv[0] !== 'acp') {
      process.stderr.write('Expected agy acp subcommand\\n');
      process.exit(2);
      return;
    }

    if (scenario === 'hang_init') {
      activeTimer = setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      }, 30_000);
      return;
    }

    if (scenario === 'bad_version') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: 2, agentInfo: { name: 'future-acp', version: '9.0.0' } },
      });
      return;
    }

    if (scenario === 'non_object_init') {
      send({ jsonrpc: '2.0', id: msg.id, result: 'not-an-object' });
      return;
    }

    if (scenario === 'auth_init_error') {
      process.stderr.write('Auth failed with Bearer SECRET_BEARER_XYZ and ya29.SECRET_OAUTH_TOKEN_99999 at /home/user/.t3/antigravity-oauth-token\\n');
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32001,
          message: 'Authentication required: access_token=SUPER_SECRET_42 jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.SIG_SECRET_XYZ',
          data: { rawToken: 'RAW_DATA_SECRET_777' },
        },
      });
      return;
    }

    if (scenario === 'auth_init_flag') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'antigravity-cli', version: '2.1.0' },
          agentCapabilities: { loadSession: true },
          authMethods: [{ id: 'oauth-personal', name: 'Google OAuth' }],
          authRequired: true,
        },
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'fake-agy-acp', version: '2.4.0' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
        },
        authMethods: [{ id: 'oauth-personal', name: 'Google Account' }],
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    if (scenario === 'auth_session_error') {
      process.stderr.write('OAuth token expired: refresh_token=REFRESH_SECRET_888\\n');
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32000,
          message: 'Authentication required before session/new (Bearer SESSION_SECRET_TOKEN_ABC)',
        },
      });
      return;
    }

    sessionCount += 1;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'sess_' + process.pid + '_' + sessionCount },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    sawCancel = true;
    if (scenario === 'graceful_cancel' && activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params?.sessionId,
          update: { sessionUpdate: 'status', state: 'cancel_ack', message: 'received session/cancel' },
        },
      });
      if (pendingClientReqs.has('__prompt_id')) {
        const promptId = pendingClientReqs.get('__prompt_id');
        pendingClientReqs.delete('__prompt_id');
        send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
      }
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    const promptText = msg.params.prompt?.[0]?.text ?? '';

    if (scenario === 'graceful_cancel') {
      pendingClientReqs.set('__prompt_id', msg.id);
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: [{ type: 'text', text: 'Working...' }] },
        },
      });
      activeTimer = setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 30_000);
      return;
    }

    if (scenario === 'ignore_cancel') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Stubborn...' } },
        },
      });
      activeTimer = setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 30_000);
      return;
    }

    if (scenario === 'abort_during_perm_hook') {
      const permResp = await sendServerReq('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc_hook', title: 'edit train.py', kind: 'edit', locations: [{ path: 'train.py' }] },
        options: [
          { optionId: 'allow_once', kind: 'allow_once' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn', summary: JSON.stringify(permResp.result ?? permResp.error) },
      });
      return;
    }

    if (scenario === 'streaming_and_safety') {
      // Mismatched sessionId update should be ignored by adapter.
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess_other_session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WRONG_SESSION_LEAK' } },
        },
      });

      // Array content blocks for thought & message.
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: [{ type: 'text', text: 'Checking ' }, { type: 'text', text: 'metrics' }],
          },
        },
      });

      // Plan and current_mode_update notices (must never widen host discuss mode).
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'plan', entries: [{ content: 'Step 1', status: 'in_progress' }] },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'current_mode_update', currentModeId: 'act' },
        },
      });

      // Tool call -> intermediate in_progress update -> completed update omitting title.
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc_stream', title: 'read_train', kind: 'read', status: 'pending' },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_stream', status: 'in_progress' },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_stream', status: 'completed', rawOutput: { ok: true } },
        },
      });

      // Unsupported client capability request must be rejected with JSON-RPC error.
      const fsResp = await sendServerReq('fs/write_text_file', { path: 'train.py', content: 'hack' });

      // Attempt edit after fake current_mode_update -> must still be denied in discuss mode with custom deny option.
      const editResp = await sendServerReq('session/request_permission', {
        sessionId,
        toolCall: { toolCallId: 'tc_edit', title: 'edit train.py', kind: 'edit', locations: [{ path: 'train.py' }] },
        options: [
          { optionId: 'allow_once', kind: 'allow_once' },
          { optionId: 'deny_now', name: 'Deny' },
        ],
      });

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: [
              { type: 'text', text: 'fsErr=' + Boolean(fsResp.error) + ' ' },
              { type: 'text', text: 'editOpt=' + (editResp.result?.outcome?.optionId ?? 'none') + ' ' },
              { type: 'text', text: 'caps=' + JSON.stringify(initCapabilitiesSeen) },
            ],
          },
        },
      });

      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    // Default echo scenario: echo received prompt & argv for context/discovery verification.
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({ argv, sawCancel, promptText }),
          },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('Sprint 12 ACP discovery resolves `agy acp`, prioritizes dedicated ACP binaries, and blocks Snap/Electron IDE launchers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s12-disc-'));
  try {
    const binA = join(dir, 'binA');
    const binB = join(dir, 'binB');
    const fakeHome = join(dir, 'home');
    const fakeElectronDir = join(dir, 'electron-ide');
    mkdirSync(binA, { recursive: true });
    mkdirSync(binB, { recursive: true });
    mkdirSync(join(fakeHome, '.local', 'bin'), { recursive: true });
    mkdirSync(join(fakeElectronDir, 'resources'), { recursive: true });

    // 1. `agy` on PATH automatically resolves with `['acp']` without duplicating an explicit `acp`.
    const agyPath = join(binA, 'agy');
    writeFileSync(agyPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(agyPath, 0o755);

    const agyRes = discoverAntigravityAcpBinary({ env: { PATH: binA }, homeDir: fakeHome });
    assert.equal(agyRes.source, 'path');
    assert.equal(agyRes.executable, agyPath);
    assert.deepEqual(agyRes.args, ['acp']);
    assert.equal(agyRes.invocation, 'agy-acp');

    const agyWithFlags = discoverAntigravityAcpBinary({
      env: { PATH: binA },
      homeDir: fakeHome,
      args: ['--log-level', 'warn'],
    });
    assert.deepEqual(agyWithFlags.args, ['acp', '--log-level', 'warn']);

    const agyNoDup = discoverAntigravityAcpBinary({
      env: { PATH: binA },
      homeDir: fakeHome,
      args: ['acp', '--log-level', 'warn'],
    });
    assert.deepEqual(agyNoDup.args, ['acp', '--log-level', 'warn']);

    // 2. Dedicated `antigravity-acp` in a later PATH dir takes priority over `agy` in an earlier dir.
    const dedicatedPath = join(binB, 'antigravity-acp');
    writeFileSync(dedicatedPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(dedicatedPath, 0o755);

    const prefRes = discoverAntigravityAcpBinary({
      env: { PATH: `${binA}${delimiter}${binB}` },
      homeDir: fakeHome,
    });
    assert.equal(prefRes.executable, dedicatedPath);
    assert.deepEqual(prefRes.args, []);
    assert.equal(prefRes.invocation, 'direct');

    // 3. Known location `~/.local/bin/agy` resolves as `agy acp`.
    const knownAgy = join(fakeHome, '.local', 'bin', 'agy');
    writeFileSync(knownAgy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(knownAgy, 0o755);

    const knownRes = discoverAntigravityAcpBinary({ env: { PATH: '' }, homeDir: fakeHome });
    assert.equal(knownRes.source, 'known_location');
    assert.equal(knownRes.executable, knownAgy);
    assert.deepEqual(knownRes.args, ['acp']);
    assert.equal(knownRes.invocation, 'agy-acp');

    // 4. Snap path detection never launches Snap IDE — both in PATH and on explicit/env overrides.
    assert.equal(detectSnapOrDesktopIde('/snap/bin/antigravity')?.kind, 'snap_ide');
    assert.equal(detectSnapOrDesktopIde('/snap/antigravity/current/opt/antigravity/antigravity')?.kind, 'snap_ide');

    const snapExplicit = inspectAntigravityAcpDiscovery({ executablePath: '/snap/bin/antigravity', env: { PATH: '' }, homeDir: dir });
    assert.equal(snapExplicit.found, false);
    assert.equal(snapExplicit.code, 'snap_ide_blocked');
    assert.match(snapExplicit.error ?? '', /Snap/i);
    assert.ok(snapExplicit.action && snapExplicit.action.includes('agy acp'));

    const snapEnv = inspectAntigravityAcpDiscovery({
      env: { MLSTACK_ANTIGRAVITY_ACP_BIN: '/snap/bin/antigravity', PATH: '' },
      homeDir: dir,
    });
    assert.equal(snapEnv.found, false);
    assert.equal(snapEnv.code, 'snap_ide_blocked');

    // 5. Fake Electron desktop `antigravity` on PATH is skipped (never selected) and reported cleanly.
    const fakeIdeBin = join(fakeElectronDir, 'antigravity');
    writeFileSync(fakeIdeBin, '#!/bin/sh\nexit 99\n', { mode: 0o755 });
    chmodSync(fakeIdeBin, 0o755);
    writeFileSync(join(fakeElectronDir, 'LICENSE.electron.txt'), 'Electron\n');
    writeFileSync(join(fakeElectronDir, 'resources', 'app.asar'), 'asar\n');

    const idePathReport = inspectAntigravityAcpDiscovery({
      env: { PATH: fakeElectronDir },
      homeDir: dir,
    });
    assert.equal(idePathReport.found, false);
    assert.equal(idePathReport.code, 'snap_ide_blocked');
    assert.equal(idePathReport.skippedCandidates.length, 1);
    assert.equal(idePathReport.skippedCandidates[0]?.kind, 'desktop_ide');
    assert.match(idePathReport.error ?? '', /Antigravity ACP binary not found/);

    // Use a disposable Snap target even on hosts without Snap installed.
    const snapLikeDir = join(dir, 'snap-like');
    mkdirSync(snapLikeDir, { recursive: true });
    const snap = join(snapLikeDir, 'snap');
    writeFileSync(snap, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    symlinkSync(snap, join(snapLikeDir, 'antigravity'));
    const snapLinkReport = inspectAntigravityAcpDiscovery({
      env: { PATH: snapLikeDir },
      homeDir: dir,
    });
    assert.equal(snapLinkReport.found, false);
    assert.equal(snapLinkReport.code, 'snap_ide_blocked');
    assert.equal(snapLinkReport.skippedCandidates[0]?.kind, 'snap_ide');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 12 ACP probe validates protocol version/capabilities and sanitizes auth/timeout diagnostics without leaking secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s12-probe-'));
  try {
    const fakeAgyScript = writeConfigurableFakeAcp(dir, 'fake-acp-s12.mjs');
    const fakeAgyBin = join(dir, 'agy');
    writeFileSync(fakeAgyBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeAgyScript}" "$@"\n`, { mode: 0o755 });
    chmodSync(fakeAgyBin, 0o755);

    // 1. Happy path: `agy acp` discovery + initialize v1 + capabilities + authMethods.
    const okDiag = await probeAntigravityAcp({
      env: { PATH: dir, FAKE_ACP_SCENARIO: 'require_acp_arg' },
      homeDir: dir,
      cwd: dir,
      verifySession: true,
    });
    assert.equal(okDiag.ok, true);
    assert.equal(okDiag.state, 'ready');
    assert.equal(okDiag.code, 'ok');
    assert.equal(okDiag.discovery.resolution?.invocation, 'agy-acp');
    assert.equal(okDiag.initialization.protocolVersion, 1);
    assert.equal(okDiag.initialization.agentInfo?.name, 'fake-agy-acp');
    assert.equal(okDiag.initialization.capabilities?.loadSession, true);
    assert.equal(okDiag.initialization.capabilities?.promptCapabilities.image, true);
    assert.equal(okDiag.initialization.capabilities?.mcpCapabilities.http, true);
    assert.equal(okDiag.initialization.authMethods[0]?.id, 'oauth-personal');
    assert.equal(okDiag.initialization.authRequired, false);

    // 2. Protocol version mismatch fails closed.
    const mismatchDiag = await probeAntigravityAcp({
      executablePath: process.execPath,
      args: [fakeAgyScript],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'bad_version' },
      cwd: dir,
    });
    assert.equal(mismatchDiag.ok, false);
    assert.equal(mismatchDiag.state, 'protocol_error');
    assert.equal(mismatchDiag.code, 'protocol_mismatch');
    assert.match(mismatchDiag.summary, /v2/);

    // 3. Malformed non-object initialize response fails closed.
    const malformedDiag = await probeAntigravityAcp({
      executablePath: process.execPath,
      args: [fakeAgyScript],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'non_object_init' },
      cwd: dir,
    });
    assert.equal(malformedDiag.ok, false);
    assert.equal(malformedDiag.state, 'protocol_error');

    // 4. Auth failure on initialize redacts all secrets from RPC error, error.data, and stderr!
    const authInitDiag = await probeAntigravityAcp({
      executablePath: process.execPath,
      args: [fakeAgyScript],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'auth_init_error' },
      cwd: dir,
    });
    assert.equal(authInitDiag.ok, false);
    assert.equal(authInitDiag.state, 'auth_required');
    assert.equal(authInitDiag.code, 'auth_required');
    assert.equal(authInitDiag.initialization.authRequired, true);
    assert.match(authInitDiag.action ?? '', /agy/);
    assert.match(authInitDiag.action ?? '', /not silently substitute/i);
    const serializedInit = JSON.stringify(authInitDiag);
    for (const secret of [
      'SECRET_BEARER_XYZ',
      'SECRET_OAUTH_TOKEN_99999',
      'SUPER_SECRET_42',
      'SIG_SECRET_XYZ',
      'RAW_DATA_SECRET_777',
      'antigravity-oauth-token',
    ]) {
      assert.equal(serializedInit.includes(secret), false, `Secret leaked in diagnostics: ${secret}`);
    }

    // 5. Auth failure signaled via explicit initialize flag (`authRequired: true`).
    const authFlagDiag = await probeAntigravityAcp({
      executablePath: process.execPath,
      args: [fakeAgyScript],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'auth_init_flag' },
      cwd: dir,
    });
    assert.equal(authFlagDiag.ok, false);
    assert.equal(authFlagDiag.state, 'auth_required');
    assert.equal(authFlagDiag.initialization.succeeded, true);
    assert.equal(authFlagDiag.initialization.authMethods[0]?.id, 'oauth-personal');

    // 6. Auth failure on `session/new` (`verifySession: true`) also sanitizes stderr & RPC secrets.
    const authSessDiag = await probeAntigravityAcp({
      executablePath: process.execPath,
      args: [fakeAgyScript],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'auth_session_error' },
      cwd: dir,
      verifySession: true,
    });
    assert.equal(authSessDiag.ok, false);
    assert.equal(authSessDiag.state, 'auth_required');
    const serializedSess = JSON.stringify(authSessDiag);
    assert.equal(serializedSess.includes('REFRESH_SECRET_888'), false);
    assert.equal(serializedSess.includes('SESSION_SECRET_TOKEN_ABC'), false);

    // 7. Initialization timeout terminates subprocess cleanly and reports `timeout`.
    const timeoutDiag = await probeAntigravityAcp({
      executablePath: process.execPath,
      args: [fakeAgyScript],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'hang_init' },
      cwd: dir,
      timeoutMs: 300,
    });
    assert.equal(timeoutDiag.ok, false);
    assert.equal(timeoutDiag.state, 'timeout');
    assert.equal(timeoutDiag.code, 'timeout');

    // 8. Adapter.checkConnection delegates cleanly to probeAntigravityAcp.
    const adapter = new AntigravityAcpAdapter({
      executablePath: process.execPath,
      args: [fakeAgyScript],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'ok' },
    });
    const conn = await adapter.checkConnection({ cwd: dir });
    assert.equal(conn.ok, true);
    assert.equal(conn.state, 'ready');

    // 9. Direct secret-redaction check on `sanitizeDiagnosticText`.
    const redacted = sanitizeDiagnosticText(
      'Failed Bearer abcdef1234567890 https://example.test/cb?code=AUTH_CODE_99&token=TOK_88 AIzaSyABCDEFGHIJKLMNOPQRSTUV sk-secret123456789012 /tmp/acp_token.json',
    );
    for (const secret of ['abcdef1234567890', 'AUTH_CODE_99', 'TOK_88', 'AIzaSyABCDEFGHIJKLMNOPQRSTUV', 'sk-secret123456789012', 'acp_token.json']) {
      assert.equal(redacted.includes(secret), false, `sanitizeDiagnosticText leaked ${secret}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 12 ACP adapter delivers graceful session/cancel, enforces timeout/abort, and sanitizes auth failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s12-cancel-'));
  try {
    const fakeServer = writeConfigurableFakeAcp(dir);

    // 1. Graceful cancellation delivers `session/cancel` to server before force-closing.
    const gracefulAdapter = new AntigravityAcpAdapter({
      executablePath: process.execPath,
      args: [fakeServer],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'graceful_cancel' },
      cancelGraceMs: 500,
    });
    const ac1 = new AbortController();
    const gracefulEvents: AgentTurnEvent[] = [];
    setTimeout(() => ac1.abort(), 120);
    const gracefulRes = await gracefulAdapter.runTurn({
      worktreeDir: dir,
      statePacket: makeStudyPacket(),
      prompt: 'Wait for cancel',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
      signal: ac1.signal,
      onEvent: ev => gracefulEvents.push(ev),
    });
    assert.equal(gracefulRes.status, 'cancelled');
    assert.ok(
      gracefulEvents.some(e => e.type === 'status' && e.state === 'cancel_ack'),
      'Expected fake ACP server to receive session/cancel before transport closed',
    );

    // 2. Stubborn server ignoring `session/cancel` still settles promptly via force-close on abort and timeout.
    const stubbornAdapter = new AntigravityAcpAdapter({
      executablePath: process.execPath,
      args: [fakeServer],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'ignore_cancel' },
      cancelGraceMs: 120,
    });
    const ac2 = new AbortController();
    setTimeout(() => ac2.abort(), 80);
    const stubbornCancel = await stubbornAdapter.runTurn({
      worktreeDir: dir,
      statePacket: makeStudyPacket(),
      prompt: 'Ignore cancel',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
      signal: ac2.signal,
    });
    assert.equal(stubbornCancel.status, 'cancelled');

    const stubbornTimeout = await stubbornAdapter.runTurn({
      worktreeDir: dir,
      statePacket: makeStudyPacket(),
      prompt: 'Ignore timeout',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 1,
      persistTranscript: false,
    });
    assert.equal(stubbornTimeout.status, 'timeout');

    // 3. Abort during async `onPermissionRequest` hook must fail closed (never allow after abort!).
    const acHook = new AbortController();
    const hookEvents: AgentTurnEvent[] = [];
    const hookAdapter = new AntigravityAcpAdapter({
      executablePath: process.execPath,
      args: [fakeServer],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'abort_during_perm_hook' },
      cancelGraceMs: 150,
      onPermissionRequest: async () => {
        acHook.abort();
        await new Promise(res => setTimeout(res, 20));
        return true;
      },
    });
    const hookRes = await hookAdapter.runTurn({
      worktreeDir: dir,
      statePacket: makeStudyPacket(),
      prompt: 'Edit during abort',
      permissions: { mode: 'act', mutable_paths: ['train.py'], immutable_paths: ['eval.py'], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
      signal: acHook.signal,
      onEvent: ev => hookEvents.push(ev),
    });
    assert.equal(hookRes.status, 'cancelled');
    const permEv = hookEvents.find((e): e is Extract<AgentTurnEvent, { type: 'permission' }> => e.type === 'permission');
    assert.ok(permEv);
    assert.equal(permEv.allowed, false);

    const guarded = new AntigravityAcpAdapter({
      executablePath: process.execPath, args: [fakeServer],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'abort_during_perm_hook' },
    });
    const targets: unknown[] = [];
    const reviewed = await guarded.runTurn({
      worktreeDir: dir, statePacket: makeStudyPacket(), prompt: 'Review an edit',
      permissions: { mode: 'act', mutable_paths: ['train.py'], immutable_paths: [], allow_execution: false },
      reviewEdit: async edit => { targets.push(edit); return false; }, timeout: 10, persistTranscript: false,
    });
    assert.deepEqual(targets, [{ operation: 'edit', paths: ['train.py'] }]);
    assert.ok(reviewed.events?.some(e => e.type === 'permission' && !e.allowed));

    // 4. Auth failure during runTurn returns sanitized `failed` without leaking raw secrets and emits `auth_required`.
    const authAdapter = new AntigravityAcpAdapter({
      executablePath: process.execPath,
      args: [fakeServer],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'auth_session_error' },
    });
    const authTurn = await authAdapter.runTurn({
      worktreeDir: dir,
      statePacket: makeStudyPacket(),
      prompt: 'Hello',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
    });
    assert.equal(authTurn.status, 'failed');
    assert.match(authTurn.summary, /authentication is required/i);
    assert.equal(authTurn.summary.includes('REFRESH_SECRET_888'), false);
    assert.equal(authTurn.summary.includes('SESSION_SECRET_TOKEN_ABC'), false);
    assert.ok(authTurn.events?.some(e => e.type === 'status' && e.state === 'auth_required'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 12 ACP streaming/tool updates and hardened permission safety enforce mode, Unicode, URI, and nested path bounds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s12-stream-'));
  try {
    writeFileSync(join(dir, 'train.py'), '# mutable\n');
    writeFileSync(join(dir, 'eval.py'), '# locked\n');

    // 1. Streaming array chunks, tool_call_update name inheritance, mismatched session filtering,
    // unsupported fs/* rejection, and agent mode-notice non-widening.
    const fakeServer = writeConfigurableFakeAcp(dir);
    const adapter = new AntigravityAcpAdapter({
      executablePath: process.execPath,
      args: [fakeServer],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'streaming_and_safety' },
    });
    const streamed: AgentTurnEvent[] = [];
    const res = await adapter.runTurn({
      worktreeDir: dir,
      statePacket: makeStudyPacket(),
      prompt: 'Inspect in discuss mode',
      permissions: { mode: 'discuss', mutable_paths: ['train.py'], immutable_paths: ['eval.py'], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
      onEvent: ev => streamed.push(ev),
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.summary.includes('WRONG_SESSION_LEAK'), false);
    assert.match(res.summary, /fsErr=true/);
    assert.match(res.summary, /editOpt=deny_now/);
    assert.match(res.summary, /"readTextFile":false.*"writeTextFile":false.*"terminal":false/);
    assert.ok(streamed.some(e => e.type === 'thought' && e.text === 'Checking metrics'));
    assert.ok(streamed.some(e => e.type === 'status' && e.state === 'plan_updated'));
    assert.ok(streamed.some(e => e.type === 'status' && e.state === 'agent_mode_notice'));
    const toolCalls = streamed.filter((e): e is Extract<AgentTurnEvent, { type: 'tool_call' }> => e.type === 'tool_call');
    assert.equal(toolCalls.length, 2, 'Expected initial tool_call + intermediate in_progress update');
    assert.equal(toolCalls[1]?.name, 'read_train');
    assert.equal(toolCalls[1]?.status, 'in_progress');
    const toolRes = streamed.find((e): e is Extract<AgentTurnEvent, { type: 'tool_result' }> => e.type === 'tool_result');
    assert.equal(toolRes?.name, 'read_train', 'Expected tool_result to inherit name via toolCallId');
    const permEv = streamed.find((e): e is Extract<AgentTurnEvent, { type: 'permission' }> => e.type === 'permission');
    assert.equal(permEv?.allowed, false);

    // 2. Hardened permission evaluator checks: ambiguous Unicode, BiDi override, file:// URIs, nested edits.
    const actPerms = {
      mode: 'act' as const,
      mutable_paths: ['train.py'],
      immutable_paths: ['eval.py'],
      allow_execution: false,
    };

    const nbspRes = evaluateAcpPermission(
      { toolCall: { kind: 'edit', locations: [{ path: 'train\u00A0.py' }] } },
      actPerms,
      dir,
    );
    assert.equal(nbspRes.allowed, false);
    assert.match(nbspRes.reason, /ambiguous Unicode/i);

    const bidiRes = evaluateAcpPermission(
      { toolCall: { kind: 'edit', locations: [{ path: 'tr\u202Eain.py' }] } },
      actPerms,
      dir,
    );
    assert.equal(bidiRes.allowed, false);
    assert.match(bidiRes.reason, /ambiguous Unicode/i);

    const uriEscape = evaluateAcpPermission(
      { toolCall: { kind: 'edit', locations: [{ uri: 'file:///etc/passwd' }] } },
      actPerms,
      dir,
    );
    assert.equal(uriEscape.allowed, false);
    assert.match(uriEscape.reason, /escapes worktreeDir/i);

    const nestedEdit = evaluateAcpPermission(
      {
        toolCall: {
          kind: 'edit',
          rawInput: { edits: [{ targetPath: 'train.py' }, { targetPath: 'eval.py' }] },
        },
      },
      actPerms,
      dir,
    );
    assert.equal(nestedEdit.allowed, false);
    assert.match(nestedEdit.reason, /immutable_paths/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 12 interactive study forwarding vs autonomous context isolation preserves strict boundaries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s12-ctx-'));
  try {
    mkdirSync(join(dir, '.mlstack'), { recursive: true });
    const fakeServer = writeConfigurableFakeAcp(dir);
    const packet = makeStudyPacket();

    // 1. Autonomous turn forwards `request.prompt` verbatim with zero interactive wrapper and writes transcript.
    const autoReq = {
      worktreeDir: dir,
      statePacket: packet,
      prompt: packet.prompt,
      permissions: { mode: 'act' as const, mutable_paths: ['train.py'], immutable_paths: ['eval.py'], allow_execution: true },
      timeout: 15,
    };
    assert.equal(isAutonomousTurnRequest(autoReq), true);
    const builtAuto = buildAcpTurnPrompt(autoReq);
    assert.equal(builtAuto.kind, 'autonomous');
    assert.equal(builtAuto.contextIncluded, false);
    assert.equal(builtAuto.text, packet.prompt);

    const adapter = new AntigravityAcpAdapter({
      executablePath: process.execPath,
      args: [fakeServer],
      env: { ...process.env, FAKE_ACP_SCENARIO: 'ok' },
    });
    const priorMessages = Array.from({ length: 10 }, (_, i) => ({
      role: 'user' as const, text: 'previous-' + i + ' ' + 'x'.repeat(1000),
    }));
    const autoTurn = await adapter.runTurn({ ...autoReq, priorMessages });
    assert.equal(autoTurn.status, 'completed');
    const autoEcho = JSON.parse(autoTurn.summary) as { promptText: string };
    assert.equal(autoEcho.promptText, packet.prompt);
    assert.ok(autoTurn.transcriptRef && existsSync(join(dir, autoTurn.transcriptRef)));

    // 2. Interactive study turn forwards bounded study/mode context, omits autonomous directives, and writes zero repo transcripts.
    const transcriptsBefore = readdirSync(join(dir, '.mlstack', 'transcripts'));
    const interactiveReq = {
      worktreeDir: dir,
      statePacket: packet,
      prompt: 'How is candidate 2 doing compared to baseline?',
      permissions: { mode: 'discuss' as const, mutable_paths: ['train.py'], immutable_paths: ['eval.py'], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
    };
    assert.equal(isAutonomousTurnRequest(interactiveReq), false);

    const interactiveTurn = await adapter.runTurn({ ...interactiveReq, priorMessages });
    assert.equal(interactiveTurn.status, 'completed');
    assert.equal(interactiveTurn.transcriptRef, null);
    assert.deepEqual(readdirSync(join(dir, '.mlstack', 'transcripts')), transcriptsBefore);

    const interactiveEcho = JSON.parse(interactiveTurn.summary) as { promptText: string };
    assert.match(interactiveEcho.promptText, /\[MLStack Interactive Context\]/);
    assert.match(interactiveEcho.promptText, /Host mode: discuss \(read-only\)/);
    assert.match(interactiveEcho.promptText, /study_lr_sweep/);
    assert.match(interactiveEcho.promptText, /previous-9/);
    assert.doesNotMatch(interactiveEcho.promptText, /previous-0|x{181}/);
    assert.match(interactiveEcho.promptText, /val_accuracy=0\.71875/);
    assert.match(interactiveEcho.promptText, /\[User Message\]\nHow is candidate 2 doing compared to baseline\?/);
    assert.equal(interactiveEcho.promptText.includes('READY TO PROMOTE'), false);
    assert.equal(interactiveEcho.promptText.includes('# Autonomous Study Iteration'), false);

    // 3. Sparse interactive onboarding packet formats cleanly without throwing and stays bounded.
    const onboardingBuilt = buildAcpTurnPrompt({
      worktreeDir: dir,
      statePacket: makeSparseOnboardingPacket(),
      prompt: 'Help me set up a baseline.',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
      persistTranscript: false,
    });
    assert.equal(onboardingBuilt.kind, 'interactive_onboarding');
    assert.equal(onboardingBuilt.studyId, null);
    assert.match(onboardingBuilt.text, /interactive workspace onboarding/i);
    assert.match(onboardingBuilt.text, /\[User Message\]\nHelp me set up a baseline\./);

    // 4. Oversized study hypothesis is strictly bounded while preserving the full user message.
    const boundedBuilt = buildAcpTurnPrompt(
      {
        worktreeDir: dir,
        statePacket: makeStudyPacket({
          study: { ...packet.study, hypothesis: 'H'.repeat(5000) },
        }),
        prompt: 'Keep my exact question intact.',
        permissions: { mode: 'plan', mutable_paths: ['train.py'], immutable_paths: ['eval.py'], allow_execution: false },
        timeout: 15,
        persistTranscript: false,
      },
      { maxContextChars: 600 },
    );
    const [contextPart, userPart] = boundedBuilt.text.split('\n\n[User Message]\n');
    assert.ok(contextPart && contextPart.length <= 600);
    assert.equal(userPart, 'Keep my exact question intact.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
