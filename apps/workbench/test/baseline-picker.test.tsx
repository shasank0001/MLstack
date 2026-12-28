import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, useState } from 'react';
import { installDom } from './install-dom.js';

test('baseline search previews cross-study results and excludes protected and stale runs', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { BaselinePicker } = await import('../src/components/BaselinePicker.js');
  const root = createRoot(env.host);
  const original = globalThis.fetch;
  const study = { id: 's', title: 'Current', protocol_epoch: 2, baseline: null, active: false, coordinator: null, review: null };
  const run = { id: 'r', name: 'Warmup', study_id: 'other', metric: 'loss', final_value: 0, seed: 0, protocol_epoch: 2, split_role: 'validation' };
  let calls = 0;
  globalThis.fetch = async () => {
    if (++calls === 1) return Response.json({ error: 'offline' }, { status: 503 });
    return Response.json({ runs: [run, { ...run, id: 'old', protocol_epoch: 1 },
      { ...run, id: 'private', split_role: 'holdout' }, { ...run, id: 'secret', split_role: 'test' }] });
  };
  function Picker({ blocked }: { blocked?: 'unlock' | 'frozen' }) {
    const [id, select] = useState('');
    return <BaselinePicker study={{ ...study, baseline_blocked: blocked }} studies={[{ ...study, id: 'other', title: 'Previous' }]}
      projectUrl="/api/projects/p" value={id} onChange={select} busy={false}/>;
  }
  try {
    await act(async () => root.render(<Picker blocked="unlock"/>));
    assert.match(env.host.textContent!, /unlock/);
    await act(async () => root.render(<Picker blocked="frozen"/>));
    assert.match(env.host.textContent!, /frozen/);
    assert.equal(calls, 0);
    await act(async () => root.render(<Picker/>));
    assert.ok(env.host.querySelector('[role="alert"]'));
    await act(async () => env.host.querySelector('button')!.click());
    const select = env.host.querySelector('select')!;
    assert.deepEqual([...select.options].map(o => o.value), ['', 'r']);
    assert.match(env.host.textContent!, /2 protected · 1 from another epoch/);
    await act(async () => {
      select.value = 'r';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    assert.match(env.host.textContent!, /another study · Previous/);
    assert.match(env.host.textContent!, /loss = 0 · epoch 2 · seed 0/);
    const input = env.host.querySelector('input')!;
    const search = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await search('previous seed:0 epoch:2');
    assert.equal(select.disabled, false);
    assert.equal(select.value, '');
    await search('seed:0 epoch:1');
    assert.ok(select.disabled);
    assert.match(env.host.textContent!, /1 from another epoch/);
    await search('missing');
    assert.ok(select.disabled);
    await search('previous WARMUP 0');
    assert.equal(select.disabled, false);
    assert.equal(select.value, '');
  } finally {
    globalThis.fetch = original;
    await act(async () => root.unmount());
    env.restore();
  }
});
