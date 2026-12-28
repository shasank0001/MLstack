import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { installDom } from './install-dom.js';

test('log search spans streams, wraps, preserves the query on refresh and resets for another run', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { RunEvidence } = await import('../src/components/RunEvidence.js');
  const root = createRoot(env.host);
  const render = async (runId: string, loading = false, owner = runId) => act(async () => {
    root.render(<RunEvidence runId={runId} tab="logs" metrics={null} onTabChange={() => {}} onRefresh={() => {}}
      evidence={{ loading, logsError: null, diffError: null, diff: null, logs: {
        run_id: owner, stdout: { text: 'before\nLOSS[1] = 2 <img>\n', truncated: true },
        stderr: { text: 'loss[1] = 0' }, supervisor: { text: '', error: 'denied' },
      } }}/>);
  });
  try {
    await render('a');
    const search = env.host.querySelector<HTMLInputElement>('[aria-label="Search log tails"]')!;
    assert.ok(search);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'loss[1]');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(env.host.querySelectorAll('mark').length, 2);
    assert.equal(env.host.querySelector('img'), null);
    assert.match(env.host.textContent!, /truncated/);
    assert.match(env.host.textContent!, /denied/);
    const enter = async () => act(async () => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await enter();
    assert.match(env.host.textContent!, /2 of 2/);
    await enter();
    assert.match(env.host.textContent!, /1 of 2/);
    await render('a', true);
    assert.equal(env.host.querySelector('input'), search);
    await render('a');
    assert.equal(search.value, 'loss[1]');
    await render('b', true, 'a');
    assert.doesNotMatch(env.host.textContent!, /LOSS/);
    await render('b');
    assert.equal(env.host.querySelector<HTMLInputElement>('input')!.value, '');
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
