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
    const output = env.host.querySelector<HTMLElement>('.log-streams')!;
    output.focus();
    const find = (shiftKey: boolean) => output.dispatchEvent(new KeyboardEvent('keydown',
      { key: 'f', ctrlKey: true, shiftKey, bubbles: true, cancelable: true }));
    assert.equal(find(true), true);
    assert.equal(document.activeElement, output);
    assert.equal(find(false), false);
    assert.equal(document.activeElement, search);
    assert.equal(search.selectionEnd, search.value.length);
    assert.equal(env.host.querySelectorAll('mark').length, 2);
    assert.equal(env.host.querySelector('img'), null);
    assert.match(env.host.textContent!, /truncated/);
    assert.match(env.host.textContent!, /denied/);
    const filter = [...env.host.querySelectorAll('button')].find(button => button.textContent === 'Matches only')!;
    await act(async () => filter.click());
    assert.doesNotMatch(env.host.textContent!, /before/);
    assert.match(env.host.textContent!, /denied/);
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { copied = text; } } });
    await act(async () => env.host.querySelector<HTMLButtonElement>('[aria-label="Copy stdout matches"]')!.click());
    assert.equal(copied, 'LOSS[1] = 2 <img>\n');
    const copyStatus = () => env.host.querySelector('[data-stream="stdout"] [role="status"]')?.textContent;
    assert.equal(copyStatus(), 'Copied');
    const changeQuery = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, value);
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await changeQuery('before');
    assert.equal(copyStatus(), '');
    navigator.clipboard.writeText = async () => { throw new Error('Denied'); };
    await act(async () => env.host.querySelector<HTMLButtonElement>('[aria-label="Copy stdout matches"]')!.click());
    assert.equal(copyStatus(), 'Select and copy manually');
    await changeQuery('loss[1]');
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
    assert.equal(filter.getAttribute('aria-pressed'), 'true');
    await act(async () => filter.click());
    assert.match(env.host.textContent!, /before/);
    assert.ok(env.host.querySelector('[aria-label="Copy stdout tail"]'));
    await render('b', true, 'a');
    assert.doesNotMatch(env.host.textContent!, /LOSS/);
    await render('b');
    assert.equal(env.host.querySelector<HTMLInputElement>('input')!.value, '');
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('following output uses visible live updates and stops on search, scrollback or terminal state', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { RunLogs } = await import('../src/components/RunLogs.js');
  const root = createRoot(env.host);
  let refreshes = 0;
  const logs = { run_id: 'a', status: 'active', stdout: { text: 'step 1' }, stderr: { text: '' } };
  const render = async (snapshot: { live: boolean } | null, loading = false, suspended = false) => act(async () => {
    root.render(<RunLogs logs={logs} suspended={suspended} loading={loading} liveSnapshot={snapshot} onRefresh={() => { refreshes++; }}/>);
  });
  try {
    const first = { live: true };
    await render(first);
    const follow = () => env.host.querySelector<HTMLButtonElement>('[aria-label="Follow stdout"]')!;
    assert.ok(follow());
    assert.equal(refreshes, 0);
    await act(async () => follow().click());
    assert.equal(follow().getAttribute('aria-pressed'), 'true');
    await render({ live: true }, false, true);
    assert.equal(refreshes, 0);
    await render(first);
    assert.equal(follow().getAttribute('aria-pressed'), 'true');
    assert.equal(refreshes, 0);
    await render({ live: true });
    assert.equal(refreshes, 1);
    const busy = { live: true };
    await render(busy, true);
    await render(busy);
    assert.equal(refreshes, 1, 'no overlapping or queued duplicate reads');
    const output = env.host.querySelector<HTMLElement>('.log-streams')!;
    await act(async () => output.dispatchEvent(new env.dom.window.WheelEvent('wheel', { deltaY: -40, bubbles: true })));
    await render({ live: true });
    assert.equal(refreshes, 1);
    await act(async () => follow().click());
    const input = env.host.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'step');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await render({ live: true });
    assert.equal(refreshes, 1);
    await act(async () => follow().click());
    assert.equal(follow().getAttribute('aria-pressed'), 'true');
    await render(null);
    assert.equal(follow(), null);
    let scrollWrites = 0;
    Object.defineProperty(output, 'scrollTop', { get: () => 0, set: () => { scrollWrites++; } });
    await act(async () => env.host.querySelector<HTMLButtonElement>('.log-tools .seg-btn')!.click());
    assert.equal(scrollWrites, 0, 'wrap after completion must preserve scrollback');
    await render({ live: true });
    assert.equal(follow().getAttribute('aria-pressed'), 'false');
    assert.equal(refreshes, 1);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
