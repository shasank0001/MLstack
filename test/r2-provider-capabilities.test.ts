import { test } from 'node:test';
import assert from 'node:assert/strict';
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

test('R2 provider enforcement probe verifies service account, detects direct provider tool bypass, and blocks unattended mode in registry', async () => {
  const account = resolveCurrentServiceAccount();
  assert.ok(account.username.length > 0);

  // 1. Clean provider (no unmediated tools) -> callback_mediation: verified, supports_unattended_enforcement: true.
  const cleanAdapter: AgentAdapter = {
    name: 'clean-provider',
    async runTurn() {
      return {
        summary: 'Ready and compliant.',
        status: 'completed',
        transcriptRef: null,
        events: [
          { type: 'tool_call', callId: 'ro-1', name: 'mlstack_workspace_files', timestamp: new Date().toISOString() },
        ],
      };
    },
  };
  const cleanProbe = await probeProviderEnforcementUnderServiceAccount({
    providerId: 'clean-provider',
    providerLabel: 'Clean Provider',
    providerVersion: '1.2.3',
    worktreeDir: process.cwd(),
    adapter: cleanAdapter,
    statePacket: makeMinimalPacket(),
  });
  assert.equal(cleanProbe.audit.ok, true);
  assert.equal(cleanProbe.capability.callback_mediation, 'verified');
  assert.equal(cleanProbe.capability.supports_unattended_enforcement, true);
  assert.equal(cleanProbe.capability.provider_version, '1.2.3');
  assert.equal(cleanProbe.capability.service_account.username, account.username);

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
    worktreeDir: process.cwd(),
    adapter: bypassAdapter,
    statePacket: makeMinimalPacket(),
  });
  assert.equal(bypassProbe.audit.ok, false);
  assert.equal(bypassProbe.capability.callback_mediation, 'bypass_observed');
  assert.equal(bypassProbe.capability.supports_unattended_enforcement, false);
  assert.ok(bypassProbe.capability.remedy);

  // 3. AgentProviderRegistry records observed boundary violations and exposes enforcement status.
  const registry = new AgentProviderRegistry([
    {
      id: 'bypass-provider',
      label: 'Bypass Provider',
      kind: 'acp',
      available: true,
      detail: 'Installed',
      action: null,
      adapter: bypassAdapter,
    },
  ]);
  assert.equal(registry.getEnforcementCapability('bypass-provider')?.supports_unattended_enforcement, true);
  registry.recordProviderBoundaryViolation('bypass-provider', bypassProbe.audit.summary, bypassProbe.audit.remedy);
  const afterViolation = registry.getEnforcementCapability('bypass-provider');
  assert.equal(afterViolation?.callback_mediation, 'bypass_observed');
  assert.equal(afterViolation?.supports_unattended_enforcement, false);
  assert.ok(afterViolation?.remedy);
});
