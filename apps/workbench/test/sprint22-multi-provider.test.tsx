import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import AgentChat from '../src/components/AgentChat.js';
import { AutoModeBar } from '../src/components/AutoModeBar.js';
import { PairPhoneModal } from '../src/components/PairPhoneModal.js';
import type { ProviderSummary } from '../src/types.js';

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:4173/',
  });
  (globalThis as Record<string, unknown>).window = dom.window;
  (globalThis as Record<string, unknown>).document = dom.window.document;
  (globalThis as Record<string, unknown>).HTMLElement = dom.window.HTMLElement;
  (globalThis as Record<string, unknown>).HTMLDialogElement = dom.window.HTMLDialogElement;
  (globalThis as Record<string, unknown>).Node = dom.window.Node;
  (globalThis as Record<string, unknown>).Event = dom.window.Event;
  (globalThis as Record<string, unknown>).CustomEvent = dom.window.CustomEvent;
  (globalThis as Record<string, unknown>).MutationObserver = dom.window.MutationObserver;
  (globalThis as Record<string, unknown>).ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  if (!dom.window.HTMLDialogElement.prototype.showModal) {
    dom.window.HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
  }
  if (!dom.window.HTMLDialogElement.prototype.close) {
    dom.window.HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
    };
  }
  return dom;
}

const SAMPLE_PROVIDERS: ProviderSummary[] = [
  {
    id: 'antigravity',
    label: 'Antigravity',
    kind: 'acp',
    available: true,
    authState: 'ready',
    detail: 'Antigravity CLI ready',
    action: null,
    sessionConfig: {
      currentModel: 'gemini-4-neon',
      models: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      currentEffort: 'medium',
      effortConfigId: 'thought_level',
      efforts: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
      effortsByModel: { 'gemini-4-neon': ['medium', 'high'] },
    },
  },
  {
    id: 'codex',
    label: 'Codex (ChatGPT)',
    kind: 'codex',
    available: true,
    authState: 'ready',
    detail: 'ChatGPT subscription ready',
    action: null,
    sessionConfig: {
      currentModel: 'gpt-5.4',
      models: [{ value: 'gpt-5.4', name: 'GPT-5.4' }],
      currentEffort: 'high',
      effortConfigId: 'effort',
      efforts: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
      effortsByModel: { 'gpt-5.4': ['low', 'high'] },
    },
  },
  {
    id: 'claude',
    label: 'Claude Code',
    kind: 'claude',
    available: false,
    authState: 'auth_required',
    detail: 'Run claude login',
    action: 'Sign in with claude login',
    sessionConfig: null,
  },
];

test('Sprint 22 UI (1): AgentChat and AutoModeBar render Provider/Model/Effort selectors and disable Send/Start for unavailable providers', async () => {
  const dom = setupDom();
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);

  const selectedProviders: string[] = [];
  const studyChanges: Array<Record<string, unknown>> = [];

  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(AgentChat, {
          acpMode: 'antigravity',
          acpDetail: 'Ready',
          available: true,
          providers: SAMPLE_PROVIDERS,
          defaultProvider: 'antigravity',
          provider: 'claude',
          onProviderChange: p => selectedProviders.push(p),
          agentConfig: null,
          mode: 'discuss',
          onModeChange: () => {},
          messages: [],
          liveEvents: [],
          draft: 'hello',
          onDraftChange: () => {},
          busy: false,
          onSend: async () => {},
        }),
        React.createElement(AutoModeBar, {
          study: {
            id: 'study_1',
            title: 'Multi-provider study',
            hypothesis: 'Compare lr',
            mode: 'autonomous',
            status: 'active',
          },
          readiness: {
            study_id: 'study_1',
            title: 'Multi-provider study',
            mode: 'autonomous',
            study_status: 'active',
            readiness: 'ready',
            ready_for_auto_mode: true,
            approved: true,
            can_start_auto_mode: true,
            summary: { pass: 1, warn: 0, fail: 0 },
            configured_max_concurrent_runs: 1,
            effective_max_concurrent_runs: 1,
            checks: [],
            next_steps: [],
          },
          slotPool: null,
          autoMode: null,
          steeringDraft: '',
          onSteeringDraftChange: () => {},
          busy: false,
          agentAvailable: true,
          providers: SAMPLE_PROVIDERS,
          defaultProvider: 'antigravity',
          studyAgentConfig: { provider: 'codex', model: 'gpt-5.4', effort: 'high' },
          studyProviderSessionConfig: SAMPLE_PROVIDERS[1]!.sessionConfig,
          onStudyAgentConfigChange: patch => studyChanges.push(patch as Record<string, unknown>),
          onStartAutoMode: async () => {},
          onStopAutoMode: async () => {},
          onPause: async () => {},
          onSteer: async () => true,
          onResume: async () => {},
        }),
      ),
    );
  });

  const providerSelect = container.querySelector('select[aria-label="Provider"]') as HTMLSelectElement | null;
  assert.ok(providerSelect, 'AgentChat should render Provider select');
  assert.equal(providerSelect.value, 'claude');

  // Send button must be disabled when selected provider (Claude) is unavailable (no silent fallback!)
  const sendBtn = container.querySelector('button[aria-label="Send ↑"]') as HTMLButtonElement | null;
  assert.ok(sendBtn);
  assert.equal(sendBtn.disabled, true);

  // Study provider/model/effort selectors render in AutoModeBar
  const studyProv = container.querySelector('select[aria-label="Study provider"]') as HTMLSelectElement | null;
  const studyModel = container.querySelector('select[aria-label="Study model"]') as HTMLSelectElement | null;
  const studyEffort = container.querySelector('select[aria-label="Study effort"]') as HTMLSelectElement | null;
  assert.ok(studyProv && studyModel && studyEffort);
  assert.equal(studyProv.value, 'codex');
  assert.equal(studyModel.value, 'gpt-5.4');
  assert.equal(studyEffort.value, 'high');

  await act(async () => {
    root.unmount();
  });
  dom.window.close();
});

test('Sprint 22 UI (2): PairPhoneModal loads remote status and renders generated QR SVG', async () => {
  const dom = setupDom();
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);

  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/remote/status')) {
      return new Response(
        JSON.stringify({
          tailscale: {
            available: true,
            running: true,
            tailscale_state: 'Running',
            dns_host: 'rig.tail42.ts.net',
            https_url: 'https://rig.tail42.ts.net',
            local_port: 4173,
            https_port: 443,
            owned_by_mlstack: true,
            last_checked_at: new Date().toISOString(),
            last_error: null,
          },
          active_remote_sessions: 1,
          pending_pairing_grants: 0,
          can_manage: true,
          remote_scopes: ['read', 'pause', 'steer', 'resume', 'stop'],
          desktop_only_scopes: ['approve', 'unlock', 'apply'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/api/remote/pairing')) {
      return new Response(
        JSON.stringify({
          pairing_url: 'https://rig.tail42.ts.net/pair?code=testcode1234567890',
          code: 'testcode1234567890',
          qr_svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21"><rect width="21" height="21"/></svg>',
          created_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          ttl_seconds: 300,
          tailscale_active: true,
          scopes: ['read', 'pause', 'steer', 'resume', 'stop'],
          desktop_only_scopes: ['approve', 'unlock', 'apply'],
          active_remote_sessions: 1,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(PairPhoneModal, { open: true, onClose: () => {} }));
    });
    assert.match(container.textContent ?? '', /Active HTTPS/);
    assert.match(container.textContent ?? '', /Approve, Unlock, and Apply/i);

    const genBtn = [...container.querySelectorAll('button')].find(b => /Generate 5-min QR Code/i.test(b.textContent ?? ''));
    assert.ok(genBtn);
    await act(async () => {
      genBtn.click();
    });

    const img = container.querySelector('img[alt="MLStack Mobile Pairing QR Code"]') as HTMLImageElement | null;
    assert.ok(img, 'QR code image should render after generating pairing grant');
    assert.ok(img.src.startsWith('data:image/svg+xml'));
    assert.match(container.textContent ?? '', /https:\/\/rig\.tail42\.ts\.net\/pair\?code=testcode1234567890/);
  } finally {
    globalThis.fetch = prevFetch;
    await act(async () => {
      root.unmount();
    });
    dom.window.close();
  }
});

test('catalog changes keep unavailable choices visible and block Send and Retry until resolved', async () => {
  const dom = setupDom();
  const host = dom.window.document.getElementById('root')!;
  const root = createRoot(host);
  const config = SAMPLE_PROVIDERS.find(p => p.id === 'codex')!.sessionConfig!;
  const timestamp = new Date().toISOString();
  const render = (provider: string, model: string, effort: string) => act(async () => {
    root.render(<AgentChat acpMode="antigravity" acpDetail="Ready" available
      provider={provider} providers={SAMPLE_PROVIDERS} model={model} effort={effort}
      onProviderChange={() => {}} onModelChange={() => {}} onEffortChange={() => {}}
      agentConfig={config} mode="discuss" onModeChange={() => {}}
      draft="unsent text" onDraftChange={() => {}} busy={false}
      messages={[
        { id: 'u', role: 'user', mode: 'discuss', timestamp, text: 'previous' },
        { id: 'a', role: 'assistant', mode: 'discuss', timestamp, text: 'offline', status: 'failed' },
      ]} liveEvents={[]} onSend={async () => { assert.fail('unexpected provider call'); }} />);
  });
  const send = () => host.querySelector<HTMLButtonElement>('.send-btn')!;
  const retry = () => Array.from(host.querySelectorAll('button')).find(b => b.textContent === 'Retry')!;
  try {
    for (const [provider, model, effort, picker] of [
      ['removed', '', '', 'Provider'],
      ['codex', 'removed', '', 'Model'],
      ['codex', 'gpt-5.4', 'removed', 'Effort level'],
    ] as const) {
      await render(provider, model, effort);
      assert.equal(host.querySelector<HTMLSelectElement>(`select[aria-label="${picker}"]`)?.value, 'removed');
      assert.match(host.textContent!, /removed.*unavailable/);
      assert.ok(send().disabled);
      assert.ok(retry().disabled);
    }
    await render('codex', 'gpt-5.4', 'low');
    assert.equal(send().disabled, false);
    assert.equal(retry().disabled, false);
    assert.equal(host.querySelector('textarea')?.value, 'unsent text');
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('Auto Mode requires confirmed agent settings while supervision stays available', async () => {
  const dom = setupDom();
  const host = dom.window.document.getElementById('root')!;
  const root = createRoot(host);
  let reloads = 0;
  const render = (status: 'ready' | 'loading' | 'saving' | 'failed', model = 'gpt-5.4') =>
    act(async () => root.render(<AutoModeBar
      study={{ id: 's', title: 'Study', hypothesis: 'Example', status: 'active', mode: 'autonomous' }}
      readiness={{ study_id: 's', title: 'Study', mode: 'autonomous', study_status: 'active',
        readiness: 'ready', approved: true, ready_for_auto_mode: true, can_start_auto_mode: true,
        summary: { pass: 1, warn: 0, fail: 0 }, configured_max_concurrent_runs: 1,
        effective_max_concurrent_runs: 1, checks: [], next_steps: [] }}
      slotPool={null} autoMode={null} steeringDraft="" onSteeringDraftChange={() => {}} busy={false}
      agentAvailable providers={SAMPLE_PROVIDERS} defaultProvider="antigravity"
      configStatus={status} onReloadConfig={() => reloads++}
      studyAgentConfig={{ provider: 'codex', model, effort: 'low' }}
      studyProviderSessionConfig={SAMPLE_PROVIDERS[1]!.sessionConfig}
      onStudyAgentConfigChange={() => {}} onStartAutoMode={async () => { assert.fail('Unexpected start'); }}
      onStopAutoMode={async () => {}} onPause={async () => {}} onResume={async () => {}}
      onSteer={async () => true} />));
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === label)!;
  try {
    await render('ready');
    assert.equal(button('Start Auto Mode').disabled, false);
    await render('ready', 'retired');
    assert.ok(button('Start Auto Mode').disabled);
    assert.match(host.textContent!, /retired.*unavailable/);
    for (const status of ['loading', 'saving', 'failed'] as const) {
      await render(status);
      assert.ok(button('Start Auto Mode').disabled);
      assert.equal(button('Pause study').disabled, false);
    }
    await act(async () => button('Reload study agent').click());
    assert.equal(reloads, 1);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});
