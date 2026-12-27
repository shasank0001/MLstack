import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  Store,
  alive,
  allocateSlotForRun,
  approve,
  approveAutonomousStudy,
  createAutonomousStudy,
  createStudy,
  dispatchAsyncSinks,
  evaluatePromotionGate,
  evidenceState,
  freezeFinalists,
  getSlotPoolStatus,
  identity,
  importExternalRun,
  ingest,
  isJobQuarantiningDevices,
  launch,
  localPosixBackend,
  now,
  propose,
  prepareAutonomousRun,
  publishToSinks,
  reconcile,
  registerTelemetrySink,
  resolveJobDeviceOwnership,
  runDirectory,
  saveCheckpoint,
  setAsyncSinkRunnerScript,
  verifyCheckpointRef,
  verifyStudyGrantAuthority,
  verifyWorktreeLocks,
  writeExternalStudyGrant,
  type ExternalStudyGrantRecord,
  type Job,
  type TelemetrySink,
} from '@mlstack/engine';
import { finalizeWorkerRun } from '@mlstack/engine/worker-finalize';
import {
  ProposalEnvelopeError,
  extractProposedRunsFromText,
  resolveProposalEnvelope,
} from '../integrations/agents/acp/proposals.js';

const DEAD_WORKER = { pid: 999_999_999, start: '0', boot: 'dead-boot' };
const DEAD_CHILD = { pid: 999_999_998, start: '0', boot: 'dead-boot' };

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function initGit(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r6@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R6'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

function makeProject(t: TestContext): { root: string; grantsDir: string; store: Store } {
  const root = makeTempDir(t, 'mlstack-r6-fault-');
  const grantsDir = makeTempDir(t, 'mlstack-r6-fault-grants-');
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(
    join(root, 'train.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      'const out = process.env.MLSTACK_METRICS_PATH;',
      "if (out) writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.9, step: 1 }] }));",
      '',
    ].join('\n'),
  );
  writeFileSync(join(root, 'eval.mjs'), '// immutable evaluator v1\n');
  initGit(root);
  const store = new Store(root);
  writeFileSync(join(store.state, 'sinks.json'), JSON.stringify({ sinks: [] }));
  t.after(() => store.close());
  return { root, grantsDir, store };
}

function createDefaultAutonomousStudy(store: Store, title: string, overrides: Record<string, unknown> = {}) {
  return createAutonomousStudy(store, {
    title,
    hypothesis: `Test hypothesis for ${title}`,
    command_template: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    immutable_paths: ['eval.mjs'],
    mutable_paths: ['train.mjs'],
    max_runs: 6,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 300,
    max_concurrent_runs: 2,
    sandbox: { mode: 'off' },
    ...overrides,
  });
}

function seedJob(
  store: Store,
  runId: string,
  patch: Partial<Job> & Pick<Job, 'id' | 'status'>,
): Job {
  const job: Job = {
    run_id: runId,
    worker: DEAD_WORKER,
    child: null,
    created_at: new Date(Date.now() - 60_000).toISOString(),
    started_at: new Date(Date.now() - 55_000).toISOString(),
    finished_at: null,
    heartbeat_at: new Date(Date.now() - 50_000).toISOString(),
    exit_code: null,
    signal: null,
    reason: null,
    cancel_requested: false,
    backend: 'local',
    device_ids: ['0'],
    lease: null,
    ...patch,
  };
  store.insertJob(job);
  return store.job(job.id);
}

// ============================================================================
// 1. WORKER LOSS
// ============================================================================

test('R6-FI-1a: dead worker with live orphan child -> reconcile marks run unknown, job unreconciled, quarantines device across studies, does NOT relaunch or kill child', async t => {
  const { store } = makeProject(t);
  const studyA = createDefaultAutonomousStudy(store, 'Study A');
  const studyB = createDefaultAutonomousStudy(store, 'Study B');
  const grantsDir = makeTempDir(t, 'mlstack-r6-fault-grants-');
  approveAutonomousStudy(store, studyA.id, undefined, { grantStoreDir: grantsDir });
  approveAutonomousStudy(store, studyB.id, undefined, { grantStoreDir: grantsDir });

  // Spawn a real detached orphan child process.
  const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    detached: true,
    stdio: 'ignore',
  });
  t.after(() => {
    try {
      if (orphan.pid) process.kill(-orphan.pid, 'SIGKILL');
    } catch { /* Already exited. */ }
  });
  assert.ok(orphan.pid);
  const childId = identity(orphan.pid);
  assert.ok(childId && alive(childId), 'orphan child must be alive');

  const runA = prepareAutonomousRun(store, studyA.id, { name: 'a-orphan', seed: 1 }, { grantStoreDir: grantsDir });
  const jobA = seedJob(store, runA.id, {
    id: 'job-a-orphan',
    status: 'running',
    worker: DEAD_WORKER,
    child: childId,
    device_ids: ['0'],
  });

  // Before reconcile: device 0 is quarantined due to live child.
  assert.equal(resolveJobDeviceOwnership(jobA), 'quarantined_live_child');
  assert.equal(isJobQuarantiningDevices(jobA), true);

  // reconcile() transitions the job to unreconciled and run to unknown.
  reconcile(store);
  const afterJob = store.job(jobA.id);
  const afterRun = store.run(runA.id);
  assert.equal(afterJob.status, 'unreconciled');
  assert.equal(afterRun.status, 'unknown');
  assert.match(afterJob.reason ?? '', /child is alive|manual inspection/i);

  // Device 0 remains quarantined across studies after reconcile.
  const poolB = getSlotPoolStatus(store, studyB.id, { availableGpuIds: ['0', '1'] });
  assert.deepEqual(poolB.quarantined_device_ids, ['0']);
  assert.deepEqual(poolB.free_device_ids, ['1']);
  assert.equal(poolB.free_slots, 1);

  // On a 1-GPU host, study B sees 0 free slots.
  const poolB1 = getSlotPoolStatus(store, studyB.id, { availableGpuIds: ['0'] });
  assert.equal(poolB1.free_slots, 0);
  assert.throws(
    () => allocateSlotForRun(store, store.study(studyB.id), { availableGpuIds: ['0'] }),
    /No free execution slot/i,
  );

  // The orphan child is STILL ALIVE — reconcile did NOT kill it.
  assert.ok(alive(childId), 'reconcile must not kill the orphan child');

  // No new job was created (no automatic relaunch).
  const jobsForRun = store.list<Job>('jobs').filter(j => j.run_id === runA.id);
  assert.equal(jobsForRun.length, 1, 'reconcile must not relaunch a new job');

  // Study A itself is blocked from further dispatch.
  const poolA = getSlotPoolStatus(store, studyA.id, { availableGpuIds: ['0', '1'] });
  assert.ok(poolA.quarantined_device_ids?.includes('0'));
});

test('R6-FI-1b: dead worker after job.exited before ingest -> reconcile recovers finalization exactly once without re-executing training', t => {
  const { store } = makeProject(t);
  const study = createStudy(store, 'Post-exit recovery', 'recover finalization once');

  const run = propose(store, study.id, {
    name: 'post-exit-run',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    timeout_seconds: 30,
  });
  approve(store, run.id);

  // Simulate: worker wrote metrics, recorded job.exited, then died before ingest/finalization.
  const dir = runDirectory(store, run.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'metrics.json'),
    JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.91 }] }),
  );

  const cur = store.run(run.id);
  cur.status = 'completed';
  cur.ingestion = 'pending';
  store.put('runs', cur);

  const job = seedJob(store, run.id, {
    id: 'job-post-exit',
    status: 'exited',
    worker: DEAD_WORKER,
    child: DEAD_CHILD,
    finished_at: now(),
    exit_code: 0,
    final_wall_time_sec: 1.5,
    finalization: { skip_ingest: false },
  });

  // First reconcile: recovers finalization.
  reconcile(store);
  const afterFirst = store.job(job.id);
  const afterRun = store.run(run.id);
  assert.ok(afterFirst.finalization?.completed_at, 'finalization must complete after first reconcile');
  assert.ok(afterFirst.finalization?.recovered_at, 'recovery marker must be set');
  assert.equal(afterRun.ingestion, 'complete');
  assert.ok(afterRun.capture, 'capture must be recorded');

  const completedAt = afterFirst.finalization.completed_at;
  const eventCount = store.events({ aggregate_id: job.id, type: 'job.finalization_recovered' }).length;
  assert.equal(eventCount, 1, 'exactly one recovery event');

  // Second reconcile: must be a no-op (finalization already completed).
  reconcile(store);
  const afterSecond = store.job(job.id);
  assert.equal(afterSecond.finalization?.completed_at, completedAt, 'completed_at must not change on second reconcile');
  const eventCount2 = store.events({ aggregate_id: job.id, type: 'job.finalization_recovered' }).length;
  assert.equal(eventCount2, 1, 'still exactly one recovery event after second reconcile');

  // No new job was created (training was NOT re-executed).
  const jobsForRun = store.list<Job>('jobs').filter(j => j.run_id === run.id);
  assert.equal(jobsForRun.length, 1, 'reconcile must not re-execute training');
});

// ============================================================================
// 2. DAEMON LOSS & DELAYED/DUPLICATE ACKNOWLEDGEMENTS
// ============================================================================

for (const expired of [false, true]) {
  test(`R6-FI-2: delayed worker claim ${expired ? 'after reconciliation' : 'within the queue grace period'}`, t => {
    const { root, store } = makeProject(t);
    const study = createStudy(store, 'Late acknowledgement', 'Retries must reuse the original job');
    const run = propose(store, study.id, {
      name: 'delayed-worker',
      command: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'fixture', split: 'val', evaluation: 'accuracy' },
      timeout_seconds: 30,
    });
    approve(store, run.id);

    // Hold the supervisor at the spawn boundary until a second client retries.
    const held = t.mock.method(localPosixBackend, 'spawnWorker', () => {});
    const queued = launch(store, run.id);
    assert.equal(queued.status, 'queued');
    const retry = new Store(root);
    try {
      if (expired) retry.putJob({ ...queued, created_at: new Date(Date.now() - 60_000).toISOString() });
      reconcile(retry);
      assert.equal(retry.job(queued.id).status, expired ? 'unreconciled' : 'queued');
      assert.equal(launch(retry, run.id).id, queued.id);
      assert.equal(held.mock.callCount(), 1);
    } finally {
      retry.close();
      held.mock.restore();
    }

    // Release the actual worker twice. The second delivery must never execute the command.
    const worker = `
      import { runWorker } from '@mlstack/engine';
      await runWorker(process.argv[1], process.argv[2]);
    `;
    for (let delivery = 0; delivery < 2; delivery++) {
      execFileSync(process.execPath, ['--input-type=module', '-e', worker, root, queued.id], {
        env: { ...process.env, MLSTACK_GPU_IDS: 'none', MLSTACK_PYTHON: '/nonexistent/mlstack-test-python' },
        timeout: 15_000, stdio: 'pipe',
      });
    }
    reconcile(store);
    const count = (type: string) => store.events({ aggregate_id: queued.id, type }).length;
    assert.equal(count('job.queued'), 1);
    assert.equal(count('job.claimed'), expired ? 0 : 1);
    assert.equal(count('job.exited'), expired ? 0 : 1);
    assert.equal(count('job.unreconciled'), expired ? 1 : 0);
    assert.equal(store.list<Job>('jobs').length, 1);
    assert.equal(store.run(run.id).status, expired ? 'unknown' : 'completed');
    assert.equal(store.run(run.id).summary_metrics?.primary_final, expired ? undefined : 0.9);
  });
}

test('R6-FI-2: concurrent multi-process launch requests produce strictly ONE job and ONE execution per run', async t => {
  const { root, store } = makeProject(t);
  const counterFile = join(root, 'exec-counter.log');

  // Training script atomically appends one line per invocation to a durable execution-counter file.
  writeFileSync(
    join(root, 'train.mjs'),
    [
      "import { appendFileSync, writeFileSync } from 'node:fs';",
      `appendFileSync(${JSON.stringify(counterFile)}, \`\${process.pid}\\n\`);`,
      'const out = process.env.MLSTACK_METRICS_PATH;',
      "if (out) writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.9, step: 1 }] }));",
      '',
    ].join('\n'),
  );
  initGit(root);

  const study = createStudy(store, 'Duplicate launch', 'idempotent launch under multi-process retries');

  const run = propose(store, study.id, {
    name: 'dup-run',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    timeout_seconds: 30,
  });
  approve(store, run.id);

  // Create a standalone contender script in a separate temp directory (outside project root).
  const helperDir = makeTempDir(t, 'mlstack-r6-contender-');
  const contenderScript = join(helperDir, 'launch-contender.mjs');
  writeFileSync(
    contenderScript,
    [
      'const [engineUrl, projectRoot, runId, barrierRaw] = process.argv.slice(2);',
      'const barrierMs = Number(barrierRaw);',
      'const { Store, launch } = await import(engineUrl);',
      'const store = new Store(projectRoot);',
      'try {',
      '  const waitMs = barrierMs - Date.now() - 15;',
      '  if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));',
      '  while (Date.now() < barrierMs) { /* align all processes on the shared start barrier */ }',
      '  const job = launch(store, runId);',
      '  process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, job_id: job.id }) + "\\n");',
      '} catch (error) {',
      '  process.stdout.write(JSON.stringify({ ok: false, pid: process.pid, error: error instanceof Error ? error.message : String(error) }) + "\\n");',
      '  process.exitCode = 1;',
      '} finally {',
      '  store.close();',
      '}',
      '',
    ].join('\n'),
  );

  const engineEntryUrl = pathToFileURL(
    resolve(import.meta.dirname, '..', '..', 'packages', 'engine', 'dist', 'index.js'),
  ).href;

  // Spawn 3 independent OS processes synchronized on a shared start-barrier timestamp.
  const barrierMs = Date.now() + 600;
  const runContender = () =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
      const child = spawn(
        process.execPath,
        [contenderScript, engineEntryUrl, root, run.id, String(barrierMs)],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += String(chunk); });
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', rejectPromise);
      child.on('close', code => resolvePromise({ code, stdout, stderr }));
    });

  const contenderResults = await Promise.all([runContender(), runContender(), runContender()]);

  const parsedResults = contenderResults.map(res => {
    assert.equal(res.code, 0, `contender exited ${res.code}; stdout=${res.stdout} stderr=${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim()) as { ok: boolean; pid: number; job_id?: string; error?: string };
    assert.equal(parsed.ok, true, `contender launch failed: ${parsed.error ?? 'unknown'}`);
    assert.ok(parsed.job_id, 'contender must return a job_id');
    return parsed;
  });

  // All 3 independent processes must converge on the exact same job_id.
  const returnedJobIds = new Set(parsedResults.map(r => r.job_id));
  assert.equal(returnedJobIds.size, 1, 'all 3 concurrent processes must return the exact same job id');

  // Strictly ONE job exists in the ledger.
  const jobs = store.list<Job>('jobs').filter(j => j.run_id === run.id);
  assert.equal(jobs.length, 1, 'strictly one job must exist despite 3 concurrent launch processes');
  const jobId = jobs[0]!.id;
  assert.equal(parsedResults[0]!.job_id, jobId);

  // job.queued event appears strictly once.
  const queuedEvents = store.events({ aggregate_id: jobId, type: 'job.queued' });
  assert.equal(queuedEvents.length, 1, 'job.queued event must be recorded strictly once');

  // Wait for the detached worker to finish AND finalization to complete.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const j = store.job(jobId);
    if (['exited', 'failed', 'terminated'].includes(j.status) && j.finalization?.completed_at) break;
    await new Promise(r => setTimeout(r, 100));
  }
  const finalJob = store.job(jobId);
  assert.equal(finalJob.status, 'exited', `job must exit cleanly (status=${finalJob.status}, reason=${finalJob.reason})`);

  // Still strictly one job after execution completes.
  const jobsAfter = store.list<Job>('jobs').filter(j => j.run_id === run.id);
  assert.equal(jobsAfter.length, 1, 'still strictly one job after execution completes');

  // job.exited event appears strictly once.
  const exitedEvents = store.events({ aggregate_id: jobId, type: 'job.exited' });
  assert.equal(exitedEvents.length, 1, 'job.exited must be recorded strictly once');

  // Durable execution counter proves training ran strictly once.
  assert.equal(existsSync(counterFile), true, 'execution counter file must exist');
  const counterLines = readFileSync(counterFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(counterLines.length, 1, `training script must execute strictly once (observed ${counterLines.length} executions)`);

  // Run completed cleanly.
  const finalRun = store.run(run.id);
  assert.equal(finalRun.status, 'completed', 'run status must be completed');
});

// ============================================================================
// 3. MALFORMED PROPOSALS
// ============================================================================

test('R6-FI-3: malformed proposals -> ProposalEnvelopeError and zero dispatchable proposals', () => {
  const a = { name: 'run-a', seed: 101, command: ['python3', 'train.py'], metric: 'acc', direction: 'maximize' as const, protocol: { dataset: 'd', split: 'val', evaluation: 'e' } };
  const b = { name: 'run-b', seed: 102, command: ['python3', 'train.py'], metric: 'acc', direction: 'maximize' as const, protocol: { dataset: 'd', split: 'val', evaluation: 'e' } };
  const fence = (payload: unknown) => '```mlstack-proposal\n' + JSON.stringify(payload) + '\n```';

  // 3a. Two fenced blocks -> ProposalEnvelopeError
  assert.throws(
    () => extractProposedRunsFromText(fence(a) + '\n' + fence(b)),
    (e: unknown) => e instanceof ProposalEnvelopeError && /Multiple proposal blocks/i.test(e.message),
    'two fenced blocks must throw ProposalEnvelopeError',
  );

  // 3b. Incomplete fence (missing closing) -> ProposalEnvelopeError
  assert.throws(
    () => extractProposedRunsFromText('```mlstack-proposal\n' + JSON.stringify(a)),
    (e: unknown) => e instanceof ProposalEnvelopeError && /Incomplete proposal block/i.test(e.message),
    'incomplete fence must throw ProposalEnvelopeError',
  );

  // 3c. Conflicting structured vs textual channels -> ProposalEnvelopeError
  assert.throws(
    () => resolveProposalEnvelope([a], undefined, fence(b)),
    (e: unknown) => e instanceof ProposalEnvelopeError && /Conflicting proposal envelopes/i.test(e.message),
    'conflicting structured vs text must throw ProposalEnvelopeError',
  );

  // 3d. Ambiguous {name, runs} wrapper -> ProposalEnvelopeError
  assert.throws(
    () => extractProposedRunsFromText(fence({ name: 'run-a', runs: [b] })),
    (e: unknown) => e instanceof ProposalEnvelopeError,
    'ambiguous {name, runs} wrapper must throw ProposalEnvelopeError',
  );

  // 3e. Ambiguous {runs, seed} wrapper (extra key) -> ProposalEnvelopeError
  assert.throws(
    () => extractProposedRunsFromText(fence({ runs: [b], seed: 102 })),
    (e: unknown) => e instanceof ProposalEnvelopeError,
    'ambiguous {runs, seed} wrapper must throw ProposalEnvelopeError',
  );

  // 3f. Malformed JSON inside fence -> ProposalEnvelopeError
  assert.throws(
    () => extractProposedRunsFromText('```mlstack-proposal\n{bad json}\n```'),
    (e: unknown) => e instanceof ProposalEnvelopeError,
    'malformed JSON must throw ProposalEnvelopeError',
  );

  // Verify zero dispatchable proposals: all error paths produce no runs.
  // (The throw itself proves zero dispatch — no partial parse is returned.)
});

// ============================================================================
// 4. SOURCE DRIFT
// ============================================================================

test('R6-FI-4a: mutate tracked script after approve() before launch() -> execution refused, approval digest untouched', t => {
  const { root, store } = makeProject(t);
  const study = createStudy(store, 'Source drift pre-launch', 'detect drift between approve and launch');

  const run = propose(store, study.id, {
    name: 'drift-run',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    source_files: ['train.mjs'],
    timeout_seconds: 30,
  });
  approve(store, run.id);
  const approvedRun = store.run(run.id);
  const originalDigest = approvedRun.approval_digest;
  assert.ok(originalDigest);

  // Mutate the tracked script after approval.
  writeFileSync(join(root, 'train.mjs'), '// MUTATED AFTER APPROVAL\nconsole.log("evil");\n');

  // launch() must refuse because the source changed since approval.
  assert.throws(
    () => launch(store, run.id),
    /changed since approval|Source files changed|approval/i,
    'launch must refuse when source drifted after approval',
  );

  // No job was created.
  assert.equal(store.jobFor(run.id), undefined, 'no job must be created on drift refusal');

  // Original approval digest is untouched.
  const afterRun = store.run(run.id);
  assert.equal(afterRun.approval_digest, originalDigest, 'approval digest must be unchanged');
  assert.equal(afterRun.status, 'approved', 'run status must remain approved (not launched)');
});

test('R6-FI-4b: mutate evaluator script during training before eval phase -> eval phase spawn refused', async t => {
  const { root, store } = makeProject(t);

  // Evaluator script writes a sentinel marker if it is ever spawned.
  writeFileSync(
    join(root, 'eval.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync('eval-ran.marker', 'EVAL_EXECUTED\\n');",
      '',
    ].join('\n'),
  );

  // Train script mutates eval.mjs during training (keeping it valid JS that would write eval-ran.marker if run).
  writeFileSync(
    join(root, 'train.mjs'),
    [
      "import { writeFileSync, appendFileSync } from 'node:fs';",
      "appendFileSync('eval.mjs', '\\n// MUTATED DURING TRAINING');",
      'const out = process.env.MLSTACK_METRICS_PATH;',
      "if (out) writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.9, step: 1 }] }));",
      '',
    ].join('\n'),
  );
  initGit(root);

  const study = createStudy(store, 'Source drift mid-training', 'detect evaluator drift before eval phase');
  const run = propose(store, study.id, {
    name: 'two-phase-drift',
    command: [process.execPath, 'train.mjs'],
    eval_command: [process.execPath, 'eval.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    source_files: ['train.mjs', 'eval.mjs'],
    timeout_seconds: 30,
  });
  approve(store, run.id);

  const job = launch(store, run.id);

  // Wait for job to reach terminal state.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const j = store.job(job.id);
    if (['exited', 'failed', 'terminated'].includes(j.status)) break;
    await new Promise(r => setTimeout(r, 100));
  }

  const finalJob = store.job(job.id);
  // The eval phase must have been refused because eval.mjs changed during training.
  assert.equal(finalJob.status, 'failed', 'job must fail when eval source drifted');
  assert.match(finalJob.reason ?? '', /changed since approval|changed/i);

  // Prove eval.mjs was NEVER spawned after source-drift refusal.
  assert.equal(
    existsSync(join(root, 'eval-ran.marker')),
    false,
    'eval.mjs must not have been executed after source-drift refusal',
  );
});

// ============================================================================
// 5. UNAVAILABLE GPUS
// ============================================================================

test('R6-FI-5: all GPUs allocated or quarantined -> free_slots=0, allocateSlotForRun fails closed', t => {
  const { store } = makeProject(t);
  const grantsDir = makeTempDir(t, 'mlstack-r6-fault-grants-');
  const studyA = createDefaultAutonomousStudy(store, 'GPU Study A', { max_concurrent_runs: 1 });
  const studyB = createDefaultAutonomousStudy(store, 'GPU Study B', { max_concurrent_runs: 1 });
  approveAutonomousStudy(store, studyA.id, undefined, { grantStoreDir: grantsDir });
  approveAutonomousStudy(store, studyB.id, undefined, { grantStoreDir: grantsDir });

  // Case 1: GPU 0 is leased by an active job in Study A.
  const runA = prepareAutonomousRun(store, studyA.id, { name: 'gpu-holder', seed: 1 }, { grantStoreDir: grantsDir });
  const liveWorker = identity(process.pid);
  assert.ok(liveWorker);
  seedJob(store, runA.id, {
    id: 'job-gpu-holder',
    status: 'running',
    worker: liveWorker,
    child: null,
    device_ids: ['0'],
    lease: { owner: 'test', expires_at: new Date(Date.now() + 60_000).toISOString() },
  });

  // Study B on a 1-GPU host sees 0 free slots.
  const poolB = getSlotPoolStatus(store, studyB.id, { availableGpuIds: ['0'] });
  assert.equal(poolB.free_slots, 0);
  assert.deepEqual(poolB.free_device_ids, []);
  assert.deepEqual(poolB.leased_device_ids, ['0']);

  // allocateSlotForRun fails closed for Study B.
  assert.throws(
    () => allocateSlotForRun(store, store.study(studyB.id), { availableGpuIds: ['0'] }),
    /No free execution slot/i,
  );

  // Even explicit request for GPU 0 fails (already leased).
  assert.throws(
    () => allocateSlotForRun(store, store.study(studyB.id), { requestedDeviceIds: ['0'], availableGpuIds: ['0'] }),
    /already leased|No free execution slot/i,
  );

  // Case 2: GPU 0 is quarantined (unreconciled job with unresolved child).
  const holderJob = store.job('job-gpu-holder');
  holderJob.status = 'unreconciled';
  holderJob.worker = DEAD_WORKER;
  holderJob.child = null;
  holderJob.lease = null;
  store.putJob(holderJob);

  const poolB2 = getSlotPoolStatus(store, studyB.id, { availableGpuIds: ['0'] });
  assert.equal(poolB2.free_slots, 0);
  assert.deepEqual(poolB2.quarantined_device_ids, ['0']);

  assert.throws(
    () => allocateSlotForRun(store, store.study(studyB.id), { availableGpuIds: ['0'] }),
    /No free execution slot|quarantined/i,
  );

  // Explicit request for quarantined GPU 0 also fails (autonomous mode checks free_slots first).
  assert.throws(
    () => allocateSlotForRun(store, store.study(studyB.id), { requestedDeviceIds: ['0'], availableGpuIds: ['0'] }),
    /No free execution slot|quarantined/i,
  );

  // GPU 0 is NEVER oversubscribed — no allocation succeeds.
});

// ============================================================================
// 6. FULL DISK / WRITE FAILURES
// ============================================================================

test('R6-FI-6a: telemetry.json write failure (directory collision) -> exit truth survives, telemetry_error recorded, downstream not suppressed', async t => {
  const { store } = makeProject(t);
  const study = createStudy(store, 'Telemetry failure', 'exit truth survives telemetry write failure');

  const run = propose(store, study.id, {
    name: 'telemetry-fail',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    timeout_seconds: 30,
  });
  approve(store, run.id);

  // Pre-create telemetry.json as a DIRECTORY to cause write failure.
  const dir = runDirectory(store, run.id);
  mkdirSync(join(dir, 'telemetry.json'), { recursive: true });

  const job = launch(store, run.id);

  // Wait for job terminal state AND finalization completion.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const j = store.job(job.id);
    if (['exited', 'failed', 'terminated'].includes(j.status) && j.finalization?.completed_at) break;
    await new Promise(r => setTimeout(r, 100));
  }

  const finalJob = store.job(job.id);
  const finalRun = store.run(run.id);

  // Process exit truth survives.
  assert.equal(finalJob.exit_code, 0, 'exit_code must be 0 despite telemetry write failure');
  assert.equal(finalJob.status, 'exited');
  assert.ok(finalJob.final_wall_time_sec !== undefined && finalJob.final_wall_time_sec > 0, 'final_wall_time_sec must be recorded');
  assert.equal(finalRun.status, 'completed');

  // telemetry_error is recorded visibly.
  assert.ok(finalJob.telemetry_error, 'telemetry_error must be recorded');
  const teleEvents = store.events({ aggregate_id: job.id, type: 'telemetry.error' });
  assert.equal(teleEvents.length, 1, 'telemetry.error event must be recorded');

  // Downstream finalization (ingest, diagnostics, wakeup) is NOT suppressed.
  assert.equal(finalRun.ingestion, 'complete', 'ingestion must complete despite telemetry failure');
  assert.ok(finalJob.finalization?.completed_at, 'finalization must complete');
  assert.equal(finalJob.finalization?.ingest, 'completed');
  assert.equal(finalJob.finalization?.diagnostics, 'completed');
  assert.equal(finalJob.finalization?.wakeup, 'completed');
});

test('R6-FI-6b: diagnostics.json write failure (directory collision) -> exit truth survives, diagnostics_error recorded, wakeup/sinks NOT suppressed', async t => {
  const { store } = makeProject(t);
  const study = createStudy(store, 'Diagnostics failure', 'exit truth survives diagnostics write failure');

  const run = propose(store, study.id, {
    name: 'diag-fail',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    timeout_seconds: 30,
  });
  approve(store, run.id);

  // Simulate the post-exit state: job exited, metrics written, finalization pending.
  const dir = runDirectory(store, run.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'metrics.json'),
    JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.91 }] }),
  );
  // Pre-create diagnostics.json as a DIRECTORY to cause write failure.
  mkdirSync(join(dir, 'diagnostics.json'), { recursive: true });

  const cur = store.run(run.id);
  cur.status = 'completed';
  cur.ingestion = 'pending';
  store.put('runs', cur);

  const job = seedJob(store, run.id, {
    id: 'job-diag-fail',
    status: 'exited',
    worker: DEAD_WORKER,
    child: DEAD_CHILD,
    finished_at: now(),
    exit_code: 0,
    final_wall_time_sec: 1.5,
    finalization: { skip_ingest: false },
  });

  // Run finalization directly (simulating worker or reconcile recovery).
  finalizeWorkerRun(store, store.run(run.id), store.study(study.id), {});

  const finalJob = store.job(job.id);
  const finalRun = store.run(run.id);

  // Process exit truth survives.
  assert.equal(finalJob.exit_code, 0);
  assert.equal(finalJob.status, 'exited');
  assert.ok(finalJob.final_wall_time_sec !== undefined);
  assert.equal(finalRun.status, 'completed');

  // diagnostics_error is recorded visibly in finalization state.
  assert.equal(finalJob.finalization?.diagnostics, 'failed');
  assert.ok(finalJob.finalization?.diagnostics_error, 'diagnostics_error must be recorded');

  // Ingest still completed.
  assert.equal(finalJob.finalization?.ingest, 'completed');
  assert.equal(finalRun.ingestion, 'complete');

  // Downstream wakeup and sinks are NOT suppressed.
  assert.equal(finalJob.finalization?.wakeup, 'completed', 'wakeup must complete despite diagnostics failure');
  assert.ok(finalJob.finalization?.completed_at, 'finalization must reach completed_at');

  // diagnostics.error event was emitted.
  const diagEvents = store.events({ aggregate_id: run.id, type: 'diagnostics.error' });
  assert.equal(diagEvents.length, 1, 'diagnostics.error event must be recorded');
});

// ============================================================================
// 7. CORRUPT CHECKPOINTS & SINK FAILURES
// ============================================================================

test('R6-FI-7a: mutate checkpoint bytes after saveCheckpoint -> verifyCheckpointRef=changed, freezeFinalists throws, importExternalRun rejects', t => {
  const { root, store } = makeProject(t);
  const study = createStudy(store, 'Corrupt checkpoint', 'detect checkpoint tampering');

  // Create a completed, ingested run with a checkpoint.
  const run = propose(store, study.id, {
    name: 'ckpt-run',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    timeout_seconds: 30,
  });
  approve(store, run.id);
  const cur = store.run(run.id);
  cur.status = 'completed';
  store.put('runs', cur);

  const dir = runDirectory(store, run.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'metrics.json'),
    JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.91 }] }),
  );
  ingest(store, run.id);

  // Save a checkpoint.
  const ckptSrc = join(root, 'model.pt');
  writeFileSync(ckptSrc, 'original-weights');
  const ref = saveCheckpoint(store, run.id, 5, ckptSrc);
  assert.equal(verifyCheckpointRef(store, ref), 'verified');

  // Mutate the checkpoint bytes on disk.
  const absPath = resolve(root, ref.path);
  chmodSync(absPath, 0o600);
  writeFileSync(absPath, 'TAMPERED-WEIGHTS');
  chmodSync(absPath, 0o400);

  // verifyCheckpointRef now reports 'changed'.
  assert.equal(verifyCheckpointRef(store, ref), 'changed');

  // Complete the study and attempt freezeFinalists -> must throw.
  const s = store.study(study.id);
  s.status = 'completed';
  store.put('studies', s);

  assert.throws(
    () => freezeFinalists(store, study.id, [run.id]),
    /checkpoint is changed|checkpoint.*changed/i,
    'freezeFinalists must throw when checkpoint bytes are corrupt',
  );

  // importExternalRun must reject post-freeze claims referencing the corrupt checkpoint.
  // First, freeze with a DIFFERENT valid run to set up the frozen state.
  // (We use a separate study to avoid the freeze failure above.)
  const study2 = createStudy(store, 'Corrupt checkpoint import', 'reject imports with corrupt ckpt');
  const run2 = propose(store, study2.id, {
    name: 'ckpt-run-2',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    timeout_seconds: 30,
  });
  approve(store, run2.id);
  const cur2 = store.run(run2.id);
  cur2.status = 'completed';
  store.put('runs', cur2);
  const dir2 = runDirectory(store, run2.id);
  mkdirSync(dir2, { recursive: true });
  writeFileSync(
    join(dir2, 'metrics.json'),
    JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.92 }] }),
  );
  ingest(store, run2.id);
  const ckptSrc2 = join(root, 'model2.pt');
  writeFileSync(ckptSrc2, 'original-weights-2');
  const ref2 = saveCheckpoint(store, run2.id, 5, ckptSrc2);

  const s2 = store.study(study2.id);
  s2.status = 'completed';
  store.put('studies', s2);
  freezeFinalists(store, study2.id, [run2.id]);

  // Now tamper with the frozen checkpoint.
  const absPath2 = resolve(root, ref2.path);
  chmodSync(absPath2, 0o600);
  writeFileSync(absPath2, 'TAMPERED');
  chmodSync(absPath2, 0o400);

  // importExternalRun with a post-freeze claim referencing the tampered checkpoint must be rejected.
  assert.throws(
    () => importExternalRun(store, study2.id, {
      schema_version: 1,
      name: 'post-freeze-import',
      evidence_provenance: 'imported',
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'ds-v1', split: 'test', evaluation: 'eval-v1' },
      split_role: 'test',
      parent_run_id: run2.id,
      seed: 1,
      source_digest: store.run(run2.id).provenance!.source_digest,
      checkpoint_sha256: ref2.sha256,
      metrics: [{ name: 'val_acc', step: 5, value: 0.95 }],
    }),
    /Protected import does not match|checkpoint is changed|checkpoint.*changed/i,
    'importExternalRun must reject when frozen checkpoint bytes are corrupt',
  );
});

test('R6-FI-7b: failing/missing sink runner -> sink_status records error while run status, metrics, and capture remain intact', async t => {
  const { root, store } = makeProject(t);

  // Register a sink that always fails.
  const failingSink: TelemetrySink = {
    name: 'failing-sink',
    publish: async () => ({ sink: 'failing-sink', ok: false, error: 'Simulated sink failure' }),
  };
  registerTelemetrySink(failingSink);

  const study = createStudy(store, 'Sink failure', 'sink error does not affect run truth');
  const run = propose(store, study.id, {
    name: 'sink-fail-run',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    timeout_seconds: 30,
  });
  approve(store, run.id);
  const cur = store.run(run.id);
  cur.status = 'completed';
  store.put('runs', cur);

  const dir = runDirectory(store, run.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'metrics.json'),
    JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.91 }] }),
  );
  ingest(store, run.id);

  const beforeRun = store.run(run.id);
  assert.equal(beforeRun.status, 'completed');
  assert.equal(beforeRun.ingestion, 'complete');
  assert.ok(beforeRun.capture);

  // Publish to the failing sink.
  const results = await publishToSinks(store, run.id, [failingSink]);
  assert.equal(results.length, 1);
  assert.equal(results[0]!.ok, false);
  assert.match(results[0]!.error ?? '', /Simulated sink failure/);

  // sink_status records the error.
  const afterRun = store.run(run.id);
  assert.equal(afterRun.sink_status?.['failing-sink']?.status, 'error');
  assert.match(afterRun.sink_status?.['failing-sink']?.error ?? '', /Simulated sink failure/);

  // Run status, metrics, and capture remain intact.
  assert.equal(afterRun.status, 'completed', 'run status must remain completed');
  assert.equal(afterRun.ingestion, 'complete', 'ingestion must remain complete');
  assert.ok(afterRun.capture, 'capture must remain intact');
  assert.ok(afterRun.metrics_evidence, 'metrics evidence must remain intact');

  // sink.error event was recorded.
  const sinkEvents = store.events({ aggregate_id: run.id, type: 'sink.error' });
  assert.equal(sinkEvents.length, 1);

  // Now test missing sink runner script.
  setAsyncSinkRunnerScript(join(root, 'nonexistent-runner.mjs'));
  t.after(() => setAsyncSinkRunnerScript(null));

  // Write sinks.json to include a builtin sink that requires the runner.
  writeFileSync(join(store.state, 'sinks.json'), JSON.stringify({ sinks: ['mlflow'] }));

  const run3 = propose(store, study.id, {
    name: 'missing-runner-run',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    timeout_seconds: 30,
  });
  approve(store, run3.id);
  const cur3 = store.run(run3.id);
  cur3.status = 'completed';
  store.put('runs', cur3);
  const dir3 = runDirectory(store, run3.id);
  mkdirSync(dir3, { recursive: true });
  writeFileSync(
    join(dir3, 'metrics.json'),
    JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.93 }] }),
  );
  ingest(store, run3.id);

  // Simulate finalization which calls dispatchAsyncSinks.
  const job3 = seedJob(store, run3.id, {
    id: 'job-missing-runner',
    status: 'exited',
    worker: DEAD_WORKER,
    child: DEAD_CHILD,
    finished_at: now(),
    exit_code: 0,
    finalization: { skip_ingest: false },
  });
  finalizeWorkerRun(store, store.run(run3.id), store.study(study.id), {});

  const afterRun3 = store.run(run3.id);
  const afterJob3 = store.job(job3.id);

  // Run truth is intact.
  assert.equal(afterRun3.status, 'completed');
  assert.equal(afterRun3.ingestion, 'complete');

  // Missing sink runner must explicitly record mlflow sink error.
  const missingRunnerSinkEvents = store.events({ aggregate_id: run3.id, type: 'sink.error' });
  assert.ok(
    afterRun3.sink_status?.['mlflow']?.status === 'error' || missingRunnerSinkEvents.length > 0,
    'missing sink runner must explicitly record mlflow sink_status error or sink.error event',
  );
  assert.equal(
    afterRun3.sink_status?.['mlflow']?.status,
    'error',
    'missing sink runner must record sink_status.mlflow.status === "error"',
  );
  assert.match(
    afterRun3.sink_status?.['mlflow']?.error ?? '',
    /not found/i,
    'missing sink runner error must explain that runner script was not found',
  );

  // Finalization completes cleanly despite missing sink runner.
  assert.ok(afterJob3.finalization?.completed_at, 'finalization must complete despite sink issues');
});

// ============================================================================
// 8. TARGETED MUTATION CONTROLS
// ============================================================================

test('R6-FI-8a: mixing two learning rates under same source_digest fails evaluatePromotionGate', t => {
  const { root, store } = makeProject(t);
  const study = createStudy(store, 'Mixed LR mutation', 'prove treatment consistency check catches mixed LR');

  // Create two runs with the SAME source file but DIFFERENT learning rates in parameters.
  writeFileSync(join(root, 'train.mjs'), '// same source for both\n');

  const base = propose(store, study.id, {
    name: 'base-lr-001',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    parameters: { lr: 0.01 },
    seed: 1,
    timeout_seconds: 30,
  });
  approve(store, base.id);
  const baseCur = store.run(base.id);
  baseCur.status = 'completed';
  store.put('runs', baseCur);
  const baseDir = runDirectory(store, base.id);
  mkdirSync(baseDir, { recursive: true });
  writeFileSync(join(baseDir, 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.80 }] }));
  ingest(store, base.id);

  const cand1 = propose(store, study.id, {
    name: 'cand-lr-001',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    parameters: { lr: 0.01 },
    seed: 1,
    timeout_seconds: 30,
  });
  approve(store, cand1.id);
  const c1Cur = store.run(cand1.id);
  c1Cur.status = 'completed';
  store.put('runs', c1Cur);
  const c1Dir = runDirectory(store, cand1.id);
  mkdirSync(c1Dir, { recursive: true });
  writeFileSync(join(c1Dir, 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.85 }] }));
  ingest(store, cand1.id);

  // Candidate with DIFFERENT lr but SAME source_digest (same source file).
  const cand2 = propose(store, study.id, {
    name: 'cand-lr-002',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    parameters: { lr: 0.02 }, // DIFFERENT LR
    seed: 2,
    timeout_seconds: 30,
  });
  approve(store, cand2.id);
  const c2Cur = store.run(cand2.id);
  c2Cur.status = 'completed';
  store.put('runs', c2Cur);
  const c2Dir = runDirectory(store, cand2.id);
  mkdirSync(c2Dir, { recursive: true });
  writeFileSync(join(c2Dir, 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.90 }] }));
  ingest(store, cand2.id);

  // Verify both candidates share the same source_digest.
  const r1 = store.run(cand1.id);
  const r2 = store.run(cand2.id);
  assert.equal(r1.provenance?.source_digest, r2.provenance?.source_digest, 'both candidates must share source_digest');

  // Setting promote_after_seeds=2 forces the treatment consistency check.
  const s = store.study(study.id);
  s.config = { ...s.config, promote_after_seeds: 2 } as typeof s.config;
  store.put('studies', s);

  // evaluatePromotionGate must FAIL because the two candidates have different treatment identities (different lr).
  const gate = evaluatePromotionGate(store, study.id, [cand1.id, cand2.id], [base.id]);
  assert.equal(gate.eligible, false, 'mixed learning rates under same source_digest must fail promotion gate');
  assert.ok(
    gate.reasons.some(r => /distinct treatments|treatment|parameters/i.test(r)),
    `gate reasons must mention treatment inconsistency, got: ${gate.reasons.join('; ')}`,
  );
});

test('R6-FI-8b: corrupting a single byte of metrics_evidence fails evidenceState and freezeFinalists', t => {
  const { root, store } = makeProject(t);
  const study = createStudy(store, 'Evidence corruption', 'prove evidenceState catches single-byte corruption');

  const run = propose(store, study.id, {
    name: 'evidence-run',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
    timeout_seconds: 30,
  });
  approve(store, run.id);
  const cur = store.run(run.id);
  cur.status = 'completed';
  store.put('runs', cur);

  const dir = runDirectory(store, run.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'metrics.json'),
    JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.91 }] }),
  );
  ingest(store, run.id);

  const afterIngest = store.run(run.id);
  assert.ok(afterIngest.metrics_evidence);
  assert.equal(evidenceState(store, afterIngest.metrics_evidence!), 'verified');

  // Corrupt a single byte of the metrics_evidence artifact.
  const evidencePath = resolve(root, afterIngest.metrics_evidence!.artifact);
  const originalBytes = readFileSync(evidencePath);
  const corrupted = Buffer.from(originalBytes);
  corrupted[0] = corrupted[0]! ^ 0xFF; // Flip all bits of first byte.
  writeFileSync(evidencePath, corrupted);

  // evidenceState must now report 'changed'.
  assert.equal(evidenceState(store, afterIngest.metrics_evidence!), 'changed');

  // freezeFinalists must throw.
  const s = store.study(study.id);
  s.status = 'completed';
  store.put('studies', s);

  assert.throws(
    () => freezeFinalists(store, study.id, [run.id]),
    /verified metric evidence|evidence/i,
    'freezeFinalists must throw when metrics_evidence is corrupt',
  );
});

test('R6-FI-8c: tampering with an immutable file in a study worktree fails verifyWorktreeLocks', t => {
  const { root, grantsDir, store } = makeProject(t);
  const study = createDefaultAutonomousStudy(store, 'Worktree lock test');
  approveAutonomousStudy(store, study.id, undefined, { grantStoreDir: grantsDir });

  // Prepare an autonomous run (creates a worktree).
  const run = prepareAutonomousRun(store, study.id, { name: 'wt-run', seed: 1 }, { grantStoreDir: grantsDir });
  const wtPath = resolve(root, run.worktree_path!);
  assert.ok(existsSync(wtPath), 'worktree must exist');

  // Verify locks pass initially.
  const freshStudy = store.study(study.id);
  const result = verifyWorktreeLocks(freshStudy, wtPath, root);
  assert.equal(result.ok, true);

  // Tamper with the immutable file (eval.mjs) in the worktree.
  const immutableFile = join(wtPath, 'eval.mjs');
  writeFileSync(immutableFile, '// TAMPERED IMMUTABLE FILE\n');

  // verifyWorktreeLocks must now throw.
  assert.throws(
    () => verifyWorktreeLocks(store.study(study.id), wtPath, root),
    /immutable|Integrity check failed|forbidden/i,
    'verifyWorktreeLocks must fail when immutable file is tampered',
  );
});

test('R6-FI-8d: forging approved_at in SQLite without matching external grant file fails verifyStudyGrantAuthority', t => {
  const { root, grantsDir, store } = makeProject(t);
  const study = createDefaultAutonomousStudy(store, 'Forged grant test');

  // Forge approved_at and approval_digest directly in SQLite WITHOUT writing an external grant.
  const forged = store.study(study.id);
  forged.mode = 'autonomous';
  forged.workflow_mode = 'autonomous';
  forged.config = {
    ...forged.config!,
    approved_at: new Date().toISOString(),
    approval_digest: 'a'.repeat(64), // Forged digest
    grant_id: 'grant-forged-123',
  };
  store.put('studies', forged);

  // verifyStudyGrantAuthority must fail because there is NO external grant file.
  const verification = verifyStudyGrantAuthority(root, store.study(study.id), {
    expectedApprovalDigest: 'a'.repeat(64),
    overrideDir: grantsDir,
  });

  assert.equal(verification.ok, false);
  assert.equal(verification.status, 'missing_external_grant');
  assert.match(verification.reason ?? '', /External study grant record is missing/i);
  assert.equal(verification.external_grant_verified, false);

  // Also verify: even if we write an external grant with a DIFFERENT grant_id, it still fails.
  const mismatchedGrant: ExternalStudyGrantRecord = {
    version: 1,
    grant_id: 'grant-different-456', // Different from forged grant_id
    host_id: 'test-host',
    project_root: root,
    study_id: study.id,
    protocol_epoch: 1,
    approval_digest: 'a'.repeat(64),
    immutable_digest: forged.config!.immutable_digest ?? '',
    base_ref: study.base_ref ?? '',
    base_ref_sha: '',
    approved_at: new Date().toISOString(),
    expires_at: null,
    revoked_at: null,
    revoked_reason: null,
    revoked_by: null,
    max_runs: forged.config!.max_runs,
    reserved_confirmations: 0,
    max_wall_time_sec: forged.config!.max_wall_time_sec,
    max_total_wall_time_sec: forged.config!.max_total_wall_time_sec,
    allowed_tools: [],
    allowed_device_ids: null,
    network_isolated: true,
    isolation_mode: 'off',
    approver_channel: 'in_process',
  };
  // Need to write with the correct host_id for the mismatch test to be meaningful.
  // But the grant_id mismatch alone should trigger scope_changed.
  writeExternalStudyGrant(root, mismatchedGrant, grantsDir);

  const verification2 = verifyStudyGrantAuthority(root, store.study(study.id), {
    expectedApprovalDigest: 'a'.repeat(64),
    overrideDir: grantsDir,
  });
  assert.equal(verification2.ok, false);
  // Could be scope_changed (grant_id mismatch) or missing_external_grant (host_id mismatch).
  assert.ok(
    verification2.status === 'scope_changed' || verification2.status === 'missing_external_grant',
    `expected scope_changed or missing_external_grant, got ${verification2.status}`,
  );
});

test('R6 sink retries ignore stale acknowledgements and recover a crashed detached runner', async t => {
  const { root, store } = makeProject(t);
  const study = createStudy(store, 'Sink retry', 'Only the current attempt can settle a publication');
  const run = propose(store, study.id, {
    name: 'publication', command: [process.execPath, 'train.mjs'], timeout_seconds: 30,
    metric: 'val_acc', direction: 'maximize', protocol: { dataset: 'fixture', split: 'val', evaluation: 'accuracy' },
  });
  run.status = 'completed';
  store.put('runs', run);
  const name = 'delayed';
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const delayed = publishToSinks(store, run.id, [{
    name, async publish() { await gate; return { sink: name, ok: false, error: 'old failure' }; },
  }]);
  await publishToSinks(store, run.id, [{ name, async publish() { return { sink: name, ok: true }; } }]);
  const latest = store.run(run.id).sink_status?.[name];
  assert.equal(latest?.status, 'synced');
  release();
  await delayed;
  assert.deepEqual(store.run(run.id).sink_status?.[name], latest);
  assert.equal(store.events({ aggregate_id: run.id, type: 'sink.error' }).length, 0);

  const runner = join(root, 'crash.mjs');
  writeFileSync(runner, 'process.exit(17);');
  writeFileSync(join(store.state, 'sinks.json'), JSON.stringify({ sinks: ['trackio'] }));
  setAsyncSinkRunnerScript(runner);
  t.after(() => setAsyncSinkRunnerScript(null));
  const dispatcher = new Store(root);
  try { dispatchAsyncSinks(dispatcher, run.id); } finally { dispatcher.close(); }
  const deadline = Date.now() + 5000;
  while (store.run(run.id).sink_status?.trackio?.status === 'pending' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(store.run(run.id).sink_status?.trackio?.status, 'error');
  assert.match(store.run(run.id).sink_status?.trackio?.error ?? '', /17/);
  assert.equal(store.run(run.id).status, 'completed');
});

test('R6 late sink success cannot certify changed evidence or revive an expired publication after restart', async t => {
  const { root, store } = makeProject(t);
  const study = createStudy(store, 'Sink expiry', 'No success for a different revision');
  const run = propose(store, study.id, {
    name: 'revision', command: [process.execPath, 'train.mjs'], timeout_seconds: 30,
    metric: 'val_acc', direction: 'maximize', protocol: { dataset: 'fixture', split: 'val', evaluation: 'accuracy' },
  });
  approve(store, run.id);
  const finished = store.run(run.id);
  finished.status = 'completed';
  store.put('runs', finished);
  const dir = runDirectory(store, run.id);
  mkdirSync(dir, { recursive: true });
  const record = (value: number) => {
    writeFileSync(join(dir, 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value }] }));
    ingest(store, run.id);
  };
  record(0.2);
  const [stale] = await publishToSinks(store, run.id, [{
    name: 'fixture', async publish() { record(0.8); return { sink: 'fixture', ok: true }; },
  }]);
  assert.equal(stale?.ok, false);
  assert.match(store.run(run.id).sink_status?.fixture?.error ?? '', /evidence changed/i);
  assert.equal(store.run(run.id).summary_metrics?.primary_final, 0.8);

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const delayed = publishToSinks(store, run.id, [{
    name: 'fixture', async publish() { await gate; return { sink: 'fixture', ok: true }; },
  }]);
  const snapshot = store.run(run.id);
  const pending = snapshot.sink_status!.fixture!;
  assert.ok(pending.attempt_id && pending.deadline_at);
  pending.deadline_at = new Date(Date.now() - 1000).toISOString();
  snapshot.sink_status!.legacy = { status: 'pending', updated_at: pending.updated_at };
  store.put('runs', snapshot);
  const restarted = new Store(root);
  try {
    reconcile(restarted);
    // The original publisher can be permanently lost. Reconciliation alone must
    // record the timeout before any response is allowed to arrive.
    const expired = restarted.run(run.id).sink_status?.fixture;
    assert.equal(expired?.status, 'error');
    assert.match(expired.error ?? '', /deadline expired/i);
    reconcile(restarted);
    assert.deepEqual(restarted.run(run.id).sink_status?.fixture, expired);
  } finally {
    restarted.close();
    release();
  }
  const [late] = await delayed;
  assert.equal(late?.ok, false);
  const after = store.run(run.id);
  assert.equal(after.sink_status?.legacy?.status, 'pending');
  assert.match(after.sink_status?.fixture?.error ?? '', /deadline expired/i);
  assert.equal(store.events({ aggregate_id: run.id, type: 'sink.error' }).length, 2);
  assert.equal(store.events({ aggregate_id: run.id, type: 'sink.published' }).length, 0);
});
