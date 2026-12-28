import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { getResolvedApiBaseUrl, request, resetDesktopBootstrapCache } from '../src/api.js';
import { requestBrowserNotificationPermission } from '../src/notifications.js';
import type { DesktopEditorInfo, MlstackDesktopBridge } from '../src/types.js';

function installDom(url = 'http://127.0.0.1:4173/') {
  const dom = new JSDOM('<head></head><body><main></main></body>', { url });
  const prev: Record<string, PropertyDescriptor | undefined> = {};
  const keys = [
    'window',
    'document',
    'location',
    'navigator',
    'localStorage',
    'Node',
    'Element',
    'HTMLElement',
    'HTMLButtonElement',
    'MutationObserver',
    'ResizeObserver',
    'getComputedStyle',
    'MouseEvent',
    'KeyboardEvent',
    'Event',
    'fetch',
    'Notification',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  for (const key of keys) prev[key] = Object.getOwnPropertyDescriptor(globalThis, key);

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    localStorage: dom.window.localStorage,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    Event: dom.window.Event,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });

  return {
    dom,
    host: dom.window.document.querySelector('main')!,
    restore() {
      resetDesktopBootstrapCache();
      dom.window.close();
      for (const key of keys) {
        if (prev[key]) Object.defineProperty(globalThis, key, prev[key]!);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

test('Sprint 21 (1): api.ts caches window.mlstackDesktop.getBootstrap() in memory only and falls back to meta token', async () => {
  const env = installDom();
  try {
    let bootstrapCalls = 0;
    const seen: Array<{ url: string; token: string | null }> = [];
    const desktopToken = 'desktop-secret-token-abcdef0123456789';
    const bridge: MlstackDesktopBridge = {
      getBootstrap: async () => {
        bootstrapCalls += 1;
        return {
          apiBaseUrl: 'http://127.0.0.1:44444',
          token: desktopToken,
          role: 'desktop-admin',
          version: '1.2.0',
        };
      },
    };
    (env.dom.window as { mlstackDesktop?: MlstackDesktopBridge }).mlstackDesktop = bridge;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers ?? {});
      assert.equal(init?.redirect, 'error');
      seen.push({ url: String(input), token: headers.get('X-MLStack-Token') });
      return Response.json({ ok: true });
    }) as typeof fetch;

    await Promise.all([request('/api/health'), request('/api/projects')]);
    await request('/api/status', { redirect: 'follow' });
    await assert.rejects(request('https://example.invalid/api/status'), /local/);
    await assert.rejects(request('//example.invalid/api/status'), /local/);

    assert.equal(bootstrapCalls, 1, 'getBootstrap must be called once and cached in memory');
    assert.equal(getResolvedApiBaseUrl(), 'http://127.0.0.1:44444');
    assert.deepEqual(seen, [
      { url: 'http://127.0.0.1:44444/api/health', token: desktopToken },
      { url: 'http://127.0.0.1:44444/api/projects', token: desktopToken },
      { url: 'http://127.0.0.1:44444/api/status', token: desktopToken },
    ]);
    assert.equal(env.dom.window.localStorage.length, 0, 'desktop token must never enter localStorage');
    assert.equal(Boolean(env.dom.window.document.querySelector('meta[name="mlstack-session-token"]')), false);

    // Web fallback: removing desktop bridge uses <meta name="mlstack-session-token"> and relative URL.
    delete (env.dom.window as { mlstackDesktop?: MlstackDesktopBridge }).mlstackDesktop;
    resetDesktopBootstrapCache();
    const meta = env.dom.window.document.createElement('meta');
    meta.setAttribute('name', 'mlstack-session-token');
    meta.setAttribute('content', 'browser-meta-token-1234');
    env.dom.window.document.head.appendChild(meta);
    seen.length = 0;

    await request('/api/health');
    assert.equal(getResolvedApiBaseUrl(), '');
    assert.deepEqual(seen, [{ url: '/api/health', token: 'browser-meta-token-1234' }]);
  } finally {
    env.restore();
  }
});

test('Sprint 21 (2): OpenInIdeButton hides in browser mode and launches single or menu-selected editors in desktop mode', async () => {
  const env = installDom();
  try {
    const { createRoot } = await import('react-dom/client');
    const { OpenInIdeButton } = await import('../src/components/OpenInIdeButton.js');
    const root = createRoot(env.host);

    const editors: DesktopEditorInfo[] = [
      { id: 'vscode', label: 'VS Code', executable: 'code', available: true },
      { id: 'cursor', label: 'Cursor', executable: 'cursor', available: true },
      { id: 'zed', label: 'Zed', executable: 'zed', available: false },
    ];

    // Hidden when window.mlstackDesktop is absent (browser mode).
    await act(async () => {
      root.render(React.createElement(OpenInIdeButton, { projectRoot: '/tmp/ml-repo', editors }));
    });
    assert.equal(env.host.textContent, '');

    const launched: Array<{ editorId: string; path: string }> = [];
    (env.dom.window as { mlstackDesktop?: MlstackDesktopBridge }).mlstackDesktop = {
      openInEditor: async opts => {
        launched.push(opts);
        return { ok: true };
      },
    };

    // Single available editor renders direct button.
    await act(async () => {
      root.render(
        React.createElement(OpenInIdeButton, {
          projectRoot: '/tmp/ml-repo',
          editors: [editors[0]!, editors[2]!],
        }),
      );
    });
    const singleBtn = env.host.querySelector<HTMLButtonElement>('button.ide-trigger')!;
    assert.ok(singleBtn);
    assert.match(singleBtn.textContent ?? '', /Open in VS Code/);
    await act(async () => {
      singleBtn.click();
    });
    assert.deepEqual(launched, [{ editorId: 'vscode', path: '/tmp/ml-repo' }]);

    // Multiple available editors render dropdown menu excluding unavailable ones.
    await act(async () => {
      root.render(React.createElement(OpenInIdeButton, { projectRoot: '/tmp/ml-repo', editors }));
    });
    const trigger = env.host.querySelector<HTMLButtonElement>('button.ide-trigger')!;
    assert.match(trigger.textContent ?? '', /Open in IDE/);
    await act(async () => {
      trigger.click();
    });
    const menuItems = [...env.host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    assert.equal(menuItems.length, 2, 'unavailable editors must be excluded');
    await act(async () => {
      menuItems[1]!.click();
    });
    assert.deepEqual(launched, [
      { editorId: 'vscode', path: '/tmp/ml-repo' },
      { editorId: 'cursor', path: '/tmp/ml-repo' },
    ]);

    // Zero available editors renders nothing.
    await act(async () => {
      root.render(React.createElement(OpenInIdeButton, { projectRoot: '/tmp/ml-repo', editors: [editors[2]!] }));
    });
    assert.equal(env.host.textContent, '');

    await act(async () => {
      root.unmount();
    });
  } finally {
    env.restore();
  }
});

test('Sprint 21 (3): requestBrowserNotificationPermission returns granted immediately when desktop notify bridge is present', async () => {
  const env = installDom();
  try {
    let webNotifRequested = false;
    (env.dom.window as unknown as { Notification: unknown }).Notification = {
      permission: 'default',
      requestPermission: async () => {
        webNotifRequested = true;
        return 'denied';
      },
    };
    (env.dom.window as { mlstackDesktop?: MlstackDesktopBridge }).mlstackDesktop = {
      notify: async () => {},
    };
    const result = await requestBrowserNotificationPermission();
    assert.equal(result, 'granted');
    assert.equal(webNotifRequested, false);
  } finally {
    env.restore();
  }
});

test('run proposal, preparation and launch send scoped identifiers and never resubmit a command', async () => {
  const env = installDom();
  try {
    const { projectApi } = await import('../src/api.js');
    const seen: { path: string; body: unknown }[] = [];
    globalThis.fetch = async (input, init) => {
      assert.equal(new Headers(init?.headers).get('X-MLStack-Client'), 'tab');
      assert.equal(init?.method, 'POST');
      const url = new URL(String(input), location.origin);
      seen.push({ path: url.pathname + url.search, body: JSON.parse(String(init?.body)) });
      return Response.json({});
    };
    const api = projectApi('project', 'tab', 'thread', 'study');
    await api.proposeChatRun('turn');
    await api.prepareLaunch('run');
    await api.launchRun({
      approval_id: 'review', expires_at: new Date(Date.now() + 10000).toISOString(),
      binding: {
        kind: 'launch_run', project_id: 'project', project_root: '/repo', study_id: 'study', study_title: 'Test',
        run_id: 'run', protocol_epoch: 1, approval_digest: 'digest', source_digest: 'source', source_files: ['train.py'],
        spec: { name: 'Test', command: ['python3', 'train.py'], timeout_seconds: 60 },
      },
    });
    const scope = { project_id: 'project', study_id: 'study' };
    assert.deepEqual(seen, [
      { path: '/api/projects/project/chat/propose', body: { ...scope, thread_id: 'thread', turn_id: 'turn' } },
      { path: '/api/projects/project/runs/run/launch/prepare?study=study', body: scope },
      { path: '/api/projects/project/runs/run/launch?study=study', body: {
        ...scope, confirmed: true, approval_id: 'review', run_id: 'run', approval_digest: 'digest', source_digest: 'source',
      } },
    ]);
  } finally { env.restore(); }
});

test('fresh starts distinguish no prior attempt from a reviewed replacement', async () => {
  const env = installDom();
  try {
    const { projectApi } = await import('../src/api.js');
    const seen: unknown[] = [];
    globalThis.fetch = async (_input, init) => {
      seen.push(JSON.parse(String(init?.body)).expected_prior_attempt_id);
      return Response.json({});
    };
    const api = projectApi('project', 'tab', null, 'study');
    await api.startAutoMode('study', { expectedPriorAttemptId: null });
    await api.startAutoMode('study', { expectedPriorAttemptId: 'attempt-a' });
    assert.deepEqual(seen, [null, 'attempt-a']);
  } finally { env.restore(); }
});
