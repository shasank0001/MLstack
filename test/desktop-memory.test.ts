import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDaemonServer } from '@mlstack/daemon';
import { Store } from '@mlstack/engine';
import { ContextMemory } from '../integrations/memory/memory.js';

test('Desktop preferences share CLI storage, isolate scopes, and reject stale edits or deletion', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-desktop-memory-'));
  const projectRoot = join(root, 'project');
  const home = join(root, 'config');
  mkdirSync(projectRoot);
  const store = new Store(projectRoot);
  const memory = new ContextMemory(store, { home });
  const adminToken = randomBytes(32).toString('hex');
  const old = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(root, 'state');
  t.after(() => {
    store.close();
    if (old === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = old;
    rmSync(root, { recursive: true, force: true });
  });
  const daemon = await createDaemonServer({
    projectRoot, mockAcp: true, adminToken, browserLocal: true, port: 0,
    memory: (s: Store) => new ContextMemory(s, { home }),
  });
  try {
    const headers = { 'X-MLStack-Token': adminToken };
    const { projects } = await (await fetch(daemon.url + '/api/projects', { headers })).json() as { projects: {id: string}[] };
    const path = daemon.url + '/api/projects/' + projects[0]!.id + '/memory';
    async function request(input: object, status = 200, token = adminToken) {
      const res = await fetch(path, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': token },
        body: JSON.stringify(input),
      });
      const json = await res.json() as { records: {id: string; text: string; revision: string}[]; error?: string };
      assert.equal(res.status, status, json.error);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      return json;
    }
    const list = { action: 'list', scope: 'project' };
    const add = { action: 'save', scope: 'project', key: 'env', text: 'CPU only', revision: null };
    for (const token of [daemon.token, daemon.coordinatorToken, daemon.issueRemoteMonitorToken().token]) {
      await request(list, 403, token);
      await request(add, 403, token);
    }
    assert.deepEqual((await request(list)).records, []);
    assert.equal(existsSync(home), false);
    await request({ ...add, scope: 'all' }, 400);
    await request({ ...add, revision: undefined }, 400);
    await request(add);
    await request({ ...add, text: 'overwrite?' }, 409);
    assert.equal((await memory.list('project'))[0]?.text, 'CPU only');
    await memory.record({ scope: 'user', key: 'env', text: 'shared value' });
    const [first] = (await request({ ...list, query: 'ONLY cpu' })).records;
    assert.ok(first?.revision);
    assert.equal((await request({ ...list, query: 'shared' })).records.length, 0);
    assert.equal((await request({ ...list, scope: 'user' })).records[0]?.text, 'shared value');
    const forget = { action: 'forget', scope: 'project', id: first.id, revision: first.revision };
    await memory.record({ scope: 'project', key: 'env', text: 'newer CLI change' });
    await request({ ...add, revision: first.revision }, 409);
    await request(forget, 409);
    const [latest] = (await request(list)).records;
    assert.equal(latest!.text, 'newer CLI change');
    await request({ ...add, revision: latest!.revision });
    const [corrected] = (await request(list)).records;
    assert.equal(corrected!.id, first.id);
    assert.equal(corrected!.text, 'CPU only');
    await request({ ...forget, revision: corrected!.revision, scope: 'user' }, 409);
    await request({ ...forget, revision: corrected!.revision });
    assert.equal((await memory.list('project')).length, 0);
    assert.equal((await memory.list('user')).length, 1);
  } finally { await daemon.close(); }
});
