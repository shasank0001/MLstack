import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { AutoModeBar, type AutoModeBarProps } from '../src/components/AutoModeBar.js';

test('shared Auto Mode controls require an agent for Start only', async () => {
  const { window } = new JSDOM('<main></main>');
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  let starts = 0;
  let stops = 0;
  const props: AutoModeBarProps = {
    agentAvailable: false, busy: false, steeringDraft: '', autoMode: null, slotPool: null,
    study: { id: 'a', title: 'A', hypothesis: 'test', mode: 'autonomous', status: 'active' },
    readiness: {
      study_id: 'a', title: 'A', mode: 'autonomous', study_status: 'active', readiness: 'ready',
      ready_for_auto_mode: true, approved: true, can_start_auto_mode: true, checks: [], next_steps: [],
      summary: { pass: 1, fail: 0, warn: 0 }, configured_max_concurrent_runs: 1, effective_max_concurrent_runs: 1,
    },
    onStartAutoMode: async () => { starts++; }, onStopAutoMode: async () => { stops++; },
    onSteeringDraftChange() {}, onSteer: async () => true, onResume: async () => {}, onPause: async () => {},
  };
  const render = () => act(async () => root.render(<AutoModeBar {...props} />));
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
  try {
    await render();
    assert.equal(button('Start Auto Mode').disabled, true);
    button('Start Auto Mode').click();
    assert.equal(starts, 0);
    assert.equal(button('Pause study').disabled, false);
    props.agentAvailable = true;
    await render();
    button('Start Auto Mode').click();
    assert.equal(starts, 1);
    props.agentAvailable = false;
    props.autoMode = {
      study_id: 'a', state: 'running', running: true, paused: false, stopping: false, loop_active: true,
      adapter_name: 'test', started_at: null, finished_at: null, last_stopped_reason: null,
      last_error: null, turns_executed: 1,
    };
    await render();
    assert.match(host.textContent ?? '', /Study · active.*Coordinator · running/);
    await act(async () => button('Stop Auto Mode').click());
    assert.equal(stops, 1);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});
