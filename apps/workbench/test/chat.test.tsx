import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import type { ChatPanelProps } from '../src/types.js';

test('assistant-ui renders scoped turns and routes composer, cancellation and retry through the host', async () => {
  const { window } = new JSDOM('<main></main>', { pretendToBeVisual: true });
  Object.assign(globalThis, {
    window, MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle, document: window.document, HTMLElement: window.HTMLElement, Node: window.Node,
    ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
    requestAnimationFrame: window.requestAnimationFrame, cancelAnimationFrame: window.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  window.HTMLElement.prototype.scrollTo = () => {};
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  const sent: string[] = [];
  let stopped = false;
  const props: ChatPanelProps = {
    available: true, acpMode: 'mock', acpDetail: 'Test', mode: 'discuss', onModeChange() {},
    messages: [], liveEvents: [], draft: 'hello', onDraftChange: text => { props.draft = text; },
    busy: false, onSend: async text => { sent.push(text); }, onCancel: async () => { stopped = true; },
  };
  const render = async () => act(async () => root.render(<AgentChat {...props} />));
  const click = async (label: string) => act(async () => {
    const button = [...host.querySelectorAll('button')].find(b => b.textContent === label);
    assert.ok(button, label);
    button.click();
  });
  try {
    await render();
    assert.match(host.textContent!, /Offline mock/);
    assert.match(host.querySelector('.compose-dock')?.textContent ?? "", /Simulated responses/);
    const input = host.querySelector('textarea')!;
    const enter = (shiftKey: boolean) => input.dispatchEvent(new window.KeyboardEvent('keydown', {
      key: 'Enter', shiftKey, bubbles: true, cancelable: true,
    }));
    const normalSend = props.onSend;
    props.draft = 'recover this';
    props.onSend = async () => false;
    await render();
    await act(async () => { enter(false); });
    await render();
    await click('Restore message');
    assert.equal(props.draft, 'recover this');
    await render();
    await act(async () => { enter(false); });
    await render();
    assert.match(host.textContent!, /Send interrupted/);
    props.onSend = normalSend;
    props.draft = 'hello';
    await render();
    assert.equal(enter(true), true);
    await act(async () => { assert.equal(enter(false), false); });
    assert.deepEqual(sent, ['hello']);
    assert.doesNotMatch(host.textContent!, /Send interrupted|Restore message/);
    assert.equal(props.draft, '');
    const timestamp = new Date().toISOString();
    props.messages = [{ id: 'u-1', mode: 'discuss', role: 'user', text: 'hello', timestamp }];
    props.turnId = '1';
    props.busy = true;
    props.liveEvents = [
      { type: 'tool_call', callId: 'inspect', name: 'read', timestamp },
      { type: 'tool_result', callId: 'inspect', timestamp },
      { type: 'permission', allowed: false, action: 'edit', timestamp },
      { type: 'message', text: 'Part', timestamp },
      { type: 'message', text: 'ial', timestamp },
    ];
    await render();
    assert.match(host.textContent!, /Partial/);
    props.liveEvents = [...props.liveEvents, { type: 'message', text: ' **result**', timestamp }];
    await render();
    assert.equal(host.querySelector('.answer-body strong')?.textContent, 'result');
    assert.match(host.textContent!, /read · Result received/);
    assert.match(host.textContent!, /Denied · edit/);
    props.liveEvents = [
      { type: 'message', text: 'First.', timestamp },
      { type: 'tool_call', callId: 'one', name: 'read', timestamp },
      { type: 'tool_call', callId: 'two', name: 'search', timestamp },
      { type: 'message', text: 'Next.', timestamp },
      { type: 'tool_result', callId: 'one', timestamp },
      { type: 'permission', action: 'edit', allowed: false, timestamp },
      { type: 'message', text: 'End.', timestamp },
    ];
    await render();
    const order = () => [...host.querySelectorAll('.answer-body, .activity-trigger')].map(el => el.textContent!.trim());
    assert.deepEqual(order(), ['First.', '2 tool calls · Working…', 'Next.', '1 permission decision · 1 denied', 'End.']);
    await click('Stop');
    assert.ok(stopped);
    props.busy = false;
    props.turnId = null;
    const prompt = props.messages[0]!;
    props.messages = [prompt, {
      id: 'a-1', role: 'assistant', mode: 'discuss', text: 'First.Next.End.', status: 'completed', timestamp,
      events: [
        { type: 'tool_call', callId: 'one', name: 'read', textOffset: 6, timestamp },
        { type: 'tool_call', callId: 'two', name: 'search', textOffset: 6, timestamp },
        { type: 'tool_result', callId: 'one', textOffset: 11, timestamp },
        { type: 'permission', action: 'edit', allowed: false, textOffset: 11, timestamp },
      ],
    }];
    await render();
    assert.deepEqual(order(), ['First.', '2 tool calls', 'Next.', '1 permission decision · 1 denied', 'End.']);
    props.messages = [prompt, {
      id: 'a-1', role: 'assistant', mode: 'discuss', text: 'Timed out', status: 'timeout', timestamp,
    }];
    await render();
    assert.doesNotMatch(host.textContent!, /Partial/);
    await click('Retry');
    assert.deepEqual(sent, ['hello', 'hello']);
    props.messages = [props.messages[0]!, {
      id: 'a-1', role: 'assistant', mode: 'act', status: 'failed', text: 'Interrupted', timestamp,
    }];
    await render();
    assert.doesNotMatch(host.textContent!, /Retry/);
    await click('Restore prompt');
    assert.equal(props.draft, 'hello');
    props.messages = [props.messages[0]!, {
      id: 'a-1', role: 'assistant', mode: 'discuss', status: 'completed', timestamp,
      text: ['**Final**','<script>alert(1)</script>', '', '[bad](javascript:alert) ![x](https://example.org/x)',
        '', '|a|b|','|-|-|','|1|2|', '', '```python','if x: print("<img src=x>")','```'].join('\n'),
    }];
    props.acpMode = 'antigravity';
    await render();
    assert.match(host.textContent!, /Antigravity · idle/);
    assert.equal(host.textContent!.match(/Final/g)?.length, 1);
    assert.equal(Boolean(host.querySelector('script, img, a')), false);
    assert.ok(host.querySelector('table'));
    assert.ok(host.querySelector('pre .hljs-keyword'));
    const proposed: string[] = [];
    props.onProposeRun = async draft => { proposed.push(draft.turn_id); };
    props.messages = [{
      id: 'a-2', role: 'assistant', mode: 'act', status: 'proposed', text: 'Run draft', timestamp,
      proposal: { turn_id: '2', name: 'Baseline' },
    }];
    await render();
    assert.deepEqual(proposed, []);
    await click('Propose run');
    assert.deepEqual(proposed, ['2']);
    props.messages = [{ ...props.messages[0]!, proposal: { turn_id: '2', name: 'Baseline', run_id: 'r' } }];
    await render();
    assert.match(host.textContent!, /View run/);
    props.renderLaunch = id => <button>Review {id}</button>;
    await render();
    assert.match(host.textContent!, /Review r/);
    props.busy = true;
    await render();
    assert.doesNotMatch(host.textContent!, /Review r/);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
});

test('mock provider verification never claims live sign-in', async () => {
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { ProviderSetupPanel } = await import('../src/components/ProviderSetupPanel.js');
  const html = renderToStaticMarkup(<ProviderSetupPanel acpMode="mock" providers={[{
    id: 'demo', label: 'Demo', kind: 'mock', available: true, authState: 'ready',
    installed: true, signedIn: 'yes', verified: true, detail: 'Offline', action: null, sessionConfig: null,
  }]} onVerifyProvider={async () => {}} />);
  assert.match(html, /Simulated verification/);
  assert.doesNotMatch(html, /Signed in|badge-ok|>Verified</);
});

test('AgentChat keeps guidance out of the composer and leaves the selected mode unchanged', async () => {
  const { installDom } = await import('./install-dom.js');
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);
  const sent: string[] = [];
  const modes: string[] = [];
  let draft = 'Check VRAM bottleneck';
  const render = () => act(async () => root.render(<AgentChat
    available acpMode="mock" acpDetail="Test" mode="discuss" onModeChange={m => modes.push(m)}
    messages={[]} liveEvents={[]} draft={draft} onDraftChange={next => { draft = next; }} busy={false}
    onSend={async prompt => { sent.push(prompt); }}
  />));
  try {
    await render();
    assert.equal(env.host.querySelector('select[aria-label="Workflow"],select[aria-label="Profile"],.acp-detail'), null);
    const picker = env.host.querySelector('details')!;
    assert.equal(picker.open, false);
    await act(async () => picker.querySelector('summary')!.click());
    assert.ok(picker.open);
    await act(async () => { picker.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    assert.equal(picker.open, false);
    assert.deepEqual(modes, []);
    const sendBtn = env.host.querySelector<HTMLButtonElement>('button[aria-label="Send ↑"]');
    assert.ok(sendBtn && !sendBtn.disabled);
    await act(async () => { sendBtn.click(); });
    assert.deepEqual(sent, ['Check VRAM bottleneck']);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
