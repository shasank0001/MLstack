import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import {
  loadPreferences,
  PREFERENCES_STORAGE_KEY,
  savePreferences,
  type StorageLike,
} from '../src/preferences.js';
import {
  classifyAutoModeSseNotification,
  classifyLedgerSseNotification,
  dispatchBrowserNotification,
} from '../src/notifications.js';
import type {
  DecisionReportResponse,
  MlstackDesktopBridge,
  StudyReadinessReport,
  StudySummary,
} from '../src/types.js';

function installDom(url = 'http://127.0.0.1:4173/') {
  const dom = new JSDOM('<main></main>', { url });
  const prev: Record<string, PropertyDescriptor | undefined> = {};
  const keys = [
    'window',
    'document',
    'location',
    'navigator',
    'Node',
    'Element',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLDialogElement',
    'MutationObserver',
    'getComputedStyle',
    'ResizeObserver',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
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
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLDialogElement: dom.window.HTMLDialogElement,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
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

function makeStudy(id: string, title: string): StudySummary {
  return {
    id,
    title,
    hypothesis: `Hypothesis for ${title}`,
    mode: 'autonomous',
    status: 'active',
    protocol_epoch: 1,
    root_run_id: 'run-base',
    config: {
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.py'],
      command_template: ['python3', 'train.py'],
      metric: 'val_loss',
      direction: 'minimize',
      max_runs: 6,
      max_wall_time_sec: 60,
      max_total_wall_time_sec: 300,
      max_concurrent_runs: 1,
      approved_at: '2026-12-19T00:00:00Z',
    },
  };
}

function makeReadiness(studyId: string, title: string): StudyReadinessReport {
  return {
    study_id: studyId,
    title,
    mode: 'autonomous',
    study_status: 'active',
    readiness: 'ready',
    ready_for_auto_mode: true,
    approved: true,
    can_start_auto_mode: true,
    summary: { pass: 1, warn: 0, fail: 0 },
    configured_max_concurrent_runs: 1,
    effective_max_concurrent_runs: 1,
    checks: [{ id: 'baseline', label: 'Baseline', status: 'pass', message: 'Verified' }],
    next_steps: [],
  };
}

function setInputValue(dom: JSDOM, input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

test('Sprint 20 (1): Study-first navigation opens Study dashboard with 0 chat threads, scopes SSE without thread_id, and switches studies cleanly', async () => {
  const env = installDom();
  const sseUrls: string[] = [];
  let navigationCalls = 0;
  const comparisons: string[] = [];

  class MockEventSource {
    static instances: MockEventSource[] = [];
    listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
    onerror: (() => void) | null = null;
    constructor(public url: string) {
      sseUrls.push(url);
      MockEventSource.instances.push(this);
    }
    addEventListener(type: string, cb: (ev: MessageEvent) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }
    close() {}
  }

  Object.assign(globalThis, {
    EventSource: MockEventSource,
    fetch: async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/api/projects')) {
        return Response.json({
          launch: 'proj-1',
          access: 'stream-key',
          projects: [{ id: 'proj-1', root: '/tmp/ml-repo', online: true }],
        });
      }
      if (url.endsWith('/overview')) {
        return Response.json({
          project_id: 'proj-1',
          initialized: true,
          studies: [
            { id: 'study-1', title: 'Primary Sweep', mode: 'autonomous', active: false, coordinator: null, review: null, baseline: 'run-base' },
            { id: 'study-2', title: 'Ablation Study', mode: 'autonomous', active: false, coordinator: null, review: null, baseline: 'run-base' },
          ],
          threads: [],
        });
      }
      if (url.endsWith('/navigation')) {
        navigationCalls += 1;
        return Response.json({});
      }
      if (url.includes('/health')) {
        return Response.json({ ok: true, project: '/tmp/ml-repo', acp_mode: 'mock', acp_detail: 'mock', acp_available: true, version: '1.2.0' });
      }
      if (url.includes('/status')) {
        return Response.json({
          studies: [makeStudy('study-1', 'Primary Sweep'), {
            ...makeStudy('study-2', 'Ablation Study'), mode: 'interactive', config: undefined,
          }],
          jobs: [],
          auto_mode: {},
          slot_pool: null,
        });
      }
      if (url.includes('/readiness')) {
        const sid = url.includes('study-2') ? 'study-2' : 'study-1';
        return Response.json(makeReadiness(sid, sid === 'study-2' ? 'Ablation Study' : 'Primary Sweep'));
      }
      if (url.includes('/tree')) {
        const sid = url.includes('study-2') ? 'study-2' : 'study-1';
        return Response.json({ study_id: sid, tree: [] });
      }
      if (url.includes('/report-data')) {
        const sid = url.includes('study-2') ? 'study-2' : 'study-1';
        return Response.json({ report: { study_id: sid, metric: 'val_loss', direction: 'minimize', epochs: [] }, jobs: [] });
      }
      if (url.includes('/decision')) {
        const run = { metric: 'val_loss', direction: 'minimize', provenance: 'managed', protocol_epoch: 1 };
        return Response.json({ report: url.includes('study-2') ? {
          study_id: 'study-2', protocol_epoch: 1, runs_total: 2, runs_completed: 2, runs_failed: 0, runs_cancelled: 0,
          baseline_run: { ...run, id: 'run-base', name: 'Baseline', value: 0.5 },
          recommended_run: { ...run, id: 'run-new', name: 'Candidate', value: 0.25, delta_vs_baseline: -0.25 },
          caveats: [], markdown: 'Summary',
        } : null, patch: null });
      }
      if (url.includes('/compare?')) {
        comparisons.push(url);
        return Response.json({ compatibility: 'comparable', delta: -0.25, reasons: [], warnings: [],
          metric: 'val_loss', direction: 'minimize', aggregation_point: 'final', protocol_epoch: 1 });
      }
      if (url.includes('/runs')) {
        const runs = url.includes('study-2') ? [
          { id: 'run-new', name: 'Candidate', final_value: 0.25 },
          { id: 'run-base', name: 'Baseline', final_value: 0.5 },
        ].map(run => ({
          ...run, study_id: 'study-2', status: 'completed', protocol_epoch: 1,
          metric: 'val_loss', final_metric: null, ingestion: 'complete',
        })) : [];
        return Response.json({ total: runs.length, runs });
      }
      return Response.json({});
    },
  });

  const { createRoot } = await import('react-dom/client');
  const { App } = await import('../src/App.js');
  const root = createRoot(env.host);
  try {
    await act(async () => {
      root.render(React.createElement(App));
      await new Promise(r => setTimeout(r, 80));
    });

    const text = env.host.textContent ?? '';
    assert.match(text, /Primary Sweep/);
    assert.ok(env.host.querySelector('nav[aria-label="Study workspace"]'), 'Must render Adaptive study navigation');
    assert.ok(env.host.querySelector('section.study-dashboard'), 'Must open Study Dashboard directly with 0 threads');
    assert.ok(sseUrls.length >= 1);
    assert.match(sseUrls[0]!, /client_id=/);
    assert.match(sseUrls[0]!, /study=study-1/);
    assert.doesNotMatch(sseUrls[0]!, /thread_id=/, 'Study-first SSE must omit thread_id');

    // Switch to Auto Mode and Review destinations in Adaptive study navigation
    const navButtons = [...env.host.querySelectorAll<HTMLButtonElement>('nav[aria-label="Study workspace"] button')];
    const autoBtn = navButtons.find(b => b.textContent?.trim() === 'Auto Mode')!;
    assert.ok(autoBtn);
    await act(async () => { autoBtn.click(); });
    assert.match(env.host.textContent ?? '', /Auto Mode & Slot Pool/);
    assert.match(env.host.textContent ?? '', /Study Contract Readiness/);

    const reviewBtn = navButtons.find(b => b.textContent?.trim() === 'Review')!;
    assert.ok(reviewBtn);
    await act(async () => { reviewBtn.click(); });
    assert.match(env.host.textContent ?? '', /Morning Summary/);

    const study2Btn = [...env.host.querySelectorAll<HTMLButtonElement>('button.study-entry')].find(b =>
      b.textContent?.includes('Ablation Study'),
    )!;
    assert.ok(study2Btn);
    await act(async () => {
      study2Btn.click();
      await new Promise(r => setTimeout(r, 80));
    });
    assert.ok(navigationCalls >= 1, 'Switching studies must invoke POST /api/navigation');
    assert.match(env.host.querySelector('.study-header')?.textContent ?? '', /Ablation Study/);
    assert.ok(sseUrls.some(u => u.includes('study=study-2') && !u.includes('thread_id=')));
    const click = async (label: string) => act(async () => {
      [...env.host.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!.click();
    });
    await click('Monitor');
    const aggregation = () => env.host.querySelector<HTMLSelectElement>('[aria-label="Comparison aggregation"]')!;
    await act(async () => {
      aggregation().value = 'best';
      aggregation().dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    });
    assert.equal(aggregation().value, 'best');
    await click('Review');
    await click('Compare representative run');
    assert.match(comparisons[0]!, /baseline=run-base&candidate=run-new&aggregation=final&study=study-2/);
    assert.equal(aggregation().value, 'final');
    assert.equal(env.host.querySelector('.comparison-context .badge')?.textContent, 'Comparable');
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('Sprint 20 (2): Folder picker Browse button calls /api/system/pick-folder, prefers Electron bridge, and handles 503 fallback cleanly', async () => {
  const env = installDom();
  let pickerCalls = 0;
  let pickerStatus = 200;
  let pickerPayload: unknown = { cancelled: false, path: '/home/user/picked-ml-repo' };

  Object.assign(globalThis, {
    fetch: async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/api/projects')) {
        return Response.json({ launch: '', access: 'tok', projects: [] });
      }
      if (url === '/api/system/pick-folder') {
        pickerCalls += 1;
        return new Response(JSON.stringify(pickerPayload), {
          status: pickerStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return Response.json({});
    },
  });

  const { createRoot } = await import('react-dom/client');
  const { VersionA } = await import('../src/VersionA.js');
  const root = createRoot(env.host);
  try {
    await act(async () => {
      root.render(React.createElement(VersionA, { render: () => null }));
      await new Promise(r => setTimeout(r, 40));
    });
    const addBtn = [...env.host.querySelectorAll('button')].find(b => b.textContent?.includes('Add project'))!;
    await act(async () => { addBtn.click(); });

    const dirInput = env.host.querySelector<HTMLInputElement>('dialog input[name="root"]')!;
    const browseBtn = [...env.host.querySelectorAll<HTMLButtonElement>('dialog button')].find(b =>
      b.textContent?.includes('Browse'),
    )!;
    assert.ok(dirInput && browseBtn);

    // 1. Daemon fallback picker returns selected path
    await act(async () => {
      browseBtn.click();
      await new Promise(r => setTimeout(r, 20));
    });
    assert.equal(pickerCalls, 1);
    assert.equal(dirInput.value, '/home/user/picked-ml-repo');

    // 2. Headless 503 shows clean fallback hint without blocking manual path editing
    pickerStatus = 503;
    pickerPayload = { cancelled: false, path: null, unavailable: true, error: 'No DISPLAY available.' };
    await act(async () => {
      browseBtn.click();
      await new Promise(r => setTimeout(r, 20));
    });
    assert.match(env.host.querySelector('dialog')?.textContent ?? '', /No DISPLAY available/);
    await act(async () => {
      setInputValue(env.dom, dirInput, '/home/user/manual-repo');
    });
    assert.equal(dirInput.value, '/home/user/manual-repo');

    // 3. Electron desktop bridge takes precedence over daemon POST
    let bridgeCalled = false;
    (window as { mlstackDesktop?: MlstackDesktopBridge }).mlstackDesktop = {
      pickFolder: async () => {
        bridgeCalled = true;
        return { cancelled: false, path: '/home/user/electron-repo' };
      },
    };
    const callsBeforeBridge = pickerCalls;
    await act(async () => {
      browseBtn.click();
      await new Promise(r => setTimeout(r, 20));
    });
    assert.equal(bridgeCalled, true);
    assert.equal(pickerCalls, callsBeforeBridge, 'Must not call daemon when Electron bridge is present');
    assert.equal(dirInput.value, '/home/user/electron-repo');
  } finally {
    delete (window as { mlstackDesktop?: MlstackDesktopBridge }).mlstackDesktop;
    await act(async () => root.unmount());
    env.restore();
  }
});

test('Sprint 20 (3): DiffView toggles Unified/Split/Raw losslessly and EvidenceAndDecision renders bootstrap_ci object and Sprint 19 replicate counts', async t => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { DiffView } = await import('../src/components/DiffView.js');
  const { EvidenceAndDecision, formatBootstrapCi } = await import('../src/components/EvidenceAndDecision.js');
  const root = createRoot(env.host);

  assert.equal(formatBootstrapCi({ lower: 0.08, upper: 0.19, level: 0.95, resamples: 2000 }), '95% CI [0.08, 0.19]');
  assert.equal(formatBootstrapCi([0.05, 0.15]), '95% CI [0.05, 0.15]');
  assert.equal(formatBootstrapCi(null), null);

  const patch = 'diff --git a/train.py b/train.py\n--- a/train.py\n+++ b/train.py\n@@ -1 +1 @@\n-LR = 0.01 # α\n+LR = 0.005 # β\n';
  const decision: DecisionReportResponse = {
    report: {
      study_id: 's1',
      title: 'Multi-seed Study',
      status: 'active',
      protocol_epoch: 1,
      runs_total: 10,
      runs_completed: 10,
      runs_failed: 0,
      runs_cancelled: 0,
      baseline_run: {
        id: 'b-1',
        name: 'baseline',
        metric: 'acc',
        direction: 'maximize',
        value: 0.71,
        provenance: 'managed',
        replicate_count: 5,
        run_ids: ['b-1', 'b-2', 'b-3', 'b-4', 'b-5'],
        representative_value: 0.72,
      },
      recommended_run: {
        id: 'c-1',
        name: 'cand',
        metric: 'acc',
        direction: 'maximize',
        value: 0.85,
        provenance: 'managed',
        delta_vs_baseline: 0.14,
        replicate_count: 5,
        run_ids: ['c-1', 'c-2', 'c-3', 'c-4', 'c-5'],
        representative_value: 0.87,
      },
      comparison: {
        compatibility: 'comparable',
        comparability_tier: 'strict_matched',
        n: 5,
        paired: true,
        delta: 0.14,
        bootstrap_ci: { lower: 0.08, upper: 0.19, level: 0.95, resamples: 2000 },
        probability_of_improvement: 0.992,
        paired_permutation_p_value: 0.0031,
      },
      review_patch_path: null,
      diff_stats: { files_changed: 1, lines_added: 1, lines_removed: 1 },
      caveats: [],
      apply_command: 'mlctl study apply s1 --run c-1',
      markdown: '# Decision',
    },
    patch,
  };

  try {
    await act(async () => {
      root.render(React.createElement(DiffView, { patch, label: 'Test patch' }));
    });
    assert.equal(env.host.querySelector('[data-testid="diff-view-fallback"]')?.getAttribute('data-diff-style'), 'unified');
    assert.match(env.host.textContent ?? '', /α/);
    assert.match(env.host.textContent ?? '', /β/);

    const btn = (label: string) => [...env.host.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
    await act(async () => { btn('Split').click(); });
    assert.equal(env.host.querySelector('[data-testid="diff-view-fallback"]')?.getAttribute('data-diff-style'), 'split');
    assert.ok(env.host.querySelector('table.diff-split-table'));

    await act(async () => { btn('Raw').click(); });
    assert.equal(env.host.querySelector('[data-testid="diff-view-raw"]')?.textContent, patch);

    await act(async () => {
      root.render(
        React.createElement(EvidenceAndDecision, {
          projectId: 'p1',
          studyId: 's1',
          selectedRunId: null,
          decision,
          busy: false,
          onPrepareApplyRun: async () => null,
          onApplyRun: async () => null,
        }),
      );
    });
    const text = env.host.textContent ?? '';
    assert.match(text, /95% CI \[0\.08, 0\.19\]/);
    assert.match(text, /n=5 mean \(representative run 0\.72\)/);
    assert.match(text, /n=5 mean \(representative run 0\.87\)/);
    assert.equal(Boolean(env.host.querySelector('.diff-view')), false, 'Review must not mount a diff by default');
    assert.equal(Boolean(env.host.querySelector('[aria-label="Selected run evidence"]')), false);

    await t.test('browser and paired Review can open the cumulative patch without approval access', async () => {
      const cumulativePatch = patch +
        'diff --git a/config.py b/config.py\n--- a/config.py\n+++ b/config.py\n@@ -1 +1 @@\n-width = 64\n+width = 128 # inherited from parent\n';
      const findPatch = () => [...env.host.querySelectorAll('details')]
        .find(details => details.querySelector('summary')?.textContent === 'Candidate patch against study base');
      const renderReview = (remoteMonitor: boolean, candidatePatch: string | null, studyId = 's1') => act(async () => {
        root.render(React.createElement(EvidenceAndDecision, {
          key: String(remoteMonitor),
          remoteMonitor,
          studyId,
          selectedRunId: 'c-1',
          decision: { ...decision, patch: candidatePatch },
          busy: false,
          onPrepareApplyRun: async () => assert.fail('A read-only preview must not prepare approval'),
          onApplyRun: async () => assert.fail('A read-only preview must not apply the patch'),
        }));
      });
      for (const remoteMonitor of [false, true]) {
        await renderReview(remoteMonitor, cumulativePatch);
        assert.doesNotMatch(env.host.textContent ?? '', /Review Change/);
        const disclosure = findPatch();
        assert.ok(disclosure);
        assert.equal(disclosure.open, false);
        assert.equal(Boolean(disclosure.querySelector('.diff-view')), false);
        const toggle = () => act(async () => {
          await new Promise<void>(resolve => {
            disclosure.addEventListener('toggle', () => resolve(), { once: true });
            disclosure.querySelector('summary')!.click();
          });
        });
        await toggle();
        assert.equal(disclosure.open, true);
        await act(async () => { btn('Raw').click(); });
        assert.equal(disclosure.querySelector('[data-testid="diff-view-raw"]')?.textContent, cumulativePatch);
        await toggle();
        assert.equal(Boolean(disclosure.querySelector('.diff-view')), false);
      }
      await renderReview(true, null);
      assert.equal(Boolean(findPatch()), false);
      await renderReview(true, cumulativePatch, 'another-study');
      assert.equal(Boolean(findPatch()), false);
    });
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('Sprint 20 (4): AgentChat renders accessible Base UI collapsible tool activity and validates/sends composer attachments', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);

  let sentPrompt = '';
  let sentAttachments: unknown[] | undefined;
  const ts = new Date().toISOString();

  try {
    await act(async () => {
      root.render(
        React.createElement(AgentChat, {
          available: true,
          acpMode: 'mock',
          acpDetail: 'mock',
          mode: 'discuss',
          onModeChange: () => {},
          messages: [
            { id: 'u-1', role: 'user', mode: 'discuss', text: 'Inspect', timestamp: ts },
            {
              id: 'a-1',
              role: 'assistant',
              mode: 'discuss',
              status: 'completed',
              text: 'Done',
              timestamp: ts,
              events: [
                { type: 'tool_call', callId: 'c1', name: 'read_file', status: 'completed', timestamp: ts },
                { type: 'permission', allowed: false, action: 'edit', timestamp: ts },
              ],
            },
          ],
          liveEvents: [],
          draft: 'Check curve',
          onDraftChange: () => {},
          busy: false,
          onSend: async (prompt, atts) => {
            sentPrompt = prompt;
            sentAttachments = atts;
          },
        }),
      );
    });

    const trigger = env.host.querySelector<HTMLButtonElement>('button.activity-trigger')!;
    assert.ok(trigger, 'Tool activity must use Base UI collapsible trigger');
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    await act(async () => { trigger.click(); });
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    assert.match(env.host.textContent ?? '', /read_file · completed/);
    assert.match(env.host.textContent ?? '', /Denied · edit/);

    // Attach valid text + PNG and reject invalid SVG
    const fileInput = env.host.querySelector<HTMLInputElement>('input[aria-label="Attachment file input"]')!;
    const svgFile = new globalThis.File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' });
    Object.defineProperty(fileInput, 'files', { value: [svgFile, new globalThis.File([], "empty.txt", { type: "text/plain" })], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 20));
    });
    assert.match(env.host.querySelector('.attach-alert')?.textContent ?? '', /Unsupported file type/);

    assert.match(env.host.querySelector('.attach-alert')?.textContent ?? '', /bad.svg/);
    assert.match(env.host.querySelector('.attach-alert')?.textContent ?? '', /empty.txt/);
    await act(async () => env.host.querySelector<HTMLButtonElement>('[aria-label="Dismiss attachment errors"]')!.click());
    assert.equal(env.host.querySelector('.attach-alert'), null);

    const txtFile = new globalThis.File(['<b>loss=0.12</b>'], 'notes.txt', { type: 'text/plain' });
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngFile = new globalThis.File([pngBytes], 'curve.png', { type: 'image/png' });
    Object.defineProperty(fileInput, 'files', { value: [txtFile, pngFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 30));
    });
    assert.equal(env.host.querySelectorAll('.attachment-chip').length, 2);

    assert.ok(env.host.querySelector('[role="group"][aria-label="Pending attachments"]'));
    assert.match(env.host.querySelector('.attachment-strip')!.textContent!, /2\/4 files/);
    for (const name of ['notes.txt', 'curve.png']) {
      await act(async () => env.host.querySelector<HTMLButtonElement>(`[aria-label="Preview ${name}"]`)!.click());
      const preview = env.host.querySelector('dialog[open]')!;
      if (name === 'notes.txt') {
        assert.equal(preview.querySelector('pre')?.textContent, '<b>loss=0.12</b>');
        assert.equal(preview.querySelector('b'), null);
        assert.equal(preview.querySelector('pre[role="region"]')?.getAttribute('tabindex'), '0');
      } else assert.match(preview.querySelector('img')!.src, /^data:image\/png;base64,/);
      await act(async () => preview.querySelector<HTMLButtonElement>('[aria-label="Close preview"]')!.click());
      assert.equal(env.host.querySelector('dialog[open]'), null);
      assert.equal(env.host.querySelectorAll('.attachment-chip').length, 2);
    }

    let finishRead!: (value: string) => void;
    const pending = new globalThis.File(['x'], 'pending.txt', { type: 'text/plain' });
    pending.text = () => new Promise(resolve => { finishRead = resolve; });
    Object.defineProperty(fileInput, 'files', { value: [pending, txtFile, pngFile], configurable: true });
    await act(async () => { fileInput.dispatchEvent(new env.dom.window.Event('change', { bubbles: true })); });
    assert.ok(env.host.querySelector<HTMLButtonElement>('.attachment-remove')!.disabled);
    await act(async () => { finishRead('x'); });
    assert.match(env.host.querySelector('.attach-alert')!.textContent!, /Maximum 4/);
    await act(async () => env.host.querySelector<HTMLButtonElement>('[aria-label="Remove pending.txt"]')!.click());
    assert.equal(env.host.querySelector('.attach-alert'), null);
    await act(async () => env.host.querySelector<HTMLButtonElement>('[aria-label="Remove notes.txt"]')!.click());

    // Remove the text attachment, keep PNG, then send
    const removeTxt = env.host.querySelector<HTMLButtonElement>('button[aria-label="Remove notes.txt"]')!;
    await act(async () => { removeTxt.click(); });
    assert.equal(env.host.querySelectorAll('.attachment-chip').length, 1);

    const sendBtn = env.host.querySelector<HTMLButtonElement>('button.send-btn')!;
    await act(async () => {
      sendBtn.click();
      await new Promise(r => setTimeout(r, 20));
    });
    assert.equal(sentPrompt, 'Check curve');
    assert.equal(sentAttachments?.length, 1);
    assert.equal((sentAttachments?.[0] as { name: string; kind: string }).name, 'curve.png');
    assert.equal((sentAttachments?.[0] as { name: string; kind: string }).kind, 'image');
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('Sprint 20 (5): Command Palette filters items, runs navigation via Enter, closes on Escape, and exposes zero direct approval mutations', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { CommandPalette } = await import('../src/components/ui/CommandPalette.js');
  const root = createRoot(env.host);

  let selected = '';
  let closed = false;

  try {
    await act(async () => {
      root.render(
        React.createElement(CommandPalette, {
          open: true,
          onOpenChange: open => { if (!open) closed = true; },
          container: env.host,
          items: [
            { id: 's1', category: 'Studies', title: 'Alpha Study', subtitle: 'proj-1', onSelect: () => { selected = 's1'; } },
            { id: 't1', category: 'Appearance', title: 'Theme: Dark', onSelect: () => { selected = 't1'; } },
          ],
        }),
      );
      await new Promise(r => setTimeout(r, 40));
    });

    const input = env.host.querySelector<HTMLInputElement>('input[aria-label="Command palette search"]')!;
    assert.ok(input);
    assert.equal(env.dom.window.document.activeElement, input);
    assert.doesNotMatch(env.host.textContent ?? '', /Approve Study|Approve Unlock|Apply Change/);

    await act(async () => {
      setInputValue(env.dom, input, 'dark');
      await new Promise(r => setTimeout(r, 20));
    });
    assert.equal(env.host.querySelectorAll('[role="option"]').length, 1);

    await act(async () => {
      input.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    assert.equal(selected, 't1');
    assert.equal(closed, true);

    closed = false;
    await act(async () => {
      input.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    assert.equal(closed, true);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('Sprint 20 (6): persisted preferences validate/clamp values, recover from corrupt JSON, and survive SecurityError', () => {
  const map = new Map<string, string>();
  const memoryStorage: StorageLike = {
    getItem: key => map.get(key) ?? null,
    setItem: (key, val) => { map.set(key, val); },
    removeItem: key => { map.delete(key); },
  };

  savePreferences(
    { theme: 'light', sidebarHidden: true, notificationsEnabled: false },
    memoryStorage,
  );
  const loaded = loadPreferences(memoryStorage);
  assert.deepEqual(loaded, {
    theme: 'light',
    sidebarHidden: true,
    notificationsEnabled: false,
  });

  // Density and font scale persist when non-default and clamp invalid values safely
  savePreferences(
    { theme: 'dark', sidebarHidden: false, notificationsEnabled: true, density: 'compact', fontScale: 'lg' },
    memoryStorage,
  );
  const custom = loadPreferences(memoryStorage);
  assert.equal(custom.density, 'compact');
  assert.equal(custom.fontScale, 'lg');
  memoryStorage.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify({ theme: 'dark', density: 'bogus', fontScale: 'huge' }));
  const clamped = loadPreferences(memoryStorage);
  assert.equal(clamped.density, undefined);
  assert.equal(clamped.fontScale, undefined);

  // Corrupt JSON resets cleanly and removes the bad key
  memoryStorage.setItem(PREFERENCES_STORAGE_KEY, '{corrupt json');
  const recovered = loadPreferences(memoryStorage);
  assert.equal(recovered.theme, 'system');
  assert.equal(recovered.sidebarHidden, null);
  assert.equal(memoryStorage.getItem(PREFERENCES_STORAGE_KEY), null);

  // Storage throwing SecurityError degrades safely
  const throwingStorage: StorageLike = {
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('SecurityError'); },
    removeItem: () => { throw new Error('SecurityError'); },
  };
  assert.equal(loadPreferences(throwingStorage).theme, 'system');
  assert.equal(savePreferences(loaded, throwingStorage), false);
});

test('Sprint 20 (7): SSE notification classifiers skip stale events and dispatch browser notifications only when granted', () => {
  const now = Date.parse('2026-12-19T10:00:00.000Z');
  const paused = classifyAutoModeSseNotification(
    { study_id: 's1', event: { type: 'paused', reason: 'Awaiting steer', timestamp: '2026-12-19T10:00:00.000Z' } },
    'Sweep 1',
  );
  assert.equal(paused?.title, 'Auto Mode Paused');
  assert.match(paused?.body ?? '', /Sweep 1: Awaiting steer/);

  const stopped = classifyAutoModeSseNotification(
    { study_id: 's1', event: { type: 'stopped', reason: 'budget_exhausted', timestamp: '2026-12-19T10:00:00.000Z' } },
    'Sweep 1',
  );
  assert.equal(stopped?.kind, 'ok');

  const staleUnlock = classifyLedgerSseNotification(
    {
      seq: 1,
      type: 'study.unlock_proposed',
      aggregate_id: 's1',
      created_at: '2026-12-19T09:50:00.000Z',
      payload: { reason: 'old unlock' },
    },
    'Sweep 1',
    now,
  );
  assert.equal(staleUnlock, null, 'Historical events older than 30s must be ignored');

  const freshUnlock = classifyLedgerSseNotification(
    {
      seq: 2,
      type: 'study.unlock_proposed',
      aggregate_id: 's1',
      created_at: '2026-12-19T09:59:55.000Z',
      payload: { reason: 'Fix eval rounding' },
    },
    'Sweep 1',
    now,
  );
  assert.equal(freshUnlock?.title, 'Unlock Proposal Ready');

  const env = installDom();
  try {
    // Missing Notification API -> false, no throw
    delete (env.dom.window as { Notification?: unknown }).Notification;
    assert.equal(dispatchBrowserNotification(freshUnlock!, true), false);

    // Denied permission -> false, no throw
    const calls: string[] = [];
    class FakeNotification {
      static permission: NotificationPermission = 'denied';
      constructor(title: string) { calls.push(title); }
    }
    (env.dom.window as unknown as { Notification: typeof FakeNotification }).Notification = FakeNotification;
    assert.equal(dispatchBrowserNotification(freshUnlock!, true), false);
    assert.equal(calls.length, 0);

    // Granted permission -> dispatches notification
    FakeNotification.permission = 'granted';
    assert.equal(dispatchBrowserNotification(freshUnlock!, true), true);
    assert.deepEqual(calls, ['Unlock Proposal Ready']);
    // Muted -> no dispatch
    assert.equal(dispatchBrowserNotification(freshUnlock!, false), false);
    assert.equal(calls.length, 1);
  } finally {
    env.restore();
  }
});

test('command search matches across fields, scopes results and keeps the active command through refresh', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { CommandPalette } = await import('../src/components/ui/CommandPalette.js');
  const root = createRoot(env.host);
  const selected: number[] = [];
  const render = async () => act(async () => {
    root.render(<CommandPalette open container={env.host} onOpenChange={() => {}} items={[
      { id: 'study', category: 'Studies', title: 'CIFAR sweep', onSelect: () => {} },
      ...Array.from({ length: 32 }, (_, i) => ({
        id: 'run-' + i, category: 'Runs' as const, title: 'CIFAR trial ' + i,
        runFilters: { seed: i, protocol_epoch: i === 1 ? 2 : 20 },
        subtitle: 'active', keywords: ['metric-' + i], onSelect: () => { selected.push(i); },
      })),
    ]}/>);
  });
  try {
    await render();
    const input = env.host.querySelector<HTMLInputElement>('input[aria-label="Command palette search"]')!;
    const options = () => env.host.querySelectorAll('[role="option"]');
    await act(async () => setInputValue(env.dom, input, 'CIFAR seed:1'));
    assert.equal(options().length, 1);
    assert.match(options()[0]!.textContent!, /trial 1active/);
    await act(async () => setInputValue(env.dom, input, 'epoch:2'));
    assert.equal(options().length, 1);
    await act(async () => setInputValue(env.dom, input, 'metric-31 cifar active'));
    assert.equal(options().length, 1);
    assert.match(options()[0]!.textContent!, /trial 31/);
    await act(async () => setInputValue(env.dom, input, 'cifar'));
    const scope = env.host.querySelector<HTMLSelectElement>('[aria-label="Search category"]')!;
    await act(async () => {
      scope.value = 'Runs';
      scope.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    });
    assert.equal(options().length, 32);
    const press = async (key: string) => act(async () => {
      input.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
    await press('ArrowDown');
    await render();
    assert.equal(options()[1]!.getAttribute('aria-selected'), 'true');
    await press('Enter');
    assert.deepEqual(selected, [1]);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
