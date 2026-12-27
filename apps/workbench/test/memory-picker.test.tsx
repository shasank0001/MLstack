import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { installDom } from './install-dom.js';
import type { ChatAttachmentInput, ChatPanelProps, PreferenceRecord } from '../src/types.js';

test('saved preferences are read on demand and attached only by explicit choice for one turn', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);
  const records: PreferenceRecord[] = [{
    id: 'a', key: 'env', text: 'CPU only', revision: 'v1', updated_at: new Date().toISOString(), scope: 'project',
  }];
  const sent: (ChatAttachmentInput[] | undefined)[] = [];
  const scopes: string[] = [];
  const props: ChatPanelProps = {
    available: true, acpMode: 'mock', acpDetail: 'Test', mode: 'discuss', onModeChange() {},
    messages: [], liveEvents: [], draft: 'hello', onDraftChange() {}, busy: false,
    onSend: async (_text, files) => { sent.push(files); },
    memory: {
      async list(scope) { scopes.push(scope); return { records: [...records], total: records.length }; },
      async save(input) { assert.equal(input.revision, 'v1'); throw new Error('Stale edit'); },
      async forget(record) { assert.equal(record.revision, 'v1'); records.pop(); },
    },
  };
  const click = async (label: string) => act(async () => {
    const button = [...env.host.querySelectorAll('button')].find(b =>
      b.getAttribute('aria-label') === label || b.textContent === label);
    assert.ok(button && !button.disabled, label);
    button.click();
  });
  try {
    await act(async () => root.render(<AgentChat {...props} />));
    assert.deepEqual(scopes, []);
    await click('Saved preferences');
    assert.deepEqual(scopes, ['project']);
    assert.match(env.host.textContent!, /CPU only/);
    await click('Edit');
    await click('Save preference');
    assert.match(env.host.textContent!, /Stale edit/);
    await click('Back');
    await click('Attach');
    assert.equal(sent.length, 0);
    assert.equal(env.host.querySelector('[role="dialog"]'), null);
    await click('Send ↑');
    assert.equal(sent[0]?.length, 1);
    assert.match(sent[0]![0]!.content, /CPU only/);
    assert.doesNotMatch(sent[0]![0]!.name, /env|CPU/);
    await click('Send ↑');
    assert.equal(sent[1], undefined);
    await click('Saved preferences');
    await click('Forget');
    assert.equal(records.length, 1);
    await click('Forget preference');
    assert.equal(records.length, 0);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('saved preferences can also be inserted directly into the chat composer as a prompt template', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);
  const records: PreferenceRecord[] = [{
    id: 'tpl-1', key: 'ablation-template', text: 'Run a controlled ablation changing only learning rate.',
    revision: 'v1', updated_at: new Date().toISOString(), scope: 'project',
  }];
  let draft = 'Context: CIFAR-10.';
  const render = () => act(async () => root.render(<AgentChat
    available acpMode="mock" acpDetail="Test" mode="discuss" onModeChange={() => {}}
    messages={[]} liveEvents={[]} draft={draft} onDraftChange={next => { draft = next; }} busy={false}
    onSend={async () => {}}
    memory={{
      async list() { return { records, total: records.length }; },
      async save() {},
      async forget() {},
    }}
  />));
  const click = async (label: string) => act(async () => {
    const button = [...env.host.querySelectorAll('button')].find(b =>
      b.getAttribute('aria-label') === label || b.textContent === label);
    assert.ok(button && !button.disabled, label);
    button.click();
  });
  try {
    await render();
    await click('Saved preferences');
    await click('Insert');
    assert.equal(env.host.querySelector('[role="dialog"]'), null);
    assert.equal(draft, 'Context: CIFAR-10.\n\nRun a controlled ablation changing only learning rate.');
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
