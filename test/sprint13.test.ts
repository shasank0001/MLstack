import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, statSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { History } from '../apps/workbench/server/history.js';
import { Store } from '@mlstack/engine';

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'workbench13-'));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, 'state');
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const root = join(dir, 'a');
  mkdirSync(root);
  new Store(root).close();
  return { root, dir };
}

test('Discuss has no implicit mutations and explicit save preserves order across recovery', t => {
  const { root } = fixture(t);
  let h = new History(root, 'session-token');
  const p = h.register(root);
  const thread = h.create(p, null, 'Hello');
  const snapshot = () => [h.db.prepare('SELECT total_changes()').get(),
    readFileSync(h.file!), readFileSync(join(root, '.mlstack/ledger.db'))];
  const before = snapshot();
  const r = h.begin(thread, '1', 'tab', 'password=secret', 'discuss', []).turn!;
  h.finish(r, 'completed', 'session-token');
  assert.equal(h.view(thread).unsaved, true);
  assert.deepEqual(snapshot(), before);
  assert.equal(statSync(h.file!).mode & 0o777, 0o600);
  assert.equal(statSync(join(process.env.XDG_STATE_HOME!, 'mlstack')).mode & 0o777, 0o700);
  h.finish(h.begin(thread, '2', null, 'plan', 'plan', []).turn!, 'completed', 'ok');
  h.edit(thread, 'save', { draft: 'draft' });
  h.begin(thread, '3', null, 'act', 'act', []);
  h.db.close();
  h = new History(root, 'new-token');
  const view = h.view(h.thread(p, thread.id));
  assert.equal(view.draft, 'draft');
  assert.deepEqual(view.messages.map(m => m.text), ['[redacted]', '[redacted]', 'plan', 'ok', 'act', 'Interrupted by restart.']);
  h.db.close();
});

test('unsafe private storage uses temporary memory only', t => {
  const { root, dir } = fixture(t);
  symlinkSync(root, join(dir, 'state'));
  const h = new History(root, 'token');
  assert.match(h.warning!, /Temporary/);
  assert.equal(h.file, undefined);
  h.db.close();
});
