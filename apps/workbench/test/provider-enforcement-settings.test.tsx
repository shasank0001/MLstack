import { test } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { installDom } from './install-dom.js';
import type { ProviderSummary } from '../src/types.js';

function makeProvider(overrides: Partial<ProviderSummary> = {}): ProviderSummary {
  return {
    id: 'mistral-vibe',
    label: 'Mistral Vibe',
    kind: 'acp',
    available: true,
    installed: true,
    signedIn: 'yes',
    verified: true,
    checkedAt: '2027-01-01T10:00:00.000Z',
    signInCommand: 'vibe --setup',
    providerVersion: '3.2.7',
    authState: 'ready',
    detail: 'Ready',
    action: null,
    sessionConfig: null,
    enforcement: {
      provider_id: 'mistral-vibe',
      provider_version: '3.2.7',
      callback_mediation: 'unverified',
      supports_unattended_enforcement: false,
      warnings: ['Provider "mistral-vibe" has not been verified for unattended permission enforcement.'],
      remedy: 'Run Auto Mode permission verification in MLStack Desktop settings.',
    },
    ...overrides,
  };
}

test('ProviderSetupPanel exposes Auto Mode permission verification in Desktop settings and handles verified/bypass states', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { ProviderSetupPanel } = await import('../src/components/ProviderSetupPanel.js');
  const root = createRoot(env.host);

  const verifiedCalls: string[] = [];
  try {
    // 1. Unverified provider in Desktop mode shows Verify permissions button and warnings.
    await act(async () => {
      root.render(
        <ProviderSetupPanel
          providers={[makeProvider()]}
          providerState="ready"
          defaultProvider="mistral-vibe"
          onVerifyProvider={async () => {}}
          onVerifyEnforcement={async id => {
            verifiedCalls.push(id);
          }}
        />,
      );
    });
    assert.match(env.host.querySelector('[data-testid="provider-enforcement-status"]')!.textContent!, /Not verified/);
    assert.match(env.host.textContent!, /3\.2\.7/);
    const btn = env.host.querySelector<HTMLButtonElement>('[data-testid="verify-enforcement-btn"]')!;
    assert.ok(btn);
    assert.match(btn.textContent!, /Verify permissions/);
    await act(async () => btn.click());
    assert.deepEqual(verifiedCalls, ['mistral-vibe']);

    // 2. Bypass-observed provider surfaces alert details and stays open.
    await act(async () => {
      root.render(
        <ProviderSetupPanel
          providers={[
            makeProvider({
              enforcement: {
                provider_id: 'mistral-vibe',
                provider_version: '3.2.7',
                callback_mediation: 'bypass_observed',
                supports_unattended_enforcement: false,
                warnings: ['Observed unmediated tool call bypassing host permission callback.'],
                remedy: 'Upgrade provider or switch to a verified provider for Auto Mode.',
              },
            }),
          ]}
          providerState="ready"
          onVerifyProvider={async () => {}}
          onVerifyEnforcement={async () => {}}
        />,
      );
    });
    assert.match(env.host.querySelector('[data-testid="provider-enforcement-status"]')!.textContent!, /Bypass observed/);
    assert.match(env.host.textContent!, /unmediated tool call/);

    // 3. Verified provider shows Verified and Re-verify permissions button.
    await act(async () => {
      root.render(
        <ProviderSetupPanel
          providers={[
            makeProvider({
              enforcement: {
                provider_id: 'mistral-vibe',
                provider_version: '3.2.8',
                callback_mediation: 'verified',
                supports_unattended_enforcement: true,
                warnings: [],
                remedy: null,
                checked_at: '2027-01-01T10:05:00.000Z',
              },
            }),
          ]}
          providerState="ready"
          onVerifyProvider={async () => {}}
          onVerifyEnforcement={async () => {}}
        />,
      );
    });
    assert.match(env.host.querySelector('[data-testid="provider-enforcement-status"]')!.textContent!, /Verified/);
    assert.match(env.host.querySelector('[data-testid="verify-enforcement-btn"]')!.textContent!, /Re-verify permissions/);

    // 4. Browser-local session (no onVerifyEnforcement) hides the button and shows Desktop hint.
    await act(async () => {
      root.render(
        <ProviderSetupPanel
          providers={[makeProvider()]}
          providerState="ready"
          onVerifyProvider={async () => {}}
        />,
      );
    });
    assert.equal(env.host.querySelector('[data-testid="verify-enforcement-btn"]'), null);
    assert.match(env.host.textContent!, /MLStack Desktop settings/);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
