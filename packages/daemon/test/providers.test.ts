import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AgentTurnRequest } from '@mlstack/autonomy';
import { createStudy, Store } from '@mlstack/engine';
import { opInit } from '@mlstack/cli';
import {
  createDaemonServer,
  History,
  type DaemonProviderRegistry,
  type DaemonProviderSummary,
  type DaemonRegisteredProvider,
} from '@mlstack/daemon';

function makeMultiProviderRegistry(
  providers: DaemonRegisteredProvider[],
  defaultId = providers[0]!.id,
): DaemonProviderRegistry {
  return {
    defaultProviderId: () => defaultId,
    hasProvider: id => providers.some(p => p.id === id),
    listProviders: () =>
      providers.map(p => ({
        id: p.id,
        label: p.label,
        kind: p.kind,
        available: p.available,
        authState: p.available ? 'ready' : 'auth_required',
        detail: p.detail,
        action: p.action,
        sessionConfig: p.sessionConfig ?? null,
      })),
    resolveProvider: id => {
      const target = id && id.trim() ? id.trim() : defaultId;
      return providers.find(p => p.id === target) ?? null;
    },
    getAdapter: id => {
      const target = id && id.trim() ? id.trim() : defaultId;
      return providers.find(p => p.id === target)?.adapter ?? null;
    },
    checkProvider: async id => {
      const target = id && id.trim() ? id.trim() : defaultId;
      const p = providers.find(x => x.id === target);
      return {
        providerId: target,
        ok: Boolean(p?.available),
        state: p?.available ? 'ready' : 'auth_required',
        detail: p?.detail ?? 'Unknown provider',
        action: p?.action ?? null,
        sessionConfig: p?.sessionConfig ?? null,
      };
    },
  };
}

test('daemon routes per-thread and per-study provider/model/effort selections without silent substitution', async () => {
  const work = mkdtempSync(join(tmpdir(), 'mlstack-providers-daemon-'));
  const prevStateHome = process.env.XDG_STATE_HOME;
  const stateHome = join(work, 'xdg-state');
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  process.env.XDG_STATE_HOME = stateHome;

  const projectRoot = join(work, 'repo');
  mkdirSync(projectRoot, { recursive: true });
  const store = new Store(projectRoot);
  let studyId: string;
  try {
    opInit(store);
    studyId = createStudy(store, 'Provider Routing Study', 'Test explicit provider routing').id;
  } finally {
    store.close();
  }

  const seenTurns: Array<{ provider: string; model?: string | null; effort?: string | null }> = [];
  const registry = makeMultiProviderRegistry([
    {
      id: 'antigravity',
      label: 'Antigravity',
      kind: 'acp',
      available: true,
      detail: 'Antigravity ready',
      action: null,
      adapter: {
        name: 'antigravity-acp',
        async runTurn(req: AgentTurnRequest) {
          seenTurns.push({ provider: 'antigravity', model: req.model, effort: req.effort });
          return { summary: 'from antigravity', status: 'completed', transcriptRef: null };
        },
      },
    },
    {
      id: 'codex',
      label: 'Codex',
      kind: 'codex',
      available: true,
      detail: 'Codex ready',
      action: null,
      sessionConfig: {
        currentModel: 'gpt-5.4',
        models: [{ value: 'gpt-5.4', name: 'GPT-5.4' }],
        currentEffort: 'medium',
        effortConfigId: 'effort',
        efforts: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
        effortsByModel: { 'gpt-5.4': ['medium', 'high'] },
      },
      adapter: {
        name: 'codex-app-server',
        async runTurn(req: AgentTurnRequest) {
          seenTurns.push({ provider: 'codex', model: req.model, effort: req.effort });
          return { summary: `from codex (${req.model}/${req.effort})`, status: 'completed', transcriptRef: null };
        },
      },
    },
    {
      id: 'claude',
      label: 'Claude Code',
      kind: 'claude',
      available: false,
      detail: 'Sign in with claude login',
      action: 'Run `claude login`',
      adapter: null,
    },
  ]);

  const adminToken = 'p'.repeat(40);
  const daemon = await createDaemonServer({
    projectRoot,
    port: 0,
    adminToken,
    browserLocal: false,
    providerRegistry: registry,
    publishRuntimeFile: false,
  });

  try {
    // 1. List providers & check specific provider
    const listRes = await fetch(`${daemon.url}/api/providers`, {
      headers: { 'X-MLStack-Token': adminToken },
    });
    assert.equal(listRes.status, 200);
    const listData = (await listRes.json()) as { default_provider: string; providers: DaemonProviderSummary[] };
    assert.equal(listData.default_provider, 'antigravity');
    // The registry omits these optional fields. The route derives them from availability and auth state.
    assert.deepEqual(listData.providers.map(({ id, installed, signedIn, verified }) =>
      ({ id, installed, signedIn, verified })), [
      { id: 'antigravity', installed: true, signedIn: 'yes', verified: true },
      { id: 'codex', installed: true, signedIn: 'yes', verified: true },
      { id: 'claude', installed: false, signedIn: 'no', verified: false },
    ]);

    const checkClaude = await fetch(`${daemon.url}/api/providers/claude/check`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(checkClaude.status, 200);
    const checkData = (await checkClaude.json()) as { ok: boolean; state: string; signed_in: string; verified: boolean };
    assert.equal(checkData.ok, false);
    assert.equal(checkData.state, 'auth_required');
    assert.equal(checkData.signed_in, 'no');
    assert.equal(checkData.verified, false);

    // 2. Persist per-study provider/model/effort config
    const saveStudyCfg = await fetch(`${daemon.url}/api/studies/${studyId}/agent-config`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'codex', model: 'gpt-5.4', effort: 'high' }),
    });
    assert.equal(saveStudyCfg.status, 200);

    const readStudyCfg = await fetch(`${daemon.url}/api/studies/${studyId}/agent-config`, {
      headers: { 'X-MLStack-Token': adminToken },
    });
    assert.equal(readStudyCfg.status, 200);
    const studyCfg = (await readStudyCfg.json()) as { config: { provider: string; model: string; effort: string } };
    assert.deepEqual(studyCfg.config, { provider: 'codex', model: 'gpt-5.4', effort: 'high' });

    const limits = { maxTurns: 6, maxTransientRetries: 0, turnTimeoutSec: 300, waitOnPause: false };
    const update = (patch: object) => fetch(`${daemon.url}/api/studies/${studyId}/agent-config`, {
      method: 'POST', headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    assert.equal((await update({ limits: { ...limits, maxTurns: 0 } })).status, 400);
    assert.equal((await update({ limits })).status, 200);
    const changed = await update({ effort: 'medium' });
    assert.deepEqual((await changed.json() as { config: object }).config, { ...studyCfg.config, effort: 'medium', limits });
    const reset = await update({ limits: null, effort: 'high' });
    assert.deepEqual((await reset.json() as { config: object }).config, studyCfg.config);

    // Unknown provider fails closed (400)
    const badStudyCfg = await fetch(`${daemon.url}/api/studies/${studyId}/agent-config`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'unknown-provider' }),
    });
    assert.equal(badStudyCfg.status, 400);

    // 3. Per-thread saved provider/model/effort routes chat turn to Codex (not default Antigravity)
    const projRes = await fetch(`${daemon.url}/api/projects`, {
      headers: { 'X-MLStack-Token': adminToken },
    });
    const projId = ((await projRes.json()) as { launch: string }).launch;
    const threadRes = await fetch(`${daemon.url}/api/projects/${projId}/threads`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ study_id: studyId, title: 'Codex Thread' }),
    });
    const thread = (await threadRes.json()) as { id: string };

    const saveThread = await fetch(`${daemon.url}/api/projects/${projId}/threads/${thread.id}/save`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: '', mode: 'discuss', provider: 'codex', model: 'gpt-5.4', effort: 'high' }),
    });
    assert.equal(saveThread.status, 200);
    const savedThread = (await saveThread.json()) as { provider: string; model: string; effort: string };
    assert.equal(savedThread.provider, 'codex');
    assert.equal(savedThread.model, 'gpt-5.4');
    assert.equal(savedThread.effort, 'high');

    const turnRes = await fetch(`${daemon.url}/api/projects/${projId}/chat/turn`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        thread_id: thread.id,
        study_id: studyId,
        client_id: 'tab-1',
        turn_id: 'turn-codex-1',
        mode: 'discuss',
        prompt: 'Analyze study',
      }),
    });
    assert.equal(turnRes.status, 200);
    const turnBody = (await turnRes.json()) as { provider: string; adapter: string; result: { summary: string } };
    assert.equal(turnBody.provider, 'codex');
    assert.equal(turnBody.adapter, 'codex-app-server');
    assert.match(turnBody.result.summary, /gpt-5\.4\/high/);
    assert.deepEqual(seenTurns[0], { provider: 'codex', model: 'gpt-5.4', effort: 'high' });

    // 4. P1 #6: Explicit null provider clears saved thread provider (routes to default antigravity, drops codex model/effort)
    const clearedTurn = await fetch(`${daemon.url}/api/projects/${projId}/chat/turn`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        thread_id: thread.id,
        study_id: studyId,
        client_id: 'tab-1',
        turn_id: 'turn-default-2',
        mode: 'discuss',
        provider: null,
        prompt: 'Use default provider',
      }),
    });
    assert.equal(clearedTurn.status, 200);
    const clearedBody = (await clearedTurn.json()) as { provider: string; adapter: string };
    assert.equal(clearedBody.provider, 'antigravity');
    assert.equal(clearedBody.adapter, 'antigravity-acp');
    assert.deepEqual(seenTurns[1], { provider: 'antigravity', model: undefined, effort: undefined });

    // P2 #6: Replaying an existing turn_id with a different provider must conflict (409)
    const replayConflict = await fetch(`${daemon.url}/api/projects/${projId}/chat/turn`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        thread_id: thread.id,
        study_id: studyId,
        client_id: 'tab-1',
        turn_id: 'turn-codex-1',
        mode: 'discuss',
        provider: 'antigravity',
        prompt: 'Analyze study',
      }),
    });
    assert.equal(replayConflict.status, 409);

    // P2 #3: Read-only remote-monitor GET /api/chat/options returns cached metadata without launching active probes
    const remoteTok = daemon.issueRemoteMonitorToken();
    const roOpts = await fetch(`${daemon.url}/api/chat/options`, {
      headers: { 'X-MLStack-Token': remoteTok.token },
    });
    assert.equal(roOpts.status, 200);

    // 5. Selecting unavailable Claude returns HTTP 503 — NEVER silently falls back to Antigravity or Codex
    const unavailTurn = await fetch(`${daemon.url}/api/chat/turn`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'claude', mode: 'discuss', prompt: 'Hello' }),
    });
    assert.equal(unavailTurn.status, 503);
    const unavailBody = (await unavailTurn.json()) as { error: string };
    assert.match(unavailBody.error, /not silently substitute/i);
    assert.equal(seenTurns.length, 2);

    // A malformed limit must never silently select a larger default.
    for (const limits of [
      { max_turns: 0 }, { max_turns: 201 }, { max_turns: 1.5 }, { max_turns: '3' },
      { max_transient_retries: -1 }, { max_transient_retries: 4 },
      { turn_timeout_sec: 0 }, { turn_timeout_sec: 3601 }, { wait_on_pause: 'false' },
    ]) {
      const invalid = await fetch(`${daemon.url}/api/studies/${studyId}/auto-mode/start`, {
        method: 'POST', headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...limits, provider: 'claude' }),
      });
      assert.equal(invalid.status, 400, JSON.stringify(limits));
    }

    // 5. Auto Mode start with unavailable study provider fails closed (503)
    const unavailAuto = await fetch(`${daemon.url}/api/studies/${studyId}/auto-mode/start`, {
      method: 'POST',
      headers: { 'X-MLStack-Token': adminToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'claude' }),
    });
    assert.equal(unavailAuto.status, 503);
  } finally {
    await daemon.close();
    if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevStateHome;
    rmSync(work, { recursive: true, force: true });
  }
});

test('History safely backs up and migrates workbench.sqlite from schema v2 to v3', () => {
  const work = mkdtempSync(join(tmpdir(), 'mlstack-history-v2-v3-'));
  const prevStateHome = process.env.XDG_STATE_HOME;
  const stateHome = join(work, 'xdg-state');
  const mlstackStateDir = join(stateHome, 'mlstack');
  mkdirSync(mlstackStateDir, { recursive: true, mode: 0o700 });
  process.env.XDG_STATE_HOME = stateHome;

  const dbPath = join(mlstackStateDir, 'workbench.sqlite');
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE projects(id TEXT PRIMARY KEY, root TEXT UNIQUE, identity TEXT UNIQUE, last_thread TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects ON DELETE CASCADE,
      study_id TEXT, title TEXT, archived INTEGER DEFAULT 0, draft TEXT DEFAULT '', mode TEXT DEFAULT 'discuss',
      created TEXT DEFAULT CURRENT_TIMESTAMP, updated TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE turns(thread TEXT REFERENCES threads ON DELETE CASCADE, id TEXT, digest TEXT,
      mode TEXT, prompt TEXT, answer TEXT, status TEXT, timestamp TEXT, evidence TEXT, position INTEGER,
      PRIMARY KEY(thread,id));
    CREATE TABLE cleared(thread TEXT REFERENCES threads ON DELETE CASCADE, id TEXT, PRIMARY KEY(thread,id));
    PRAGMA user_version=2;
  `);
  legacyDb.close();
  chmodSync(dbPath, 0o600);
  const repoDir = join(work, 'repo');
  mkdirSync(repoDir, { recursive: true });

  try {
    const limits = { maxTurns: 7, maxTransientRetries: 1, turnTimeoutSec: 210, waitOnPause: false };
    const history = new History(repoDir, 't'.repeat(32));
    try {
      assert.equal(history.warning, undefined);
      const project = history.register(repoDir);
      history.setStudyAgentConfig(project, 'study', { limits });
      const ver = Number(history.db.prepare('PRAGMA user_version').get()!.user_version);
      assert.equal(ver, 3);
      const backups = readdirSync(mlstackStateDir).filter(f => f.includes('.v2-') && f.endsWith('.bak'));
      assert.equal(backups.length, 1, 'v2 -> v3 migration must create a .v2-*.bak backup');
    } finally {
      history.db.close();
    }
    const reopened = new History(repoDir, 's'.repeat(32));
    try {
      const project = reopened.projects()[0]!;
      assert.deepEqual(reopened.getStudyAgentConfig(project, 'study').limits, limits);
      assert.equal(reopened.getStudyAgentConfig(project, 'other').limits, undefined);
    } finally { reopened.db.close(); }
  } finally {
    if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevStateHome;
    rmSync(work, { recursive: true, force: true });
  }
});
