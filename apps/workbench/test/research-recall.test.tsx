import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { installDom } from './install-dom.js';
import type { ChatPanelProps, ChatTurnSendOptions } from '../src/types.js';

test('chat enables sharing explicitly, inspects exclusions and resets when providers change', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);
  const sent: (ChatTurnSendOptions | undefined)[] = [];
  const queries: string[] = [];
  const props: ChatPanelProps = {
    available: true, acpMode: 'mock', acpDetail: 'Test', mode: 'discuss', onModeChange() {},
    messages: [], liveEvents: [], draft: 'hello', onDraftChange() {}, busy: false,
    onSend: async (_prompt, _attachments, options) => { sent.push(options); },
    researchStudyId: 'study-a',
    research: {
      async preview(study, scope, query) {
        queries.push(study + '/' + query);
        return { scope, block: 'Only a reviewed note', digest: 'digest', budget: 4000,
          included: [{ id: 'one', title: 'Seeds', reason: 'Pinned' }], omitted: [{ title: 'Old', reason: 'Dataset changed' }] };
      },
      library: () => assert.fail(), save: () => assert.fail(), forget: () => assert.fail(),
    },
  };
  const render = () => act(async () => root.render(<AgentChat {...props} />));
  const select = () => env.host.querySelector<HTMLSelectElement>('[aria-label="Share research memory"]')!;
  const button = (text: string) => [...env.host.querySelectorAll('button')].find(b => b.textContent === text || b.getAttribute('aria-label') === text)!;
  try {
    await render();
    assert.deepEqual(queries, []);
    await act(async () => {
      select().value = 'relevant';
      select().dispatchEvent(new Event('change', { bubbles: true }));
    });
    assert.ok(button('Send ↑').disabled);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 220)); });
    assert.deepEqual(queries, ['study-a/hello']);
    await act(async () => button('Preview · 1 shared').click());
    assert.match(env.host.textContent!, /Only a reviewed note/);
    assert.match(env.host.textContent!, /Dataset changed/);
    await act(async () => button('Close').click());
    await act(async () => button('Send ↑').click());
    assert.deepEqual(sent[0]?.recall, { scope: 'relevant', digest: 'digest' });
    props.provider = 'another';
    await render();
    assert.equal(select().value, 'off');
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('loading a provider keeps an unsaved research editor open when sharing is off', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { default: AgentChat } = await import('../src/components/AgentChat.js');
  const root = createRoot(env.host);
  const props: ChatPanelProps = {
    available: true, acpMode: 'mock', acpDetail: 'Test', mode: 'discuss', onModeChange() {},
    messages: [], liveEvents: [], draft: '', onDraftChange() {}, busy: false, onSend: async () => {},
    researchStudyId: 'study-a',
    research: {
      async library() { return { cards: [], candidates: [] }; },
      preview: () => assert.fail(), save: () => assert.fail(), forget: () => assert.fail(),
    },
  };
  const render = () => act(async () => root.render(<AgentChat {...props} />));
  const click = (text: string) => act(async () => {
    [...env.host.querySelectorAll('button')].find(b => b.textContent?.trim() === text)!.click();
  });
  try {
    await render();
    await click('Research memory');
    await click('New constraint');
    const field = env.host.querySelector<HTMLInputElement>('[aria-label="Card title"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Keep this draft');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    props.provider = 'loaded';
    await render();
    assert.equal(env.host.querySelector<HTMLInputElement>('[aria-label="Card title"]')?.value, 'Keep this draft');
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
