import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { installDom } from './install-dom.js';
import type { AutoModeBarProps } from '../src/components/AutoModeBar.js';

test('Auto Mode reviews the saved attempt separately from unsaved settings and dismisses stale reviews', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { AutoModeBar } = await import('../src/components/AutoModeBar.js');
  const root = createRoot(env.host);
  const decisions: string[] = [];
  const props: AutoModeBarProps = {
    projectId: 'p', projectRoot: '/tmp/study', study: { id: 's', title: 'A', mode: 'autonomous', status: 'active', hypothesis: 'H' },
    agentAvailable: true, busy: false, steeringDraft: '', slotPool: null,
    readiness: {
      study_id: 's', title: 'A', mode: 'autonomous', study_status: 'active', readiness: 'ready', approved: true,
      ready_for_auto_mode: true, can_start_auto_mode: true, checks: [], next_steps: [],
      summary: { pass: 1, fail: 0, warn: 0 }, configured_max_concurrent_runs: 1, effective_max_concurrent_runs: 1,
    },
    autoMode: {
      study_id: 's', state: 'idle', running: false, paused: false, stopping: false, loop_active: false,
      adapter_name: null, started_at: null, finished_at: null, last_stopped_reason: null, last_error: null, turns_executed: 0,
      progress: { phase: 'dispatch', turn_limit: 7, turns_started: 4, retry_limit: 2, retry_count: 1 },
      recovery_summary: {
        state: 'interrupted', attempt_id: 'attempt-a', updated_at: new Date().toISOString(), new_attempt_blocked: true,
        issue_count: 1, issues: [{ kind: 'prepared', run_id: 'run-a' }],
        review: { revision: 'rev-1', provider: 'mock', model: 'original', effort: 'high',
          pending_count: 1, pending_run_ids: ['run-a'], wait_on_pause: false, turn_timeout_sec: 60 },
      },
    },
    onRecoverAutoMode: async (id, rev) => { decisions.push(id + '/' + rev); },
    onStartAutoMode: async () => { decisions.push('fresh'); },
    onInspectRun: id => decisions.push(id),
    onStopAutoMode: async () => {}, onSteeringDraftChange() {}, onSteer: async () => true,
    onPause: async () => {}, onResume: async () => {},
  };
  const render = () => act(async () => root.render(<AutoModeBar {...props} />));
  const button = (name: string) => [...env.host.querySelectorAll('button')].find(b => b.textContent === name);
  const click = (name: string) => act(async () => {
    const target = button(name);
    assert.ok(target && !target.disabled, name);
    target.click();
  });
  try {
    await render();
    assert.equal(button('Start new attempt')?.disabled, true);
    await click('run-a');
    await click('Review recovery');
    const text = env.host.querySelector('[role="dialog"]')!.textContent!;
    assert.match(text, /original/);
    assert.match(text, /3 turns remaining/);
    assert.match(text, /60 seconds/);
    assert.match(text, /run-a/);
    const recovery = props.autoMode!.recovery_summary!;
    recovery.review!.revision = 'rev-2';
    await render();
    assert.equal(env.host.querySelector('[role="dialog"]'), null);
    assert.deepEqual(decisions, ['run-a']);
    await click('Review recovery');
    await click('Recover attempt');
    assert.deepEqual(decisions, ['run-a', 'attempt-a/rev-2']);
    recovery.issues = [];
    recovery.issue_count = 0;
    recovery.new_attempt_blocked = false;
    recovery.review!.pending_count = 0;
    recovery.review!.pending_run_ids = [];
    props.autoMode!.progress!.phase = 'model';
    await render();
    await click('Review recovery');
    assert.match(env.host.querySelector('[role="dialog"]')!.textContent!, /will not repeat/i);
    await click('Cancel');
    await click('Start new attempt');
    await click('Cancel');
    assert.equal(decisions.length, 2);
    await click('Start new attempt');
    await click('Start fresh');
    assert.equal(decisions.at(-1), 'fresh');
    props.onRecoverAutoMode = undefined;
    await render();
    assert.equal(button('Review recovery'), undefined);

    recovery.issue_count = 1;
    recovery.issues = [{ kind: 'finalization', run_id: 'run-b' }];
    await render();
    assert.match(env.host.textContent!, /mlctl reconcile/);
    assert.equal(button('Review reconciliation'), undefined);
    props.onReconcile = async ids => { decisions.push(ids.join(',')); };
    await render();
    await click('Review reconciliation');
    assert.match(env.host.querySelector('[role="dialog"]')!.textContent!, /all studies/);
    await click('Cancel');
    assert.equal(decisions.at(-1), 'fresh');
    await click('Review reconciliation');
    recovery.issues = [{ kind: 'stalled', run_id: 'run-b' }];
    await render();
    assert.equal(env.host.querySelector('[role="dialog"]'), null);
    assert.equal(button('Review reconciliation'), undefined);
    recovery.issues.push({ kind: 'finalization', run_id: 'run-c' });
    recovery.issue_count = 2;
    await render();
    await click('Review reconciliation');
    await click('Reconcile project');
    assert.equal(decisions.at(-1), 'run-c');
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
