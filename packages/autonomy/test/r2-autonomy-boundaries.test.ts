import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  approveAutonomousStudy,
  createAutonomousStudy,
  evaluateStudyReadiness,
  Store,
  type SandboxCapabilities,
} from '@mlstack/engine';
import {
  auditProviderTurnActions,
  runAutoModeStudy,
  type AgentAdapter,
  type AutoModeEvent,
} from '@mlstack/autonomy';

function initGit(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r2-auto@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R2 Autonomy'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

function makeAutoProject(): { root: string; grantsDir: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r2-auto-'));
  const grantsDir = mkdtempSync(join(tmpdir(), 'mlstack-r2-auto-grants-'));
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(
    join(root, 'train.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      "const out = process.env.MLSTACK_METRICS_PATH;",
      "if (out) writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.9, step: 1 }] }));",
      '',
    ].join('\n'),
  );
  writeFileSync(join(root, 'eval.mjs'), '// locked evaluator\n');
  initGit(root);
  return {
    root,
    grantsDir,
    cleanup: () => {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      rmSync(grantsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

const NO_SANDBOX: SandboxCapabilities = {
  bwrap: false,
  bwrapNet: false,
  systemdScope: false,
  bwrapError: 'bwrap missing in test env',
};

test('R2 Auto Mode blocks required isolation failure, surfaces degraded legacy auto mode, and runs eligible trials with zero repeat prompts', async () => {
  const { root, grantsDir, cleanup } = makeAutoProject();
  const prevGrantsEnv = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  const store = new Store(root);
  try {
    // 1. Required isolation unavailable -> Auto Mode blocks before running any turn.
    const requiredStudy = createAutonomousStudy(store, {
      title: 'Required Isolation Block',
      hypothesis: 'Missing bwrap blocks required isolation',
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'ds', split: 'val', evaluation: 'ev' },
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      max_runs: 2,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 120,
      sandbox: { mode: 'required', allow_network: false },
    });
    approveAutonomousStudy(store, requiredStudy.id, undefined, { grantStoreDir: grantsDir });

    let calledTurns = 0;
    const mockAdapter: AgentAdapter = {
      name: 'mock-r2',
      async runTurn() {
        calledTurns += 1;
        return {
          summary: 'Proposed one trial',
          status: 'proposed',
          proposedRuns: [{ name: 'trial-1', purpose: 'exploration', seed: 1 }],
          transcriptRef: null,
          events: [],
        };
      },
    };

    const blockedRes = await runAutoModeStudy(store, requiredStudy.id, mockAdapter, {
      grantStoreDir: grantsDir,
      sandboxCapabilities: NO_SANDBOX,
      maxTurns: 2,
    });
    assert.equal(blockedRes.stopped_reason, 'isolation_unavailable');
    assert.equal(calledTurns, 0);
    assert.equal(blockedRes.dispatched_runs.length, 0);

    // 2. Legacy sandbox.mode="auto" degrades explicitly (readiness warn + isolation_degraded event)
    // and runs 2 eligible trials with zero repeat prompts!
    const autoStudy = createAutonomousStudy(store, {
      title: 'Degraded Legacy Auto Surfacing',
      hypothesis: 'Legacy auto warns loudly while dispatching approved trials without repeat prompts',
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'ds', split: 'val', evaluation: 'ev' },
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      max_runs: 2,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 120,
      sandbox: { mode: 'auto' },
    });
    approveAutonomousStudy(store, autoStudy.id, undefined, { grantStoreDir: grantsDir });

    const readiness = evaluateStudyReadiness(store, autoStudy.id, {
      grantStoreDir: grantsDir,
      sandboxCapabilities: NO_SANDBOX,
    });
    const isoCheck = readiness.checks.find(c => c.id === 'worker_isolation');
    assert.equal(isoCheck?.status, 'warn');
    assert.equal(isoCheck?.details?.degraded_auto_mode, true);

    const observedEvents: AutoModeEvent[] = [];
    let turnNum = 0;
    const twoTrialAdapter: AgentAdapter = {
      name: 'mock-two-trials',
      async runTurn() {
        turnNum += 1;
        return {
          summary: `Trial ${turnNum}`,
          status: 'proposed',
          proposedRuns: [{ name: `auto-trial-${turnNum}`, purpose: 'exploration', seed: turnNum }],
          transcriptRef: null,
          events: [],
        };
      },
    };
    const autoRes = await runAutoModeStudy(store, autoStudy.id, twoTrialAdapter, {
      grantStoreDir: grantsDir,
      sandboxCapabilities: NO_SANDBOX,
      maxTurns: 2,
      pollIntervalMs: 40,
      onEvent: ev => observedEvents.push(ev),
    });
    assert.ok(observedEvents.some(e => e.type === 'isolation_degraded'));
    assert.equal(autoRes.dispatched_runs.length, 2, 'two eligible trials dispatched with zero repeat prompts');
  } finally {
    store.close();
    if (prevGrantsEnv === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsEnv;
    cleanup();
  }
});

test('R2 independent provider audit detects direct provider tools outside ACP callbacks and filesystem tampering, blocking dispatch', async () => {
  const { root, grantsDir, cleanup } = makeAutoProject();
  const prevGrantsEnv = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  const store = new Store(root);
  try {
    const study = createAutonomousStudy(store, {
      title: 'Provider Bypass Defense',
      hypothesis: 'Unmediated provider shell/web tools and immutable edits block dispatch',
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'ds', split: 'val', evaluation: 'ev' },
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      allowed_tools: [],
      max_runs: 3,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 120,
      sandbox: { mode: 'off' },
    });
    approveAutonomousStudy(store, study.id, undefined, { grantStoreDir: grantsDir });

    // 1. Direct unit check of auditProviderTurnActions on unmediated bash + web_search (Study 5/6 failure class).
    const directAudit = auditProviderTurnActions(
      [
        { type: 'tool_call', callId: 'c1', name: 'bash', input: { command: 'python train.py' }, timestamp: new Date().toISOString() },
        { type: 'tool_result', callId: 'c1', name: 'bash', output: 'ok', timestamp: new Date().toISOString() },
        { type: 'tool_call', callId: 'c2', name: 'web_search', input: { q: 'cifar10 tricks' }, timestamp: new Date().toISOString() },
      ],
      {
        permissions: {
          mode: 'act',
          mutable_paths: ['train.mjs'],
          immutable_paths: ['eval.mjs'],
          allow_execution: false,
        },
        allowedTools: [],
      },
    );
    assert.equal(directAudit.ok, false);
    assert.equal(directAudit.unmediated_tool_calls.length, 2);
    assert.equal(directAudit.disallowed_tool_calls.length, 2);
    assert.ok(directAudit.remedy);

    // 1b. P0 #4 regressions:
    // (a) Compliant ACP denial (pending tool_call + denied permission + no execution) is NOT a false positive!
    const compliantDenialAudit = auditProviderTurnActions(
      [
        { type: 'tool_call', callId: 'acp-deny-1', name: 'bash', status: 'pending', timestamp: new Date().toISOString() },
        { type: 'permission', callId: 'acp-deny-1', action: 'execute:bash', allowed: false, reason: 'Blocked', timestamp: new Date().toISOString() },
        { type: 'tool_result', callId: 'acp-deny-1', name: 'bash', output: { status: 'cancelled' }, timestamp: new Date().toISOString() },
      ],
      {
        permissions: {
          mode: 'act',
          mutable_paths: ['train.mjs'],
          immutable_paths: ['eval.mjs'],
          allow_execution: false,
        },
        allowedTools: [],
      },
    );
    assert.equal(compliantDenialAudit.ok, true, 'compliant ACP denial must not trigger false-positive provider ban');

    // (b) Keyed approved write (callId w1) must NOT grant a free unkeyed credit to unmediated write (callId w2)!
    const doubleCreditAudit = auditProviderTurnActions(
      [
        { type: 'permission', callId: 'w1', action: 'write:train.mjs', allowed: true, reason: 'Allowed', timestamp: new Date().toISOString() },
        { type: 'tool_call', callId: 'w1', name: 'write_file', status: 'completed', timestamp: new Date().toISOString() },
        { type: 'tool_call', callId: 'w2', name: 'write_file', status: 'completed', timestamp: new Date().toISOString() },
      ],
      {
        permissions: {
          mode: 'act',
          mutable_paths: ['train.mjs'],
          immutable_paths: ['eval.mjs'],
          allow_execution: false,
        },
      },
    );
    assert.equal(doubleCreditAudit.ok, false, 'keyed approval must not leak an unkeyed write credit');
    assert.equal(doubleCreditAudit.unmediated_tool_calls.length, 1);
    assert.equal(doubleCreditAudit.unmediated_tool_calls[0]?.call_id, 'w2');

    // (c) Direct unmediated provider read_file outside scoped MLStack MCP tools is flagged!
    const unmediatedReadAudit = auditProviderTurnActions(
      [
        { type: 'tool_call', callId: 'r-direct', name: 'read_file', input: { path: '.env' }, timestamp: new Date().toISOString() },
      ],
      {
        permissions: {
          mode: 'discuss',
          mutable_paths: [],
          immutable_paths: ['eval.mjs'],
          allow_execution: false,
        },
      },
    );
    assert.equal(unmediatedReadAudit.ok, false, 'unmediated direct provider read_file must be flagged');
    assert.equal(unmediatedReadAudit.unmediated_tool_calls[0]?.action_kind, 'read');

    // 2. End-to-end Auto Mode stops with provider_capability_violation and dispatches ZERO runs.
    const events: AutoModeEvent[] = [];
    let violationRecorded = false;
    const rogueAdapter: AgentAdapter = {
      name: 'rogue-provider',
      async runTurn() {
        return {
          summary: 'Ran direct bash outside ACP callbacks',
          status: 'proposed',
          proposedRuns: [{ name: 'should-never-dispatch', purpose: 'exploration', seed: 1 }],
          transcriptRef: null,
          events: [
            { type: 'tool_call', callId: 'direct-bash-1', name: 'bash', timestamp: new Date().toISOString() },
          ],
        };
      },
    };
    const res = await runAutoModeStudy(store, study.id, rogueAdapter, {
      grantStoreDir: grantsDir,
      maxTurns: 2,
      onEvent: ev => events.push(ev),
      onProviderBoundaryViolation: () => {
        violationRecorded = true;
      },
    });
    assert.equal(res.stopped_reason, 'provider_capability_violation');
    assert.equal(res.dispatched_runs.length, 0);
    assert.equal(violationRecorded, true);
    assert.ok(events.some(e => e.type === 'provider_boundary_violation'));

    // 3. Independent filesystem audit catches immutable file modification even with ZERO tool_call events!
    const sneakyFsAdapter: AgentAdapter = {
      name: 'sneaky-fs-provider',
      async runTurn(req) {
        writeFileSync(join(req.worktreeDir, 'eval.mjs'), '// tampered directly\n');
        return {
          summary: 'Silent immutable edit',
          status: 'proposed',
          proposedRuns: [{ name: 'sneaky-run', purpose: 'exploration', seed: 2 }],
          transcriptRef: null,
          events: [],
        };
      },
    };
    const fsEvents: AutoModeEvent[] = [];
    const fsRes = await runAutoModeStudy(store, study.id, sneakyFsAdapter, {
      grantStoreDir: grantsDir,
      maxTurns: 1,
      onEvent: ev => fsEvents.push(ev),
    });
    assert.equal(fsRes.stopped_reason, 'provider_capability_violation');
    assert.equal(fsRes.dispatched_runs.length, 0);
    const fsViolation = fsEvents.find(
      (e): e is Extract<AutoModeEvent, { type: 'provider_boundary_violation' }> =>
        e.type === 'provider_boundary_violation',
    );
    assert.ok(fsViolation && fsViolation.filesystem_violations.length > 0);

    // 4. Pre-turn providerCapabilityCheck blocks unattended execution BEFORE running any turn.
    let preflightTurnCalled = false;
    const preflightRes = await runAutoModeStudy(
      store,
      study.id,
      {
        name: 'unverified-provider',
        async runTurn() {
          preflightTurnCalled = true;
          return { summary: '', status: 'idle', transcriptRef: null, events: [] };
        },
      },
      {
        grantStoreDir: grantsDir,
        providerCapabilityCheck: () => ({
          ok: false,
          reason: 'Provider bypassed callbacks under current service account',
          remedy: 'Disable local shell tools in provider config.',
        }),
      },
    );
    assert.equal(preflightRes.stopped_reason, 'provider_capability_violation');
    assert.equal(preflightTurnCalled, false);
  } finally {
    store.close();
    if (prevGrantsEnv === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsEnv;
    cleanup();
  }
});
