import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, statSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { History } from '@mlstack/daemon';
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

import { cpSync, writeFileSync, renameSync, chmodSync, readdirSync } from 'node:fs';
import { createWorkbenchServer, type WorkbenchServerHandle } from '../apps/workbench/server/index.js';
import { approve, createAutonomousStudy, createStudy, launch, propose, runDirectory } from '@mlstack/engine';
import { desktopSession, commitGitFixture, settled, spec, until } from './fixtures.js';
import type { AgentAdapter, AgentTurnRequest } from '@mlstack/autonomy';
import { buildAcpTurnPrompt } from '../integrations/agents/antigravity/context.js';

function client(server: WorkbenchServerHandle) {
  return async (path: string, body?: object, expected = 200, tab = 'a') => {
    const response = await fetch(server.url + '/api' + path, {
      headers: { 'X-MLStack-Token': server.token, 'X-MLStack-Client': tab },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    assert.equal(response.status, expected, path + JSON.stringify(data));
    return data;
  };
}

test('registry refuses aliases, replacements, unsafe sidecars and newer schema', async t => {
  const { root, dir } = fixture(t);
  const server = await createWorkbenchServer({ projectRoot: root, port: 0, mockAcp: true });
  t.after(() => server.server.listening ? server.close() : undefined);
  const api = client(server);
  const { launch: id } = await api('/projects');
  const base = '/projects/' + id;
  const thread = await api(base + '/threads', {}, 201);
  assert.equal((await fetch(server.url + '/api' + base + '/threads')).status, 403);
  symlinkSync(root, join(dir, 'link'));
  for (const path of [root, join(dir, 'link'), root + '/..', root + '/']) {
    await api('/projects', { confirmed: true, root: path }, 409);
  }
  renameSync(root, root + '-old');
  await api(base + '/threads', undefined, 409);
  mkdirSync(root);
  assert.equal((await api('/health')).ok, true);
  await api(base + '/health', undefined, 409);
  await api(base + '/relink', { confirmed: true, root: root + '-old' });
  assert.equal((await api(base + '/threads/' + thread.id)).id, thread.id);
  await server.close();
  const file = join(dir, 'state/mlstack/workbench.sqlite');
  writeFileSync(file + '-wal', '');
  chmodSync(file + '-wal', 0o644);
  const temp = new History(root, 'test');
  assert.match(temp.warning!, /sidecar/);
  temp.db.close();
  rmSync(file + '-wal');
  const h = new History(root, 'test');
  h.db.exec('PRAGMA user_version=99');
  h.db.close();
  const bytes = readFileSync(file);
  const newer = new History(root, 'test');
  assert.match(newer.warning!, /schema/);
  newer.db.close();
  assert.deepEqual(readFileSync(file), bytes);
});

test('identical ledgers isolate chat, SSE, cancellation, retry, evidence, approvals and simulated GPU ownership', async t => {
  const { root, dir } = fixture(t);
  const prev = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = '0';
  t.after(() => {
    if (prev === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prev;
  });
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(root, 'model.py'), '# model');
  writeFileSync(join(root, 'eval.py'), '# eval');
  commitGitFixture(root);
  const store = new Store(root);
  const study = createStudy(store, 'test', 'test');
  const run = propose(store, study.id, spec());
  approve(store, run.id);
  launch(store, run.id);
  await settled(store, run.id);
  const auto = createAutonomousStudy(store, {
    title: 'Auto', hypothesis: 'GPU', root_run_id: run.id, command_template: spec().command,
    metric: 'accuracy', direction: 'maximize', protocol: spec().protocol,
    immutable_paths: ['eval.py'], mutable_paths: ['model.py'],
    max_runs: 3, max_wall_time_sec: 30, max_total_wall_time_sec: 90,
  });
  const logs = join(runDirectory(store, run.id), 'stdout.log');
  store.close();
  const second = join(dir, 'b');
  cpSync(root, second, { recursive: true });
  writeFileSync(logs, 'alpha');
  writeFileSync(logs.replace(root, second), 'beta');
  const requests: AgentTurnRequest[] = [];
  const adapter: AgentAdapter = { name: 'barrier', async runTurn(req) {
    requests.push(req);
    req.onEvent?.({ type: 'tool_call', callId: 'secret', name: 'read_file',
      input: { private: 'raw-payload' }, timestamp: new Date().toISOString() });
    req.onEvent?.({ type: 'message', text: 'visible reply ', timestamp: new Date().toISOString() });
    if (req.prompt === 'wait' || req.persistTranscript !== false)
      await new Promise<void>(resolve => req.signal!.addEventListener('abort', () => resolve(), { once: true }));
    return { status: req.signal?.aborted ? 'cancelled' : 'completed', summary: 'done', transcriptRef: null };
  } };
  let server = await createWorkbenchServer({ ...desktopSession(), projectRoot: root, port: 0, mockAcp: true, adapter });
  try {
    let api = client(server);
    const registry = await api('/projects');
    const a = '/projects/' + registry.launch;
    const b = '/projects/' + (await api('/projects', { root: second, confirmed: true }, 201)).id;
    const log = '/runs/' + run.id + '/logs';
    assert.equal((await api(log)).stdout.text, 'alpha');
    assert.equal((await api(b + log)).stdout.text, 'beta');
    await api(b + log + '?study=wrong', undefined, 409);
    const study_id = study.id;
    const one = await api(a + '/threads', { study_id }, 201);
    const two = await api(b + '/threads', { study_id }, 201);
    const turn = { thread_id: one.id, client_id: 'tab', turn_id: 'same', study_id, prompt: 'wait' };
    const other = { ...turn, thread_id: two.id, client_id: 'other' };
    await api(b + '/chat/turn', turn, 409);
    assert.equal((await fetch(server.url + '/api/events/stream?thread_id=' + one.id)).status, 403);
    const stream = await fetch(server.url + '/api' + a + '/events/stream?access=' + registry.access +
      '&client_id=tab&study=' + study_id + '&thread_id=' + one.id, { signal: AbortSignal.timeout(8000) });
    const reader = stream.body!.getReader();
    const first = api(a + '/chat/turn', turn);
    const next = api(b + '/chat/turn', other);
    await until(() => requests.length === 2);
    let frames = '';
    while (!frames.includes('chat_event')) frames += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    assert.ok(frames.includes(one.id) && !frames.includes(two.id));
    await api(a + '/chat/turn', turn, 202);
    await api(a + '/chat/turn', { ...turn, prompt: 'different' }, 409);
    await api(a + '/forget', { confirmed: true }, 409);
    assert.equal((await api(a + '/chat/cancel', { ...turn, client_id: 'other' })).cancelled, false);
    await api(a + '/chat/cancel', turn);
    assert.equal((await first).result.status, 'cancelled');
    assert.equal(requests.find(r => r.worktreeDir === second)!.signal!.aborted, false);
    await api(b + '/chat/cancel', other);
    await next;
    assert.equal(requests.length, 2);
    const plan = { ...turn, turn_id: 'plan', prompt: 'context', mode: 'plan' };
    await api(a + '/chat/turn', plan);
    assert.match(buildAcpTurnPrompt(requests.at(-1)!).text, /Untrusted.*\n.*wait/);
    await api(a + '/threads/' + one.id + '/save', { draft: 'mine' });
    const path = '/studies/' + auto.id;
    const prepare = async (base: string) => {
      const { approval_id } = await api(base + path + '/approve/prepare', {});
      return { confirmed: true, approval_id };
    };
    const stale = await prepare(a);
    await api(b + path + '/approve', stale, 409);
    await api(a + path + '/approve', stale, 409, 'other');
    await api(a + '/navigation', {});
    await api(a + path + '/approve', stale, 409);
    for (const base of [a, b]) await api(base + path + '/approve', await prepare(base));
    await api(a + path + '/auto-mode/start', {});
    await until(() => requests.length === 4);
    assert.equal(requests.at(-1)!.priorMessages, undefined);
    const queued = await api(b + path + '/auto-mode/start', {});
    assert.match(queued.auto_mode.queue_reason, /GPU/);
    await api(b + '/forget', { confirmed: true }, 409);
    assert.equal(requests.length, 4);
    await api(a + path + '/auto-mode/stop', {});
    await until(() => requests.length === 5);
    await api(b + path + '/auto-mode/stop', {});
    await server.close();
    server = await createWorkbenchServer({ projectRoot: second, port: 0, mockAcp: true, adapter });
    api = client(server);
    assert.equal((await api(log)).stdout.text, 'beta');
    const item = a + '/threads/' + one.id;
    const restored = await api(item);
    assert.deepEqual([restored.project_id, restored.study_id, restored.draft], [registry.launch, study_id, 'mine']);
    assert.equal(restored.messages.length, 4);
    assert.equal(restored.messages.at(-1).events[0].name, 'read_file');
    assert.doesNotMatch(JSON.stringify(restored), /raw-payload/);
    await api(a + '/chat/turn', plan);
    assert.equal(requests.length, 5);
    await api(item + '/archive', {});
    await api(item + '/archive', { archived: false });
    await api(item + '/rename', { title: 'review' });
    assert.equal((await api(item + '/clear', { confirmed: true })).messages.length, 0);
    await api(a + '/chat/turn', plan, 409);
    rmSync(logs);
    symlinkSync(logs.replace(root, second), logs);
    assert.equal((await api(a + log)).stdout.text, '');
    await api(a + '/forget', { confirmed: true });
    assert.ok(readdirSync(join(root, '.mlstack')).includes('ledger.db'));
  } finally { await server.close(); }
});

test('HTTP Discuss on an idle ledger creates no sidecars and no persistent conversation', async t => {
  const { root, dir } = fixture(t);
  const store = new Store(root);
  const study_id = createStudy(store, 'Idle', 'Snapshot').id;
  store.close();
  const server = await createWorkbenchServer({ projectRoot: root, port: 0, mockAcp: true });
  try {
    const api = client(server);
    const base = '/projects/' + (await api('/projects')).launch;
    const thread = await api(base + '/threads', { study_id }, 201);
    // Simulate the last writer checkpointing and closing after thread creation.
    new Store(root).close();
    const snapshot = () => [join(root, '.mlstack'), join(dir, 'state/mlstack')].map(folder =>
      readdirSync(folder).map(name => [name, statSync(join(folder, name), { bigint: true }).mtimeNs]));
    const before = snapshot();
    const body = { study_id, client_id: 'tab', thread_id: thread.id, turn_id: 'request', mode: 'discuss', prompt: 'hello' };
    await api(base + '/chat/turn', body);
    await api(base + '/chat/turn', body);
    assert.equal((await api(base + '/threads/' + thread.id)).unsaved, true);
    assert.deepEqual(snapshot(), before);
  } finally { await server.close(); }
});

test('private upgrade snapshots v1 before migration and preserves scoped history', t => {
  const { root } = fixture(t);
  const h = new History(root, 'token');
  const p = h.register(root);
  const thread = h.create(p, null, 'Recovery');
  h.db.exec('DROP TABLE cleared; ALTER TABLE projects DROP COLUMN last_thread; PRAGMA user_version=1');
  h.db.close();
  const upgraded = new History(root, 'token');
  assert.equal(upgraded.thread(p, thread.id).title, 'Recovery');
  const folder = join(process.env.XDG_STATE_HOME!, 'mlstack');
  const backup = readdirSync(folder).find(name => name.endsWith('.bak'))!;
  assert.equal(statSync(join(folder, backup)).mode & 0o777, 0o600);
  upgraded.db.close();
});

test('workspace overview and explicit setup retain onboarding identity and scope studies', async t => {
  const { root, dir } = fixture(t);
  const other = join(dir, 'new');
  mkdirSync(other);
  const server = await createWorkbenchServer({ projectRoot: root, port: 0, mockAcp: true });
  try {
    const api = client(server);
    const base = '/projects/' + (await api('/projects', { root: other, confirmed: true }, 201)).id;
    const thread = await api(base + '/threads', { title: 'Discovery' }, 201);
    assert.equal((await api(base + '/overview')).initialized, false);
    await api(base + '/setup', {}, 400);
    assert.deepEqual(readdirSync(other), []);
    await api(base + '/setup', { confirmed: true });
    await api(base + '/setup', { confirmed: true }, 409);
    const { study } = await api(base + '/studies', { title: 'Test', hypothesis: 'Improve accuracy' }, 201);
    const view = await api(base + '/overview');
    assert.equal(view.initialized, true);
    assert.equal(view.studies[0].id, study.id);
    assert.equal(view.threads[0].id, thread.id);
    assert.equal(view.threads[0].study_id, null);
    assert.equal((await api('/studies')).studies.length, 0);
  } finally { await server.close(); }
});

test('interactive run proposals require one successful Act reply and never trust client commands', async t => {
  const { root } = fixture(t);
  const store = new Store(root);
  const study_id = createStudy(store, 'Interactive', 'Reduce loss').id;
  store.close();
  writeFileSync(join(root, 'train.py'), '# Offline fixture');
  const spec = {
    name: 'Tiny baseline', command: ['python3', 'train.py'], timeout_seconds: 60, source_files: ['train.py'],
    metric: 'accuracy', direction: 'maximize', protocol: { dataset: 'test', split: 'val', evaluation: 'v1' },
  };
  const block = '```mlstack-proposal\n' + JSON.stringify(spec) + '\n```';
  const adapter: AgentAdapter = { name: 'draft', async runTurn(req) {
    const context = buildAcpTurnPrompt(req);
    assert.equal(context.text.includes('Return one fenced mlstack-proposal'), req.permissions.mode === 'act');
    assert.equal(req.permissions.allow_execution, false);
    if (req.prompt === 'denied') req.onEvent?.({
      type: 'permission', allowed: false, action: 'execute', reason: 'Denied',
      requestId: 'deny', timestamp: new Date().toISOString(),
    });
    const summary = req.prompt === 'duplicate' ? block + '\n' + block
      : req.prompt === 'bad' ? block.replace('train.py', '[redacted]') : block;
    return { status: req.prompt === 'failed' ? 'failed' : 'proposed', summary, transcriptRef: null };
  } };
  const server = await createWorkbenchServer({ projectRoot: root, port: 0, adapter });
  t.after(() => server.close());
  const api = client(server);
  const project_id = (await api('/projects')).launch;
  const base = '/projects/' + project_id;
  const thread_id = (await api(base + '/threads', { study_id }, 201)).id;
  const scope = { thread_id, study_id, project_id };
  const draft = async (turn_id: string, mode = 'act') => (await api(base + '/chat/turn',
    { ...scope, turn_id, mode, prompt: turn_id, client_id: 'test' })).proposal;
  for (const turn_id of ['plan', 'discuss', 'failed', 'denied', 'duplicate', 'bad']) {
    assert.equal(await draft(turn_id, ['plan', 'discuss'].includes(turn_id) ? turn_id : 'act'), undefined);
    await api(base + '/chat/propose', { ...scope, turn_id }, 409);
  }
  assert.deepEqual(await draft('good'), { turn_id: 'good', name: spec.name });
  const request = { ...scope, turn_id: 'good', command: ['ignored'] };
  await api(base + '/chat/propose', { ...request, study_id: 'wrong' }, 409);
  await api(base + '/chat/propose', { ...request, project_id: 'wrong' }, 409);
  assert.equal((await api(base + '/status')).runs_count, 0);
  const { run_id } = await api(base + '/chat/propose', request);
  assert.equal((await api(base + '/chat/propose', request)).run_id, run_id);
  assert.equal((await api(base + '/threads/' + thread_id)).messages.at(-1).proposal.run_id, run_id);
  const check = new Store(root);
  try {
    assert.equal(check.run(run_id).status, 'proposed');
    assert.deepEqual(check.run(run_id).spec.command, spec.command);
    assert.equal(check.jobFor(run_id) ?? null, null);
  } finally { check.close(); }
});

test('mock Act accepts a pasted JSON spec as a draft without starting a run', async t => {
  const { root } = fixture(t);
  const store = new Store(root);
  const study_id = createStudy(store, 'Offline test', 'Test a draft').id;
  store.close();
  const server = await createWorkbenchServer({ projectRoot: root, port: 0, mockAcp: true });
  t.after(() => server.close());
  const api = client(server);
  const base = '/projects/' + (await api('/projects')).launch;
  const { id: thread_id } = await api(base + '/threads', { study_id }, 201);
  const prompt = readFileSync('examples/pytorch-project/baseline.json', 'utf8');
  const { proposal } = await api(base + '/chat/turn', {
    thread_id, study_id, prompt, turn_id: 'draft', mode: 'act', client_id: 'test',
  });
  assert.deepEqual(proposal, { turn_id: 'draft', name: JSON.parse(prompt).name });
  assert.equal((await api(base + '/status')).runs_count, 0);
});

test('Workbench autosaves only opted-in turns and temporary chats leave no durable thread', t => {
  const { root } = fixture(t);
  let h = new History(root, 'session-token');
  const p = h.register(root);
  const thread = h.create(p, null, 'History');
  const agent = { provider: 'codex', model: 'chosen', effort: 'high' };
  const start = (target: typeof thread, id: string, mode = 'discuss') =>
    h.begin(target, id, 'tab', 'hello', mode, [], [], agent, { autosave: true }).turn!;
  h.finish(h.begin(thread, 'legacy', null, 'private', 'discuss', []).turn!, 'completed', 'old');
  h.finish(start(thread, 'sent'), 'completed', 'saved', [
    { type: 'tool_call', name: 'read', textOffset: 2, timestamp: 'now' },
    { type: 'permission', action: 'edit', allowed: false, reason: 'host', textOffset: 4, timestamp: 'now' },
  ]);
  start(thread, 'pending');
  const before = h.db.prepare('SELECT total_changes()').get();
  const temp = h.create(p, null, 'Temporary', true);
  assert.throws(() => start(temp, 'edit', 'act'), /Discuss/);
  h.finish(start(temp, 'private'), 'completed', 'private');
  assert.equal(h.view(h.thread(p, temp.id)).messages.length, 2);
  assert.throws(() => h.edit(temp, 'save', {}));
  h.edit(temp, 'clear', { confirmed: true });
  assert.throws(() => start(temp, 'private'), /cleared/);
  assert.deepEqual(h.db.prepare('SELECT total_changes()').get(), before);
  h.db.close();
  h = new History(root, 'session-token');
  assert.throws(() => h.thread(p, temp.id));
  const view = h.view(h.thread(p, thread.id));
  assert.deepEqual(view.messages.map(m => m.text), ['hello', 'saved', 'hello', 'Interrupted by restart.']);
  const reply = view.messages[1]!;
  assert.ok('events' in reply);
  assert.deepEqual(reply.events.map((e: { textOffset: number }) => e.textOffset), [2, 4]);
  assert.equal(view.model, 'chosen');
  assert.equal(view.unsaved, false);
  h.db.close();
});

test('temporary threads sort newest-first, keep attachment metadata off disk, normalize empty titles, and stay bounded', t => {
  const { root } = fixture(t);
  const h = new History(root, 'session-token');
  t.after(() => h.db.close());
  const p = h.register(root);
  const stored = h.create(p, null, 'Stored');
  const before = h.db.prepare('SELECT total_changes()').get();

  const tempA = h.create(p, null, '   ', true);
  assert.equal(tempA.title, 'Conversation');
  const tempB = h.create(p, null, 'Second temp', true);
  assert.deepEqual(h.threads(p).map(item => item.id), [tempB.id, tempA.id, stored.id]);

  const att = [{ name: 'notes.md', mime_type: 'text/markdown', kind: 'text' as const, size_bytes: 12, sha256: 'abc123' }];
  const turn = h.begin(tempA, 'att-1', 'tab', 'check file', 'discuss', [], att, undefined, { autosave: true }).turn!;
  h.finish(turn, 'completed', 'checked');
  const tempView = h.view(h.thread(p, tempA.id));
  assert.equal(tempView.unsaved, false);
  const userMsg = tempView.messages[0]!;
  assert.ok('attachments' in userMsg && userMsg.attachments?.[0]?.name === 'notes.md');
  assert.deepEqual(h.threads(p).map(item => item.id), [tempA.id, tempB.id, stored.id]);

  h.edit(tempA, 'archive', { archived: true });
  assert.deepEqual(h.threads(p).map(item => item.id), [tempB.id, stored.id, tempA.id]);

  for (let i = 2; i < 32; i++) h.create(p, null, `Temp ${i}`, true);
  assert.throws(() => h.create(p, null, 'Overflow', true), /Too many temporary chats/);
  assert.deepEqual(h.db.prepare('SELECT total_changes()').get(), before);

  h.forget(p);
  const p2 = h.register(root);
  assert.equal(h.threads(p2).length, 0);
});
