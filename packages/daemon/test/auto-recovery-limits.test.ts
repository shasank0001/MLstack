import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  acquireStudyControllerLease,
  adoptBaselineRun,
  approveAutonomousStudy,
  createAutonomousStudy,
  ingest,
  prepareAutonomousRun,
  releaseStudyControllerLease,
  runDirectory,
  Store,
} from '@mlstack/engine';
import { beginAttempt, readStudyAttempt, saveAttempt, type AgentAdapter } from '@mlstack/autonomy';
import { attemptCheckpoint, createDaemonServer } from '@mlstack/daemon';

test('Auto Mode recovery preserves search_strategy and max_stagnation, rejects overrides, and respects disabled strategy in status', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-rec-limits-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'mlstack-rec-limits-state-'));
  const prevState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateDir;
  t.after(() => {
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(stateDir, { recursive: true, force: true });
  });

  writeFileSync(join(dir, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(dir, 'train.mjs'), 'console.log("ok");\n');
  writeFileSync(join(dir, 'eval.mjs'), 'console.log("eval");\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@mlstack.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

  const store = new Store(dir);
  const study = createAutonomousStudy(store, {
    title: 'Recovery strategy preservation',
    hypothesis: 'Preserve search_strategy and max_stagnation across recovery',
    command_template: [process.execPath, 'train.mjs'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synth', split: 'val', evaluation: 'loss' },
    mutable_paths: ['train.mjs'],
    immutable_paths: ['eval.mjs'],
    max_runs: 10,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 3600,
    max_concurrent_runs: 1,
    sandbox: { mode: 'off' },
  });
  approveAutonomousStudy(store, study.id);

  // Seed baseline + 2 stagnant runs so stagnation_count == 2
  let baseRunId = '';
  for (const [name, seed, loss] of [
    ['base', 1, 0.5],
    ['reg1', 2, 0.6],
    ['reg2', 3, 0.7],
  ] as const) {
    const run = prepareAutonomousRun(store, study.id, { name, seed });
    const rdir = runDirectory(store, run.id);
    mkdirSync(rdir, { recursive: true });
    writeFileSync(join(rdir, 'metrics.jsonl'), JSON.stringify({ name: 'val_loss', value: loss, step: 1 }) + '\n');
    run.status = 'completed';
    store.put('runs', run);
    ingest(store, run.id);
    if (!baseRunId) baseRunId = run.id;
  }
  adoptBaselineRun(store, study.id, baseRunId);
  approveAutonomousStudy(store, study.id);
  store.close();

  let adapterCalls = 0;
  const spyAdapter: AgentAdapter = {
    name: 'spy-rec-limits',
    async runTurn() {
      adapterCalls += 1;
      return { summary: 'should stop on stagnation', status: 'completed', transcriptRef: null };
    },
  };

  const adminToken = 'desktop-admin-secret-recovery-1234';
  const daemon = await createDaemonServer({
    projectRoot: dir,
    host: '127.0.0.1',
    port: 0,
    adminToken,
    browserLocal: true,
    publishRuntimeFile: false,
    mockAcp: true,
    adapter: spyAdapter,
  });
  let daemonClosed = false;
  t.after(async () => { if (!daemonClosed) await daemon.close(); });

  const headers = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

  // Start an attempt with search_strategy: 'none' and max_stagnation: 2 -> should stop immediately on stagnation with 0 model calls
  const startRes = await fetch(`${daemon.url}/api/studies/${encodeURIComponent(study.id)}/auto-mode/start`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      max_turns: 5,
      max_transient_retries: 1,
      turn_timeout_sec: 90,
      wait_on_pause: false,
      search_strategy: 'none',
      max_stagnation: 2,
    }),
  });
  const startText = await startRes.text();
  assert.equal(startRes.status, 200, startText);
  const startBody = JSON.parse(startText) as { auto_mode: { search_strategy: string; max_stagnation: number } };
  assert.equal(startBody.auto_mode.search_strategy, 'disabled');
  assert.equal(startBody.auto_mode.max_stagnation, 2);

  // Wait for coordinator loop to finish
  let stopped = false;
  for (let i = 0; i < 40; i++) {
    const st = (await (await fetch(`${daemon.url}/api/studies/${encodeURIComponent(study.id)}/auto-mode`, { headers })).json()) as {
      auto_mode: { stagnation_count: number; loop_active: boolean; last_stopped_reason: string | null; search_guidance?: { pareto_frontier: unknown[] }; search_strategy?: string };
    };
    if (!st.auto_mode.loop_active) {
      assert.equal(st.auto_mode.last_stopped_reason, 'stagnation_limit_reached');
      assert.equal(st.auto_mode.search_strategy, 'disabled');
      assert.deepEqual(st.auto_mode.search_guidance?.pareto_frontier, []);
      assert.equal(st.auto_mode.stagnation_count, 2);
      stopped = true;
      break;
    }
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(stopped, 'coordinator should reach its stagnation limit');
  const status = await (await fetch(`${daemon.url}/api/status?study=${encodeURIComponent(study.id)}`, { headers })).json() as {
    auto_mode: Record<string, { stagnation_count: number }>;
  };
  assert.equal(status.auto_mode[study.id]?.stagnation_count, 2);
  assert.equal(adapterCalls, 0);

  // Record projectId, stop daemon1 cleanly (simulating restart), then seed an interrupted waiting attempt + private binding
  const regRes = (await (await fetch(`${daemon.url}/api/projects`, { headers })).json()) as {
    projects: Array<{ id: string }>;
  };
  const projectId = regRes.projects[0]!.id;
  daemonClosed = true;
  await daemon.close();

  const store2 = new Store(dir);
  const lease = acquireStudyControllerLease(store2, study.id, { controllerId: 'test-c', actor: 'test', ttlMs: 30_000 });
  const interrupted = beginAttempt(
    store2,
    study.id,
    { provider: JSON.stringify(['mock', 'spy-rec-limits']), model: null, effort: null },
    5,
    1,
  );
  saveAttempt(store2, { ...interrupted, phase: 'waiting' }, lease.lease_token, Date.now());
  releaseStudyControllerLease(store2, study.id, 'test-c', lease.lease_token, Date.now());
  const savedAttempt = readStudyAttempt(store2, study.id)!;
  store2.close();

  const db = new DatabaseSync(join(stateDir, 'mlstack', 'workbench.sqlite'));
  db.prepare(
    `INSERT OR REPLACE INTO study_recovery_config (project_id, study_id, attempt_id, provider, model, effort, limits_v1)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    projectId,
    study.id,
    savedAttempt.attempt_id,
    'mock',
    null,
    null,
    JSON.stringify({
      turn_limit: savedAttempt.turn_limit,
      retry_limit: savedAttempt.retry_limit,
      turn_timeout_sec: 90,
      wait_on_pause: false,
      search_strategy: 'none',
      max_stagnation: 2,
      checkpoint: attemptCheckpoint(savedAttempt),
    }),
  );
  db.close();

  const daemon2 = await createDaemonServer({
    projectRoot: dir,
    host: '127.0.0.1',
    port: 0,
    adminToken,
    browserLocal: true,
    publishRuntimeFile: false,
    mockAcp: true,
    adapter: spyAdapter,
  });
  t.after(() => daemon2.close());

  // Status recovery review must expose search_strategy and max_stagnation in review details
  const statusJson = (await (await fetch(`${daemon2.url}/api/status?study=${encodeURIComponent(study.id)}`, { headers })).json()) as {
    auto_mode?: Record<string, {
      recovery_summary?: {
        review?: { revision: string; search_strategy?: string; max_stagnation?: number | null };
      };
    }>;
  };
  const review = statusJson.auto_mode?.[study.id]?.recovery_summary?.review;
  assert.ok(review, `Expected Desktop recovery review, got: ${JSON.stringify(statusJson.auto_mode?.[study.id])}`);
  assert.equal(review.search_strategy, 'none');
  assert.equal(review.max_stagnation, 2);

  for (const expected_prior_attempt_id of [null, 'older-attempt', 42]) {
    const stale = await fetch(`${daemon2.url}/api/studies/${encodeURIComponent(study.id)}/auto-mode/start`, {
      method: 'POST', headers, body: JSON.stringify({ expected_prior_attempt_id }),
    });
    assert.equal(stale.status, expected_prior_attempt_id === 42 ? 400 : 409);
  }

  // Conflicting overrides during recovery must return 409
  const badStrat = await fetch(`${daemon2.url}/api/studies/${encodeURIComponent(study.id)}/auto-mode/start`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      recover_attempt_id: savedAttempt.attempt_id,
      expected_recovery_revision: review.revision,
      search_strategy: 'default',
    }),
  });
  assert.equal(badStrat.status, 409);

  const badStag = await fetch(`${daemon2.url}/api/studies/${encodeURIComponent(study.id)}/auto-mode/start`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      recover_attempt_id: savedAttempt.attempt_id,
      expected_recovery_revision: review.revision,
      max_stagnation: 12,
    }),
  });
  assert.equal(badStag.status, 409);

  // Recovering with reviewed revision preserves search_strategy='none' and max_stagnation=2
  const okRec = await fetch(`${daemon2.url}/api/studies/${encodeURIComponent(study.id)}/auto-mode/start`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      recover_attempt_id: savedAttempt.attempt_id,
      expected_recovery_revision: review.revision,
    }),
  });
  const okRecText = await okRec.text();
  assert.equal(okRec.status, 200, okRecText);
  const okRecBody = JSON.parse(okRecText) as { auto_mode: { search_strategy: string; max_stagnation: number } };
  assert.equal(okRecBody.auto_mode.search_strategy, 'disabled');
  assert.equal(okRecBody.auto_mode.max_stagnation, 2);

  for (let i = 0; i < 40; i++) {
    const st = (await (await fetch(`${daemon2.url}/api/studies/${encodeURIComponent(study.id)}/auto-mode`, { headers })).json()) as {
      auto_mode: { loop_active: boolean; last_stopped_reason: string | null };
    };
    if (!st.auto_mode.loop_active) {
      assert.equal(st.auto_mode.last_stopped_reason, 'stagnation_limit_reached');
      break;
    }
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(adapterCalls, 0);
});
