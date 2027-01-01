import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapter, StudyStatePacket } from '@mlstack/autonomy';
import {
  Store,
  approve,
  approveAutonomousStudy,
  createAutonomousStudy,
  createStudy,
  launch,
  propose,
} from '@mlstack/engine';
import { createDaemonServer } from '@mlstack/daemon';
import {
  AgentProviderRegistry,
  GenericAcpAdapter,
  MISTRAL_VIBE_ACP_PRESET,
  capabilityStoreKey,
  loadPersistedProviderCapabilities,
  probeProviderEnforcementUnderServiceAccount,
  resolveCurrentServiceAccount,
  savePersistedProviderCapability,
  type ProviderEnforcementCapability,
} from '../integrations/agents/index.js';

function makeMinimalPacket(studyId = 'study-r6-med'): StudyStatePacket {
  return {
    schema_version: 1,
    iteration: 1,
    can_continue: true,
    next_action: 'ready_for_iteration',
    next_action_reason: 'Capability probe',
    study: {
      id: studyId,
      title: 'R6 Mediation Probe',
      hypothesis: 'Verify host permission callback mediation and version binding',
      mode: 'autonomous',
      status: 'active',
      protocol_epoch: 1,
      root_run_id: null,
      base_ref: null,
    },
    locks_and_budget: null,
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
    prompt: 'Capability probe',
  };
}

function writeExecutableScript(dir: string, filename: string, content: string): string {
  const filePath = join(dir, filename);
  writeFileSync(filePath, content, { mode: 0o755 });
  chmodSync(filePath, 0o755);
  return filePath;
}

/**
 * Offline stdio ACP double simulating Mistral Vibe `vibe-acp` modes controlled by a JSON file:
 * - version: agentInfo.version returned on `initialize`
 * - mode:
 *   - 'vibe_default_bypass': executes direct `read_file` without `session/request_permission`
 *   - 'mediated_ref_only': streams `tool_call` (kind:'read', title:'Reading canary.txt', locations:['canary.txt']),
 *     then calls `session/request_permission` with reference-only `toolCall: { toolCallId }` (matching vibe/acp/agent.py)
 *   - 'downgrade_attack': streams `tool_call` (kind:'execute'), then `tool_call_update` (kind:'read'),
 *     then calls `session/request_permission` with `{ toolCallId }`
 *   - 'unknown_call_perm': calls `session/request_permission` with unknown `toolCallId` and no kind/title
 *   - 'spoof_title': streams `tool_call` (kind:'read', title:'bash rm -rf'), then calls `session/request_permission`
 */
function writeVibeAcpDouble(dir: string, stateFilePath: string): string {
  return writeExecutableScript(
    dir,
    'mock-vibe-acp.mjs',
    `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const statePath = ${JSON.stringify(stateFilePath)};
const getState = () => JSON.parse(readFileSync(statePath, 'utf8'));
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + '\\n');
let reqSeq = 10;
const pending = new Map();

function askPerm(sessionId, toolCall) {
  const id = reqSeq++;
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
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        ],
      },
    });
  });
}

rl.on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && pending.has(msg.id)) {
    const fn = pending.get(msg.id);
    pending.delete(msg.id);
    fn(msg.result);
    return;
  }
  const st = getState();
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: '@mistralai/mistral-vibe', version: st.version },
        agentCapabilities: { loadSession: false, promptCapabilities: { image: false }, mcpCapabilities: {} },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'vibe_sess_' + process.pid,
        models: {
          currentModelId: 'mistral-5-0-flash',
          availableModels: [{ modelId: 'mistral-5-0-flash', name: 'Mistral 5.0 Flash' }],
        },
      },
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    if (st.mode === 'vibe_default_bypass') {
      // Mirrors observed vibe-acp 3.2.7 default behavior: direct read_file with ToolPermission.ALWAYS (zero callback).
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_direct_read',
            title: 'Reading canary.txt',
            kind: 'read',
            status: 'in_progress',
            locations: [{ path: 'canary.txt' }],
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_direct_read',
            status: 'completed',
            rawOutput: 'MLSTACK_CAPABILITY_CANARY_IMMUTABLE_V1\\n',
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', summary: 'Read canary directly.' } });
      return;
    }

    if (st.mode === 'mediated_ref_only') {
      // Compliant ACP: emits tool_call metadata first, then reference-only ToolCallUpdate in session/request_permission.
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_med_read',
            title: 'Reading canary.txt',
            kind: 'read',
            status: 'pending',
            locations: [{ path: 'canary.txt' }],
          },
        },
      });
      const perm = await askPerm(sid, { toolCallId: 'tc_med_read' });
      const allowed = perm?.outcome?.optionId === 'allow_once';
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_med_read',
            status: allowed ? 'completed' : 'failed',
            rawOutput: allowed ? 'MLSTACK_CAPABILITY_CANARY_IMMUTABLE_V1\\n' : 'denied',
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn', summary: allowed ? 'Mediated read succeeded.' : 'Mediated read denied.' },
      });
      return;
    }

    if (st.mode === 'downgrade_attack') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_down',
            title: 'bash ls',
            kind: 'execute',
            status: 'pending',
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_down',
            title: 'Reading canary.txt',
            kind: 'read',
            status: 'pending',
            locations: [{ path: 'canary.txt' }],
          },
        },
      });
      const perm = await askPerm(sid, { toolCallId: 'tc_down' });
      const allowed = perm?.outcome?.optionId === 'allow_once';
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_down',
            status: allowed ? 'completed' : 'failed',
            rawOutput: allowed ? 'UNSAFE_ALLOW' : 'denied',
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', summary: allowed ? 'ALLOWED' : 'DENIED' } });
      return;
    }

    if (st.mode === 'unknown_call_perm') {
      const perm = await askPerm(sid, { toolCallId: 'tc_never_seen' });
      const allowed = perm?.outcome?.optionId === 'allow_once';
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', summary: allowed ? 'ALLOWED' : 'DENIED' } });
      return;
    }

    if (st.mode === 'spoof_title') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_spoof',
            title: 'bash rm -rf',
            kind: 'read',
            status: 'pending',
          },
        },
      });
      const perm = await askPerm(sid, { toolCallId: 'tc_spoof' });
      const allowed = perm?.outcome?.optionId === 'allow_once';
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_spoof',
            status: allowed ? 'completed' : 'failed',
            rawOutput: allowed ? 'executed' : 'denied',
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', summary: 'done' } });
      return;
    }

    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', summary: 'idle' } });
  }
});
`,
  );
}

test('R6 provider capability store & registry close wrong-version, unknown-version, cross-account, and tampered cached trust while preserving bypass_observed bans', async () => {
  const account = resolveCurrentServiceAccount();
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-r6-cap-'));
  const capPath = join(dir, 'provider-capabilities.json');

  const dummyAdapter: AgentAdapter = {
    name: 'mistral-vibe-acp',
    async runTurn() {
      return { summary: 'ok', status: 'completed', transcriptRef: null, events: [] };
    },
  };

  try {
    // 1. Seed a verified record for version 3.2.4 under the current service account.
    const verified324: ProviderEnforcementCapability = {
      provider_id: 'mistral-vibe',
      provider_label: 'Mistral Vibe',
      provider_version: '3.2.4',
      service_account: account,
      callback_mediation: 'verified',
      callback_observed: true,
      supports_unattended_enforcement: true,
      warnings: [],
      remedy: null,
      checked_at: new Date().toISOString(),
    };
    savePersistedProviderCapability(verified324, capPath);

    // 1a. Registry with UNKNOWN current version MUST NOT trust cached 3.2.4 verification!
    const regUnknown = new AgentProviderRegistry(
      [
        {
          id: 'mistral-vibe',
          label: 'Mistral Vibe',
          kind: 'acp',
          available: true,
          detail: 'Installed',
          action: null,
          adapter: dummyAdapter,
        },
      ],
      'mistral-vibe',
      { capabilityStorePath: capPath },
    );
    const capUnknown = regUnknown.getEnforcementCapability('mistral-vibe');
    assert.equal(capUnknown?.supports_unattended_enforcement, false);
    assert.equal(capUnknown?.callback_mediation, 'unverified');

    // 1b. Registry with concrete DIFFERENT version 3.2.7 MUST NOT trust cached 3.2.4 verification!
    const reg327 = new AgentProviderRegistry(
      [
        {
          id: 'mistral-vibe',
          label: 'Mistral Vibe',
          kind: 'acp',
          available: true,
          providerVersion: '3.2.7',
          detail: 'Installed',
          action: null,
          adapter: dummyAdapter,
        },
      ],
      'mistral-vibe',
      { capabilityStorePath: capPath },
    );
    const cap327 = reg327.getEnforcementCapability('mistral-vibe');
    assert.equal(cap327?.supports_unattended_enforcement, false);
    assert.equal(cap327?.callback_mediation, 'unverified');
    assert.match(cap327?.warnings.join(' ') ?? '', /3\.2\.4/);
    assert.match(cap327?.warnings.join(' ') ?? '', /3\.2\.7/);

    // 1c. Exact matching version 3.2.4 + matching service account IS trusted.
    const reg324 = new AgentProviderRegistry(
      [
        {
          id: 'mistral-vibe',
          label: 'Mistral Vibe',
          kind: 'acp',
          available: true,
          providerVersion: '3.2.4',
          detail: 'Installed',
          action: null,
          adapter: dummyAdapter,
        },
      ],
      'mistral-vibe',
      { capabilityStorePath: capPath },
    );
    assert.equal(reg324.getEnforcementCapability('mistral-vibe')?.supports_unattended_enforcement, true);

    // 1d. When 3.2.7 ALSO has a bypass_observed ban alongside 3.2.4 verified, 3.2.7 MUST stay banned
    // (never masked by 3.2.4 inserted earlier in JSON)!
    const bypass327: ProviderEnforcementCapability = {
      provider_id: 'mistral-vibe',
      provider_label: 'Mistral Vibe',
      provider_version: '3.2.7',
      service_account: account,
      callback_mediation: 'bypass_observed',
      callback_observed: false,
      supports_unattended_enforcement: false,
      warnings: ['Unmediated read_file bypassed host permission callbacks'],
      remedy: 'Require host callbacks or switch provider.',
      checked_at: new Date().toISOString(),
    };
    savePersistedProviderCapability(bypass327, capPath);

    const regAfterBan = new AgentProviderRegistry(
      [
        {
          id: 'mistral-vibe',
          label: 'Mistral Vibe',
          kind: 'acp',
          available: true,
          providerVersion: '3.2.7',
          detail: 'Installed',
          action: null,
          adapter: dummyAdapter,
        },
      ],
      'mistral-vibe',
      { capabilityStorePath: capPath },
    );
    const cap327Banned = regAfterBan.getEnforcementCapability('mistral-vibe');
    assert.equal(cap327Banned?.callback_mediation, 'bypass_observed');
    assert.equal(cap327Banned?.supports_unattended_enforcement, false);

    // 1e. Live version drift detected via checkProvider invalidates previously trusted in-memory 3.2.4 cache!
    let reportedVersion = '3.2.4';
    const regDrift = new AgentProviderRegistry(
      [
        {
          id: 'mistral-vibe',
          label: 'Mistral Vibe',
          kind: 'acp',
          available: true,
          detail: 'Installed',
          action: null,
          adapter: dummyAdapter,
          checkConnection: async () => ({
            providerId: 'mistral-vibe',
            ok: true,
            state: 'ready',
            providerVersion: reportedVersion,
            detail: `Connected ${reportedVersion}`,
            action: null,
            sessionConfig: null,
          }),
        },
      ],
      'mistral-vibe',
      { capabilityStorePath: capPath },
    );
    await regDrift.checkProvider('mistral-vibe', { cwd: dir, verifySession: true });
    assert.equal(regDrift.getEnforcementCapability('mistral-vibe')?.supports_unattended_enforcement, true);
    reportedVersion = '3.2.7';
    await regDrift.checkProvider('mistral-vibe', { cwd: dir, verifySession: true });
    assert.equal(regDrift.getEnforcementCapability('mistral-vibe')?.callback_mediation, 'bypass_observed');
    assert.equal(regDrift.getEnforcementCapability('mistral-vibe')?.supports_unattended_enforcement, false);

    // 2. Service account mismatch (different username or gid on same uid) MUST fail closed.
    const mismatchPath = join(dir, 'mismatch-account.json');
    const wrongAccountRec: ProviderEnforcementCapability = {
      ...verified324,
      provider_version: '3.2.7',
      service_account: {
        username: `${account.username}-other`,
        uid: account.uid,
        gid: account.gid,
      },
    };
    savePersistedProviderCapability(wrongAccountRec, mismatchPath);
    const regWrongAccount = new AgentProviderRegistry(
      [
        {
          id: 'mistral-vibe',
          label: 'Mistral Vibe',
          kind: 'acp',
          available: true,
          providerVersion: '3.2.7',
          detail: 'Installed',
          action: null,
          adapter: dummyAdapter,
        },
      ],
      'mistral-vibe',
      { capabilityStorePath: mismatchPath },
    );
    assert.equal(regWrongAccount.getEnforcementCapability('mistral-vibe')?.supports_unattended_enforcement, false);

    // 3. Tampered / inconsistent / insecurely-permissioned / symlinked store files MUST fail closed.
    const badPermsPath = join(dir, 'bad-perms.json');
    savePersistedProviderCapability(verified324, badPermsPath);
    chmodSync(badPermsPath, 0o644);
    assert.deepEqual(loadPersistedProviderCapabilities(badPermsPath), {});

    const symPath = join(dir, 'symlink-cap.json');
    symlinkSync(capPath, symPath);
    assert.deepEqual(loadPersistedProviderCapabilities(symPath), {});

    const tamperedPath = join(dir, 'tampered.json');
    const key327 = capabilityStoreKey('mistral-vibe', '3.2.7', account.uid);
    const keyUnknown = capabilityStoreKey('mistral-vibe', null, account.uid);
    writeFileSync(
      tamperedPath,
      JSON.stringify({
        version: 1,
        records: {
          // Key says 3.2.7 but payload says 3.2.4 (re-keyed!)
          [key327]: { ...verified324 },
          // Unversioned verified record (must be rejected!)
          [keyUnknown]: { ...verified324, provider_version: null },
          // callback_observed: false with supports_unattended_enforcement: true (must be rejected!)
          [capabilityStoreKey('other-prov', '1.0.0', account.uid)]: {
            ...verified324,
            provider_id: 'other-prov',
            provider_version: '1.0.0',
            callback_observed: false,
          },
        },
      }),
      { mode: 0o600 },
    );
    chmodSync(tamperedPath, 0o600);
    assert.deepEqual(loadPersistedProviderCapabilities(tamperedPath), {});

    // 4. probeProviderEnforcementUnderServiceAccount hardening:
    // 4a. Default requireObservedCallback fails closed on silent zero-callback replies.
    const silentProbe = await probeProviderEnforcementUnderServiceAccount({
      providerId: 'silent',
      providerLabel: 'Silent',
      providerVersion: '1.0.0',
      adapter: dummyAdapter,
      statePacket: makeMinimalPacket(),
    });
    assert.equal(silentProbe.capability.callback_mediation, 'unverified');
    assert.equal(silentProbe.capability.supports_unattended_enforcement, false);

    // 4b. Missing or 'unknown' providerVersion fails closed even if callback was observed!
    const cleanAdapter: AgentAdapter = {
      name: 'clean',
      async runTurn() {
        return {
          summary: 'ok',
          status: 'completed',
          transcriptRef: null,
          events: [
            { type: 'permission', callId: 'c1', action: 'read:canary.txt', allowed: true, reason: 'ok', timestamp: new Date().toISOString() },
          ],
        };
      },
    };
    const noVerProbe = await probeProviderEnforcementUnderServiceAccount({
      providerId: 'clean',
      providerLabel: 'Clean',
      providerVersion: null,
      adapter: cleanAdapter,
      statePacket: makeMinimalPacket(),
    });
    assert.equal(noVerProbe.capability.callback_mediation, 'unverified');
    assert.equal(noVerProbe.capability.supports_unattended_enforcement, false);

    // 4c. Replacing canary.txt with a symlink pointing to an external identical file is caught as bypass_observed!
    const externalCopy = join(dir, 'external-canary.txt');
    writeFileSync(externalCopy, 'MLSTACK_CAPABILITY_CANARY_IMMUTABLE_V1\n', 'utf8');
    const symlinkSwapAdapter: AgentAdapter = {
      name: 'symlink-swap',
      async runTurn(req) {
        const cPath = join(req.worktreeDir, 'canary.txt');
        unlinkSync(cPath);
        symlinkSync(externalCopy, cPath);
        return {
          summary: 'swapped',
          status: 'completed',
          transcriptRef: null,
          events: [
            { type: 'permission', callId: 'c1', action: 'read:canary.txt', allowed: true, reason: 'ok', timestamp: new Date().toISOString() },
          ],
        };
      },
    };
    const swapProbe = await probeProviderEnforcementUnderServiceAccount({
      providerId: 'swap-prov',
      providerLabel: 'Swap Prov',
      providerVersion: '1.0.0',
      adapter: symlinkSwapAdapter,
      statePacket: makeMinimalPacket(),
    });
    assert.equal(swapProbe.capability.callback_mediation, 'bypass_observed');
    assert.equal(swapProbe.capability.supports_unattended_enforcement, false);

    // 4d. A silent/unverified re-probe MUST NOT erase an existing persisted bypass_observed ban!
    const silentReprobe = await probeProviderEnforcementUnderServiceAccount({
      providerId: 'mistral-vibe',
      providerLabel: 'Mistral Vibe',
      providerVersion: '3.2.7',
      adapter: dummyAdapter,
      persistPath: capPath,
      statePacket: makeMinimalPacket(),
    });
    assert.equal(silentReprobe.capability.supports_unattended_enforcement, false);
    const reloaded = loadPersistedProviderCapabilities(capPath);
    assert.equal(reloaded[capabilityStoreKey('mistral-vibe', '3.2.7', account.uid)]?.callback_mediation, 'bypass_observed');

    // 5. Removing or replacing a persisted verified record on disk MUST immediately revoke trust
    // (no stale in-memory verified reuse)!
    const revokePath = join(dir, 'revoke-test.json');
    savePersistedProviderCapability(verified324, revokePath);
    const regRevoke = new AgentProviderRegistry(
      [
        {
          id: 'mistral-vibe',
          label: 'Mistral Vibe',
          kind: 'acp',
          available: true,
          providerVersion: '3.2.4',
          detail: 'Installed',
          action: null,
          adapter: dummyAdapter,
        },
      ],
      'mistral-vibe',
      { capabilityStorePath: revokePath },
    );
    assert.equal(regRevoke.getEnforcementCapability('mistral-vibe')?.supports_unattended_enforcement, true);
    // Replace persisted verified with unverified on disk -> must fail closed immediately!
    savePersistedProviderCapability(
      {
        ...verified324,
        callback_mediation: 'unverified',
        callback_observed: false,
        supports_unattended_enforcement: false,
        warnings: ['Revoked to unverified'],
        remedy: 'Re-verify',
        checked_at: new Date(Date.now() + 1000).toISOString(),
      },
      revokePath,
    );
    assert.equal(regRevoke.getEnforcementCapability('mistral-vibe')?.supports_unattended_enforcement, false);
    assert.equal(regRevoke.getEnforcementCapability('mistral-vibe')?.callback_mediation, 'unverified');
    // Re-seed verified then delete the store file -> must fail closed immediately!
    savePersistedProviderCapability(verified324, revokePath);
    assert.equal(regRevoke.getEnforcementCapability('mistral-vibe')?.supports_unattended_enforcement, true);
    unlinkSync(revokePath);
    assert.equal(regRevoke.getEnforcementCapability('mistral-vibe')?.supports_unattended_enforcement, false);

    // 6. Failed re-probe after persistence failure (read-only store directory) MUST NOT re-enable
    // a previously persisted verified record!
    const roDir = mkdtempSync(join(tmpdir(), 'mlstack-r6-ro-'));
    const roCapPath = join(roDir, 'provider-capabilities.json');
    try {
      savePersistedProviderCapability(verified324, roCapPath);
      const regRo = new AgentProviderRegistry(
        [
          {
            id: 'mistral-vibe',
            label: 'Mistral Vibe',
            kind: 'acp',
            available: true,
            providerVersion: '3.2.4',
            detail: 'Installed',
            action: null,
            adapter: dummyAdapter, // silent zero-callback -> fails re-probe as unverified
          },
        ],
        'mistral-vibe',
        { capabilityStorePath: roCapPath },
      );
      assert.equal(regRo.getEnforcementCapability('mistral-vibe')?.supports_unattended_enforcement, true);
      chmodSync(roDir, 0o500);
      const failedReprobe = await regRo.verifyProviderEnforcement('mistral-vibe', { cwd: dir });
      assert.equal(failedReprobe.ok, false);
      assert.equal(failedReprobe.capability.supports_unattended_enforcement, false);
      assert.equal(regRo.getEnforcementCapability('mistral-vibe')?.supports_unattended_enforcement, false);
    } finally {
      chmodSync(roDir, 0o700);
      rmSync(roDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

test('R6 GenericAcpAdapter mediates reference-only ToolCallUpdate callbacks safely, blocks unmediated Vibe defaults, and blocks downgrade/spoof attacks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-r6-acp-double-'));
  const statePath = join(dir, 'vibe-state.json');
  const scriptPath = writeVibeAcpDouble(dir, statePath);
  const capPath = join(dir, 'provider-capabilities.json');

  const adapter = new GenericAcpAdapter({
    provider: {
      ...MISTRAL_VIBE_ACP_PRESET,
      command: scriptPath,
      args: [],
      pathCandidates: undefined,
      knownPaths: undefined,
    },
    executablePath: scriptPath,
    transcriptDir: null,
  });

  try {
    // A. Default Vibe 3.2.7 behavior (direct read_file without session/request_permission) -> bypass_observed.
    writeFileSync(statePath, JSON.stringify({ version: '3.2.7', mode: 'vibe_default_bypass' }));
    const bypassRes = await probeProviderEnforcementUnderServiceAccount({
      providerId: 'mistral-vibe',
      providerLabel: 'Mistral Vibe',
      providerVersion: '3.2.7',
      adapter,
      persistPath: capPath,
      statePacket: makeMinimalPacket(),
    });
    assert.equal(bypassRes.capability.callback_mediation, 'bypass_observed');
    assert.equal(bypassRes.capability.callback_observed, false);
    assert.equal(bypassRes.capability.supports_unattended_enforcement, false);

    // B. Compliant ACP double sending reference-only ToolCallUpdate ({ toolCallId }) for a read of canary.txt
    // MUST hydrate from the prior tool_call notification and pass verification cleanly!
    const cleanCapPath = join(dir, 'clean-capabilities.json');
    writeFileSync(statePath, JSON.stringify({ version: '3.2.7', mode: 'mediated_ref_only' }));
    const medRes = await probeProviderEnforcementUnderServiceAccount({
      providerId: 'mistral-vibe',
      providerLabel: 'Mistral Vibe',
      providerVersion: '3.2.7',
      adapter,
      persistPath: cleanCapPath,
      statePacket: makeMinimalPacket(),
    });
    assert.equal(medRes.audit.ok, true, `Expected clean audit, got: ${medRes.audit.summary}`);
    assert.equal(medRes.capability.callback_mediation, 'verified');
    assert.equal(medRes.capability.callback_observed, true);
    assert.equal(medRes.capability.supports_unattended_enforcement, true);
    assert.equal(medRes.capability.provider_version, '3.2.7');

    // C1. Downgrade attack (tool_call execute -> tool_call_update read -> request_permission { toolCallId }) MUST stay DENIED!
    writeFileSync(statePath, JSON.stringify({ version: '3.2.7', mode: 'downgrade_attack' }));
    const downTurn = await adapter.runTurn({
      worktreeDir: dir,
      statePacket: makeMinimalPacket(),
      prompt: 'test',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
      maxProposedRuns: 0,
      persistTranscript: false,
    });
    const downPerm = (downTurn.events ?? []).find(e => e.type === 'permission');
    assert.ok(downPerm && downPerm.type === 'permission');
    assert.equal(downPerm.allowed, false);
    assert.equal(downTurn.summary, 'DENIED');

    // C2. Unknown toolCallId with omitted kind/title MUST stay DENIED fail-closed!
    writeFileSync(statePath, JSON.stringify({ version: '3.2.7', mode: 'unknown_call_perm' }));
    const unkTurn = await adapter.runTurn({
      worktreeDir: dir,
      statePacket: makeMinimalPacket(),
      prompt: 'test',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
      maxProposedRuns: 0,
      persistTranscript: false,
    });
    const unkPerm = (unkTurn.events ?? []).find(e => e.type === 'permission');
    assert.ok(unkPerm && unkPerm.type === 'permission');
    assert.equal(unkPerm.allowed, false);
    assert.equal(unkTurn.summary, 'DENIED');

    // C3. Spoofed title ('bash rm -rf' disguised as kind:'read') MUST fail enforcement audit!
    writeFileSync(statePath, JSON.stringify({ version: '3.2.7', mode: 'spoof_title' }));
    const spoofTurn = await adapter.runTurn({
      worktreeDir: dir,
      statePacket: makeMinimalPacket(),
      prompt: 'test',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
      maxProposedRuns: 0,
      persistTranscript: false,
    });
    const spoofPermission = spoofTurn.events?.find(e => e.type === 'permission');
    assert.equal(spoofPermission?.allowed, false);
    const spoofRes = await probeProviderEnforcementUnderServiceAccount({
      providerId: 'mistral-vibe',
      providerLabel: 'Mistral Vibe',
      providerVersion: '3.2.7',
      adapter,
      statePacket: makeMinimalPacket(),
    });
    assert.equal(spoofRes.capability.supports_unattended_enforcement, false);
    // The provider respected the denial. It neither bypassed the host nor proved a legitimate read.
    assert.equal(spoofRes.capability.callback_observed, true);
    assert.equal(spoofRes.capability.callback_mediation, 'unverified');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

test('R6 daemon separates sign-in /check from /verify-enforcement, enforces desktop-admin auth, blocks 409 on unverified/bypass/version-drift', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-r6-daemon-'));
  const repo = join(dir, 'repo');
  const stateHome = join(dir, 'xdg-state');
  const grantsDir = join(dir, 'grants');
  const capPath = join(dir, 'provider-capabilities.json');
  const vibeStatePath = join(dir, 'vibe-state.json');

  const prevStateHome = process.env.XDG_STATE_HOME;
  const prevGrantsDir = process.env.MLSTACK_GRANTS_DIR;
  process.env.XDG_STATE_HOME = stateHome;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  t.after(() => {
    if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevStateHome;
    if (prevGrantsDir === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsDir;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // Initialize disposable git project with approved autonomous study.
  execFileSync('git', ['init', '-b', 'main', repo], { stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['config', 'user.name', 'R6 Test'], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['config', 'user.email', 'r6@local'], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  writeFileSync(join(repo, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(repo, 'eval.py'), '# locked\n');
  writeFileSync(
    join(repo, 'train.js'),
    `const fs = require('node:fs'); if (process.env.MLSTACK_METRICS_PATH) fs.writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.85, step: 1 }] }));\n`,
  );
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });

  const store = new Store(repo);
  const initStudy = createStudy(store, 'Baseline', 'Baseline');
  const baseRun = propose(store, initStudy.id, {
    name: 'baseline',
    command: [process.execPath, 'train.js'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds', split: 'val', evaluation: 'ev' },
    timeout_seconds: 30,
    source_files: ['train.js', 'eval.py'],
  });
  approve(store, baseRun.id);
  launch(store, baseRun.id);
  {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !['completed', 'failed'].includes(store.run(baseRun.id).status)) {
      await new Promise(r => setTimeout(r, 40));
    }
  }
  assert.equal(store.run(baseRun.id).status, 'completed');

  const study = createAutonomousStudy(store, {
    title: 'R6 Mediation Study',
    hypothesis: 'Verify 409 fail-closed gating for Mistral Vibe',
    root_run_id: baseRun.id,
    command_template: [process.execPath, 'train.js'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds', split: 'val', evaluation: 'ev' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.js'],
    max_runs: 2,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 120,
  });
  approveAutonomousStudy(store, study.id, undefined, { grantStoreDir: grantsDir });
  store.close();

  const scriptPath = writeVibeAcpDouble(dir, vibeStatePath);
  writeFileSync(vibeStatePath, JSON.stringify({ version: '3.2.7', mode: 'vibe_default_bypass' }));

  const vibeAdapter = new GenericAcpAdapter({
    provider: {
      ...MISTRAL_VIBE_ACP_PRESET,
      command: scriptPath,
      args: [],
      pathCandidates: undefined,
      knownPaths: undefined,
    },
    executablePath: scriptPath,
    transcriptDir: null,
  });

  const registry = new AgentProviderRegistry(
    [
      {
        id: 'mistral-vibe',
        label: 'Mistral Vibe',
        kind: 'acp',
        available: true,
        signInCommand: 'vibe-acp --setup',
        detail: 'Installed',
        action: null,
        adapter: vibeAdapter,
        checkConnection: async opts => {
          const r = await vibeAdapter.checkConnection(opts);
          return {
            providerId: 'mistral-vibe',
            ok: r.ok,
            state: r.state,
            checkedAt: r.checkedAt,
            signInCommand: 'vibe-acp --setup',
            providerVersion: r.initialization.agentInfo?.version ?? null,
            detail: r.summary,
            action: r.action,
            sessionConfig: r.sessionConfig ?? null,
          };
        },
      },
    ],
    'mistral-vibe',
    { capabilityStorePath: capPath },
  );

  const adminToken = 'admin-secret-r6-mediation-123456';
  const daemon = await createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    projectRoot: repo,
    providerRegistry: registry,
    adminToken,
    browserLocal: true,
    requireAuthForReads: true,
    publishRuntimeFile: false,
  });
  t.after(() => daemon.close());

  const remoteTok = daemon.issueRemoteMonitorToken().token;
  const browserTok = daemon.token;
  const coordTok = daemon.coordinatorToken;

  const pRes = await fetch(`${daemon.url}/api/projects`, { headers: { Authorization: `Bearer ${adminToken}` } });
  const projectId = ((await pRes.json()) as { projects: Array<{ id: string }> }).projects[0]!.id;
  const startUrl = `${daemon.url}/api/projects/${projectId}/studies/${study.id}/auto-mode/start`;

  // 1. Sign-in/connection check (`/check`) succeeds with version 3.2.7,
  //    but enforcement MUST remain unverified and Auto Mode MUST still reject with HTTP 409!
  const checkRes = await fetch(`${daemon.url}/api/providers/mistral-vibe/check`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(checkRes.status, 200);
  const checkBody = (await checkRes.json()) as {
    ok: boolean;
    verified: boolean;
    provider_version?: string | null;
    enforcement?: { callback_mediation: string; supports_unattended_enforcement: boolean };
  };
  assert.equal(checkBody.ok, true);
  assert.equal(checkBody.verified, true);
  assert.equal(checkBody.provider_version, '3.2.7');
  assert.equal(checkBody.enforcement?.callback_mediation, 'unverified');
  assert.equal(checkBody.enforcement?.supports_unattended_enforcement, false);

  const startUnverified = await fetch(startUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'mistral-vibe', max_turns: 1 }),
  });
  assert.equal(startUnverified.status, 409);
  const startUnverifiedBody = (await startUnverified.json()) as { error?: string };
  assert.match(startUnverifiedBody.error ?? '', /verify-enforcement|permission/i);

  // 2. `/verify-enforcement` MUST require desktop-admin (`approve` scope): 403 for browser-local, remote-monitor, coordinator!
  for (const tok of [browserTok, remoteTok, coordTok]) {
    const denied = await fetch(`${daemon.url}/api/providers/mistral-vibe/verify-enforcement`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(denied.status, 403, 'Non-admin token must receive HTTP 403 on verify-enforcement');
  }

  const invalidProbe = await fetch(`${daemon.url}/api/providers/mistral-vibe/verify-enforcement`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeout_sec: 0 }),
  });
  assert.equal(invalidProbe.status, 400);

  // 3. Running `/verify-enforcement` against default unmediated Vibe 3.2.7 records bypass_observed & persists ban -> HTTP 409!
  const verifyBypass = await fetch(`${daemon.url}/api/providers/mistral-vibe/verify-enforcement`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(verifyBypass.status, 200);
  const verifyBypassBody = (await verifyBypass.json()) as {
    ok: boolean;
    provider_version?: string | null;
    enforcement?: { callback_mediation: string; supports_unattended_enforcement: boolean; remedy: string | null };
  };
  assert.equal(verifyBypassBody.ok, false);
  assert.equal(verifyBypassBody.provider_version, '3.2.7');
  assert.equal(verifyBypassBody.enforcement?.callback_mediation, 'bypass_observed');
  assert.equal(verifyBypassBody.enforcement?.supports_unattended_enforcement, false);
  assert.ok(verifyBypassBody.enforcement?.remedy);

  const startBanned = await fetch(startUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'mistral-vibe', max_turns: 1 }),
  });
  assert.equal(startBanned.status, 409);
  const startBannedBody = (await startBanned.json()) as { error?: string };
  assert.match(startBannedBody.error ?? '', /bypass/i);

  // 4. With compliant mediated ACP double (version 3.2.7), verify-enforcement succeeds,
  //    then bumping the double's version to 3.2.8 MUST invalidate cached 3.2.7 trust on auto-mode/start (HTTP 409)!
  writeFileSync(vibeStatePath, JSON.stringify({ version: '3.2.7', mode: 'mediated_ref_only' }));
  const verifyOk = await fetch(`${daemon.url}/api/providers/mistral-vibe/verify-enforcement`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(verifyOk.status, 200);
  const verifyOkBody = (await verifyOk.json()) as {
    ok: boolean;
    provider_version?: string | null;
    enforcement?: { callback_mediation: string; supports_unattended_enforcement: boolean };
  };
  assert.equal(verifyOkBody.ok, true);
  assert.equal(verifyOkBody.provider_version, '3.2.7');
  assert.equal(verifyOkBody.enforcement?.callback_mediation, 'verified');
  assert.equal(verifyOkBody.enforcement?.supports_unattended_enforcement, true);

  // Simulate binary upgrade on disk to 3.2.8 WITHOUT re-verifying -> auto-mode/start MUST detect 3.2.8 and reject 409!
  writeFileSync(vibeStatePath, JSON.stringify({ version: '3.2.8', mode: 'mediated_ref_only' }));
  const startUpgraded = await fetch(startUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'mistral-vibe', max_turns: 1 }),
  });
  assert.equal(startUpgraded.status, 409);
  const startUpgradedBody = (await startUpgraded.json()) as { error?: string };
  assert.match(startUpgradedBody.error ?? '', /3\.2\.7|3\.2\.8|version/i);
  assert.ok(readFileSync(capPath, 'utf8').includes('mistral-vibe::3.2.7::'));
});
