import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Store,
  approve,
  createStudy,
  identity,
  inspectRuns,
  now,
  propose,
  reconcile,
  registerTelemetrySink,
  runDirectory,
  type Job,
  type Run,
  type Study,
} from '@mlstack/engine';
import { finalizeWorkerRun } from '@mlstack/engine/worker-finalize';

const DEAD_WORKER = { pid: 999_999_999, start: '0', boot: 'dead-boot' };

function createFixture(t: TestContext, sinkName?: string) {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-post-exit-'));
  const store = new Store(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(join(root, 'train.mjs'), 'console.log("ok");\n');
  writeFileSync(
    join(store.state, 'sinks.json'),
    JSON.stringify({ sinks: sinkName ? [sinkName] : [] }),
  );
  const study = createStudy(store, 'Post-exit recovery', 'offline recovery tests');
  return { root, store, study };
}

function seedTerminalJob(
  store: Store,
  study: Study,
  opts: {
    jobStatus?: 'exited' | 'failed' | 'terminated';
    runStatus?: 'completed' | 'failed' | 'cancelled';
    worker?: Job['worker'];
    finalization?: Job['finalization'];
    writeMetrics?: boolean;
    metricValue?: number;
    worktreePath?: string | null;
    seed?: number;
    name?: string;
    command?: string[];
    parameters?: Record<string, unknown>;
    sourceDigest?: string;
  } = {},
): { run: Run; job: Job } {
  const run = propose(store, study.id, {
    name: opts.name ?? 'candidate',
    command: opts.command ?? [process.execPath, 'train.mjs'],
    metric: 'loss',
    direction: 'minimize',
    timeout_seconds: 30,
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    ...(opts.parameters ? { parameters: opts.parameters } : {}),
    protocol: { dataset: 'fixture', split: 'val', evaluation: 'mse' },
  });
  approve(store, run.id);
  const currentRun = store.run(run.id);
  currentRun.status = opts.runStatus ?? 'completed';
  currentRun.ingestion = 'pending';
  if (opts.worktreePath !== undefined) currentRun.worktree_path = opts.worktreePath;
  if (opts.sourceDigest && currentRun.provenance) {
    currentRun.provenance = { ...currentRun.provenance, source_digest: opts.sourceDigest };
  }
  store.put('runs', currentRun);

  const job: Job = {
    id: `job-${run.id.slice(-8)}`,
    run_id: run.id,
    status: opts.jobStatus ?? 'exited',
    worker: opts.worker === undefined ? DEAD_WORKER : opts.worker,
    child: null,
    created_at: now(),
    started_at: now(),
    finished_at: now(),
    heartbeat_at: now(),
    exit_code: (opts.jobStatus ?? 'exited') === 'exited' ? 0 : 1,
    signal: null,
    reason: null,
    cancel_requested: false,
    backend: 'local',
    lease: null,
    ...(opts.finalization !== undefined ? { finalization: opts.finalization } : {}),
  };
  store.insertJob(job);

  if (opts.writeMetrics !== false) {
    const dir = runDirectory(store, run.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'metrics.json'),
      JSON.stringify({
        schema_version: 1,
        metrics: [
          { name: 'loss', step: 1, value: (opts.metricValue ?? 0.5) + 0.2 },
          { name: 'loss', step: 2, value: opts.metricValue ?? 0.5 },
        ],
      }),
    );
  }
  return { run: store.run(run.id), job: store.job(job.id) };
}

function readWakeupLines(stateDir: string): Array<Record<string, unknown>> {
  const path = join(stateDir, 'wakeups.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

async function flushMicrotasks(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 40));
}

test('reconcile recovers terminal dead worker after job.exited before ingest without re-execution or duplicates', async t => {
  const sinkName = 'recovery-sink-once';
  let publishCalls = 0;
  registerTelemetrySink({
    name: sinkName,
    async publish(_store, runId) {
      publishCalls += 1;
      return { sink: sinkName, ok: true, details: { runId } };
    },
  });

  const { store, study } = createFixture(t, sinkName);
  const { run, job } = seedTerminalJob(store, study, {
    finalization: { skip_ingest: false },
  });

  assert.equal(store.run(run.id).ingestion, 'pending');

  // Inspecting triggers reconcile() outside nested transactions and recovers the dead worker.
  await inspectRuns(store, { run_ids: [run.id], wait_seconds: 1 });
  await flushMicrotasks();

  const recoveredRun = store.run(run.id);
  const recoveredJob = store.job(job.id);
  assert.equal(recoveredRun.status, 'completed');
  assert.equal(recoveredRun.ingestion, 'complete');
  assert.ok(recoveredRun.diagnostics, 'diagnostics should be generated on recovery');
  assert.equal(recoveredJob.finalization?.ingest, 'completed');
  assert.equal(recoveredJob.finalization?.diagnostics, 'completed');
  assert.equal(recoveredJob.finalization?.wakeup, 'completed');
  assert.equal(recoveredJob.finalization?.sinks, 'completed');
  assert.ok(recoveredJob.finalization?.completed_at);
  assert.ok(recoveredJob.finalization?.recovered_at);
  assert.equal(recoveredJob.finalization?.owner, null);
  assert.equal(publishCalls, 1);
  assert.equal(store.list<Job>('jobs').length, 1, 'recovery must not spawn a second job');
  assert.equal(readWakeupLines(store.state).filter(w => w.run_id === run.id && w.event === 'run.settled').length, 1);
  assert.equal(store.events({ aggregate_id: job.id, type: 'job.finalization_recovered' }).length, 1);

  // Subsequent reconcile() calls must be strict no-ops.
  reconcile(store);
  await flushMicrotasks();
  assert.equal(publishCalls, 1);
  assert.equal(readWakeupLines(store.state).filter(w => w.run_id === run.id && w.event === 'run.settled').length, 1);
  assert.equal(store.events({ aggregate_id: run.id, type: 'metrics.ingested' }).length, 1);
  assert.equal(store.events({ aggregate_id: job.id, type: 'job.finalization_recovered' }).length, 1);
});

test('reconcile honors skip_ingest=true marker on post-exit recovery', async t => {
  const { store, study } = createFixture(t);
  const { run, job } = seedTerminalJob(store, study, {
    jobStatus: 'failed',
    runStatus: 'failed',
    finalization: { skip_ingest: true },
    writeMetrics: true,
  });

  reconcile(store);

  const recoveredRun = store.run(run.id);
  const recoveredJob = store.job(job.id);
  assert.equal(recoveredRun.ingestion, 'not_available');
  assert.equal(recoveredRun.ingestion_error, null);
  assert.equal(recoveredJob.finalization?.ingest, 'skipped');
  assert.equal(recoveredJob.finalization?.diagnostics, 'completed');
  assert.equal(recoveredJob.finalization?.wakeup, 'completed');
  assert.ok(recoveredJob.finalization?.completed_at);
  assert.equal(store.events({ aggregate_id: run.id, type: 'metrics.ingested' }).length, 0);
});

test('diagnostics write failure stays visible and does not suppress wakeup or sink publication', async t => {
  const sinkName = 'diag-fail-sink';
  let publishCalls = 0;
  registerTelemetrySink({
    name: sinkName,
    async publish() {
      publishCalls += 1;
      return { sink: sinkName, ok: true };
    },
  });

  const { store, study } = createFixture(t, sinkName);
  const { run, job } = seedTerminalJob(store, study, {
    finalization: { skip_ingest: false },
  });
  // Force diagnostics.json write to fail with EISDIR.
  mkdirSync(join(runDirectory(store, run.id), 'diagnostics.json'), { recursive: true });

  finalizeWorkerRun(store, run, study, { skipIngest: false });
  await flushMicrotasks();

  const afterRun = store.run(run.id);
  const afterJob = store.job(job.id);
  assert.equal(afterRun.ingestion, 'complete');
  assert.equal(afterJob.finalization?.ingest, 'completed');
  assert.equal(afterJob.finalization?.diagnostics, 'failed');
  assert.ok(afterJob.finalization?.diagnostics_error, 'diagnostics error must be recorded');
  assert.equal(store.events({ aggregate_id: run.id, type: 'diagnostics.error' }).length, 1);
  assert.equal(afterJob.finalization?.wakeup, 'completed');
  assert.equal(afterJob.finalization?.sinks, 'completed');
  assert.ok(afterJob.finalization?.completed_at);
  assert.equal(publishCalls, 1, 'diagnostics failure must never suppress sink publication');
  assert.equal(readWakeupLines(store.state).filter(w => w.run_id === run.id && w.event === 'run.settled').length, 1);
});

test('legacy terminal jobs with missing finalization marker never authorize post-exit effects', async t => {
  const sinkName = 'legacy-no-effect-sink';
  let publishCalls = 0;
  registerTelemetrySink({
    name: sinkName,
    async publish() {
      publishCalls += 1;
      return { sink: sinkName, ok: true };
    },
  });

  const { store, study } = createFixture(t, sinkName);
  const { run, job } = seedTerminalJob(store, study, {
    finalization: undefined,
    writeMetrics: true,
  });

  reconcile(store);
  await flushMicrotasks();

  assert.equal(store.run(run.id).ingestion, 'pending', 'legacy job without finalization marker must not auto-ingest');
  assert.equal(store.job(job.id).finalization, undefined);
  assert.equal(publishCalls, 0, 'legacy job without finalization marker must not publish to sinks');
  assert.equal(readWakeupLines(store.state).length, 0);
});

test('reconcile skips terminal jobs while original worker or finalization owner is still alive', t => {
  const { store, study } = createFixture(t);
  const self = identity(process.pid);

  const liveWorker = seedTerminalJob(store, study, {
    worker: self,
    finalization: { skip_ingest: false },
  });
  const liveOwner = seedTerminalJob(store, study, {
    worker: DEAD_WORKER,
    finalization: { skip_ingest: false, owner: self },
  });

  reconcile(store);

  assert.equal(store.run(liveWorker.run.id).ingestion, 'pending');
  assert.equal(store.job(liveWorker.job.id).finalization?.completed_at, undefined);
  assert.equal(store.run(liveOwner.run.id).ingestion, 'pending');
  assert.equal(store.job(liveOwner.job.id).finalization?.completed_at, undefined);
});

test('conservative recovery marks interrupted side-effect phases ambiguous without duplicate promotion, pruning, wakeup, or sink publish', async t => {
  const sinkName = 'ambiguous-sink';
  let publishCalls = 0;
  registerTelemetrySink({
    name: sinkName,
    async publish() {
      publishCalls += 1;
      return { sink: sinkName, ok: true };
    },
  });

  const { store, study } = createFixture(t, sinkName);
  study.mode = 'autonomous';
  study.config = {
    command_template: [process.execPath, 'train.mjs'],
    metric: 'loss',
    direction: 'minimize',
    immutable_paths: [],
    mutable_paths: ['train.mjs'],
    immutable_digest: '0'.repeat(64),
    max_runs: 10,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 600,
    auto_promote: true,
    auto_prune: true,
    promote_after_seeds: 1,
    approved_at: now(),
    approval_digest: 'a'.repeat(64),
  };
  store.put('studies', study);

  const { run, job } = seedTerminalJob(store, study, {
    worktreePath: '.mlstack/worktrees/fake',
    finalization: {
      skip_ingest: false,
      ingest: 'completed',
      diagnostics: 'completed',
      auto_promote: 'in_progress',
      auto_prune: 'in_progress',
      wakeup: 'in_progress',
      sinks: 'in_progress',
    },
  });
  const seeded = store.run(run.id);
  seeded.ingestion = 'complete';
  store.put('runs', seeded);

  reconcile(store);
  await flushMicrotasks();

  const afterJob = store.job(job.id);
  assert.equal(afterJob.finalization?.auto_promote, 'ambiguous');
  assert.ok(afterJob.finalization?.auto_promote_error);
  assert.equal(afterJob.finalization?.auto_prune, 'ambiguous');
  assert.ok(afterJob.finalization?.auto_prune_error);
  assert.equal(afterJob.finalization?.wakeup, 'ambiguous');
  assert.ok(afterJob.finalization?.wakeup_error);
  assert.equal(afterJob.finalization?.sinks, 'ambiguous');
  assert.ok(afterJob.finalization?.sinks_error);
  assert.ok(afterJob.finalization?.completed_at);

  assert.equal(store.study(study.id).root_run_id, null, 'must not duplicate-promote on ambiguous marker');
  assert.equal(publishCalls, 0, 'must not duplicate-publish on ambiguous sink marker');
  assert.equal(readWakeupLines(store.state).length, 0, 'must not duplicate wakeup on ambiguous marker');
  assert.equal(store.events({ aggregate_id: job.id, type: 'finalization.ambiguous' }).length, 4);
});

test('existing sink_status entries block duplicate sink dispatch conservatively on recovery', async t => {
  const sinkName = 'preexisting-sink-status';
  let publishCalls = 0;
  registerTelemetrySink({
    name: sinkName,
    async publish() {
      publishCalls += 1;
      return { sink: sinkName, ok: true };
    },
  });

  const { store, study } = createFixture(t, sinkName);
  const { run, job } = seedTerminalJob(store, study, {
    finalization: {
      skip_ingest: false,
      ingest: 'completed',
      diagnostics: 'completed',
      wakeup: 'completed',
    },
  });
  const current = store.run(run.id);
  current.ingestion = 'complete';
  current.sink_status = {
    [sinkName]: { status: 'synced', updated_at: now(), error: null },
  };
  store.put('runs', current);

  reconcile(store);
  await flushMicrotasks();

  const afterJob = store.job(job.id);
  assert.equal(afterJob.finalization?.sinks, 'ambiguous');
  assert.ok(afterJob.finalization?.sinks_error);
  assert.ok(afterJob.finalization?.completed_at);
  assert.equal(publishCalls, 0);
});

test('reconcile handles non-terminal unreconciled jobs and terminal post-exit recovery in one call outside nested transactions', async t => {
  const sinkName = 'mixed-reconcile-sink';
  let publishCalls = 0;
  registerTelemetrySink({
    name: sinkName,
    async publish() {
      publishCalls += 1;
      return { sink: sinkName, ok: true };
    },
  });

  const { store, study } = createFixture(t, sinkName);

  // Job 1: running with dead worker -> should become unreconciled.
  const activeRun = propose(store, study.id, {
    name: 'still-running',
    command: [process.execPath, 'train.mjs'],
    metric: 'loss',
    direction: 'minimize',
    timeout_seconds: 30,
    protocol: { dataset: 'fixture', split: 'val', evaluation: 'mse' },
  });
  approve(store, activeRun.id);
  const r1 = store.run(activeRun.id);
  r1.status = 'active';
  store.put('runs', r1);
  const runningJob: Job = {
    id: `job-run-${activeRun.id.slice(-8)}`,
    run_id: activeRun.id,
    status: 'running',
    worker: DEAD_WORKER,
    child: null,
    created_at: now(),
    started_at: now(),
    finished_at: null,
    heartbeat_at: now(),
    exit_code: null,
    signal: null,
    reason: null,
    cancel_requested: false,
    backend: 'local',
    lease: null,
  };
  store.insertJob(runningJob);

  // Job 2: exited with dead worker and unfinished finalization -> should recover cleanly.
  const terminal = seedTerminalJob(store, study, {
    name: 'finished-needs-recovery',
    finalization: { skip_ingest: false },
  });

  reconcile(store);
  await flushMicrotasks();

  assert.equal(store.job(runningJob.id).status, 'unreconciled');
  assert.equal(store.run(activeRun.id).status, 'unknown');
  assert.equal(store.run(terminal.run.id).ingestion, 'complete');
  assert.equal(store.job(terminal.job.id).finalization?.sinks, 'completed');
  assert.ok(store.job(terminal.job.id).finalization?.completed_at);
  assert.equal(publishCalls, 1);
});

test('autonomous post-exit recovery runs auto_promote and auto_prune once and never duplicates on repeat reconcile', async t => {
  const sinkName = 'auto-promote-once-sink';
  let publishCalls = 0;
  registerTelemetrySink({
    name: sinkName,
    async publish() {
      publishCalls += 1;
      return { sink: sinkName, ok: true };
    },
  });

  const { store, study } = createFixture(t, sinkName);
  study.mode = 'autonomous';
  study.config = {
    command_template: [process.execPath, 'train.mjs'],
    metric: 'loss',
    direction: 'minimize',
    immutable_paths: [],
    mutable_paths: ['train.mjs'],
    immutable_digest: '0'.repeat(64),
    max_runs: 10,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 600,
    auto_promote: true,
    auto_prune: true,
    promote_after_seeds: 1,
    approved_at: now(),
    approval_digest: 'b'.repeat(64),
  };
  store.put('studies', study);

  const { run, job } = seedTerminalJob(store, study, {
    name: 'auto-baseline',
    worktreePath: '.mlstack/worktrees/auto-baseline',
    seed: 1,
    metricValue: 0.4,
    finalization: { skip_ingest: false },
  });

  reconcile(store);
  await flushMicrotasks();

  const afterStudy = store.study(study.id);
  const afterJob = store.job(job.id);
  assert.equal(store.run(run.id).ingestion, 'complete');
  assert.equal(afterStudy.root_run_id, run.id, 'autonomous recovery should establish baseline once');
  assert.equal(afterJob.finalization?.auto_promote, 'completed');
  assert.equal(afterJob.finalization?.auto_prune, 'completed');
  assert.equal(afterJob.finalization?.wakeup, 'completed');
  assert.equal(afterJob.finalization?.sinks, 'completed');
  assert.ok(afterJob.finalization?.completed_at);
  assert.equal(publishCalls, 1);

  const promoteEventsAfterFirst = store.events({ aggregate_id: study.id, type: 'study.candidate_promoted' }).length;
  assert.equal(promoteEventsAfterFirst, 1);

  reconcile(store);
  await flushMicrotasks();

  assert.equal(store.events({ aggregate_id: study.id, type: 'study.candidate_promoted' }).length, 1);
  assert.equal(publishCalls, 1);
  assert.equal(readWakeupLines(store.state).filter(w => w.run_id === run.id && w.event === 'run.settled').length, 1);
});

test('reconcile completes artifact capture when worker crashed between ingest commit and captureAfterIngest', async t => {
  const { store, study } = createFixture(t);
  const { run, job } = seedTerminalJob(store, study, {
    name: 'mid-ingest-capture-crash',
    metricValue: 0.75,
    finalization: { skip_ingest: false, ingest: 'in_progress' },
  });
  // Simulate ingest() having committed run.ingestion='complete' just before worker died prior to captureAfterIngest().
  const savedRun = store.run(run.id);
  savedRun.ingestion = 'complete';
  savedRun.capture = undefined;
  savedRun.capture_error = null;
  store.put('runs', savedRun);

  reconcile(store);
  await flushMicrotasks();

  const recoveredRun = store.run(run.id);
  const recoveredJob = store.job(job.id);
  assert.equal(recoveredRun.ingestion, 'complete');
  assert.ok(recoveredRun.capture !== undefined || recoveredRun.capture_error !== null, 'recovery must invoke artifact capture');
  assert.equal(recoveredJob.finalization?.ingest, 'completed');
  assert.ok(recoveredJob.finalization?.completed_at);
});

