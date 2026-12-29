import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  approve,
  approveAutonomousStudy,
  approveWithConfirmation,
  createAutonomousStudy,
  createStudy,
  importExternalRun,
  launch,
  pauseStudy,
  prepareAutonomousRun,
  propose,
  runDirectory,
  stopStudy,
  studyBudgetUsage,
  Store,
  type Job,
  type Run,
} from '@mlstack/engine';
import {
  ApprovalBindingStore,
  AutoModeController,
  createDaemonServer,
  type LaunchRunApprovalReviewBinding,
} from '@mlstack/daemon';

process.env.MLSTACK_PYTHON = '/nonexistent/mlstack-test-python';
process.env.MLSTACK_GPU_IDS = 'none';

interface PreparedLaunchResponse {
  approval_id: string;
  created_at: string;
  expires_at: string;
  binding: LaunchRunApprovalReviewBinding;
  prompt: string;
}

interface CommitLaunchResponse {
  launched: boolean;
  already_launched: boolean;
  duplicate: boolean;
  project_id: string;
  study_id: string;
  run_id: string;
  job_id: string;
  approval_digest: string;
  source_digest: string;
  job: { id: string; run_id: string; status: string };
}

function withIsolatedState(t: { after: (fn: () => void | Promise<void>) => void }): {
  dir: string;
  onCleanup: (fn: () => void | Promise<void>) => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-launch-appr-'));
  const prevState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, 'xdg-state');
  const cleanups: Array<() => void | Promise<void>> = [];
  const onCleanup = (fn: () => void | Promise<void>) => {
    cleanups.push(fn);
  };
  t.after(async () => {
    let firstError: unknown;
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        await cleanups[i]!();
      } catch (err) {
        if (firstError === undefined) firstError = err;
      }
    }
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (err) {
      if (firstError === undefined) firstError = err;
    }
    if (firstError !== undefined) throw firstError;
  });
  return { dir, onCleanup };
}

function initFixtureRepo(dir: string, name = 'repo'): string {
  const repo = join(dir, name);
  execFileSync('mkdir', ['-p', repo]);
  writeFileSync(join(repo, '.gitignore'), '.mlstack/\nlaunches*.txt\n');
  writeFileSync(
    join(repo, 'train.js'),
    [
      "const fs = require('node:fs');",
      "const marker = process.argv[2] || 'launches.txt';",
      "fs.appendFileSync(marker, 'once\\n');",
      'const doc = { schema_version: 1, metrics: [{ name: "val_acc", value: 0.875, step: 1 }] };',
      'if (process.env.MLSTACK_METRICS_PATH) fs.writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify(doc));',
      "console.log('fixture run complete');",
      '',
    ].join('\n'),
  );
  writeFileSync(join(repo, 'eval.py'), 'FIXED = 1\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Launch Test'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'launch@local'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
  return repo;
}

function makeFixtureSpec(name: string, markerFile = 'launches.txt', extra: Record<string, unknown> = {}) {
  return {
    name,
    command: [process.execPath, 'train.js', markerFile],
    metric: 'val_acc',
    direction: 'maximize' as const,
    protocol: { dataset: 'synthetic-v1', split: 'val', evaluation: 'accuracy' },
    timeout_seconds: 30,
    seed: 7,
    ...extra,
  };
}

async function waitForSettledRun(repo: string, runId: string, timeoutMs = 15_000): Promise<{ run: Run; job: Job | undefined }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const store = new Store(repo, { readOnly: true });
    try {
      const run = store.run(runId);
      const job = store.jobFor(runId);
      const jobDone = !job || ['exited', 'failed', 'terminated', 'unreconciled'].includes(job.status);
      if (run.status !== 'active' && run.ingestion !== 'pending' && jobDone) {
        return { run, job };
      }
    } finally {
      store.close();
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for run ${runId} to settle`);
}

function commitBodyFromPrepared(prepared: PreparedLaunchResponse, overrides: Record<string, unknown> = {}) {
  return {
    confirmed: true,
    approval_id: prepared.approval_id,
    project_id: prepared.binding.project_id,
    study_id: prepared.binding.study_id,
    run_id: prepared.binding.run_id,
    approval_digest: prepared.binding.approval_digest,
    source_digest: prepared.binding.source_digest,
    ...overrides,
  };
}

test('interactive run launch enforces desktop-admin approve scope ONLY across scoped and unscoped routes', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initFixtureRepo(dir);
  const staticDir = join(dir, 'static');
  execFileSync('mkdir', ['-p', staticDir]);
  writeFileSync(join(staticDir, 'index.html'), '<html><head><title>Test</title></head><body>ok</body></html>');

  const store = new Store(repo);
  const study = createStudy(store, 'Interactive Scope Study', 'Verify desktop-admin approve-only access');
  const run = propose(store, study.id, makeFixtureSpec('scope-run', 'launches-scope.txt'));
  store.close();

  const adminToken = randomBytes(32).toString('hex');
  const handle = await createDaemonServer({
    projectRoot: repo,
    port: 0,
    mockAcp: true,
    adminToken,
    browserLocal: true,
    staticDir,
  });
  onCleanup(() => handle.close());

  const html = await (await fetch(`${handle.url}/`)).text();
  const browserToken = html.match(/name="mlstack-session-token" content="([^"]+)"/)?.[1];
  assert.ok(browserToken, 'expected browser-local token in HTML');
  const remote = handle.issueRemoteMonitorToken();

  const regRes = await fetch(`${handle.url}/api/projects`, {
    headers: { 'X-MLStack-Token': adminToken },
  });
  assert.equal(regRes.status, 200);
  const { launch: projectId } = (await regRes.json()) as { launch: string };

  const unauthorizedCallers: Array<{ label: string; headers: Record<string, string> }> = [
    { label: 'anonymous', headers: {} },
    {
      label: 'browser-local',
      headers: {
        'X-MLStack-Token': browserToken,
        Origin: handle.url,
        'Sec-Fetch-Site': 'same-origin',
      },
    },
    { label: 'remote-monitor', headers: { 'X-MLStack-Token': remote.token } },
    { label: 'coordinator', headers: { 'X-MLStack-Token': handle.coordinatorToken } },
  ];

  for (const prefix of ['/api', `/api/projects/${projectId}`]) {
    for (const caller of unauthorizedCallers) {
      const prepRes = await fetch(`${handle.url}${prefix}/runs/${run.id}/launch/prepare`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-MLStack-Client': 'tab-auth', ...caller.headers },
        body: JSON.stringify({ study_id: study.id, project_id: projectId }),
      });
      assert.equal(prepRes.status, 403, `${caller.label} MUST receive 403 on ${prefix}/runs/:id/launch/prepare`);

      const launchRes = await fetch(`${handle.url}${prefix}/runs/${run.id}/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-MLStack-Client': 'tab-auth', ...caller.headers },
        body: JSON.stringify({
          confirmed: true,
          approval_id: 'appr-forged',
          project_id: projectId,
          study_id: study.id,
          run_id: run.id,
          approval_digest: '0'.repeat(64),
          source_digest: '0'.repeat(64),
        }),
      });
      assert.equal(launchRes.status, 403, `${caller.label} MUST receive 403 on ${prefix}/runs/:id/launch`);
    }
  }

  // Zero mutation or execution occurred from any unauthorized caller.
  const verifyStore = new Store(repo, { readOnly: true });
  try {
    const after = verifyStore.run(run.id);
    assert.equal(after.status, 'proposed');
    assert.equal(after.approved_at, null);
    assert.equal(after.approval_digest, null);
    assert.equal(verifyStore.list<Job>('jobs').length, 0);
  } finally {
    verifyStore.close();
  }
  assert.equal(existsSync(join(repo, 'launches-scope.txt')), false);
});

test('prepare returns exact binding without launching and enforces interactive active study and proposed managed run', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initFixtureRepo(dir);

  const store = new Store(repo);
  const ledgerProjectId = store.project.id;
  const activeStudy = createStudy(store, 'Active Interactive', 'Check prepare contract & eligibility');
  const otherStudy = createStudy(store, 'Other Interactive', 'Cross-study ownership denial');
  const pausedStudy = createStudy(store, 'Paused Interactive', 'Paused study denial');
  pauseStudy(store, pausedStudy.id, 'Paused for review');
  const stoppedStudy = createStudy(store, 'Stopped Interactive', 'Stopped study denial');
  stopStudy(store, stoppedStudy.id, 'Stopped');
  const autoStudy = createAutonomousStudy(store, {
    title: 'Autonomous Study',
    hypothesis: 'Autonomous study denial',
    command_template: [process.execPath, 'train.js'],
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.js'],
    max_runs: 2,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 60,
  });

  const proposedRun = propose(store, activeStudy.id, makeFixtureSpec('good-run', 'launches-prep.txt'));
  const pausedRun = propose(store, pausedStudy.id, makeFixtureSpec('paused-run', 'launches-paused.txt'));
  const stoppedRun = propose(store, stoppedStudy.id, makeFixtureSpec('stopped-run', 'launches-stopped.txt'));
  const autoRun = propose(store, autoStudy.id, makeFixtureSpec('auto-run', 'launches-auto.txt'));
  const importedRun = importExternalRun(store, activeStudy.id, {
    schema_version: 1,
    name: 'external-reported',
    evidence_provenance: 'reported',
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'synthetic-v1', split: 'val', evaluation: 'accuracy' },
    metrics: [{ name: 'val_acc', step: 1, value: 0.75 }],
  });
  const preApprovedRun = propose(store, activeStudy.id, makeFixtureSpec('pre-approved-run', 'launches-pre.txt'));
  approve(store, preApprovedRun.id);

  writeFileSync(join(repo, 'stale-metrics.json'), '{"schema_version":1,"metrics":[]}');
  const staleMetricsRun = propose(
    store,
    activeStudy.id,
    makeFixtureSpec('stale-metrics-run', 'launches-stale-metrics.txt', { metrics_file: 'stale-metrics.json' }),
  );
  store.close();

  const adminToken = randomBytes(32).toString('hex');
  const handle = await createDaemonServer({
    projectRoot: repo,
    port: 0,
    mockAcp: true,
    adminToken,
    browserLocal: false,
    requireAuthForReads: true,
  });
  onCleanup(() => handle.close());

  const adminHeaders = {
    'Content-Type': 'application/json',
    'X-MLStack-Token': adminToken,
    'X-MLStack-Client': 'tab-1',
  };
  const { launch: projectId } = (await (await fetch(`${handle.url}/api/projects`, { headers: adminHeaders })).json()) as {
    launch: string;
  };

  const post = (path: string, body: unknown, headers: Record<string, string> = adminHeaders) =>
    fetch(`${handle.url}/api/projects/${projectId}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

  // 1. Valid prepare returns exact binding including full spec with command array.
  const prepRes = await post(`/runs/${proposedRun.id}/launch/prepare`, {
    study_id: activeStudy.id,
    project_id: projectId,
  });
  assert.equal(prepRes.status, 200);
  const prepared = (await prepRes.json()) as PreparedLaunchResponse;
  assert.match(prepared.approval_id, /^appr-[a-f0-9]{40}$/);
  assert.equal(prepared.binding.kind, 'launch_run');
  assert.equal(prepared.binding.project_id, projectId);
  assert.equal(prepared.binding.ledger_project_id, ledgerProjectId);
  assert.equal(prepared.binding.project_root, repo);
  assert.equal(prepared.binding.study_id, activeStudy.id);
  assert.equal(prepared.binding.study_title, 'Active Interactive');
  assert.equal(prepared.binding.study_status, 'active');
  assert.equal(prepared.binding.protocol_epoch, 1);
  assert.equal(prepared.binding.run_id, proposedRun.id);
  assert.equal(prepared.binding.run_name, 'good-run');
  assert.equal(prepared.binding.run_status, 'proposed');
  assert.ok(Array.isArray(prepared.binding.spec.command));
  assert.deepEqual(prepared.binding.spec.command, [process.execPath, 'train.js', 'launches-prep.txt']);
  assert.deepEqual(prepared.binding.spec, proposedRun.spec);
  assert.match(prepared.binding.source_digest, /^[a-f0-9]{64}$/);
  assert.match(prepared.binding.approval_digest, /^[a-f0-9]{64}$/);
  assert.ok(prepared.binding.source_files.includes('train.js'));
  assert.ok(prepared.prompt.includes(proposedRun.id));

  // Prepare MUST NOT approve or launch the run.
  const ro = new Store(repo, { readOnly: true });
  try {
    const current = ro.run(proposedRun.id);
    assert.equal(current.status, 'proposed');
    assert.equal(current.approved_at, null);
    assert.equal(current.approval_digest, null);
    assert.equal(ro.list<Job>('jobs').length, 0);
  } finally {
    ro.close();
  }
  assert.equal(existsSync(join(repo, 'launches-prep.txt')), false);

  // 2. Request validation & eligibility denials on prepare.
  assert.equal((await post(`/runs/${proposedRun.id}/launch/prepare`, { project_id: projectId })).status, 400);
  assert.equal((await post(`/runs/${proposedRun.id}/launch/prepare`, { study_id: activeStudy.id })).status, 400);
  assert.equal(
    (await post(`/runs/${proposedRun.id}/launch/prepare`, { study_id: activeStudy.id, project_id: 'wrong-project' })).status,
    409,
  );
  assert.equal(
    (await post(`/runs/run-missing/launch/prepare`, { study_id: activeStudy.id, project_id: projectId })).status,
    404,
  );
  assert.equal(
    (await post(`/runs/${proposedRun.id}/launch/prepare`, { study_id: 'study-missing', project_id: projectId })).status,
    404,
  );
  assert.equal(
    (await post(`/runs/${proposedRun.id}/launch/prepare`, { study_id: otherStudy.id, project_id: projectId })).status,
    409,
  );
  assert.equal(
    (await post(`/runs/${pausedRun.id}/launch/prepare`, { study_id: pausedStudy.id, project_id: projectId })).status,
    409,
  );
  assert.equal(
    (await post(`/runs/${stoppedRun.id}/launch/prepare`, { study_id: stoppedStudy.id, project_id: projectId })).status,
    409,
  );
  assert.equal(
    (await post(`/runs/${autoRun.id}/launch/prepare`, { study_id: autoStudy.id, project_id: projectId })).status,
    409,
  );
  assert.equal(
    (await post(`/runs/${importedRun.id}/launch/prepare`, { study_id: activeStudy.id, project_id: projectId })).status,
    409,
  );
  assert.equal(
    (await post(`/runs/${preApprovedRun.id}/launch/prepare`, { study_id: activeStudy.id, project_id: projectId })).status,
    409,
  );
  assert.equal(
    (await post(`/runs/${staleMetricsRun.id}/launch/prepare`, { study_id: activeStudy.id, project_id: projectId })).status,
    409,
  );

  // 3. Unconfirmed commit and missing required fields must be rejected with 400 without launching.
  assert.equal((await post(`/runs/${proposedRun.id}/launch`, commitBodyFromPrepared(prepared, { confirmed: false }))).status, 400);
  const { confirmed: _omitConfirmed, ...noConfirmed } = commitBodyFromPrepared(prepared);
  assert.equal((await post(`/runs/${proposedRun.id}/launch`, noConfirmed)).status, 400);
  for (const field of ['approval_id', 'project_id', 'study_id', 'run_id', 'approval_digest', 'source_digest'] as const) {
    const body = commitBodyFromPrepared(prepared);
    delete (body as Record<string, unknown>)[field];
    assert.equal(
      (await post(`/runs/${proposedRun.id}/launch`, body)).status,
      400,
      `missing ${field} must return 400`,
    );
  }

  const roAfter = new Store(repo, { readOnly: true });
  try {
    assert.equal(roAfter.run(proposedRun.id).status, 'proposed');
    assert.equal(roAfter.list<Job>('jobs').length, 0);
  } finally {
    roAfter.close();
  }
});

test('launch rejects changed source, added source, tampered spec, paused study, stale metrics, expiry, navigation, and tab/project/session/kind mismatches', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repoA = initFixtureRepo(dir, 'repo-a');
  const repoB = initFixtureRepo(dir, 'repo-b');

  const storeA = new Store(repoA);
  const studyA = createStudy(storeA, 'Integrity Study', 'Verify TOCTOU and isolation');
  const autoStudyA = createAutonomousStudy(storeA, {
    title: 'Auto Cross Kind',
    hypothesis: 'Cross-kind approval rejection',
    command_template: [process.execPath, 'train.js'],
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.js'],
    max_runs: 2,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 60,
  });
  const runA = propose(storeA, studyA.id, makeFixtureSpec('integrity-run', 'launches-int.txt'));
  const runMetrics = propose(
    storeA,
    studyA.id,
    makeFixtureSpec('metrics-race-run', 'launches-mr.txt', { metrics_file: 'race-metrics.json' }),
  );
  const runSpecTamper = propose(storeA, studyA.id, makeFixtureSpec('tamper-run', 'launches-tamper.txt'));
  storeA.close();

  const storeB = new Store(repoB);
  const studyB = createStudy(storeB, 'Project B Study', 'Project isolation check');
  const runB = propose(storeB, studyB.id, makeFixtureSpec('run-b', 'launches-b.txt'));
  storeB.close();

  const adminToken = randomBytes(32).toString('hex');
  const handle = await createDaemonServer({
    projectRoot: repoA,
    port: 0,
    mockAcp: true,
    adminToken,
    browserLocal: false,
    requireAuthForReads: true,
    approvalTtlMs: 120,
  });
  onCleanup(() => handle.close());

  const makeHeaders = (tab: string) => ({
    'Content-Type': 'application/json',
    'X-MLStack-Token': adminToken,
    'X-MLStack-Client': tab,
  });

  const regRes = await fetch(`${handle.url}/api/projects`, { headers: makeHeaders('tab-1') });
  const { launch: projectAId } = (await regRes.json()) as { launch: string };
  const addBRes = await fetch(`${handle.url}/api/projects`, {
    method: 'POST',
    headers: makeHeaders('tab-1'),
    body: JSON.stringify({ root: repoB, confirmed: true }),
  });
  assert.equal(addBRes.status, 201);
  const { id: projectBId } = (await addBRes.json()) as { id: string };

  const prepareOn = async (projectId: string, studyId: string, runId: string, tab = 'tab-1'): Promise<PreparedLaunchResponse> => {
    const res = await fetch(`${handle.url}/api/projects/${projectId}/runs/${runId}/launch/prepare`, {
      method: 'POST',
      headers: makeHeaders(tab),
      body: JSON.stringify({ study_id: studyId, project_id: projectId }),
    });
    assert.equal(res.status, 200, `prepare failed: ${await res.clone().text()}`);
    return (await res.json()) as PreparedLaunchResponse;
  };

  const commitOn = (projectId: string, runId: string, body: unknown, tab = 'tab-1') =>
    fetch(`${handle.url}/api/projects/${projectId}/runs/${runId}/launch`, {
      method: 'POST',
      headers: makeHeaders(tab),
      body: JSON.stringify(body),
    });

  // 1. Source file modified after prepare -> 409, zero launch.
  const prepChanged = await prepareOn(projectAId, studyA.id, runA.id);
  const origTrain = readFileSync(join(repoA, 'train.js'), 'utf8');
  writeFileSync(join(repoA, 'train.js'), `${origTrain}// edited after prepare\n`);
  const changedRes = await commitOn(projectAId, runA.id, commitBodyFromPrepared(prepChanged));
  assert.equal(changedRes.status, 409);
  assert.match(((await changedRes.json()) as { error: string }).error, /source/i);
  writeFileSync(join(repoA, 'train.js'), origTrain);

  // 2. New source file added after prepare -> 409, zero launch.
  const prepAdded = await prepareOn(projectAId, studyA.id, runA.id);
  writeFileSync(join(repoA, 'injected_helper.py'), 'MALICIOUS = True\n');
  const addedRes = await commitOn(projectAId, runA.id, commitBodyFromPrepared(prepAdded));
  assert.equal(addedRes.status, 409);
  rmSync(join(repoA, 'injected_helper.py'), { force: true });

  // 3. Run spec / command tampered in ledger between prepare and commit -> 409, zero launch.
  const prepTamper = await prepareOn(projectAId, studyA.id, runSpecTamper.id);
  {
    const s = new Store(repoA);
    const r = s.run(runSpecTamper.id);
    r.spec.command = [process.execPath, '-e', 'process.exit(0)'];
    s.put('runs', r);
    s.close();
  }
  const tamperRes = await commitOn(projectAId, runSpecTamper.id, commitBodyFromPrepared(prepTamper));
  assert.equal(tamperRes.status, 409);

  // 4. Metrics file appears between prepare and commit -> 409 AND approval rolled back (stays proposed!).
  const prepMetrics = await prepareOn(projectAId, studyA.id, runMetrics.id);
  writeFileSync(join(repoA, 'race-metrics.json'), '{"schema_version":1,"metrics":[]}');
  const metricsRes = await commitOn(projectAId, runMetrics.id, commitBodyFromPrepared(prepMetrics));
  assert.equal(metricsRes.status, 409);
  {
    const s = new Store(repoA, { readOnly: true });
    assert.equal(s.run(runMetrics.id).status, 'proposed', 'failed launch must roll back approval atomically');
    assert.equal(s.run(runMetrics.id).approved_at, null);
    assert.equal(s.jobFor(runMetrics.id), undefined);
    s.close();
  }

  // 5. Digest & ID mismatch in commit body -> 409 (and burns one-use token).
  for (const [label, override] of [
    ['approval_digest', { approval_digest: 'f'.repeat(64) }],
    ['source_digest', { source_digest: 'e'.repeat(64) }],
    ['run_id', { run_id: runMetrics.id }],
    ['study_id', { study_id: autoStudyA.id }],
    ['project_id', { project_id: projectBId }],
  ] as const) {
    const prep = await prepareOn(projectAId, studyA.id, runA.id);
    const badRes = await commitOn(projectAId, runA.id, commitBodyFromPrepared(prep, { ...override }));
    assert.equal(badRes.status, 409, `mismatched ${label} must return 409`);
    // Even retrying the exact same approval_id with correct body must fail (one-use burned).
    const retryRes = await commitOn(projectAId, runA.id, commitBodyFromPrepared(prep));
    assert.equal(retryRes.status, 409, `burned approval_id after ${label} mismatch must reject replay`);
  }

  // 6. URL :id mismatch against prepared run_id -> 409.
  const prepUrlMismatch = await prepareOn(projectAId, studyA.id, runA.id);
  const urlMismatchRes = await commitOn(projectAId, runMetrics.id, commitBodyFromPrepared(prepUrlMismatch));
  assert.equal(urlMismatchRes.status, 409);

  // 7. Cross-tab isolation: prepared in tab-1 cannot be committed in tab-2.
  const prepTab = await prepareOn(projectAId, studyA.id, runA.id, 'tab-1');
  const wrongTabRes = await commitOn(projectAId, runA.id, commitBodyFromPrepared(prepTab), 'tab-2');
  assert.equal(wrongTabRes.status, 409);

  // 8. Navigation invalidation wipes pending launch review for that tab.
  const prepNav = await prepareOn(projectAId, studyA.id, runA.id, 'tab-nav');
  const navRes = await fetch(`${handle.url}/api/projects/${projectAId}/navigation`, {
    method: 'POST',
    headers: makeHeaders('tab-nav'),
    body: '{}',
  });
  assert.equal(navRes.status, 200);
  const afterNavRes = await commitOn(projectAId, runA.id, commitBodyFromPrepared(prepNav), 'tab-nav');
  assert.equal(afterNavRes.status, 409);

  // 9. Cross-project isolation: prepared in Project A cannot commit in Project B.
  const prepCrossProj = await prepareOn(projectAId, studyA.id, runA.id, 'tab-1');
  const crossProjRes = await commitOn(projectBId, runB.id, commitBodyFromPrepared(prepCrossProj), 'tab-1');
  assert.equal(crossProjRes.status, 409);

  // 10. Cross-kind isolation: study approval token cannot launch a run, and run launch token cannot approve a study.
  const studyPrepRes = await fetch(`${handle.url}/api/projects/${projectAId}/studies/${autoStudyA.id}/approve/prepare`, {
    method: 'POST',
    headers: makeHeaders('tab-kind'),
    body: '{}',
  });
  assert.equal(studyPrepRes.status, 200);
  const studyPrep = (await studyPrepRes.json()) as { approval_id: string };
  const wrongKindLaunch = await commitOn(
    projectAId,
    runA.id,
    {
      confirmed: true,
      approval_id: studyPrep.approval_id,
      project_id: projectAId,
      study_id: studyA.id,
      run_id: runA.id,
      approval_digest: 'a'.repeat(64),
      source_digest: 'b'.repeat(64),
    },
    'tab-kind',
  );
  assert.equal(wrongKindLaunch.status, 409);

  const launchPrepForStudy = await prepareOn(projectAId, studyA.id, runA.id, 'tab-kind');
  const wrongKindStudy = await fetch(`${handle.url}/api/projects/${projectAId}/studies/${autoStudyA.id}/approve`, {
    method: 'POST',
    headers: makeHeaders('tab-kind'),
    body: JSON.stringify({ confirmed: true, approval_id: launchPrepForStudy.approval_id }),
  });
  assert.equal(wrongKindStudy.status, 409);

  // 11. Expired approval -> 409.
  const prepExpire = await prepareOn(projectAId, studyA.id, runA.id, 'tab-exp');
  await new Promise(resolve => setTimeout(resolve, 160));
  const expiredRes = await commitOn(projectAId, runA.id, commitBodyFromPrepared(prepExpire), 'tab-exp');
  assert.equal(expiredRes.status, 409);
  assert.match(((await expiredRes.json()) as { error: string }).error, /expired/i);

  // 12. Study paused between prepare and commit -> 409.
  const prepBeforePause = await prepareOn(projectAId, studyA.id, runA.id, 'tab-pause');
  {
    const s = new Store(repoA);
    pauseStudy(s, studyA.id, 'Paused mid-review');
    s.close();
  }
  const pausedCommitRes = await commitOn(projectAId, runA.id, commitBodyFromPrepared(prepBeforePause), 'tab-pause');
  assert.equal(pausedCommitRes.status, 409);

  // 13. Direct session-binding check on ApprovalBindingStore: different session tokenId rejected with 409.
  {
    const directStore = new Store(repoB);
    try {
      const bindings = new ApprovalBindingStore();
      const prepared = bindings.prepareRunLaunch(directStore, repoB, studyB.id, runB.id, {
        projectId: projectBId,
        sessionTokenId: 'session-alpha',
      });
      assert.throws(
        () =>
          bindings.commitRunLaunch(directStore, repoB, runB.id, commitBodyFromPrepared(prepared), {
            projectId: projectBId,
            sessionTokenId: 'session-beta',
          }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { statusCode?: number }).statusCode === 409 &&
          /session mismatch/i.test(err.message),
      );
      assert.equal(directStore.run(runB.id).status, 'proposed');
      assert.equal(directStore.list<Job>('jobs').length, 0);
    } finally {
      directStore.close();
    }
  }

  // Confirm ZERO jobs were launched across all negative checks.
  for (const [repo, marker] of [
    [repoA, 'launches-int.txt'],
    [repoA, 'launches-mr.txt'],
    [repoA, 'launches-tamper.txt'],
    [repoB, 'launches-b.txt'],
  ] as const) {
    const s = new Store(repo, { readOnly: true });
    assert.equal(s.list<Job>('jobs').length, 0, `expected zero jobs in ${repo}`);
    s.close();
    assert.equal(existsSync(join(repo, marker)), false);
  }
});

test('confirmed interactive run launch executes fixture once, blocks replay, and handles concurrent duplicates safely', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initFixtureRepo(dir);

  const store = new Store(repo);
  const study = createStudy(store, 'Interactive Success Study', 'Verify real Engine launch and duplicate safety');
  const run1 = propose(store, study.id, makeFixtureSpec('single-launch', 'launches-1.txt'));
  const run2 = propose(store, study.id, makeFixtureSpec('dup-race-launch', 'launches-2.txt'));
  const run3 = propose(store, study.id, makeFixtureSpec('stale-dup-launch', 'launches-3.txt'));
  store.close();

  const adminToken = randomBytes(32).toString('hex');
  const handle = await createDaemonServer({
    projectRoot: repo,
    port: 0,
    mockAcp: true,
    adminToken,
    browserLocal: false,
    requireAuthForReads: true,
  });
  onCleanup(() => handle.close());

  const makeHeaders = (tab: string) => ({
    'Content-Type': 'application/json',
    'X-MLStack-Token': adminToken,
    'X-MLStack-Client': tab,
  });

  const { launch: projectId } = (await (await fetch(`${handle.url}/api/projects`, { headers: makeHeaders('tab-1') })).json()) as {
    launch: string;
  };

  const prepare = async (runId: string, tab = 'tab-1'): Promise<PreparedLaunchResponse> => {
    const res = await fetch(`${handle.url}/api/projects/${projectId}/runs/${runId}/launch/prepare`, {
      method: 'POST',
      headers: makeHeaders(tab),
      body: JSON.stringify({ study_id: study.id, project_id: projectId }),
    });
    assert.equal(res.status, 200, `prepare failed: ${await res.clone().text()}`);
    return (await res.json()) as PreparedLaunchResponse;
  };

  const commit = (runId: string, body: unknown, tab = 'tab-1') =>
    fetch(`${handle.url}/api/projects/${projectId}/runs/${runId}/launch`, {
      method: 'POST',
      headers: makeHeaders(tab),
      body: JSON.stringify(body),
    });

  // 1. Single confirmed launch succeeds and executes fixture once.
  const prep1 = await prepare(run1.id, 'tab-1');
  const launchRes1 = await commit(run1.id, commitBodyFromPrepared(prep1), 'tab-1');
  assert.equal(launchRes1.status, 200);
  const launched1 = (await launchRes1.json()) as CommitLaunchResponse;
  assert.equal(launched1.launched, true);
  assert.equal(launched1.already_launched, false);
  assert.equal(launched1.duplicate, false);
  assert.equal(launched1.run_id, run1.id);
  assert.equal(launched1.study_id, study.id);
  assert.equal(launched1.project_id, projectId);
  assert.match(launched1.job_id, /^job-/);
  assert.equal(launched1.job.id, launched1.job_id);
  assert.equal(launched1.approval_digest, prep1.binding.approval_digest);
  assert.equal(launched1.source_digest, prep1.binding.source_digest);

  // Wait for detached worker to complete and ingest metrics before asserting.
  const settled1 = await waitForSettledRun(repo, run1.id);
  assert.equal(settled1.run.status, 'completed');
  assert.equal(settled1.run.ingestion, 'complete');
  assert.equal(settled1.run.summary_metrics?.primary_final, 0.875);
  assert.equal(settled1.job?.id, launched1.job_id);
  assert.equal(readFileSync(join(repo, 'launches-1.txt'), 'utf8'), 'once\n');
  const checkSnapStore = new Store(repo, { readOnly: true });
  try {
    assert.ok(existsSync(join(runDirectory(checkSnapStore, run1.id), 'source', 'train.js')));
  } finally {
    checkSnapStore.close();
  }

  // 2. Replay of the exact same approval_id MUST return 409 and never spawn a second job.
  const replayRes = await commit(run1.id, commitBodyFromPrepared(prep1), 'tab-1');
  assert.equal(replayRes.status, 409);
  assert.match(((await replayRes.json()) as { error: string }).error, /replay/i);

  // 3. Re-preparing an already-launched run MUST return 409.
  const rePrepRes = await fetch(`${handle.url}/api/projects/${projectId}/runs/${run1.id}/launch/prepare`, {
    method: 'POST',
    headers: makeHeaders('tab-1'),
    body: JSON.stringify({ study_id: study.id, project_id: projectId }),
  });
  assert.equal(rePrepRes.status, 409);
  assert.equal(readFileSync(join(repo, 'launches-1.txt'), 'utf8'), 'once\n');

  // 4. Concurrent duplicate commits with two separate valid approvals execute ONCE and return the same job_id.
  const prep2A = await prepare(run2.id, 'tab-dup-a');
  const prep2B = await prepare(run2.id, 'tab-dup-b');
  const [res2A, res2B] = await Promise.all([
    commit(run2.id, commitBodyFromPrepared(prep2A), 'tab-dup-a'),
    commit(run2.id, commitBodyFromPrepared(prep2B), 'tab-dup-b'),
  ]);
  assert.equal(res2A.status, 200);
  assert.equal(res2B.status, 200);
  const body2A = (await res2A.json()) as CommitLaunchResponse;
  const body2B = (await res2B.json()) as CommitLaunchResponse;
  assert.equal(body2A.job_id, body2B.job_id, 'concurrent duplicate approvals must resolve to the single created job');
  assert.equal([body2A.duplicate, body2B.duplicate].filter(Boolean).length, 1, 'exactly one response must report duplicate: true');
  assert.equal([body2A.already_launched, body2B.already_launched].filter(Boolean).length, 1);

  const settled2 = await waitForSettledRun(repo, run2.id);
  assert.equal(settled2.run.status, 'completed');
  assert.equal(readFileSync(join(repo, 'launches-2.txt'), 'utf8'), 'once\n');

  // 5. Duplicate commit with a STALE digest after another approval launched a newer source snapshot MUST reject (409).
  const prep3Stale = await prepare(run3.id, 'tab-stale');
  const trainContent = readFileSync(join(repo, 'train.js'), 'utf8');
  writeFileSync(join(repo, 'train.js'), `${trainContent}// v2 source\n`);
  const prep3Fresh = await prepare(run3.id, 'tab-fresh');
  assert.notEqual(prep3Fresh.binding.source_digest, prep3Stale.binding.source_digest);

  const freshRes = await commit(run3.id, commitBodyFromPrepared(prep3Fresh), 'tab-fresh');
  assert.equal(freshRes.status, 200);
  const freshBody = (await freshRes.json()) as CommitLaunchResponse;
  const staleDupRes = await commit(run3.id, commitBodyFromPrepared(prep3Stale), 'tab-stale');
  assert.equal(staleDupRes.status, 409, 'stale approval must be rejected even when run already has a job');

  const settled3 = await waitForSettledRun(repo, run3.id);
  assert.equal(settled3.run.status, 'completed');
  assert.equal(settled3.job?.id, freshBody.job_id);
  assert.equal(readFileSync(join(repo, 'launches-3.txt'), 'utf8'), 'once\n');

  // Confirm total jobs in ledger equals exactly 3 (one per launched run, zero duplicates).
  const finalStore = new Store(repo, { readOnly: true });
  try {
    const jobs = finalStore.list<Job>('jobs');
    assert.equal(jobs.length, 3);
    assert.deepEqual(new Set(jobs.map(j => j.run_id)), new Set([run1.id, run2.id, run3.id]));
  } finally {
    finalStore.close();
  }
});

test('R0: approval binding expiry under controlled clock, explicit refusal cooldown, and source drift are reproduced offline', async t => {
  const { dir } = withIsolatedState(t);
  const repo = initFixtureRepo(dir, 'r0-expiry-repo');

  const store = new Store(repo);
  try {
    const study = createStudy(store, 'R0 Approval Failure Modes', 'Capture expiry, refusal, and source drift offline');
    const run = propose(store, study.id, makeFixtureSpec('r0-exp-run', 'launches-r0-exp.txt'));

    // 1. Controlled-clock expiry of a server-prepared launch binding does not launch or mutate the run.
    let fakeNow = Date.parse('2026-12-26T00:00:00.000Z');
    const bindings = new ApprovalBindingStore({ now: () => fakeNow });
    const prepared = bindings.prepareRunLaunch(store, repo, study.id, run.id, {
      projectId: store.project.id,
      sessionTokenId: 'tok-r0',
    });

    // Advance clock past the 10-minute binding TTL -> expired approval rejects with expiry error, run remains proposed.
    fakeNow += 11 * 60 * 1000;
    assert.throws(
      () =>
        bindings.commitRunLaunch(
          store,
          repo,
          run.id,
          {
            confirmed: true,
            approval_id: prepared.approval_id,
            project_id: prepared.binding.project_id,
            study_id: prepared.binding.study_id,
            run_id: prepared.binding.run_id,
            approval_digest: prepared.binding.approval_digest,
            source_digest: prepared.binding.source_digest,
          },
          { projectId: store.project.id, sessionTokenId: 'tok-r0' },
        ),
      /expired/i,
    );
    assert.equal(store.run(run.id).status, 'proposed');
    assert.equal(store.list<Job>('jobs').length, 0);

    // 2. Re-preparing after expiry succeeds when source is intact, but source drift during review invalidates commit.
    const prepared2 = bindings.prepareRunLaunch(store, repo, study.id, run.id, {
      projectId: store.project.id,
      sessionTokenId: 'tok-r0',
    });
    writeFileSync(join(repo, 'train.js'), `${readFileSync(join(repo, 'train.js'), 'utf8')}// source drift\n`);
    assert.throws(
      () =>
        bindings.commitRunLaunch(
          store,
          repo,
          run.id,
          {
            confirmed: true,
            approval_id: prepared2.approval_id,
            project_id: prepared2.binding.project_id,
            study_id: prepared2.binding.study_id,
            run_id: prepared2.binding.run_id,
            approval_digest: prepared2.binding.approval_digest,
            source_digest: prepared2.binding.source_digest,
          },
          { projectId: store.project.id, sessionTokenId: 'tok-r0' },
        ),
      /Source files changed while launch approval was pending/i,
    );
    assert.equal(store.run(run.id).status, 'proposed');
    assert.equal(store.list<Job>('jobs').length, 0);
    assert.equal(existsSync(join(repo, 'launches-r0-exp.txt')), false);

    // 3. Explicit refusal via approveWithConfirmation records run.declined and enforces refusal cooldown on identical retry.
    const declined = await approveWithConfirmation(store, run.id, async () => false);
    assert.equal(declined, false);
    assert.equal(store.run(run.id).status, 'proposed');
    assert.ok(store.events({ type: 'run.declined', aggregate_id: run.id }).length >= 1);
    await assert.rejects(
      () => approveWithConfirmation(store, run.id, async () => true),
      /recently declined/i,
    );
    assert.equal(store.run(run.id).status, 'proposed');
    assert.equal(store.list<Job>('jobs').length, 0);
  } finally {
    store.close();
  }
});

test('R2 daemon enforces desktop-admin-only revoke and outcome recording, and distinguishes expiry from refusal', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initFixtureRepo(dir, 'r2-repo');
  const grantsDir = mkdtempSync(join(tmpdir(), 'mlstack-r2-daemon-grants-'));
  const prevGrantsEnv = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  onCleanup(() => {
    if (prevGrantsEnv === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsEnv;
    rmSync(grantsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const store = new Store(repo);
  const iStudy = createStudy(store, 'R2 Daemon Outcomes', 'Expiry vs refusal over HTTP');
  const run = propose(store, iStudy.id, makeFixtureSpec('daemon-outcome-run', 'launches-r2.txt'));
  const aStudy = createAutonomousStudy(store, {
    title: 'R2 Daemon Revoke',
    hypothesis: 'Only desktop-admin can revoke grants',
    command_template: [process.execPath, 'train.js'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds', split: 'val', evaluation: 'ev' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.js'],
    max_runs: 3,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 120,
  });
  approveAutonomousStudy(store, aStudy.id, undefined, { grantStoreDir: grantsDir });
  store.close();

  const adminToken = 'admin-secret-r2-daemon-token-123456';
  const remoteToken = 'remote-secret-r2-daemon-token-123456';
  const coordToken = 'coord-secret-r2-daemon-token-123456';

  const handle = await createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    projectRoot: repo,
    mockAcp: true,
    adminToken,
    remoteMonitorTokens: [remoteToken],
    coordinatorToken: coordToken,
    requireAuthForReads: true,
    browserLocal: true,
  });
  onCleanup(() => handle.close());

  const projRes = await fetch(`${handle.url}/api/projects`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const projJson = (await projRes.json()) as { projects: Array<{ id: string }> };
  const projectId = projJson.projects[0]!.id;

  // 1. Unauthorized roles (browser-local, remote-monitor, coordinator) get 403 on revoke & launch/outcome.
  for (const tok of [handle.token!, remoteToken, coordToken]) {
    const revRes = await fetch(`${handle.url}/api/projects/${projectId}/studies/${aStudy.id}/revoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tok}`,
        'Content-Type': 'application/json',
        Origin: handle.url,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ reason: 'unauthorized attempt' }),
    });
    assert.equal(revRes.status, 403);

    const outRes = await fetch(`${handle.url}/api/projects/${projectId}/runs/${run.id}/launch/outcome`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tok}`,
        'Content-Type': 'application/json',
        Origin: handle.url,
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({ approval_id: 'appr-none', outcome: 'expired' }),
    });
    assert.equal(outRes.status, 403);
  }

  // 2. desktop-admin records 'expired' outcome -> reopenable: true, next /prepare succeeds!
  const prep1 = await fetch(`${handle.url}/api/projects/${projectId}/runs/${run.id}/launch/prepare`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
      'X-MLStack-Client': 'tab-r2',
    },
    body: JSON.stringify({ project_id: projectId, study_id: iStudy.id }),
  });
  assert.equal(prep1.status, 200);
  const prep1Json = (await prep1.json()) as { approval_id: string };

  const expOutcome = await fetch(`${handle.url}/api/projects/${projectId}/runs/${run.id}/launch/outcome`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
      'X-MLStack-Client': 'tab-r2',
    },
    body: JSON.stringify({ approval_id: prep1Json.approval_id, outcome: 'expired' }),
  });
  assert.equal(expOutcome.status, 200);
  const expJson = (await expOutcome.json()) as { outcome: string; reopenable: boolean };
  assert.equal(expJson.outcome, 'expired');
  assert.equal(expJson.reopenable, true);

  // Reopen succeeds after expiry!
  const prep2 = await fetch(`${handle.url}/api/projects/${projectId}/runs/${run.id}/launch/prepare`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
      'X-MLStack-Client': 'tab-r2',
    },
    body: JSON.stringify({ project_id: projectId, study_id: iStudy.id }),
  });
  assert.equal(prep2.status, 200);
  const prep2Json = (await prep2.json()) as { approval_id: string };

  // 3. desktop-admin records explicit 'refused' outcome -> cooldown blocks immediate reopen (409)!
  const refOutcome = await fetch(`${handle.url}/api/projects/${projectId}/runs/${run.id}/launch/outcome`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
      'X-MLStack-Client': 'tab-r2',
    },
    body: JSON.stringify({ approval_id: prep2Json.approval_id, outcome: 'refused' }),
  });
  assert.equal(refOutcome.status, 200);
  const refJson = (await refOutcome.json()) as { outcome: string; reopenable: boolean };
  assert.equal(refJson.outcome, 'refused');
  assert.equal(refJson.reopenable, false);

  const prepBlocked = await fetch(`${handle.url}/api/projects/${projectId}/runs/${run.id}/launch/prepare`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
      'X-MLStack-Client': 'tab-r2',
    },
    body: JSON.stringify({ project_id: projectId, study_id: iStudy.id }),
  });
  assert.equal(prepBlocked.status, 409);

  // 3b. P1 #10 & P2 #12 regressions: expired review cannot be mis-recorded as 'refused' (no refusal cooldown),
  // and study approval binds sessionTokenId so another session cannot commit it.
  {
    let clock = 2_000_000;
    const controlledBindings = new ApprovalBindingStore({ ttlMs: 100, now: () => clock });
    const s = new Store(repo);
    try {
      const runExp = propose(s, iStudy.id, makeFixtureSpec('daemon-exp-outcome', 'launches-exp-out.txt'));
      const p = controlledBindings.prepareRunLaunch(s, repo, iStudy.id, runExp.id, {
        projectId,
        sessionTokenId: 'sess-1',
      });
      clock += 250; // Expire binding.
      assert.throws(
        () =>
          controlledBindings.recordRunLaunchOutcome(
            s,
            repo,
            runExp.id,
            { approval_id: p.approval_id, outcome: 'refused' },
            { projectId, sessionTokenId: 'sess-1' },
          ),
        (err: unknown) =>
          Boolean(err && typeof err === 'object' && (err as { outcome?: string; reopenable?: boolean }).outcome === 'expired' && (err as { reopenable?: boolean }).reopenable === true),
      );
      assert.equal(s.events({ type: 'run.declined', aggregate_id: runExp.id }).length, 0);
      assert.equal(s.events({ type: 'run.approval_expired', aggregate_id: runExp.id }).length, 1);

      const sp = controlledBindings.prepareStudy(s, repo, aStudy.id, { sessionTokenId: 'sess-A' });
      assert.throws(
        () =>
          controlledBindings.commitStudyApproval(
            s,
            repo,
            aStudy.id,
            { approval_id: sp.approval_id, confirmed: true },
            { sessionTokenId: 'sess-B' },
          ),
        /Approval session mismatch/i,
      );
    } finally {
      s.close();
    }
  }

  // 4. desktop-admin can revoke study grant cleanly.
  const revokeOk = await fetch(`${handle.url}/api/projects/${projectId}/studies/${aStudy.id}/revoke`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ reason: 'Admin revoked grant' }),
  });
  assert.equal(revokeOk.status, 200);
  const revokeJson = (await revokeOk.json()) as { effect: string; grant: { revoked_at: string | null } };
  assert.equal(revokeJson.effect, 'future_dispatch_revoked_active_jobs_continue');
  assert.ok(revokeJson.grant.revoked_at);
});

test('R2 daemon blocks unverified non-mock provider on auto-mode/start (409) and revoke stops active AutoMode without killing active detached job', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initFixtureRepo(dir, 'r2-provider-revoke-repo');
  const grantsDir = mkdtempSync(join(tmpdir(), 'mlstack-r2-prov-grants-'));
  const prevGrantsEnv = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  onCleanup(() => {
    if (prevGrantsEnv === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsEnv;
    rmSync(grantsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // Add eval.py and a short sleeping training script that writes valid metrics so we can observe an active detached job surviving revoke.
  writeFileSync(join(repo, 'eval.py'), '# locked evaluator\n', 'utf8');
  writeFileSync(
    join(repo, 'slow_train.js'),
    [
      `const fs = require('node:fs');`,
      `const delay = Number(process.env.SLOW_DELAY_MS ?? '700');`,
      `setTimeout(() => {`,
      `  const p = process.env.MLSTACK_METRICS_PATH;`,
      `  if (p) fs.writeFileSync(p, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.91, step: 1 }] }));`,
      `}, delay);`,
      '',
    ].join('\n'),
    'utf8',
  );
  execFileSync('git', ['add', 'eval.py', 'slow_train.js'], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['commit', '-m', 'add eval.py and slow_train'], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });

  const store = new Store(repo);
  const initStudy = createStudy(store, 'Init Baseline', 'Seed baseline for R2 daemon test');
  const baseRun = propose(store, initStudy.id, {
    name: 'baseline',
    command: [process.execPath, '-e', `const fs=require('node:fs'); if(process.env.MLSTACK_METRICS_PATH) fs.writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({schema_version:1,metrics:[{name:'val_acc',value:0.8,step:1}]}));`],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds', split: 'val', evaluation: 'ev' },
    timeout_seconds: 30,
    source_files: ['slow_train.js', 'eval.py'],
  });
  approve(store, baseRun.id);
  launch(store, baseRun.id);
  {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !['completed', 'failed'].includes(store.run(baseRun.id).status)) {
      await new Promise(r => setTimeout(r, 40));
    }
  }
  assert.equal(store.run(baseRun.id).status, 'completed');

  const aStudy = createAutonomousStudy(store, {
    title: 'R2 Provider & Revoke Lifecycle',
    hypothesis: 'Unverified provider blocked; revoke stops controller while active job completes',
    root_run_id: baseRun.id,
    command_template: [process.execPath, 'slow_train.js'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'ds', split: 'val', evaluation: 'ev' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['slow_train.js'],
    max_runs: 3,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 120,
  });
  approveAutonomousStudy(store, aStudy.id, undefined, { grantStoreDir: grantsDir });
  store.close();

  const adminToken = 'admin-secret-r2-prov-123456';

  // 1. Unverified non-mock adapter MUST fail closed with HTTP 409 on auto-mode/start.
  const unverifiedHandle = await createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    projectRoot: repo,
    mockAcp: false,
    adapter: {
      name: 'unverified-live-provider',
      async runTurn() {
        return { status: 'completed', summary: 'should never run', transcriptRef: null };
      },
    },
    adminToken,
    requireAuthForReads: true,
    browserLocal: false,
  });
  try {
    const pRes = await fetch(`${unverifiedHandle.url}/api/projects`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const projectId = ((await pRes.json()) as { projects: Array<{ id: string }> }).projects[0]!.id;
    const startRes = await fetch(`${unverifiedHandle.url}/api/projects/${projectId}/studies/${aStudy.id}/auto-mode/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 409);
    const body = (await startRes.json()) as { error?: string };
    assert.match(body.error ?? '', /has not been verified for unattended permission enforcement/i);
  } finally {
    await unverifiedHandle.close();
  }

  // 2. With an active detached job AND an active AutoModeController, POST /revoke stops AutoModeController
  // while letting the already-running detached job finish cleanly.
  let enteredTurn: (() => void) | null = null;
  const turnStarted = new Promise<void>(resolve => {
    enteredTurn = resolve;
  });
  const handle = await createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    projectRoot: repo,
    mockAcp: true,
    adapter: {
      name: 'barrier-mock',
      async runTurn(req) {
        enteredTurn?.();
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 4000);
          req.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        return { status: req.signal?.aborted ? 'cancelled' : 'completed', summary: 'done', transcriptRef: null };
      },
    },
    adminToken,
    requireAuthForReads: true,
    browserLocal: false,
  });
  onCleanup(() => handle.close());

  const pRes = await fetch(`${handle.url}/api/projects`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const projectId = ((await pRes.json()) as { projects: Array<{ id: string }> }).projects[0]!.id;

  // Launch an independent detached autonomous job and wait until worker transitions queued -> running.
  const runStore = new Store(repo);
  const activeRun = prepareAutonomousRun(
    runStore,
    aStudy.id,
    {
      name: 'active-detached-job',
      command: [process.execPath, 'slow_train.js'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'ds', split: 'val', evaluation: 'ev' },
      timeout_seconds: 30,
      source_files: ['slow_train.js'],
    },
    { grantStoreDir: grantsDir },
  );
  const launchedJob = launch(runStore, activeRun.id);
  {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && runStore.job(launchedJob.id).status === 'queued') {
      await new Promise(r => setTimeout(r, 30));
    }
  }

  // Start Auto Mode and wait until the controller turn is active.
  const startOk = await fetch(`${handle.url}/api/projects/${projectId}/studies/${aStudy.id}/auto-mode/start`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(startOk.status, 200);
  await turnStarted;

  // Revoke grant: controller must stop, active detached job must still finish with status='completed'!
  const revRes = await fetch(`${handle.url}/api/projects/${projectId}/studies/${aStudy.id}/revoke`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'Revoke during live auto mode' }),
  });
  assert.equal(revRes.status, 200);

  // Poll for Auto Mode loop inactive and detached job completed.
  const deadline = Date.now() + 8000;
  let loopActive = true;
  while (Date.now() < deadline) {
    const stRes = await fetch(`${handle.url}/api/projects/${projectId}/studies/${aStudy.id}/auto-mode`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const stJson = (await stRes.json()) as { auto_mode?: { loop_active?: boolean; status?: string } };
    loopActive = Boolean(stJson.auto_mode?.loop_active);
    const curRun = runStore.run(activeRun.id);
    if (!loopActive && (curRun.status === 'completed' || curRun.status === 'failed')) break;
    await new Promise(r => setTimeout(r, 50));
  }
  try {
    assert.equal(loopActive, false, 'revoke must stop active AutoModeController');
    assert.equal(runStore.run(activeRun.id).status, 'completed', 'active detached job must finish cleanly on revoke');
  } finally {
    runStore.close();
  }
});

test('R3 Desktop prepares drafts without execution and rejects stale or unauthorized control changes', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initFixtureRepo(dir);
  const store = new Store(repo);
  onCleanup(() => store.close());
  const study = createStudy(store, 'One history', 'Reuse this ledger');
  const adminToken = randomBytes(32).toString('hex');
  const daemon = await createDaemonServer({ projectRoot: repo, port: 0, mockAcp: true, adminToken });
  onCleanup(() => daemon.close());
  const post = (action: string, data: object, token = adminToken) =>
    fetch(`${daemon.url}/api/studies/${study.id}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': token, 'X-MLStack-Client': 'r3' },
      body: JSON.stringify(data),
    });
  for (const action of ['handoff', 'assisted-draft', 'contract-preview', 'contract-attach']) {
    assert.equal((await post(action, {}, daemon.coordinatorToken)).status, 403);
  }
  const draft = await post('assisted-draft', { proposal: makeFixtureSpec('one') });
  assert.equal(draft.status, 201, await draft.text());
  const transition_id = store.study(study.id).last_transition?.id;
  assert.ok(transition_id);
  const stale = await post('handoff', { to: 'interactive', transition_id: null });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { reason_code: string }).reason_code, 'controller_conflict');
  const config = {
    command_template: [process.execPath, 'train.js'], immutable_paths: ['eval.py'], mutable_paths: ['train.js'],
    max_runs: 3, max_wall_time_sec: 30, max_total_wall_time_sec: 90,
  };
  const seq = store.latestEventSeq();
  const preview = await post('contract-preview', { config, transition_id });
  assert.equal(preview.status, 200, await preview.text());
  assert.equal(store.latestEventSeq(), seq);
  const attached = await post('contract-attach', { config, transition_id });
  assert.equal(attached.status, 200, await attached.text());
  const current = store.study(study.id);
  assert.equal(current.config?.approved_at, null);
  assert.equal(current.last_transition?.reason_code, 'contract_attached');
  const switched = await post('handoff', { to: 'interactive', transition_id: current.last_transition?.id });
  assert.equal(switched.status, 200, await switched.text());
  assert.equal(store.study(study.id).workflow_mode, 'interactive');
  assert.equal(store.runsForStudy(study.id)[0]?.status, 'proposed');
  assert.equal(store.list('jobs').length, 0);
});

test('R4 supervised restart after client disconnect reattaches without repeating a dispatch or a charge', { timeout: 30_000 }, async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initFixtureRepo(dir);
  const store = new Store(repo);
  onCleanup(() => store.close());
  const baseline = createStudy(store, 'Baseline', 'Recovery baseline');
  const run = propose(store, baseline.id, makeFixtureSpec('baseline'));
  approve(store, run.id);
  launch(store, run.id);
  assert.equal((await waitForSettledRun(repo, run.id)).run.status, 'completed');
  const { id } = createAutonomousStudy(store, {
    title: 'Restart', hypothesis: 'Only one allocation', root_run_id: run.id,
    command_template: [process.execPath, '-e', `setTimeout(() => require('fs').writeFileSync(
      process.env.MLSTACK_METRICS_PATH, JSON.stringify({schema_version:1,metrics:[{name:'val_acc',value:0.9,step:1}]})), 2500)`],
    metric: 'val_acc', direction: 'maximize', protocol: run.spec.protocol,
    immutable_paths: ['eval.py'], mutable_paths: ['train.js'],
    max_runs: 1, max_wall_time_sec: 30, max_total_wall_time_sec: 30, sinks: [], sandbox: { mode: 'off' },
  });
  approveAutonomousStudy(store, id);
  // Use a real process so the persisted controller PID is dead after the simulated crash.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createDaemonServer } from '@mlstack/daemon';
    const daemon = await createDaemonServer({ projectRoot: process.argv[1], port: 0, mockAcp: true,
      adapter: { name: 'offline-restart', async runTurn() {
        return { status: 'proposed', summary: 'one', proposedRunSpec: {name: 'once', seed: 23}, transcriptRef: null };
      } } });
    const res = await fetch(daemon.url + '/api/studies/' + process.argv[2] + '/auto-mode/start', {
      method: 'POST', headers: { 'X-MLStack-Token': daemon.coordinatorToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({max_turns: 1, model: 'fixture-model', effort: 'high',
        max_transient_retries: 0, turn_timeout_sec: 87, wait_on_pause: false}),
    });
    if (!res.ok) throw new Error(await res.text());
    await res.text();
  `, repo, id], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const exit = once(child, 'exit');
  onCleanup(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exit; });
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && child.exitCode === null) {
    const candidate = store.runsForStudy(id)[0];
    if (candidate && store.jobFor(candidate.id)?.status === 'running') break;
    await new Promise(r => setTimeout(r, 30));
  }
  const candidate = store.runsForStudy(id)[0];
  assert.ok(candidate?.attempt_id && candidate.dispatch_id, stderr);
  const original = store.jobFor(candidate.id)!;
  assert.equal(original.status, 'running');
  child.kill('SIGKILL');
  await exit;
  const interrupted = store.getMeta('auto_mode_attempt:' + id)!;
  const restarted = await createDaemonServer({
    projectRoot: repo, port: 0, mockAcp: true, recoverStudyId: id,
    adapter: { name: 'offline-restart', async runTurn() { assert.fail('turn budget already spent'); } },
  });
  let closed = false;
  onCleanup(async () => { if (!closed) await restarted.close(); });
  const status = async () => {
    const response = await fetch(`${restarted.url}/api/studies/${id}/auto-mode`, {
      headers: { 'X-MLStack-Token': restarted.coordinatorToken },
    });
    return (await response.json() as {auto_mode: {loop_active: boolean; turn_timeout_sec: number; wait_on_pause: boolean;
      progress: {turn_limit: number; turns_started: number; retry_limit: number}; recovery: {
      attempt: {attempt_id: string; stop_reason: string; turns_started: number};
      jobs: {job_id: string; worker_verified: boolean; publication: object}[];
    }}}).auto_mode;
  };
  const attached = await status();
  assert.equal(attached.loop_active, true);
  assert.equal(attached.wait_on_pause, false);
  assert.equal(attached.turn_timeout_sec, 87);
  assert.equal(attached.progress.turn_limit, 1);
  assert.equal(attached.progress.turns_started, 1);
  assert.equal(attached.progress.retry_limit, 0);
  assert.equal(attached.recovery.jobs[0]?.worker_verified, true);
  assert.equal(attached.recovery.jobs[0]?.job_id, original.id);
  assert.equal(launch(store, candidate.id).id, original.id);
  const settled = await waitForSettledRun(repo, candidate.id);
  assert.equal(settled.run.status, 'completed');
  const end = Date.now() + 5000;
  while ((await status()).loop_active && Date.now() < end) await new Promise(r => setTimeout(r, 50));
  const final = (await status()).recovery;
  assert.equal(final.attempt.attempt_id, candidate.attempt_id);
  assert.equal(final.attempt.turns_started, 1);
  assert.equal(final.attempt.stop_reason, 'budget_exhausted');
  assert.equal(final.jobs.length, 1);
  assert.deepEqual(final.jobs[0]?.publication, {});
  assert.equal(studyBudgetUsage(store, id).runs_used, 1);
  assert.equal(store.events({ type: 'job.exited', aggregate_id: original.id }).length, 1);
  assert.equal(store.events({ type: 'metrics.ingested', aggregate_id: candidate.id }).length, 1);

  // Replay the interrupted ledger with an unverifiable supervisor in this disposable fixture.
  await restarted.close();
  closed = true;
  store.setMeta('auto_mode_attempt:' + id, interrupted);
  store.putJob({ ...original, worker: null, child: null });
  store.put('runs', candidate);
  const blocked = await createDaemonServer({
    projectRoot: repo, port: 0, mockAcp: true, recoverStudyId: id,
    adapter: { name: 'offline-restart', async runTurn() { assert.fail('unknown worker'); } },
  });
  onCleanup(() => blocked.close());
  const response = await fetch(`${blocked.url}/api/studies/${id}/auto-mode`, {
    headers: { 'X-MLStack-Token': blocked.coordinatorToken },
  });
  assert.equal(response.status, 200);
  const body = await response.json() as {auto_mode: {last_stopped_reason: string; recovery: {unresolved_job_ids: string[]}}};
  assert.equal(body.auto_mode.last_stopped_reason, 'recovery_blocked');
  assert.deepEqual(body.auto_mode.recovery.unresolved_job_ids, [original.id]);
  assert.equal(store.run(candidate.id).status, 'unknown');
  assert.equal(store.runsForStudy(id).length, 1);
  const scoped = await fetch(blocked.url + '/api/status?study=' + id, {
    headers: { 'X-MLStack-Token': blocked.coordinatorToken },
  });
  const view = await scoped.json() as {auto_mode: Record<string, {recovery_summary: {
    new_attempt_blocked: boolean; issues: object[]; review?: unknown;
  }}>};
  const summary = view.auto_mode[id]!.recovery_summary;
  assert.equal(summary.new_attempt_blocked, true);
  assert.equal(summary.review, undefined);
  assert.deepEqual(summary.issues, [{ run_id: candidate.id, kind: 'unresolved' }]);
});

async function setupRecoveryStudy(store: Store, repo: string) {
  const baseline = createStudy(store, 'Baseline', 'Offline fixture');
  const run = propose(store, baseline.id, makeFixtureSpec('baseline'));
  approve(store, run.id);
  launch(store, run.id);
  assert.equal((await waitForSettledRun(repo, run.id)).run.status, 'completed');
  const { id } = createAutonomousStudy(store, {
    title: 'Protect progress', hypothesis: 'Preserve the original budget', root_run_id: run.id,
    command_template: [process.execPath, 'train.js'], metric: 'val_acc', direction: 'maximize',
    protocol: run.spec.protocol, immutable_paths: ['eval.py'], mutable_paths: ['train.js'],
    max_runs: 3, max_wall_time_sec: 30, max_total_wall_time_sec: 90, sinks: [], sandbox: { mode: 'off' },
  });
  approveAutonomousStudy(store, id);
  return id;
}

test('Auto Mode rejects replayed progress and override attempts before restarting a stopped coordinator', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initFixtureRepo(dir);
  const store = new Store(repo);
  onCleanup(() => store.close());
  const id = await setupRecoveryStudy(store, repo);
  const key = 'auto_mode_attempt:' + id;
  let calls = 0;
  let duringTurn = '';
  const daemon = await createDaemonServer({ projectRoot: repo, port: 0, mockAcp: true,
    adapter: { name: 'offline-progress', async runTurn() {
      calls++;
      duringTurn = store.getMeta(key)!;
      return { status: 'completed', summary: 'No proposals', transcriptRef: null };
    } },
  });
  onCleanup(() => daemon.close());
  const start = (body: object) => fetch(daemon.url + '/api/studies/' + id + '/auto-mode/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': daemon.coordinatorToken },
    body: JSON.stringify(body),
  });
  const first = await start({ max_turns: 3, max_transient_retries: 1, turn_timeout_sec: 45, model: 'one' });
  assert.equal(first.status, 200, await first.text());
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && JSON.parse(store.getMeta(key) || '{}').phase !== 'stopped') {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const stopped = JSON.parse(store.getMeta(key)!);
  assert.equal(stopped.phase, 'stopped');
  assert.equal(calls, 1);
  const recover_attempt_id = stopped.attempt_id;
  const snapshot = JSON.parse(duringTurn);
  assert.equal(snapshot.phase, 'model');
  const eventSeq = store.latestEventSeq();
  for (const [ledger, body] of [
    [snapshot, {}],
    [{ ...snapshot, phase: 'waiting', turns_started: 0 }, {}],
    [{ ...snapshot, turn_limit: 200 }, {}],
    [{ ...snapshot, model: 'two' }, { model: 'two' }],
    [stopped, { turn_timeout_sec: 3600 }],
  ] as const) {
    store.setMeta(key, JSON.stringify(ledger));
    const response = await start({ recover_attempt_id, ...body });
    assert.equal(response.status, 409, await response.text());
    assert.equal(store.latestEventSeq(), eventSeq);
    assert.equal(calls, 1);
    assert.equal(store.runsForStudy(id).length, 0);
  }
});

test('Desktop reviews exact interrupted progress across restarts without replaying an uncertain model call', { timeout: 20_000 }, async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initFixtureRepo(dir);
  const store = new Store(repo);
  onCleanup(() => store.close());
  const id = await setupRecoveryStudy(store, repo);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createDaemonServer } from '@mlstack/daemon';
    const daemon = await createDaemonServer({ projectRoot: process.argv[1], port: 0, mockAcp: true,
      adapter: { name: 'offline-progress', async runTurn() { process.exit(23); } } });
    const res = await fetch(daemon.url + '/api/studies/' + process.argv[2] + '/auto-mode/start', {
      method: 'POST', headers: { 'X-MLStack-Token': daemon.coordinatorToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ max_turns: 8, model: 'frozen', effort: 'high', turn_timeout_sec: 45, wait_on_pause: false }),
    });
    if (!res.ok) throw new Error(await res.text());
  `, repo, id], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000 });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const [exit] = await once(child, 'exit');
  assert.equal(exit, 23, stderr);
  const adminToken = randomBytes(32).toString('hex');
  let calls = 0;
  const open = () => createDaemonServer({ projectRoot: repo, port: 0, mockAcp: true, adminToken,
    adapter: { name: 'offline-progress', async runTurn() { calls++; assert.fail('unexpected retry'); } },
  });
  let daemon = await open();
  onCleanup(() => daemon.close());
  const status = async (token = adminToken) => {
    const response = await fetch(daemon.url + '/api/status?study=' + id, { headers: { 'X-MLStack-Token': token } });
    assert.equal(response.status, 200);
    const body = await response.json() as { auto_mode: Record<string, {state: string; last_stopped_reason: string;
      progress: {phase: string; turns_started: number}; recovery_summary: {
        state: string; attempt_id: string; review?: { revision: string; provider: string; model: string;
          effort: string; turn_timeout_sec: number; wait_on_pause: boolean };
      }}>; jobs: object[] };
    assert.deepEqual(body.jobs, [], 'baseline jobs in a different study are out of scope');
    return body.auto_mode[id]!;
  };
  const seq = store.latestEventSeq();
  const interrupted = await status();
  assert.equal(interrupted.progress?.phase, 'model');
  assert.equal(interrupted.progress.turns_started, 1);
  const summary = interrupted.recovery_summary;
  assert.equal(summary.state, 'interrupted');
  assert.equal(summary.review?.provider, 'mock');
  assert.equal(summary.review.model, 'frozen');
  assert.equal(summary.review.effort, 'high');
  assert.equal(summary.review.turn_timeout_sec, 45);
  assert.equal(summary.review.wait_on_pause, false);
  assert.ok(summary.review.revision);
  assert.doesNotMatch(JSON.stringify(interrupted), /grant_id|transition_id|lease_token/);
  assert.equal((await status(daemon.coordinatorToken)).recovery_summary.review, undefined);
  const start = (revision: string, token = adminToken) => fetch(daemon.url + '/api/studies/' + id + '/auto-mode/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': token },
    body: JSON.stringify({ recover_attempt_id: summary.attempt_id, expected_recovery_revision: revision }),
  });
  assert.equal((await start(summary.review.revision, daemon.coordinatorToken)).status, 403);
  assert.equal((await start('0'.repeat(64))).status, 409);
  assert.equal(store.latestEventSeq(), seq);
  const accepted = await start(summary.review.revision);
  assert.equal(accepted.status, 200, await accepted.text());
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (await status()).state !== 'stopped') await new Promise(r => setTimeout(r, 25));
  assert.equal((await start(summary.review.revision)).status, 409, 'review cannot be replayed');
  await daemon.close();
  daemon = await open();
  const final = await status();
  assert.equal(final.state, 'stopped');
  assert.equal(final.last_stopped_reason, 'interrupted_model');
  assert.equal(final.progress.turns_started, 1);
  assert.equal(final.recovery_summary.state, 'stopped');
  assert.equal(final.recovery_summary.review, undefined);
  const key = 'auto_mode_attempt:' + id;
  const saved = JSON.parse(store.getMeta(key)!);
  for (const patch of [{ updated_at: {} }, { turn_limit: 0, turns_started: 0 }, { stop_reason: [] }, { protocol_epoch: -1 }]) {
    store.setMeta(key, JSON.stringify({ ...saved, ...patch }));
    assert.equal((await status()).recovery_summary.state, 'invalid');
  }
  assert.equal(calls, 0);
  assert.equal(store.runsForStudy(id).length, 0);
});

test('Stopping or pausing a coordinator in the GPU queue never creates a replacement attempt', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initFixtureRepo(dir);
  const store = new Store(repo);
  onCleanup(() => store.close());
  const study = await setupRecoveryStudy(store, repo);
  const controller = new AutoModeController();
  onCleanup(() => controller.stopAll());
  const start = () => controller.start(repo, study,
    { name: 'queue', async runTurn() { assert.fail('No free devices'); } },
    { canSchedule: () => false, waitOnPause: false });
  const key = 'auto_mode_attempt:' + study;
  assert.ok(start().queue_reason);
  assert.equal(await controller.stopAndWait(study), true);
  assert.equal(store.getMeta(key) ?? null, null);
  assert.equal(controller.getStatus(study).last_stopped_reason, 'aborted');
  assert.ok(start().queue_reason);
  pauseStudy(store, study, 'Check progress');
  const deadline = Date.now() + 2000;
  while (controller.getStatus(study).loop_active && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
  assert.equal(controller.getStatus(study).last_stopped_reason, 'paused');
  assert.equal(store.getMeta(key) ?? null, null);
  assert.equal(store.runsForStudy(study).length, 0);
});

test('fresh Desktop Auto Mode rechecks the reviewed memory and keeps the autonomous prompt intact', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initFixtureRepo(dir);
  const store = new Store(repo);
  onCleanup(() => store.close());
  const id = await setupRecoveryStudy(store, repo);
  const adminToken = randomBytes(32).toString('hex');
  const digest = 'a'.repeat(64);
  const block = '\nReview small batches first.';
  let previews = 0;
  const prompts: string[][] = [];
  const daemon = await createDaemonServer({
    projectRoot: repo, port: 0, mockAcp: true, adminToken,
    adapter: { name: 'offline-memory', async runTurn(request) {
      prompts.push([request.prompt, request.statePacket.prompt]);
      return { status: 'completed', summary: 'No proposals', transcriptRef: null };
    } },
    memory: () => ({
      browse: () => assert.fail(), record: () => assert.fail(), forget: () => assert.fail(),
      research: {
        save: () => assert.fail(), forget: () => assert.fail(), library: () => assert.fail(),
        preview(studyId, scope, query, allowed) {
          assert.equal(studyId, id);
          assert.equal(query, '');
          previews++;
          assert.deepEqual(allowed, previews === 3 ? new Set(['reviewed']) : undefined);
          return { block, scope, digest, included: [{ id: 'reviewed', title: 'Example', reason: 'Pinned' }], omitted: [], budget: 4000 };
        },
      },
    }),
  });
  onCleanup(() => daemon.close());
  const start = (token: string, hash = digest) => fetch(daemon.url + '/api/studies/' + id + '/auto-mode/start', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': token },
    body: JSON.stringify({ recall: { scope: 'pinned', digest: hash }, max_turns: 1 }),
  });
  assert.equal((await start(daemon.coordinatorToken)).status, 403);
  assert.equal(previews, 0);
  assert.equal((await start(adminToken, 'wrong')).status, 409);
  assert.equal(prompts.length, 0);
  const response = await start(adminToken);
  assert.equal(response.status, 200, await response.text());
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !prompts.length) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(previews, 3);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]![0]!.endsWith(block));
  assert.equal(prompts[0]![0], prompts[0]![1]);
  assert.ok(!store.getMeta('auto_mode_attempt:' + id)?.includes(block.trim()));
});

test('changed research context stops cleanly without charging a model turn', async t => {
  const { dir, onCleanup } = withIsolatedState(t);
  const repo = initFixtureRepo(dir);
  const store = new Store(repo);
  onCleanup(() => store.close());
  const study = await setupRecoveryStudy(store, repo);
  const controller = new AutoModeController();
  onCleanup(() => controller.stopAll());
  const events: string[] = [];
  let calls = 0;
  controller.start(repo, study, { name: 'test', async runTurn() {
    calls++;
    return { status: 'completed', summary: 'Unexpected', transcriptRef: null };
  } }, {
    maxTurns: 2,
    recall() { throw new Error('private memory failure'); },
    onAutoModeEvent(_, event) { events.push(event.type === 'stopped' ? event.reason : event.type); },
  });
  const deadline = Date.now() + 5000;
  while (controller.getStatus(study).loop_active && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
  assert.equal(calls, 0);
  const status = controller.getStatus(study);
  assert.equal(status.last_stopped_reason, 'research_context_changed');
  assert.match(status.last_error!, /Review memory/);
  assert.doesNotMatch(status.last_error!, /private memory failure/);
  assert.ok(events.includes('research_context_changed'));
  assert.ok(!events.includes('turn_started'));
  const attempt = JSON.parse(store.getMeta('auto_mode_attempt:' + study)!);
  assert.equal(attempt.phase, 'stopped');
  assert.equal(attempt.turns_started, 0);
  assert.equal(attempt.stop_reason, 'research_context_changed');
});
