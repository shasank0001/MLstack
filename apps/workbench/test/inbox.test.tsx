import { test } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { installDom } from './install-dom.js';
import type { Activity } from '../src/workspace-tools.js';

test('Inbox separates current reviews and historical alerts, scopes duplicate IDs and keeps unavailable events inert', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { WorkspaceTools } = await import('../src/components/WorkspaceTools.js');
  const root = createRoot(env.host);
  const noop = () => {};
  let cleared = false;
  const visited: string[] = [];
  const events = (['danger', 'info', 'warn'] as const).map((kind, index): Activity => ({
    kind, projectId: ['b', 'a', 'gone'][index]!, studyId: 'shared', id: String(index), dedupeKey: 'job',
    title: ['Worker failed', 'Job exited', 'Study paused'][index]!, body: 'report', timestamp: '2026-12-28T12:00:00Z',
  }));
  try {
    await act(async () => root.render(<WorkspaceTools tool="Inbox" container={env.host} close={noop}
      theme="dark" setTheme={noop} notifications={false} toggleNotifications={noop} recover={false} toggleRecovery={noop}
      providers={{ providers: [], defaultProvider: '', acpMode: 'mock', onVerifyProvider: async () => {} }}
      events={events} clearEvents={() => { cleared = true; }}
      projects={['a', 'b'].map(id => ({ id, name: 'project-' + id, studies: [{
        id: 'shared', title: 'Study ' + id, active: true, coordinator: null, review: id === 'b' ? 'Review proposal' : null, baseline: null,
      }] }))}
      openStudy={(project, study) => visited.push(project + '/' + study)} />));
    const button = (label: string) => [...env.host.querySelectorAll('button')].find(b => b.textContent?.includes(label))!;
    assert.match(env.host.querySelector('.inbox-row')!.textContent!, /Study b/);
    assert.ok(button('Warnings and errors'));
    await act(async () => button('Warnings and errors').click());
    assert.ok(!button('Job exited'));
    assert.ok(button('Study paused').disabled);
    await act(async () => button('Worker failed').click());
    assert.deepEqual(visited, ['b/shared']);
    assert.ok(button('Study a'), 'activity filter does not hide current studies');
    await act(async () => button('Clear activity').click());
    assert.equal(cleared, false);
    await act(async () => button('Clear all 3 alerts').click());
    assert.equal(cleared, true);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
