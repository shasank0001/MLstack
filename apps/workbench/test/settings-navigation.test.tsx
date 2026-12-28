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
