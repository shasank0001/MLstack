import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { RecentConversations, WorkspaceDrafts, appendActivity } from '../src/workspace-tools.js';
import { classifyLedgerSseNotification } from '../src/notifications.js';
import { conversationKey } from '../src/state.js';
import type { Thread } from '../src/types.js';

const thread: Thread = { project_id: 'one', study_id: 's', id: 't', title: 'study',
  mode: 'discuss', draft: '', archived: 0, messages: [], unsaved: false };

test('opt-in draft recovery scopes by project, forces current mode and honors removal', () => {
  const { window } = new JSDOM('', { url: 'http://localhost/' });
  const create = () => new WorkspaceDrafts(assert.fail, window.sessionStorage);
  const drafts = create();
  const key = conversationKey(thread);
  drafts.set(key, { draft: 'compare runs', mode: 'act' });
  assert.equal(create().recover(thread), false);
  drafts.toggle(true);
  const restored = create();
  assert.equal(restored.hasDraft(key), true);
  restored.temporary = true;
  assert.equal(restored.hasDraft(key), false);
  restored.temporary = false;
  assert.equal(restored.recover({ ...thread, study_id: null }), false);
  assert.equal(restored.recover(thread), true);
  assert.deepEqual(restored.get(key), { draft: 'compare runs', mode: 'discuss' });
  const sibling = { ...thread, project_id: 'two' };
  restored.set(conversationKey(sibling), { draft: 'another', mode: 'plan' });
  restored.forget('one');
  assert.equal(create().recover(thread), false);
  assert.equal(create().recover(sibling), true);
  restored.delete(conversationKey(sibling));
  assert.equal(create().recover(sibling), false);
  restored.set(key, { draft: 'draft', mode: 'discuss' });
  restored.toggle(false);
  assert.equal(create().recover(thread), false);
  assert.equal(restored.get(key)?.draft, 'draft');
  window.close();
});

test('activity deduplicates within scope and never infers a successful run from job exit', () => {
  const note = classifyLedgerSseNotification({ seq: 5, aggregate_id: 'job', study_id: 's',
    type: 'job.exited', payload: {} })!;
  assert.equal(note.kind, 'info');
  const item = { ...note, projectId: 'one' };
  const items = appendActivity([], item);
  assert.equal(appendActivity(items, item), items);
  assert.equal(appendActivity(items, { ...item, projectId: 'two' }).length, 2);
  assert.equal(appendActivity(items, { ...item, studyId: 'other' }).length, 2);
  assert.equal(appendActivity(Array(50).fill(item), { ...item, dedupeKey: 'next' }).length, 50);
});

test('Chat resumes the last available conversation in the same project and study', () => {
  const recent = new RecentConversations();
  const other = { ...thread, id: 'second' };
  const list = [thread, other, { ...thread, id: 'third', study_id: 'elsewhere' }];
  const first = (project = 'one') => recent.forStudy(project, 's', list)[0]?.id;
  recent.visit(other);
  assert.equal(first(), other.id);
  assert.equal(first('two'), thread.id);
  assert.equal(list[0]?.id, thread.id);
  other.archived = 1;
  assert.equal(first(), thread.id);
  other.archived = 0;
  recent.forget('one');
  assert.equal(first(), thread.id);
});

test('temporary chat drafts never enter tab recovery, including when enabled later', () => {
  const { window } = new JSDOM('', { url: 'http://localhost/' });
  const drafts = new WorkspaceDrafts(assert.fail, window.sessionStorage);
  const key = conversationKey(thread);
  drafts.set(key, { temporary: true, draft: 'private', mode: 'discuss' });
  drafts.toggle(true);
  drafts.set(key, { temporary: true, draft: 'still private', mode: 'discuss' });
  assert.equal(drafts.hasDraft(key), true);
  assert.equal(new WorkspaceDrafts(assert.fail, window.sessionStorage).hasDraft(key), false);
  window.close();
});

test('RecentConversations falls back to stored threads when a temporary thread vanishes after restart', () => {
  const recent = new RecentConversations();
  const temp = { ...thread, id: 'temp-1', temporary: true };
  recent.visit(temp);
  assert.equal(recent.forStudy('one', 's', [thread, temp])[0]?.id, 'temp-1');
  // After restart, server only returns stored threads.
  assert.equal(recent.forStudy('one', 's', [thread])[0]?.id, thread.id);
});
