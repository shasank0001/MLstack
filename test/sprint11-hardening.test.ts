import './workbench-state.js';
import { desktopSession, settled } from './fixtures.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Store,
  approve,
  approveAutonomousStudy,
  createAutonomousStudy,
  createStudy,
  launch,
  prepareAutonomousRun,
  propose,
  proposeStudyUnlock,
  rejectStudyUnlock,
  steerStudy,
} from '@mlstack/engine';
import type { AgentAdapter, AgentTurnRequest, AgentTurnResult } from '@mlstack/autonomy';
import { runMlctl } from '@mlstack/cli';
import { AntigravityAcpAdapter } from '../integrations/agents/antigravity/index.js';
import { createWorkbenchServer } from '../apps/workbench/server/index.js';
import {
  acceptScopedChatSseEvent,
  AsyncEpochGuard,
  beginScopedChatTurn,
  commitScopedSteeringResult,
  createScopedChatState,
  createScopedSteeringState,
  finishScopedChatTurn,
  resolveAutoModeDisplay,
  setScopedChatDraft,
  setScopedSteeringDraft,
  shouldAcceptPreparedApproval,
  studyScopeKey,
} from '../apps/workbench/src/state.js';

function initGit(root: string): string {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['config', 'user.name', 'Sprint11.1 Test'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['config', 'user.email', 'sprint111@local'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

async function waitRunSettled(store: Store, runId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = store.run(runId);
    if (r.status !== 'active' && r.ingestion !== 'pending') return;
    await new Promise(res => setTimeout(res, 80));
  }
  throw new Error(`Timed out waiting for run ${runId} to settle`);
}

function setupSampleRepo(): { dir: string; mainHead: string } {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s111-'));
  writeFileSync(join(dir, 'eval.py'), 'SCORE_OFFSET = 0.0\n', 'utf8');
  writeFileSync(
    join(dir, 'train.py'),
    `import json, os, sys
from pathlib import Path
import eval as eval_mod

lr = float(sys.argv[1]) if len(sys.argv) > 1 else 0.01
val_loss = max(0.05, 0.85 - lr * 10.0 + eval_mod.SCORE_OFFSET)
metrics_path = Path(os.environ['MLSTACK_METRICS_PATH'])
metrics_path.parent.mkdir(parents=True, exist_ok=True)
with open(metrics_path, 'w') as f:
    if str(metrics_path).endswith('.jsonl'):
        f.write(json.dumps({'step': 1, 'name': 'val_loss', 'value': round(val_loss, 6)}) + '\\n')
    else:
        json.dump({'schema_version': 1, 'metrics': [{'step': 1, 'name': 'val_loss', 'value': round(val_loss, 6)}]}, f)
print(f'val_loss={val_loss:.6f}')
`,
    'utf8',
  );
  const mainHead = initGit(dir);
  return { dir, mainHead };
}

function writeFakeAcpScript(dir: string): string {
  const scriptPath = join(dir, 'fake-acp-s111.mjs');
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let permReqId = 500;
const pendingPerms = new Map();
let activeTimer = null;

function requestPerm(sessionId, toolCall) {
  const id = permReqId++;
  return new Promise((resolve) => {
    pendingPerms.set(id, resolve);
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
  });
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const fn = pendingPerms.get(msg.id);
    if (fn) {
      pendingPerms.delete(msg.id);
      fn(msg.result);
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: 'fake-acp-s111', version: '0.1.0' } },
    });
    return;
  }

  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_secret_' + process.pid } });
    return;
  }

  if (msg.method === 'session/cancel') {
    if (activeTimer) clearTimeout(activeTimer);
    return;
  }

  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    const promptText = msg.params.prompt?.[0]?.text ?? '';

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'SECRET_HIDDEN_THOUGHT_XYZ internal chain of thought' },
        },
      },
    });

    if (promptText.includes('SLEEP_FOREVER')) {
      activeTimer = setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 30_000);
      return;
    }

    if (promptText.includes('CRASH_NOW')) {
      process.exit(1);
      return;
    }

    if (promptText.includes('PAUSE_NOW')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Paused mid-turn.' } },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'paused' } });
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc_secret',
          title: 'inspect train.py',
          kind: 'edit',
          status: 'in_progress',
          rawInput: { path: 'train.py', secretToken: 'RAW_INPUT_SECRET_123' },
        },
      },
    });

    const perm = await requestPerm(sessionId, {
      toolCallId: 'tc_secret',
      title: 'edit train.py',
      kind: 'edit',
      locations: [{ path: 'train.py' }],
    });

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc_secret',
          title: 'inspect train.py',
          status: 'completed',
          rawOutput: { envDump: 'RAW_OUTPUT_SECRET_456', decision: perm?.outcome?.optionId },
        },
      },
    });

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Safe visible reply for user.' },
        },
      },
    });

    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('Sprint 11.1 (1): interactive ACP writes zero repo transcripts across all outcomes, preserves legacy files, and strips hidden/raw event data', async () => {
  const { dir } = setupSampleRepo();
  const helperDir = mkdtempSync(join(tmpdir(), 'mlstack-s111-bin-'));
  const store = new Store(dir);
  const study = createStudy(store, 'ACP Transcript Isolation', 'Verify zero interactive repo transcripts');

  // Pre-existing legacy transcript must be left untouched.
  const transcriptsDir = join(dir, '.mlstack', 'transcripts');
  mkdirSync(transcriptsDir, { recursive: true, mode: 0o700 });
  const legacyFile = join(transcriptsDir, 'legacy-keep.jsonl');
  writeFileSync(legacyFile, '{"legacy":true}\n', 'utf8');

  const fakeAcp = writeFakeAcpScript(helperDir);
  const adapter = new AntigravityAcpAdapter({ executablePath: process.execPath, args: [fakeAcp] });
  const handle = await createWorkbenchServer({
    projectRoot: dir,
    port: 0,
    adapter,
    ssePollIntervalMs: 60,
  });

  const authedPost = (path: string, body: Record<string, unknown>) =>
    fetch(`${handle.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify(body),
    });

  try {
    // Subscribe to SSE to verify streamed chat_event sanitization as well.
    const sseAbort = new AbortController();
    const sseChunks: string[] = [];
    const sseTask = (async () => {
      const res = await fetch(`${handle.url}/api/events/stream?client_id=tab-sanitize&study=${study.id}`, {
        signal: sseAbort.signal,
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseChunks.push(decoder.decode(value, { stream: true }));
        }
      } catch {
        /* aborted */
      }
    })();

    await new Promise(r => setTimeout(r, 80));

    // 1. Discuss mode (completed) -> denied edit permission, zero repo transcripts, sanitized events
    const discussRes = await authedPost('/api/chat/turn', {
      prompt: 'Inspect train.py',
      mode: 'discuss',
      study_id: study.id,
      client_id: 'tab-sanitize',
      turn_id: 'turn-discuss-1',
    });
    assert.equal(discussRes.status, 200);
    const discussText = await discussRes.text();
    assert.ok(!discussText.includes('SECRET_HIDDEN_THOUGHT_XYZ'), 'hidden thought must be filtered from API');
    assert.ok(!discussText.includes('RAW_INPUT_SECRET_123'), 'raw tool input must be filtered from API');
    assert.ok(!discussText.includes('RAW_OUTPUT_SECRET_456'), 'raw tool output must be filtered from API');
    assert.ok(!discussText.includes('sess_secret_'), 'raw session detail must be filtered from API');
    assert.ok(!discussText.includes('transcriptRef'), 'transcriptRef must not appear in interactive API');
    const discussJson = JSON.parse(discussText) as {
      result: { summary: string; status: string; events: Array<Record<string, unknown>> };
      events: Array<Record<string, unknown>>;
    };
    assert.equal(discussJson.result.status, 'completed');
    assert.equal(discussJson.result.summary, 'Safe visible reply for user.');
    assert.ok(discussJson.events.every(e => e.type !== 'thought'));
    assert.ok(discussJson.events.every(e => !('input' in e) && !('output' in e) && !('detail' in e)));
    assert.ok(discussJson.events.some(e => e.type === 'permission' && e.allowed === false));
    assert.ok(discussJson.events.some(e => e.type === 'tool_call' && e.name === 'inspect train.py'));
    assert.ok(discussJson.events.some(e => e.type === 'tool_result' && e.name === 'inspect train.py'));
    assert.ok(discussJson.events.some(e => e.type === 'status' && e.state === 'session_started'));

    // 2. Plan mode (completed), Act mode (completed, paused, failed, cancelled)
    for (const reqBody of [
      { prompt: 'Plan next step', mode: 'plan', study_id: study.id },
      { prompt: 'Run act turn', mode: 'act', study_id: study.id },
      { prompt: 'PAUSE_NOW', mode: 'act', study_id: study.id },
      { prompt: 'CRASH_NOW', mode: 'act', study_id: study.id },
    ]) {
      const r = await authedPost('/api/chat/turn', reqBody);
      assert.equal(r.status, 200);
    }

    // 3. Cancelled interactive turn via POST /api/chat/cancel
    const cancelTurnId = 'turn-cancel-acp';
    const slowPromise = authedPost('/api/chat/turn', {
      prompt: 'SLEEP_FOREVER',
      mode: 'act',
      study_id: study.id,
      client_id: 'tab-sanitize',
      turn_id: cancelTurnId,
    });
    await new Promise(r => setTimeout(r, 150));
    const cancelRes = await authedPost('/api/chat/cancel', { turn_id: cancelTurnId });
    assert.equal(cancelRes.status, 200);
    const cancelJson = (await cancelRes.json()) as { cancelled: boolean; turn_ids: string[] };
    assert.equal(cancelJson.cancelled, true);
    assert.deepEqual(cancelJson.turn_ids, [cancelTurnId]);
    const slowRes = await slowPromise;
    assert.equal(slowRes.status, 200);
    const slowJson = (await slowRes.json()) as { result: { status: string } };
    assert.equal(slowJson.result.status, 'cancelled');

    await new Promise(r => setTimeout(r, 80));
    sseAbort.abort();
    await sseTask;
    const sseOutput = sseChunks.join('');
    assert.ok(sseOutput.includes('event: chat_event'), 'safe chat_event frames must be preserved on SSE');
    assert.ok(!sseOutput.includes('SECRET_HIDDEN_THOUGHT_XYZ'), 'hidden thought must never appear on SSE');
    assert.ok(!sseOutput.includes('RAW_INPUT_SECRET_123'), 'raw tool input must never appear on SSE');
    assert.ok(!sseOutput.includes('RAW_OUTPUT_SECRET_456'), 'raw tool output must never appear on SSE');
    assert.ok(!sseOutput.includes('sess_secret_'), 'raw status detail must never appear on SSE');

    // Verify ZERO new files in .mlstack/transcripts/ and legacy file untouched!
    assert.deepEqual(readdirSync(transcriptsDir), ['legacy-keep.jsonl']);
    assert.equal(readFileSync(legacyFile, 'utf8'), '{"legacy":true}\n');

    // Verify direct adapter in discuss mode ALSO writes zero transcripts, while autonomous act mode keeps evidence separate.
    const directDiscuss = await adapter.runTurn({
      worktreeDir: dir,
      statePacket: { study: { id: study.id } } as unknown as AgentTurnRequest['statePacket'],
      prompt: 'Read only check',
      permissions: { mode: 'discuss', mutable_paths: [], immutable_paths: [], allow_execution: false },
      timeout: 15,
    });
    assert.equal(directDiscuss.transcriptRef, null);
    assert.deepEqual(readdirSync(transcriptsDir), ['legacy-keep.jsonl']);

    const directAutoAct = await adapter.runTurn({
      worktreeDir: dir,
      statePacket: { study: { id: study.id } } as unknown as AgentTurnRequest['statePacket'],
      prompt: 'Autonomous act turn',
      permissions: { mode: 'act', mutable_paths: ['train.py'], immutable_paths: ['eval.py'], allow_execution: true },
      timeout: 15,
    });
    assert.ok(directAutoAct.transcriptRef && existsSync(join(dir, directAutoAct.transcriptRef)));
    assert.equal(readFileSync(legacyFile, 'utf8'), '{"legacy":true}\n');
  } finally {
    await handle.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});

test('Sprint 11.1 (2): POST /api/chat/turn fails closed on invalid, missing, or unreadable study context while preserving explicit no-study onboarding', async () => {
  const uninitDir = mkdtempSync(join(tmpdir(), 'mlstack-s111-uninit-'));
  let adapterCalls = 0;
  const spyAdapter: AgentAdapter = {
    name: 'spy-adapter',
    async runTurn(req: AgentTurnRequest): Promise<AgentTurnResult> {
      adapterCalls += 1;
      return {
        summary: `seen:${req.statePacket.study.id}`,
        status: 'completed',
        transcriptRef: null,
        events: [],
      };
    },
  };

  const uninitHandle = await createWorkbenchServer({
    projectRoot: uninitDir,
    port: 0,
    adapter: spyAdapter,
  });

  const post = (url: string, tok: string, body: Record<string, unknown>) =>
    fetch(`${url}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': tok },
      body: JSON.stringify(body),
    });

  try {
    // Explicit no-study onboarding (omitted study_id & null study_id) succeeds on uninitialized repo
    const rOmitted = await post(uninitHandle.url, uninitHandle.token, { prompt: 'Onboard me', mode: 'discuss' });
    assert.equal(rOmitted.status, 200);
    const rNull = await post(uninitHandle.url, uninitHandle.token, { prompt: 'Onboard me', mode: 'discuss', study_id: null });
    assert.equal(rNull.status, 200);
    assert.equal(adapterCalls, 2);

    // Invalid study_id shapes fail closed (400) without invoking adapter
    for (const badId of ['', '   ', 123, {}]) {
      const rBad = await post(uninitHandle.url, uninitHandle.token, { prompt: 'Hi', mode: 'discuss', study_id: badId });
      assert.equal(rBad.status, 400);
    }
    // Missing ledger with supplied study_id fails closed (404) without invoking adapter
    const rNoLedger = await post(uninitHandle.url, uninitHandle.token, { prompt: 'Hi', mode: 'discuss', study_id: 'study-missing' });
    assert.equal(rNoLedger.status, 404);
    assert.equal(adapterCalls, 2, 'adapter must not run when study context fails closed');
  } finally {
    await uninitHandle.close();
    rmSync(uninitDir, { recursive: true, force: true });
  }

  // Initialized repo: valid study succeeds, missing study fails 404, corrupt ledger fails 500
  const { dir } = setupSampleRepo();
  const store = new Store(dir);
  const study = createStudy(store, 'Real Study', 'Valid study context');
  store.close();

  const initHandle = await createWorkbenchServer({
    projectRoot: dir,
    port: 0,
    adapter: spyAdapter,
  });
  try {
    const rValid = await post(initHandle.url, initHandle.token, { prompt: 'Check', mode: 'discuss', study_id: study.id });
    assert.equal(rValid.status, 200);
    const validJson = (await rValid.json()) as { result: { summary: string } };
    assert.equal(validJson.result.summary, `seen:${study.id}`);

    const callsBeforeErrors = adapterCalls;
    const rMissing = await post(initHandle.url, initHandle.token, { prompt: 'Check', mode: 'discuss', study_id: 'study-does-not-exist' });
    assert.equal(rMissing.status, 404);

    // Corrupt ledger.db to simulate unreadable study context
    writeFileSync(join(dir, '.mlstack', 'ledger.db'), 'NOT_A_VALID_SQLITE_DATABASE', 'utf8');
    const rCorrupt = await post(initHandle.url, initHandle.token, { prompt: 'Check', mode: 'discuss', study_id: study.id });
    assert.equal(rCorrupt.status, 500);
    assert.equal(adapterCalls, callsBeforeErrors, 'adapter must not run on missing or unreadable study');
  } finally {
    await initHandle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 11.1 (3): decision GET and repeated refreshes are strictly read-only while CLI export persists files', async () => {
  const { dir } = setupSampleRepo();
  const store = new Store(dir);
  // Take the read-only baseline after diagnostics and without detached telemetry writers.
  writeFileSync(join(dir, '.mlstack', 'sinks.json'), JSON.stringify({ sinks: ['fixture-local-only'] }));

  const initStudy = createStudy(store, 'Init', 'Baseline');
  const baseRun = propose(store, initStudy.id, {
    name: 'baseline',
    command: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    timeout_seconds: 60,
    source_files: ['train.py', 'eval.py'],
  });
  approve(store, baseRun.id);
  launch(store, baseRun.id);
  await settled(store, baseRun.id);

  const study = createAutonomousStudy(store, {
    title: 'ReadOnly Decision Study',
    hypothesis: 'Test read-only decision GET',
    root_run_id: baseRun.id,
    command_template: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 4,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 300,
  });
  approveAutonomousStudy(store, study.id);

  const cand = prepareAutonomousRun(store, study.id, {
    name: 'cand-readonly',
    parent_run_id: baseRun.id,
    command: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    timeout_seconds: 60,
  });
  writeFileSync(
    join(dir, cand.worktree_path!, 'train.py'),
    readFileSync(join(dir, cand.worktree_path!, 'train.py'), 'utf8').replace('0.01', '0.05'),
    'utf8',
  );
  launch(store, cand.id);
  await settled(store, cand.id);
  const eventsBefore = store.events({ limit: 500 }).length;
  store.close();

  const studyFilesDir = join(dir, '.mlstack', 'studies', study.id);
  assert.equal(existsSync(studyFilesDir), false, 'no decision patch dir should exist before GET');

  const handle = await createWorkbenchServer({ ...desktopSession(), projectRoot: dir, port: 0, mockAcp: true });
  try {
    // Verify full read-only workbench rendering pass (HTML + all read endpoints + prepare endpoints)
    // writes ZERO files under .mlstack/studies/ or .mlstack/transcripts/ and mutates ZERO ledger events.
    const indexHtmlRes = await fetch(`${handle.url}/`);
    assert.equal(indexHtmlRes.status, 200);
    const indexHtml = await indexHtmlRes.text();
    assert.ok(indexHtml.includes('MLStack Workbench'));

    for (const roPath of [
      '/api/health',
      '/api/status',
      '/api/studies',
      `/api/studies/${study.id}`,
      `/api/studies/${study.id}/readiness`,
      `/api/studies/${study.id}/tree`,
      `/api/studies/${study.id}/report-data`,
      `/api/runs/${cand.id}/diff`,
      `/api/runs/${cand.id}/logs`,
    ]) {
      const r = await fetch(`${handle.url}${roPath}`);
      assert.equal(r.status, 200, `read-only endpoint ${roPath} should return 200`);
    }

    const prepApplyRo = await fetch(`${handle.url}/api/studies/${study.id}/apply/prepare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify({ run_id: cand.id }),
    });
    assert.equal(prepApplyRo.status, 200);

    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${handle.url}/api/studies/${study.id}/decision`);
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        report: {
          recommended_run: { id: string } | null;
          review_patch_path: string | null;
          diff_stats: { files_changed: number; lines_added: number; lines_removed: number } | null;
        };
        patch: string | null;
      };
      assert.equal(json.report.recommended_run?.id, cand.id);
      assert.equal(json.report.review_patch_path, null, 'read-only preview must not write or advertise a persisted patch path');
      assert.ok(json.report.diff_stats && json.report.diff_stats.files_changed >= 1);
      assert.ok(json.patch && json.patch.includes('0.05'), 'in-memory patch preview must be returned');
    }

    assert.equal(existsSync(studyFilesDir), false, 'read-only rendering & GET /decision must write zero files under .mlstack/studies/');
    assert.equal(existsSync(join(dir, '.mlstack', 'transcripts')), false, 'read-only rendering must create no transcripts dir');

    const roStore = new Store(dir, { readOnly: true });
    assert.equal(roStore.events({ limit: 500 }).length, eventsBefore, 'GET /decision must not mutate ledger events');
    roStore.close();

    // Explicit CLI export (`mlctl study decision`) still persists decision-report.md and patch file
    const cliRes = await runMlctl(['study', 'decision', study.id, '--project', dir]);
    assert.equal(cliRes.code, 0);
    const cliOut = cliRes.output as { markdown_path: string; patch_path: string | null };
    assert.ok(existsSync(join(dir, cliOut.markdown_path)));
    assert.ok(cliOut.patch_path && existsSync(join(dir, cliOut.patch_path)));
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 11.1 (4): bound study, unlock, and apply approvals reject stale, mismatched, expired, and replayed confirmations', async () => {
  const { dir, mainHead } = setupSampleRepo();
  const store = new Store(dir);

  const initStudy = createStudy(store, 'Init', 'Baseline');
  const baseRun = propose(store, initStudy.id, {
    name: 'baseline',
    command: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    timeout_seconds: 60,
    source_files: ['train.py', 'eval.py'],
  });
  approve(store, baseRun.id);
  launch(store, baseRun.id);
  await waitRunSettled(store, baseRun.id);

  const studyA = createAutonomousStudy(store, {
    title: 'Approval Binding Study A',
    hypothesis: 'Test approval TOCTOU binding',
    root_run_id: baseRun.id,
    command_template: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 6,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 600,
  });
  const studyB = createAutonomousStudy(store, {
    title: 'Approval Binding Study B',
    hypothesis: 'Cross-study mismatch check',
    root_run_id: baseRun.id,
    command_template: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 6,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 600,
  });

  const handle = await createWorkbenchServer({
    ...desktopSession(),
    projectRoot: dir,
    port: 0,
    mockAcp: true,
    approvalTtlMs: 2500,
  });

  const post = (path: string, body: Record<string, unknown>) =>
    fetch(`${handle.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify(body),
    });

  try {
    // --- Study Approval Binding ---
    const prep1 = (await (await post(`/api/studies/${studyA.id}/approve/prepare`, {})).json()) as {
      approval_id: string;
      binding: { approval_digest: string; immutable_digest: string; base_ref_sha: string };
    };

    // Cross-study submission rejected (409)
    const crossStudyRes = await post(`/api/studies/${studyB.id}/approve`, {
      confirmed: true,
      approval_id: prep1.approval_id,
    });
    assert.equal(crossStudyRes.status, 409);

    // Mutate study config in ledger during human wait -> stale approval rejected (409)
    const prep2 = (await (await post(`/api/studies/${studyA.id}/approve/prepare`, {})).json()) as {
      approval_id: string;
      binding: { approval_digest: string; immutable_digest: string };
    };
    const mutated = store.study(studyA.id);
    mutated.config!.max_runs = 99;
    store.put('studies', mutated);

    const staleStudyApprove = await post(`/api/studies/${studyA.id}/approve`, {
      confirmed: true,
      approval_id: prep2.approval_id,
      approval_digest: prep2.binding.approval_digest,
      immutable_digest: prep2.binding.immutable_digest,
    });
    assert.equal(staleStudyApprove.status, 409);
    assert.equal(store.study(studyA.id).config?.approved_at, null);

    // Prepare fresh -> approve succeeds (200) -> replay fails (409)
    const prep3 = (await (await post(`/api/studies/${studyA.id}/approve/prepare`, {})).json()) as {
      approval_id: string;
      binding: { approval_digest: string; immutable_digest: string };
    };
    const okApprove = await post(`/api/studies/${studyA.id}/approve`, {
      confirmed: true,
      approval_id: prep3.approval_id,
      approval_digest: prep3.binding.approval_digest,
      immutable_digest: prep3.binding.immutable_digest,
    });
    assert.equal(okApprove.status, 200);
    const replayApprove = await post(`/api/studies/${studyA.id}/approve`, {
      confirmed: true,
      approval_id: prep3.approval_id,
    });
    assert.equal(replayApprove.status, 409);

    // --- Unlock Approval Binding ---
    const patchFile1 = join(dir, 'unlock1.patch');
    writeFileSync(
      patchFile1,
      `--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-SCORE_OFFSET = 0.0\n+SCORE_OFFSET = 0.01\n`,
      'utf8',
    );
    const patchFile2 = join(dir, 'unlock2.patch');
    writeFileSync(
      patchFile2,
      `--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-SCORE_OFFSET = 0.0\n+SCORE_OFFSET = 0.02\n`,
      'utf8',
    );
    proposeStudyUnlock(store, studyA.id, 'unlock1.patch', 'Fix offset v1', 'test');
    const prepUnlock1 = (await (await post(`/api/studies/${studyA.id}/approve-unlock/prepare`, {})).json()) as {
      approval_id: string;
      binding: { unlock_id: string; patch_sha256: string };
      patch_preview: string;
    };
    assert.ok(prepUnlock1.patch_preview.includes('SCORE_OFFSET = 0.01'));

    // Replace unlock proposal while human modal is open -> stale unlock approval fails closed (409)
    rejectStudyUnlock(store, studyA.id, 'Replaced');
    proposeStudyUnlock(store, studyA.id, 'unlock2.patch', 'Fix offset v2', 'test');
    const staleUnlockRes = await post(`/api/studies/${studyA.id}/approve-unlock`, {
      confirmed: true,
      approval_id: prepUnlock1.approval_id,
      unlock_id: prepUnlock1.binding.unlock_id,
      patch_sha256: prepUnlock1.binding.patch_sha256,
    });
    assert.equal(staleUnlockRes.status, 409);
    assert.equal(store.study(studyA.id).protocol_epoch, 1, 'epoch must not bump on stale unlock');

    // Prepare fresh unlock2 -> approve succeeds (epoch 1 -> 2) -> replay fails (409)
    const prepUnlock2 = (await (await post(`/api/studies/${studyA.id}/approve-unlock/prepare`, {})).json()) as {
      approval_id: string;
      binding: { unlock_id: string; patch_sha256: string };
    };
    const okUnlock = await post(`/api/studies/${studyA.id}/approve-unlock`, {
      confirmed: true,
      approval_id: prepUnlock2.approval_id,
      unlock_id: prepUnlock2.binding.unlock_id,
      patch_sha256: prepUnlock2.binding.patch_sha256,
    });
    assert.equal(okUnlock.status, 200);
    assert.equal(store.study(studyA.id).protocol_epoch, 2);

    const replayUnlock = await post(`/api/studies/${studyA.id}/approve-unlock`, {
      confirmed: true,
      approval_id: prepUnlock2.approval_id,
    });
    assert.equal(replayUnlock.status, 409);

    // --- Apply Approval Binding (never approve a different run than the diff reviewed) ---
    const makeCand = async (name: string, lrLiteral: string) => {
      const r = prepareAutonomousRun(store, studyA.id, {
        name,
        command: ['python3', 'train.py'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
        timeout_seconds: 60,
      });
      writeFileSync(
        join(dir, r.worktree_path!, 'train.py'),
        readFileSync(join(dir, r.worktree_path!, 'train.py'), 'utf8').replace('0.01', lrLiteral),
        'utf8',
      );
      launch(store, r.id);
      await waitRunSettled(store, r.id);
      return store.run(r.id);
    };

    const candA = await makeCand('cand-a', '0.03');
    const candB = await makeCand('cand-b', '0.05');

    // Prepare review for candA, then attempt to submit with run_id=candB -> rejected 409!
    const prepApplyA = (await (await post(`/api/studies/${studyA.id}/apply/prepare`, { run_id: candA.id })).json()) as {
      approval_id: string;
      binding: { run_id: string; branch: string; patch_sha256: string };
      patch: string;
    };
    assert.ok(prepApplyA.patch.includes('0.03'));
    const wrongRunApply = await post(`/api/studies/${studyA.id}/apply`, {
      confirmed: true,
      approval_id: prepApplyA.approval_id,
      run_id: candB.id,
    });
    assert.equal(wrongRunApply.status, 409);

    // Prepare review for candA, then mutate candA's branch commit during human wait -> rejected 409!
    const prepApplyA2 = (await (await post(`/api/studies/${studyA.id}/apply/prepare`, { run_id: candA.id })).json()) as {
      approval_id: string;
      binding: { run_id: string; branch: string; patch_sha256: string };
    };
    const candAWt = join(dir, candA.worktree_path!);
    writeFileSync(join(candAWt, 'train.py'), '# mutated after review\n', 'utf8');
    execFileSync('git', ['add', 'train.py'], { cwd: candAWt, stdio: ['ignore', 'pipe', 'pipe'] });
    execFileSync('git', ['commit', '-m', 'mutate branch after review'], { cwd: candAWt, stdio: ['ignore', 'pipe', 'pipe'] });

    const staleBranchApply = await post(`/api/studies/${studyA.id}/apply`, {
      confirmed: true,
      approval_id: prepApplyA2.approval_id,
      run_id: candA.id,
      branch: prepApplyA2.binding.branch,
      patch_sha256: prepApplyA2.binding.patch_sha256,
    });
    assert.equal(staleBranchApply.status, 409);

    // Prepare review for candB -> apply succeeds (200) -> replay fails (409), main untouched!
    const prepApplyB = (await (await post(`/api/studies/${studyA.id}/apply/prepare`, { run_id: candB.id })).json()) as {
      approval_id: string;
      binding: { run_id: string; branch: string; patch_sha256: string };
    };
    const okApplyB = await post(`/api/studies/${studyA.id}/apply`, {
      confirmed: true,
      approval_id: prepApplyB.approval_id,
      run_id: candB.id,
      branch: prepApplyB.binding.branch,
      patch_sha256: prepApplyB.binding.patch_sha256,
    });
    assert.equal(okApplyB.status, 200);
    const replayApplyB = await post(`/api/studies/${studyA.id}/apply`, {
      confirmed: true,
      approval_id: prepApplyB.approval_id,
      run_id: candB.id,
    });
    assert.equal(replayApplyB.status, 409);
    assert.equal(execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim(), mainHead);
  } finally {
    await handle.close();
  }

  // Expired approval TTL check (short TTL server)
  const shortHandle = await createWorkbenchServer({
    ...desktopSession(),
    projectRoot: dir,
    port: 0,
    mockAcp: true,
    approvalTtlMs: 80,
  });
  try {
    const prepExp = (await (
      await fetch(`${shortHandle.url}/api/studies/${studyB.id}/approve/prepare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': shortHandle.token },
        body: JSON.stringify({}),
      })
    ).json()) as { approval_id: string };
    await new Promise(r => setTimeout(r, 140));
    const expiredRes = await fetch(`${shortHandle.url}/api/studies/${studyB.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': shortHandle.token },
      body: JSON.stringify({ confirmed: true, approval_id: prepExp.approval_id }),
    });
    assert.equal(expiredRes.status, 409);
  } finally {
    await shortHandle.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 11.1 (5): paused vs running status, zero dispatch after stop, and detached jobs remain independent', async () => {
  const { dir } = setupSampleRepo();
  const store = new Store(dir);

  const initStudy = createStudy(store, 'Init', 'Baseline');
  const baseRun = propose(store, initStudy.id, {
    name: 'baseline',
    command: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    timeout_seconds: 60,
    source_files: ['train.py', 'eval.py'],
  });
  approve(store, baseRun.id);
  launch(store, baseRun.id);
  await waitRunSettled(store, baseRun.id);

  // Start an independent detached long-running job (10s) to prove Auto Mode pause/stop/chat cancel never kill it.
  const detachedRun = propose(store, initStudy.id, {
    name: 'detached-sleeper',
    command: ['python3', '-c', 'import time; time.sleep(10)'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    timeout_seconds: 30,
    source_files: ['train.py'],
  });
  approve(store, detachedRun.id);
  launch(store, detachedRun.id);

  const study = createAutonomousStudy(store, {
    title: 'Lifecycle Study',
    hypothesis: 'Verify paused vs running and no-dispatch-after-stop',
    root_run_id: baseRun.id,
    command_template: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 5,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 300,
    max_concurrent_runs: 2,
  });
  approveAutonomousStudy(store, study.id);
  steerStudy(store, study.id, 'Retain this steering note if aborted', 'tester');

  // Barrier adapter that deliberately returns a proposal even after signal abort,
  // testing that Auto Mode MUST NOT dispatch or consume steering notes after stop.
  const barrier: { release: (() => void) | null; entered: (() => void) | null } = {
    release: null,
    entered: null,
  };
  const turnEntered = new Promise<void>(r => {
    barrier.entered = r;
  });
  let modeBehavior: 'propose_after_barrier' | 'idle_after_pause' = 'propose_after_barrier';

  const barrierAdapter: AgentAdapter = {
    name: 'barrier-test-adapter',
    async runTurn(req: AgentTurnRequest): Promise<AgentTurnResult> {
      req.onEvent?.({
        type: 'thought',
        text: 'AUTO_SECRET_THOUGHT_DO_NOT_LEAK',
        timestamp: new Date().toISOString(),
      });
      req.onEvent?.({
        type: 'tool_call',
        callId: 'auto-tc-1',
        name: 'auto_probe',
        status: 'in_progress',
        input: { secret: 'AUTO_SECRET_INPUT_DO_NOT_LEAK' },
        timestamp: new Date().toISOString(),
      });
      for (const text of ['token=', 'AUTO_SPLIT_SECRET visible ']) {
        req.onEvent?.({ type: 'message', text, timestamp: new Date().toISOString() });
      }
      if (modeBehavior === 'propose_after_barrier') {
        barrier.entered?.();
        await new Promise<void>(resolve => {
          barrier.release = resolve;
          setTimeout(resolve, 4000);
        });
        return {
          summary: 'Returned proposal late after stop',
          status: 'proposed',
          proposedRunSpec: { name: 'must-not-dispatch' },
          proposedRuns: [{ name: 'must-not-dispatch' }],
          transcriptRef: null,
          events: [],
        };
      }
      // Wait briefly while respecting abort for pause/resume test
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, 2500);
        req.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      });
      return {
        summary: req.signal?.aborted ? 'Cancelled' : 'Idle',
        status: req.signal?.aborted ? 'cancelled' : 'completed',
        transcriptRef: null,
        events: [],
      };
    },
  };

  const handle = await createWorkbenchServer({
    projectRoot: dir,
    port: 0,
    mockAcp: true,
    adapter: barrierAdapter,
    ssePollIntervalMs: 60,
  });

  const post = (path: string, body: Record<string, unknown>) =>
    fetch(`${handle.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify(body),
    });

  try {
    // Capture SSE during Auto Mode to verify auto_mode_turn_event separation & sanitization
    const autoSseAbort = new AbortController();
    const autoSseChunks: string[] = [];
    const autoSseTask = (async () => {
      const res = await fetch(`${handle.url}/api/events/stream?client_id=tab-auto&study=${study.id}`, {
        signal: autoSseAbort.signal,
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          autoSseChunks.push(decoder.decode(value, { stream: true }));
        }
      } catch {
        /* aborted */
      }
    })();
    await new Promise(r => setTimeout(r, 80));

    // 1. Start Auto Mode -> stop while turn is in flight -> release late proposal -> ZERO runs dispatched!
    const runsBefore = store.runsForStudy(study.id).length;
    const startRes = await post(`/api/studies/${study.id}/auto-mode/start`, { max_turns: 2, wait_on_pause: true });
    assert.equal(startRes.status, 200);
    await turnEntered;

    const stopPromise = post(`/api/studies/${study.id}/auto-mode/stop`, {});
    await new Promise(r => setTimeout(r, 40));
    barrier.release?.();
    const stopRes = await stopPromise;
    assert.equal(stopRes.status, 200);
    autoSseAbort.abort();
    await autoSseTask;
    const autoSseOut = autoSseChunks.join('');
    assert.ok(autoSseOut.includes('event: auto_mode_turn_event'), 'Auto Mode turn events must use dedicated auto_mode_turn_event');
    assert.ok(!autoSseOut.includes('event: chat_event'), 'Auto Mode turn events must never bleed into interactive chat_event');
    assert.ok(!autoSseOut.includes('AUTO_SECRET_THOUGHT_DO_NOT_LEAK'), 'Auto Mode SSE must strip hidden thoughts');
    assert.match(autoSseOut, /\[redacted\] visible/);
    assert.doesNotMatch(autoSseOut, /AUTO_SPLIT_SECRET/);
    assert.ok(!autoSseOut.includes('AUTO_SECRET_INPUT_DO_NOT_LEAK'), 'Auto Mode SSE must strip raw tool input');
    const stopJson = (await stopRes.json()) as {
      stopped: boolean;
      auto_mode: { state: string; running: boolean; loop_active: boolean; last_stopped_reason: string | null };
    };
    assert.equal(stopJson.stopped, true);
    assert.equal(stopJson.auto_mode.running, false);
    assert.equal(stopJson.auto_mode.loop_active, false);
    assert.equal(stopJson.auto_mode.last_stopped_reason, 'aborted');

    assert.equal(store.runsForStudy(study.id).length, runsBefore, 'no run may be prepared or dispatched after stop');
    const notesAfterAbort = store.study(study.id).steering_notes ?? [];
    assert.equal(notesAfterAbort.filter(n => !n.consumed_at).length, 1, 'steering note must not be consumed on aborted turn');

    // 2. Paused vs Running status accuracy: pause study while Auto Mode is alive (wait_on_pause=true)
    modeBehavior = 'idle_after_pause';
    const start2 = await post(`/api/studies/${study.id}/auto-mode/start`, { max_turns: 2, wait_on_pause: true });
    assert.equal(start2.status, 200);

    const pauseRes = await post(`/api/studies/${study.id}/pause`, { reason: 'Human review' });
    assert.equal(pauseRes.status, 200);
    const pauseJson = (await pauseRes.json()) as {
      study: { status: string };
      auto_mode: { state: string; running: boolean; paused: boolean; loop_active: boolean };
    };
    assert.equal(pauseJson.study.status, 'paused');
    assert.equal(pauseJson.auto_mode.state, 'paused');
    assert.equal(pauseJson.auto_mode.paused, true);
    assert.equal(pauseJson.auto_mode.running, false, 'paused Auto Mode must NEVER report running=true');
    assert.equal(pauseJson.auto_mode.loop_active, true);

    const statusJson = (await (await fetch(`${handle.url}/api/status`)).json()) as {
      auto_mode: Record<string, { state: string; running: boolean; paused: boolean; loop_active: boolean }>;
    };
    assert.equal(statusJson.auto_mode[study.id]?.state, 'paused');
    assert.equal(statusJson.auto_mode[study.id]?.running, false);
    assert.equal(statusJson.auto_mode[study.id]?.paused, true);

    // Resume returns state to running
    const resumeRes = await post(`/api/studies/${study.id}/resume`, { reason: 'Go' });
    assert.equal(resumeRes.status, 200);
    const resumeJson = (await resumeRes.json()) as {
      auto_mode: { state: string; running: boolean; paused: boolean };
    };
    assert.equal(resumeJson.auto_mode.state, 'running');
    assert.equal(resumeJson.auto_mode.running, true);
    assert.equal(resumeJson.auto_mode.paused, false);

    // Stop study + Auto Mode -> detached job remains active & distinct!
    const stopStudyRes = await post(`/api/studies/${study.id}/stop`, { reason: 'Done' });
    assert.equal(stopStudyRes.status, 200);
    assert.equal(store.run(detachedRun.id).status, 'active', 'detached job must stay active after Auto Mode/study stop');

    // Explicit per-run cancel cancels the detached job cleanly
    const cancelDetached = await post(`/api/runs/${detachedRun.id}/cancel`, {});
    assert.equal(cancelDetached.status, 200);
    await waitRunSettled(store, detachedRun.id);
    assert.notEqual(store.run(detachedRun.id).status, 'active');
  } finally {
    await handle.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 11.1 (6): SSE isolates tabs, studies, and interactive vs auto events; UI state guards navigation races, modal dismissal, and failed steering drafts', async () => {
  const { dir } = setupSampleRepo();
  const store = new Store(dir);
  const studyA = createStudy(store, 'Study A', 'Isolation A');
  const studyB = createStudy(store, 'Study B', 'Isolation B');
  store.close();

  const handle = await createWorkbenchServer({
    projectRoot: dir,
    port: 0,
    mockAcp: true,
    ssePollIntervalMs: 60,
  });

  const openSse = (query: string) => {
    const abort = new AbortController();
    const chunks: string[] = [];
    const done = (async () => {
      const res = await fetch(`${handle.url}/api/events/stream?${query}`, { signal: abort.signal });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done: eof, value } = await reader.read();
          if (eof) break;
          chunks.push(decoder.decode(value, { stream: true }));
        }
      } catch {
        /* aborted */
      }
      return chunks.join('');
    })();
    return { abort, done };
  };

  try {
    const tab1StudyA = openSse(`since=0&client_id=tab-1&study=${studyA.id}`);
    const tab2StudyA = openSse(`since=0&client_id=tab-2&study=${studyA.id}`);
    const tab1StudyB = openSse(`since=0&client_id=tab-1&study=${studyB.id}`);

    await new Promise(r => setTimeout(r, 120));

    // Interactive chat from tab-1 on studyA
    const chatRes = await fetch(`${handle.url}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify({
        prompt: 'Check Study A',
        mode: 'discuss',
        study_id: studyA.id,
        client_id: 'tab-1',
        turn_id: 'turn-tab1-a',
      }),
    });
    assert.equal(chatRes.status, 200);

    // Steering WAL event on studyB
    const steerRes = await fetch(`${handle.url}/api/studies/${studyB.id}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify({ note: 'Study B only note' }),
    });
    assert.equal(steerRes.status, 200);

    await new Promise(r => setTimeout(r, 220));
    tab1StudyA.abort.abort();
    tab2StudyA.abort.abort();
    tab1StudyB.abort.abort();

    const [out1A, out2A, out1B] = await Promise.all([tab1StudyA.done, tab2StudyA.done, tab1StudyB.done]);
    assert.ok(out1A.includes('turn-tab1-a'), 'tab-1/studyA must receive its own interactive chat_event');
    assert.ok(!out2A.includes('turn-tab1-a'), 'tab-2 must NOT receive tab-1 interactive chat_event');
    assert.ok(!out1B.includes('turn-tab1-a'), 'studyB stream must NOT receive studyA interactive chat_event');

    assert.ok(out1B.includes('Study B only note'), 'studyB stream must receive studyB WAL event');
    assert.ok(!out1A.includes('Study B only note'), 'studyA stream must NOT receive studyB WAL event');
    assert.ok(!out2A.includes('Study B only note'), 'studyA stream (tab-2) must NOT receive studyB WAL event');
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // --- Deterministic Frontend State & Navigation Race Regressions ---
  // 1. Stale async study/run fetches discarded after navigation
  const guard = new AsyncEpochGuard();
  const studyAFetch = guard.begin('studyDetails');
  const studyBFetch = guard.begin('studyDetails');
  assert.equal(studyAFetch.isCurrent(), false, 'stale Study A fetch must be invalidated by Study B navigation');
  assert.equal(studyBFetch.isCurrent(), true);

  // 2. Stale approval prepare discarded on navigation
  const prepToken = guard.begin('approvalPrepare').token;
  assert.equal(shouldAcceptPreparedApproval('study-A', 'study-A', prepToken, guard.current('approvalPrepare')), true);
  guard.invalidate('approvalPrepare');
  assert.equal(shouldAcceptPreparedApproval('study-B', 'study-A', prepToken, guard.current('approvalPrepare')), false);
  assert.equal(shouldAcceptPreparedApproval('study-A', 'study-A', prepToken, guard.current('approvalPrepare')), false);

  // 3. Scoped chat messages, drafts, and SSE event isolation across studies, tabs, interactive vs auto
  let chat = createScopedChatState();
  const scopeA = studyScopeKey('study-A');
  const scopeB = studyScopeKey('study-B');
  chat = setScopedChatDraft(chat, scopeA, 'Draft for A');
  chat = setScopedChatDraft(chat, scopeB, 'Draft for B');
  assert.equal(chat.draftByScope[scopeA], 'Draft for A');
  assert.equal(chat.draftByScope[scopeB], 'Draft for B');

  chat = beginScopedChatTurn(chat, scopeA, 'turn-A', {
    id: 'u-1',
    role: 'user',
    mode: 'discuss',
    text: 'Hello A',
    timestamp: '2026-12-15T00:00:00Z',
  });
  // Auto Mode event rejected from interactive chat
  chat = acceptScopedChatSseEvent(
    chat,
    {
      study_id: 'study-A',
      source: 'auto_mode',
      client_id: 'tab-1',
      turn_id: 'turn-A',
      event: { type: 'status', state: 'session_started', timestamp: '2026-12-15T00:00:01Z' },
    },
    'tab-1',
  );
  // Other tab's event rejected
  chat = acceptScopedChatSseEvent(
    chat,
    {
      study_id: 'study-A',
      source: 'chat',
      client_id: 'tab-2',
      turn_id: 'turn-A',
      event: { type: 'status', state: 'session_started', timestamp: '2026-12-15T00:00:01Z' },
    },
    'tab-1',
  );
  // Matching tab + scope + active turn accepted
  chat = acceptScopedChatSseEvent(
    chat,
    {
      study_id: 'study-A',
      source: 'chat',
      client_id: 'tab-1',
      turn_id: 'turn-A',
      event: { type: 'tool_call', name: 'read_file', status: 'in_progress', timestamp: '2026-12-15T00:00:01Z' },
    },
    'tab-1',
  );
  assert.equal(chat.liveEventsByScope[scopeA]?.length, 1);
  assert.equal(chat.liveEventsByScope[scopeB], undefined);

  chat = finishScopedChatTurn(chat, scopeA, 'turn-A', {
    id: 'a-1',
    role: 'assistant',
    mode: 'discuss',
    text: 'Reply for A',
    timestamp: '2026-12-15T00:00:02Z',
  });
  assert.equal(chat.messagesByScope[scopeA]?.length, 2);
  assert.equal(chat.messagesByScope[scopeB], undefined);

  // 4. Failed steering note retained; successful steering note clears only that study's matching draft
  let steer = createScopedSteeringState();
  steer = setScopedSteeringDraft(steer, 'study-A', 'Try cosine lr schedule');
  steer = setScopedSteeringDraft(steer, 'study-B', 'Keep batch size 64');
  steer = commitScopedSteeringResult(steer, 'study-A', 'Try cosine lr schedule', false);
  assert.equal(steer.draftByStudy['study-A'], 'Try cosine lr schedule', 'failed steering note must be retained');
  steer = commitScopedSteeringResult(steer, 'study-A', 'Try cosine lr schedule', true);
  assert.equal(steer.draftByStudy['study-A'], '', 'succeeded steering note clears study-A draft');
  assert.equal(steer.draftByStudy['study-B'], 'Keep batch size 64', 'study-B steering draft stays untouched');

  // 5. Paused vs running display helper never labels paused Auto Mode as running
  const pausedDisplay = resolveAutoModeDisplay(
    { id: 'study-A', title: 'A', hypothesis: 'H', mode: 'autonomous', status: 'paused' },
    null,
    {
      study_id: 'study-A',
      state: 'paused',
      running: false,
      paused: true,
      stopping: false,
      loop_active: true,
      adapter_name: 'mock',
      started_at: '2026-12-15T00:00:00Z',
      finished_at: null,
      last_stopped_reason: null,
      last_error: null,
      turns_executed: 1,
    },
  );
  assert.equal(pausedDisplay.label, 'Auto Mode Paused');
  assert.equal(pausedDisplay.isRunning, false);
  assert.equal(pausedDisplay.isPaused, true);
  assert.equal(pausedDisplay.isLoopActive, true);
});
