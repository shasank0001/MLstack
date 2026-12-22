import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { OnboardingChecklist } from '../src/components/OnboardingChecklist.js';
import { deriveOnboardingChecklist } from '../src/onboarding-logic.js';

const study = { id: 's', title: 'Study', active: false, baseline: null, mode: 'autonomous' as const, review: null, coordinator: null };
const setup = { hasProject: true, projectOnline: true, initialized: true, acpMode: 'antigravity' as const,
  providers: [], studies: [study], approvalReviewed: false };

test('a study without a review alert does not imply the user read the approval boundary', () => {
  assert.equal(deriveOnboardingChecklist(setup).steps[5]?.status, 'pending');
  assert.equal(deriveOnboardingChecklist({ ...setup, approvalReviewed: true }).steps[5]?.status, 'done');
});

test('provider details can collapse on the current step and baseline adoption targets the displayed study', async () => {
  const { window } = new JSDOM('<main></main>');
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const host = window.document.querySelector('main')!;
  const root = createRoot(host);
  const noop = () => {};
  let target = '';
  try {
    await act(async () => root.render(<OnboardingChecklist {...setup} onAddProject={noop} onRelinkProject={noop}
      onSetupProject={noop} onVerifyProvider={async () => {}} onCreateStudy={noop} onStartOnboardingChat={noop}
      onAdoptBaseline={s => { target = s.id; }} onAcknowledgeApproval={noop}/>));
    const toggle = host.querySelector<HTMLButtonElement>('[data-step-id="provider"] button')!;
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    await act(async () => toggle.click());
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    await act(async () => host.querySelector<HTMLButtonElement>('[data-step-id="baseline"] button')!.click());
    assert.equal(target, 's');
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});
