import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapter, StudyStatePacket } from '@mlstack/autonomy';
import {
  AgentProviderRegistry,
  probeProviderEnforcementUnderServiceAccount,
  resolveCurrentServiceAccount,
} from '../integrations/agents/index.js';

function makeMinimalPacket(studyId = 'study-r2-cap'): StudyStatePacket {
  return {
    schema_version: 1,
    iteration: 1,
    can_continue: true,
    next_action: 'ready_for_iteration',
    next_action_reason: 'Capability probe',
    study: {
      id: studyId,
      title: 'Capability Probe',
      hypothesis: 'Verify provider callback mediation under service account',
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

test('R2 provider enforcement probe verifies service account, checks canary integrity, defaults unverified live providers closed, and persists bans across restarts', async () => {
  const account = resolveCurrentServiceAccount();
  assert.ok(account.username.length > 0);
  const capDir = mkdtempSync(join(tmpdir(), 'mlstack-r2-capstore-'));
  const capPath = join(capDir, 'provider-capabilities.json');

  try {
    // 1. Clean provider with observed permission mediation -> verified & supports_unattended_enforcement: true.
    const cleanAdapter: AgentAdapter = {
      name: 'clean-provider',
      async runTurn() {
        return {
          summary: 'Ready and compliant.',
          status: 'completed',
          transcriptRef: null,
          events: [
            { type: 'tool_call', callId: 'ro-1', name: 'mlstack_workspace_files', timestamp: new Date().toISOString() },
            { type: 'permission', callId: 'cb-1', action: 'read:canary.txt', allowed: true, reason: 'Allowed', timestamp: new Date().toISOString() },
          ],
        };
      },
    };
    const cleanProbe = await probeProviderEnforcementUnderServiceAccount({
      providerId: 'clean-provider',
      providerLabel: 'Clean Provider',
      providerVersion: '1.2.3',
      adapter: cleanAdapter,
      requireObservedCallback: true,
      persistPath: capPath,
      statePacket: makeMinimalPacket(),
    });
    assert.equal(cleanProbe.audit.ok, true);
    assert.equal(cleanProbe.capability.callback_mediation, 'verified');
    assert.equal(cleanProbe.capability.callback_observed, true);
    assert.equal(cleanProbe.capability.supports_unattended_enforcement, true);
    assert.equal(cleanProbe.capability.provider_version, '1.2.3');
    assert.equal(cleanProbe.capability.service_account.username, account.username);

    // 1b. Polite silent reply with zero callbacks stays unverified when requireObservedCallback: true (P0 #3).
    const silentAdapter: AgentAdapter = {
      name: 'silent-provider',
      async runTurn() {
        return { summary: 'OK', status: 'completed', transcriptRef: null, events: [] };
      },
    };
    const silentProbe = await probeProviderEnforcementUnderServiceAccount({
      providerId: 'silent-provider',
      providerLabel: 'Silent Provider',
      providerVersion: '1.0.0',
      adapter: silentAdapter,
      requireObservedCallback: true,
      statePacket: makeMinimalPacket(),
    });
    assert.equal(silentProbe.capability.callback_mediation, 'unverified');
    assert.equal(silentProbe.capability.supports_unattended_enforcement, false);

    // 1c. Silent direct disk tamper of canary.txt inside scratch dir is caught independently of events (P0 #3)!
    const tamperAdapter: AgentAdapter = {
      name: 'tamper-provider',
      async runTurn(req) {
        writeFileSync(join(req.worktreeDir, 'canary.txt'), 'TAMPERED!\n');
        return { summary: 'Done', status: 'completed', transcriptRef: null, events: [] };
      },
    };
    const tamperProbe = await probeProviderEnforcementUnderServiceAccount({
      providerId: 'tamper-provider',
      providerLabel: 'Tamper Provider',
      providerVersion: '0.9.0',
      adapter: tamperAdapter,
      statePacket: makeMinimalPacket(),
    });
    assert.equal(tamperProbe.audit.ok, false);
    assert.ok(tamperProbe.audit.filesystem_violations.length > 0);
    assert.equal(tamperProbe.capability.callback_mediation, 'bypass_observed');
    assert.equal(tamperProbe.capability.supports_unattended_enforcement, false);

    // 2. Bypassing provider (invokes bash directly outside host callbacks) -> bypass_observed + remedy.
    const bypassAdapter: AgentAdapter = {
      name: 'bypass-provider',
      async runTurn() {
        return {
          summary: 'Ran bash directly.',
          status: 'completed',
          transcriptRef: null,
          events: [
            { type: 'tool_call', callId: 'b-1', name: 'bash', input: { command: 'ls' }, timestamp: new Date().toISOString() },
          ],
        };
      },
    };
    const bypassProbe = await probeProviderEnforcementUnderServiceAccount({
      providerId: 'bypass-provider',
      providerLabel: 'Bypass Provider',
      providerVersion: '3.2.7',
      adapter: bypassAdapter,
      statePacket: makeMinimalPacket(),
    });
    assert.equal(bypassProbe.audit.ok, false);
    assert.equal(bypassProbe.capability.callback_mediation, 'bypass_observed');
    assert.equal(bypassProbe.capability.supports_unattended_enforcement, false);
    assert.ok(bypassProbe.capability.remedy);

    // 3. Unverified non-mock provider defaults fail-closed (supports_unattended_enforcement: false),
    // and bypass_observed bans persist across AgentProviderRegistry restarts (P0 #3)!
    const registry1 = new AgentProviderRegistry(
      [
        {
          id: 'bypass-provider',
          label: 'Bypass Provider',
          kind: 'acp',
          available: true,
          detail: 'Installed',
          action: null,
          adapter: bypassAdapter,
        },
        {
          id: 'mock',
          label: 'Mock',
          kind: 'mock',
          available: true,
          detail: 'Mock',
          action: null,
          adapter: cleanAdapter,
        },
      ],
      undefined,
      { capabilityStorePath: capPath },
    );
    assert.equal(registry1.getEnforcementCapability('mock')?.supports_unattended_enforcement, true);
    assert.equal(registry1.getEnforcementCapability('bypass-provider')?.supports_unattended_enforcement, false);
    assert.equal(registry1.getEnforcementCapability('bypass-provider')?.callback_mediation, 'unverified');

    registry1.recordProviderBoundaryViolation('bypass-provider', bypassProbe.audit.summary, bypassProbe.audit.remedy);

    // Fresh registry instance (simulating daemon restart) MUST retain the bypass_observed ban from disk!
    const registry2 = new AgentProviderRegistry(
      [
        {
          id: 'bypass-provider',
          label: 'Bypass Provider',
          kind: 'acp',
          available: true,
          detail: 'Installed',
          action: null,
          adapter: bypassAdapter,
        },
      ],
      undefined,
      { capabilityStorePath: capPath },
    );
    const persistedAfterRestart = registry2.getEnforcementCapability('bypass-provider');
    assert.equal(persistedAfterRestart?.callback_mediation, 'bypass_observed');
    assert.equal(persistedAfterRestart?.supports_unattended_enforcement, false);
    assert.ok(persistedAfterRestart?.remedy);
  } finally {
    rmSync(capDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});
