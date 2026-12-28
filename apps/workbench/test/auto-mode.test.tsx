import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { AutoModeBar, type AutoModeBarProps } from '../src/components/AutoModeBar.js';

test('shared Auto Mode controls require an agent for Start only', async () => {
  const { window } = new JSDOM('<main></main>', { url: 'http://localhost' });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  let starts = 0;
  let stops = 0;
  let submitted: unknown;
  let saved: Partial<NonNullable<AutoModeBarProps['studyAgentConfig']>> = {};
  const props: AutoModeBarProps = {
    onStudyAgentConfigChange: patch => { saved = patch; },
    agentAvailable: false, busy: false, steeringDraft: '', autoMode: null, slotPool: null,
    study: { id: 'a', title: 'A', hypothesis: 'test', mode: 'autonomous', status: 'active' },
    readiness: {
      study_id: 'a', title: 'A', mode: 'autonomous', study_status: 'active', readiness: 'ready',
      ready_for_auto_mode: true, approved: true, can_start_auto_mode: true, checks: [], next_steps: [],
      summary: { pass: 1, fail: 0, warn: 0 }, configured_max_concurrent_runs: 1, effective_max_concurrent_runs: 1,
    },
    onStartAutoMode: async limits => { starts++; submitted = limits; }, onStopAutoMode: async () => { stops++; },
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
    const ready = props.readiness!;
    props.readiness = { ...ready, can_start_auto_mode: false, checks: [
      { id: 'data', label: 'Dataset', status: 'fail', message: 'Missing', remediation: 'Check the data path.' },
    ] };
    props.temporary = true;
    props.busy = true;
    let settingsOpened = false;
    props.onOpenProviders = () => { settingsOpened = true; };
    await render();
    const reasons = document.getElementById(button('Start Auto Mode').getAttribute('aria-describedby')!)!;
    assert.match(reasons.textContent!, /temporary session/);
    assert.match(reasons.textContent!, /current operation/);
    assert.match(reasons.textContent!, /provider setup/);
    assert.match(reasons.textContent!, /Check the data path/);
    button('Start Auto Mode').click();
    button('Provider settings').click();
    assert.equal(settingsOpened, true);
    assert.equal(starts, 0);
    props.readiness = ready;
    props.busy = false;
    props.temporary = false;
    props.agentAvailable = true;
    await render();
    button('Start Auto Mode').click();
    assert.equal(starts, 1);
    assert.deepEqual(submitted, { maxTurns: 10, maxTransientRetries: 2, turnTimeoutSec: 120, waitOnPause: true });
    const edit = (label: string, value: string) => act(async () => {
      const field = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
      const proto = field.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
      field.dispatchEvent(new window.Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    });
    await edit('Turn limit', '201');
    assert.equal(button('Start Auto Mode').disabled, true);
    button('Edit limits').click();
    assert.equal(document.activeElement, host.querySelector('[aria-label="Turn limit"]'));
    await edit('Turn limit', '5');
    assert.equal(host.querySelector('.start-blockers'), null);
    await edit('Transient retries', '0');
    await edit('Turn timeout in seconds', '240');
    await edit('When paused', 'stop');
    await act(async () => button('Save study defaults').click());
    button('Start Auto Mode').click();
    assert.deepEqual(submitted, { maxTurns: 5, maxTransientRetries: 0, turnTimeoutSec: 240, waitOnPause: false });
    props.projectId = 'other';
    await render();
    assert.equal(host.querySelector<HTMLInputElement>('[aria-label="Turn limit"]')!.value, '10');
    assert.deepEqual(saved.limits, submitted);
    props.projectId = undefined;
    props.studyAgentConfig = { provider: null, model: null, effort: null, ...saved };
    await render();
    assert.equal(host.querySelector<HTMLInputElement>('[aria-label="Turn limit"]')!.value, '5');
    props.agentAvailable = false;
    props.autoMode = {
      study_id: 'a', state: 'running', running: true, paused: false, stopping: false, loop_active: true,
      adapter_name: 'test', started_at: null, finished_at: null, last_stopped_reason: null,
      last_error: null, turns_executed: 1,
      progress: { phase: 'model', turns_started: 3, turn_limit: 5, retry_count: 0, retry_limit: 0 },
    };
    await render();
    assert.match(host.textContent ?? '', /Study · active.*Coordinator · running/);
    assert.equal(host.querySelector<HTMLProgressElement>('progress[aria-label="Agent turns started"]')!.value, 3);
    assert.equal(host.querySelector('[aria-label="Turn limit"]'), null);
    await act(async () => button('Stop Auto Mode').click());
    assert.equal(stops, 1);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});

test('Auto Mode configures search guidance, stagnation early-stop, and quick steering templates', async () => {
  const { window } = new JSDOM('<main></main>', { url: 'http://localhost' });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  let submitted: unknown;
  let draft = '';
  const props: AutoModeBarProps = {
    agentAvailable: true, busy: false, steeringDraft: '', autoMode: null, slotPool: null,
    study: { id: 'a', title: 'A', hypothesis: 'test', mode: 'autonomous', status: 'active' },
    readiness: {
      study_id: 'a', title: 'A', mode: 'autonomous', study_status: 'active', readiness: 'ready',
      ready_for_auto_mode: true, approved: true, can_start_auto_mode: true, checks: [], next_steps: [],
      summary: { pass: 1, fail: 0, warn: 0 }, configured_max_concurrent_runs: 1, effective_max_concurrent_runs: 1,
    },
    onStartAutoMode: async limits => { submitted = limits; }, onStopAutoMode: async () => {},
    onSteeringDraftChange: next => { draft = next; }, onSteer: async () => true, onResume: async () => {}, onPause: async () => {},
  };
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!;
  const edit = (label: string, value: string) => act(async () => {
    const field = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    const proto = field.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
    field.dispatchEvent(new window.Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
  try {
    await act(async () => root.render(<AutoModeBar {...props} />));
    await edit('Stop after stagnation', '51');
    assert.equal(button('Start Auto Mode').disabled, true);
    await edit('Stop after stagnation', '4');
    await edit('Search guidance', 'none');
    await act(async () => button('Start Auto Mode').click());
    assert.deepEqual(submitted, {
      maxTurns: 10, maxTransientRetries: 2, turnTimeoutSec: 120, waitOnPause: true,
      searchStrategy: 'none', maxStagnation: 4,
    });
    const templateBtn = [...host.querySelectorAll('.steering-templates button')][0] as HTMLButtonElement | undefined;
    assert.ok(templateBtn);
    await act(async () => templateBtn.click());
    assert.match(draft, /learning rate/i);

    // L2: Selecting a template when a note already exists appends rather than overwriting
    props.steeringDraft = 'Keep batch size 64.';
    await act(async () => root.render(<AutoModeBar {...props} />));
    const secondTemplateBtn = [...host.querySelectorAll('.steering-templates button')][1] as HTMLButtonElement | undefined;
    assert.ok(secondTemplateBtn);
    await act(async () => secondTemplateBtn.click());
    assert.match(draft, /^Keep batch size 64\. /);
    assert.match(draft, /regularization|overfitting/i);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});
