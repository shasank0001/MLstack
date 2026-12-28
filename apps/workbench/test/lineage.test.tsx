import { test } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { installDom } from './install-dom.js';
import type { RunTreeNode } from '../src/types.js';

function run(id: string, children: RunTreeNode[] = [], flags: string[] = []): RunTreeNode {
  return { id, name: id + ' model', metric: 'loss', status: 'completed', final_value: 0,
    parent_run_id: null, protocol_epoch: 1, diagnostics_flags: flags, children };
}

test('lineage filters retain ancestors and restore collapsed branches without changing run selection', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { ChartsAndTree } = await import('../src/components/ChartsAndTree.js');
  const root = createRoot(env.host);
  const selected: string[] = [];
  const render = async () => act(async () => root.render(<ChartsAndTree
    tree={[run('base', [run('warmup', [run('cosine', [], ['nan_spike'])]), run('plain', [], ['loss_decreasing'])])]}
    reportData={null} selectedRunId="base" onSelectRun={id => selected.push(id)}/>));
  try {
    await render();
    const rows = () => [...env.host.querySelectorAll<HTMLButtonElement>('.tree-row')];
    const button = (label: string) => env.host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    assert.equal(rows().length, 4);
    assert.ok(button('Collapse warmup model'));
    await act(async () => button('Collapse warmup model').click());
    await render();
    assert.equal(rows().length, 3);
    const input = env.host.querySelector<HTMLInputElement>('input[aria-label="Search lineage"]')!;
    const search = async (query: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await search('nan_spike');
    assert.deepEqual(rows().map(row => row.querySelector('strong')?.textContent), ['base model', 'warmup model', 'cosine model']);
    assert.match(env.host.textContent!, /1 match/);
    assert.match(rows()[2]!.textContent!, /loss=0/);
    await search('unknown');
    assert.match(env.host.textContent!, /No matching runs/);
    await search('');
    assert.equal(rows().length, 3);
    await act(async () => button('Show flagged runs only').click());
    assert.doesNotMatch(env.host.textContent!, /plain model/);
    assert.equal(rows().length, 3);
    assert.deepEqual(selected, []);
    await act(async () => rows()[2]!.click());
    assert.deepEqual(selected, ['cosine']);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
