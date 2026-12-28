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
    const search = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await search('thread');
    assert.equal(host.querySelectorAll('.entry[aria-current=true]').length, 1);
    await search('/two/model');
    assert.equal(host.querySelectorAll('.project').length, 1);
    assert.equal(host.querySelector('.project')?.getAttribute('title'), '/two/model');
    await search('');
    const toggle = host.querySelector<HTMLButtonElement>('[aria-label="Collapse Study"]')!;
    assert.ok(toggle);
    await act(async () => toggle.click());
    assert.equal(host.querySelectorAll('.entry').length, 0);
    await search('thread');
    assert.equal(host.querySelectorAll('.entry').length, 2, 'search temporarily expands groups');
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Clear sidebar search"]')!.click());
    assert.equal(host.querySelectorAll('.entry').length, 0);
    assert.equal(document.activeElement, input);
    await search('has:draft');
    assert.equal(host.querySelectorAll('.entry').length, 1);
    assert.equal(host.querySelector('.project')?.getAttribute('title'), '/one/model');
    await search('private');
    assert.equal(host.querySelectorAll('.entry').length, 0);
    await search('thread TWO');
    assert.equal(host.querySelectorAll('.entry').length, 1);
    await click('Thread two');
    assert.equal(host.querySelector('#owner')?.textContent, 'two-');
  } finally {
    globalThis.fetch = original;
    await act(async () => root.unmount());
    window.close();
  }
});

test('paired monitoring skips chat selection and hides the workspace when access is revoked', async () => {
  const { window } = new JSDOM('<main></main>', { url: 'http://localhost/?ui=classic' });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  const original = globalThis.fetch;
  const requests: string[] = [];
  let revoked = false;
  globalThis.fetch = async path => {
    requests.push(String(path));
    if (revoked) return Response.json({ error: 'Session required' }, { status: 403 });
    if (String(path) === '/api/projects') return Response.json({
      launch: 'p', session_role: 'remote-monitor', access: 'test', projects: [{ id: 'p', root: '/repo', online: true }],
    });
    return Response.json({ project_id: 'p', initialized: true, studies: [{ id: 's', title: 'Study' }],
      threads: [{ id: 'a', title: 'Private chat', study_id: 's', archived: 0 }] });
  };
  try {
    await act(async () => root.render(<VersionA render={() => <div>Unexpected chat</div>}
      renderStudy={props => props.remoteMonitor && <div>Monitoring {props.studyId}</div>}/>));
    assert.match(host.textContent!, /Monitoring s/);
    assert.doesNotMatch(host.textContent!, /New thread|Private chat|New study|Add project|Unexpected chat|Setup guide/);
    assert.equal(requests.some(url => url.includes('/threads/')), false);
    revoked = true;
    await act(async () => { window.dispatchEvent(new window.Event('online')); });
    assert.match(host.textContent!, /Pairing ended/);
    assert.doesNotMatch(host.textContent!, /Monitoring s/);
  } finally {
    globalThis.fetch = original;
    await act(async () => root.unmount());
    window.close();
  }
});

test('a temporary outage retries the registry and keeps the mounted conversation through overview errors', async () => {
  const { window } = new JSDOM('<main></main>');
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const host = document.querySelector('main')!;
  const root = createRoot(host);
  const original = globalThis.fetch;
  let offline = 'registry';
  const thread = { id: 'a', study_id: 's', project_id: 'p', title: 'Chat', archived: 0 };
  globalThis.fetch = async path => {
    const url = String(path);
    if (url === '/api/projects') {
      if (offline === 'registry') throw new Error('Network unavailable');
      return Response.json({ launch: 'p', access: 'test', projects: [{ id: 'p', root: '/repo', online: true }] });
    }
    if (url.endsWith('/overview')) {
      if (offline === 'overview') return Response.json({ error: 'Busy' }, { status: 503 });
      return Response.json({ project_id: 'p', initialized: true, studies: [], threads: [thread] });
    }
    return Response.json(thread);
  };
  const retry = async (failure: string) => act(async () => {
    offline = failure;
    window.dispatchEvent(new window.Event('online'));
  });
  try {
    await act(async () => root.render(<VersionA render={() => <textarea aria-label="draft"/>}/>));
    assert.match(host.textContent!, /Network unavailable/);
    await retry('');
    const composer = host.querySelector('textarea')!;
    composer.value = 'unsent';
    await retry('overview');
    assert.match(host.textContent!, /Retrying/);
    assert.equal(host.querySelector('textarea') === composer, true);
    await retry('');
    assert.doesNotMatch(host.textContent!, /Retrying/);
    assert.equal(host.querySelector('textarea')?.value, 'unsent');
  } finally {
    globalThis.fetch = original;
    await act(async () => root.unmount());
    window.close();
  }
});
