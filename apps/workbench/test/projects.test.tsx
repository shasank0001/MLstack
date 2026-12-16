import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { ProjectPicker } from '../src/ProjectPicker.js';
import { conversationKey } from '../src/state.js';

test('delayed conversation reads cannot replace a newer project or erase its draft', async () => {
  const { window } = new JSDOM('<main></main>');
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const original = globalThis.fetch;
  globalThis.fetch = async path => {
    if (path === '/api/projects') return Response.json({ launch: 'a', projects:
      ['a', 'b'].map(id => ({ id, root: '/' + id, online: true })) });
    const id = String(path).split('/')[3];
    const thread = { id: 'same', study_id: 'same', project_id: id };
    if (path === '/api/projects/a/threads/same') await delayed;
    return Response.json({ ...thread, threads: [thread], studies: [] });
  };
  try {
    await act(async () => root.render(<ProjectPicker render={({ thread, drafts }) => {
      const key = conversationKey(thread);
      return <button id="draft" onClick={() => drafts.set(key, { mode: 'discuss', draft: 'private' })}>
        {thread.project_id}-{drafts.get(key)?.draft}
      </button>;
    }} />));
    const select = host.querySelector('select')!;
    const switchTo = (id: string) => act(async () => {
      select.value = id;
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    await switchTo('b');
    host.querySelector<HTMLButtonElement>('#draft')!.click();
    await act(async () => release());
    assert.equal(host.querySelector('#draft')?.textContent, 'b-');
    await switchTo('a');
    assert.equal(host.querySelector('#draft')?.textContent, 'a-');
    await switchTo('b');
    assert.equal(host.querySelector('#draft')?.textContent, 'b-private');
  } finally {
    globalThis.fetch = original;
    await act(async () => root.unmount());
    window.close();
  }
});
