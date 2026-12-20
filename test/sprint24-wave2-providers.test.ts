import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AgentProviderRegistry,
  deriveProviderStages,
  getProviderReadinessState,
  quoteProviderBinary,
  resolveVerifiedSignInCommand,
} from '../integrations/agents/index.js';

test('Sprint 24 Wave 2 (1): readiness state machine separates installed / signedIn / verified across all 6 stages and uses verified CLI commands', () => {
  // quoteProviderBinary
  assert.equal(quoteProviderBinary('claude'), 'claude');
  assert.equal(quoteProviderBinary('/usr/local/bin/agy'), '/usr/local/bin/agy');
  assert.equal(quoteProviderBinary("/opt/my cli/bin's"), "'/opt/my cli/bin'\\''s'");
  assert.equal(quoteProviderBinary(''), "''");

  // Verified CLI sign-in commands (must match host CLI --help; never invent flags)
  assert.equal(resolveVerifiedSignInCommand('antigravity', '/home/user/.local/bin/agy'), 'agy login');
  assert.equal(resolveVerifiedSignInCommand('claude', '/usr/bin/claude'), 'claude auth login');
  assert.equal(resolveVerifiedSignInCommand('codex', '/usr/bin/codex'), 'codex login');
  assert.equal(resolveVerifiedSignInCommand('mistral-vibe', '/home/user/.local/bin/vibe-acp'), 'vibe-acp --setup');
  assert.equal(resolveVerifiedSignInCommand('mistral-vibe', '/home/user/.local/bin/vibe'), 'vibe --setup');
  assert.equal(resolveVerifiedSignInCommand('gemini-cli', '/usr/bin/gemini'), 'gemini');
  assert.equal(resolveVerifiedSignInCommand('mock', null), null);
  assert.equal(resolveVerifiedSignInCommand('custom-acp', '/opt/custom', 'custom-acp auth'), 'custom-acp auth');
  assert.equal(resolveVerifiedSignInCommand('custom-acp', '/opt/custom'), null);

  // deriveProviderStages
  assert.deepEqual(
    deriveProviderStages({ kind: 'claude', installed: false, authState: 'not_configured', verified: false }),
    { installed: false, signedIn: 'no', verified: false },
  );
  assert.deepEqual(
    deriveProviderStages({ kind: 'claude', installed: true, authState: 'unverified', verified: false }),
    { installed: true, signedIn: 'unknown', verified: false },
  );
  assert.deepEqual(
    deriveProviderStages({ kind: 'claude', installed: true, authState: 'auth_required', verified: false }),
    { installed: true, signedIn: 'no', verified: false },
  );
  assert.deepEqual(
    deriveProviderStages({ kind: 'claude', installed: true, authState: 'ready', verified: true }),
    { installed: true, signedIn: 'yes', verified: true },
  );
  assert.deepEqual(
    deriveProviderStages({ kind: 'mock', installed: true, authState: 'ready', verified: false }),
    { installed: true, signedIn: 'yes', verified: true },
  );

  // All 6 setup stages
  assert.equal(
    getProviderReadinessState({
      providerId: 'claude',
      label: 'Claude Code',
      kind: 'claude',
      installed: true,
      authState: 'unverified',
      verified: false,
      checking: true,
    }).stage,
    'checking',
  );
  assert.equal(
    getProviderReadinessState({
      providerId: 'claude',
      label: 'Claude Code',
      kind: 'claude',
      installed: true,
      authState: 'unverified',
      verified: false,
      disabled: true,
    }).stage,
    'disabled',
  );
  assert.equal(
    getProviderReadinessState({
      providerId: 'claude',
      label: 'Claude Code',
      kind: 'claude',
      installed: false,
      authState: 'not_configured',
      verified: false,
    }).stage,
    'install',
  );
  const signInState = getProviderReadinessState({
    providerId: 'claude',
    label: 'Claude Code',
    kind: 'claude',
    installed: true,
    authState: 'auth_required',
    verified: false,
    signInCommand: 'claude auth login',
  });
  assert.equal(signInState.stage, 'signIn');
  assert.equal(signInState.canVerify, true);
  assert.equal(signInState.canSend, false);
  assert.match(signInState.action ?? '', /claude auth login/);

  const unverifiedState = getProviderReadinessState({
    providerId: 'codex',
    label: 'Codex',
    kind: 'codex',
    installed: true,
    authState: 'unverified',
    verified: false,
    signInCommand: 'codex login',
  });
  assert.equal(unverifiedState.stage, 'attention');
  assert.equal(unverifiedState.canVerify, true);
  assert.equal(unverifiedState.canSend, false);

  const readyState = getProviderReadinessState({
    providerId: 'codex',
    label: 'Codex',
    kind: 'codex',
    installed: true,
    authState: 'ready',
    verified: true,
    signInCommand: 'codex login',
  });
  assert.equal(readyState.stage, 'ready');
  assert.equal(readyState.canSend, true);
});

test('Sprint 24 Wave 2 (2): AgentProviderRegistry starts installed non-mock providers as unverified and transitions honestly on checkProvider', async () => {
  let claudeMode: 'auth_required' | 'ready' | 'timeout' = 'auth_required';
  const registry = new AgentProviderRegistry([
    {
      id: 'claude',
      label: 'Claude Code',
      kind: 'claude',
      available: true,
      detail: 'CLI found. Not verified yet.',
      action: null,
      signInCommand: 'claude auth login',
      adapter: { name: 'claude-agent', runTurn: async () => ({ summary: 'ok', status: 'completed', transcriptRef: null }) },
      checkConnection: async () => {
        if (claudeMode === 'auth_required') {
          return {
            providerId: 'claude',
            ok: false,
            state: 'auth_required',
            detail: 'Not logged in',
            action: 'Run `claude auth login`',
            sessionConfig: null,
          };
        }
        if (claudeMode === 'timeout') {
          return {
            providerId: 'claude',
            ok: false,
            state: 'timeout',
            detail: 'Probe timed out',
            action: 'Retry',
            sessionConfig: null,
          };
        }
        return {
          providerId: 'claude',
          ok: true,
          state: 'ready',
          detail: 'Connected',
          action: null,
          sessionConfig: {
            currentModel: 'claude-sonnet-4-6',
            models: [{ value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
            currentEffort: 'medium',
            effortConfigId: 'effort',
            efforts: [{ value: 'medium', name: 'Medium' }],
            effortsByModel: { 'claude-sonnet-4-6': ['medium'] },
          },
        };
      },
    },
    {
      id: 'mock',
      label: 'Offline Mock',
      kind: 'mock',
      available: true,
      detail: 'Mock active',
      action: null,
      adapter: { name: 'mock', runTurn: async () => ({ summary: 'ok', status: 'completed', transcriptRef: null }) },
    },
  ]);

  const initial = registry.listProviders();
  const initClaude = initial.find(p => p.id === 'claude')!;
  assert.equal(initClaude.installed, true);
  assert.equal(initClaude.signedIn, 'unknown');
  assert.equal(initClaude.verified, false);
  assert.equal(initClaude.authState, 'unverified');
  assert.equal(initClaude.checkedAt, null);
  assert.equal(initClaude.signInCommand, 'claude auth login');

  const initMock = initial.find(p => p.id === 'mock')!;
  assert.equal(initMock.authState, 'ready');
  assert.equal(initMock.signedIn, 'yes');
  assert.equal(initMock.verified, true);

  // auth_required
  const check1 = await registry.checkProvider('claude', { cwd: process.cwd(), verifySession: true });
  assert.equal(check1.ok, false);
  assert.equal(check1.state, 'auth_required');
  assert.equal(check1.signedIn, 'no');
  assert.equal(check1.verified, false);
  assert.ok(check1.checkedAt);

  // timeout
  claudeMode = 'timeout';
  const check2 = await registry.checkProvider('claude', { cwd: process.cwd(), verifySession: true });
  assert.equal(check2.state, 'timeout');
  assert.equal(check2.signedIn, 'unknown');
  assert.equal(check2.verified, false);

  // ready + model catalog update
  claudeMode = 'ready';
  const check3 = await registry.checkProvider('claude', { cwd: process.cwd(), verifySession: true });
  assert.equal(check3.ok, true);
  assert.equal(check3.state, 'ready');
  assert.equal(check3.signedIn, 'yes');
  assert.equal(check3.verified, true);
  assert.equal(check3.sessionConfig?.models[0]?.value, 'claude-sonnet-4-6');

  const updated = registry.listProviders().find(p => p.id === 'claude')!;
  assert.equal(updated.verified, true);
  assert.equal(updated.signedIn, 'yes');
  assert.equal(updated.sessionConfig?.models.length, 1);
});
