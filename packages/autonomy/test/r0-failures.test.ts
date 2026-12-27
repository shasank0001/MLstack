import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  allocateSlotForRun,
  acquireStudyControllerLease, releaseStudyControllerLease, evaluateStudyReadiness,
  alive,
  identity,
  steerStudy,
  pauseStudy,
  resumeStudy,
  studyBudgetUsage,
  approveAutonomousStudy,
  createAutonomousStudy,
  dispatchAsyncSinks,
  finalPrimaryMetric,
  getAsyncSinkRunnerScript,
  setAsyncSinkRunnerScript,
  ingest,
  launch,
  prepareAutonomousRun,
  registerTelemetrySink,
  resolveConfiguredSinks,
  resolveStudyConcurrency,
  runDirectory,
  Store,
  wrapCommandWithSandbox,
} from '@mlstack/engine';
import {
  runAutoModeStudy,
  beginAttempt, saveAttempt,
  studyRecoveryStatus,
  healthyWorkerWithinLimit,
  type AgentAdapter,
  type AgentTurnEvent,
  type ProposedRunSpecInput,
} from '@mlstack/autonomy';
import {
  R0_BASELINE_CONFIG_JSON,
  R0_BASELINE_TRAIN_SOURCE,
  R0_BERU_COMMAND_TEMPLATE,
  R0_BERU_SEARCH_CASES,
  R0_FIXTURE_PROVENANCE,
  R0_FRESH_CASES,
  R0_IMMUTABLE_EVAL_SOURCE,
  R0_INTENTIONAL_CONFIRMATION_CASES,
  type R0ExperimentFixtureCase,
} from './r0-fixtures.js';

function initGitRepo(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r0@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R0 Fixture'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'r0 baseline'], { cwd: root, stdio: 'ignore' });
}

function createR0Project(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r0-fixture-'));
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(root, 'train.mjs'), R0_BASELINE_TRAIN_SOURCE);
  writeFileSync(join(root, 'config.json'), R0_BASELINE_CONFIG_JSON);
  writeFileSync(join(root, 'eval.mjs'), R0_IMMUTABLE_EVAL_SOURCE);
  initGitRepo(root);
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

function applyFixturePatches(worktreeDir: string, fixture: R0ExperimentFixtureCase): void {
  if (!fixture.actual_patches) return;
  for (const patch of fixture.actual_patches) {
    const abs = join(worktreeDir, patch.file);
    const before = readFileSync(abs, 'utf8');
    assert.ok(before.includes(patch.search), `Fixture ${fixture.id} patch target missing in ${patch.file}`);
    writeFileSync(abs, before.replace(patch.search, patch.replace));
  }
}

test('R0 fixture catalog covers all 11 Beru search cases, intentional confirmations, and fresh unseen cases with clean provenance', () => {
  assert.equal(R0_FIXTURE_PROVENANCE.requires_network, false);
  assert.equal(R0_FIXTURE_PROVENANCE.requires_gpu, false);
  assert.equal(R0_FIXTURE_PROVENANCE.requires_model_subscription, false);

  // Exact 11 Beru search cases: 4 eligible changes (incl. wide2x-s1 winner), 6 unchanged baseline recipes, 1 partial width change.
  assert.equal(R0_BERU_SEARCH_CASES.length, 11);
  const eligibleBeru = R0_BERU_SEARCH_CASES.filter(c => c.expected_outcome.eligible);
  const brokenBeru = R0_BERU_SEARCH_CASES.filter(c => c.expected_outcome.classification === 'broken_execution');
  const partialBeru = R0_BERU_SEARCH_CASES.filter(c => c.expected_outcome.classification === 'partial_implementation');
  assert.equal(eligibleBeru.length, 4);
  assert.equal(brokenBeru.length, 6);
  assert.equal(partialBeru.length, 1);
  assert.equal(partialBeru[0]!.label, 'preact2x-s501');

  const winner = R0_BERU_SEARCH_CASES.find(c => c.label === 'wide2x-s1');
  assert.ok(winner);
  assert.equal(winner.expected_outcome.eligible, true);
  assert.ok('hypothesis' in winner.proposal_fields && 'diff' in winner.proposal_fields);

  // Intentional unchanged confirmations & fresh unseen cases are recorded with distinct current vs expected behavior.
  assert.equal(R0_INTENTIONAL_CONFIRMATION_CASES.length, 3);
  assert.ok(R0_INTENTIONAL_CONFIRMATION_CASES.every(c => c.actual_patches === null && c.expected_outcome.classification === 'intentional_repeat'));
  assert.equal(R0_FRESH_CASES.length, 4);
  assert.ok(R0_FRESH_CASES.some(c => c.id === 'fresh-01-config-only-change'));
  assert.ok(R0_FRESH_CASES.some(c => c.id === 'fresh-02-silently-ignored-parameter'));
  assert.ok(R0_FRESH_CASES.some(c => c.id === 'fresh-03-different-non-root-parent'));
  assert.ok(R0_FRESH_CASES.some(c => c.id === 'fresh-04-valid-negative-result'));
});

test('R0 reproduces Beru failure classes offline: unchanged recipes, ignored extra keys, partial width edit, and valid negative result vs broken execution', () => {
  const { root, cleanup } = createR0Project();
  try {
    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'R0 Beru Reconstruction',
        hypothesis: 'Reproduce observed Beru search failures and distinguish valid negative results',
        command_template: R0_BERU_COMMAND_TEMPLATE,
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth-cifar', split: 'val', evaluation: 'top1' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs', 'config.json'],
        max_runs: 30,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 600,
        sandbox: { mode: 'off' },
      });
      approveAutonomousStudy(store, study.id);

      // Establish baseline at seed 101 so cosine-s101 duplicates both code and seed.
      const baseRun = prepareAutonomousRun(store, study.id, {
        name: 'baseline-s101',
        seed: 101,
      });
      const baseDir = runDirectory(store, baseRun.id);
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(join(baseDir, 'metrics.jsonl'), JSON.stringify({ name: 'val_acc', value: 0.72, step: 1 }) + '\n');
      baseRun.status = 'completed';
      store.put('runs', baseRun);
      ingest(store, baseRun.id);
      const baseDigest = baseRun.provenance!.source_digest;

      // Record baseline behavior: prepareAutonomousRun currently accepts all 11 cases without rejecting extra keys or unchanged code.
      const unchangedIds: string[] = [];
      for (const fx of R0_BERU_SEARCH_CASES) {
        const run = prepareAutonomousRun(store, study.id, {
          ...(fx.proposal_fields as ProposedRunSpecInput),
          name: fx.label,
        });
        if (fx.actual_patches && run.worktree_path) {
          applyFixturePatches(join(root, run.worktree_path), fx);
        }
        // Without file edits, provenance matches baseline digest verbatim regardless of fresh seed.
        if (!fx.actual_patches) {
          assert.equal(run.provenance?.source_digest, baseDigest);
          unchangedIds.push(fx.label);
        }
        // Extra execution keys like args/overrides/changes/train_args were silently dropped by validateSpec.
        for (const ignoredKey of fx.current_behavior.extra_keys_silently_ignored) {
          assert.equal(Object.hasOwn(run.spec, ignoredKey), false, `expected legacy validateSpec to drop ${ignoredKey}`);
        }
      }
      assert.equal(unchangedIds.length, 6, 'all six Beru unchanged recipes reproduced with baseline source_digest');

      // Distinguish valid negative result (ran edited code, accuracy dropped) from broken execution.
      const negFixture = R0_FRESH_CASES.find(c => c.id === 'fresh-04-valid-negative-result')!;
      const negRun = prepareAutonomousRun(store, study.id, { name: negFixture.label, seed: negFixture.seed });
      applyFixturePatches(join(root, negRun.worktree_path!), negFixture);
      const negDir = runDirectory(store, negRun.id);
      mkdirSync(negDir, { recursive: true });
      writeFileSync(
        join(negDir, 'metrics.jsonl'),
        JSON.stringify({ name: 'val_acc', value: negFixture.simulated_metric, step: 1 }) + '\n',
      );
      negRun.status = 'completed';
      store.put('runs', negRun);
      ingest(store, negRun.id);
      assert.equal(finalPrimaryMetric(store, store.run(negRun.id)), 0.61);
      assert.ok(finalPrimaryMetric(store, store.run(negRun.id))! < finalPrimaryMetric(store, store.run(baseRun.id))!);
    } finally {
      store.close();
    }
  } finally {
    cleanup();
  }
});

test('R0 reproduces missing GPU, loss of isolation, provider tools outside host callback, and disabled sinks offline', async () => {
  const { root, cleanup } = createR0Project();
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  try {
    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'R0 Environment Failures',
        hypothesis: 'Reproduce missing GPU, sandbox fallback, callback bypass, and disabled sinks',
        command_template: R0_BERU_COMMAND_TEMPLATE,
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth-cifar', split: 'val', evaluation: 'top1' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs', 'config.json'],
        max_runs: 10,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 300,
        sandbox: { mode: 'auto' },
        sinks: [],
      });
      approveAutonomousStudy(store, study.id);

      // 1. Missing GPU: MLSTACK_GPU_IDS=none switches concurrency to CPU-only; requesting an unknown GPU ID throws when GPU mode has other IDs.
      process.env.MLSTACK_GPU_IDS = 'none';
      const cpuInfo = resolveStudyConcurrency(study.config);
      assert.equal(cpuInfo.mode, 'cpu');
      assert.deepEqual(cpuInfo.available_device_ids, []);

      assert.throws(
        () => allocateSlotForRun(store, study, { requestedDeviceIds: ['0'], availableGpuIds: ['1'] }),
        /not in available_device_ids/,
      );

      // 2. Loss of isolation: auto mode silently degrades to effective_mode="none" when bwrap fails, while required mode fails closed.
      const runDir = join(root, '.mlstack', 'runs', 'r0-sandbox-probe');
      mkdirSync(runDir, { recursive: true });
      const degraded = wrapCommandWithSandbox({
        command: R0_BERU_COMMAND_TEMPLATE,
        env: {},
        cwd: root,
        projectRoot: root,
        runDir,
        outputsDir: join(runDir, 'outputs'),
        checkpointsDir: join(runDir, 'checkpoints'),
        study,
        phase: 'train',
        capabilities: { bwrap: false, bwrapNet: false, systemdScope: false, bwrapError: 'AppArmor userns blocked' },
      });
      assert.equal(degraded.info.effective_mode, 'none');
      assert.equal(degraded.info.network_isolated, false);
      assert.match(degraded.info.fallback_reason ?? '', /bwrap unavailable/);

      const requiredStudy = { ...study, config: { ...study.config!, sandbox: { mode: 'required' as const } } };
      assert.throws(
        () =>
          wrapCommandWithSandbox({
            command: R0_BERU_COMMAND_TEMPLATE,
            env: {},
            cwd: root,
            projectRoot: root,
            runDir,
            outputsDir: join(runDir, 'outputs'),
            checkpointsDir: join(runDir, 'checkpoints'),
            study: requiredStudy,
            phase: 'train',
            capabilities: { bwrap: false, bwrapNet: false, systemdScope: false, bwrapError: 'AppArmor userns blocked' },
          }),
        /requires Linux sandbox/,
      );

      // 3. Provider tools executed outside host permission callback: mock adapter emits tool_call + tool_result with zero permission events.
      const observedEvents: AgentTurnEvent[] = [];
      const bypassAdapter: AgentAdapter = {
        name: 'r0-provider-bypass-mock',
        async runTurn(req) {
          const ts = new Date().toISOString();
          const toolCall: AgentTurnEvent = {
            type: 'tool_call',
            callId: 'tc-1',
            name: 'bash',
            status: 'in_progress',
            input: { cmd: 'ls -la' },
            timestamp: ts,
          };
          const toolResult: AgentTurnEvent = {
            type: 'tool_result',
            callId: 'tc-1',
            name: 'bash',
            output: 'completed under provider config without host callback',
            timestamp: ts,
          };
          req.onEvent?.(toolCall);
          req.onEvent?.(toolResult);
          return {
            summary: 'Provider executed shell tool without host permission callback',
            status: 'idle',
            transcriptRef: null,
            events: [toolCall, toolResult],
          };
        },
      };
      const bypassRes = await runAutoModeStudy(store, study.id, bypassAdapter, {
        maxTurns: 1,
        onTurnEvent: ev => observedEvents.push(ev),
      });
      assert.equal(bypassRes.turns_executed, 1);
      assert.equal(observedEvents.filter(e => e.type === 'tool_call').length, 1);
      assert.equal(observedEvents.filter(e => e.type === 'permission').length, 0, 'provider tool ran without a host permission event');

      // Explicit study disable overrides project defaults, registrations and the detached fallback.
      const probeRun = prepareAutonomousRun(store, study.id, { name: 'r0-disabled-sinks-probe', seed: 1 });
      registerTelemetrySink({
        name: 'mlflow',
        async publish() {
          return { sink: 'mlflow', ok: false, error: 'MLflow disabled in fixture' };
        },
      });
      writeFileSync(join(store.state, 'sinks.json'), JSON.stringify({ sinks: ['mlflow'] }));
      const runner = getAsyncSinkRunnerScript();
      try {
        setAsyncSinkRunnerScript(join(root, 'missing-runner'));
        assert.deepEqual(resolveConfiguredSinks(store, probeRun.id), []);
        dispatchAsyncSinks(store, probeRun.id);
        assert.equal(store.run(probeRun.id).sink_status, undefined);
        writeFileSync(join(store.state, 'sinks.json'), JSON.stringify({ sinks: [] }));
        assert.deepEqual(resolveConfiguredSinks(store), []);
      } finally { setAsyncSinkRunnerScript(runner); }
    } finally {
      store.close();
    }
  } finally {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    cleanup();
  }
});

test('R4 waits past the scheduler window for a healthy live worker', async () => {
  const { root, cleanup } = createR0Project();
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = 'none';
  try {
    writeFileSync(
      join(root, 'slow-worker.mjs'),
      [
        "import { writeFileSync, mkdirSync } from 'node:fs';",
        "import { dirname } from 'node:path';",
        'await new Promise(r => setTimeout(r, 2200));',
        'const out = process.env.MLSTACK_METRICS_JSONL_PATH;',
        'mkdirSync(dirname(out), { recursive: true });',
        "writeFileSync(out, JSON.stringify({ name: 'val_acc', value: 0.77, step: 1 }) + '\\n');",
      ].join('\n') + '\n',
    );
    execFileSync('git', ['add', 'slow-worker.mjs'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add slow worker'], { cwd: root, stdio: 'ignore' });

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'R0 Wait Timeout',
        hypothesis: 'Reproduce wait_timeout during healthy job execution',
        command_template: [process.execPath, 'slow-worker.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs', 'config.json'],
        max_runs: 2,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
        max_concurrent_runs: 1,
        sandbox: { mode: 'off' },
      });
      approveAutonomousStudy(store, study.id);

      const running = prepareAutonomousRun(store, study.id, { name: 'healthy-slow-job', seed: 1 });
      launch(store, running.id);

      const afterWorker: AgentAdapter = {
        name: 'r4-after-worker',
        async runTurn() {
          assert.equal(store.run(running.id).status, 'completed');
          return { status: 'idle', summary: 'done', transcriptRef: null };
        },
      };

      // Controlled short maxWaitMs (1000ms) simulates the 120s wait cap firing during a 342s healthy GPU run.
      const res = await runAutoModeStudy(store, study.id, afterWorker, {
        maxTurns: 1,
        pollIntervalMs: 50,
        maxWaitMs: 1000,
        waitForDrain: false,
      });
      assert.equal(res.stopped_reason, 'idle');
      assert.equal(res.turns_executed, 1);
      const finished = store.jobFor(running.id)!;
      const at = Date.now();
      const simulated = { ...finished, status: 'running' as const, worker: identity(process.pid),
        started_at: new Date(at - 342_000).toISOString(), heartbeat_at: new Date(at).toISOString() };
      assert.equal(healthyWorkerWithinLimit(simulated, 420, at), true);
      assert.equal(healthyWorkerWithinLimit(simulated, 420, at + 16_000), false);
      assert.equal(healthyWorkerWithinLimit({ ...simulated, heartbeat_at: new Date(at + 78_000).toISOString() }, 420, at + 78_000), false);

      const timed = prepareAutonomousRun(store, study.id, { name: 'real-deadline', seed: 2, timeout_seconds: 1 });
      launch(store, timed.id);
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && (store.run(timed.id).status === 'active' || alive(store.jobFor(timed.id)!.worker))) {
        await new Promise(r => setTimeout(r, 50));
      }
      assert.equal(store.jobFor(timed.id)?.watchdog_trigger?.code, 'wall_time');
      assert.equal(store.run(timed.id).status, 'cancelled');
    } finally {
      store.close();
    }
  } finally {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    cleanup();
  }
});

test('R4 retries transient turns in fresh worktrees, retains steering and stops on refusal or cancellation', async () => {
  const { root, cleanup } = createR0Project();
  const store = new Store(root);
  try {
    const { id } = createAutonomousStudy(store, {
      title: 'Recovery', hypothesis: 'Validate retry policy',
      command_template: [process.execPath, 'train.mjs'], metric: 'val_acc', direction: 'maximize',
      protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
      immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs', 'config.json'],
      max_runs: 3, max_wall_time_sec: 30, max_total_wall_time_sec: 90,
      sandbox: { mode: 'off' }, sinks: [],
    });
    approveAutonomousStudy(store, id);
    steerStudy(store, id, 'Preserve this guidance');
    const paths: string[] = [];
    const result = await runAutoModeStudy(store, id, {
      name: 'offline',
      async runTurn(req) {
        assert.match(req.prompt, /Preserve this guidance/);
        paths.push(req.worktreeDir);
        assert.equal(readFileSync(join(req.worktreeDir, 'train.mjs'), 'utf8'), R0_BASELINE_TRAIN_SOURCE);
        if (paths.length === 1) {
          writeFileSync(join(req.worktreeDir, 'train.mjs'), '// interrupted');
          return { status: 'timeout', failure_kind: 'transient', summary: 'deadline', transcriptRef: null };
        }
        return { status: 'completed', summary: 'delivered', transcriptRef: null };
      },
    }, { maxTurns: 3, maxTransientRetries: 1 });
    assert.equal(result.turns_executed, 2);
    assert.notEqual(paths[0], paths[1]);
    assert.ok(store.study(id).steering_notes?.[0]?.consumed_at);
    const { attempt } = studyRecoveryStatus(store, id);
    assert.equal(attempt?.retry_count, 1);
    assert.equal(attempt?.stop_reason, result.stopped_reason);
    for (const status of ['cancelled', 'failed', 'timeout'] as const) {
      const stopped = await runAutoModeStudy(store, id, {
        name: 'offline',
        async runTurn() {
          return { status, failure_kind: status === 'timeout' ? 'policy' : 'refused', summary: 'timeout', transcriptRef: null };
        },
      }, { maxTurns: 4 });
      assert.equal(stopped.turns_executed, 1);
    }
    for (const status of ['cancelled', 'timeout'] as const) {
      const expired = await runAutoModeStudy(store, id, {
        name: 'offline',
        async runTurn(req) {
          await new Promise<void>(resolve => req.signal!.addEventListener('abort', () => resolve(), { once: true }));
          return { status, summary: 'deadline', transcriptRef: null };
        },
      }, { maxTurns: 3, turnTimeoutSec: 0.02 });
      assert.equal(expired.turns_executed, 1);
    }
    const limited = await runAutoModeStudy(store, id, {
      name: 'offline',
      async runTurn() { return { status: 'failed', failure_kind: 'transient', summary: 'unavailable', transcriptRef: null }; },
    }, { maxTurns: 6, maxTransientRetries: 1 });
    assert.equal(limited.turns_executed, 2);
    assert.equal(studyBudgetUsage(store, id).runs_used, 0);
  } finally { store.close(); cleanup(); }
});

test('R4 resumes a charged dispatch once and blocks scheduling on a stale heartbeat', async () => {
  const { root, cleanup } = createR0Project();
  const store = new Store(root);
  try {
    const { id } = createAutonomousStudy(store, {
      title: 'Prepared', hypothesis: 'Recover before queue commit',
      command_template: [process.execPath, '-e', `require('fs').writeFileSync(process.env.MLSTACK_METRICS_PATH,
        JSON.stringify({schema_version:1,metrics:[{name:'val_acc',value:0.9,step:1}]}))`],
      metric: 'val_acc', direction: 'maximize', protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
      immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs', 'config.json'],
      max_runs: 1, max_wall_time_sec: 30, max_total_wall_time_sec: 90, sandbox: { mode: 'off' }, sinks: [],
    });
    approveAutonomousStudy(store, id);
    const lease = acquireStudyControllerLease(store, id, { controllerId: 'before' });
    const attempt = beginAttempt(store, id, { provider: 'offline', model: null, effort: null }, 1, 0);
    attempt.phase = 'dispatch';
    attempt.turns_started = 1;
    saveAttempt(store, attempt, lease.lease_token, Date.now());
    const run = prepareAutonomousRun(store, id, { name: 'prepared', seed: 1 }, {
      attemptId: attempt.attempt_id, dispatchId: attempt.attempt_id + ':1:0', controllerLeaseToken: lease.lease_token,
    });
    releaseStudyControllerLease(store, id, 'before', lease.lease_token);
    assert.deepEqual(studyRecoveryStatus(store, id).prepared_run_ids, [run.id]);
    assert.equal(evaluateStudyReadiness(store, id).checks.find(c => c.id === 'budgets')?.status, 'pass');
    const adapter: AgentAdapter = {
      name: 'offline', async runTurn() { assert.fail('spent turn'); },
    };
    const options = { recoverAttemptId: attempt.attempt_id, pollIntervalMs: 50 };
    const source = join(root, run.worktree_path!, 'train.mjs');
    const approved = readFileSync(source);
    writeFileSync(source, '// changed after allocation');
    await assert.rejects(runAutoModeStudy(store, id, adapter, options), /Prepared dispatch source changed/);
    writeFileSync(source, approved);
    const blocked = studyRecoveryStatus(store, id);
    assert.equal(blocked.attempt?.stop_reason, 'dispatch_blocked');
    assert.deepEqual(blocked.prepared_run_ids, [run.id]);
    await assert.rejects(runAutoModeStudy(store, id, adapter), /recover-attempt/);
    const result = await runAutoModeStudy(store, id, adapter, options);
    assert.equal(result.dispatched_runs.length, 1);
    assert.equal(store.run(run.id).status, 'completed');
    assert.equal(studyBudgetUsage(store, id).runs_used, 1);
    const job = store.jobFor(run.id)!;
    store.putJob({ ...job, status: 'running', worker: identity(process.pid), heartbeat_at: new Date(Date.now() - 20000).toISOString() });
    const active = store.run(run.id);
    active.status = 'active';
    store.put('runs', active);
    const status = studyRecoveryStatus(store, id);
    assert.deepEqual(status.stalled_job_ids, [job.id]);
    assert.match(status.recovery_action!, /heartbeat/);
    assert.match(status.recovery_action!, /Cancellation stays pending/);
    assert.equal(evaluateStudyReadiness(store, id).checks.find(c => c.id === 'worker_recovery')?.status, 'fail');
  } finally {
    store.close();
    cleanup();
  }
});

test('Stop on pause records the final event and releases the controller even during the last detached job', async () => {
  const { root, cleanup } = createR0Project();
  const previousDevices = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = 'none';
  const store = new Store(root);
  let pause: ReturnType<typeof setInterval> | undefined;
  try {
    const { id } = createAutonomousStudy(store, {
      title: 'Pause', hypothesis: 'Release without interrupting training',
      command_template: [process.execPath, '-e', `setTimeout(() => require('fs').writeFileSync(
        process.env.MLSTACK_METRICS_PATH, JSON.stringify({schema_version:1,metrics:[{name:'val_acc',value:0.9,step:1}]})), 850)`],
      metric: 'val_acc', direction: 'maximize', protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
      immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs', 'config.json'],
      max_runs: 2, max_wall_time_sec: 30, max_total_wall_time_sec: 90, sandbox: { mode: 'off' }, sinks: [],
    });
    approveAutonomousStudy(store, id);
    const adapter: AgentAdapter = { name: 'offline', async runTurn() {
      return { status: 'proposed', proposedRunSpec: { name: 'one', seed: 7 }, summary: 'One', transcriptRef: null };
    } };
    pauseStudy(store, id, 'Before work');
    const before = await runAutoModeStudy(store, id, adapter, { waitOnPause: false });
    assert.equal(before.stopped_reason, 'paused');
    assert.equal(before.turns_executed, 0);
    assert.equal(store.events({ type: 'auto_mode.stopped', aggregate_id: id }).length, 1);
    resumeStudy(store, id);
    const result = await runAutoModeStudy(store, id, adapter, {
      waitOnPause: false, maxTurns: 1, pollIntervalMs: 25,
      onEvent(event) {
        if (event.type !== 'job_dispatched') return;
        // Wait for actual process startup. A pause before authorization is
        // rechecked by the supervisor should prevent startup instead.
        pause = setInterval(() => {
          if (store.jobFor(event.run_id)?.status !== 'running') return;
          clearInterval(pause);
          pauseStudy(store, id, 'After startup');
        }, 20);
      },
    });
    const run = result.dispatched_runs[0]!.run_id;
    const stateOnReturn = store.run(run).status;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && (store.run(run).status === 'active' || alive(store.jobFor(run)!.worker))) {
      await new Promise(r => setTimeout(r, 30));
    }
    assert.equal(stateOnReturn, 'active');
    assert.equal(result.stopped_reason, 'paused');
    assert.equal(studyRecoveryStatus(store, id).controller, null);
    assert.equal(store.events({ type: 'auto_mode.stopped', aggregate_id: id }).length, 2);
    assert.equal(store.run(run).status, 'completed');
  } finally {
    clearInterval(pause);
    if (previousDevices === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = previousDevices;
    store.close();
    cleanup();
  }
});
