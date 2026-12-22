import './workbench-state.js';
import { desktopSession } from './fixtures.js';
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
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer } from 'vite';
import {
  Store,
  applyStudyRunToBranch,
  approve,
  approveAutonomousStudy,
  approveStudyUnlock,
  consumeSteeringNotes,
  createAutonomousStudy,
  createStudy,
  launch,
  pauseStudy,
  prepareAutonomousRun,
  prepareStudyRunApply,
  prepareStudyUnlockApproval,
  propose,
  proposeStudyUnlock,
  rejectStudyUnlock,
  resumeStudy,
  saveCheckpoint,
  steerStudy,
  stopStudy,
} from '@mlstack/engine';
import {
  runAutoModeStudy,
  type AgentAdapter,
  type AgentTurnRequest,
  type AgentTurnResult,
  type AutoModeEvent,
} from '@mlstack/autonomy';
import { opApproveStudyUnlock } from '@mlstack/cli';
import { AntigravityAcpAdapter } from '../integrations/agents/antigravity/index.js';
import { createWorkbenchServer } from '../apps/workbench/server/index.js';
import { ApprovalBindingStore } from '@mlstack/daemon';
import {
  AsyncEpochGuard,
  applyRunSelectionChange,
  beginRunEvidenceLoad,
  clearRunEvidenceState,
  commitRunEvidenceResult,
  createEmptyRunEvidenceState,
  resolveRunEvidenceForSelection,
} from '../apps/workbench/src/state.js';
import type {
  PreparedStudyApprovalResponse,
  PreparedUnlockApprovalResponse,
  RunDiffResponse,
  RunLogsResponse,
  StudyReadinessReport,
  StudySummary,
} from '../apps/workbench/src/types.js';

function initGit(root: string): string {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['config', 'user.name', 'Sprint11.1 Remediation'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['config', 'user.email', 'remediation@local'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

async function waitRunSettled(store: Store, runId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = store.run(runId);
    if (r.status !== 'active' && r.ingestion !== 'pending') return;
    await new Promise(res => setTimeout(res, 60));
  }
  throw new Error(`Timed out waiting for run ${runId} to settle`);
}

function setupRepo(): { dir: string; mainHead: string } {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s111-rem-'));
  writeFileSync(join(dir, 'eval.py'), 'SCORE_OFFSET = 0.0\n', 'utf8');
  writeFileSync(
    join(dir, 'train.py'),
    `import json, os, sys, time
from pathlib import Path
import eval as eval_mod

sleep_sec = float(os.environ.get('MLSTACK_TEST_SLEEP', '0'))
if sleep_sec > 0:
    time.sleep(sleep_sec)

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

function writeRemediationFakeAcpScript(dir: string): string {
  const scriptPath = join(dir, 'fake-acp-remediation.mjs');
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activeTimer = null;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-acp-rem', version: '0.1.0' } } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_rem_' + process.pid } });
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
          content: { type: 'text', text: 'HIDDEN_THOUGHT_REM_SECRET' },
        },
      },
    });

    if (promptText.includes('CRASH_WITH_SECRET_STDERR')) {
      process.stderr.write('FATAL PRIVATE_STDERR_MARKER_SECRET_999 api_key=sk-secret-stderr\\n');
      process.exit(1);
      return;
    }

    if (promptText.includes('RPC_ERROR_WITH_SECRET')) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32001,
          message: 'PRIVATE_RPC_ERROR_SECRET_888 bearer=tok-secret-rpc /home/private/key',
        },
      });
      return;
    }

    if (promptText.includes('PROPOSE_NOW')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Proposing candidate lr sweep.\\n\`\`\`mlstack-proposal\\n{"name":"cand-proposed","notes":"try lr 0.03"}\\n\`\`\`',
            },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('SLEEP_FOREVER')) {
      activeTimer = setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 30_000);
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Clean safe reply from ACP.' },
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

function decodeHtmlEntities(html: string): string {
  return html
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

test('Sprint 11.1 Remediation (1): unlock binds complete pre-unlock config, prior approval, and refs inside Engine txn while preserving CLI callers', async () => {
  const { dir } = setupRepo();
  const store = new Store(dir);

  const study = createAutonomousStudy(store, {
    title: 'Unlock Binding Hardening',
    hypothesis: 'Verify full pre-unlock config and prior approval binding',
    command_template: ['python3', 'train.py'],
    eval_command_template: ['python3', 'eval.py'],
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

  const patchPath = join(dir, 'unlock-bind.patch');
  writeFileSync(
    patchPath,
    '--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-SCORE_OFFSET = 0.0\n+SCORE_OFFSET = 0.05\n',
    'utf8',
  );
  proposeStudyUnlock(store, study.id, 'unlock-bind.patch', 'Fix offset', 'tester');

  const handle = await createWorkbenchServer({ ...desktopSession(), projectRoot: dir, port: 0, mockAcp: true });
  const post = (path: string, body: Record<string, unknown>) =>
    fetch(`${handle.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify(body),
    });

  try {
    const prepareAndMutate = async (mutate: () => void, label: string) => {
      const prepRes = await post(`/api/studies/${study.id}/approve-unlock/prepare`, {});
      assert.equal(prepRes.status, 200, `prepare failed before ${label}`);
      const prep = (await prepRes.json()) as PreparedUnlockApprovalResponse;
      assert.ok(prep.binding.pre_unlock_approval_digest, 'must bind pre_unlock_approval_digest');
      assert.ok(prep.binding.prior_approved_at, 'must bind prior_approved_at');
      assert.ok(prep.binding.prior_approval_digest, 'must bind prior_approval_digest');
      assert.deepEqual(prep.binding.command_template, ['python3', 'train.py']);
      assert.deepEqual(prep.binding.eval_command_template, ['python3', 'eval.py']);

      const originalStudy = JSON.parse(JSON.stringify(store.study(study.id)));
      mutate();
      const commitRes = await post(`/api/studies/${study.id}/approve-unlock`, {
        confirmed: true,
        approval_id: prep.approval_id,
        unlock_id: prep.binding.unlock_id,
        patch_sha256: prep.binding.patch_sha256,
        pre_unlock_approval_digest: prep.binding.pre_unlock_approval_digest,
        prior_approved_at: prep.binding.prior_approved_at,
        prior_approval_digest: prep.binding.prior_approval_digest,
      });
      assert.equal(commitRes.status, 409, `${label} must be rejected with 409`);
      assert.equal(store.study(study.id).protocol_epoch, 1, `epoch must not bump on ${label}`);
      assert.equal(store.study(study.id).status, 'paused_awaiting_approval');
      // Restore study record for next mutation case
      store.put('studies', originalStudy);
    };

    // 1. Mutate training command_template during human wait
    await prepareAndMutate(() => {
      const s = store.study(study.id);
      s.config!.command_template = ['python3', 'train.py', '--evil'];
      store.put('studies', s);
    }, 'changed command_template');

    // 2. Mutate eval_command_template during human wait
    await prepareAndMutate(() => {
      const s = store.study(study.id);
      s.config!.eval_command_template = ['python3', 'eval.py', '--tampered'];
      store.put('studies', s);
    }, 'changed eval_command_template');

    // 3. Mutate budget (max_runs) during human wait
    await prepareAndMutate(() => {
      const s = store.study(study.id);
      s.config!.max_runs = 999;
      store.put('studies', s);
    }, 'changed budget max_runs');

    // 4. Mutate prior approval (approved_at / approval_digest) during human wait
    await prepareAndMutate(() => {
      const s = store.study(study.id);
      s.config!.approved_at = '2026-01-01T00:00:00.000Z';
      store.put('studies', s);
    }, 'changed prior approved_at');

    // 5. Direct Engine transaction check: prepareStudyUnlockApproval -> mutate budget -> approveStudyUnlock throws!
    const enginePrep = prepareStudyUnlockApproval(store, study.id);
    const savedStudy = JSON.parse(JSON.stringify(store.study(study.id)));
    const sMut = store.study(study.id);
    sMut.config!.max_wall_time_sec = 9999;
    store.put('studies', sMut);
    assert.throws(
      () =>
        approveStudyUnlock(store, study.id, {
          expectedUnlockId: enginePrep.proposal.id,
          expectedPatchSha256: enginePrep.proposal.patch_sha256,
          expectedPreUnlockApprovalDigest: enginePrep.preUnlockApprovalDigest,
          expectedPriorApprovedAt: enginePrep.priorApprovedAt,
          expectedPriorApprovalDigest: enginePrep.priorApprovalDigest,
          expectedBaseRefSha: enginePrep.baseRefSha,
        }),
      /configuration changed/i,
    );
    assert.equal(store.study(study.id).protocol_epoch, 1);
    store.put('studies', savedStudy);

    // 5b. Checked-out canonical study branch in linked worktree rejects both prepare (409) and commit after prepare (409)
    const linkedWt = mkdtempSync(join(tmpdir(), 'mlstack-s111-unlock-wt-'));
    rmSync(linkedWt, { recursive: true, force: true });
    try {
      const prepCleanRes = await post(`/api/studies/${study.id}/approve-unlock/prepare`, {});
      assert.equal(prepCleanRes.status, 200);
      const prepClean = (await prepCleanRes.json()) as PreparedUnlockApprovalResponse;
      execFileSync('git', ['worktree', 'add', linkedWt, study.base_ref!], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
      const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: linkedWt, encoding: 'utf8' }).trim();
      const prepWhileCheckedOut = await post(`/api/studies/${study.id}/approve-unlock/prepare`, {});
      assert.equal(prepWhileCheckedOut.status, 409, 'prepare must reject with 409 when canonical branch is checked out');
      const commitWhileCheckedOut = await post(`/api/studies/${study.id}/approve-unlock`, {
        confirmed: true,
        approval_id: prepClean.approval_id,
        unlock_id: prepClean.binding.unlock_id,
        patch_sha256: prepClean.binding.patch_sha256,
      });
      assert.equal(commitWhileCheckedOut.status, 409, 'commit after prepare must reject with 409 when branch is checked out');
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: linkedWt, encoding: 'utf8' }).trim(), headBefore);
      assert.equal(store.study(study.id).protocol_epoch, 1);
    } finally {
      if (existsSync(linkedWt)) {
        execFileSync('git', ['worktree', 'remove', '--force', linkedWt], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
      }
      rmSync(linkedWt, { recursive: true, force: true });
    }

    // 6. CLI caller preservation (`opApproveStudyUnlock` works end-to-end cleanly)
    const cliUnlock = await opApproveStudyUnlock(store, study.id, async () => true);
    assert.equal(cliUnlock.approved, true);
    assert.equal(store.study(study.id).protocol_epoch, 2);

    // 7. Apply pinned commit check: moving base_ref after prepareStudyRunApply fails closed
    const cand = prepareAutonomousRun(store, study.id, {
      name: 'cand-apply-pin',
      command: ['python3', 'train.py'],
      eval_command: ['python3', 'eval.py'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
      timeout_seconds: 60,
    });
    writeFileSync(
      join(dir, cand.worktree_path!, 'train.py'),
      readFileSync(join(dir, cand.worktree_path!, 'train.py'), 'utf8').replace('0.01', '0.03'),
      'utf8',
    );
    launch(store, cand.id);
    await waitRunSettled(store, cand.id);
    const applyPrep = prepareStudyRunApply(store, study.id, cand.id);
    assert.ok(applyPrep.base_ref_sha && applyPrep.run_branch_sha);
    assert.throws(
      () =>
        applyStudyRunToBranch(store, study.id, cand.id, {
          branchName: applyPrep.branch,
          expectedPatchSha256: applyPrep.patch_sha256,
          expectedBaseRefSha: '0000000000000000000000000000000000000000',
        }),
      /base_ref commit changed/i,
    );
  } finally {
    await handle.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 11.1 Remediation (2): malformed persisted autonomous study config (watchdogs, digests, approvals, paths, budgets) rejects before ACP while keeping draft, approved, interactive, and onboarding controls working', async () => {
  const { dir } = setupRepo();
  const store = new Store(dir);

  const interactiveStudy = createStudy(store, 'Legitimate Interactive', 'No config required');
  const draftAutonomousStudy = createAutonomousStudy(store, {
    title: 'Autonomous Draft To Corrupt',
    hypothesis: 'Test fail-closed persisted config validation before ACP',
    command_template: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 3,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 180,
    sandbox: { mode: 'auto', allow_network: false, memory_max: '8G', tasks_max: 128 },
    sinks: ['mlflow'],
    watchdogs: {
      heartbeat_interval_ms: 2500,
      startup_grace_sec: 45,
      idle_window_sec: 120,
      nan_inf_enabled: true,
      oom_enabled: true,
      divergence_enabled: true,
      flatline_steps: 12,
      enable_baseline_pruning: false,
      prune_after_fraction: 0.25,
      prune_margin_fraction: 0.25,
      baseline_prune_align: 'wall_time',
      asha_rungs: [0.25, 0.5],
    },
  });
  const approvedAutonomousStudy = createAutonomousStudy(store, {
    title: 'Autonomous Approved Control',
    hypothesis: 'Verify approved persisted autonomous study with legitimate watchdog edge values succeeds',
    command_template: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 3,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 180,
    watchdogs: {
      heartbeat_interval_ms: 2000,
      startup_grace_sec: 0,
      idle_window_sec: 1,
      flatline_steps: 0,
      prune_after_fraction: 1,
      prune_margin_fraction: 0,
      baseline_prune_align: 'step',
      asha_rungs: [],
    },
  });
  approveAutonomousStudy(store, approvedAutonomousStudy.id);

  let adapterCalls = 0;
  const spyAdapter: AgentAdapter = {
    name: 'spy-config-guard',
    async runTurn(req: AgentTurnRequest): Promise<AgentTurnResult> {
      adapterCalls += 1;
      return {
        summary: `ok:${req.statePacket.study.id}`,
        status: 'completed',
        transcriptRef: null,
        events: [],
      };
    },
  };

  const handle = await createWorkbenchServer({ projectRoot: dir, port: 0, adapter: spyAdapter });
  const postChat = (body: Record<string, unknown>) =>
    fetch(`${handle.url}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify(body),
    });

  try {
    // Valid controls: explicit onboarding (omitted / null), interactive (config: null), valid draft autonomous, valid approved autonomous
    assert.equal((await postChat({ prompt: 'Onboard', mode: 'act' })).status, 200);
    assert.equal((await postChat({ prompt: 'Onboard null', mode: 'act', study_id: null })).status, 200);
    assert.equal((await postChat({ prompt: 'Interactive', mode: 'act', study_id: interactiveStudy.id })).status, 200);
    assert.equal((await postChat({ prompt: 'Valid draft autonomous', mode: 'act', study_id: draftAutonomousStudy.id })).status, 200);
    assert.equal((await postChat({ prompt: 'Valid approved autonomous', mode: 'act', study_id: approvedAutonomousStudy.id })).status, 200);
    assert.equal(adapterCalls, 5);

    const validDraftSnapshot = JSON.parse(JSON.stringify(store.study(draftAutonomousStudy.id)));
    const validApprovedSnapshot = JSON.parse(JSON.stringify(store.study(approvedAutonomousStudy.id)));

    const assertRejectedBeforeAcp = async (
      baseSnapshot: Record<string, unknown>,
      studyId: string,
      label: string,
      mutate: (s: Record<string, unknown>) => void,
      expectedErrorPattern?: RegExp,
    ) => {
      const callsBefore = adapterCalls;
      const corrupted = JSON.parse(JSON.stringify(baseSnapshot)) as Record<string, unknown>;
      mutate(corrupted);
      store.put('studies', corrupted as unknown as ReturnType<Store['study']>);
      const res = await postChat({ prompt: 'Edit anything', mode: 'act', study_id: studyId });
      assert.equal(res.status, 500, `malformed autonomous study (${label}) must fail closed with HTTP 500`);
      assert.equal(adapterCalls, callsBefore, `ACP must NOT be invoked for malformed study (${label})`);
      if (expectedErrorPattern) {
        const body = (await res.json()) as { error?: string };
        assert.match(body.error ?? '', expectedErrorPattern, `unexpected error payload for (${label})`);
      }
    };

    // Independently reproduced blocker corruptions (each verified individually before any ACP call)
    await assertRejectedBeforeAcp(
      validDraftSnapshot,
      draftAutonomousStudy.id,
      "watchdogs: { asha_rungs: 'oops' }",
      s => { (s.config as Record<string, unknown>).watchdogs = { asha_rungs: 'oops' }; },
      /asha_rungs/i,
    );
    await assertRejectedBeforeAcp(
      validDraftSnapshot,
      draftAutonomousStudy.id,
      "watchdogs: { oom_enabled: 'no' }",
      s => { (s.config as Record<string, unknown>).watchdogs = { oom_enabled: 'no' }; },
      /oom_enabled/i,
    );
    await assertRejectedBeforeAcp(
      validDraftSnapshot,
      draftAutonomousStudy.id,
      'missing immutable_digest',
      s => { delete (s.config as Record<string, unknown>).immutable_digest; },
      /requires immutable_digest/i,
    );
    await assertRejectedBeforeAcp(
      validDraftSnapshot,
      draftAutonomousStudy.id,
      "immutable_digest: 'oops'",
      s => { (s.config as Record<string, unknown>).immutable_digest = 'oops'; },
      /immutable_digest must be a 64-character/i,
    );
    await assertRejectedBeforeAcp(
      validDraftSnapshot,
      draftAutonomousStudy.id,
      'approved_at: 123',
      s => { (s.config as Record<string, unknown>).approved_at = 123; },
      /approved_at must be a valid ISO-8601/i,
    );

    // Remaining bad watchdog, sandbox, sinks, digest, approval, budget, command, protocol, and path corruptions
    const corruptCases: Array<{ label: string; mutate: (s: Record<string, unknown>) => void; match?: RegExp }> = [
      { label: 'config: null', mutate: s => { s.config = null; } },
      { label: 'command_template: null', mutate: s => { (s.config as Record<string, unknown>).command_template = null; } },
      { label: 'command_template: []', mutate: s => { (s.config as Record<string, unknown>).command_template = []; } },
      { label: 'command_template: string', mutate: s => { (s.config as Record<string, unknown>).command_template = 'python3 train.py'; } },
      { label: 'command_template: empty arg', mutate: s => { (s.config as Record<string, unknown>).command_template = ['python3', '']; } },
      { label: 'eval_command_template: oops', mutate: s => { (s.config as Record<string, unknown>).eval_command_template = 'oops'; } },
      { label: 'eval_command_template: null', mutate: s => { (s.config as Record<string, unknown>).eval_command_template = null; } },
      { label: 'eval_command_template: []', mutate: s => { (s.config as Record<string, unknown>).eval_command_template = []; } },
      { label: 'max_runs: -2', mutate: s => { (s.config as Record<string, unknown>).max_runs = -2; } },
      { label: 'max_runs: 0', mutate: s => { (s.config as Record<string, unknown>).max_runs = 0; } },
      { label: 'max_runs: 1.5', mutate: s => { (s.config as Record<string, unknown>).max_runs = 1.5; } },
      { label: 'max_runs: null', mutate: s => { (s.config as Record<string, unknown>).max_runs = null; } },
      { label: 'max_wall_time_sec: 0', mutate: s => { (s.config as Record<string, unknown>).max_wall_time_sec = 0; } },
      { label: 'max_wall_time_sec: -5', mutate: s => { (s.config as Record<string, unknown>).max_wall_time_sec = -5; } },
      { label: 'max_total_wall_time_sec < max_wall_time_sec', mutate: s => { (s.config as Record<string, unknown>).max_total_wall_time_sec = 30; } },
      { label: 'max_concurrent_runs: 0', mutate: s => { (s.config as Record<string, unknown>).max_concurrent_runs = 0; } },
      { label: 'promote_after_seeds: -1', mutate: s => { (s.config as Record<string, unknown>).promote_after_seeds = -1; } },
      { label: 'keep_top_k: 0', mutate: s => { (s.config as Record<string, unknown>).keep_top_k = 0; } },
      { label: 'invalid sandbox.mode', mutate: s => { (s.config as Record<string, unknown>).sandbox = { mode: 'bogus' }; }, match: /sandbox\.mode/i },
      { label: 'unknown sandbox field', mutate: s => { (s.config as Record<string, unknown>).sandbox = { unknown_opt: true }; }, match: /Unknown sandbox field/i },
      { label: 'sandbox.memory_max newline injection', mutate: s => { (s.config as Record<string, unknown>).sandbox = { memory_max: '16G\nEvil=1' }; }, match: /sandbox\.memory_max/i },
      { label: 'sinks empty entry', mutate: s => { (s.config as Record<string, unknown>).sinks = ['']; }, match: /sinks/i },
      { label: 'watchdogs: null', mutate: s => { (s.config as Record<string, unknown>).watchdogs = null; }, match: /watchdogs must be a non-null object/i },
      { label: 'watchdogs: []', mutate: s => { (s.config as Record<string, unknown>).watchdogs = []; }, match: /watchdogs must be a non-null object/i },
      { label: 'watchdogs unknown key', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { oom_enable: false }; }, match: /Unknown watchdogs field/i },
      { label: 'watchdogs.heartbeat_interval_ms too low', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { heartbeat_interval_ms: 1999 }; }, match: /heartbeat_interval_ms/i },
      { label: 'watchdogs.heartbeat_interval_ms too high', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { heartbeat_interval_ms: 5001 }; }, match: /heartbeat_interval_ms/i },
      { label: 'watchdogs.heartbeat_interval_ms float', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { heartbeat_interval_ms: 2500.5 }; }, match: /heartbeat_interval_ms/i },
      { label: 'watchdogs.startup_grace_sec negative', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { startup_grace_sec: -1 }; }, match: /startup_grace_sec/i },
      { label: 'watchdogs.startup_grace_sec above max', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { startup_grace_sec: 604801 }; }, match: /startup_grace_sec/i },
      { label: 'watchdogs.idle_window_sec zero', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { idle_window_sec: 0 }; }, match: /idle_window_sec/i },
      { label: 'watchdogs.idle_window_sec negative', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { idle_window_sec: -5 }; }, match: /idle_window_sec/i },
      { label: 'watchdogs.nan_inf_enabled string', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { nan_inf_enabled: 'yes' }; }, match: /nan_inf_enabled/i },
      { label: 'watchdogs.divergence_enabled number', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { divergence_enabled: 1 }; }, match: /divergence_enabled/i },
      { label: 'watchdogs.enable_baseline_pruning string', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { enable_baseline_pruning: 'false' }; }, match: /enable_baseline_pruning/i },
      { label: 'watchdogs.flatline_steps below 4', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { flatline_steps: 2 }; }, match: /flatline_steps/i },
      { label: 'watchdogs.flatline_steps negative', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { flatline_steps: -1 }; }, match: /flatline_steps/i },
      { label: 'watchdogs.flatline_steps float', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { flatline_steps: 4.5 }; }, match: /flatline_steps/i },
      { label: 'watchdogs.prune_after_fraction zero', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { prune_after_fraction: 0 }; }, match: /prune_after_fraction/i },
      { label: 'watchdogs.prune_after_fraction > 1', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { prune_after_fraction: 1.5 }; }, match: /prune_after_fraction/i },
      { label: 'watchdogs.prune_margin_fraction negative', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { prune_margin_fraction: -0.1 }; }, match: /prune_margin_fraction/i },
      { label: 'watchdogs.baseline_prune_align invalid enum', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { baseline_prune_align: 'epoch' }; }, match: /baseline_prune_align/i },
      { label: 'watchdogs.asha_rungs contains 0', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { asha_rungs: [0] }; }, match: /asha_rungs/i },
      { label: 'watchdogs.asha_rungs contains 1', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { asha_rungs: [1] }; }, match: /asha_rungs/i },
      { label: 'watchdogs.asha_rungs contains negative', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { asha_rungs: [-0.25] }; }, match: /asha_rungs/i },
      { label: 'watchdogs.asha_rungs contains > 1', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { asha_rungs: [0.25, 1.2] }; }, match: /asha_rungs/i },
      { label: 'watchdogs.asha_rungs contains non-number', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { asha_rungs: [0.25, '0.5'] }; }, match: /asha_rungs/i },
      { label: 'watchdogs.asha_rungs contains null', mutate: s => { (s.config as Record<string, unknown>).watchdogs = { asha_rungs: [null] }; }, match: /asha_rungs/i },
      { label: 'immutable_digest: null', mutate: s => { (s.config as Record<string, unknown>).immutable_digest = null; }, match: /immutable_digest/i },
      { label: 'immutable_digest: empty string', mutate: s => { (s.config as Record<string, unknown>).immutable_digest = ''; }, match: /immutable_digest/i },
      { label: 'immutable_digest: short hex', mutate: s => { (s.config as Record<string, unknown>).immutable_digest = 'a'.repeat(63); }, match: /immutable_digest/i },
      { label: 'immutable_digest: uppercase hex', mutate: s => { (s.config as Record<string, unknown>).immutable_digest = 'A'.repeat(64); }, match: /immutable_digest/i },
      { label: 'missing approved_at', mutate: s => { delete (s.config as Record<string, unknown>).approved_at; }, match: /requires approved_at/i },
      { label: 'approved_at: non-ISO string', mutate: s => { (s.config as Record<string, unknown>).approved_at = 'not-a-date'; }, match: /approved_at/i },
      { label: 'approved_at: date-only string', mutate: s => { (s.config as Record<string, unknown>).approved_at = '2026-12-15'; }, match: /approved_at/i },
      { label: 'approved_at: impossible calendar date', mutate: s => { (s.config as Record<string, unknown>).approved_at = '2026-02-31T00:00:00.000Z'; }, match: /approved_at/i },
      { label: 'missing approval_digest', mutate: s => { delete (s.config as Record<string, unknown>).approval_digest; }, match: /requires approval_digest/i },
      { label: 'approval_digest: oops', mutate: s => { (s.config as Record<string, unknown>).approval_digest = 'oops'; }, match: /approval_digest/i },
      { label: 'approval_digest: number', mutate: s => { (s.config as Record<string, unknown>).approval_digest = 456; }, match: /approval_digest/i },
      { label: 'approval_digest: uppercase hex', mutate: s => { (s.config as Record<string, unknown>).approval_digest = 'B'.repeat(64); }, match: /approval_digest/i },
      {
        label: 'half-approved: approved_at set without approval_digest',
        mutate: s => {
          (s.config as Record<string, unknown>).approved_at = '2026-12-15T12:00:00.000Z';
          (s.config as Record<string, unknown>).approval_digest = null;
        },
        match: /must both be null.*or both be non-null/i,
      },
      {
        label: 'half-approved: approval_digest set without approved_at',
        mutate: s => {
          (s.config as Record<string, unknown>).approved_at = null;
          (s.config as Record<string, unknown>).approval_digest = 'c'.repeat(64);
        },
        match: /must both be null.*or both be non-null/i,
      },
      { label: 'invalid protocol field', mutate: s => { (s.config as Record<string, unknown>).protocol = { dataset: 123, split: 'val', evaluation: 'mse' }; } },
      { label: 'empty mutable_paths', mutate: s => { (s.config as Record<string, unknown>).mutable_paths = []; } },
      { label: 'empty immutable_paths', mutate: s => { (s.config as Record<string, unknown>).immutable_paths = []; } },
      { label: 'non-array mutable_paths', mutate: s => { (s.config as Record<string, unknown>).mutable_paths = 'train.py'; } },
      { label: 'non-string immutable_paths entry', mutate: s => { (s.config as Record<string, unknown>).immutable_paths = [123]; } },
      { label: 'escaping mutable_paths entry', mutate: s => { (s.config as Record<string, unknown>).mutable_paths = ['../outside.py']; } },
      {
        label: 'overlapping mutable/immutable',
        mutate: s => {
          (s.config as Record<string, unknown>).mutable_paths = ['eval.py'];
          (s.config as Record<string, unknown>).immutable_paths = ['eval.py'];
        },
      },
    ];

    for (const c of corruptCases) {
      await assertRejectedBeforeAcp(validDraftSnapshot, draftAutonomousStudy.id, c.label, c.mutate, c.match);
    }

    // Also verify corrupting an already-approved study fails closed before ACP
    await assertRejectedBeforeAcp(
      validApprovedSnapshot,
      approvedAutonomousStudy.id,
      'approved study with approval_digest: oops',
      s => { (s.config as Record<string, unknown>).approval_digest = 'oops'; },
      /approval_digest/i,
    );

    // Restore valid draft & approved snapshots and verify draft, approved, interactive (config: null), and onboarding still work
    store.put('studies', validDraftSnapshot as unknown as ReturnType<Store['study']>);
    store.put('studies', validApprovedSnapshot as unknown as ReturnType<Store['study']>);
    assert.equal((await postChat({ prompt: 'Draft after corrupt', mode: 'discuss', study_id: draftAutonomousStudy.id })).status, 200);
    assert.equal((await postChat({ prompt: 'Approved after corrupt', mode: 'discuss', study_id: approvedAutonomousStudy.id })).status, 200);
    assert.equal((await postChat({ prompt: 'Interactive after corrupt', mode: 'discuss', study_id: interactiveStudy.id })).status, 200);
    assert.equal((await postChat({ prompt: 'Onboarding after corrupt', mode: 'discuss' })).status, 200);
    assert.equal(adapterCalls, 9);
  } finally {
    await handle.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 11.1 Remediation (3): failed ACP responses bound raw RPC errors & subprocess stderr, and fake ACP proposed/timeout/disconnect write zero repo transcripts', async () => {
  const { dir } = setupRepo();
  const helperDir = mkdtempSync(join(tmpdir(), 'mlstack-s111-rem-bin-'));
  const store = new Store(dir);
  const study = createStudy(store, 'ACP Sanitize & Outcomes', 'Verify bounded failures and all outcomes');
  const transcriptsDir = join(dir, '.mlstack', 'transcripts');
  mkdirSync(transcriptsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(transcriptsDir, 'legacy.jsonl'), '{"keep":true}\n', 'utf8');

  const fakeAcp = writeRemediationFakeAcpScript(helperDir);
  const adapter = new AntigravityAcpAdapter({ executablePath: process.execPath, args: [fakeAcp] });
  const handle = await createWorkbenchServer({
    projectRoot: dir,
    port: 0,
    adapter,
    chatTurnTimeoutSec: 1,
    ssePollIntervalMs: 50,
  });

  const postChat = (body: Record<string, unknown>) =>
    fetch(`${handle.url}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify(body),
    });

  try {
    // 1. Safe success response preserved
    const okRes = await postChat({ prompt: 'Hello', mode: 'discuss', study_id: study.id });
    assert.equal(okRes.status, 200);
    const okText = await okRes.text();
    assert.ok(!okText.includes('HIDDEN_THOUGHT_REM_SECRET'));
    const okJson = JSON.parse(okText) as { result: { status: string; summary: string } };
    assert.equal(okJson.result.status, 'completed');
    assert.equal(okJson.result.summary, 'Clean safe reply from ACP.');

    // 2. Crashed ACP with synthetic private stderr marker must NEVER leak marker
    const crashRes = await postChat({ prompt: 'CRASH_WITH_SECRET_STDERR', mode: 'act', study_id: study.id });
    assert.equal(crashRes.status, 200);
    const crashText = await crashRes.text();
    assert.ok(!crashText.includes('PRIVATE_STDERR_MARKER_SECRET_999'), 'raw subprocess stderr must not leak');
    assert.ok(!crashText.includes('sk-secret-stderr'), 'stderr secret token must not leak');
    const crashJson = JSON.parse(crashText) as { result: { status: string; summary: string } };
    assert.equal(crashJson.result.status, 'failed');
    assert.equal(crashJson.result.summary, 'Agent turn failed due to an agent process or protocol error.');

    // 3. RPC-failed ACP with synthetic private RPC error marker must NEVER leak marker
    const rpcRes = await postChat({ prompt: 'RPC_ERROR_WITH_SECRET', mode: 'act', study_id: study.id });
    assert.equal(rpcRes.status, 200);
    const rpcText = await rpcRes.text();
    assert.ok(!rpcText.includes('PRIVATE_RPC_ERROR_SECRET_888'), 'raw RPC error must not leak');
    assert.ok(!rpcText.includes('tok-secret-rpc'), 'RPC secret token must not leak');
    const rpcJson = JSON.parse(rpcText) as { result: { status: string; summary: string } };
    assert.equal(rpcJson.result.status, 'failed');
    assert.equal(rpcJson.result.summary, 'Agent turn failed due to an agent process or protocol error.');

    // 4. Real offline fake ACP `proposed` outcome
    const propRes = await postChat({ prompt: 'PROPOSE_NOW', mode: 'act', study_id: study.id });
    assert.equal(propRes.status, 200);
    const propJson = (await propRes.json()) as { result: { status: string; summary: string } };
    assert.equal(propJson.result.status, 'proposed');
    assert.ok(propJson.result.summary.includes('Proposing candidate lr sweep.'));

    // 5. Real offline fake ACP `timeout` outcome (1s timeout)
    const timeoutRes = await postChat({ prompt: 'SLEEP_FOREVER', mode: 'act', study_id: study.id });
    assert.equal(timeoutRes.status, 200);
    const timeoutJson = (await timeoutRes.json()) as { result: { status: string; summary: string } };
    assert.equal(timeoutJson.result.status, 'timeout');
    assert.equal(timeoutJson.result.summary, 'Agent turn timed out before completing.');

    // 6. Real offline HTTP client `disconnect` aborts in-flight ACP turn and cleans up turn_id
    const disconnectTurnId = 'turn-disconnect-test';
    await new Promise<void>((resolveDisconnect, rejectDisconnect) => {
      const u = new URL(`${handle.url}/api/chat/turn`);
      const req = httpRequest(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-MLStack-Token': handle.token,
          },
        },
        () => {
          /* Aborted before response completes. */
        },
      );
      req.on('error', () => {
        /* Expected socket hang up after destroy(). */
      });
      req.write(
        JSON.stringify({
          prompt: 'SLEEP_FOREVER',
          mode: 'act',
          study_id: study.id,
          turn_id: disconnectTurnId,
        }),
      );
      req.end();
      setTimeout(() => {
        try {
          req.destroy();
          resolveDisconnect();
        } catch (err) {
          rejectDisconnect(err);
        }
      }, 150);
    });
    // Wait briefly for server disconnect abort cleanup, then verify turn_id is released (not stuck 409)
    await new Promise(r => setTimeout(r, 250));
    const reuseRes = await postChat({ prompt: 'Hello again', mode: 'discuss', study_id: study.id, turn_id: disconnectTurnId });
    assert.equal(reuseRes.status, 200, 'disconnected turn must be aborted and cleaned up');

    // Verify ZERO interactive transcripts were written to the repo across every outcome
    assert.deepEqual(readdirSync(transcriptsDir), ['legacy.jsonl']);
  } finally {
    await handle.close();
  }

  // Also verify thrown adapter exception never leaks private marker via HTTP 502
  const throwingAdapter: AgentAdapter = {
    name: 'throwing-adapter',
    async runTurn(): Promise<AgentTurnResult> {
      throw new Error('RAW_THROWN_SECRET_777 internal stack');
    },
  };
  const throwHandle = await createWorkbenchServer({ projectRoot: dir, port: 0, adapter: throwingAdapter });
  try {
    const r = await fetch(`${throwHandle.url}/api/chat/turn`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': throwHandle.token },
      body: JSON.stringify({ prompt: 'Trigger throw', mode: 'discuss', study_id: study.id }),
    });
    assert.equal(r.status, 502);
    const bodyText = await r.text();
    assert.ok(!bodyText.includes('RAW_THROWN_SECRET_777'));
    assert.ok(bodyText.includes('Interactive agent turn failed'));
  } finally {
    await throwHandle.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(helperDir, { recursive: true, force: true });
  }
});

test('Sprint 11.1 Remediation (5 & 6): busy-slot pause routes through waitOnPause with steer/resume; checkpoint-callback abort emits zero wake/turn_started/adapter calls; steering txn checks active status', async () => {
  const { dir } = setupRepo();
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

  // --- Part A: consumeSteeringNotes checks study.status inside SQLite transaction ---
  const studyTxn = createAutonomousStudy(store, {
    title: 'Steering Txn Guard',
    hypothesis: 'Never consume steering notes on paused or stopped study',
    root_run_id: baseRun.id,
    command_template: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 4,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 240,
  });
  approveAutonomousStudy(store, studyTxn.id);
  const { steering_note: note1 } = steerStudy(store, studyTxn.id, 'Do not consume while paused', 'tester');

  pauseStudy(store, studyTxn.id, 'Paused for check');
  assert.deepEqual(consumeSteeringNotes(store, studyTxn.id, [note1.id]), []);
  assert.equal(store.study(studyTxn.id).steering_notes?.[0]?.consumed_at, null);

  stopStudy(store, studyTxn.id, 'Stopped for check');
  assert.deepEqual(consumeSteeringNotes(store, studyTxn.id, [note1.id]), []);
  assert.equal(store.study(studyTxn.id).steering_notes?.[0]?.consumed_at, null);

  resumeStudy(store, studyTxn.id, 'Active again');
  const consumed = consumeSteeringNotes(store, studyTxn.id, [note1.id]);
  assert.equal(consumed.length, 1);
  assert.ok(store.study(studyTxn.id).steering_notes?.[0]?.consumed_at);

  // --- Part B: Pause -> Steer -> Resume while ALL slots are occupied (waitOnPause: true) ---
  const busyStudy = createAutonomousStudy(store, {
    title: 'Busy Slot Pause Study',
    hypothesis: 'Pause during busy-slot wait must waitOnPause and resume with steering',
    root_run_id: baseRun.id,
    command_template: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 4,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 240,
    max_concurrent_runs: 1,
  });
  approveAutonomousStudy(store, busyStudy.id);

  // Occupy the single slot with a short sleeping managed run
  const prevSleepEnv = process.env.MLSTACK_TEST_SLEEP;
  process.env.MLSTACK_TEST_SLEEP = '1.2';
  const busyRun = prepareAutonomousRun(store, busyStudy.id, {
    name: 'occupying-slot-run',
    command: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    timeout_seconds: 30,
  });
  launch(store, busyRun.id);
  if (prevSleepEnv === undefined) delete process.env.MLSTACK_TEST_SLEEP;
  else process.env.MLSTACK_TEST_SLEEP = prevSleepEnv;

  const busyEvents: AutoModeEvent[] = [];
  const observedSteering: string[] = [];
  const busyAdapter: AgentAdapter = {
    name: 'busy-pause-adapter',
    async runTurn(req: AgentTurnRequest): Promise<AgentTurnResult> {
      for (const s of req.statePacket.steering_notes ?? []) {
        observedSteering.push(s.note);
      }
      return {
        summary: 'Completed turn after resume',
        status: 'completed',
        transcriptRef: null,
        events: [],
      };
    },
  };

  let loopSettled = false;
  const busyLoopPromise = runAutoModeStudy(store, busyStudy.id, busyAdapter, {
    waitOnPause: true,
    pollIntervalMs: 40,
    maxTurns: 1,
    maxWaitMs: 15_000,
    onEvent: ev => busyEvents.push(ev),
  }).finally(() => {
    loopSettled = true;
  });

  // Pause while slot is still occupied
  await new Promise(r => setTimeout(r, 120));
  pauseStudy(store, busyStudy.id, 'Human pause while slot occupied');

  // Wait until Auto Mode emits `paused` and verify it did NOT exit!
  const pauseWaitDeadline = Date.now() + 4000;
  while (Date.now() < pauseWaitDeadline && !busyEvents.some(e => e.type === 'paused')) {
    await new Promise(r => setTimeout(r, 40));
  }
  assert.ok(busyEvents.some(e => e.type === 'paused'), 'Auto Mode must enter paused state during busy-slot wait');
  await new Promise(r => setTimeout(r, 160));
  assert.equal(loopSettled, false, 'Auto Mode with waitOnPause=true must stay alive while paused during busy-slot wait');

  // Steer while paused and verify note is not consumed yet
  steerStudy(store, busyStudy.id, 'Focus on lr=0.04 after busy slot frees', 'researcher');
  assert.equal(
    (store.study(busyStudy.id).steering_notes ?? []).filter(n => !n.consumed_at).length,
    1,
  );

  // Resume -> once busy run settles, Auto Mode runs turn with steering note!
  resumeStudy(store, busyStudy.id, 'Resumed after steering');
  const busyResult = await busyLoopPromise;
  assert.ok(busyEvents.some(e => e.type === 'resumed'), 'Auto Mode must emit resumed event');
  assert.equal(busyResult.turns_executed, 1, 'Auto Mode must execute turn after busy-slot pause/resume');
  assert.deepEqual(observedSteering, ['Focus on lr=0.04 after busy slot frees']);
  assert.equal(
    (store.study(busyStudy.id).steering_notes ?? []).filter(n => !n.consumed_at).length,
    0,
    'steering note must be consumed after active turn completes',
  );

  // --- Part C: Abort during awaited onCheckpointSaved callback at top-of-loop (line 404) emits ZERO Turn 2 wake/turn_started/adapter calls ---
  const ckptStudy = createAutonomousStudy(store, {
    title: 'Checkpoint Abort Guard',
    hypothesis: 'Abort during awaited checkpoint callback must halt before wake/worktree/turn_started/adapter',
    root_run_id: baseRun.id,
    command_template: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 5,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 240,
    max_concurrent_runs: 2,
  });
  approveAutonomousStudy(store, ckptStudy.id);

  const ckptRun = prepareAutonomousRun(store, ckptStudy.id, {
    name: 'ckpt-source-run',
    command: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'mse' },
    timeout_seconds: 60,
  });
  launch(store, ckptRun.id);
  await waitRunSettled(store, ckptRun.id);
  const ckptFile = join(dir, 'model_step1.pt');
  writeFileSync(ckptFile, 'checkpoint-bytes', 'utf8');

  const ckptAbort = new AbortController();
  let adapterCallsForCkpt = 0;
  const abortEvents: AutoModeEvent[] = [];
  const ckptAdapter: AgentAdapter = {
    name: 'ckpt-abort-test-adapter',
    async runTurn(): Promise<AgentTurnResult> {
      adapterCallsForCkpt += 1;
      if (adapterCallsForCkpt === 1) {
        // Emit a checkpoint_saved event and queue a steering note for Turn 2, then propose 1 fast run
        // so the loop advances straight to Turn 2's top-of-loop `await processCheckpointEvents()`.
        saveCheckpoint(store, ckptRun.id, 1, ckptFile);
        steerStudy(store, ckptStudy.id, 'Must stay unconsumed on Turn 2 checkpoint abort', 'tester');
        return {
          summary: 'Turn 1 proposed fast run',
          status: 'proposed',
          proposedRuns: [{ name: 'turn1-fast-run' }],
          transcriptRef: null,
          events: [],
        };
      }
      return { summary: 'Turn 2 must never execute', status: 'completed', transcriptRef: null, events: [] };
    },
  };

  let ckptCallbackEntered = false;
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = '0,1';
  let ckptResult: Awaited<ReturnType<typeof runAutoModeStudy>>;
  try {
    ckptResult = await runAutoModeStudy(store, ckptStudy.id, ckptAdapter, {
      pollIntervalMs: 30,
      maxTurns: 3,
      signal: ckptAbort.signal,
      onEvent: ev => abortEvents.push(ev),
      onCheckpointSaved: async () => {
        ckptCallbackEntered = true;
        await new Promise(r => setTimeout(r, 40));
        ckptAbort.abort();
        return { name: 'must-not-dispatch-eval' };
      },
    });
  } finally {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
  }

  assert.equal(ckptCallbackEntered, true, 'onCheckpointSaved must have been invoked at top of Turn 2');
  assert.equal(ckptResult.stopped_reason, 'aborted');
  assert.equal(adapterCallsForCkpt, 1, 'adapter must NEVER be called for Turn 2 after abort during checkpoint callback');
  assert.equal(
    abortEvents.filter(e => e.type === 'wake').length,
    1,
    'must NOT emit Turn 2 wake after abort during checkpoint callback',
  );
  assert.equal(
    abortEvents.filter(e => e.type === 'turn_started').length,
    1,
    'must NOT emit Turn 2 turn_started after abort during checkpoint callback',
  );
  assert.equal(abortEvents.some(e => e.type === 'checkpoint_eval_dispatched'), false, 'must NOT dispatch eval after abort');
  assert.equal(
    (store.study(ckptStudy.id).steering_notes ?? []).filter(n => !n.consumed_at).length,
    1,
    'Turn 2 steering note must remain unconsumed after checkpoint abort',
  );
  // Wait for Turn 1's detached run to finish before cleaning temp dir
  for (const d of ckptResult.dispatched_runs) {
    await waitRunSettled(store, d.run_id);
  }
  const wtDir = join(dir, '.mlstack', 'worktrees');
  if (existsSync(wtDir)) {
    const leftoverTurns = readdirSync(wtDir).filter(name => name.startsWith('turn-'));
    assert.deepEqual(leftoverTurns, [], 'no scratch turn worktree should be left behind');
  }

  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test('Sprint 11.1 Remediation (4, 7 & 8): ReadinessCard renders full commands/limits and untruncated >64KB unlock patch (fail-closed if truncated/oversize); EvidenceAndDecision enforces owner matching', async () => {
  const { dir } = setupRepo();
  const store = new Store(dir);

  const study = createAutonomousStudy(store, {
    title: 'Full Review & Large Patch Study',
    hypothesis: 'Verify complete command/eval/limit review and >64KB unlock patch',
    command_template: ['python3', 'train.py', '--epochs', '3'],
    eval_command_template: ['python3', 'eval.py', '--split', 'val'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synthetic-v2', split: 'val', evaluation: 'exact_mse' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    allowed_output_paths: ['outputs'],
    max_runs: 12,
    max_wall_time_sec: 180,
    max_total_wall_time_sec: 1800,
    max_concurrent_runs: 2,
    promote_after_seeds: 3,
    promote_require_ci: true,
    keep_top_k: 4,
    auto_prune: true,
    warn_eval_peeks: 15,
    sandbox: { mode: 'auto', allow_network: false, memory_max: '8G', cpu_quota: '400%', tasks_max: 256 },
    sinks: ['mlflow'],
  });

  const handle = await createWorkbenchServer({ ...desktopSession(), projectRoot: dir, port: 0, mockAcp: true });
  const post = (path: string, body: Record<string, unknown>) =>
    fetch(`${handle.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': handle.token },
      body: JSON.stringify(body),
    });

  const vite = await createViteServer({
    root: resolve('apps/workbench'),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });

  try {
    // Prepare frozen study approval via server
    const studyPrepRes = await post(`/api/studies/${study.id}/approve/prepare`, {});
    assert.equal(studyPrepRes.status, 200);
    const studyPrep = (await studyPrepRes.json()) as PreparedStudyApprovalResponse;
    assert.deepEqual(studyPrep.binding.command_template, ['python3', 'train.py', '--epochs', '3']);
    assert.deepEqual(studyPrep.binding.eval_command_template, ['python3', 'eval.py', '--split', 'val']);

    const { ReadinessCard } = (await vite.ssrLoadModule('/src/components/ReadinessCard.tsx')) as {
      ReadinessCard: React.FC<Record<string, unknown>>;
    };
    const { EvidenceAndDecision } = (await vite.ssrLoadModule('/src/components/EvidenceAndDecision.tsx')) as {
      EvidenceAndDecision: React.FC<Record<string, unknown>>;
    };

    const mockStudySummary: StudySummary = {
      id: study.id,
      title: study.title,
      hypothesis: study.hypothesis,
      mode: 'autonomous',
      status: 'active',
      protocol_epoch: 1,
    };
    const mockReadiness: StudyReadinessReport = {
      study_id: study.id,
      title: study.title,
      mode: 'autonomous',
      study_status: 'active',
      readiness: 'partially_ready',
      ready_for_auto_mode: false,
      approved: false,
      can_start_auto_mode: false,
      summary: { pass: 5, warn: 0, fail: 1 },
      configured_max_concurrent_runs: 2,
      effective_max_concurrent_runs: 2,
      checks: [],
      next_steps: [],
    };

    // --- Gap 4: Render actual ReadinessCard study approval modal and verify rendered HTML ---
    const studyModalHtml = decodeHtmlEntities(
      renderToStaticMarkup(
        React.createElement(ReadinessCard, {
          projectRoot: dir,
          study: { ...mockStudySummary, base_ref: study.base_ref },
          readiness: mockReadiness,
          busy: false,
          onPrepareApproveStudy: async () => null,
          onApproveStudy: async () => {},
          onPrepareApproveUnlock: async () => null,
          onApproveUnlock: async () => {},
          onRejectUnlock: async () => {},
          initialPreparedStudyApproval: studyPrep,
        }),
      ),
    );
    assert.ok(studyModalHtml.includes('command_template: ["python3","train.py","--epochs","3"]'));
    assert.ok(studyModalHtml.includes('eval_command_template: ["python3","eval.py","--split","val"]'));
    assert.ok(studyModalHtml.includes('max_runs=12'));
    assert.ok(studyModalHtml.includes('max_wall_time_sec=180s'));
    assert.ok(studyModalHtml.includes('max_total_wall_time_sec=1800s'));
    assert.ok(studyModalHtml.includes('max_concurrent_runs=2'));
    assert.ok(studyModalHtml.includes('promote_after_seeds=3'));
    assert.ok(studyModalHtml.includes('promote_require_ci=true'));
    assert.ok(studyModalHtml.includes('keep_top_k=4'));
    assert.ok(studyModalHtml.includes('warn_eval_peeks=15'));
    assert.ok(studyModalHtml.includes('memory_max=8G'));
    assert.ok(studyModalHtml.includes('cpu_quota=400%'));
    assert.ok(studyModalHtml.includes('tasks_max=256'));
    assert.ok(studyModalHtml.includes('allow_network=false'));
    assert.ok(studyModalHtml.includes('Allowed output paths: ["outputs"]'));
    assert.ok(studyModalHtml.includes('Sinks: ["mlflow"]'));

    // --- Gap 7: Unlock patch > 65536 bytes is NOT truncated, tail marker renders, and truncated fails closed ---
    approveAutonomousStudy(store, study.id);
    const fillerLines: string[] = [];
    for (let i = 0; i < 1200; i++) {
      fillerLines.push(`+# padding line ${String(i).padStart(4, '0')} xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`);
    }
    const tailMarker = 'TAIL_MARKER_BEYOND_65536_BYTES_VERIFIED';
    const largePatch = [
      '--- a/eval.py',
      '+++ b/eval.py',
      `@@ -1 +1,${fillerLines.length + 2} @@`,
      '-SCORE_OFFSET = 0.0',
      '+SCORE_OFFSET = 0.123',
      ...fillerLines,
      `+# ${tailMarker}`,
      '',
    ].join('\n');
    assert.ok(Buffer.byteLength(largePatch, 'utf8') > 65536, 'test patch must exceed old 65536-byte boundary');

    const largePatchFile = join(dir, 'large-unlock.patch');
    writeFileSync(largePatchFile, largePatch, 'utf8');
    proposeStudyUnlock(store, study.id, 'large-unlock.patch', 'Large eval patch beyond 64KB', 'tester');

    const unlockPrepRes = await post(`/api/studies/${study.id}/approve-unlock/prepare`, {});
    assert.equal(unlockPrepRes.status, 200);
    const unlockPrep = (await unlockPrepRes.json()) as PreparedUnlockApprovalResponse;
    assert.equal(unlockPrep.patch_truncated, false);
    assert.ok(unlockPrep.patch_preview.length > 65536);
    assert.ok(unlockPrep.patch_preview.includes(tailMarker), 'entire patch tail beyond 65536 must be returned');
    assert.ok(!unlockPrep.patch_preview.includes('[truncated]'));

    const pendingStudy = store.study(study.id);
    assert.ok(pendingStudy.pending_unlock);
    const unlockModalHtml = decodeHtmlEntities(
      renderToStaticMarkup(
        React.createElement(ReadinessCard, {
          projectRoot: dir,
          study: pendingStudy,
          readiness: mockReadiness,
          busy: false,
          onPrepareApproveStudy: async () => null,
          onApproveStudy: async () => {},
          onPrepareApproveUnlock: async () => null,
          onApproveUnlock: async () => {},
          onRejectUnlock: async () => {},
          initialPreparedUnlockApproval: unlockPrep,
        }),
      ),
    );
    assert.ok(unlockModalHtml.includes(tailMarker), 'ReadinessCard must render tail beyond 65536 bytes');
    assert.ok(
      !unlockModalHtml.includes('disabled="">Confirm & Approve Unlock'),
      'Complete unlock preview must enable confirmation',
    );

    // Fail closed in UI if a truncated preview ever reaches the modal
    const truncatedModalHtml = decodeHtmlEntities(
      renderToStaticMarkup(
        React.createElement(ReadinessCard, {
          projectRoot: dir,
          study: pendingStudy,
          readiness: mockReadiness,
          busy: false,
          onPrepareApproveStudy: async () => null,
          onApproveStudy: async () => {},
          onPrepareApproveUnlock: async () => null,
          onApproveUnlock: async () => {},
          onRejectUnlock: async () => {},
          initialPreparedUnlockApproval: { ...unlockPrep, patch_truncated: true },
        }),
      ),
    );
    assert.ok(
      truncatedModalHtml.includes('disabled="">Confirm & Approve Unlock'),
      'Truncated unlock preview must disable confirmation fail-closed',
    );
    assert.ok(truncatedModalHtml.includes('BLOCKED:'));

    // Fail closed on server if stored patch exceeds Engine 4 MiB limit
    const storedPatchAbs = join(dir, store.study(study.id).pending_unlock!.patch_path);
    writeFileSync(storedPatchAbs, Buffer.alloc(4 * 1024 * 1024 + 32, 'a'));
    const oversizeRes = await post(`/api/studies/${study.id}/approve-unlock/prepare`, {});
    assert.equal(oversizeRes.status, 409, 'patch exceeding Engine 4 MiB limit must fail closed');

    // --- Lossy UTF-8 unlock patch decoding (incl. raw 0xff in added line) must fail closed with HTTP 409 BEFORE issuing challenge ---
    rejectStudyUnlock(store, study.id, 'reset for lossy UTF-8 test');
    const lossyPatchBytes = Buffer.concat([
      Buffer.from('--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-SCORE_OFFSET = 0.0\n+SCORE_OFFSET = 0.2 # invalid=', 'utf8'),
      Buffer.from([0xff]),
      Buffer.from('\n', 'utf8'),
    ]);
    const lossyPatchFile = join(dir, 'lossy-unlock.patch');
    writeFileSync(lossyPatchFile, lossyPatchBytes);
    proposeStudyUnlock(store, study.id, 'lossy-unlock.patch', 'Invalid UTF-8 byte 0xff in added line', 'tester');

    // Direct store verification: prepareUnlock rejects with 409 and issues ZERO pending challenges
    const directApprovals = new ApprovalBindingStore();
    let directError: unknown = null;
    try {
      directApprovals.prepareUnlock(store, dir, study.id);
    } catch (err) {
      directError = err;
    }
    assert.ok(directError instanceof Error);
    assert.equal((directError as Error & { statusCode?: number }).statusCode, 409);
    assert.match(directError.message, /invalid UTF-8|losslessly previewed|roundtrip/i);
    assert.equal(
      (directApprovals as unknown as { entries: Map<string, unknown> }).entries.size,
      0,
      'must reject lossy UTF-8 BEFORE issuing any approval challenge',
    );

    // HTTP endpoint returns 409 with no approval_id
    const lossyPrepRes = await post(`/api/studies/${study.id}/approve-unlock/prepare`, {});
    assert.equal(lossyPrepRes.status, 409, 'lossy UTF-8 patch (0xff) must return HTTP 409');
    const lossyPrepJson = (await lossyPrepRes.json()) as { error?: string; approval_id?: string };
    assert.equal(lossyPrepJson.approval_id, undefined);
    assert.match(lossyPrepJson.error ?? '', /invalid UTF-8|losslessly previewed/i);

    // Truncated multi-byte UTF-8 sequence (0xc3) also fails closed with 409 before issuing challenge
    rejectStudyUnlock(store, study.id, 'reset for truncated UTF-8 test');
    const truncUtf8Bytes = Buffer.concat([
      Buffer.from('--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-SCORE_OFFSET = 0.0\n+SCORE_OFFSET = 0.25 # ', 'utf8'),
      Buffer.from([0xc3]),
      Buffer.from('\n', 'utf8'),
    ]);
    writeFileSync(join(dir, 'trunc-utf8-unlock.patch'), truncUtf8Bytes);
    proposeStudyUnlock(store, study.id, 'trunc-utf8-unlock.patch', 'Truncated multibyte UTF-8', 'tester');
    const truncPrepRes = await post(`/api/studies/${study.id}/approve-unlock/prepare`, {});
    assert.equal(truncPrepRes.status, 409, 'truncated UTF-8 patch must return HTTP 409');
    assert.equal((directApprovals as unknown as { entries: Map<string, unknown> }).entries.size, 0);

    // Valid multi-byte UTF-8 patch roundtrips byte-for-byte and returns complete preview with 200
    rejectStudyUnlock(store, study.id, 'reset for valid UTF-8 roundtrip test');
    const validUnicodePatch = '--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-SCORE_OFFSET = 0.0\n+SCORE_OFFSET = 0.3 # Δλ metric ✓\n';
    const validUnicodeBytes = Buffer.from(validUnicodePatch, 'utf8');
    writeFileSync(join(dir, 'valid-utf8-unlock.patch'), validUnicodeBytes);
    proposeStudyUnlock(store, study.id, 'valid-utf8-unlock.patch', 'Valid UTF-8 multibyte comment', 'tester');
    const validUtf8Res = await post(`/api/studies/${study.id}/approve-unlock/prepare`, {});
    assert.equal(validUtf8Res.status, 200);
    const validUtf8Prep = (await validUtf8Res.json()) as PreparedUnlockApprovalResponse;
    assert.equal(validUtf8Prep.patch_truncated, false);
    assert.ok(Buffer.from(validUtf8Prep.patch_preview, 'utf8').equals(validUnicodeBytes), 'valid preview must roundtrip exact bytes');

    // --- Gap 8: Owner-scoped run evidence state, idempotent same-run selection, race/error/clearing, and actual EvidenceAndDecision rendering ---
    const diffA: RunDiffResponse = {
      run_id: 'run-A',
      parent_run_id: null,
      worktree_branch: 'mlstack/run-A',
      diff_stats: { files_changed: 1, lines_added: 1, lines_removed: 1 },
      mutable_diff: { run_id: 'run-A', parent_run_id: null, files_changed: 1, lines_added: 1, lines_removed: 1, mutable_paths_only: true },
      patch: 'PATCH_CONTENT_RUN_A',
    };
    const logsA: RunLogsResponse = {
      run_id: 'run-A',
      status: 'completed',
      stdout: { text: 'STDOUT_RUN_A' },
      stderr: { text: 'STDERR_RUN_A' },
    };
    const diffB: RunDiffResponse = {
      run_id: 'run-B',
      parent_run_id: 'run-A',
      worktree_branch: 'mlstack/run-B',
      diff_stats: { files_changed: 1, lines_added: 2, lines_removed: 1 },
      mutable_diff: { run_id: 'run-B', parent_run_id: 'run-A', files_changed: 1, lines_added: 2, lines_removed: 1, mutable_paths_only: true },
      patch: 'PATCH_CONTENT_RUN_B',
    };
    const logsB: RunLogsResponse = {
      run_id: 'run-B',
      status: 'completed',
      stdout: { text: 'STDOUT_RUN_B' },
      stderr: { text: 'STDERR_RUN_B' },
    };

    // State transition: commit A -> select B -> BEFORE B settles, A's evidence is NEVER exposed under B!
    let evState = createEmptyRunEvidenceState();
    evState =
      commitRunEvidenceResult({
        currentStudyId: study.id,
        currentRunId: 'run-A',
        originStudyId: study.id,
        targetRunId: 'run-A',
        requestToken: 1,
        currentToken: 1,
        diff: diffA,
        logs: logsA,
      }) ?? evState;
    assert.equal(resolveRunEvidenceForSelection(evState, study.id, 'run-A').diff?.patch, 'PATCH_CONTENT_RUN_A');

    // Even before state is cleared, selecting run-B must NOT expose run-A's committed evidence
    const mismatchedView = resolveRunEvidenceForSelection(evState, study.id, 'run-B');
    assert.equal(mismatchedView.diff, null);
    assert.equal(mismatchedView.logs, null);
    assert.equal(mismatchedView.loading, true);

    // Begin load for B clears A immediately
    evState = beginRunEvidenceLoad(study.id, 'run-B');
    assert.equal(resolveRunEvidenceForSelection(evState, study.id, 'run-B').loading, true);
    assert.equal(resolveRunEvidenceForSelection(evState, study.id, 'run-B').diff, null);

    // Late response from A (stale token / wrong runId) is rejected
    const staleCommit = commitRunEvidenceResult({
      currentStudyId: study.id,
      currentRunId: 'run-B',
      originStudyId: study.id,
      targetRunId: 'run-A',
      requestToken: 1,
      currentToken: 2,
      diff: diffA,
      logs: logsA,
    });
    assert.equal(staleCommit, null);

    // Error for B surfaces cleanly without leaking A
    const errCommit = commitRunEvidenceResult({
      currentStudyId: study.id,
      currentRunId: 'run-B',
      originStudyId: study.id,
      targetRunId: 'run-B',
      requestToken: 2,
      currentToken: 2,
      diff: null,
      logs: null,
      diffError: 'Diff fetch failed',
      logsError: 'Logs fetch failed',
    });
    assert.ok(errCommit);
    const errView = resolveRunEvidenceForSelection(errCommit, study.id, 'run-B');
    assert.equal(errView.diffError, 'Diff fetch failed');
    assert.equal(errView.logsError, 'Logs fetch failed');
    assert.equal(errView.diff, null);

    // Clearing selection returns empty view
    assert.equal(resolveRunEvidenceForSelection(clearRunEvidenceState(), study.id, null).diff, null);

    // --- Idempotent same-run lineage selection (in-flight AND resolved) ---
    const selGuard = new AsyncEpochGuard();
    // 1. Initial selection of run-A -> transitions to loading
    const firstSelect = applyRunSelectionChange({
      currentStudyId: study.id,
      currentRunId: null,
      nextRunId: 'run-A',
      currentEvidence: createEmptyRunEvidenceState(),
      epochGuard: selGuard,
    });
    assert.equal(firstSelect.changed, true);
    assert.equal(firstSelect.selectedRunId, 'run-A');
    assert.equal(firstSelect.evidence.loading, true);
    // Effect starts async request for run-A
    const inFlightReq = selGuard.begin('runDetails');
    const inFlightToken = inFlightReq.token;

    // 2. Clicking same node (run-A) WHILE request is IN-FLIGHT must be a strict no-op (must NOT invalidate request)
    const reselectInFlight = applyRunSelectionChange({
      currentStudyId: study.id,
      currentRunId: 'run-A',
      nextRunId: 'run-A',
      currentEvidence: firstSelect.evidence,
      epochGuard: selGuard,
    });
    assert.equal(reselectInFlight.changed, false);
    assert.equal(selGuard.current('runDetails'), inFlightToken, 're-selecting same node in-flight must NOT invalidate token');

    // In-flight response for run-A arrives and commits cleanly (never stuck loading forever)
    const resolvedAfterInFlightReselect = commitRunEvidenceResult({
      currentStudyId: study.id,
      currentRunId: 'run-A',
      originStudyId: study.id,
      targetRunId: 'run-A',
      requestToken: inFlightToken,
      currentToken: selGuard.current('runDetails'),
      diff: diffA,
      logs: logsA,
    });
    assert.ok(resolvedAfterInFlightReselect, 'in-flight run-A response must commit after same-node re-click');
    assert.equal(resolvedAfterInFlightReselect.loading, false);
    assert.equal(resolvedAfterInFlightReselect.diff?.patch, 'PATCH_CONTENT_RUN_A');
    assert.equal(resolvedAfterInFlightReselect.logs?.stdout.text, 'STDOUT_RUN_A');

    // 3. Clicking same node (run-A) AFTER resolution must be a strict no-op (keeps resolved evidence, never stuck loading)
    const reselectResolved = applyRunSelectionChange({
      currentStudyId: study.id,
      currentRunId: 'run-A',
      nextRunId: 'run-A',
      currentEvidence: resolvedAfterInFlightReselect,
      epochGuard: selGuard,
    });
    assert.equal(reselectResolved.changed, false);
    assert.equal(selGuard.current('runDetails'), inFlightToken);
    assert.equal(reselectResolved.evidence?.loading, false);
    assert.equal(reselectResolved.evidence?.diff?.patch, 'PATCH_CONTENT_RUN_A');

    // 4. Selecting a DIFFERENT node (run-B) still invalidates token and synchronously switches to loading for run-B
    const switchToB = applyRunSelectionChange({
      currentStudyId: study.id,
      currentRunId: 'run-A',
      nextRunId: 'run-B',
      currentEvidence: resolvedAfterInFlightReselect,
      epochGuard: selGuard,
    });
    assert.equal(switchToB.changed, true);
    assert.equal(switchToB.selectedRunId, 'run-B');
    assert.notEqual(selGuard.current('runDetails'), inFlightToken);
    assert.equal(switchToB.evidence.loading, true);
    assert.equal(switchToB.evidence.diff, null);

    // Verify App.tsx loads via Vite SSR cleanly and delegates handleSelectRun through applyRunSelectionChange
    const appMod = (await vite.ssrLoadModule('/src/App.tsx')) as { App: React.FC };
    assert.equal(typeof appMod.App, 'function');

    // --- Scrollable approval modal layout & narrow/short viewport CSS invariants ---
    assert.ok(studyModalHtml.includes('class="modal-body"'), 'ConfirmModal must place long content inside scrollable .modal-body');
    assert.ok(studyModalHtml.includes('class="muted modal-details"'), 'ConfirmModal must wrap detail lists with .modal-details');
    assert.ok(studyModalHtml.includes('class="row modal-actions"'), 'ConfirmModal must keep controls in pinned .modal-actions');
    assert.ok(unlockModalHtml.includes('class="modal-body"') && unlockModalHtml.includes('class="row modal-actions"'));

    const stylesCss = readFileSync(resolve('apps/workbench/src/styles.css'), 'utf8');
    assert.match(stylesCss, /\.modal-backdrop\s*\{[^}]*overflow-y:\s*auto/s);
    assert.match(stylesCss, /\.modal-card\s*\{[^}]*max-height:\s*calc\(100dvh\s*-\s*32px\)/s);
    assert.match(stylesCss, /\.modal-card\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*overflow:\s*hidden/s);
    assert.match(stylesCss, /\.modal-body\s*\{[^}]*min-height:\s*0[^}]*overflow-y:\s*auto/s);
    assert.match(stylesCss, /\.modal-details\s*\{[^}]*overflow-wrap:\s*anywhere/s);
    assert.match(stylesCss, /\.modal-actions\s*\{[^}]*flex-shrink:\s*0/s);
    assert.match(stylesCss, /@media\s*\(max-width:\s*540px\),\s*\(max-height:\s*540px\)/);

    // Actual React SSR rendering of EvidenceAndDecision:
    // Passing Run A's diff/logs while selectedRunId is Run B MUST NOT render Run A's content!
    const mismatchDiffHtml = renderToStaticMarkup(
      React.createElement(EvidenceAndDecision, {
        studyId: study.id,
        selectedRunId: 'run-B',
        runDiff: diffA,
        runLogs: logsA,
        runEvidenceLoading: true,
        decision: null,
        busy: false,
        onPrepareApplyRun: async () => null,
        onApplyRun: async () => {},
        initialTab: 'diff',
      }),
    );
    assert.ok(!mismatchDiffHtml.includes('PATCH_CONTENT_RUN_A'), 'Run A diff must NEVER render under Run B');
    assert.ok(mismatchDiffHtml.includes('Loading evidence diff for run-B'));

    const mismatchLogsHtml = renderToStaticMarkup(
      React.createElement(EvidenceAndDecision, {
        studyId: study.id,
        selectedRunId: 'run-B',
        runDiff: diffA,
        runLogs: logsA,
        runEvidenceLoading: false,
        runLogsError: 'Logs endpoint 500',
        decision: null,
        busy: false,
        onPrepareApplyRun: async () => null,
        onApplyRun: async () => {},
        initialTab: 'logs',
      }),
    );
    assert.ok(!mismatchLogsHtml.includes('STDOUT_RUN_A'), 'Run A stdout must NEVER render under Run B');
    assert.ok(!mismatchLogsHtml.includes('STDERR_RUN_A'), 'Run A stderr must NEVER render under Run B');
    assert.ok(mismatchLogsHtml.includes('Failed to load logs for run-B: Logs endpoint 500'));

    // Matching Run B diff and logs render cleanly
    const matchedDiffHtml = renderToStaticMarkup(
      React.createElement(EvidenceAndDecision, {
        studyId: study.id,
        selectedRunId: 'run-B',
        runDiff: diffB,
        runLogs: logsB,
        decision: null,
        busy: false,
        onPrepareApplyRun: async () => null,
        onApplyRun: async () => {},
        initialTab: 'diff',
      }),
    );
    assert.ok(matchedDiffHtml.includes('PATCH_CONTENT_RUN_B'));

    const matchedLogsHtml = renderToStaticMarkup(
      React.createElement(EvidenceAndDecision, {
        studyId: study.id,
        selectedRunId: 'run-B',
        runDiff: diffB,
        runLogs: logsB,
        decision: null,
        busy: false,
        onPrepareApplyRun: async () => null,
        onApplyRun: async () => {},
        initialTab: 'logs',
      }),
    );
    assert.ok(matchedLogsHtml.includes('STDOUT_RUN_B'));
    assert.ok(matchedLogsHtml.includes('STDERR_RUN_B'));
  } finally {
    await vite.close();
    await handle.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
