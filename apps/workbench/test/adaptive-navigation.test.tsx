import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { useAdaptiveNavigation, AdaptiveNavigation } from '../src/AdaptiveNavigation.js';
import type { LiveAutoModeStatus, RunListItem } from '../src/types.js';

test('adaptive navigation defers a completion while editing and does not replay snapshots', async () => {
  const { window } = new JSDOM('<main></main>', { pretendToBeVisual: true });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const host = window.document.querySelector('main')!;
  const root = createRoot(host);
  function Fixture({ status, occupied }: { status: string; occupied: boolean }) {
    const nav = useAdaptiveNavigation({
      enabled: true, studyId: 's', projectId: 'p', hasThread: true, occupied,
      snapshot: [{ id: 'r', study_id: 's', status } as RunListItem],
    });
    return <AdaptiveNavigation navigation={nav} onChat={() => nav.open('Chat')} status={status}/>;
  }
  const show = (status: string, occupied = false) => act(async () => {
    root.render(<Fixture status={status} occupied={occupied}/>);
  });
  const selected = () => host.querySelector('button[aria-pressed=true]')?.textContent;
  const click = (label: string) => act(async () => {
    const button = [...host.querySelectorAll('button')].find(item => item.textContent === label);
    assert.ok(button);
    button.click();
  });
  try {
    await show('proposed');
    assert.equal(selected(), 'Chat');
    await show('active');
    assert.equal(selected(), 'Monitor');
    await click('Chat');
    await show('completed', true);
    await show('completed');
    assert.equal(selected(), 'Chat');
    await click('Open Review');
    assert.equal(selected(), 'Review');
    await click('Chat');
    await show('completed');
    assert.equal(selected(), 'Chat');
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});

test('a coordinator stopping before the first run list arrives still offers its outcome once', async () => {
  const { window } = new JSDOM('<main></main>', { pretendToBeVisual: true });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const host = window.document.querySelector('main')!;
  const root = createRoot(host);
  function Fixture({ active }: { active: boolean }) {
    const nav = useAdaptiveNavigation({
      enabled: true, studyId: 's', projectId: 'p', hasThread: true, occupied: true,
      auto: { study_id: 's', started_at: 'a', state: active ? 'running' : 'stopped', loop_active: active } as LiveAutoModeStatus,
      snapshot: active ? null : [{ id: 'r', study_id: 's', status: 'completed' } as RunListItem],
    });
    return <AdaptiveNavigation navigation={nav} onChat={() => nav.open('Chat')} status=""/>;
  }
  try {
    await act(async () => root.render(<Fixture active/>));
    await act(async () => root.render(<Fixture active={false}/>));
    assert.match(host.textContent!, /Open Review/);
    await act(async () => root.render(<Fixture active/>));
    assert.doesNotMatch(host.textContent!, /Open Review/);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});
