import { test } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { installDom } from './install-dom.js';

test('provider settings distinguish load failure from empty results and keep shortcut navigation available', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceTools } = await import('../src/components/WorkspaceTools.js');
  const root = createRoot(env.host);
  const noop = () => {};
  let retries = 0;
  const render = async (state: 'loading' | 'ready' | 'failed') => act(async () => {
    root.render(<WorkspaceTools tool="Settings" initialSection="Providers" container={env.host} close={noop}
      theme="dark" setTheme={noop} notifications={false} toggleNotifications={noop} recover={false} toggleRecovery={noop}
      providers={{ providers: [], providerState: state, retryProviders: () => { retries++; }, onVerifyProvider: async () => assert.fail('unexpected verification') }}
      events={[]} clearEvents={noop} projects={[]} openStudy={noop}/>);
  });
  try {
    await render('loading');
    const active = () => env.host.querySelector('[role=tabpanel]:not([hidden])')!;
    assert.match(active().textContent!, /Loading providers/);
    await render('failed');
    await act(async () => active().querySelector('button')!.click());
    assert.equal(retries, 1);
    await render('ready');
    assert.match(active().textContent!, /No coding agent providers/);
    const tab = (name: string) => [...env.host.querySelectorAll<HTMLButtonElement>('[role=tab]')].find(t => t.textContent === name)!;
    await act(async () => tab('Shortcuts').click());
    assert.match(active().textContent!, /Ctrl F/);
    await act(async () => tab('General').click());
    assert.equal(active().querySelector('select')?.value, 'dark');
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('palette distinguishes same-named checkouts and finds conversations by study and path', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { VersionA } = await import('../src/VersionA.js');
  const root = createRoot(env.host);
  const original = globalThis.fetch;
  globalThis.fetch = async path => {
    const url = String(path);
    if (url === '/api/projects') return Response.json({ launch: 'one',
      projects: ['one', 'two'].map(id => ({ id, root: '/' + id + '/model', online: true })) });
    const id = url.split('/')[3];
    const thread = { id: 't', project_id: id, study_id: 's', title: 'Schedule', archived: false, responding: false };
    if (url.endsWith('/overview')) return Response.json({ project_id: id, initialized: true,
      studies: [{ id: 's', title: 'Calibration', active: false }], threads: [thread] });
    return Response.json(thread);
  };
  try {
    await act(async () => root.render(<VersionA render={({ thread }) => <span id="opened">{thread.project_id}</span>}/>));
    const sidebar = env.host.querySelector<HTMLInputElement>('.bar.search input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(sidebar, 'schedule /two/model calibration');
      sidebar.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(env.host.querySelectorAll('.projects .entry').length, 1);
    assert.equal(env.host.querySelector('.projects .project')?.getAttribute('title'), '/two/model');
    await act(async () => env.host.querySelector<HTMLButtonElement>('[aria-label="Hide sidebar"]')!.click());
    assert.equal(env.host.querySelectorAll('.rail-project').length, 2);
    await act(async () => env.host.querySelector<HTMLButtonElement>('[aria-label="Show sidebar"]')!.click());
    assert.equal(env.host.querySelectorAll('.projects .entry').length, 1);
    await act(async () => env.host.querySelector<HTMLButtonElement>('[aria-label="Command palette"]')!.click());
    const input = env.host.querySelector<HTMLInputElement>('[aria-label="Command palette search"]')!;
    const search = async (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await search('schedule calibration');
    const items = () => [...env.host.querySelectorAll<HTMLElement>('.palette-item')];
    assert.deepEqual(items().map(el => el.querySelector('small')?.textContent), ['/one/model · Calibration', '/two/model · Calibration']);
    await search('schedule /two/model');
    assert.equal(items().length, 1);
    await act(async () => items()[0]!.click());
    assert.equal(env.host.querySelector('#opened')?.textContent, 'two');
  } finally {
    globalThis.fetch = original;
    await act(async () => root.unmount());
    env.restore();
  }
});

test('workspace deletion dialogs describe their scope and cancel without changing the thread', async () => {
  const env = installDom({ width: 390 });
  const { createRoot } = await import('react-dom/client');
  const { VersionA } = await import('../src/VersionA.js');
  const root = createRoot(env.host);
  const original = globalThis.fetch;
  const writes: string[] = [];
  globalThis.fetch = async (path, options) => {
    if (options?.method === 'POST') writes.push(String(path));
    if (path === '/api/projects') return Response.json({ launch: 'p', projects: [{ id: 'p', root: '/work/model', online: true }] });
    const thread = { id: 't', project_id: 'p', study_id: null, title: 'Schedule', archived: false, responding: false };
    if (String(path).endsWith('/overview')) return Response.json({ project_id: 'p', initialized: true,
      studies: [], threads: [thread, { ...thread, id: 'old', archived: true }] });
    return Response.json(thread);
  };
  try {
    await act(async () => root.render(<VersionA render={({ thread }) => <span id="opened">{thread.title}</span>}/>));
    await act(async () => env.host.querySelector<HTMLButtonElement>('[aria-label="Show sidebar"]')!.click());
    for (const action of ['Clear history', 'Forget project']) {
      const button = [...env.host.querySelectorAll<HTMLButtonElement>('.removal-action')].find(el => el.textContent === action)!;
      await act(async () => button.click());
      const dialog = env.host.querySelector('dialog')!;
      assert.equal(env.host.querySelector('.sidebar-sheet-popup'), null);
      assert.equal(dialog.querySelector('.btn-danger')?.textContent, action);
      assert.match(dialog.textContent!, action === 'Clear history' ? /Schedule/ : /2 conversations · 1 archived/);
      assert.match(dialog.textContent!, /\/work\/model/);
      const cancel = dialog.querySelector<HTMLButtonElement>('footer button')!;
      assert.equal(cancel.type, 'button');
      await act(async () => cancel.click());
      assert.equal(env.host.querySelector('dialog'), null);
      assert.equal(env.host.querySelector('#opened')?.textContent, 'Schedule');
    }
    assert.deepEqual(writes.filter(path => /\/(forget|clear)$/.test(path)), []);
  } finally {
    globalThis.fetch = original;
    await act(async () => root.unmount());
    env.restore();
  }
});

test('opening a conversation keeps setup hidden, aborts stale requests and retries the chosen thread', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { VersionA } = await import('../src/VersionA.js');
  const root = createRoot(env.host);
  const original = globalThis.fetch;
  const threads = ['one', 'two'].map(id => ({ id, project_id: 'p', study_id: null, title: 'Thread ' + id, archived: false, responding: false }));
  const requests: string[] = [];
  let cancelled = false;
  globalThis.fetch = async (path, options) => {
    const url = String(path);
    requests.push(url);
    if (url === '/api/projects') return Response.json({ launch: 'p', projects: [{ id: 'p', root: '/work/model', online: true }] });
    if (url.endsWith('/overview')) return Response.json({ project_id: 'p', initialized: true, studies: [], threads });
    if (url.endsWith('/threads/one')) return new Promise<Response>((_, reject) => {
      options?.signal?.addEventListener('abort', () => { cancelled = true; reject(new Error('aborted')); });
    });
    if (url.endsWith('/threads/two') && requests.filter(p => p === url).length === 1) {
      return Response.json({ error: 'offline' }, { status: 503 });
    }
    return Response.json(threads[1]);
  };
  try {
    await act(async () => root.render(<VersionA render={({ thread }) => <span id="opened">{thread.title}</span>}/>));
    assert.match(env.host.querySelector('.thread-opening')!.textContent!, /Thread one/);
    assert.equal(env.host.querySelector('.onboarding-checklist'), null);
    await act(async () => env.host.querySelector<HTMLButtonElement>('[title="Thread two"]')!.click());
    assert.equal(cancelled, true);
    assert.match(env.host.querySelector('.thread-opening')!.textContent!, /Thread two/);
    assert.ok(env.host.querySelector('.thread-opening [role=alert]'));
    await act(async () => env.host.querySelector<HTMLButtonElement>('.thread-opening button')!.click());
    assert.equal(env.host.querySelector('#opened')?.textContent, 'Thread two');
    const opened = env.host.querySelector('#opened');
    await act(async () => env.host.querySelector<HTMLButtonElement>('[title="Thread two"]')!.click());
    assert.equal(env.host.querySelector('#opened'), opened);
    assert.equal(requests.filter(p => p.endsWith('/threads/two')).length, 2);
    assert.equal(requests.includes('/api/providers'), false);
  } finally {
    globalThis.fetch = original;
    await act(async () => root.unmount());
    env.restore();
  }
});
