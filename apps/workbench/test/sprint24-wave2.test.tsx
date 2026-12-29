import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { ProviderSetupPanel } from '../src/components/ProviderSetupPanel.js';
import AgentChat from '../src/components/AgentChat.js';
import { RecoveryBanner } from '../src/components/RecoveryBanner.js';
import { PageEmptyState, PageEmptyTile, PageEmptyTiles } from '../src/components/ui/PanelState.js';
import { ExperimentInspector } from '../src/components/ExperimentInspector.js';
import { RunEvidence } from '../src/components/RunEvidence.js';
import { VersionA } from '../src/VersionA.js';
import {
  buildAutonomousConfigFromForm,
  DEFAULT_STRUCTURED_STUDY_DRAFT,
  deriveOnboardingChecklist,
  checkStructuredConversion,
  hydrateStructuredDraftFromConfig,
  parseAdvancedStudyConfigJson,
} from '../src/onboarding-logic.js';
import {
  createEmptyComparisonState,
  createEmptyRunDetailState,
} from '../src/state.js';
import { createInitialConnectionState, DISCONNECT_HOLD_DOWN_MS } from '../src/connection.js';
import type { ProviderSummary, RunDetailResponse, RunListItem } from '../src/types.js';

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://127.0.0.1:4173/',
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLDialogElement: dom.window.HTMLDialogElement,
    FormData: dom.window.FormData,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    CustomEvent: dom.window.CustomEvent,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle,
    ResizeObserver: class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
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

test('Sprint 24 Wave 2 (1): ProviderSetupPanel displays 3 honest stages, copyable verified CLI command, and triggers Verify/Retry', async () => {
  const dom = setupDom();
  const host = dom.window.document.getElementById('root')!;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  let verifiedId: string | null = null;
  const launches: string[] = [];
  Object.assign(dom.window, { mlstackDesktop: { openProviderLogin: async (id: string) => { launches.push(id); } } });
  let failNext = true;

  const providers: ProviderSummary[] = [
    {
      id: 'claude',
      label: 'Claude Code',
      kind: 'claude',
      available: true,
      installed: true,
      signedIn: 'no',
      verified: false,
      checkedAt: '2026-12-20T10:00:00.000Z',
      signInCommand: 'claude auth login',
      authState: 'auth_required',
      detail: 'Claude Code requires subscription sign-in.',
      action: 'Run `claude auth login` in your terminal.',
      sessionConfig: null,
    },
    {
      id: 'codex',
      label: 'Codex (ChatGPT)',
      kind: 'codex',
      available: true,
      installed: true,
      signedIn: 'unknown',
      verified: false,
      checkedAt: null,
      signInCommand: 'codex login',
      authState: 'unverified',
      detail: 'Not verified yet.',
      action: null,
      sessionConfig: null,
    },
    {
      id: 'gemini-cli',
      label: 'Gemini CLI',
      kind: 'acp',
      available: false,
      installed: false,
      signedIn: 'no',
      verified: false,
      checkedAt: null,
      signInCommand: 'gemini',
      authState: 'not_configured',
      detail: 'Gemini CLI not installed.',
      action: 'Install gemini on PATH.',
      sessionConfig: null,
    },
  ];

  try {
    await act(async () => {
      root.render(
        React.createElement(ProviderSetupPanel, {
          providers,
          defaultProvider: 'claude',
          onVerifyProvider: async id => {
            verifiedId = id;
            if (id === 'codex' && failNext) {
              failNext = false;
              throw new Error('offline');
            }
          },
        }),
      );
    });
    const text = host.textContent ?? '';
    assert.match(text, /Installed/);
    assert.match(text, /Sign in required/);
    assert.match(text, /Not checked/);
    assert.match(text, /Not verified/);
    assert.match(text, /Not installed/);
    assert.match(text, /claude auth login/);
    assert.doesNotMatch(text, /codex login/);
    assert.doesNotMatch(text, /Sign in with agy/i);

    const claudeCard = host.querySelector('[data-provider-id="claude"]')!;
    const login = [...claudeCard.querySelectorAll('button')].find(b => b.textContent?.includes('Sign in with Claude'))!;
    await act(async () => login.click());
    assert.deepEqual(launches, ['claude']);
    assert.match(claudeCard.textContent!, /Finish signing in/);
    assert.equal(verifiedId, null);
    const retryBtn = [...claudeCard.querySelectorAll('button')].find(b => /Retry/.test(b.textContent ?? ''))!;
    assert.ok(retryBtn);
    await act(async () => {
      retryBtn.click();
    });
    assert.equal(verifiedId, 'claude');

    const choose = async (label: string) => act(async () => {
      [...host.querySelectorAll<HTMLButtonElement>('.provider-navigation button')].find(b => b.textContent?.includes(label))!.click();
    });
    await choose('Codex');
    assert.match(host.textContent!, /codex login/);
    const codexCard = host.querySelector('[data-provider-id="codex"]')!;
    const verifyBtn = [...codexCard.querySelectorAll('button')].find(b => /Verify/.test(b.textContent ?? ''))!;
    assert.ok(verifyBtn);
    await act(async () => {
      verifyBtn.click();
    });
    assert.equal(verifiedId, 'codex');
    assert.ok(codexCard.querySelector('[role="alert"]'));
    assert.equal(claudeCard.querySelector('[role="alert"]'), null);
    assert.match(verifyBtn.textContent!, /Retry/);
    await act(async () => verifyBtn.click());
    assert.equal(codexCard.querySelector('[role="alert"]'), null);
    const copy = codexCard.querySelector<HTMLButtonElement>('[aria-label^="Copy sign-in"]')!;
    await act(async () => copy.click());
    assert.match(codexCard.textContent!, /Clipboard unavailable/);

    await choose('Gemini');
    const geminiCard = host.querySelector('[data-provider-id="gemini-cli"]')!;
    const geminiBtn = [...geminiCard.querySelectorAll('button')].find(b => /Verify|Retry/.test(b.textContent ?? ''))!;
    assert.equal(geminiBtn.disabled, true);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('Sprint 24 Wave 2 (1b): ProviderSetupPanel surfaces Desktop sign-in errors, supports vibe-acp --setup, and tracks initialProviderId', async () => {
  const dom = setupDom();
  const host = dom.window.document.getElementById('root')!;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  const launches: string[] = [];
  Object.assign(dom.window, {
    mlstackDesktop: {
      openProviderLogin: async (id: string) => {
        launches.push(id);
        if (id === 'codex') {
          throw new Error("Error invoking remote method 'mlstack:open-provider-login': Error: Codex CLI not found.");
        }
      },
    },
  });

  const providers: ProviderSummary[] = [
    {
      id: 'mistral-vibe',
      label: 'Mistral Vibe',
      kind: 'acp',
      available: true,
      installed: true,
      signedIn: 'no',
      verified: false,
      checkedAt: null,
      signInCommand: 'vibe-acp --setup',
      authState: 'auth_required',
      detail: 'Authentication required.',
      action: 'Run `vibe-acp --setup`.',
      sessionConfig: null,
    },
    {
      id: 'codex',
      label: 'Codex (ChatGPT)',
      kind: 'codex',
      available: true,
      installed: true,
      signedIn: 'unknown',
      verified: false,
      checkedAt: null,
      signInCommand: 'codex login',
      authState: 'unverified',
      detail: 'Not verified yet.',
      action: null,
      sessionConfig: null,
    },
  ];

  try {
    await act(async () => {
      root.render(
        React.createElement(ProviderSetupPanel, {
          providers,
          initialProviderId: 'mistral-vibe',
          onVerifyProvider: async () => {},
        }),
      );
    });
    const vibeCard = host.querySelector('[data-provider-id="mistral-vibe"]')!;
    const vibeSignIn = [...vibeCard.querySelectorAll('button')].find(b => b.textContent?.includes('Sign in with Mistral Vibe'))!;
    assert.ok(vibeSignIn, 'mistral-vibe with vibe-acp --setup should show Desktop sign-in button');
    await act(async () => vibeSignIn.click());
    assert.deepEqual(launches, ['mistral-vibe']);

    await act(async () => {
      root.render(
        React.createElement(ProviderSetupPanel, {
          providers,
          initialProviderId: 'codex',
          onVerifyProvider: async () => {},
        }),
      );
    });
    const codexCard = host.querySelector('[data-provider-id="codex"]')!;
    const codexSignIn = [...codexCard.querySelectorAll('button')].find(b => b.textContent?.includes('Sign in with Codex'))!;
    await act(async () => codexSignIn.click());
    const alert = codexCard.querySelector('[role="alert"]');
    assert.ok(alert, 'failed Desktop login should render a visible alert');
    assert.equal(alert.textContent, 'Codex CLI not found.');
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('Sprint 24 Wave 2 (2): AgentChat auth_required alert never hardcodes agy for Claude/Codex/Mistral Vibe', async () => {
  const dom = setupDom();
  const host = dom.window.document.getElementById('root')!;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  let verifyCalls = 0;

  const cases = [
    { id: 'claude', label: 'Claude Code', cmd: 'claude auth login' },
    { id: 'codex', label: 'Codex (ChatGPT)', cmd: 'codex login' },
    { id: 'mistral-vibe', label: 'Mistral Vibe', cmd: 'vibe --setup' },
  ] as const;

  try {
    for (const c of cases) {
      await act(async () => {
        root.render(
          React.createElement(AgentChat, {
            acpMode: 'antigravity',
            acpDetail: 'Ready',
            available: true,
            provider: c.id,
            defaultProvider: c.id,
            providers: [
              {
                id: c.id,
                label: c.label,
                kind: c.id === 'claude' ? 'claude' : c.id === 'codex' ? 'codex' : 'acp',
                available: true,
                installed: true,
                signedIn: 'no',
                verified: false,
                signInCommand: c.cmd,
                authState: 'auth_required',
                detail: `${c.label} needs sign-in`,
                action: `Run \`${c.cmd}\``,
                sessionConfig: null,
              },
            ],
            mode: 'discuss',
            onModeChange: () => {},
            messages: [
              { id: 'u1', role: 'user', mode: 'discuss', text: 'hi', timestamp: '2026-12-20T00:00:00Z' },
              {
                id: 'a1',
                role: 'assistant',
                mode: 'discuss',
                status: 'failed',
                text: 'auth required',
                events: [{ type: 'status', state: 'auth_required', timestamp: '2026-12-20T00:00:01Z' }],
                timestamp: '2026-12-20T00:00:01Z',
              },
            ],
            liveEvents: [],
            draft: '',
            onDraftChange: () => {},
            busy: false,
            onSend: async () => {},
            onVerifyProvider: async () => {
              verifyCalls += 1;
              return { ok: true, detail: 'Verified', config: null };
            },
          }),
        );
      });
      const alertEl = host.querySelector('.chat-alert')!;
      assert.ok(alertEl, `Expected auth alert for ${c.id}`);
      assert.doesNotMatch(alertEl.textContent ?? '', /Sign in with agy/i);
      assert.ok((alertEl.textContent ?? '').includes(c.cmd), `Alert for ${c.id} should include "${c.cmd}"`);
      const verifyBtn = [...alertEl.querySelectorAll('button')].find(b => /Verify connection/.test(b.textContent ?? ''))!;
      assert.ok(verifyBtn);
      await act(async () => {
        verifyBtn.click();
      });
    }
    assert.equal(verifyCalls, 3);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('Sprint 24 Wave 2 (3): onboarding-logic enforces 6 honest steps and structured Study Contract form round-trips Advanced JSON cleanly', async () => {
  // Unverified installed provider must NOT mark Step 3 complete
  const checklistUnverified = deriveOnboardingChecklist({
    hasProject: true,
    projectOnline: true,
    initialized: true,
    acpMode: 'antigravity',
    providers: [
      {
        id: 'claude',
        label: 'Claude Code',
        kind: 'claude',
        available: true,
        installed: true,
        signedIn: 'unknown',
        verified: false,
        authState: 'unverified',
        detail: 'Not verified',
        action: null,
        sessionConfig: null,
      },
    ],
    studies: [],
  });
  assert.deepEqual(
    checklistUnverified.steps.map(s => s.id),
    ['project', 'setup', 'provider', 'study', 'baseline', 'approval'],
  );
  assert.equal(checklistUnverified.steps[2]?.status, 'current');
  assert.equal(checklistUnverified.completedCount, 2);

  // Validation: overlapping immutable/mutable paths & CI < 5 seeds fail closed
  const badOverlap = buildAutonomousConfigFromForm({
    ...DEFAULT_STRUCTURED_STUDY_DRAFT,
    immutablePaths: 'train.py, eval.py',
    mutablePaths: 'train.py',
    promoteRequireCi: true,
    promoteAfterSeeds: '2',
  });
  assert.equal(badOverlap.ok, false);
  if (!badOverlap.ok) {
    assert.ok(badOverlap.errors.some(e => /both immutable and mutable/i.test(e)));
    assert.ok(badOverlap.errors.some(e => /at least 5 seeds/i.test(e)));
  }

  // Round-trip preserves extra keys (watchdogs, symlink_caches)
  const extra = { symlink_caches: { data: '/mnt/data' }, watchdogs: { nan_inf_enabled: true } };
  const built = buildAutonomousConfigFromForm(
    {
      ...DEFAULT_STRUCTURED_STUDY_DRAFT,
      commandTemplate: 'python3 train.py --lr 0.001',
      dataset: 'synth',
      split: 'val',
      evaluation: 'loss',
      maxRuns: '12',
      maxWallTimeSec: '120',
      maxTotalWallTimeSec: '600',
      promoteAfterSeeds: '5',
      promoteRequireCi: true,
    },
    extra,
  );
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.deepEqual(built.config.command_template, ['python3', 'train.py', '--lr', '0.001']);
    assert.deepEqual(built.config.protocol, { dataset: 'synth', split: 'val', evaluation: 'loss' });
    assert.deepEqual(built.config.symlink_caches, { data: '/mnt/data' });
    const parsedJson = parseAdvancedStudyConfigJson(JSON.stringify(built.config));
    assert.equal(parsedJson.ok, true);
    if (parsedJson.ok) {
      const hydrated = hydrateStructuredDraftFromConfig(parsedJson.config);
      assert.equal(hydrated.draft.maxRuns, '12');
      assert.equal(hydrated.draft.promoteRequireCi, true);
      assert.deepEqual(hydrated.extraFields.symlink_caches, { data: '/mnt/data' });
    }
  }

  // Render OnboardingChecklist & VersionA New study structured form
  const dom = setupDom();
  const host = dom.window.document.getElementById('root')!;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  const prevFetch = globalThis.fetch;
  let postedBody: Record<string, unknown> | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/projects')) {
      return Response.json({
        launch: 'p1',
        access: 'tok',
        projects: [{ id: 'p1', root: '/tmp/fresh-repo', online: true }],
      });
    }
    if (url.endsWith('/overview')) {
      return Response.json({ project_id: 'p1', initialized: true, studies: [], threads: [] });
    }
    if (url.endsWith('/api/providers')) {
      return Response.json({ default_provider: 'claude', acp_mode: 'antigravity', providers: [] });
    }
    if (url.endsWith('/studies') && init?.method === 'POST') {
      postedBody = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      return Response.json({ study: { id: 's-new', title: String(postedBody.title), mode: 'autonomous', active: false, coordinator: null, review: 'Draft contract', baseline: null } }, { status: 201 });
    }
    return Response.json({});
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(VersionA, { render: () => null }));
    });
    assert.ok(host.querySelector('[data-testid="onboarding-checklist"]'));
    assert.match(host.textContent ?? '', /Guided setup/);

    const newStudyBtn = [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === 'New study')!;
    assert.ok(newStudyBtn);
    await act(async () => newStudyBtn.click());

    const titleInput = host.querySelector<HTMLInputElement>('dialog input[name="title"]')!;
    const hypInput = host.querySelector<HTMLTextAreaElement>('dialog textarea[name="hypothesis"]')!;
    const typeSelect = host.querySelector<HTMLSelectElement>('dialog select')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(titleInput, 'LR Sweep');
      titleInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(hypInput, 'Lower LR stabilizes loss');
      hypInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value')!.set!.call(typeSelect, 'auto');
      typeSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    assert.ok(host.querySelector('.structured-study-form'));

    // Toggle to Advanced JSON and back
    const advBtn = [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find(b => b.textContent?.trim() === 'Advanced JSON')!;
    const command = host.querySelector<HTMLInputElement>('dialog input[placeholder="python3 train.py"]')!;
    const editCommand = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(command, value);
      command.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await editCommand('python3 "unfinished');
    await act(async () => advBtn.click());
    assert.equal(command.isConnected, true);
    assert.equal(command.value, 'python3 "unfinished');
    assert.ok(host.querySelector('.structured-study-form [role="alert"]'));
    await editCommand('python3 train.py');
    await act(async () => advBtn.click());
    const jsonBox = host.querySelector<HTMLTextAreaElement>('dialog textarea[name="config"]')!;
    assert.ok(jsonBox && jsonBox.value.includes('command_template'));
    const originalJson = jsonBox.value;
    const editJson = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(jsonBox, value);
      jsonBox.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    const custom = JSON.stringify({ ...JSON.parse(originalJson), mutable_paths: ['a,b.py'] });
    await editJson(custom);
    const studyDialog = host.querySelector<HTMLDialogElement>('dialog[aria-label="New study"]')!;
    await act(async () => {
      studyDialog.dispatchEvent(new dom.window.Event('cancel', { cancelable: true }));
    });
    const discard = host.querySelector<HTMLDialogElement>('.discard-study[open]')!;
    assert.ok(discard);
    assert.equal(postedBody, null);
    await act(async () => discard.querySelector('button')!.click());
    assert.equal(discard.open, false);
    assert.equal(titleInput.value, 'LR Sweep');
    assert.equal(jsonBox.value, custom);
    await act(async () => advBtn.click());
    assert.equal(jsonBox.isConnected, true);
    assert.equal(jsonBox.value, custom);
    assert.match(host.querySelector('.structured-study-form [role="alert"]')!.textContent!, /mutable_paths/);
    await editJson(originalJson);
    await act(async () => advBtn.click());
    assert.equal(jsonBox.isConnected, false);

    const form = host.querySelector('dialog form')!;
    await act(async () => {
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    const sent = postedBody as Record<string, unknown> | null;
    assert.ok(sent);
    assert.equal(sent.mode, 'autonomous');
    assert.deepEqual((sent.config as Record<string, unknown>).command_template, ['python3', 'train.py']);
  } finally {
    globalThis.fetch = prevFetch;
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('Sprint 24 Wave 2 (4): PageEmptyState/PageEmptyTile, ExperimentInspector Resume live refresh, run evidence retries, and RecoveryBanner work cleanly', async () => {
  const dom = setupDom();
  const host = dom.window.document.getElementById('root')!;
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(host);
  let openedStudy = '';
  let refreshedRun = 0;
  let retriedDiff = 0;
  let retriedStorage = 0;
  let reconnected = 0;

  const sampleRun: RunListItem = {
    id: 'run-1',
    study_id: 's1',
    parent_run_id: null,
    name: 'baseline',
    status: 'active',
    protocol_epoch: 1,
    metric: 'val_loss',
    final_metric: null,
    worktree_branch: null,
    diff_stats: null,
    ingestion: 'pending',
  };
  const sampleDetail: RunDetailResponse = {
    run: {
      id: 'run-1',
      study_id: 's1',
      kind: 'managed',
      spec: {
        name: 'baseline',
        command: ['python3', 'train.py'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'loss' },
      },
      provenance: null,
      status: 'active',
      ingestion: 'pending',
      ingestion_error: null,
      created_at: '2026-12-20T00:00:00Z',
    },
    job: null,
    metrics: [],
    live: true,
  };

  try {
    const disconnected = {
      ...createInitialConnectionState(),
      phase: 'error' as const,
      disconnectedSince: Date.now() - DISCONNECT_HOLD_DOWN_MS - 1_000,
      retryAt: Date.now() + 5_000,
    };

    await act(async () => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(RecoveryBanner, {
            storageStatus: {
              mode: 'temporary',
              reason: 'database_locked',
              file_path: '/tmp/state/mlstack/workbench.sqlite',
              detail: 'SQLITE_BUSY: database is locked',
              lock_holder_pid: 12345,
            },
            connectionState: disconnected,
            onRetryStorage: () => {
              retriedStorage += 1;
            },
            onReconnectNow: () => {
              reconnected += 1;
            },
          }),
          <PageEmptyState title="Select or create a study" description="Study explainer">
            <PageEmptyTiles label="Studies">
              <PageEmptyTile
                title="Char LM"
                description="autonomous"
                actionLabel="Open study"
                onAction={() => {
                  openedStudy = 'char-lm';
                }}
              />
            </PageEmptyTiles>
          </PageEmptyState>,
          React.createElement(ExperimentInspector, {
            studyId: 's1',
            runs: [sampleRun],
            selectedRunId: 'run-1',
            baselineRunId: null,
            recommendedRunId: null,
            runDetailState: {
              ...createEmptyRunDetailState(),
              owner: { projectId: 'p1', studyId: 's1', runId: 'run-1' },
              detail: sampleDetail,
              pollingPaused: true,
              error: 'HTTP 503',
            },
            comparisonState: createEmptyComparisonState(),
            compareBaselineId: '',
            compareCandidateId: '',
            compareAggregation: 'final',
            onSelectRun: () => {},
            onRefreshRun: () => {
              refreshedRun += 1;
            },
            onCompareBaselineChange: () => {},
            onCompareCandidateChange: () => {},
            onCompareAggregationChange: () => {},
            onRunCompare: () => {},
          }),
          React.createElement(RunEvidence, {
            runId: 'run-1',
            tab: 'diff',
            evidence: { diff: null, logs: null, loading: false, diffError: 'Timeout reading diff', logsError: null },
            metrics: null,
            onTabChange: () => {},
            onRefresh: () => {
              retriedDiff += 1;
            },
          }),
        ),
      );
    });

    const text = host.textContent ?? '';
    assert.match(text, /PID 12345/);
    assert.match(text, /\/tmp\/state\/mlstack\/workbench\.sqlite/);
    assert.match(text, /What happened/);
    assert.match(text, /What still works/);
    assert.match(text, /What is paused/);
    assert.match(text, /How to recover/);
    assert.match(text, /Connection to MLStack daemon lost/);

    const buttons = [...host.querySelectorAll('button')];
    await act(async () => {
      buttons.find(b => b.textContent?.trim() === 'Retry')!.click();
      buttons.find(b => b.textContent?.trim() === 'Reconnect now')!.click();
      buttons.find(b => b.textContent?.trim() === 'Open study')!.click();
      buttons.find(b => b.textContent?.trim() === 'Resume live refresh')!.click();
      buttons.find(b => b.textContent?.trim() === 'Retry diff')!.click();
    });

    assert.equal(retriedStorage, 1);
    assert.equal(reconnected, 1);
    assert.equal(openedStudy, 'char-lm');
    assert.equal(refreshedRun, 1);
    assert.equal(retriedDiff, 1);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});

test('structured conversion respects absent metrics and nested extensions regardless of key order', () => {
  const built = buildAutonomousConfigFromForm({ ...DEFAULT_STRUCTURED_STUDY_DRAFT, metric: '' });
  assert.ok(built.ok);
  const config = { ...built.config, sandbox: { mode: 'required', extra: { enabled: true } },
    protocol: { split: 'validation', evaluation: 'acc', dataset: 'demo' } };
  const result = checkStructuredConversion(config);
  assert.ok(result.ok);
  assert.equal(result.draft.metric, '');
  assert.deepEqual(result.extraFields.sandbox, { extra: { enabled: true } });
  assert.equal(checkStructuredConversion({ ...config, protocol: { ...config.protocol, extra: true } }).ok, false);
  assert.equal(checkStructuredConversion({ ...config, sandbox: { mode: 'unknown' } }).ok, false);
});
