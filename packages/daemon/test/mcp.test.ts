import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapter, AgentTurnRequest } from '@mlstack/autonomy';
import { createStudy, Store } from '@mlstack/engine';
import { opInit } from '@mlstack/cli';
import {
  createDaemonServer,
  type DaemonProviderRegistry,
  type DaemonRegisteredProvider,
} from '@mlstack/daemon';

function makeMockRegistry(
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
        authState: p.available ? 'ready' : 'not_configured',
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
        state: p?.available ? 'ready' : 'not_configured',
        detail: p?.detail ?? 'Unknown provider',
        action: p?.action ?? null,
        sessionConfig: p?.sessionConfig ?? null,
      };
    },
  };
}

async function callMcp(
  baseUrl: string,
  token: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': token },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

test('mlstack-mcp exposes read/propose ML tools, blocks approvals/launches, and enforces read-only cross-provider delegation', async () => {
  const work = mkdtempSync(join(tmpdir(), 'mlstack-mcp-test-'));
  const prevStateHome = process.env.XDG_STATE_HOME;
  const stateHome = join(work, 'xdg-state');
  mkdirSync(stateHome, { recursive: true, mode: 0o700 });
  process.env.XDG_STATE_HOME = stateHome;

  const projectRoot = join(work, 'repo');
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(projectRoot, 'train.py'), 'print("train")\n');
  writeFileSync(join(projectRoot, 'data.csv'), 'x,y\n1,2\n3,4\n5,6\n');
  writeFileSync(join(projectRoot, '.env'), 'SECRET_KEY=super-secret-value\n');
  execFileSync('mkfifo', [join(projectRoot, 'pipe.csv')]);

  const store = new Store(projectRoot);
  let studyId: string;
  try {
    opInit(store);
    const study = createStudy(store, 'MCP Test Study', 'Verify MCP tools');
    studyId = study.id;
  } finally {
    store.close();
  }

  const capturedRequests: Array<{ provider: string; req: AgentTurnRequest }> = [];
  const codexMock: AgentAdapter = {
    name: 'codex-mock',
    async runTurn(req) {
      capturedRequests.push({ provider: 'codex', req });
      if (req.prompt.includes('SLEEP_FOREVER')) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 10_000);
          req.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        return { summary: 'cancelled', status: 'cancelled', transcriptRef: null };
      }
      return {
        summary: `Codex reviewed (${req.model ?? 'default'}/${req.effort ?? 'default'})`,
        status: 'completed',
        transcriptRef: null,
      };
    },
  };

  const registry = makeMockRegistry([
    {
      id: 'antigravity',
      label: 'Antigravity',
      kind: 'acp',
      available: true,
      detail: 'Ready',
      action: null,
      adapter: {
        name: 'antigravity-mock',
        async runTurn(req) {
          capturedRequests.push({ provider: 'antigravity', req });
          return { summary: 'Antigravity ok', status: 'completed', transcriptRef: null };
        },
      },
    },
    {
      id: 'codex',
      label: 'Codex',
      kind: 'codex',
      available: true,
      detail: 'ChatGPT sub ready',
      action: null,
      adapter: codexMock,
      sessionConfig: {
        currentModel: 'gpt-5.4',
        models: [{ value: 'gpt-5.4', name: 'GPT-5.4' }],
        currentEffort: 'medium',
        effortConfigId: 'effort',
        efforts: [{ value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
        effortsByModel: { 'gpt-5.4': ['medium', 'high'] },
      },
    },
    {
      id: 'claude',
      label: 'Claude Code',
      kind: 'claude',
      available: false,
      detail: 'Not installed',
      action: 'Install claude',
      adapter: null,
    },
  ]);

  const adminToken = 'a'.repeat(40);
  const daemon = await createDaemonServer({
    projectRoot,
    port: 0,
    adminToken,
    browserLocal: false,
    providerRegistry: registry,
    publishRuntimeFile: false,
  });

  try {
    const remote = daemon.issueRemoteMonitorToken();

    // 1. Initialize & tools/list
    const init = await callMcp(daemon.url, adminToken, { jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.equal(init.status, 200);
    assert.equal((init.json.result as { serverInfo: { name: string } }).serverInfo.name, 'mlstack-mcp');

    const listed = await callMcp(daemon.url, adminToken, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const toolNames = ((listed.json.result as { tools: Array<{ name: string }> }).tools).map(t => t.name);
    assert.ok(toolNames.includes('mlstack_status'));
    assert.ok(toolNames.includes('mlstack_study_readiness'));
    assert.ok(toolNames.includes('mlstack_study_create'));
    assert.ok(toolNames.includes('mlstack_run_propose'));
    assert.ok(toolNames.includes('mlstack_run_show'));
    assert.ok(toolNames.includes('mlstack_run_cancel'));
    assert.ok(toolNames.includes('mlstack_compare'));
    assert.ok(toolNames.includes('mlstack_run_diff'));
    assert.ok(toolNames.includes('mlstack_logs'));
    assert.ok(toolNames.includes('mlstack_study_report'));
    assert.ok(toolNames.includes('mlstack_dataset_inspect'));
    assert.ok(toolNames.includes('mlstack_agent_capabilities'));
    assert.ok(toolNames.includes('mlstack_agent_delegate'));
    assert.ok(toolNames.includes('mlstack_agent_task_status'));
    assert.ok(toolNames.includes('mlstack_agent_task_cancel'));
    assert.equal(toolNames.some(n => /approve|unlock|apply|launch/i.test(n)), false);

    // 2. Forbidden approval tool fails closed
    const forbidden = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'mlstack_approve_study', arguments: { study_id: studyId } },
    });
    assert.equal((forbidden.json.error as { code: number }).code, -32601);
    assert.match((forbidden.json.error as { message: string }).message, /forbidden/i);

    // 3. Status, readiness, dataset inspect (safe + traversal blocked)
    const statusRes = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'mlstack_status', arguments: { study_id: studyId } },
    });
    const statusContent = (statusRes.json.result as { structuredContent: { studies: Array<{ id: string }> } }).structuredContent;
    assert.equal(statusContent.studies[0]?.id, studyId);

    const dsRes = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'mlstack_dataset_inspect', arguments: { path: 'data.csv' } },
    });
    const dsContent = (dsRes.json.result as { structuredContent: { format: string; columns: string[] } }).structuredContent;
    assert.equal(dsContent.format, 'csv');
    assert.deepEqual(dsContent.columns, ['x', 'y']);

    const dsBlocked = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'mlstack_dataset_inspect', arguments: { path: '.mlstack/ledger.db' } },
    });
    assert.equal((dsBlocked.json.result as { isError: boolean }).isError, true);

    // P1 #3: .env secrets, non-dataset code files, FIFOs, and remote-monitor dataset reads all fail closed
    const dsEnv = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 60,
      method: 'tools/call',
      params: { name: 'mlstack_dataset_inspect', arguments: { path: '.env' } },
    });
    assert.equal((dsEnv.json.result as { isError: boolean }).isError, true);

    const dsFifo = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 61,
      method: 'tools/call',
      params: { name: 'mlstack_dataset_inspect', arguments: { path: 'pipe.csv' } },
    });
    assert.equal((dsFifo.json.result as { isError: boolean }).isError, true);

    const dsRemote = await callMcp(daemon.url, remote.token, {
      jsonrpc: '2.0',
      id: 62,
      method: 'tools/call',
      params: { name: 'mlstack_dataset_inspect', arguments: { path: 'data.csv' } },
    });
    assert.equal(dsRemote.status, 403);

    // 4. Propose run creates proposed run only (never approved/launched) and rejects secret artifacts
    const badSecretPropose = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 69,
      method: 'tools/call',
      params: {
        name: 'mlstack_run_propose',
        arguments: {
          study_id: studyId,
          name: 'secret-artifact-run',
          command: ['python3', 'train.py'],
          metric: 'val_loss',
          direction: 'minimize',
          protocol: { dataset: 'data.csv', split: 'val', evaluation: 'mse' },
          artifacts: ['.env'],
          source_files: ['train.py'],
        },
      },
    });
    assert.equal((badSecretPropose.json.result as { isError: boolean }).isError, true);

    const proposeRes = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'mlstack_run_propose',
        arguments: {
          study_id: studyId,
          name: 'mcp-proposed-run',
          command: ['python3', 'train.py'],
          metric: 'val_loss',
          direction: 'minimize',
          protocol: { dataset: 'data.csv', split: 'val', evaluation: 'mse' },
          source_files: ['train.py'],
        },
      },
    });
    const proposed = (proposeRes.json.result as { structuredContent: { proposed: boolean; approved: boolean; launched: boolean; status: string; run_id: string } }).structuredContent;
    assert.equal(proposed.proposed, true);
    assert.equal(proposed.approved, false);
    assert.equal(proposed.launched, false);
    assert.equal(proposed.status, 'proposed');

    // Parity check: mlstack_run_show & mlstack_run_diff work over HTTP too
    const showHttp = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 71,
      method: 'tools/call',
      params: { name: 'mlstack_run_show', arguments: { run_id: proposed.run_id } },
    });
    assert.equal(
      (showHttp.json.result as { structuredContent: { outcomes: { process: { run_status: string } } } }).structuredContent.outcomes.process.run_status,
      'proposed',
    );
    const diffHttp = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 72,
      method: 'tools/call',
      params: { name: 'mlstack_run_diff', arguments: { run_id: proposed.run_id } },
    });
    assert.equal(
      (diffHttp.json.result as { structuredContent: { untrusted_output: boolean } }).structuredContent.untrusted_output,
      true,
    );
    const studyShowHttp = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 73,
      method: 'tools/call',
      params: { name: 'mlstack_study_show', arguments: { study_id: studyId } },
    });
    const showData = (studyShowHttp.json.result as {
      isError: boolean;
      structuredContent: {
        study: { id: string };
        state_summary: { controller_daemon_running: boolean; controller_loop_active: boolean };
      };
    });
    assert.equal(showData.isError, false);
    assert.equal(showData.structuredContent.study.id, studyId);
    assert.equal(showData.structuredContent.state_summary.controller_daemon_running, true);
    assert.equal(showData.structuredContent.state_summary.controller_loop_active, false);

    const doctorHttp = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 74,
      method: 'tools/call',
      params: { name: 'mlstack_doctor', arguments: {} },
    });
    assert.equal(
      (doctorHttp.json.result as { structuredContent: { daemon: { running: boolean } } }).structuredContent.daemon.running,
      true,
    );

    // 5. Cross-provider delegation to Codex (strict read-only, no silent fallback for unavailable Claude)
    const delRes = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'delegate_task',
        arguments: {
          task: 'Review train.py hyperparameters',
          provider: 'codex',
          model: 'gpt-5.4',
          effort: 'high',
          role: 'review',
          mode: 'wait',
        },
      },
    });
    const delContent = (delRes.json.result as { structuredContent: { status: string; provider: string; summary: string } }).structuredContent;
    assert.equal(delContent.status, 'completed');
    assert.equal(delContent.provider, 'codex');
    assert.match(delContent.summary, /gpt-5\.4\/high/);
    assert.equal(capturedRequests[0]?.req.permissions.mode, 'discuss');
    assert.equal(capturedRequests[0]?.req.permissions.allow_execution, false);
    assert.equal(capturedRequests[0]?.req.persistTranscript, false);

    // Unavailable provider refuses without silent fallback
    const unavailRes = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'delegate_task', arguments: { task: 'Hi', provider: 'claude', mode: 'wait' } },
    });
    assert.equal((unavailRes.json.result as { isError: boolean }).isError, true);

    // Async delegation + task_status + task_cancel
    const asyncDel = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'delegate_task', arguments: { task: 'SLEEP_FOREVER', provider: 'codex', mode: 'async' } },
    });
    const taskId = (asyncDel.json.result as { structuredContent: { task_id: string } }).structuredContent.task_id;
    const cancelRes = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'task_cancel', arguments: { task_id: taskId } },
    });
    assert.equal((cancelRes.json.result as { structuredContent: { cancelled: boolean } }).structuredContent.cancelled, true);

    const statusAfter = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'task_status', arguments: { task_id: taskId } },
    });
    assert.equal((statusAfter.json.result as { structuredContent: { status: string } }).structuredContent.status, 'cancelled');

    // 6. remote-monitor session is blocked (403) on write/propose/delegate MCP tools
    const remotePropose = await callMcp(daemon.url, remote.token, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'delegate_task', arguments: { task: 'Nope', provider: 'codex' } },
    });
    assert.equal(remotePropose.status, 403);

    // 7. P1 #7: Delegation concurrency limit (4 active max) fails closed on 5th concurrent task
    const spawnedIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await callMcp(daemon.url, adminToken, {
        jsonrpc: '2.0',
        id: 20 + i,
        method: 'tools/call',
        params: { name: 'delegate_task', arguments: { task: 'SLEEP_FOREVER', provider: 'codex', mode: 'async' } },
      });
      spawnedIds.push((r.json.result as { structuredContent: { task_id: string } }).structuredContent.task_id);
    }
    const fifth = await callMcp(daemon.url, adminToken, {
      jsonrpc: '2.0',
      id: 25,
      method: 'tools/call',
      params: { name: 'delegate_task', arguments: { task: 'SLEEP_FOREVER', provider: 'codex', mode: 'async' } },
    });
    assert.equal((fifth.json.result as { isError: boolean }).isError, true);
    for (const id of spawnedIds) {
      await callMcp(daemon.url, adminToken, {
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: { name: 'task_cancel', arguments: { task_id: id } },
      });
    }
  } finally {
    await daemon.close();
    if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevStateHome;
    rmSync(work, { recursive: true, force: true });
  }
});
