import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  buildSseStreamUrl,
  computeRetryDelayMs,
  connectionReducer,
  createInitialConnectionState,
  DISCONNECT_HOLD_DOWN_MS,
  MAX_RETRY_DELAY_MS,
  projectUiConnectionStatus,
  resolveDisplayPhase,
} from '../src/connection.js';
import {
  decrementOpenModelPickerCount,
  getChatSendBlockReason,
  hasOpenModelPicker,
  incrementOpenModelPickerCount,
  providerModelKey,
  recallProviderPick,
  rememberProviderPick,
  sanitizePickForConfig,
} from '../src/provider-models.js';
import { AutoModeBar } from '../src/components/AutoModeBar.js';
import { ChartsAndTree } from '../src/components/ChartsAndTree.js';
import AgentChat from '../src/components/AgentChat.js';
import type { ProviderSummary, RunTreeNode, StudySummary } from '../src/types.js';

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

test('Sprint 24 Wave 1 (1): connectionReducer enforces generation guard, equal-jitter backoff, 20s hold-down, and since cursor', () => {
  // Equal-jitter bounds: [cap/2, cap], capped at 300s
  assert.equal(computeRetryDelayMs(0, () => 0), 500);
  assert.equal(computeRetryDelayMs(0, () => 1), 1_000);
  assert.equal(computeRetryDelayMs(2, () => 0.5), 3_000);
  assert.equal(computeRetryDelayMs(20, () => 1), MAX_RETRY_DELAY_MS);
  assert.equal(computeRetryDelayMs(20, () => 0), MAX_RETRY_DELAY_MS / 2);

  // State transitions & generation guard
  let s = createInitialConnectionState();
  s = connectionReducer(s, { type: 'reset' });
  assert.equal(s.phase, 'connecting');
  assert.equal(s.generation, 1);

  // Stale generation event is ignored
  const stale = connectionReducer(s, { type: 'connected', generation: 0, now: 1_000 });
  assert.equal(stale.phase, 'connecting');

  // Matching generation connects and advances sequence cursor
  s = connectionReducer(s, { type: 'connected', generation: 1, now: 1_000 });
  assert.equal(s.phase, 'connected');
  assert.equal(projectUiConnectionStatus(s, 1_000), 'ready');

  s = connectionReducer(s, { type: 'event_seq', generation: 1, seq: 42 });
  assert.equal(s.lastSequence, 42);

  // Failure enters reconnecting (amber) during 20s hold-down, then escalates to error (red)
  s = connectionReducer(s, { type: 'failed', generation: 1, now: 2_000, error: 'drop', random: () => 1 });
  assert.equal(s.phase, 'reconnecting');
  assert.equal(s.attempt, 1);
  assert.equal(s.retryAt, 3_000);
  assert.equal(resolveDisplayPhase(s, 10_000), 'reconnecting');
  assert.equal(projectUiConnectionStatus(s, 10_000), 'synchronizing');
  assert.equal(resolveDisplayPhase(s, 2_000 + DISCONNECT_HOLD_DOWN_MS), 'error');
  assert.equal(projectUiConnectionStatus(s, 2_000 + DISCONNECT_HOLD_DOWN_MS), 'disconnected');

  // Reconnect URL includes `since=42`
  const url = buildSseStreamUrl({
    baseUrl: 'http://127.0.0.1:4173',
    apiPrefix: '/api/projects/p1',
    access: 'tok',
    clientId: 'tab-1',
    studyId: 'study-1',
    threadId: 'thread-1',
    sinceSeq: s.lastSequence,
  });
  assert.match(url, /[?&]since=42(?:&|$)/);

  // Manual reconnect bumps generation and resets attempt counter
  const manual = connectionReducer(s, { type: 'manual_reconnect', now: 25_000 });
  assert.equal(manual.generation, 2);
  assert.equal(manual.attempt, 0);
  assert.equal(manual.phase, 'reconnecting');
  assert.equal(manual.retryAt, null);
});

test('Sprint 24 Wave 1 (2): provider-models isolates per-provider memory, sanitizes incompatible picks, and reports send-block reasons', () => {
  assert.equal(providerModelKey('claude', 'sonnet-4'), 'claude:sonnet-4');
  assert.notEqual(providerModelKey('claude', 'default'), providerModelKey('codex', 'default'));

  let mem = rememberProviderPick({}, 'claude', 'antigravity', { model: 'claude-sonnet-4', effort: 'high' });
  mem = rememberProviderPick(mem, 'codex', 'antigravity', { model: 'gpt-5.4', effort: 'low' });

  assert.deepEqual(recallProviderPick(mem, 'claude', 'antigravity'), { model: 'claude-sonnet-4', effort: 'high' });
  assert.deepEqual(recallProviderPick(mem, 'codex', 'antigravity'), { model: 'gpt-5.4', effort: 'low' });
  assert.deepEqual(recallProviderPick(mem, 'vibe', 'antigravity'), { model: '', effort: '' });

  const sanitized = sanitizePickForConfig(
    { model: 'claude-sonnet-4', effort: 'xhigh' },
    {
      currentModel: 'gpt-5.4',
      models: [{ value: 'gpt-5.4', name: 'GPT-5.4' }],
      currentEffort: 'low',
      effortConfigId: 'effort',
      efforts: [{ value: 'low', name: 'Low' }],
      effortsByModel: { 'gpt-5.4': ['low'] },
    },
  );
  assert.deepEqual(sanitized, { model: '', effort: '' });

  const unavailableProvider: ProviderSummary = {
    id: 'codex',
    label: 'Codex',
    kind: 'codex',
    available: false,
    authState: 'not_configured',
    detail: 'codex CLI not found',
    action: 'Install codex CLI',
    sessionConfig: null,
  };
  assert.match(
    getChatSendBlockReason({
      available: false,
      activeProvider: unavailableProvider,
      providerLabel: 'Codex',
      draft: 'hello',
      busy: false,
    }) ?? '',
    /Codex unavailable/,
  );

  // Picker visibility WeakMap counter
  const dom = setupDom();
  assert.equal(hasOpenModelPicker(dom.window.document), false);
  incrementOpenModelPickerCount(dom.window.document);
  assert.equal(hasOpenModelPicker(dom.window.document), true);
  decrementOpenModelPickerCount(dom.window.document);
  assert.equal(hasOpenModelPicker(dom.window.document), false);
});

test('Sprint 24 Wave 1 (3): AgentChat renders loading/empty/refresh model states and explicit send-block tooltip', async () => {
  const dom = setupDom();
  const host = dom.window.document.getElementById('root')!;
  const root = createRoot(host);
  let refreshed = 0;

  try {
    // Loading state
    await act(async () => {
      root.render(
        React.createElement(AgentChat, {
          acpMode: 'antigravity',
          acpDetail: 'Ready',
          available: true,
          mode: 'discuss',
          onModeChange: () => {},
          messages: [],
          liveEvents: [],
          draft: '',
          onDraftChange: () => {},
          busy: false,
          onSend: async () => {},
          provider: 'codex',
          providers: [
            {
              id: 'codex',
              label: 'Codex',
              kind: 'codex',
              available: true,
              authState: 'ready',
              detail: 'Ready',
              action: null,
              sessionConfig: null,
            },
          ],
          agentConfig: null,
          agentConfigLoading: true,
          onModelChange: () => {},
          onRefreshModels: () => {
            refreshed += 1;
          },
        }),
      );
    });
    assert.match(host.textContent ?? '', /Loading models…/);
    assert.equal(Boolean(host.querySelector('select[aria-label="Model"]')), false);

    // Empty catalog state with working Refresh button
    await act(async () => {
      root.render(
        React.createElement(AgentChat, {
          acpMode: 'antigravity',
          acpDetail: 'Ready',
          available: true,
          mode: 'discuss',
          onModeChange: () => {},
          messages: [],
          liveEvents: [],
          draft: '',
          onDraftChange: () => {},
          busy: false,
          onSend: async () => {},
          provider: 'codex',
          providers: [
            {
              id: 'codex',
              label: 'Codex',
              kind: 'codex',
              available: true,
              authState: 'ready',
              detail: 'Ready',
              action: null,
              sessionConfig: null,
            },
          ],
          agentConfig: null,
          agentConfigLoading: false,
          onModelChange: () => {},
          onRefreshModels: () => {
            refreshed += 1;
          },
        }),
      );
    });
    assert.match(host.textContent ?? '', /No model list reported by Codex/);
    const refreshBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Refresh');
    assert.ok(refreshBtn, 'Refresh button must be rendered when model list is empty');
    await act(async () => {
      refreshBtn.click();
    });
    assert.equal(refreshed, 1);

    const sendBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Send ↑"]');
    assert.ok(sendBtn);
    assert.equal(sendBtn.disabled, true);
    assert.match(sendBtn.title, /Enter a message to send/);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test('Sprint 24 Wave 1 (4): AutoModeBar reads budget limits from study.config and ChartsAndTree reads final_value and diagnostics_summary.flags', async () => {
  const dom = setupDom();
  const host = dom.window.document.getElementById('root')!;
  const root = createRoot(host);

  const study: StudySummary = {
    id: 'study-gpu',
    title: 'Char LM GPU',
    hypothesis: 'Improve val_loss',
    mode: 'autonomous',
    status: 'active',
    protocol_epoch: 1,
    config: {
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.py'],
      max_runs: 15,
      max_wall_time_sec: 300,
      max_total_wall_time_sec: 1200,
      approved_at: '2026-12-20T00:00:00Z',
    },
    // Matches real studyBudgetUsage() shape where limit fields are omitted
    budget_usage: {
      runs_used: 10,
      max_runs: undefined as unknown as null,
      total_wall_time_sec: 65,
      max_total_wall_time_sec: undefined as unknown as null,
    },
  };

  const tree: RunTreeNode[] = [
    {
      id: 'run-base',
      name: 'baseline',
      status: 'completed',
      protocol_epoch: 1,
      metric: 'val_loss',
      final_value: 0.41234,
      parent_run_id: null,
      diagnostics_summary: { flags: ['nan_spike', 'low_gpu_util'] },
      children: [],
    },
  ];

  try {
    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(AutoModeBar, {
            study,
            readiness: null,
            slotPool: null,
            autoMode: null,
            steeringDraft: '',
            onSteeringDraftChange: () => {},
            busy: false,
            agentAvailable: true,
            onStartAutoMode: async () => {},
            onStopAutoMode: async () => {},
            onPause: async () => {},
            onSteer: async () => true,
            onResume: async () => {},
          }),
          React.createElement(ChartsAndTree, {
            reportData: null,
            tree,
            selectedRunId: null,
            onSelectRun: () => {},
          }),
        ),
      );
    });

    const text = host.textContent ?? '';
    assert.match(text, /Budget runs:\s*10\/15/, 'Budget runs must fall back to study.config.max_runs');
    assert.match(text, /Wall time:\s*1m 5s\/20m 0s/, 'Wall time limit must fall back to study.config.max_total_wall_time_sec');
    assert.doesNotMatch(text, /10\/∞/);
    assert.doesNotMatch(text, /1m 5s\/0s/);

    assert.match(text, /val_loss=0\.41234/, 'Lineage tree must read node.final_value');
    assert.match(text, /nan_spike/, 'Lineage tree must render node.diagnostics_summary.flags');
    assert.match(text, /low_gpu_util/);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});
