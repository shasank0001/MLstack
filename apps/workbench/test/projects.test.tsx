import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import { VersionA } from '../src/VersionA.js';
import { conversationKey } from '../src/state.js';

test('delayed conversation reads cannot replace a newer project or erase its draft', async () => {
  const { window } = new JSDOM('<main></main>');
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLButtonElement: window.HTMLButtonElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import('react-dom/client');
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const original = globalThis.fetch;
  globalThis.fetch = async path => {
    const url = String(path);
    if (url === '/api/projects') {
      return Response.json({
        launch: 'a',
        access: 'tok',
        projects: ['a', 'b'].map(id => ({ id, root: '/' + id, online: true })),
      });
    }
    const id = url.split('/')[3]!;
    const thread = { id: 'same', study_id: 'same', project_id: id, title: 'Thread ' + id, archived: 0, responding: false };
    if (url.endsWith('/overview')) {
      return Response.json({
        project_id: id,
        initialized: true,
        studies: [{ id: 'same', title: 'Study ' + id, active: false }],
        threads: [thread],
      });
    }
    if (url === '/api/projects/a/threads/same') await delayed;
    return Response.json(thread);
  };
  const clickProject = async (label: string) => act(async () => {
    const button = [...host.querySelectorAll<HTMLButtonElement>('button.project')].find(b => b.getAttribute('title') === label);
    assert.ok(button, label);
    button.click();
  });
  try {
    await act(async () => root.render(<VersionA render={({ thread, drafts }) => {
      const key = conversationKey(thread);
      return <button id="draft" onClick={() => drafts.set(key, { mode: 'discuss', draft: 'private' })}>
        {thread.project_id}-{drafts.get(key)?.draft ?? ''}
      </button>;
    }} />));
    await clickProject('/b');
    await act(async () => { host.querySelector<HTMLButtonElement>('#draft')!.click(); });
    await act(async () => release());
    assert.equal(host.querySelector('#draft')?.textContent, 'b-');
    await clickProject('/a');
    assert.equal(host.querySelector('#draft')?.textContent, 'a-');
    await clickProject('/b');
    assert.equal(host.querySelector('#draft')?.textContent, 'b-private');
  } finally {
    globalThis.fetch = original;
    await act(async () => root.unmount());
    window.close();
  }
});

test('Version A keeps matching IDs, search, activity, drafts and late reads scoped to the selected project', async () => {
  const { window } = new JSDOM('<main></main>');
  Object.assign(globalThis, { window, document: window.document, HTMLButtonElement: window.HTMLButtonElement,
    IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const { VersionA } = await import('../src/VersionA.js');
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  const original = globalThis.fetch;
  const projects = ['one', 'two'].map(id => ({ id, root: '/' + id + '/model', online: true }));
  let resolveLate!: () => void;
  const delayed = new Promise<void>(resolve => { resolveLate = resolve; });
  let slow = false;
  globalThis.fetch = async path => {
    if (path === '/api/projects') return Response.json({ launch: 'one', projects });
    const id = String(path).split('/')[3];
    const item = { id: 't', study_id: 's', project_id: id, title: 'Thread ' + id, responding: id === 'one' };
    if (String(path).endsWith('/overview')) return Response.json({
      project_id: id, initialized: true, studies: [{ id: 's', title: 'Study', active: id === 'two' }], threads: [item],
    });
    if (slow && id === 'two') await delayed;
    return Response.json(item);
  };
  const click = async (label: string) => act(async () => {
    const button = [...host.querySelectorAll('button')].find(b => b.textContent?.includes(label));
    assert.ok(button, label);
    button.click();
  });
  try {
    await act(async () => root.render(<VersionA render={({ thread, drafts }) => {
      const key = conversationKey(thread);
      return <button id="owner" onClick={() => drafts.set(key, { mode: 'plan', draft: 'private' })}>
        {thread.project_id}-{drafts.get(key)?.draft}
      </button>;
    }} />));
    assert.match(host.textContent!, /Responding/);
    assert.match(host.textContent!, /Running/);
    await click('one-');
    slow = true;
    await click('/two/model');
    await click('/one/model');
    await act(async () => resolveLate());
    assert.equal(host.querySelector('#owner')?.textContent, 'one-private');
    const input = host.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'thread TWO');
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    assert.equal(host.querySelectorAll('.entry').length, 1);
    await click('Thread two');
    assert.equal(host.querySelector('#owner')?.textContent, 'two-');
  } finally {
    globalThis.fetch = original;
    await act(async () => root.unmount());
    window.close();
  }
});
