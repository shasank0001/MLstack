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
    await act(async () => env.host.querySelector<HTMLInputElement>('input')!.click());
    assert.doesNotMatch(env.host.textContent!, /Baseline/);
    assert.match(env.host.textContent!, /Missing seed/);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
