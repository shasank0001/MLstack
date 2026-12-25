import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import type {
  DesktopEditorInfo,
  MlstackDesktopBridge,
  ReportDataResponse,
  StudyReadinessReport,
  StudySummary,
} from '../src/types.js';

function installDom(options: { url?: string; width?: number } = {}) {
  const url = options.url ?? 'http://127.0.0.1:4173/';
  const width = options.width ?? 1280;
  const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>', { url });
  const prev: Record<string, PropertyDescriptor | undefined> = {};
  const keys = [
    'window',
    'document',
    'location',
    'navigator',
    'Node',
    'NodeFilter',
    'Element',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'HTMLDialogElement',
    'MutationObserver',
    'ResizeObserver',
    'getComputedStyle',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'FocusEvent',
    'CustomEvent',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'EventSource',
    'fetch',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  for (const key of keys) prev[key] = Object.getOwnPropertyDescriptor(globalThis, key);

  Object.defineProperty(dom.window, 'innerWidth', { value: width, writable: true, configurable: true });
  dom.window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width: 759px') ? width < 760 : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof dom.window.matchMedia;

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLDialogElement: dom.window.HTMLDialogElement,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    FocusEvent: dom.window.FocusEvent,
    CustomEvent: dom.window.CustomEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLElement.prototype.scrollTo = () => {};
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

test('Sprint 24 Wave 3 (1): Base UI ConfirmModal focus/busy boundaries, run evidence tabs, and OpenInIdeButton Menu', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { ConfirmModal } = await import('../src/components/ConfirmModal.js');
  const { RunEvidence } = await import('../src/components/RunEvidence.js');
  const { OpenInIdeButton } = await import('../src/components/OpenInIdeButton.js');
  const root = createRoot(env.host);

  try {
    // 1. ConfirmModal focuses safe Cancel button first, blocks Escape while busy, and closes on Escape when idle.
    let cancelCount = 0;
    const renderModal = (busy: boolean) =>
      act(async () => {
        root.render(
          React.createElement(ConfirmModal, {
            open: true,
            title: 'Approve Study',
            description: 'Confirm approval',
            confirmLabel: 'Confirm & Approve',
            variant: 'ok',
            busy,
            container: env.host,
            onCancel: () => {
              cancelCount += 1;
            },
            onConfirm: () => {},
          }),
        );
        await new Promise(r => setTimeout(r, 30));
      });

    await renderModal(true);
    const dialog = env.host.querySelector('[role="dialog"]')!;
    assert.ok(dialog, 'Base UI Dialog must render role="dialog"');
    await act(async () => {
      dialog.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 20));
    });
    assert.equal(cancelCount, 0, 'Escape must NOT dismiss modal while busy');

    await renderModal(false);
    const cancelBtn = [...env.host.querySelectorAll<HTMLButtonElement>('button')].find(
      b => b.textContent?.trim() === 'Cancel',
    )!;
    assert.ok(cancelBtn);
    await act(async () => {
      cancelBtn.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 20));
    });
    assert.equal(cancelCount, 1, 'Escape must dismiss modal when not busy');

    // 2. Selected-run evidence uses accessible tabs and preserves error titles.
    function EvidenceTabs() {
      const [tab, setTab] = React.useState<'metrics' | 'diff' | 'logs'>('metrics');
      return React.createElement(RunEvidence, {
        runId: 'run-9',
        tab,
        evidence: { diff: null, logs: null, loading: false, diffError: 'Diff 500', logsError: 'Logs 500' },
        metrics: null,
        onTabChange: setTab,
        onRefresh: () => {},
      });
    }
    await act(async () => {
      root.render(
        React.createElement(EvidenceTabs),
      );
      await new Promise(r => setTimeout(r, 20));
    });

    const tablist = env.host.querySelector('[role="tablist"]');
    const tabs = [...env.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    assert.ok(tablist, 'Selected-run evidence must render role="tablist"');
    assert.equal(tabs.length, 3);
    assert.equal(tabs[0]!.getAttribute('aria-selected'), 'true');
    assert.equal(tabs[1]!.getAttribute('aria-selected'), 'false');

    await act(async () => {
      tabs[2]!.click();
      await new Promise(r => setTimeout(r, 20));
    });
    assert.equal(tabs[2]!.getAttribute('aria-selected'), 'true');
    assert.match(env.host.textContent ?? '', /Failed to load diff for run-9: Diff 500/);

    await act(async () => {
      tabs[1]!.click();
      await new Promise(r => setTimeout(r, 20));
    });
    assert.equal(tabs[1]!.getAttribute('aria-selected'), 'true');
    assert.match(env.host.textContent ?? '', /Failed to load logs for run-9: Logs 500/);

    // 3. OpenInIdeButton uses Base UI Menu with role="menu"/"menuitem" and closes on Escape.
    const editors: DesktopEditorInfo[] = [
      { id: 'vscode', label: 'VS Code', executable: 'code', available: true },
      { id: 'cursor', label: 'Cursor', executable: 'cursor', available: true },
    ];
    (env.dom.window as { mlstackDesktop?: MlstackDesktopBridge }).mlstackDesktop = {
      openInEditor: async () => ({ ok: true }),
    };
    await act(async () => {
      root.render(React.createElement(OpenInIdeButton, { projectRoot: '/tmp/repo', editors }));
    });
    const ideTrigger = env.host.querySelector<HTMLButtonElement>('button.ide-trigger')!;
    await act(async () => {
      ideTrigger.click();
      await new Promise(r => setTimeout(r, 20));
    });
    assert.ok(env.host.querySelector('[role="menu"]'), 'OpenInIdeButton must render Base UI menu');
    assert.equal(env.host.querySelectorAll('[role="menuitem"]').length, 2);
    await act(async () => {
      env.host
        .querySelector('[role="menu"]')!
        .dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 20));
    });
    assert.equal(Boolean(env.host.querySelector('[role="menu"]')), false, 'Escape must close IDE menu');
  } finally {
    delete (env.dom.window as { mlstackDesktop?: MlstackDesktopBridge }).mlstackDesktop;
    await act(async () => root.unmount());
    env.restore();
  }
});

test('Sprint 24 Wave 3 (2): Mobile <760px sidebar Sheet with tap-to-dismiss scrim, CommandPalette governance filter, and global a11y rules', async () => {
  const env = installDom({ width: 390 });
  Object.assign(globalThis, {
    fetch: async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/api/projects')) {
        return Response.json({ launch: '', access: 'tok', projects: [] });
      }
      if (url.endsWith('/api/providers')) {
        return Response.json({ default_provider: 'antigravity', acp_mode: 'mock', providers: [] });
      }
      return Response.json({});
    },
  });

  const { createRoot } = await import('react-dom/client');
  const { VersionA } = await import('../src/VersionA.js');
  const { CommandPalette, filterSafePaletteItems } = await import('../src/components/ui/CommandPalette.js');
  const root = createRoot(env.host);

  try {
    await act(async () => {
      root.render(React.createElement(VersionA, { render: () => null }));
      await new Promise(r => setTimeout(r, 40));
    });

    // At 390px mobile width, sidebar starts collapsed with Show sidebar trigger
    const showBtn = env.host.querySelector<HTMLButtonElement>('button[aria-label="Show sidebar"]')!;
    assert.ok(showBtn, 'Mobile viewport must show sidebar toggle');
    assert.equal(Boolean(env.host.querySelector('[data-testid="sidebar-sheet-backdrop"]')), false);

    // Opening mobile sidebar mounts Base UI Sheet with backdrop scrim
    await act(async () => {
      showBtn.click();
      await new Promise(r => setTimeout(r, 40));
    });
    const backdrop = env.host.querySelector<HTMLElement>('[data-testid="sidebar-sheet-backdrop"]');
    const popup = env.host.querySelector<HTMLElement>('.sidebar-sheet-popup');
    assert.ok(backdrop, 'Mobile sidebar must render tap-to-dismiss backdrop scrim');
    assert.ok(popup, 'Mobile sidebar must render inside Base UI Sheet popup');

    // Escape closes the mobile sheet
    await act(async () => {
      popup.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 40));
    });
    assert.equal(Boolean(env.host.querySelector('[data-testid="sidebar-sheet-backdrop"]')), false);

    // CommandPalette strictly strips any governance actions (approve/unlock/apply)
    const filtered = filterSafePaletteItems([
      { id: 'study:s1', category: 'Studies', title: 'Primary Sweep', onSelect: () => {} },
      { id: 'approve:s1', category: 'Studies', title: 'Approve Study', onSelect: () => {} },
      { id: 'unlock:s1', category: 'Studies', title: 'Approve Unlock', onSelect: () => {} },
      { id: 'apply:r1', category: 'Runs', title: 'Apply Change', onSelect: () => {} },
    ]);
    assert.deepEqual(filtered.map(i => i.id), ['study:s1']);

    await act(async () => {
      root.render(
        React.createElement(CommandPalette, {
          open: true,
          onOpenChange: () => {},
          container: env.host,
          items: [
            { id: 'study:s1', category: 'Studies', title: 'Primary Sweep', onSelect: () => {} },
            { id: 'approve:s1', category: 'Studies', title: 'Approve Study', onSelect: () => {} },
          ],
        }),
      );
      await new Promise(r => setTimeout(r, 30));
    });
    const options = [...env.host.querySelectorAll('[role="option"]')];
    assert.equal(options.length, 1);
    assert.equal(options[0]!.getAttribute('aria-selected'), 'true');
    assert.doesNotMatch(env.host.textContent ?? '', /Approve Study/);

    // Verify global :focus-visible, prefers-reduced-motion, and aria-live="polite"
    const stylesCss = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8');
    const workspaceCss = readFileSync(resolve(process.cwd(), 'src/workspace.css'), 'utf8');
    const agentChatSrc = readFileSync(resolve(process.cwd(), 'src/components/AgentChat.tsx'), 'utf8');
    assert.match(stylesCss, /:focus-visible\s*\{/);
    assert.match(stylesCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(workspaceCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(agentChatSrc, /aria-live="polite"/);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('Sprint 24 Wave 3 (3): ReadinessCard collapses when approved, shows human-readable labels, and offers copyable mlctl --dialog command in browser mode', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { ReadinessCard, buildDialogApprovalCommand, formatReadinessLabel } = await import(
    '../src/components/ReadinessCard.js'
  );
  const { AutoModeBar } = await import('../src/components/AutoModeBar.js');
  const root = createRoot(env.host);

  assert.equal(formatReadinessLabel('ready'), 'Ready');
  assert.equal(formatReadinessLabel('partially_ready'), 'Partially ready');
  assert.equal(formatReadinessLabel('blocked'), 'Blocked');
  assert.equal(buildDialogApprovalCommand({ id: 'study-7', pending_unlock: null }), 'mlctl study approve study-7 --dialog');
  assert.equal(
    buildDialogApprovalCommand({
      id: 'study-7',
      pending_unlock: {
        id: 'u1',
        patch_path: 'p.patch',
        patch_sha256: 'abc',
        reason: 'fix',
        proposed_at: '2026-12-20T00:00:00Z',
        proposed_by: 'agent',
      },
    }),
    'mlctl study approve-unlock study-7 --dialog',
  );

  const study: StudySummary = {
    id: 'study-7',
    title: 'Char LM Sweep',
    hypothesis: 'Improve val loss',
    mode: 'autonomous',
    status: 'active',
    protocol_epoch: 1,
  };
  const approvedReady: StudyReadinessReport = {
    study_id: 'study-7',
    title: 'Char LM Sweep',
    mode: 'autonomous',
    study_status: 'active',
    readiness: 'ready',
    ready_for_auto_mode: true,
    approved: true,
    can_start_auto_mode: true,
    summary: { pass: 2, warn: 0, fail: 0 },
    configured_max_concurrent_runs: 1,
    effective_max_concurrent_runs: 1,
    checks: [{ id: 'baseline', label: 'Baseline check', status: 'pass', message: 'Verified baseline run' }],
    next_steps: [],
  };
  const blockedDraft: StudyReadinessReport = {
    ...approvedReady,
    readiness: 'partially_ready',
    approved: false,
    can_start_auto_mode: false,
    summary: { pass: 1, warn: 0, fail: 1 },
    checks: [{ id: 'study_approval', label: 'Study approval', status: 'fail', message: 'Needs human approval' }],
  };

  try {
    // 1. Approved + ready -> collapsed by default, expandable via Show checks, no raw enum strings
    await act(async () => {
      root.render(
        React.createElement(ReadinessCard, {
          study,
          readiness: approvedReady,
          busy: false,
          onPrepareApproveStudy: async () => null,
          onApproveStudy: async () => {},
          onPrepareApproveUnlock: async () => null,
          onApproveUnlock: async () => {},
          onRejectUnlock: async () => {},
        }),
      );
    });
    const textCollapsed = env.host.textContent ?? '';
    assert.match(textCollapsed, /Ready/);
    assert.match(textCollapsed, /Approved/);
    assert.match(textCollapsed, /Auto Mode ready/);
    assert.doesNotMatch(textCollapsed, /can_start_auto_mode|partially_ready/);
    assert.doesNotMatch(textCollapsed, /Verified baseline run/, 'Approved ready checklist must start collapsed');

    const toggle = [...env.host.querySelectorAll<HTMLButtonElement>('button')].find(b =>
      b.textContent?.includes('Show checks'),
    )!;
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    await act(async () => {
      toggle.click();
    });
    assert.match(env.host.textContent ?? '', /Verified baseline run/);

    // 2. Unapproved / partially_ready -> auto-expanded + copyable mlctl --dialog command in browser mode
    await act(async () => {
      root.render(
        React.createElement(ReadinessCard, {
          study,
          readiness: blockedDraft,
          busy: false,
          onPrepareApproveStudy: async () => null,
          onApproveStudy: async () => {},
          onPrepareApproveUnlock: async () => null,
          onApproveUnlock: async () => {},
          onRejectUnlock: async () => {},
        }),
      );
    });
    const textDraft = env.host.textContent ?? '';
    assert.match(textDraft, /Partially ready/);
    assert.match(textDraft, /Needs approval/);
    assert.match(textDraft, /Auto Mode blocked/);
    assert.match(textDraft, /Needs human approval/, 'Blocked/unapproved card must auto-expand');
    assert.match(textDraft, /mlctl study approve study-7 --dialog/);
    assert.ok(env.host.querySelector('button[aria-label="Copy mlctl approval command"]'));

    // 3. AutoModeBar renders human-readable slot labels instead of raw free_slots=...
    await act(async () => {
      root.render(
        React.createElement(AutoModeBar, {
          study,
          readiness: approvedReady,
          slotPool: {
            mode: 'gpu',
            configured_max_concurrent_runs: 2,
            effective_max_concurrent_runs: 2,
            available_device_ids: ['0', '1'],
            leased_device_ids: ['0'],
            free_device_ids: ['1'],
            active_job_ids: ['j1'],
            active_run_ids: ['r1'],
            free_slots: 1,
          },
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
      );
    });
    const barText = env.host.textContent ?? '';
    assert.match(barText, /1 of 2 slots available/);
    assert.match(barText, /GPU 1 free.*GPU 0 leased/);
    assert.doesNotMatch(barText, /free_slots=/);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('Sprint 24 Wave 3 (4): DiffWorkerPoolProvider, ChartsAndTree axes/tooltips, EffortGlyph, shimmer, hover timestamps, and useStopPhase double-click guard', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const {
    DIFF_WORKER_IDLE_TTL_MS,
    READABLE_LIGHT_THEME_NAME,
    RefCountedSingletonPool,
    buildPierreUnsafeCss,
    readableOnLightCode,
    resolveDiffThemeName,
    withReadableDiffsLightTheme,
  } = await import('../src/components/DiffWorkerPoolProvider.js');
  const { ChartsAndTree } = await import('../src/components/ChartsAndTree.js');
  const { EffortGlyph, resolveEffortGlyph } = await import('../src/components/ui/EffortGlyph.js');
  const { useStopPhase } = await import('../src/components/ui/useStopPhase.js');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);

  // 1. DiffWorkerPoolProvider pure invariants: 120s TTL, ref-count lifecycle, darkened light syntax, shadow-DOM safe CSS
  assert.equal(DIFF_WORKER_IDLE_TTL_MS, 120_000);
  assert.equal(resolveDiffThemeName('light'), READABLE_LIGHT_THEME_NAME);
  assert.equal(resolveDiffThemeName('dark'), 'pierre-dark');
  const darkened = readableOnLightCode('#a8d8f0');
  assert.notEqual(darkened, '#a8d8f0', 'Low-contrast light syntax color must be darkened');
  assert.match(darkened, /^#[0-9a-f]{6}$/);

  const transformed = withReadableDiffsLightTheme({
    name: 'pierre-light',
    type: 'light',
    fg: '#8899aa',
    bg: '#ffffff',
    textmate: {
      name: 'pierre-light',
      type: 'light',
      fg: '#8899aa',
      bg: '#ffffff',
      settings: [],
      tokenColors: [{ scope: 'string', settings: { foreground: '#a8d8f0' } }],
    },
  });
  assert.equal(transformed.name, READABLE_LIGHT_THEME_NAME);
  assert.notEqual(transformed.textmate?.tokenColors?.[0]?.settings?.foreground, '#a8d8f0');

  const lightCss = buildPierreUnsafeCss('light');
  const darkCss = buildPierreUnsafeCss('dark');
  assert.match(lightCss, /var\(--code-bg,/);
  assert.match(darkCss, /var\(--code-bg,/);
  assert.doesNotMatch(lightCss, /light-dark\(/, 'Shadow DOM unsafeCSS must not rely on light-dark()');
  assert.doesNotMatch(darkCss, /light-dark\(/);

  let created = 0;
  let terminated = 0;
  const poolMgr = new RefCountedSingletonPool(25);
  const p1 = poolMgr.acquire(() => {
    created += 1;
    return { terminate: () => { terminated += 1; } };
  });
  const p2 = poolMgr.acquire(() => {
    created += 1;
    return { terminate: () => { terminated += 1; } };
  });
  assert.equal(p1, p2, 'Singleton pool must be shared across consumers');
  assert.equal(created, 1);
  assert.equal(poolMgr.stats().consumers, 2);
  poolMgr.release();
  assert.equal(poolMgr.stats().consumers, 1);
  assert.equal(terminated, 0);
  poolMgr.release();
  assert.equal(poolMgr.stats().idleScheduled, true);
  await new Promise(r => setTimeout(r, 45));
  assert.equal(terminated, 1, 'Idle pool must terminate after TTL');
  assert.equal(poolMgr.stats().active, false);

  // 2. EffortGlyph mapping & SVG rendering
  const effOpts = [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ];
  assert.deepEqual(resolveEffortGlyph(effOpts, 'medium'), {
    count: 3,
    filled: 2,
    special: null,
    label: 'Medium',
  });

  try {
    await act(async () => {
      root.render(React.createElement(EffortGlyph, { count: 3, filled: 2 }));
    });
    assert.equal(env.host.querySelectorAll('svg[data-composer-effort-glyph="true"] rect').length, 3);

    // 3. ChartsAndTree axis labels, ticks, and hover/focus tooltips
    const reportData: ReportDataResponse = {
      report: {
        study: { id: 'study-1', protocol_epoch: 1 },
        metric: 'val_loss',
        direction: 'minimize',
        epochs: [
          {
            protocol_epoch: 1,
            trajectory_points: [
              { idx: 1, runId: 'run-1', name: 'baseline', protocol_epoch: 1, value: 2.5, wallSec: 12 },
              { idx: 2, runId: 'run-2', name: 'lr-tuned', protocol_epoch: 1, value: 1.4, wallSec: 18 },
            ],
            pareto_points: [
              { runId: 'run-1', name: 'baseline', protocol_epoch: 1, value: 2.5, wallSec: 12, isPareto: true, isRoot: true },
              { runId: 'run-2', name: 'lr-tuned', protocol_epoch: 1, value: 1.4, wallSec: 18, isPareto: true, isRoot: false },
            ],
          },
        ],
        rows: [],
      },
      jobs: [{ id: 'job-1', run_id: 'run-2', status: 'exited', telemetry: { peak_vram_mib: 679 } }],
    };
    await act(async () => {
      root.render(
        React.createElement(ChartsAndTree, {
          reportData,
          tree: [{ id: 'run-2', name: 'lr-tuned', status: 'completed', metric: 'val_loss',
            parent_run_id: null, protocol_epoch: 1, diagnostics_flags: ['loss_decreasing'], children: [] }],
          selectedRunId: null,
          onSelectRun: () => {},
        }),
      );
    });
    assert.ok(env.host.querySelectorAll('.chart-x-tick').length >= 4, 'Charts must render X-axis ticks');
    assert.ok(env.host.querySelectorAll('.chart-y-tick').length >= 10, 'Charts must render Y-axis ticks');
    const trajPoint = env.host.querySelector<SVGCircleElement>('circle[aria-label^="Select run lr-tuned (run-2)"]')!;
    assert.ok(trajPoint);
    assert.match(trajPoint.getAttribute('aria-label') ?? '', /val_loss 1.4/);
    assert.match(env.host.textContent ?? '', /Device assignment unavailable/);
    assert.equal(env.host.querySelectorAll('.plot-key').length, 2);
    assert.match(env.host.querySelector('.tree-row')?.textContent ?? '', /loss_decreasing/);
    assert.equal(Boolean(env.host.querySelector('.tree-row .badge-warn')), false);
    await act(async () => {
      trajPoint.dispatchEvent(new env.dom.window.MouseEvent('mouseover', { bubbles: true }));
    });
    assert.match(env.host.querySelector('[data-testid="trajectory-tooltip"]')?.textContent ?? '', /lr-tuned.*val_loss=1\.4/);

    const paretoPoint = env.host.querySelector<SVGCircleElement>('circle[aria-label^="Select Pareto run lr-tuned (run-2)"]')!;
    await act(async () => {
      paretoPoint.dispatchEvent(new env.dom.window.MouseEvent('mouseover', { bubbles: true }));
    });
    assert.match(env.host.querySelector('[data-testid="pareto-tooltip"]')?.textContent ?? '', /Pareto.*18s/);

    // 4. useStopPhase double-click guard prevents duplicate stop calls and guards swapped-in Send/Start for 500ms
    let stopCalls = 0;
    let latestState: ReturnType<typeof useStopPhase> | null = null;
    const StopHarness: React.FC<{ running: boolean }> = ({ running }) => {
      latestState = useStopPhase({
        runKey: 'turn-1',
        canInterrupt: running,
        onInterrupt: () => {
          stopCalls += 1;
        },
        pendingTimeoutMs: 120,
        landedGuardMs: 40,
      });
      return React.createElement('div', null, latestState.stopPhase ?? 'idle');
    };
    await act(async () => {
      root.render(React.createElement(StopHarness, { running: true }));
    });
    await act(async () => {
      latestState!.requestStop(true);
      latestState!.requestStop(true);
    });
    assert.equal(stopCalls, 1, 'Double-clicking Stop must invoke onInterrupt only once');
    assert.equal(latestState!.isStopPending, true);

    await act(async () => {
      root.render(React.createElement(StopHarness, { running: false }));
    });
    assert.equal(latestState!.isLandedGuarded, true, 'Primary action must stay guarded right after Stop lands');
    await act(async () => {
      await new Promise(r => setTimeout(r, 60));
    });
    assert.equal(latestState!.isLandedGuarded, false, 'Guard must clear after landed window');

    // 5. AgentChat renders EffortGlyph, ActivityShimmerOverlay on running turn, and hover timestamps
    const ts = '2026-12-20T10:15:30.000Z';
    await act(async () => {
      root.render(
        React.createElement(AgentChat, {
          available: true,
          acpMode: 'mock',
          acpDetail: 'mock',
          mode: 'discuss',
          onModeChange: () => {},
          agentConfig: {
            currentModel: 'm1',
            models: [{ value: 'm1', name: 'Model 1' }],
            currentEffort: 'medium',
            effortConfigId: 'effort',
            efforts: effOpts,
            effortsByModel: {},
          },
          effort: 'high',
          onEffortChange: () => {},
          messages: [{ id: 'u-1', role: 'user', mode: 'discuss', text: 'Run check', timestamp: ts }],
          turnId: 't-1',
          liveEvents: [{ type: 'tool_call', callId: 'c1', name: 'read_file', timestamp: ts }],
          draft: '',
          onDraftChange: () => {},
          busy: true,
          onSend: async () => {},
          onCancel: async () => {},
        }),
      );
    });
    assert.ok(env.host.querySelector('svg[data-composer-effort-glyph="true"]'), 'AgentChat must render EffortGlyph');
    assert.ok(env.host.querySelector('[data-shimmer="true"]'), 'Running turn must show ActivityShimmerOverlay');
    assert.ok(env.host.querySelector('time.msg-timestamp'), 'Messages must render hover timestamp elements');
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
