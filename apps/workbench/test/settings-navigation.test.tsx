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
