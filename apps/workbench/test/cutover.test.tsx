import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import type { StudyReadinessReport, StudySummary } from '../src/types.js';

function installDom(url: string) {
  const dom = new JSDOM('<main></main>', { url });
  const prev: Record<string, PropertyDescriptor | undefined> = {};
  const keys = [
    'window',
    'document',
    'location',
    'navigator',
    'ResizeObserver',
    'MutationObserver',
    'getComputedStyle',
    'Node',
    'Element',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLDialogElement',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'CustomEvent',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'EventSource',
    'fetch',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  for (const key of keys) prev[key] = Object.getOwnPropertyDescriptor(globalThis, key);

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLDialogElement: dom.window.HTMLDialogElement,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    CustomEvent: dom.window.CustomEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  (dom.window as unknown as { __MLSTACK_TOKEN__?: string }).__MLSTACK_TOKEN__ = 'test-token-s17';
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '');
  };
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open');
  };

  return {
    dom,
    host: dom.window.document.querySelector('main')!,
    restore() {
      dom.window.close();
      for (const key of keys) {
        if (prev[key]) Object.defineProperty(globalThis, key, prev[key]!);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

function makeStudy(): StudySummary {
  return {
    id: 'study-s17',
    title: 'Cutover Study',
    hypothesis: 'Verify resilience and cutover',
    mode: 'autonomous',
    status: 'active',
    protocol_epoch: 1,
    root_run_id: 'run-base',
    config: {
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.py'],
      command_template: ['python3', 'train.py'],
      metric: 'accuracy',
      direction: 'maximize',
      max_runs: 6,
      max_wall_time_sec: 60,
      max_total_wall_time_sec: 300,
      max_concurrent_runs: 1,
      approved_at: '2026-12-17T00:00:00Z',
    },
    budget_usage: {
      runs_used: 1,
      max_runs: 6,
      total_wall_time_sec: 12,
      max_total_wall_time_sec: 300,
    },
  };
}

function makeReadiness(): StudyReadinessReport {
  return {
    study_id: 'study-s17',
    title: 'Cutover Study',
    mode: 'autonomous',
    study_status: 'active',
    readiness: 'ready',
    ready_for_auto_mode: true,
    approved: true,
    can_start_auto_mode: true,
    summary: { pass: 1, warn: 0, fail: 0 },
    configured_max_concurrent_runs: 1,
    effective_max_concurrent_runs: 1,
    checks: [{ id: 'baseline', label: 'Baseline', status: 'pass', message: 'Verified managed baseline' }],
    next_steps: [],
  };
}

test('Sprint 17 UI (1): temporary session disables Start Auto Mode and shows storage warning; offline mock and ACP failure UI are labeled honestly', async () => {
  const env = installDom('http://127.0.0.1:4173/');
  const { createRoot } = await import('react-dom/client');
  const { AutoModeBar } = await import('../src/components/AutoModeBar.js');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);
  try {
    let startCalls = 0;
    let stopCalls = 0;
    await act(async () => {
      root.render(
        React.createElement(
          'div',
          null,
          React.createElement(AutoModeBar, {
            projectId: 'proj-1',
            projectRoot: '/tmp/repo-a',
            temporary: true,
            agentAvailable: true,
            study: makeStudy(),
            readiness: makeReadiness(),
            slotPool: null,
            jobs: [],
            autoMode: null,
            steeringDraft: '',
            onSteeringDraftChange: () => {},
            busy: false,
            onStartAutoMode: async () => { startCalls += 1; },
            onStopAutoMode: async () => { stopCalls += 1; },
            onPause: async () => {},
            onSteer: async () => true,
            onResume: async () => {},
          }),
          React.createElement(AgentChat, {
            workspace: true,
            onboarding: false,
            available: true,
            acpMode: 'mock',
            acpDetail: 'Offline mock ACP mode (--mock-acp)',
            mode: 'discuss',
            onModeChange: () => {},
            messages: [
              { id: 'u-1', role: 'user', mode: 'discuss', text: 'Check readiness', timestamp: '2026-12-17T00:00:00Z' },
              {
                id: 'a-1',
                role: 'assistant',
                mode: 'discuss',
                status: 'failed',
                text: 'Turn failed safely without raw RPC output.',
                timestamp: '2026-12-17T00:00:01Z',
              },
            ],
            liveEvents: [],
            draft: '',
            onDraftChange: () => {},
            busy: false,
            onSend: async () => {},
          }),
        ),
      );
    });

    const startBtn = [...env.host.querySelectorAll('button')].find(b => b.textContent?.includes('Start Auto Mode'))!;
    assert.ok(startBtn);
    assert.equal(startBtn.disabled, true, 'Start Auto Mode must be disabled in temporary session');
    assert.match(startBtn.title, /temporary session/i);
    assert.match(env.host.textContent!, /Temporary session:.*Auto Mode and durable conversation saving are disabled/i);
    assert.equal(startCalls, 0);

    // Offline mock badge + detail tooltip + failure recovery controls
    const mockStatus = [...env.host.querySelectorAll('[role="status"]')].find(el => el.textContent === 'Offline mock')!;
    assert.ok(mockStatus, 'Version A must display Offline mock status badge');
    assert.match(mockStatus.getAttribute('title') ?? '', /--mock-acp/);
    assert.match(env.host.textContent!, /Check the agent connection before resending/);
    assert.ok([...env.host.querySelectorAll('button')].some(b => b.textContent === 'Restore prompt'));
    assert.ok([...env.host.querySelectorAll('button')].some(b => b.textContent === 'Retry'));

    // When ACP is unavailable during an active loop, Stop Auto Mode remains enabled
    await act(async () => {
      root.render(
        React.createElement(AutoModeBar, {
          projectId: 'proj-1',
          projectRoot: '/tmp/repo-a',
          temporary: false,
          agentAvailable: false,
          study: makeStudy(),
          readiness: makeReadiness(),
          slotPool: null,
          jobs: [],
          autoMode: {
            study_id: 'study-s17',
            state: 'running',
            running: true,
            paused: false,
            stopping: false,
            loop_active: true,
            adapter_name: 'antigravity',
            started_at: '2026-12-17T00:00:00Z',
            finished_at: null,
            last_stopped_reason: null,
            last_error: 'ACP turn failed safely.',
            turns_executed: 1,
          },
          steeringDraft: '',
          onSteeringDraftChange: () => {},
          busy: false,
          onStartAutoMode: async () => {},
          onStopAutoMode: async () => { stopCalls += 1; },
          onPause: async () => {},
          onSteer: async () => true,
          onResume: async () => {},
        }),
      );
    });
    const stopBtn = [...env.host.querySelectorAll('button')].find(b => b.textContent?.includes('Stop Auto Mode'))!;
    assert.equal(stopBtn.disabled, false, 'Stop Auto Mode must stay enabled when agent is unavailable');
    await act(async () => {
      stopBtn.click();
    });
    assert.equal(stopCalls, 1);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('Sprint 17 UI (2): SSE disconnect/reconnect shows Reconnecting and reconciles canonical thread; keyboard navigation and Escape focus restoration work', async () => {
  const env = installDom('http://127.0.0.1:4173/');

  class MockEventSource {
    static instances: MockEventSource[] = [];
    listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
    onerror: (() => void) | null = null;
    closed = false;
    constructor(public url: string) {
      MockEventSource.instances.push(this);
    }
    addEventListener(type: string, cb: (ev: MessageEvent) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }
    emit(type: string, data: unknown) {
      for (const cb of this.listeners.get(type) ?? []) {
        cb({ data: JSON.stringify(data) } as MessageEvent);
      }
    }
    close() {
      this.closed = true;
    }
  }

  let threadFetches = 0;
  let threadMessages = [
    { id: 'u-1', role: 'user', mode: 'discuss', text: 'Initial message', timestamp: '2026-12-17T00:00:00Z' },
    { id: 'a-1', role: 'assistant', mode: 'discuss', status: 'completed', text: 'Initial reply', timestamp: '2026-12-17T00:00:01Z' },
  ];

  Object.assign(globalThis, {
    EventSource: MockEventSource,
    fetch: async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/api/projects')) {
        return Response.json({
          launch: 'proj-a',
          access: 'stream-key',
          projects: [
            { id: 'proj-a', root: '/tmp/repo-alpha', online: true },
            { id: 'proj-b', root: '/tmp/repo-beta', online: true },
          ],
        });
      }
      if (url.includes('/proj-a/overview')) {
        return Response.json({
          project_id: 'proj-a',
          initialized: true,
          studies: [{ id: 'study-1', title: 'Alpha Study', active: false, coordinator: null, review: null, baseline: 'run-1' }],
          threads: [{ id: 'th-1', study_id: 'study-1', title: 'Alpha Thread', archived: 0, responding: false }],
        });
      }
      if (url.includes('/proj-b/overview')) {
        return Response.json({
          project_id: 'proj-b',
          initialized: true,
          studies: [],
          threads: [{ id: 'th-b', study_id: null, title: 'Beta Thread', archived: 0, responding: false }],
        });
      }
      if (url.includes('/proj-a/threads/th-1')) {
        threadFetches += 1;
        return Response.json({
          id: 'th-1',
          study_id: 'study-1',
          project_id: 'proj-a',
          title: 'Alpha Thread',
          archived: 0,
          draft: '',
          mode: 'discuss',
          unsaved: false,
          messages: threadMessages,
        });
      }
      if (url.includes('/health')) {
        return Response.json({
          ok: true,
          project: '/tmp/repo-alpha',
          acp_mode: 'mock',
          acp_detail: 'Offline mock ACP mode (--mock-acp)',
          acp_available: true,
          version: '1.2.0',
        });
      }
      if (url.includes('/status')) {
        return Response.json({
          studies: [makeStudy()],
          jobs: [],
          auto_mode: {},
          slot_pool: null,
        });
      }
      if (url.includes('/readiness')) return Response.json(makeReadiness());
      if (url.includes('/tree')) return Response.json({ study_id: 'study-1', tree: [] });
      if (url.includes('/report-data')) return Response.json({ report: { study_id: 'study-1', metric: 'accuracy', direction: 'maximize', epochs: [] }, jobs: [] });
      if (url.includes('/decision')) return Response.json({ study_id: 'study-1', report: null });
      if (url.includes('/runs')) return Response.json({ runs: [] });
      return Response.json({});
    },
  });

  const { createRoot } = await import('react-dom/client');
  const { VersionA } = await import('../src/VersionA.js');
  const { App } = await import('../src/App.js');
  assert.ok(VersionA);
  const root = createRoot(env.host);
  try {
    await act(async () => {
      root.render(React.createElement(App));
      await new Promise(r => setTimeout(r, 80));
    });

    const es = MockEventSource.instances.at(-1);
    assert.ok(es, 'EventSource must connect for active study thread');
    const esCountAfterConnect = MockEventSource.instances.length;

    // Initial connected state; waiting past the 250ms scheduleRefresh debounce must NOT trigger a reconnect storm
    await act(async () => {
      es.emit('connected', { project_id: 'proj-a' });
      await new Promise(r => setTimeout(r, 320));
    });
    assert.equal(
      MockEventSource.instances.length,
      esCountAfterConnect,
      'connected -> scheduleRefresh -> refreshAll must hold the single EventSource open without reconnecting',
    );
    assert.match(env.host.querySelector('.thread-bar')?.textContent ?? '', /Saved/);

    // Advance ledger seq before disconnect so manual reconnect resumes with `since=7`
    await act(async () => {
      es.emit('mlstack', { project_id: 'proj-a', study_id: 'study-1', seq: 7, type: 'run.started', aggregate_id: 'run-1' });
      await new Promise(r => setTimeout(r, 20));
    });

    // Simulate SSE disconnect -> Reconnecting… + manual Reconnect now button
    await act(async () => {
      es.onerror?.();
    });
    assert.match(env.host.querySelector('.thread-bar')?.textContent ?? '', /Reconnecting…/);
    const reconnectBtn = [...env.host.querySelectorAll<HTMLButtonElement>('.thread-bar button')].find(b =>
      b.textContent?.includes('Reconnect now'),
    );
    assert.ok(reconnectBtn, 'Reconnect now button must appear while reconnecting');

    // Server produces a new message while disconnected; reconnect reconciles canonical thread
    const fetchesBeforeReconnect = threadFetches;
    threadMessages = [
      ...threadMessages,
      { id: 'u-2', role: 'user', mode: 'plan', text: 'Reconciled question', timestamp: '2026-12-17T00:01:00Z' },
      { id: 'a-2', role: 'assistant', mode: 'plan', status: 'completed', text: 'Reconciled answer after SSE drop', timestamp: '2026-12-17T00:01:02Z' },
    ];
    await act(async () => {
      reconnectBtn.click();
      await new Promise(r => setTimeout(r, 20));
    });
    const reconnectedEs = MockEventSource.instances.at(-1);
    assert.ok(reconnectedEs && reconnectedEs !== es, 'Reconnect now must open a fresh EventSource');
    assert.match(reconnectedEs.url, /[?&]since=7(?:&|$)/, 'Reconnect must resume with since=<lastSequence>');
    await act(async () => {
      reconnectedEs.emit('connected', { project_id: 'proj-a' });
      await new Promise(r => setTimeout(r, 60));
    });
    assert.ok(threadFetches > fetchesBeforeReconnect, 'SSE reconnect must trigger canonical thread reconciliation');
    assert.match(env.host.textContent!, /Reconciled answer after SSE drop/);
    assert.match(env.host.querySelector('.thread-bar')?.textContent ?? '', /Saved/);

    // Keyboard shortcut Ctrl+K opens Command Palette and focuses its search input; Escape closes it
    await act(async () => {
      env.dom.window.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
      await new Promise(r => setTimeout(r, 40));
    });
    const paletteInput = env.host.querySelector<HTMLInputElement>('input[aria-label="Command palette search"]')!;
    assert.ok(paletteInput, 'Ctrl+K must open Command Palette');
    assert.equal(env.dom.window.document.activeElement, paletteInput, 'Ctrl+K must focus Command Palette search input');
    await act(async () => {
      paletteInput.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 40));
    });
    assert.equal(env.host.querySelector('input[aria-label="Command palette search"]'), null, 'Escape must close Command Palette');

    // Open Experiments panel, then press Escape -> panel closes and focus returns to composer textarea
    const expBtn = [...env.host.querySelectorAll('button')].find(b => b.textContent?.includes('Experiments'))!;
    await act(async () => {
      expBtn.click();
      await new Promise(r => setTimeout(r, 40));
    });
    const expSection = env.host.querySelector('section[aria-label="Experiments"]')!;
    assert.ok(expSection, 'Experiments panel must open');
    await act(async () => {
      expSection.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 20));
    });
    assert.equal(env.host.querySelector('section[aria-label="Experiments"]'), null, 'Escape must close Experiments panel');
    const composer = env.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
    assert.equal(env.dom.window.document.activeElement, composer, 'Closing Experiments must restore focus to composer');
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('layout defaults, existing choices and bookmarks keep the launch project in the common workspace', async () => {
  const { App } = await import('../src/App.js');

  const makeMockFetch = (mode?: string) => async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith('/api/projects')) {
      return Response.json({
        launch: 'proj-launch',
        acp_mode: mode,
        access: 'stream-key',
        projects: [
          { id: 'proj-launch', root: '/tmp/repo-launch', online: true },
          { id: 'proj-bg', root: '/tmp/repo-background', online: true },
        ],
      });
    }
    if (url.includes('/proj-launch/overview')) {
      return Response.json({
        project_id: 'proj-launch',
        initialized: true,
        studies: [],
        threads: [{ id: 'th-launch', study_id: null, title: 'Launch Thread', archived: 0, responding: false }],
      });
    }
    if (url.includes('/proj-bg/overview')) {
      return Response.json({
        project_id: 'proj-bg',
        initialized: true,
        studies: [],
        threads: [{ id: 'th-bg', study_id: null, title: 'Background Thread', archived: 0, responding: false }],
      });
    }
    if (url.includes('/proj-launch/threads/th-launch')) {
      return Response.json({
        id: 'th-launch',
        study_id: null,
        project_id: 'proj-launch',
        title: 'Launch Thread',
        archived: 0,
        draft: '',
        mode: 'discuss',
        unsaved: false,
        messages: [],
      });
    }
    if (url.includes('/proj-launch/threads')) {
      return Response.json({
        threads: [
          {
            id: 'th-launch',
            study_id: null,
            project_id: 'proj-launch',
            title: 'Launch Thread',
            archived: 0,
            draft: '',
            mode: 'discuss',
            unsaved: false,
            messages: [],
          },
        ],
      });
    }
    if (url.includes('/health')) {
      return Response.json({
        ok: true,
        project: '/tmp/repo-launch',
        acp_mode: 'mock',
        acp_detail: 'Offline mock ACP mode (--mock-acp)',
        acp_available: true,
        version: '1.2.0',
      });
    }
    if (url.includes('/status')) {
      return Response.json({ studies: [], jobs: [], auto_mode: {}, slot_pool: null });
    }
    return Response.json({});
  };

  class NoopEventSource {
    onerror: (() => void) | null = null;
    addEventListener() {}
    close() {}
  }

  const { createRoot } = await import('react-dom/client');
  for (const [mode, ui, saved, expected] of [
    ['mock', '', null, true],
    ['antigravity', '', null, false],
    [undefined, '', null, false],
    ['mock', '', 'false', false],
    ['antigravity', '', 'true', true],
    ['mock', 'classic', 'true', false],
    ['antigravity', 'adaptive', 'false', true],
    ['mock', 'unknown', 'broken', true],
  ] as const) {
    const env = installDom('http://127.0.0.1:4173/?keep=yes' + (ui ? '&ui=' + ui : '') + '#here');
    const { localStorage, location } = env.dom.window;
    if (saved !== null) localStorage.setItem('mlstack.adaptive', saved);
    Object.assign(globalThis, { EventSource: NoopEventSource, fetch: makeMockFetch(mode) });
    const root = createRoot(env.host);
    const layoutSwitch = (adaptive: boolean) => Array.from(env.host.querySelectorAll('aside button'))
      .find(b => b.textContent?.trim() === (adaptive ? 'Use classic layout' : 'Use adaptive layout'));
    try {
      await act(async () => root.render(<App />));
      const toggle = layoutSwitch(expected);
      assert.ok(toggle, JSON.stringify({ mode, ui, saved, expected }));
      assert.equal(localStorage.getItem('mlstack.adaptive'), saved);
      assert.equal(env.host.querySelector('nav[aria-label="Study workspace"]'), null, 'repo chats stay chat-only');
      assert.equal(env.host.querySelector('nav[aria-label="Projects and conversations"]'), null);
      await act(async () => (toggle as HTMLButtonElement).click());
      assert.ok(layoutSwitch(!expected));
      const scope = mode === 'mock' ? 'mock' : 'live';
      assert.equal(localStorage.getItem('mlstack.adaptive.' + scope), String(!expected));
      assert.equal(localStorage.getItem('mlstack.adaptive.' + (scope === 'mock' ? 'live' : 'mock')), null);
      assert.equal(new URLSearchParams(location.search).get('ui'), expected ? 'classic' : 'adaptive');
      assert.equal(new URLSearchParams(location.search).get('keep'), 'yes');
      assert.equal(location.hash, '#here');
      assert.equal(env.host.querySelector('button.project[aria-current="true"]')?.getAttribute('title'), '/tmp/repo-launch');
    } finally {
      await act(async () => root.unmount());
      env.restore();
    }
  }
});

test('Sprint 17 UI (4): AgentChat renders Model and Effort level selectors filtered by model capabilities', async () => {
  const env = installDom('http://127.0.0.1:4173/');
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);
  const config = {
    currentModel: 'gemini-4-neon',
    models: [
      { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
    ],
    currentEffort: 'high',
    effortConfigId: 'thought_level',
    efforts: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra' },
    ],
    effortsByModel: {
      'gemini-4-hydrogen': ['low', 'high', 'xhigh'],
      'gemini-4-carbon': ['low', 'high'],
      'gemini-pro-orchestrator-neon': [],
    },
  };
  let pickedModel = '';
  let pickedEffort = '';
  try {
    await act(async () => {
      root.render(
        React.createElement(AgentChat, {
          workspace: true,
          onboarding: false,
          available: true,
          acpMode: 'antigravity',
          acpDetail: 'CLI found',
          agentConfig: config,
          model: 'gemini-4-carbon',
          effort: 'low',
          onModelChange: m => { pickedModel = m; },
          onEffortChange: e => { pickedEffort = e; },
          mode: 'discuss',
          onModeChange: () => {},
          messages: [],
          liveEvents: [],
          draft: '',
          onDraftChange: () => {},
          busy: false,
          onSend: async () => {},
        }),
      );
    });
    const modelSel = env.host.querySelector<HTMLSelectElement>('select[aria-label="Model"]')!;
    const effortSel = env.host.querySelector<HTMLSelectElement>('select[aria-label="Effort level"]')!;
    assert.ok(modelSel && effortSel);
    const effortValues = [...effortSel.options].map(o => o.value);
    assert.deepEqual(effortValues, ['', 'low', 'high'], 'Carbon must hide unsupported xhigh effort');
    assert.equal(pickedModel, '');
    assert.equal(pickedEffort, '');

    // Orchestrator hides effort selector completely
    await act(async () => {
      root.render(
        React.createElement(AgentChat, {
          workspace: true,
          onboarding: false,
          available: true,
          acpMode: 'antigravity',
          acpDetail: 'CLI found',
          agentConfig: config,
          model: 'gemini-pro-orchestrator-neon',
          effort: '',
          onModelChange: () => {},
          onEffortChange: () => {},
          mode: 'discuss',
          onModeChange: () => {},
          messages: [],
          liveEvents: [],
          draft: '',
          onDraftChange: () => {},
          busy: false,
          onSend: async () => {},
        }),
      );
    });
    assert.equal(env.host.querySelector('select[aria-label="Effort level"]'), null);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('a layout switch works with blocked storage and leaves other URL state intact', async () => {
  const env = installDom('http://127.0.0.1:4173/?study=sample#details');
  const { readAdaptiveChoice, saveAdaptiveChoice } = await import('../src/preferences.js');
  try {
    Object.defineProperty(env.dom.window, 'localStorage', { get() { throw new Error('blocked'); } });
    assert.equal(readAdaptiveChoice(false), undefined);
    saveAdaptiveChoice(false, false);
    assert.equal(readAdaptiveChoice(false), false);
    assert.equal(env.dom.window.location.search, '?study=sample&ui=classic');
    assert.equal(env.dom.window.location.hash, '#details');
    saveAdaptiveChoice(true, false);
    assert.equal(readAdaptiveChoice(false), true);
  } finally {
    env.restore();
  }
});
