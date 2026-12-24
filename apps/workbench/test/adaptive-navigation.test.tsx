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

async function withNavigationHarness(
  run: (ctx: {
    window: InstanceType<typeof JSDOM>['window'];
    host: HTMLElement;
    render: (props: {
      enabled?: boolean;
      projectId?: string;
      studyId?: string | null;
      hasThread?: boolean;
      occupied?: boolean;
      snapshot?: RunListItem[] | null;
      auto?: LiveAutoModeStatus | null;
      extra?: React.ReactNode;
    }) => Promise<void>;
    selected: () => string | undefined;
    followChecked: () => boolean;
    click: (label: string) => Promise<void>;
    toggleFollow: () => Promise<void>;
  }) => Promise<void>,
) {
  const { window } = new JSDOM('<main></main>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const prevGlobals = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    sessionStorage: (globalThis as Record<string, unknown>).sessionStorage,
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    sessionStorage: window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import('react-dom/client');
  const host = window.document.querySelector('main')!;
  const root = createRoot(host);

  function Fixture(props: {
    enabled?: boolean;
    projectId?: string;
    studyId?: string | null;
    hasThread?: boolean;
    occupied?: boolean;
    snapshot?: RunListItem[] | null;
    auto?: LiveAutoModeStatus | null;
    extra?: React.ReactNode;
  }) {
    const hasThread = props.hasThread ?? true;
    const nav = useAdaptiveNavigation({
      enabled: props.enabled ?? true,
      projectId: props.projectId ?? 'p1',
      studyId: props.studyId === undefined ? 's1' : props.studyId,
      hasThread,
      occupied: props.occupied ?? false,
      snapshot: props.snapshot === undefined ? [] : props.snapshot,
      auto: props.auto ?? null,
    });
    return (
      <>
        <AdaptiveNavigation
          navigation={nav}
          onChat={hasThread ? () => nav.open('Chat') : undefined}
          status=""
        />
        {props.extra}
      </>
    );
  }

  const render = (props: Parameters<typeof Fixture>[0]) =>
    act(async () => {
      root.render(<Fixture {...props} />);
    });
  const selected = () => host.querySelector('button[aria-pressed=true]')?.textContent ?? undefined;
  const followChecked = () => (host.querySelector('input[type=checkbox]') as HTMLInputElement).checked;
  const click = (label: string) =>
    act(async () => {
      const button = [...host.querySelectorAll('button')].find(item => item.textContent === label);
      assert.ok(button, `expected button "${label}"`);
      button.click();
    });
  const toggleFollow = () =>
    act(async () => {
      const checkbox = host.querySelector('input[type=checkbox]') as HTMLInputElement;
      assert.ok(checkbox);
      checkbox.click();
    });

  try {
    await run({ window, host, render, selected, followChecked, click, toggleFollow });
  } finally {
    await act(async () => root.unmount());
    window.close();
    Object.assign(globalThis, prevGlobals);
  }
}

test('project and study switches (including same study ID) reset page, pending, baseline, and reload scoped follow preference', async () => {
  await withNavigationHarness(async ({ host, render, selected, followChecked, click, toggleFollow }) => {
    const activeAuto: LiveAutoModeStatus = {
      study_id: 's1', state: 'running', running: true, paused: false, stopping: false,
      loop_active: true, adapter_name: null, started_at: 't1', finished_at: null,
      last_stopped_reason: null, last_error: null, turns_executed: 1,
    };
    const stoppedAuto: LiveAutoModeStatus = {
      ...activeAuto, state: 'stopped', running: false, loop_active: false,
      last_stopped_reason: 'budget_exhausted',
    };

    await render({ projectId: 'p1', studyId: 's1', snapshot: [{ id: 'r1', study_id: 's1', status: 'running' } as RunListItem], auto: activeAuto });
    await toggleFollow();
    assert.equal(followChecked(), false);
    await click('Review');
    assert.equal(selected(), 'Review');
    // Trigger pending Monitor on p1/s1 while follow is off
    await render({
      projectId: 'p1', studyId: 's1',
      snapshot: [{ id: 'r1', study_id: 's1', status: 'running' } as RunListItem, { id: 'r2', study_id: 's1', status: 'queued' } as RunListItem],
      auto: activeAuto,
    });
    assert.match(host.textContent!, /Open Monitor/);

    // Switch to p2 with the SAME studyId 's1': must reset page/pending, reload follow=true, and not diff against p1 runs/auto
    await render({
      projectId: 'p2', studyId: 's1',
      snapshot: [{ id: 'r1', study_id: 's1', status: 'completed' } as RunListItem],
      auto: stoppedAuto,
    });
    assert.equal(selected(), 'Chat');
    assert.equal(followChecked(), true);
    assert.doesNotMatch(host.textContent!, /Open /);

    // Subsequent transition in p2/s1 follows normally with p2's follow=true
    await render({
      projectId: 'p2', studyId: 's1',
      snapshot: [{ id: 'r1', study_id: 's1', status: 'completed' } as RunListItem, { id: 'r3', study_id: 's1', status: 'running' } as RunListItem],
      auto: stoppedAuto,
    });
    assert.equal(selected(), 'Monitor');

    // Switch to a loading study (snapshot=null) without thread, then back to p1/s1:
    // must fall back to Runs on study dashboard and never resurrect p1's old baseline or Review page
    await render({ projectId: 'p2', studyId: 's2', hasThread: false, snapshot: null });
    assert.equal(selected(), 'Monitor');
    await render({
      projectId: 'p1', studyId: 's1', hasThread: true,
      snapshot: [{ id: 'r1', study_id: 's1', status: 'completed' } as RunListItem],
      auto: stoppedAuto,
    });
    assert.equal(selected(), 'Chat');
    assert.equal(followChecked(), false);
    assert.doesNotMatch(host.textContent!, /Open /);
  });
});

test('disabling and re-enabling study navigation resets stale page/pending, keeps follow preference, and seeds baseline without spurious jump', async () => {
  await withNavigationHarness(async ({ host, render, selected, followChecked, click, toggleFollow }) => {
    const running = [{ id: 'r1', study_id: 's1', status: 'running' } as RunListItem];
    const completed = [{ id: 'r1', study_id: 's1', status: 'completed' } as RunListItem];

    await render({ enabled: true, snapshot: running });
    await click('Review');
    await render({ enabled: true, snapshot: [...running, { id: 'r2', study_id: 's1', status: 'queued' } as RunListItem] });
    assert.match(host.textContent!, /Open Monitor/);
    await toggleFollow();
    assert.equal(followChecked(), false);

    // Leave study context (repo chat), then return to study while a run is completed: no jump, reset to Chat, keep follow=false
    await render({ enabled: false, snapshot: running });
    await render({ enabled: true, snapshot: completed });
    assert.equal(selected(), 'Chat');
    assert.equal(followChecked(), false);
    assert.doesNotMatch(host.textContent!, /Open /);

    // Re-enable follow and observe a new transition from the fresh adaptive baseline
    await toggleFollow();
    assert.equal(followChecked(), true);
    await render({ enabled: true, snapshot: [...completed, { id: 'r3', study_id: 's1', status: 'active' } as RunListItem] });
    assert.equal(selected(), 'Monitor');
  });
});

test('coordinator stop hands off once even when snapshot reference is unchanged, and restarting clears stale Automation pending', async () => {
  await withNavigationHarness(async ({ host, render, selected }) => {
    const runs = [{ id: 'r1', study_id: 's1', status: 'completed' } as RunListItem];
    const loopAuto: LiveAutoModeStatus = {
      study_id: 's1', state: 'running', running: true, paused: false, stopping: false,
      loop_active: true, adapter_name: null, started_at: 't1', finished_at: null,
      last_stopped_reason: null, last_error: null, turns_executed: 1,
    };
    const needsApproval: LiveAutoModeStatus = {
      ...loopAuto, state: 'stopped', running: false, loop_active: false,
      last_stopped_reason: 'needs_approval',
    };
    const otherStudyLoop: LiveAutoModeStatus = { ...loopAuto, study_id: 'other' };

    await render({ snapshot: runs, auto: loopAuto, occupied: true });
    // Stop coordinator with the exact same runs array reference
    await render({ snapshot: runs, auto: needsApproval, occupied: true });
    assert.equal(selected(), 'Chat');
    assert.match(host.textContent!, /Open Auto Mode/);

    // Another study's active coordinator must not clear this study's pending action
    await render({ snapshot: runs, auto: otherStudyLoop, occupied: true });
    assert.match(host.textContent!, /Open Auto Mode/);

    // Restarting this study's coordinator clears the stale Automation pending action
    await render({ snapshot: runs, auto: { ...loopAuto, started_at: 't2' }, occupied: true });
    assert.doesNotMatch(host.textContent!, /Open Auto Mode/);

    // Clean stop with same runs reference while unblocked opens Review once
    await render({
      snapshot: runs,
      auto: { ...loopAuto, started_at: 't2', state: 'stopped', running: false, loop_active: false, last_stopped_reason: 'budget_exhausted' },
      occupied: false,
    });
    assert.equal(selected(), 'Review');
  });
});

test('editing elements and visible overlays defer auto-navigation, while Follow run checkbox and hidden dialogs do not block', async () => {
  await withNavigationHarness(async ({ window, host, render, selected, click }) => {
    const proposed = [{ id: 'r1', study_id: 's1', status: 'proposed' } as RunListItem];
    const active = [{ id: 'r1', study_id: 's1', status: 'running' } as RunListItem];
    const completed = [{ id: 'r1', study_id: 's1', status: 'completed' } as RunListItem];

    // Focused child inside bare <div contenteditable> defers navigation
    await render({
      snapshot: proposed,
      extra: <div contentEditable suppressContentEditableWarning><span id="editable-child" tabIndex={0}>draft</span></div>,
    });
    (window.document.getElementById('editable-child') as HTMLElement).focus();
    await render({
      snapshot: active,
      extra: <div contentEditable suppressContentEditableWarning><span id="editable-child" tabIndex={0}>draft</span></div>,
    });
    assert.equal(selected(), 'Chat');
    assert.match(host.textContent!, /Open Monitor/);

    // Visible alertdialog defers Review; clicking Review clears pending
    await render({
      snapshot: completed,
      extra: <div role="alertdialog">Confirm</div>,
    });
    assert.equal(selected(), 'Chat');
    assert.match(host.textContent!, /Open Review/);
    await click('Chat');
    assert.doesNotMatch(host.textContent!, /Open /);

    // Focusing Follow run checkbox itself (with a hidden dialog in DOM) must NOT block Follow run
    const checkbox = host.querySelector('input[type=checkbox]') as HTMLInputElement;
    checkbox.focus();
    await render({
      snapshot: [...completed, { id: 'r2', study_id: 's1', status: 'queued' } as RunListItem],
      extra: <div role="dialog" hidden>Closed</div>,
    });
    assert.equal(selected(), 'Monitor');
  });
});
