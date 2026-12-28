import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { installDom } from './install-dom.js';
import { classifyAutoModeSseNotification } from '../src/notifications.js';

test('coordinator stops that require attention never look like successful completion', () => {
  for (const reason of ['adapter_stopped', 'interrupted_model', 'provider_capability_violation',
    'grant_expired', 'unreconciled_jobs', 'isolation_unavailable', 'wait_timeout', 'aborted']) {
    const notice = classifyAutoModeSseNotification({ event: { type: 'stopped', reason } });
    assert.notEqual(notice?.kind, 'ok', reason);
    assert.doesNotMatch(notice!.title, /finished/i);
  }
});

test('Auto Mode activity is scoped, newest first, and links only to known runs', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { AutoActivity } = await import('../src/components/AutoActivity.js');
  const root = createRoot(env.host);
  const selected: string[] = [];
  const events = [
    { type: 'auto_mode.attempt', payload: { phase: 'backoff', retry_count: 1, retry_limit: 2 } },
    { type: 'auto_mode.job_dispatched', payload: { run_id: 'r' } },
    { type: 'auto_mode.job_dispatched', payload: { run_id: 'other' } },
    { type: 'auto_mode.proposal_rejected', payload: { error: 'Missing seed' } },
    { type: 'auto_mode.proposal_rejected', payload: { error: 'wrong project' }, aggregate_id: 's2' },
  ].map((e, seq) => ({ seq, aggregate_id: 's1', ...e }));
  try {
    await act(async () => root.render(<AutoActivity studyId="s1" load={async () => ({ events })}
      runs={[{ id: 'r', study_id: 's1', name: 'Baseline' }]} onInspect={id => selected.push(id)} autoMode={null} />));
    const text = env.host.textContent!;
    assert.doesNotMatch(text, /wrong project/);
    assert.match(text, /Missing seed.*Baseline.*Retry 1 of 2/);
    await act(async () => env.host.querySelector<HTMLButtonElement>('li button')!.click());
    assert.deepEqual(selected, ['r']);
    await act(async () => env.host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    assert.doesNotMatch(env.host.textContent!, /Baseline/);
    assert.match(env.host.textContent!, /Missing seed/);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('AutoActivity renders live search guidance, Pareto links, dead branches, and stagnation threshold', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { AutoActivity } = await import('../src/components/AutoActivity.js');
  const root = createRoot(env.host);
  const inspected: string[] = [];
  try {
    await act(async () => root.render(<AutoActivity
      studyId="s1"
      load={async () => ({ events: [] })}
      runs={[{ id: 'r-pareto', study_id: 's1', name: 'cosine-lr' }]}
      onInspect={id => inspected.push(id)}
      autoMode={{
        study_id: 's1', state: 'running', running: true, paused: false, stopping: false, loop_active: true,
        adapter_name: 'mock', started_at: null, finished_at: null, last_stopped_reason: null, last_error: null,
        turns_executed: 2, search_strategy: 'default', max_stagnation: 4,
        search_guidance: {
          stagnation_count: 2,
          pareto_frontier: [{ run_id: 'r-pareto', name: 'cosine-lr', metric: 'val_acc', value: 0.9125, wall_time_sec: 120, diff_lines: 8 }],
          dead_branches: [{ parent_run_id: 'r-dead', failed_or_regressed_children: 3 }],
          eval_peeks_warning: 'Holdout evaluated 2 times.',
          duplicate_digest_warning: null,
        },
      }}
    />));
    const text = env.host.textContent!;
    assert.match(text, /Stagnation: 2 \/ 4/);
    assert.match(text, /Dead branches: 1/);
    assert.match(text, /Strategy: default/);
    assert.match(text, /Holdout evaluated 2 times\./);
    const paretoBtn = [...env.host.querySelectorAll('button')].find(b => b.textContent?.includes('cosine-lr'));
    assert.ok(paretoBtn);
    await act(async () => paretoBtn.click());
    assert.deepEqual(inspected, ['r-pareto']);
    await act(async () => root.render(<AutoActivity studyId="s1" load={async () => ({ events: [] })}
      runs={[]} onInspect={() => {}} autoMode={{
        study_id: 's1', state: 'stopped', running: false, paused: false, stopping: false, loop_active: false,
        adapter_name: 'mock', started_at: null, finished_at: null, last_stopped_reason: 'stagnation_limit_reached',
        last_error: null, turns_executed: 0, search_strategy: 'disabled', max_stagnation: 2, stagnation_count: 2,
        search_guidance: { stagnation_count: 0, pareto_frontier: [], dead_branches: [],
          eval_peeks_warning: null, duplicate_digest_warning: null },
      }} />));
    assert.match(env.host.querySelector('.search-guidance-strip .badge-warn')!.textContent!, /Stagnation: 2 \/ 2/);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('activity filters match projected fields and exact event numbers across refresh and retry', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { AutoActivity } = await import('../src/components/AutoActivity.js');
  const root = createRoot(env.host);
  let reads = 0;
  const events = Array.from({ length: 12 }, (_, index) => ({
    aggregate_id: 'study', seq: index + 1, type: 'auto_mode.job_dispatched',
    payload: { run_id: 'r' + index, worktree_dir: 'private-keyword' },
  }));
  const load = async () => {
    if (++reads === 2) throw new Error('offline');
    return { events };
  };
  try {
    await act(async () => root.render(<AutoActivity studyId="study" load={load}
      runs={[{ id: 'r0', study_id: 'study', name: 'Warmup' }]} onInspect={() => {}} autoMode={null}/>));
    const field = env.host.querySelector<HTMLInputElement>('[type=search]')!;
    const search = async (query: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, query);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const click = async (label: string) => act(async () => {
      [...env.host.querySelectorAll('button')].find(button => button.textContent?.trim() === label)!.click();
    });
    assert.equal(env.host.querySelectorAll('li').length, 5);
    await click('Show all 12');
    assert.equal(env.host.querySelectorAll('li').length, 12);
    await search('#1');
    assert.equal(env.host.querySelectorAll('li').length, 1);
    await search('WARMUP dispatched');
    assert.match(env.host.querySelector('li')!.textContent!, /Warmup/);
    assert.equal(reads, 1);
    await click('Refresh');
    assert.ok(env.host.querySelector('[role=alert]'));
    assert.equal(env.host.querySelectorAll('li').length, 1);
    await click('Retry');
    assert.equal(env.host.querySelector('[role=alert]'), null);
    assert.equal(field.value, 'WARMUP dispatched');
    await search('private-keyword');
    assert.equal(env.host.querySelectorAll('li').length, 0);
    await click('Clear filters');
    assert.equal(env.host.querySelectorAll('li').length, 5);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
