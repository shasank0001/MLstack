import test from 'node:test';
import assert from 'node:assert/strict';
import React, { createContext, useContext, useEffect, useState } from 'react';
import { act } from 'react';
import { renderToString } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import type { WorkerPoolManager } from '@pierre/diffs/worker';
import {
  READABLE_LIGHT_THEME_NAME,
  __setDiffRuntimeForTests,
  DiffWorkerPoolProvider,
  getDiffWorkerPoolStats,
  type PierrePatchDiffProps,
  type PierreRuntimeModules,
} from '../src/components/DiffWorkerPoolProvider.js';
import { DiffView } from '../src/components/DiffView.js';

const SAMPLE_PATCH = [
  'diff --git a/train.py b/train.py',
  '--- a/train.py',
  '+++ b/train.py',
  '@@ -1,2 +1,2 @@',
  '-lr = 1e-2',
  '+lr = 5e-3',
  '',
].join('\n');

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
    url: 'http://127.0.0.1:4173/',
  });
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    MutationObserver: globalThis.MutationObserver,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
  Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true });
  Object.defineProperty(globalThis, 'Node', { value: dom.window.Node, configurable: true });
  Object.defineProperty(globalThis, 'MutationObserver', { value: dom.window.MutationObserver, configurable: true });
  Object.defineProperty(globalThis, 'getComputedStyle', { value: dom.window.getComputedStyle, configurable: true });
  Object.defineProperty(globalThis, 'requestAnimationFrame', { value: dom.window.requestAnimationFrame, configurable: true });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: dom.window.cancelAnimationFrame, configurable: true });
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  const host = dom.window.document.getElementById('root')!;
  return {
    host,
    restore() {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
        else Object.defineProperty(globalThis, k, { value: v, configurable: true });
      }
      dom.window.close();
    },
  };
}

interface FakePool {
  id: number;
  themeHistory: string[];
  isTerminated: boolean;
  isInitialized(): boolean;
  isWorkingPool(): boolean;
  initialize(): Promise<void>;
  getDiffRenderOptions(): { theme: string };
  setRenderOptions(next: { theme?: string }): Promise<void>;
  terminate(): void;
}

function createMockPierreHarness(options?: {
  workers?: boolean;
  idleTtlMs?: number;
  deferLoad?: () => Promise<void>;
  deferInit?: () => Promise<void>;
}) {
  const WorkerPoolContext = createContext<WorkerPoolManager | undefined>(undefined);
  const MockPatchDiff: React.FC<PierrePatchDiffProps> = ({ patch, disableWorkerPool, options: opts }) => {
    const pool = useContext(WorkerPoolContext) as unknown as FakePool | undefined;
    return (
      <div
        data-testid="mock-pierre-patch-diff"
        data-disable-worker-pool={String(Boolean(disableWorkerPool))}
        data-pool-id={pool ? String(pool.id) : 'none'}
        data-theme-name={opts?.theme ?? ''}
        data-diff-style={opts?.diffStyle ?? ''}
      >
        {patch}
      </div>
    );
  };

  let loadCalls = 0;
  let customThemeRegistrations = 0;
  let poolsCreated = 0;
  let poolsTerminated = 0;
  const pools: FakePool[] = [];

  const createFakePool = (themeName: string): FakePool => {
    poolsCreated += 1;
    let currentTheme = themeName;
    let initialized = !options?.deferInit;
    const pool: FakePool = {
      id: poolsCreated,
      themeHistory: [themeName],
      isTerminated: false,
      isInitialized: () => initialized,
      isWorkingPool: () => !pool.isTerminated,
      initialize: async () => {
        if (options?.deferInit) await options.deferInit();
        initialized = true;
      },
      getDiffRenderOptions: () => ({ theme: currentTheme }),
      setRenderOptions: async (next: { theme?: string }) => {
        if (next.theme) {
          currentTheme = next.theme;
          pool.themeHistory.push(next.theme);
        }
      },
      terminate: () => {
        if (!pool.isTerminated) {
          pool.isTerminated = true;
          poolsTerminated += 1;
        }
      },
    };
    pools.push(pool);
    return pool;
  };

  const modules: PierreRuntimeModules = {
    registerCustomTheme: (() => {
      customThemeRegistrations += 1;
    }) as unknown as PierreRuntimeModules['registerCustomTheme'],
    getResolvedOrResolveTheme: (async () => ({
      name: 'pierre-light',
      type: 'light',
      fg: '#8899aa',
      bg: '#ffffff',
    })) as unknown as PierreRuntimeModules['getResolvedOrResolveTheme'],
    PatchDiff: MockPatchDiff,
    WorkerPoolContext: WorkerPoolContext as unknown as PierreRuntimeModules['WorkerPoolContext'],
    WorkerPoolManager: (class {}) as unknown as PierreRuntimeModules['WorkerPoolManager'],
  };

  __setDiffRuntimeForTests({
    canUsePierre: () => true,
    canSpawnWorkers: () => options?.workers ?? true,
    idleTtlMs: options?.idleTtlMs ?? 35,
    loadRuntime: async () => {
      loadCalls += 1;
      if (options?.deferLoad) await options.deferLoad();
      return modules;
    },
    createPool: (_mods, themeName) => createFakePool(themeName) as unknown as WorkerPoolManager,
  });

  return {
    get loadCalls() { return loadCalls; },
    get customThemeRegistrations() { return customThemeRegistrations; },
    get poolsCreated() { return poolsCreated; },
    get poolsTerminated() { return poolsTerminated; },
    pools,
  };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

test('DiffWorkerPoolProvider defers @pierre/diffs loading and worker acquisition until a real patch renders', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);
  const harness = createMockPierreHarness();

  try {
    // 1. Mounting provider on Monitor (no DiffView) loads nothing and spawns no workers.
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="dark">
          <div data-testid="monitor-pane">Monitor</div>
        </DiffWorkerPoolProvider>,
      );
    });
    await flushMicrotasks();
    assert.equal(harness.loadCalls, 0);
    assert.equal(harness.poolsCreated, 0);
    assert.deepEqual(getDiffWorkerPoolStats(), { active: false, consumers: 0, idleScheduled: false });

    // 2. Toggling theme before any diff mounts still loads nothing.
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="light">
          <div data-testid="monitor-pane">Monitor</div>
        </DiffWorkerPoolProvider>,
      );
    });
    await flushMicrotasks();
    assert.equal(harness.loadCalls, 0);
    assert.equal(harness.poolsCreated, 0);

    // 3. DiffView with empty or non-diff text still triggers zero loads and stays on fallback.
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="light">
          <DiffView patch="" theme="light" />
          <DiffView patch="(No code changes recorded for this run)" theme="light" />
        </DiffWorkerPoolProvider>,
      );
    });
    await flushMicrotasks();
    assert.equal(harness.loadCalls, 0);
    assert.equal(harness.poolsCreated, 0);
    assert.equal(env.host.querySelectorAll('[data-testid="diff-view-fallback"]').length, 2);

    // 4. Mounting a real unified diff triggers lazy load once, registers mlstack-light, and acquires the worker pool with the latest theme.
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="light">
          <DiffView patch={SAMPLE_PATCH} theme="light" />
        </DiffWorkerPoolProvider>,
      );
    });
    await flushMicrotasks();
    assert.equal(harness.loadCalls, 1);
    assert.equal(harness.customThemeRegistrations, 1);
    assert.equal(harness.poolsCreated, 1);
    assert.deepEqual(getDiffWorkerPoolStats(), { active: true, consumers: 1, idleScheduled: false });
    assert.equal(harness.pools[0]?.themeHistory[0], READABLE_LIGHT_THEME_NAME);
    const pierreEl = env.host.querySelector('[data-testid="mock-pierre-patch-diff"]');
    assert.ok(pierreEl, 'Real unified diff must render via Pierre once loaded');
    assert.equal(pierreEl.getAttribute('data-disable-worker-pool'), 'false');
    assert.equal(pierreEl.getAttribute('data-pool-id'), '1');
    assert.equal(pierreEl.getAttribute('data-theme-name'), READABLE_LIGHT_THEME_NAME);
  } finally {
    await act(async () => root.unmount());
    __setDiffRuntimeForTests(null);
    env.restore();
  }
});

test('DiffView preserves refcounting, Raw fallback release, warm reuse within TTL, theme propagation, and idle termination', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);
  const harness = createMockPierreHarness({ idleTtlMs: 40 });

  try {
    // Two simultaneous DiffViews share one singleton worker pool (consumers: 2).
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="dark">
          <DiffView key="a" patch={SAMPLE_PATCH} theme="dark" label="Patch A" />
          <DiffView key="b" patch={SAMPLE_PATCH} theme="dark" label="Patch B" />
        </DiffWorkerPoolProvider>,
      );
    });
    await flushMicrotasks();
    assert.equal(harness.loadCalls, 1);
    assert.equal(harness.poolsCreated, 1);
    assert.deepEqual(getDiffWorkerPoolStats(), { active: true, consumers: 2, idleScheduled: false });

    // Unmounting one DiffView decrements refcount without scheduling idle termination.
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="dark">
          <DiffView key="a" patch={SAMPLE_PATCH} theme="dark" label="Patch A" />
        </DiffWorkerPoolProvider>,
      );
    });
    await flushMicrotasks();
    assert.deepEqual(getDiffWorkerPoolStats(), { active: true, consumers: 1, idleScheduled: false });
    assert.equal(harness.poolsTerminated, 0);

    // Switching Unified <-> Split preserves the consumer refcount without churning workers.
    const findBtn = (label: string) =>
      [...env.host.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
    await act(async () => { findBtn('Split').click(); });
    await flushMicrotasks();
    assert.deepEqual(getDiffWorkerPoolStats(), { active: true, consumers: 1, idleScheduled: false });
    assert.equal(env.host.querySelector('[data-testid="mock-pierre-patch-diff"]')?.getAttribute('data-diff-style'), 'split');

    // Switching to light theme propagates to both pool render options and PatchDiff.
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="light">
          <DiffView key="a" patch={SAMPLE_PATCH} theme="light" label="Patch A" />
        </DiffWorkerPoolProvider>,
      );
    });
    await flushMicrotasks();
    assert.equal(harness.pools[0]?.themeHistory.at(-1), READABLE_LIGHT_THEME_NAME);
    assert.equal(env.host.querySelector('[data-testid="mock-pierre-patch-diff"]')?.getAttribute('data-theme-name'), READABLE_LIGHT_THEME_NAME);

    // Switching to Raw renders lossless raw text and releases the worker consumer into idle TTL.
    await act(async () => { findBtn('Raw').click(); });
    await flushMicrotasks();
    assert.equal(env.host.querySelector('[data-testid="diff-view-raw"]')?.textContent, SAMPLE_PATCH);
    assert.deepEqual(getDiffWorkerPoolStats(), { active: true, consumers: 0, idleScheduled: true });

    // Toggling theme while idle, then switching back to Unified before TTL expires reuses warm pool and applies theme.
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="dark">
          <DiffView key="a" patch={SAMPLE_PATCH} theme="dark" label="Patch A" />
        </DiffWorkerPoolProvider>,
      );
    });
    await act(async () => { findBtn('Unified').click(); });
    await flushMicrotasks();
    assert.equal(harness.poolsCreated, 1, 'Warm pool must be reused within idle TTL');
    assert.deepEqual(getDiffWorkerPoolStats(), { active: true, consumers: 1, idleScheduled: false });
    assert.equal(harness.pools[0]?.themeHistory.at(-1), 'pierre-dark');

    // Unmounting all DiffViews and waiting past TTL terminates the pool; a later diff creates a fresh pool.
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="dark">
          <div>Idle</div>
        </DiffWorkerPoolProvider>,
      );
    });
    await flushMicrotasks();
    assert.deepEqual(getDiffWorkerPoolStats(), { active: true, consumers: 0, idleScheduled: true });

    await new Promise(resolve => setTimeout(resolve, 70));
    assert.equal(harness.poolsTerminated, 1);
    assert.deepEqual(getDiffWorkerPoolStats(), { active: false, consumers: 0, idleScheduled: false });

    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="light">
          <DiffView key="c" patch={SAMPLE_PATCH} theme="light" label="Patch C" />
        </DiffWorkerPoolProvider>,
      );
    });
    await flushMicrotasks();
    assert.equal(harness.poolsCreated, 2, 'New pool must be created after idle termination');
    assert.equal(env.host.querySelector('[data-testid="mock-pierre-patch-diff"]')?.getAttribute('data-pool-id'), '2');
    assert.equal(harness.pools[1]?.themeHistory[0], READABLE_LIGHT_THEME_NAME);
  } finally {
    await act(async () => root.unmount());
    __setDiffRuntimeForTests(null);
    env.restore();
  }
});

test('DiffView unmounting during in-flight Pierre load cancels worker acquisition', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);

  let resolveLoad!: () => void;
  const loadGate = new Promise<void>(resolve => { resolveLoad = resolve; });
  const harness = createMockPierreHarness({ deferLoad: () => loadGate });

  try {
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="dark">
          <DiffView patch={SAMPLE_PATCH} theme="dark" />
        </DiffWorkerPoolProvider>,
      );
    });
    assert.equal(harness.loadCalls, 1);
    assert.equal(harness.poolsCreated, 0);
    assert.ok(env.host.querySelector('[data-testid="diff-view-fallback"]'), 'Fallback diff must display while loading');

    // User leaves Review before the dynamic chunk finishes downloading.
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="dark">
          <div>Monitor</div>
        </DiffWorkerPoolProvider>,
      );
    });
    resolveLoad();
    await flushMicrotasks();

    assert.equal(harness.poolsCreated, 0, 'Cancelled consumer must never acquire a worker pool');
    assert.deepEqual(getDiffWorkerPoolStats(), { active: false, consumers: 0, idleScheduled: false });
  } finally {
    await act(async () => root.unmount());
    __setDiffRuntimeForTests(null);
    env.restore();
  }
});

test('DiffWorkerPoolProvider never remounts sibling composer across deferred load, worker init, theme change, and release', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);

  let resolveLoad!: () => void;
  let resolveInit!: () => void;
  const loadGate = new Promise<void>(resolve => { resolveLoad = resolve; });
  const initGate = new Promise<void>(resolve => { resolveInit = resolve; });
  createMockPierreHarness({ deferLoad: () => loadGate, deferInit: () => initGate });

  let composerMounts = 0;
  let composerUnmounts = 0;

  const ComposerStub: React.FC = () => {
    const [draft, setDraft] = useState('staged draft prompt');
    useEffect(() => {
      composerMounts += 1;
      return () => { composerUnmounts += 1; };
    }, []);
    return (
      <textarea
        data-testid="composer-stub"
        value={draft}
        onChange={e => setDraft(e.target.value)}
      />
    );
  };

  const renderApp = async (theme: 'dark' | 'light', showDiff: boolean) => {
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme={theme}>
          <ComposerStub />
          {showDiff ? <DiffView patch={SAMPLE_PATCH} theme={theme} /> : null}
        </DiffWorkerPoolProvider>,
      );
    });
  };

  try {
    await renderApp('dark', false);
    const initialTextarea = env.host.querySelector('textarea[data-testid="composer-stub"]') as HTMLTextAreaElement;
    assert.ok(initialTextarea);
    assert.equal(composerMounts, 1);

    // Open Review -> triggers async module load and async worker pool init.
    await renderApp('dark', true);
    assert.equal(env.host.querySelector('[data-testid="diff-view-fallback"]') !== null, true);

    resolveLoad();
    await flushMicrotasks();
    // Still waiting for worker init -> stays on fallback without remounting composer.
    assert.equal(env.host.querySelector('[data-testid="diff-view-fallback"]') !== null, true);

    resolveInit();
    await flushMicrotasks();
    assert.ok(env.host.querySelector('[data-testid="mock-pierre-patch-diff"]'));

    // Toggle theme and return to Monitor.
    await renderApp('light', true);
    await flushMicrotasks();
    await renderApp('light', false);
    await flushMicrotasks();

    const finalTextarea = env.host.querySelector('textarea[data-testid="composer-stub"]') as HTMLTextAreaElement;
    assert.equal(finalTextarea, initialTextarea, 'Composer textarea DOM element must remain mounted');
    assert.equal(finalTextarea.value, 'staged draft prompt');
    assert.equal(composerMounts, 1, 'Composer must mount exactly once');
    assert.equal(composerUnmounts, 0, 'Composer must never unmount while diff worker loads or releases');
  } finally {
    await act(async () => root.unmount());
    __setDiffRuntimeForTests(null);
    env.restore();
  }
});

test('DiffView stays SSR-safe without DOM globals and falls back cleanly when workers or Pierre fail', async () => {
  // 1. Pure SSR (no window/document/Worker globals).
  let ssrLoadCalls = 0;
  __setDiffRuntimeForTests({
    loadRuntime: async () => {
      ssrLoadCalls += 1;
      return null;
    },
  });
  try {
    const html = renderToString(
      <DiffWorkerPoolProvider theme="light">
        <DiffView patch={SAMPLE_PATCH} theme="light" />
      </DiffWorkerPoolProvider>,
    );
    assert.match(html, /data-testid="diff-view-fallback"/);
    assert.match(html, /lr = 5e-3/);
    assert.equal(ssrLoadCalls, 0);
    assert.deepEqual(getDiffWorkerPoolStats(), { active: false, consumers: 0, idleScheduled: false });
  } finally {
    __setDiffRuntimeForTests(null);
  }

  // 2. Worker-less browser fallback uses PatchDiff with disableWorkerPool=true and never acquires workers.
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);
  try {
    const harness = createMockPierreHarness({ workers: false });
    await act(async () => {
      root.render(
        <DiffWorkerPoolProvider theme="dark">
          <DiffView patch={SAMPLE_PATCH} theme="dark" />
        </DiffWorkerPoolProvider>,
      );
    });
    await flushMicrotasks();
    assert.equal(harness.loadCalls, 1);
    const el = env.host.querySelector('[data-testid="mock-pierre-patch-diff"]');
    assert.ok(el);
    assert.equal(el.getAttribute('data-disable-worker-pool'), 'true');
    assert.deepEqual(getDiffWorkerPoolStats(), { active: false, consumers: 0, idleScheduled: false });
  } finally {
    await act(async () => root.unmount());
    __setDiffRuntimeForTests(null);
    env.restore();
  }
});

test('a failed renderer import leaves the patch accessible without workers', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);
  try {
    __setDiffRuntimeForTests({
      canUsePierre: () => true,
      canSpawnWorkers: () => true,
      loadRuntime: async () => { throw new Error('offline'); },
    });
    await act(async () => root.render(
      <DiffWorkerPoolProvider theme="dark"><DiffView patch={SAMPLE_PATCH} /></DiffWorkerPoolProvider>,
    ));
    assert.match(env.host.querySelector('[data-testid="diff-view-fallback"]')!.textContent!, /lr = 5e-3/);
    assert.equal(getDiffWorkerPoolStats().active, false);
  } finally {
    await act(async () => root.unmount());
    __setDiffRuntimeForTests(null);
    env.restore();
  }
});

test('failed worker initialization releases the pool and renders the patch locally', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);
  try {
    createMockPierreHarness({ idleTtlMs: 1000, deferInit: async () => { throw new Error('unavailable'); } });
    await act(async () => root.render(
      <DiffWorkerPoolProvider theme="dark"><DiffView patch={SAMPLE_PATCH} /></DiffWorkerPoolProvider>,
    ));
    const patch = env.host.querySelector('[data-testid="mock-pierre-patch-diff"]');
    assert.equal(patch?.getAttribute('data-disable-worker-pool'), 'true');
    assert.deepEqual(getDiffWorkerPoolStats(), { active: true, consumers: 0, idleScheduled: true });
  } finally {
    await act(async () => root.unmount());
    __setDiffRuntimeForTests(null);
    env.restore();
  }
});

test('multi-file patches share one worker pool, preserve non-text sections and copy original bytes', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);
  const harness = createMockPierreHarness();
  const deleted = 'diff --git a/old file.py b/old file.py\r\n--- a/old file.py\r\n+++ /dev/null\r\n@@ -1 +0,0 @@\r\n-print(0)\r\n';
  const binary = 'diff --git a/icon.png b/icon.png\nBinary files a/icon.png and b/icon.png differ';
  const patch = SAMPLE_PATCH + deleted + binary;
  let copied = '';
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { copied = text; } } });
  try {
    await act(async () => root.render(<DiffWorkerPoolProvider theme="dark"><DiffView patch={patch}/></DiffWorkerPoolProvider>));
    await flushMicrotasks();
    assert.equal(harness.poolsCreated, 1);
    const parts = [...env.host.querySelectorAll('[data-testid="mock-pierre-patch-diff"]')];
    assert.deepEqual(parts.map(el => el.textContent), [SAMPLE_PATCH, deleted]);
    assert.match(env.host.querySelector('.diff-fallback')!.textContent!, /Binary files/);
    const jump = env.host.querySelector('select')!;
    assert.equal(jump.options.length, 4);
    assert.equal(jump.options[2]?.textContent, '2. old file.py');
    const list = env.host.querySelector<HTMLElement>('.diff-files')!;
    assert.equal(list.tabIndex, 0);
    list.children[1]!.getBoundingClientRect = () => ({ top: 240 }) as DOMRect;
    await act(async () => {
      jump.value = '1';
      jump.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    assert.equal(list.scrollTop, 240);
    await act(async () => env.host.querySelector<HTMLButtonElement>('[aria-label="Copy diff"]')!.click());
    assert.equal(copied, patch);
    await act(async () => [...env.host.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Raw')!.click());
    assert.equal(env.host.querySelector('.diff-raw')!.textContent, patch);
    assert.equal(env.host.querySelector('.diff-files'), null);
  } finally {
    await act(async () => root.unmount());
    __setDiffRuntimeForTests(null);
    env.restore();
  }
});
