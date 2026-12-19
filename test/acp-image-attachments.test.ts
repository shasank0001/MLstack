import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  UnsupportedAttachmentError,
  type AgentTurnAttachment,
  type StudyStatePacket,
} from '@mlstack/autonomy';
import { createDaemonServer } from '@mlstack/daemon';
import { AntigravityAcpAdapter } from '../integrations/agents/antigravity/index.js';

function makeDummyPacket(studyId = 'study_img_mock'): StudyStatePacket {
  return {
    schema_version: 1,
    iteration: 1,
    can_continue: true,
    next_action: 'ready_for_iteration',
    next_action_reason: 'Ready',
    study: {
      id: studyId,
      title: 'Image Mock Study',
      hypothesis: 'Verify native ACP image blocks',
      mode: 'autonomous',
      status: 'active',
      protocol_epoch: 1,
      root_run_id: null,
      base_ref: 'mlstack/study-img-base',
    },
    locks_and_budget: {
      command_template: ['python3', 'train.py'],
      eval_command_template: null,
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.py'],
      max_runs: 4,
      runs_used: 0,
      runs_remaining: 4,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 120,
      wall_time_used_sec: 0,
      wall_time_remaining_sec: 120,
      promote_after_seeds: 1,
      max_concurrent_runs: 1,
      effective_max_concurrent_runs: 1,
    },
    active_run_ids: [],
    best_run: null,
    latest_run: null,
    total_runs_in_study: 0,
    runs_tree_truncated: false,
    runs_tree: [],
    promotable_candidates: [],
    search_guidance: {
      stagnation_count: 0,
      pareto_frontier: [],
      dead_branches: [],
      recent_sibling_attempts: [],
      eval_peeks_warning: null,
      duplicate_digest_warning: null,
    },
    eval_peeks: [],
    research_summary: null,
    prompt: 'Analyze attached images',
  };
}

function makePngFixture(marker: string): Buffer {
  // Valid PNG magic header + IHDR-like chunk + unique marker payload for byte-level verification.
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]),
    Buffer.from(`MLSTACK-PNG-${marker}`, 'utf8'),
  ]);
}

function makeJpegFixture(marker: string): Buffer {
  // Valid JPEG magic header + unique marker payload.
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.from(`MLSTACK-JPG-${marker}`, 'utf8'),
    Buffer.from([0xff, 0xd9]),
  ]);
}

function writeImageMockAcpServer(
  dir: string,
  options: { imageCapability: boolean | 'omit'; logFile: string },
): string {
  const scriptPath = join(dir, `mock-acp-image-${String(options.imageCapability)}.mjs`);
  const agentCapabilities =
    options.imageCapability === 'omit'
      ? { loadSession: false }
      : { loadSession: false, promptCapabilities: { image: options.imageCapability, audio: false, embeddedContext: false } };

  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

const logFile = ${JSON.stringify(options.logFile)};
const agentCapabilities = ${JSON.stringify(agentCapabilities)};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let sessionCounter = 0;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method) return;

  if (msg.method === 'initialize') {
    appendFileSync(logFile, JSON.stringify({ method: 'initialize' }) + '\\n');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-image-acp', version: '1.0.0' },
        agentCapabilities,
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    sessionCounter += 1;
    const sessionId = 'img_sess_' + process.pid + '_' + sessionCounter;
    appendFileSync(logFile, JSON.stringify({ method: 'session/new', sessionId }) + '\\n');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
    return;
  }

  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    const blocks = Array.isArray(msg.params.prompt) ? msg.params.prompt : [];
    const summaryBlocks = blocks.map((b) => {
      if (b && b.type === 'image') {
        const decoded = Buffer.from(String(b.data ?? ''), 'base64');
        return {
          type: 'image',
          mimeType: b.mimeType,
          byteLength: decoded.length,
          sha256: createHash('sha256').update(decoded).digest('hex'),
          exactDataLength: String(b.data ?? '').length,
        };
      }
      return {
        type: b?.type ?? 'unknown',
        textLength: typeof b?.text === 'string' ? b.text.length : 0,
        textPreview: typeof b?.text === 'string' ? b.text : '',
      };
    });
    appendFileSync(logFile, JSON.stringify({ method: 'session/prompt', blocks: summaryBlocks }) + '\\n');

    const imgCount = summaryBlocks.filter((b) => b.type === 'image').length;
    const digests = summaryBlocks.filter((b) => b.type === 'image').map((b) => b.sha256.slice(0, 12)).join(',');
    const reply = imgCount > 0
      ? 'Inspected ' + imgCount + ' native image block(s) with digests: ' + digests
      : 'Processed text-only prompt cleanly.';

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn' },
    });
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function initSampleRepo(dir: string): string {
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(repo, 'train.py'), 'LR = 0.01\n');
  writeFileSync(join(repo, 'eval.py'), 'FIXED = 1\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Image Test'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'image@local'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
  return repo;
}

test('AntigravityAcpAdapter sends validated image bytes as native ACP image blocks when negotiated without persisting or echoing binary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-acp-img-ok-'));
  try {
    mkdirSync(join(dir, '.mlstack'), { recursive: true });
    const logFile = join(dir, 'acp-wire.jsonl');
    const mockServer = writeImageMockAcpServer(dir, { imageCapability: true, logFile });

    const pngBuf = makePngFixture('ALPHA-987654321');
    const jpgBuf = makeJpegFixture('BETA-123456789');
    const pngB64 = pngBuf.toString('base64');
    const jpgB64 = jpgBuf.toString('base64');
    const pngSha = createHash('sha256').update(pngBuf).digest('hex');
    const jpgSha = createHash('sha256').update(jpgBuf).digest('hex');

    const attachments: AgentTurnAttachment[] = [
      {
        name: 'loss-curve.png',
        mime_type: 'image/png',
        kind: 'image',
        size_bytes: pngBuf.length,
        sha256: pngSha,
        image_bytes: Uint8Array.from(pngBuf),
      },
      {
        name: 'confusion.jpg',
        mime_type: 'image/jpeg',
        kind: 'image',
        size_bytes: jpgBuf.length,
        sha256: jpgSha,
        image_bytes: Uint8Array.from(jpgBuf),
      },
    ];

    const adapter = new AntigravityAcpAdapter({
      executablePath: process.execPath,
      args: [mockServer],
    });

    const result = await adapter.runTurn({
      worktreeDir: dir,
      statePacket: makeDummyPacket(),
      prompt: 'Compare these two plots',
      attachments,
      permissions: {
        mode: 'act',
        mutable_paths: ['train.py'],
        immutable_paths: ['eval.py'],
        allow_execution: false,
      },
      timeout: 15,
    });

    assert.equal(result.status, 'completed');
    assert.match(result.summary, new RegExp(pngSha.slice(0, 12)));
    assert.match(result.summary, new RegExp(jpgSha.slice(0, 12)));
    assert.equal(result.summary.includes(pngB64), false, 'summary must never echo base64');
    assert.equal(result.summary.includes(jpgB64), false, 'summary must never echo base64');

    const wireEvents = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { method: string; blocks?: Array<Record<string, unknown>> });
    assert.deepEqual(
      wireEvents.map(e => e.method),
      ['initialize', 'session/new', 'session/prompt'],
    );
    const promptBlocks = wireEvents[2]!.blocks!;
    assert.equal(promptBlocks.length, 3);
    assert.equal(promptBlocks[0]?.type, 'text');
    assert.equal(String(promptBlocks[0]?.textPreview ?? '').includes(pngB64), false);
    assert.equal(String(promptBlocks[0]?.textPreview ?? '').includes(jpgB64), false);
    assert.deepEqual(promptBlocks[1], {
      type: 'image',
      mimeType: 'image/png',
      byteLength: pngBuf.length,
      sha256: pngSha,
      exactDataLength: pngB64.length,
    });
    assert.deepEqual(promptBlocks[2], {
      type: 'image',
      mimeType: 'image/jpeg',
      byteLength: jpgBuf.length,
      sha256: jpgSha,
      exactDataLength: jpgB64.length,
    });

    // Even when transcript persistence is enabled for non-discuss turns, no binary/base64 is persisted.
    assert.ok(result.transcriptRef);
    const transcriptContent = readFileSync(join(dir, result.transcriptRef), 'utf8');
    assert.equal(transcriptContent.includes(pngB64), false);
    assert.equal(transcriptContent.includes(jpgB64), false);
    assert.equal(transcriptContent.includes('MLSTACK-PNG-ALPHA'), false);
    assert.equal(transcriptContent.includes('MLSTACK-JPG-BETA'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AntigravityAcpAdapter explicitly refuses image attachments when promptCapabilities.image is unsupported or bytes are missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-acp-img-refuse-'));
  try {
    const pngBuf = makePngFixture('REFUSE-CHECK');
    const pngSha = createHash('sha256').update(pngBuf).digest('hex');

    for (const mode of [false, 'omit'] as const) {
      const logFile = join(dir, `wire-${String(mode)}.jsonl`);
      const mockServer = writeImageMockAcpServer(dir, { imageCapability: mode, logFile });
      const adapter = new AntigravityAcpAdapter({
        executablePath: process.execPath,
        args: [mockServer],
      });

      await assert.rejects(
        () =>
          adapter.runTurn({
            worktreeDir: dir,
            statePacket: makeDummyPacket(),
            prompt: 'Inspect this image',
            attachments: [
              {
                name: 'curve.png',
                mime_type: 'image/png',
                kind: 'image',
                size_bytes: pngBuf.length,
                sha256: pngSha,
                image_bytes: Uint8Array.from(pngBuf),
              },
            ],
            permissions: {
              mode: 'discuss',
              mutable_paths: [],
              immutable_paths: [],
              allow_execution: false,
            },
            timeout: 15,
            persistTranscript: false,
          }),
        (err: unknown) => {
          assert.ok(err instanceof UnsupportedAttachmentError);
          assert.equal(err.code, 'unsupported_attachment');
          assert.equal(err.statusCode, 422);
          return true;
        },
      );

      // Must stop right after initialize and never open a session or discard the image into session/prompt.
      const methods = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map(line => (JSON.parse(line) as { method: string }).method);
      assert.deepEqual(methods, ['initialize'], `unexpected RPC methods when imageCapability=${String(mode)}`);

      // Text-only attachments must still succeed against the same server.
      const textOnly = await adapter.runTurn({
        worktreeDir: dir,
        statePacket: makeDummyPacket(),
        prompt: 'Inspect this text note',
        attachments: [
          {
            name: 'note.txt',
            mime_type: 'text/plain',
            kind: 'text',
            size_bytes: 5,
            sha256: createHash('sha256').update('hello').digest('hex'),
            text_excerpt: 'hello',
          },
        ],
        permissions: {
          mode: 'discuss',
          mutable_paths: [],
          immutable_paths: [],
          allow_execution: false,
        },
        timeout: 15,
        persistTranscript: false,
      });
      assert.equal(textOnly.status, 'completed');
    }

    // Missing or tampered image bytes are refused before spawning ACP.
    const unusedLog = join(dir, 'unused-wire.jsonl');
    const okServer = writeImageMockAcpServer(dir, { imageCapability: true, logFile: unusedLog });
    const adapter = new AntigravityAcpAdapter({
      executablePath: process.execPath,
      args: [okServer],
    });
    await assert.rejects(
      () =>
        adapter.runTurn({
          worktreeDir: dir,
          statePacket: makeDummyPacket(),
          prompt: 'Missing bytes',
          attachments: [
            {
              name: 'empty.png',
              mime_type: 'image/png',
              kind: 'image',
              size_bytes: pngBuf.length,
              sha256: pngSha,
            },
          ],
          permissions: {
            mode: 'discuss',
            mutable_paths: [],
            immutable_paths: [],
            allow_execution: false,
          },
          timeout: 15,
        }),
      UnsupportedAttachmentError,
    );
    assert.equal(existsSync(unusedLog), false, 'invalid attachment must fail before spawning ACP');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Daemon POST /api/chat/turn forwards native image bytes to ACP, refuses unsupported agents with 422, and persists metadata only in history', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-daemon-img-e2e-'));
  const prevState = process.env.XDG_STATE_HOME;
  const stateHome = join(dir, 'xdg-state');
  process.env.XDG_STATE_HOME = stateHome;
  t.after(() => {
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
    rmSync(dir, { recursive: true, force: true });
  });

  const repo = initSampleRepo(dir);
  const pngBuf = makePngFixture('DAEMON-HIST-SECRET-MARKER');
  const pngB64 = pngBuf.toString('base64');
  const pngSha = createHash('sha256').update(pngBuf).digest('hex');

  // 1. Negotiated image capability (image: true) end-to-end with persisted history in plan mode.
  const okLog = join(dir, 'daemon-acp-ok.jsonl');
  const okServer = writeImageMockAcpServer(dir, { imageCapability: true, logFile: okLog });
  const okAdapter = new AntigravityAcpAdapter({ executablePath: process.execPath, args: [okServer] });
  const handle = await createDaemonServer({
    projectRoot: repo,
    port: 0,
    adapter: okAdapter,
    publishRuntimeFile: false,
  });
  t.after(() => handle.server.listening ? handle.close() : undefined);

  const headers = { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token };
  const projectsRes = await fetch(`${handle.url}/api/projects`, { headers });
  assert.equal(projectsRes.status, 200);
  const { projects } = (await projectsRes.json()) as { projects: Array<{ id: string }> };
  const pid = projects[0]!.id;

  const threadRes = await fetch(`${handle.url}/api/projects/${pid}/threads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'Image Audit Thread', study_id: null }),
  });
  assert.equal(threadRes.status, 201);
  const thread = (await threadRes.json()) as { id: string };

  const request = {
    thread_id: thread.id,
    client_id: 'client-img-1',
    turn_id: 'turn-img-1',
    study_id: null,
    mode: 'plan',
    prompt: 'Check the training loss plot',
    attachments: [
      {
        name: 'notes.md',
        mime_type: 'text/markdown',
        kind: 'text',
        content: 'api_key=sk-supersecret1234567890\nlr=3e-4',
      },
      {
        name: 'loss-plot.png',
        mime_type: 'image/png',
        kind: 'image',
        content: pngB64,
      },
    ],
  };
  const post = (body: typeof request) => fetch(`${handle.url}/api/projects/${pid}/chat/turn`, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  const turnRes = await post(request);
  assert.equal(turnRes.status, 200);
  const turnText = await turnRes.text();
  assert.equal(turnText.includes(pngB64), false, 'HTTP response must never echo image base64');
  assert.equal(turnText.includes('DAEMON-HIST-SECRET-MARKER'), false, 'HTTP response must never echo image bytes');
  assert.equal(turnText.includes('sk-supersecret1234567890'), false, 'HTTP response must never echo secrets');
  const turnJson = JSON.parse(turnText) as {
    attachments?: Array<Record<string, unknown>>;
    result: { status: string; summary: string };
  };
  assert.equal(turnJson.result.status, 'completed');
  assert.match(turnJson.result.summary, new RegExp(pngSha.slice(0, 12)));
  assert.deepEqual(turnJson.attachments, [
    {
      name: 'notes.md',
      mime_type: 'text/markdown',
      kind: 'text',
      size_bytes: Buffer.byteLength('api_key=sk-supersecret1234567890\nlr=3e-4', 'utf8'),
      sha256: createHash('sha256').update('api_key=sk-supersecret1234567890\nlr=3e-4').digest('hex'),
    },
    {
      name: 'loss-plot.png',
      mime_type: 'image/png',
      kind: 'image',
      size_bytes: pngBuf.length,
      sha256: pngSha,
    },
  ]);

  // An idempotent replay must bind both attachment content and metadata.
  assert.equal((await post(request)).status, 200);
  for (const change of [{ name: 'renamed.md' }, { content: 'changed' }]) {
    const attachments = request.attachments.map((att, index) => index === 0 ? { ...att, ...change } : att);
    assert.equal((await post({ ...request, attachments })).status, 409);
  }

  // Verify ACP server received the exact PNG image block over stdio.
  const okWire = readFileSync(okLog, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l) as { method: string; blocks?: Array<Record<string, unknown>> });
  assert.equal(okWire.filter(e => e.method === 'session/prompt').length, 1);
  const imgBlocks = okWire.find(e => e.method === 'session/prompt')!.blocks!.filter(b => b.type === 'image');
  assert.equal(imgBlocks.length, 1);
  assert.equal(imgBlocks[0]?.mimeType, 'image/png');
  assert.equal(imgBlocks[0]?.sha256, pngSha);
  assert.equal(imgBlocks[0]?.byteLength, pngBuf.length);

  // Verify thread history API exposes ONLY attachment metadata (no binary, no content, no image_bytes).
  const viewRes = await fetch(`${handle.url}/api/projects/${pid}/threads/${thread.id}`, { headers });
  assert.equal(viewRes.status, 200);
  const viewText = await viewRes.text();
  assert.equal(viewText.includes(pngB64), false);
  assert.equal(viewText.includes('DAEMON-HIST-SECRET-MARKER'), false);
  const viewJson = JSON.parse(viewText) as {
    messages: Array<{ role: string; text: string; attachments?: Array<Record<string, unknown>> }>;
  };
  const userMsg = viewJson.messages.find(m => m.role === 'user');
  assert.ok(userMsg);
  assert.deepEqual(userMsg.attachments, turnJson.attachments);
  for (const att of userMsg.attachments ?? []) {
    assert.deepEqual(Object.keys(att).sort(), ['kind', 'mime_type', 'name', 'sha256', 'size_bytes']);
  }

  // Verify raw SQLite workbench.sqlite file on disk contains metadata only and zero binary/base64/secrets.
  const historyDbPath = join(stateHome, 'mlstack', 'workbench.sqlite');
  assert.equal(existsSync(historyDbPath), true);
  const rawDbBytes = readFileSync(historyDbPath);
  assert.equal(rawDbBytes.includes(Buffer.from(pngB64, 'utf8')), false, 'workbench.sqlite must not persist base64');
  assert.equal(rawDbBytes.includes(pngBuf), false, 'workbench.sqlite must not persist raw PNG bytes');
  assert.equal(rawDbBytes.includes(Buffer.from('DAEMON-HIST-SECRET-MARKER', 'utf8')), false);
  assert.equal(rawDbBytes.includes(Buffer.from('sk-supersecret1234567890', 'utf8')), false);
  await handle.close();

  const roDb = new DatabaseSync(historyDbPath, { readOnly: true });
  try {
    const row = roDb.prepare('SELECT prompt, answer, evidence FROM turns WHERE id=?').get('turn-img-1') as {
      prompt: string;
      answer: string;
      evidence: string;
    };
    assert.equal(row.prompt, 'Check the training loss plot');
    const parsedEvidence = JSON.parse(row.evidence) as { attachments?: Array<Record<string, unknown>> };
    assert.deepEqual(parsedEvidence.attachments, turnJson.attachments);
  } finally {
    roDb.close();
  }

  // Zero files written to repository or .mlstack/.
  assert.equal(existsSync(join(repo, '.mlstack')), false);
  assert.deepEqual(readdirSync(repo).sort(), ['.git', '.gitignore', 'eval.py', 'train.py']);

  // 2. Unsupported image capability (image: false) returns explicit 422 refusal and leaves thread usable.
  const stateHome2 = join(dir, 'xdg-state-refuse');
  process.env.XDG_STATE_HOME = stateHome2;
  const noImgLog = join(dir, 'daemon-acp-noimg.jsonl');
  const noImgServer = writeImageMockAcpServer(dir, { imageCapability: false, logFile: noImgLog });
  const noImgAdapter = new AntigravityAcpAdapter({ executablePath: process.execPath, args: [noImgServer] });
  const handle2 = await createDaemonServer({
    projectRoot: repo,
    port: 0,
    adapter: noImgAdapter,
    publishRuntimeFile: false,
  });
  t.after(() => handle2.server.listening ? handle2.close() : undefined);

  const headers2 = { 'Content-Type': 'application/json', 'X-MLStack-Token': handle2.token };
  const pid2 = ((await (await fetch(`${handle2.url}/api/projects`, { headers: headers2 })).json()) as {
    projects: Array<{ id: string }>;
  }).projects[0]!.id;
  const thread2 = (await (
    await fetch(`${handle2.url}/api/projects/${pid2}/threads`, {
      method: 'POST',
      headers: headers2,
      body: JSON.stringify({ title: 'Refusal Thread', study_id: null }),
    })
  ).json()) as { id: string };

  const refusedRes = await fetch(`${handle2.url}/api/projects/${pid2}/chat/turn`, {
    method: 'POST',
    headers: headers2,
    body: JSON.stringify({
      thread_id: thread2.id,
      client_id: 'client-img-2',
      turn_id: 'turn-img-refused',
      study_id: null,
      mode: 'plan',
      prompt: 'Inspect image on text-only agent',
      attachments: [
        {
          name: 'loss-plot.png',
          mime_type: 'image/png',
          kind: 'image',
          content: pngB64,
        },
      ],
    }),
  });
  assert.equal(refusedRes.status, 422);
  const refusedText = await refusedRes.text();
  assert.equal(refusedText.includes(pngB64), false);
  const refusedJson = JSON.parse(refusedText) as { error: string; code: string };
  assert.equal(refusedJson.code, 'unsupported_attachment');
  assert.match(refusedJson.error, /image attachments are not supported/i);

  const noImgMethods = readFileSync(noImgLog, 'utf8')
    .trim()
    .split('\n')
    .map(l => (JSON.parse(l) as { method: string }).method);
  assert.deepEqual(noImgMethods, ['initialize']);

  // Follow-up text-only turn on the same thread succeeds (turn wasn't stuck running) and DB has zero binary.
  const followUpRes = await fetch(`${handle2.url}/api/projects/${pid2}/chat/turn`, {
    method: 'POST',
    headers: headers2,
    body: JSON.stringify({
      thread_id: thread2.id,
      client_id: 'client-img-2',
      turn_id: 'turn-text-followup',
      study_id: null,
      mode: 'plan',
      prompt: 'Proceed without images',
    }),
  });
  assert.equal(followUpRes.status, 200);
  const rawDb2 = readFileSync(join(stateHome2, 'mlstack', 'workbench.sqlite'));
  assert.equal(rawDb2.includes(Buffer.from(pngB64, 'utf8')), false);
  assert.equal(rawDb2.includes(pngBuf), false);
  await handle2.close();

  // 3. Default --mock-acp (MockAntigravityAcpAdapter) also refuses image attachments explicitly with 422.
  const stateHome3 = join(dir, 'xdg-state-mock');
  process.env.XDG_STATE_HOME = stateHome3;
  const mockHandle = await createDaemonServer({
    projectRoot: repo,
    port: 0,
    mockAcp: true,
    publishRuntimeFile: false,
  });
  t.after(() => mockHandle.close());
  const mockRefused = await fetch(`${mockHandle.url}/api/chat/turn`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': mockHandle.token },
    body: JSON.stringify({
      prompt: 'Mock image refusal check',
      mode: 'discuss',
      attachments: [
        {
          name: 'loss-plot.png',
          mime_type: 'image/png',
          kind: 'image',
          content: pngB64,
        },
      ],
    }),
  });
  assert.equal(mockRefused.status, 422);
  const mockRefusedBody = (await mockRefused.json()) as { code: string; error: string };
  assert.equal(mockRefusedBody.code, 'unsupported_attachment');
  assert.match(mockRefusedBody.error, /image attachments are not supported/i);
});
