import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { installDom } from './install-dom.js';
import { createEmptyComparisonState, createEmptyRunDetailState } from '../src/state.js';
import type { RunListItem } from '../src/types.js';

test('run browser finds exact seeds, restores hidden selections and navigates without activating cancel', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { ExperimentInspector } = await import('../src/components/ExperimentInspector.js');
  const root = createRoot(env.host);
  const runs = [10, 1, 2].map((seed): RunListItem => ({
    id: 'r' + seed, name: 'Trial seed ' + seed, seed, study_id: 'study', parent_run_id: seed === 10 ? 'r1' : null,
    status: seed === 2 ? 'running' : 'completed', protocol_epoch: 1, metric: 'loss',
    final_value: seed, final_metric: null, worktree_branch: null, diff_stats: null, ingestion: 'complete',
  }));
  const noop = () => {};
  const changes: string[] = [];
  const inspected: string[] = [];
  const render = async (adopted = false) => act(async () => root.render(<ExperimentInspector
    studyId="study" runs={[...runs]} selectedRunId="r10" baselineRunId={null} recommendedRunId={null}
    runDetailState={createEmptyRunDetailState()} comparisonState={createEmptyComparisonState()}
    adoptedBaseline={adopted ? { ...runs[0]!, id: 'external', name: 'Adopted reference' } : null}
    compareBaselineId={adopted ? 'external' : 'r1'} compareCandidateId="r2" compareAggregation="final" onCancelRun={async () => {}}
    onSelectRun={id => inspected.push(id)} onRefreshRun={noop} onCompareBaselineChange={id => changes.push('base:' + id)}
    onCompareCandidateChange={id => changes.push('candidate:' + id)} onCompareAggregationChange={noop} onRunCompare={noop}
  />));
  try {
    await render();
    const browser = env.host.querySelector('.run-browser')!;
    const click = async (label: string) => act(async () => {
      const button = [...env.host.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
      assert.ok(button, label);
      button.click();
    });
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (value: string) => { copied = value; },
    } });
    await act(async () => env.host.querySelector<HTMLButtonElement>('[aria-label="Copy run ID"]')!.click());
    assert.equal(copied, 'r10');
    await act(async () => env.host.querySelector<HTMLButtonElement>('.run-parent')!.click());
    assert.deepEqual(inspected, ['r1']);
    await click('Back to runs');
    assert.equal(document.activeElement, browser.querySelector('[aria-current=true]'));
    await click('Choose runs to compare');
    assert.equal(env.host.querySelector('[aria-label="Search comparison runs"]'), document.activeElement);
    await click('Swap runs');
    assert.deepEqual(changes, ['base:r2', 'candidate:r1']);
    const rows = () => [...browser.querySelectorAll<HTMLButtonElement>('.run-list-row')];
    const input = browser.querySelector('input')!;
    const type = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const comparison = env.host.querySelector<HTMLInputElement>('[aria-label="Search comparison runs"]')!;
    const baseline = env.host.querySelector<HTMLSelectElement>('[aria-label="Comparison baseline run"]')!;
    const candidate = env.host.querySelector<HTMLSelectElement>('[aria-label="Comparison candidate run"]')!;
    const narrow = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(comparison, value);
      comparison.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await narrow('seed:1 epoch:1');
    assert.deepEqual([...baseline.options].map(option => option.value), ['', 'r1']);
    assert.equal(candidate.value, 'r2');
    assert.match(candidate.selectedOptions[0]!.textContent!, /outside search/);
    await narrow('epoch:10');
    assert.equal(baseline.value, 'r1');
    assert.equal(candidate.value, 'r2');
    assert.equal(rows().length, 3);
    assert.deepEqual(changes, ['base:r2', 'candidate:r1']);
    await act(async () => {
      comparison.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    assert.equal(comparison.value, '');
    assert.ok(comparison.closest('details')?.open);
    assert.equal(candidate.options.length, 4);
    await type('loss seed:1');
    assert.equal(rows().length, 1);
    assert.match(rows()[0]!.textContent!, /Trial seed 1\D/);
    assert.match(browser.textContent!, /Selected run hidden/);
    await type('missing');
    assert.match(browser.textContent!, /No matching runs/);
    await act(async () => browser.querySelector<HTMLButtonElement>('[aria-label="Clear run filters"]')!.click());
    assert.equal(rows().length, 3);
    const sort = browser.querySelector<HTMLSelectElement>('[aria-label="Sort runs"]')!;
    await act(async () => {
      sort.value = 'seed';
      sort.dispatchEvent(new Event('change', { bubbles: true }));
    });
    assert.deepEqual(rows().map(row => row.querySelector('strong')!.textContent), ['Trial seed 1', 'Trial seed 2', 'Trial seed 10']);
    const down = () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    input.focus();
    down(); down(); down();
    assert.equal(document.activeElement, rows()[2]);
    await act(async () => browser.querySelector<HTMLButtonElement>('.seg-btn')!.click());
    assert.equal(rows().length, 4);
    await act(async () => rows()[0]!.click());
    await render();
    assert.equal(rows().length, 1, 'polling preserves a manually collapsed group');
    assert.match(rows()[0]!.textContent!, /2 of 3 measured/);
    assert.match(rows()[0]!.textContent!, /loss=5.5/);
    runs.push(
      { ...runs[0]!, id: 'different', name: 'Trial seed 7', seed: 7, split_digest: 'other' },
      { ...runs[0]!, id: 'protected', name: 'Trial seed 8', seed: 8, split_role: 'holdout', final_value: 987 },
      { ...runs[0]!, id: 'eval', name: 'Trial seed 9', seed: 9, job_kind: 'eval' },
    );
    await render();
    assert.equal(rows().length, 4, 'split digest, role and job kind distinguish otherwise identical rows');
    assert.match(browser.textContent!, /Protected holdout/);
    assert.doesNotMatch(browser.textContent!, /987/);
    assert.match(browser.querySelector('.replicate-group-row')!.textContent!, /loss=5.5/);
    await render(true);
    assert.equal(baseline.value, 'external');
    assert.doesNotMatch(browser.textContent!, /Adopted reference/);
    await click('Swap runs');
    assert.deepEqual(changes.slice(-2), ['base:r2', 'candidate:external']);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('overview filters the browser without reordering its highlights or leaking protected measurements', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { ExperimentInspector } = await import('../src/components/ExperimentInspector.js');
  const root = createRoot(env.host);
  const selected: string[] = [];
  const runs = ['failed', 'running', 'completed', 'completed'].map((status, i): RunListItem => ({
    id: 'r' + i, name: ['Warmup', 'Warmup live', 'Control', 'Warmup private'][i]!, seed: 10 - i,
    study_id: 'study', parent_run_id: null, status, protocol_epoch: 1, metric: 'loss',
    split_role: i === 3 ? 'test' : 'validation', final_value: i === 2 ? 0 : 9865,
    final_metric: null, worktree_branch: null, diff_stats: null, ingestion: 'complete',
  }));
  const noop = () => {};
  try {
    await act(async () => root.render(<ExperimentInspector inspectionRequest={{ target: "overview" }} studyId="study" runs={runs} selectedRunId={null}
      baselineRunId="r2" recommendedRunId="r3" runDetailState={createEmptyRunDetailState()}
      comparisonState={createEmptyComparisonState()} compareBaselineId="" compareCandidateId="" compareAggregation="final"
      onSelectRun={id => selected.push(id)} onRefreshRun={noop} onCompareBaselineChange={noop}
      onCompareCandidateChange={noop} onCompareAggregationChange={noop} onRunCompare={noop}/>));
    assert.equal(document.activeElement, env.host.querySelector(".run-inspection"));
    const overview = env.host.querySelector('.run-overview')!;
    assert.match(overview.textContent!, /loss = 0/);
    assert.match(overview.textContent!, /Protected test/);
    assert.doesNotMatch(overview.textContent!, /9865/);
    const click = async (text: string) => act(async () => {
      [...overview.querySelectorAll('button')].find(button => button.textContent?.startsWith(text))!.click();
    });
    const sort = env.host.querySelector<HTMLSelectElement>('[aria-label="Sort runs"]')!;
    await act(async () => {
      sort.value = 'seed';
      sort.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('Latest');
    assert.deepEqual(selected, ['r0']);
    await click('completed');
    assert.equal(env.host.querySelectorAll('.run-list-row').length, 2);
    const input = env.host.querySelector<HTMLInputElement>('.run-browser input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'warmup');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(env.host.querySelectorAll('.run-list-row').length, 1);
    await click('All statuses');
    assert.equal(env.host.querySelectorAll('.run-list-row').length, 3);
    assert.equal(input.value, 'warmup');
    assert.deepEqual(selected, ['r0']);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
