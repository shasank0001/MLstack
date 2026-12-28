import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStudy, Store } from '@mlstack/engine';
import type { AgentAdapter } from '@mlstack/autonomy';
import { ChatEditReviewBroker, createDaemonServer, MockAntigravityAcpAdapter } from '@mlstack/daemon';

function makeTempProject(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function openSse(
  url: string,
  token: string,
): Promise<{
  frames: Array<{ event: string; data: Record<string, unknown> }>;
  waitForEvent: (name: string, timeoutMs?: number) => Promise<{ event: string; data: Record<string, unknown> }>;
  close: () => void;
}> {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
    signal: controller.signal,
  });
  assert.equal(res.status, 200, `Expected SSE 200, got ${res.status}`);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
  const waiters: Array<{ name: string; resolve: (f: { event: string; data: Record<string, unknown> }) => void }> = [];

  let buffer = '';
  void (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let ev = 'message';
          const dataLines: string[] = [];
          for (const line of raw.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            try {
              const parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
              const frame = { event: ev, data: parsed };
              frames.push(frame);
              for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i]!.name === ev) {
                  const w = waiters.splice(i, 1)[0]!;
                  w.resolve(frame);
                }
              }
            } catch {
              /* ignore non-JSON frames */
            }
          }
        }
      }
    } catch {
      /* stream closed */
    }
  })();

  return {
    frames,
    waitForEvent: (name, timeoutMs = 5000) => {
      const existing = frames.find(f => f.event === name);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for SSE event "${name}"`)), timeoutMs);
        waiters.push({
          name,
          resolve: f => {
            clearTimeout(timer);
            resolve(f);
          },
        });
      });
    },
    close: () => controller.abort(),
  };
}

test('Interactive chat edit review: desktop-admin allow/deny/replay, role isolation, expiry, and cancel', async t => {
  const { dir, cleanup } = makeTempProject('mlstack-edit-review-');
  const registryDir = mkdtempSync(join(tmpdir(), 'mlstack-edit-review-reg-'));
  const prevStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = registryDir;
  t.after(() => {
    if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevStateHome;
    cleanup();
    rmSync(registryDir, { recursive: true, force: true });
  });

  const adminToken = 'desktop-admin-secret-token-123456';
  const mockAdapter = new MockAntigravityAcpAdapter({
    editReviewFactory: req =>
      req.prompt.includes('EDIT_FILE') ? { operation: 'edit', paths: ['train.py'] } : null,
  });

  const daemon = await createDaemonServer({
    projectRoot: dir,
    host: '127.0.0.1',
    port: 0,
    adminToken,
    browserLocal: true,
    publishRuntimeFile: false,
    approvalTtlMs: 3000,
    adapter: mockAdapter,
  });
  t.after(() => daemon.close());

  const adminHeaders = {
    Authorization: `Bearer ${adminToken}`,
    'Content-Type': 'application/json',
  };
  const browserHeaders = {
    Authorization: `Bearer ${daemon.token}`,
    'Content-Type': 'application/json',
  };
  const coordHeaders = {
    Authorization: `Bearer ${daemon.coordinatorToken}`,
    'Content-Type': 'application/json',
  };
  const remoteToken = daemon.issueRemoteMonitorToken().token;
  const remoteHeaders = {
    Authorization: `Bearer ${remoteToken}`,
    'Content-Type': 'application/json',
  };

  // Discover launch project id
  const regRes = await fetch(`${daemon.url}/api/projects`, { headers: adminHeaders });
  assert.equal(regRes.status, 200);
  const regBody = (await regRes.json()) as { projects: Array<{ id: string }> };
  const projectId = regBody.projects[0]!.id;
  assert.ok(projectId);

  // 1. Non-desktop-admin roles must be rejected with 403 on review_edits and review endpoints
  for (const [label, headers] of [
    ['browser-local', browserHeaders],
    ['coordinator', coordHeaders],
    ['remote-monitor', remoteHeaders],
  ] as const) {
    const listRes = await fetch(`${daemon.url}/api/chat/edit-reviews`, { headers });
    assert.equal(listRes.status, 403, `${label} must get 403 on GET /api/chat/edit-reviews`);

    const decideRes = await fetch(`${daemon.url}/api/chat/edit-reviews/edrev-fake/decide`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ project_id: projectId, turn_id: 't1', decision: 'allow' }),
    });
    assert.equal(decideRes.status, 403, `${label} must get 403 on POST /api/chat/edit-reviews/:id/decide`);

    const turnRes = await fetch(`${daemon.url}/api/chat/turn`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt: 'EDIT_FILE', mode: 'act', review_edits: true, client_id: 'c1', turn_id: 't-unauth' }),
    });
    assert.equal(turnRes.status, 403, `${label} must get 403 when requesting review_edits: true`);
  }

  // 2. Desktop-admin allow once flow via SSE + HTTP decide + replay protection
  // H3: Simultaneous browser, coordinator, and remote SSE subscribers with the same client_id must receive ZERO edit-review events.
  const sse = await openSse(`${daemon.url}/api/events/stream?client_id=desk-1`, adminToken);
  const browserSse = await openSse(`${daemon.url}/api/events/stream?client_id=desk-1`, daemon.token);
  const coordSse = await openSse(`${daemon.url}/api/events/stream?client_id=desk-1`, daemon.coordinatorToken);
  const remoteSse = await openSse(`${daemon.url}/api/events/stream?client_id=desk-1`, remoteToken);
  t.after(() => {
    sse.close();
    browserSse.close();
    coordSse.close();
    remoteSse.close();
  });
  await Promise.all([
    sse.waitForEvent('connected'),
    browserSse.waitForEvent('connected'),
    coordSse.waitForEvent('connected'),
    remoteSse.waitForEvent('connected'),
  ]);

  const allowTurnPromise = fetch(`${daemon.url}/api/chat/turn`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      prompt: 'EDIT_FILE please adjust lr',
      mode: 'act',
      review_edits: true,
      client_id: 'desk-1',
      turn_id: 'turn-allow-1',
    }),
  });

  const openFrame = await sse.waitForEvent('chat_edit_review');
  const reviewId = String(openFrame.data.review_id);
  assert.equal(openFrame.data.operation, 'edit');
  assert.deepEqual(openFrame.data.paths, ['train.py']);
  assert.equal(openFrame.data.turn_id, 'turn-allow-1');

  // Verify GET /api/chat/edit-reviews lists the pending review
  const listed = (await (
    await fetch(`${daemon.url}/api/chat/edit-reviews?client_id=desk-1`, { headers: adminHeaders })
  ).json()) as { reviews: Array<{ review_id: string }> };
  assert.equal(listed.reviews.length, 1);
  assert.equal(listed.reviews[0]!.review_id, reviewId);

  // Wrong turn_id must return 409 without resolving
  const mismatch = await fetch(`${daemon.url}/api/chat/edit-reviews/${encodeURIComponent(reviewId)}/decide`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ project_id: projectId, turn_id: 'wrong-turn', decision: 'allow' }),
  });
  assert.equal(mismatch.status, 409);

  // Allow once
  const decideAllow = await fetch(`${daemon.url}/api/chat/edit-reviews/${encodeURIComponent(reviewId)}/decide`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ project_id: projectId, turn_id: 'turn-allow-1', decision: 'allow' }),
  });
  assert.equal(decideAllow.status, 200);

  // Single-use: second decision must return 409
  const replay = await fetch(`${daemon.url}/api/chat/edit-reviews/${encodeURIComponent(reviewId)}/decide`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ project_id: projectId, turn_id: 'turn-allow-1', decision: 'allow' }),
  });
  assert.equal(replay.status, 409);

  const resolvedFrame = await sse.waitForEvent('chat_edit_review_resolved');
  assert.equal(resolvedFrame.data.review_id, reviewId);
  assert.equal(resolvedFrame.data.outcome, 'allowed');

  // Verify H3: non-admin SSE streams received zero edit review open or resolved frames
  await new Promise(r => setTimeout(r, 40));
  for (const [label, stream] of [
    ['browser-local', browserSse],
    ['coordinator', coordSse],
    ['remote-monitor', remoteSse],
  ] as const) {
    assert.equal(
      stream.frames.some(f => f.event === 'chat_edit_review' || f.event === 'chat_edit_review_resolved'),
      false,
      `${label} SSE stream must never receive Desktop edit-review events`,
    );
  }

  const allowTurnRes = await allowTurnPromise;
  assert.equal(allowTurnRes.status, 200);
  const allowTurnJson = (await allowTurnRes.json()) as {
    result: { status: string };
    events: Array<{ type: string; allowed?: boolean }>;
  };
  assert.equal(allowTurnJson.result.status, 'completed');
  assert.ok(allowTurnJson.events.some(e => e.type === 'permission' && e.allowed === true));

  // 3. Deny flow
  sse.frames.length = 0;
  const denyTurnPromise = fetch(`${daemon.url}/api/chat/turn`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      prompt: 'EDIT_FILE deny me',
      mode: 'act',
      review_edits: true,
      client_id: 'desk-1',
      turn_id: 'turn-deny-1',
    }),
  });
  const denyOpen = await sse.waitForEvent('chat_edit_review');
  const denyId = String(denyOpen.data.review_id);
  const decideDeny = await fetch(`${daemon.url}/api/chat/edit-reviews/${encodeURIComponent(denyId)}/decide`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ project_id: projectId, turn_id: 'turn-deny-1', decision: 'deny' }),
  });
  assert.equal(decideDeny.status, 200);
  const denyResolved = await sse.waitForEvent('chat_edit_review_resolved');
  assert.equal(denyResolved.data.outcome, 'denied');
  const denyTurnJson = (await (await denyTurnPromise).json()) as {
    result: { summary: string };
    events: Array<{ type: string; allowed?: boolean }>;
  };
  assert.ok(denyTurnJson.events.some(e => e.type === 'permission' && e.allowed === false));
  assert.match(denyTurnJson.result.summary, /declined/i);

  // 4. Cancel while waiting for review must immediately abort and fail-closed
  sse.frames.length = 0;
  const cancelTurnPromise = fetch(`${daemon.url}/api/chat/turn`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      prompt: 'EDIT_FILE cancel me',
      mode: 'act',
      review_edits: true,
      client_id: 'desk-1',
      turn_id: 'turn-cancel-1',
    }),
  });
  await sse.waitForEvent('chat_edit_review');
  const cancelRes = await fetch(`${daemon.url}/api/chat/cancel`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ turn_id: 'turn-cancel-1', client_id: 'desk-1' }),
  });
  assert.equal(cancelRes.status, 200);
  const cancelResolved = await sse.waitForEvent('chat_edit_review_resolved');
  assert.equal(cancelResolved.data.outcome, 'cancelled');
  const cancelTurnJson = (await (await cancelTurnPromise).json()) as { result: { status: string } };
  assert.equal(cancelTurnJson.result.status, 'cancelled');

  // 5. Expiry must auto-deny fail-closed (using 1s TTL)
  const shortDaemon = await createDaemonServer({
    projectRoot: dir,
    host: '127.0.0.1',
    port: 0,
    adminToken,
    browserLocal: true,
    publishRuntimeFile: false,
    approvalTtlMs: 1000,
    adapter: mockAdapter,
  });
  t.after(() => shortDaemon.close());
  const expireRes = await fetch(`${shortDaemon.url}/api/chat/turn`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      prompt: 'EDIT_FILE let it expire',
      mode: 'act',
      review_edits: true,
      client_id: 'desk-exp',
      turn_id: 'turn-exp-1',
    }),
  });
  assert.equal(expireRes.status, 200);
  const expireJson = (await expireRes.json()) as {
    result: { summary: string };
    events: Array<{ type: string; allowed?: boolean }>;
  };
  assert.ok(expireJson.events.some(e => e.type === 'permission' && e.allowed === false));
  assert.match(expireJson.result.summary, /declined/i);
});

test('H4 + M1 + M2: edit review revalidates live study authority, blocks repeat prompts after refusal, rejects concurrent duplicates, and isolates turn cleanup', async t => {
  // M1 + M2 broker unit checks: refusal memory, single-use approval, and owner isolation
  const broker = new ChatEditReviewBroker();
  const opened: string[] = [];
  const p1 = broker.request({
    ownerId: 'owner-A', projectId: 'p1', threadId: null, studyId: null, clientId: 'c1', turnId: 'shared-turn',
    mode: 'act', sessionTokenId: 'tok1', edit: { operation: 'edit', paths: ['train.py'] },
    onOpen: r => opened.push(r.review_id),
  });
  // Concurrent duplicate must not inherit the original decision
  const p1Dup = broker.request({
    ownerId: 'owner-A', projectId: 'p1', threadId: null, studyId: null, clientId: 'c1', turnId: 'shared-turn',
    mode: 'act', sessionTokenId: 'tok1', edit: { operation: 'edit', paths: ['train.py'] },
    onOpen: r => opened.push(r.review_id),
  });
  assert.equal(opened.length, 1);

  // Separate owner sharing the same turn_id must NOT be cancelled when owner-A ends
  const openedB: string[] = [];
  const p2 = broker.request({
    ownerId: 'owner-B', projectId: 'p1', threadId: null, studyId: null, clientId: 'c2', turnId: 'shared-turn',
    mode: 'act', sessionTokenId: 'tok2', edit: { operation: 'edit', paths: ['model.py'] },
    onOpen: r => openedB.push(r.review_id),
  });
  assert.equal(openedB.length, 1);

  // Decline owner-A's edit -> both requests resolve false, and repeat prompt in owner-A is refused immediately
  const dec = broker.decide({ reviewId: opened[0]!, projectId: 'p1', turnId: 'shared-turn', sessionTokenId: 'tok1', decision: 'deny' });
  assert.equal(dec.ok, true);
  assert.deepEqual(await Promise.all([p1, p1Dup]), [false, false]);

  const repeatOpened: string[] = [];
  const p1Repeat = await broker.request({
    ownerId: 'owner-A', projectId: 'p1', threadId: null, studyId: null, clientId: 'c1', turnId: 'shared-turn',
    mode: 'act', sessionTokenId: 'tok1', edit: { operation: 'edit', paths: ['train.py'] },
    onOpen: r => repeatOpened.push(r.review_id),
  });
  assert.equal(p1Repeat, false);
  assert.equal(repeatOpened.length, 0, 'Refused edit must not re-prompt in the same turn');

  // Cancelling owner-A must leave owner-B pending and approvable
  broker.cancelOwner('owner-A');
  const duplicateB = broker.request({
    ownerId: 'owner-B', projectId: 'p1', threadId: null, studyId: null, clientId: 'c2', turnId: 'shared-turn',
    mode: 'act', sessionTokenId: 'tok2', edit: { operation: 'edit', paths: ['model.py'] },
    onOpen: r => openedB.push(r.review_id),
  });
  assert.equal(openedB.length, 1);
  const decB = broker.decide({ reviewId: openedB[0]!, projectId: 'p1', turnId: 'shared-turn', sessionTokenId: 'tok2', decision: 'allow' });
  assert.equal(decB.ok, true);
  assert.deepEqual(await Promise.all([p2, duplicateB]), [true, false]);

  // H4 integration check: changing study authority/paths while a review is pending must reject Allow with 409
  const { dir, cleanup } = makeTempProject('mlstack-h4-drift-');
  const stateDir = mkdtempSync(join(tmpdir(), 'mlstack-h4-state-'));
  const prevState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateDir;
  t.after(() => {
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
    cleanup();
    rmSync(stateDir, { recursive: true, force: true });
  });

  writeFileSync(join(dir, 'train.py'), 'x = 1\n');
  const store = new Store(dir);
  const study = createStudy(store, 'Drift test', 'h');
  study.config = { ...(study.config ?? {}), mutable_paths: ['train.py'], immutable_paths: [] } as NonNullable<typeof study.config>;
  store.put('studies', study);
  store.close();

  let reviewOutcome: boolean | null = null;
  const driftAdapter: AgentAdapter = {
    name: 'drift-adapter',
    async runTurn(req) {
      reviewOutcome = req.reviewEdit ? await req.reviewEdit({ operation: 'edit', paths: ['train.py'] }) : null;
      return { summary: `allowed=${String(reviewOutcome)}`, status: 'completed', transcriptRef: null };
    },
  };

  const adminToken = 'desktop-admin-secret-h4-drift-1234';
  const daemon = await createDaemonServer({
    projectRoot: dir,
    host: '127.0.0.1',
    port: 0,
    adminToken,
    browserLocal: true,
    publishRuntimeFile: false,
    approvalTtlMs: 10_000,
    adapter: driftAdapter,
  });
  t.after(() => daemon.close());

  const headers = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
  const projectId = ((await (await fetch(`${daemon.url}/api/projects`, { headers })).json()) as { projects: Array<{ id: string }> }).projects[0]!.id;
  const sse = await openSse(`${daemon.url}/api/events/stream?client_id=h4-desk&study=${encodeURIComponent(study.id)}`, adminToken);
  t.after(() => sse.close());
  await sse.waitForEvent('connected');

  const turnPromise = fetch(`${daemon.url}/api/chat/turn`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      prompt: 'Edit train.py',
      mode: 'act',
      study_id: study.id,
      review_edits: true,
      client_id: 'h4-desk',
      turn_id: 'turn-h4-1',
    }),
  });

  const openEv = await sse.waitForEvent('chat_edit_review');
  const reviewId = String(openEv.data.review_id);

  // Mutate study immutable_paths while review is waiting
  const store2 = new Store(dir);
  const current = store2.study(study.id);
  current.config = { ...(current.config ?? {}), mutable_paths: ['train.py'], immutable_paths: ['train.py'] } as NonNullable<typeof current.config>;
  store2.put('studies', current);
  store2.close();

  const decideRes = await fetch(`${daemon.url}/api/chat/edit-reviews/${encodeURIComponent(reviewId)}/decide`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ project_id: projectId, turn_id: 'turn-h4-1', decision: 'allow' }),
  });
  assert.equal(decideRes.status, 409, 'Allow must be rejected with 409 after study authority drift');

  const turnRes = await turnPromise;
  assert.equal(turnRes.status, 200);
  assert.equal(reviewOutcome, false);
});
