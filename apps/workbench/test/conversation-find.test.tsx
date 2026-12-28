import { test } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { installDom } from './install-dom.js';
import type { ChatPanelProps } from '../src/types.js';

test('find in conversation navigates rendered messages without touching the draft or sending', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);
  const props: ChatPanelProps = {
    available: true, acpMode: 'mock', acpDetail: '', mode: 'discuss', onModeChange() {},
    liveEvents: [], draft: 'keep this draft', onDraftChange: () => assert.fail('draft edited'),
    busy: false, onSend: async () => assert.fail('sent'), onCancel: async () => {},
    messages: [
      { id: 'u', role: 'user', text: 'Show validation loss', mode: 'discuss', timestamp: new Date().toISOString() },
      { id: 'a', role: 'assistant', text: 'Validation **loss** is 0.4. Validation loss decreased.', mode: 'discuss', timestamp: new Date().toISOString() },
    ],
  };
  try {
    await act(async () => root.render(<AgentChat {...props}/>));
    const toggle = env.host.querySelector<HTMLButtonElement>('[aria-label="Find in conversation"]')!;
    assert.ok(toggle);
    await act(async () => toggle.click());
    const input = env.host.querySelector<HTMLInputElement>('input[type=search]')!;
    assert.equal(document.activeElement, input);
    const type = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const press = async (key: string, shiftKey = false) => act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
    });
    await type('validation loss');
    assert.match(env.host.textContent!, /1 of 3/);
    assert.ok(env.host.querySelector('.question[data-find-current]'));
    await press('Enter');
    assert.ok(env.host.querySelector('.answer[data-find-current]'));
    await press('Enter');
    assert.match(env.host.textContent!, /3 of 3/);
    assert.ok(env.host.querySelector('.answer[data-find-current]'));
    await press('Enter', true);
    assert.match(env.host.textContent!, /2 of 3/);
    await press('Enter', true);
    assert.ok(env.host.querySelector('.question[data-find-current]'));
    await type('keep this draft');
    assert.match(env.host.textContent!, /No matches/);
    await press('Escape');
    assert.equal(document.activeElement, toggle);
    assert.equal(env.host.querySelector('[data-find-current]'), null);
    const composer = env.host.querySelector('textarea')!;
    composer.focus();
    const find = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => { composer.dispatchEvent(find); });
    assert.equal(find.defaultPrevented, true);
    const reopened = env.host.querySelector<HTMLInputElement>('input[type=search]')!;
    assert.equal(document.activeElement, reopened);
    await act(async () => { reopened.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    assert.equal(document.activeElement, composer);
    assert.equal(composer.value, props.draft);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('reuse appends prompt text without switching modes, sending or restoring attachment metadata', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);
  const props: ChatPanelProps = {
    available: true, acpMode: 'mock', acpDetail: '', mode: 'discuss', onModeChange: () => assert.fail('mode changed'),
    liveEvents: [], draft: 'unsent', onDraftChange: text => { props.draft = text; },
    busy: false, onSend: async () => assert.fail('sent'), onCancel: async () => {},
    messages: [{ id: 'u', role: 'user', text: 'old prompt', mode: 'act', timestamp: new Date().toISOString() }],
  };
  const render = async () => act(async () => root.render(<AgentChat {...props}/>));
  try {
    await render();
    const reuse = () => env.host.querySelector<HTMLButtonElement>('[aria-label="Append prompt to draft"]');
    assert.ok(reuse());
    await act(async () => reuse()!.click());
    await render();
    assert.equal(props.draft, 'unsent\n\nold prompt');
    assert.equal(document.activeElement, env.host.querySelector('textarea'));
    props.archived = true;
    await render();
    assert.equal(reuse(), null);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
