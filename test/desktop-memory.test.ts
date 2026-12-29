import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDaemonServer } from '@mlstack/daemon';
import { createStudy, Store } from '@mlstack/engine';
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

test('only Desktop can preview or send research memory, with stale sends rejected before provider access', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-recall-api-'));
  const projectRoot = join(root, 'project');
  mkdirSync(projectRoot);
  const store = new Store(projectRoot);
  const studyId = createStudy(store, 'Testing', 'Small batches').id;
  const adminToken = randomBytes(32).toString('hex');
  const old = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(root, 'state');
  t.after(() => {
    store.close();
    if (old === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = old;
    rmSync(root, { recursive: true, force: true });
  });
  const prompts: string[] = [];
  const daemon = await createDaemonServer({
    projectRoot, adminToken, browserLocal: true, port: 0,
    memory: s => new ContextMemory(s, { home: join(root, 'home') }),
    adapter: { name: 'test-memory', async runTurn(request) {
      prompts.push(request.prompt);
      return { status: 'completed', summary: 'Done', transcriptRef: null };
    } },
  });
  try {
    const base = daemon.url + '/api/projects/';
    const headers = { 'X-MLStack-Token': adminToken };
    const { launch } = await (await fetch(base.slice(0, -1), { headers })).json() as { launch: string };
    async function post<T = unknown>(path: string, body: object, status = 200, token = adminToken) {
      const res = await fetch(base + launch + path, { method: 'POST', headers: {
        'X-MLStack-Token': token, 'Content-Type': 'application/json',
      }, body: JSON.stringify(body) });
      const result = await res.json();
      assert.equal(res.status, status, JSON.stringify(result));
      return result as T;
    }
    const save = { action: 'research.save', studyId, input: { category: 'constraint', title: 'Batch size',
      text: 'Limit batches to 32', pinned: true, revision: null } };
    const preview = { action: 'research.preview', studyId, scope: 'pinned', query: 'hello' };
    for (const token of [daemon.token, daemon.coordinatorToken, daemon.issueRemoteMonitorToken().token]) {
      await post('/memory', save, 403, token);
      await post('/memory', preview, 403, token);
    }
    await post('/memory', save);
    await post('/memory', save, 409);
    const { digest, block } = await post<{digest: string; block: string}>('/memory', preview);
    assert.ok(block.includes(save.input.text));
    const { id } = await post<{ id: string }>('/threads', { study_id: studyId }, 201);
    const turn = { thread_id: id, study_id: studyId, prompt: 'hello', client_id: 'one', turn_id: 'a' };
    await post('/chat/turn', turn);
    const recalled = { ...turn, turn_id: 'b', recall: { digest, scope: 'pinned', block: 'forged' } };
    await post('/chat/turn', recalled, 403, daemon.token);
    await post('/chat/turn', recalled);
    const { cards } = await post<{cards: {id: string; revision: string}[]}>('/memory', { action: 'research.library', studyId });
    await post('/memory', { action: 'research.forget', studyId, id: cards[0]!.id, revision: cards[0]!.revision });
    const stale = await post<{reason_code: string}>('/chat/turn', { ...recalled, turn_id: 'c' }, 409);
    assert.equal(stale.reason_code, 'research_context_changed');
    assert.deepEqual(prompts, ['hello', 'hello' + block]);
    const history = await (await fetch(base + launch + '/threads/' + id, { headers })).text();
    assert.ok(!history.includes(save.input.text));
  } finally { await daemon.close(); }
});
