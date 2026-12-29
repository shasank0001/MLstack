import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AgentAdapter, AgentTurnRequest } from '@mlstack/autonomy';
import { createDaemonServer } from '@mlstack/daemon';

test('Chat workflow and profile presets list cleanly, inject non-escalating guidance, and reject unknown ids', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-presets-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'mlstack-presets-state-'));
  const prevStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateDir;
  t.after(() => {
    if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevStateHome;
    rmSync(dir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const captured: AgentTurnRequest[] = [];
  const spyAdapter: AgentAdapter = {
    name: 'spy-presets-adapter',
    async runTurn(request) {
      captured.push(request);
      return { summary: 'Captured', status: 'completed', transcriptRef: null };
    },
  };

  const daemon = await createDaemonServer({
    projectRoot: dir,
    host: '127.0.0.1',
    port: 0,
    browserLocal: true,
    publishRuntimeFile: false,
    adapter: spyAdapter,
  });
  t.after(() => daemon.close());

  const headers = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };

  const presetsRes = await fetch(`${daemon.url}/api/chat/presets`, { headers });
  assert.equal(presetsRes.status, 200);
  const presets = (await presetsRes.json()) as {
    workflows: Array<{ id: string }>;
    profiles: Array<{ id: string }>;
  };
  assert.deepEqual(presets.workflows.map(w => w.id), ['define', 'onboard', 'experiment', 'review', 'resume']);
  assert.deepEqual(presets.profiles.map(p => p.id), ['researcher', 'perf-optimizer', 'data-curator']);

  // Valid workflow + profile in discuss mode: guidance injected, host mode remains strictly discuss
  const okRes = await fetch(`${daemon.url}/api/chat/turn`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      prompt: 'Check batch size scaling',
      mode: 'discuss',
      workflow: 'experiment',
      profile: 'perf-optimizer',
    }),
  });
  assert.equal(okRes.status, 200);
  const okJson = (await okRes.json()) as { workflow?: string; profile?: string; mode: string };
  assert.equal(okJson.workflow, 'experiment');
  assert.equal(okJson.profile, 'perf-optimizer');
  assert.equal(okJson.mode, 'discuss');
  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.permissions.mode, 'discuss');
  assert.equal(captured[0]!.permissions.allow_execution, false);
  assert.match(captured[0]!.prompt, /\[MLStack guidance · host mode: discuss\]/);
  assert.match(captured[0]!.prompt, /Workflow \(experiment\)/);
  assert.match(captured[0]!.prompt, /Profile \(perf-optimizer\)/);
  assert.match(captured[0]!.prompt, /Check batch size scaling$/);

  const automatic = await fetch(`${daemon.url}/api/chat/turn`, {
    method: 'POST', headers,
    body: JSON.stringify({ prompt: 'Check for train/test leakage', mode: 'discuss', auto_guidance: true }),
  });
  assert.equal(automatic.status, 200);
  assert.equal(captured.length, 2);
  assert.equal(captured[1]!.permissions.mode, 'discuss');
  assert.match(captured[1]!.prompt, /choose the most relevant workflow/);
  assert.match(captured[1]!.prompt, /Workflow \(review\)/);
  assert.match(captured[1]!.prompt, /Profile \(data-curator\)/);
  assert.match(captured[1]!.prompt, /Check for train\/test leakage$/);

  // Unknown workflow or profile fails closed with 400
  const badWorkflow = await fetch(`${daemon.url}/api/chat/turn`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ prompt: 'hi', mode: 'discuss', workflow: 'nonexistent' }),
  });
  assert.equal(badWorkflow.status, 400);

  const badProfile = await fetch(`${daemon.url}/api/chat/turn`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ prompt: 'hi', mode: 'discuss', profile: 'superuser' }),
  });
  assert.equal(badProfile.status, 400);

  // M7: Scoped thread idempotency must include workflow, profile, and review_edits in request digest
  const projectId = ((await (await fetch(`${daemon.url}/api/projects`, { headers })).json()) as {
    projects: Array<{ id: string }>;
  }).projects[0]!.id;
  const threadRes = await fetch(`${daemon.url}/api/projects/${encodeURIComponent(projectId)}/threads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ study_id: null, title: 'Preset idempotency' }),
  });
  assert.equal(threadRes.status, 201);
  const created = (await threadRes.json()) as { id?: string; thread?: { id: string } };
  const threadId = created.id ?? created.thread!.id;
  assert.ok(threadId);

  const firstScoped = await fetch(`${daemon.url}/api/projects/${encodeURIComponent(projectId)}/chat/turn`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      thread_id: threadId,
      client_id: 'tab-1',
      turn_id: 'preset-turn-1',
      prompt: 'Check baseline',
      mode: 'discuss',
      workflow: 'define',
    }),
  });
  assert.equal(firstScoped.status, 200);

  // Same turn_id + same workflow replays cleanly (200) without invoking adapter a second time
  const callsAfterFirst = captured.length;
  const replaySame = await fetch(`${daemon.url}/api/projects/${encodeURIComponent(projectId)}/chat/turn`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      thread_id: threadId,
      client_id: 'tab-1',
      turn_id: 'preset-turn-1',
      prompt: 'Check baseline',
      mode: 'discuss',
      workflow: 'define',
    }),
  });
  assert.equal(replaySame.status, 200);
  assert.equal(captured.length, callsAfterFirst);

  // Same turn_id + different workflow must return 409 Conflicting request ID
  const conflictWorkflow = await fetch(`${daemon.url}/api/projects/${encodeURIComponent(projectId)}/chat/turn`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      thread_id: threadId,
      client_id: 'tab-1',
      turn_id: 'preset-turn-1',
      prompt: 'Check baseline',
      mode: 'discuss',
      workflow: 'review',
    }),
  });
  assert.equal(conflictWorkflow.status, 409);
});
