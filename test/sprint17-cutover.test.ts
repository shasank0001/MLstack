import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  approve,
  createAutonomousStudy,
  createStudy,
  evaluateStudyReadiness,
  importExternalRun,
  launch,
  propose,
  proposeStudyUnlock,
  runDirectory,
  Store,
  type CreateAutonomousStudyInput,
} from '@mlstack/engine';
import type { AgentAdapter } from '@mlstack/autonomy';
import { createWorkbenchServer, type WorkbenchServerHandle } from '../apps/workbench/server/index.js';
import { History } from '@mlstack/daemon';
import { parseAcpSessionConfig } from '../integrations/agents/antigravity/protocol.js';
import { desktopSession, commitGitFixture, settled, spec, until } from './fixtures.js';

function makeApi(server: WorkbenchServerHandle, clientId = 'tab-s17') {
  return async (path: string, body?: object, expected = 200) => {
    const res = await fetch(server.url + '/api' + path, {
      headers: { 'X-MLStack-Token': server.token, 'X-MLStack-Client': clientId },
      ...(body !== undefined ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json()) as Record<string, any>;
    assert.equal(res.status, expected, `${path} -> ${res.status}: ${JSON.stringify(data)}`);
    return data;
  };
}

function createGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.gitignore'), '.mlstack/\n*.patch\n');
  writeFileSync(join(dir, 'model.py'), '# model\n');
  writeFileSync(join(dir, 'train.py'), 'LR = 0.01\n');
  writeFileSync(join(dir, 'eval.py'), 'EVAL_VERSION = 1\n');
  commitGitFixture(dir);
}

function makeAutonomousInput(
  title: string,
  hypothesis: string,
  overrides: Partial<CreateAutonomousStudyInput> = {},
): CreateAutonomousStudyInput {
  return {
    title,
    hypothesis,
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    command_template: [
      process.execPath,
      '-e',
      "const fs=require('fs');const p=process.env.MLSTACK_METRICS_PATH;fs.writeFileSync(p,JSON.stringify({schema_version:1,metrics:[{name:'accuracy',step:1,value:0.86}]}));",
    ],
    metric: 'accuracy',
    direction: 'maximize',
    max_runs: 6,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 300,
    max_concurrent_runs: 1,
    ...overrides,
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('Sprint 17 (1): E2E qualification across two disposable repos (--mock-acp, onboarding, chat persistence, Auto Mode, unlock, inspector, apply)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s17-e2e-'));
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, 'state');
  let server: WorkbenchServerHandle | null = null;
  t.after(async () => {
    if (server) await server.close();
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  });

  // Repo A: initialized repo with verified baseline + autonomous study + candidate run on worktree
  const repoA = join(dir, 'repo-alpha');
  createGitRepo(repoA);
  const storeA = new Store(repoA);
  const interactiveStudy = createStudy(storeA, 'Baseline Prep', 'Establish verified baseline');
  const baseRun = propose(storeA, interactiveStudy.id, {
    ...spec("require('node:fs').writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({schema_version:1,metrics:[{name:'accuracy',step:10,value:0.74}]}));"),
    name: 'baseline-v1',
  });
  approve(storeA, baseRun.id);
  launch(storeA, baseRun.id);
  await settled(storeA, baseRun.id);

  const autoStudy = createAutonomousStudy(
    storeA,
    makeAutonomousInput('LR Optimization', 'Improve accuracy over baseline', {
      root_run_id: baseRun.id,
      command_template: [
        process.execPath,
        '-e',
        "const fs=require('fs');const src=fs.readFileSync('train.py','utf8');const acc=src.includes('0.005')?0.91:0.78;fs.writeFileSync(process.env.MLSTACK_METRICS_PATH,JSON.stringify({schema_version:1,metrics:[{name:'accuracy',step:1,value:acc-0.05},{name:'accuracy',step:10,value:acc}]}));",
      ],
    }),
  );

  // Create a verified better candidate run on its own worktree branch so Morning Summary & Apply can be qualified
  const candRun = importExternalRun(storeA, autoStudy.id, {
    schema_version: 1,
    name: 'candidate-lr-005',
    evidence_provenance: 'reproduced',
    metric: 'accuracy',
    direction: 'maximize',
    protocol: spec().protocol,
    metrics: [
      { name: 'accuracy', step: 1, value: 0.86 },
      { name: 'accuracy', step: 10, value: 0.91 },
    ],
    seed: 1,
    protocol_epoch: 1,
  });
  const candBranch = `mlstack/run-${candRun.id}`;
  const baseHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoA, encoding: 'utf8' }).trim();
  const wtDir = join(dir, 'cand-wt');
  execFileSync('git', ['worktree', 'add', '-b', candBranch, wtDir, autoStudy.base_ref!], { cwd: repoA, stdio: 'ignore' });
  writeFileSync(join(wtDir, 'train.py'), 'LR = 0.005\n');
  execFileSync('git', ['add', 'train.py'], { cwd: wtDir, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'tune lr'], {
    cwd: wtDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repoA, stdio: 'ignore' });
  const doneCand = storeA.run(candRun.id);
  doneCand.parent_run_id = baseRun.id;
  doneCand.worktree_branch = candBranch;
  doneCand.protocol_epoch = 1;
  storeA.put('runs', doneCand);
  storeA.close();

  // Repo B: fresh uninitialized repository
  const repoB = join(dir, 'repo-beta');
  mkdirSync(repoB, { recursive: true });
  writeFileSync(join(repoB, 'README.md'), '# Beta ML Repo\n');

  server = await createWorkbenchServer({ projectRoot: repoA, port: 0, mockAcp: true });
  let api = makeApi(server);

  const reg = await api('/projects');
  const pidA = reg.launch as string;
  assert.equal(server.acpMode, 'mock');
  assert.equal(reg.warning, undefined);

  // Register Repo B and verify onboarding conversation does NOT touch Repo B
  const addedB = await api('/projects', { root: repoB, confirmed: true }, 201);
  const pidB = addedB.id as string;
  assert.equal((await api(`/projects/${pidB}/overview`)).initialized, false);
  const onboardThread = await api(`/projects/${pidB}/threads`, { title: 'Beta Onboarding', study_id: null }, 201);
  const onboardTurn = await api(`/projects/${pidB}/chat/turn`, {
    thread_id: onboardThread.id,
    client_id: 'tab-s17',
    turn_id: 'turn-b-discuss-1',
    study_id: null,
    mode: 'discuss',
    prompt: 'Map this repository read-only.',
  });
  assert.equal(onboardTurn.result.status, 'completed');
  assert.deepEqual(readdirSync(repoB), ['README.md'], 'Onboarding Discuss must not touch uninitialized repo');

  // Explicit setup initializes Repo B while preserving onboarding thread
  await api(`/projects/${pidB}/setup`, { confirmed: true });
  assert.equal(existsSync(join(repoB, '.mlstack', 'ledger.db')), true);
  assert.equal((await api(`/projects/${pidB}/overview`)).initialized, true);
  assert.equal((await api(`/projects/${pidB}/threads/${onboardThread.id}`)).id, onboardThread.id);

  // Interactive Discuss / Plan / Act chat & private history persistence on Repo A
  const studyThread = await api(`/projects/${pidA}/threads`, { title: 'LR Study Chat', study_id: autoStudy.id }, 201);
  await api(`/projects/${pidA}/chat/turn`, {
    thread_id: studyThread.id,
    client_id: 'tab-s17',
    turn_id: 'turn-a-discuss',
    study_id: autoStudy.id,
    mode: 'discuss',
    prompt: 'Check contract readiness in discuss mode.',
  });
  assert.equal((await api(`/projects/${pidA}/threads/${studyThread.id}`)).unsaved, true);
  await api(`/projects/${pidA}/threads/${studyThread.id}/save`, { draft: 'follow-up draft', mode: 'plan' });
  await api(`/projects/${pidA}/chat/turn`, {
    thread_id: studyThread.id,
    client_id: 'tab-s17',
    turn_id: 'turn-a-plan',
    study_id: autoStudy.id,
    mode: 'plan',
    prompt: 'Plan next learning rate experiment.',
  });
  await api(`/projects/${pidA}/chat/turn`, {
    thread_id: studyThread.id,
    client_id: 'tab-s17',
    turn_id: 'turn-a-act',
    study_id: autoStudy.id,
    mode: 'act',
    prompt: 'Prepare candidate change in act mode.',
  });
  assert.equal(
    existsSync(join(repoA, '.mlstack', 'transcripts')),
    false,
    'Interactive workbench chat must never write .mlstack/transcripts into the repo',
  );

  // Restart workbench server and confirm private history + multi-project registry recover cleanly
  await server.close();
  server = await createWorkbenchServer({ ...desktopSession(), projectRoot: repoA, port: 0, mockAcp: true });
  api = makeApi(server);
  const regAfterRestart = await api('/projects');
  assert.equal(regAfterRestart.projects.length, 2);
  const restoredThread = await api(`/projects/${pidA}/threads/${studyThread.id}`);
  assert.equal(restoredThread.messages.length, 6, 'Discuss (saved) + Plan + Act = 3 turns (6 messages)');
  assert.equal(restoredThread.draft, 'follow-up draft');
  assert.equal(restoredThread.mode, 'plan');

  // Readiness & Approval (approval alone launches nothing)
  const readinessBefore = await api(`/projects/${pidA}/studies/${autoStudy.id}/readiness`);
  assert.equal(readinessBefore.approved, false);
  assert.equal(readinessBefore.can_start_auto_mode, false);
  const prepApprove = await api(`/projects/${pidA}/studies/${autoStudy.id}/approve/prepare`, {});
  await api(`/projects/${pidA}/studies/${autoStudy.id}/approve`, {
    confirmed: true,
    approval_id: prepApprove.approval_id,
    ...prepApprove.binding,
  });
  const readinessAfter = await api(`/projects/${pidA}/studies/${autoStudy.id}/readiness`);
  assert.equal(readinessAfter.approved, true);
  assert.equal(readinessAfter.can_start_auto_mode, true);
  assert.equal((await api(`/projects/${pidA}/status`)).jobs.filter((j: any) => j.status === 'running').length, 0);

  // Auto Mode: Start -> Pause -> Steer -> Resume -> Stop
  const started = await api(`/projects/${pidA}/studies/${autoStudy.id}/auto-mode/start`, { max_turns: 2, poll_interval_ms: 50 });
  assert.ok(started.auto_mode);
  await api(`/projects/${pidA}/studies/${autoStudy.id}/pause`, { reason: 'Reviewing curve' });
  await api(`/projects/${pidA}/studies/${autoStudy.id}/steer`, { note: 'Prefer weight decay 0.01 next' });
  await api(`/projects/${pidA}/studies/${autoStudy.id}/resume`, { reason: 'Continue after steer' });
  const stopped = await api(`/projects/${pidA}/studies/${autoStudy.id}/auto-mode/stop`, {});
  assert.ok(stopped.auto_mode);

  // Experiment Inspector + Compare Runs + Morning Summary (read-only) + Branch-only Apply
  const runList = await api(`/projects/${pidA}/runs?study=${autoStudy.id}`);
  assert.ok(runList.runs.some((r: any) => r.id === candRun.id));
  const detail = await api(`/projects/${pidA}/runs/${candRun.id}?study=${autoStudy.id}`);
  assert.equal(detail.run.id, candRun.id);
  const cmp = await api(
    `/projects/${pidA}/compare?study=${autoStudy.id}&baseline=${baseRun.id}&candidate=${candRun.id}&aggregation=final`,
  );
  assert.equal(cmp.metric, 'accuracy');
  assert.ok(cmp.delta > 0.1);

  const decision = await api(`/projects/${pidA}/studies/${autoStudy.id}/decision`);
  assert.equal(decision.report.recommended_run?.id, candRun.id);
  assert.equal(
    readdirSync(join(repoA, '.mlstack')).some(f => f.endsWith('.patch')),
    false,
    'Read-only morning summary must not write .patch files',
  );

  // Branch-only Apply: main and HEAD remain completely untouched
  const prepApply = await api(`/projects/${pidA}/studies/${autoStudy.id}/apply/prepare`, { run_id: candRun.id });
  const applied = await api(`/projects/${pidA}/studies/${autoStudy.id}/apply`, {
    confirmed: true,
    approval_id: prepApply.approval_id,
    ...prepApply.binding,
  });
  assert.equal(applied.applied, true);
  assert.equal(applied.result.branch, `mlstack/apply-${candRun.id}`);
  assert.match(applied.result.commit, /^[0-9a-f]{40}$/);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoA, encoding: 'utf8' }).trim(), baseHead);
  assert.equal(readFileSync(join(repoA, 'train.py'), 'utf8'), 'LR = 0.01\n');
  assert.equal(
    execFileSync('git', ['show', `${applied.result.branch}:train.py`], { cwd: repoA, encoding: 'utf8' }),
    'LR = 0.005\n',
  );

  // Unlock review (propose -> bound approve -> epoch 1 -> 2)
  const storeUnlock = new Store(repoA);
  const patchPath = join(repoA, 'fix-eval.patch');
  writeFileSync(
    patchPath,
    [
      'diff --git a/eval.py b/eval.py',
      '--- a/eval.py',
      '+++ b/eval.py',
      '@@ -1 +1 @@',
      '-EVAL_VERSION = 1',
      '+EVAL_VERSION = 2',
      '',
    ].join('\n'),
  );
  proposeStudyUnlock(storeUnlock, autoStudy.id, 'fix-eval.patch', 'Fix eval bug');
  storeUnlock.close();
  const prepUnlock = await api(`/projects/${pidA}/studies/${autoStudy.id}/approve-unlock/prepare`, {});
  assert.deepEqual(prepUnlock.binding.affected_paths, ['eval.py']);
  const unlocked = await api(`/projects/${pidA}/studies/${autoStudy.id}/approve-unlock`, {
    confirmed: true,
    approval_id: prepUnlock.approval_id,
    ...prepUnlock.binding,
  });
  assert.equal(unlocked.approved, true);
  assert.equal(unlocked.result.study.protocol_epoch, 2);
});

test('Sprint 17 (2): storage migration failure, newer schema, and in-repo XDG_STATE_HOME fall back to Temporary session (no Auto Mode, no in-repo writes)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s17-storage-'));
  const prevXdg = process.env.XDG_STATE_HOME;
  let server: WorkbenchServerHandle | null = null;
  t.after(async () => {
    if (server) await server.close();
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  });

  const repo = join(dir, 'repo');
  createGitRepo(repo);
  const store = new Store(repo);
  const s0 = createStudy(store, 'Base', 'Base');
  const baseRun = propose(store, s0.id, spec());
  approve(store, baseRun.id);
  launch(store, baseRun.id);
  await settled(store, baseRun.id);
  const autoStudy = createAutonomousStudy(store, makeAutonomousInput('Auto', 'Test', { root_run_id: baseRun.id }));
  const ready = evaluateStudyReadiness(store, autoStudy.id);
  assert.equal(ready.readiness, 'partially_ready');
  assert.equal(ready.approved, false);
  store.close();

  // Case A: Forced v1 -> v2 migration failure (user_version=1 but last_thread column already exists)
  const stateFail = join(dir, 'state-migration-fail');
  process.env.XDG_STATE_HOME = stateFail;
  const seed = new History(repo, 'seed');
  seed.db.exec('PRAGMA user_version=1'); // last_thread already exists -> ALTER TABLE fails during migration
  const dbPath = seed.file!;
  seed.db.close();
  const beforeBytes = readFileSync(dbPath);

  server = await createWorkbenchServer({ ...desktopSession(), projectRoot: repo, port: 0, mockAcp: true });
  assert.match(server.storageWarning ?? '', /Temporary session/);
  assert.deepEqual(readFileSync(dbPath), beforeBytes, 'Failed migration must leave original DB untouched');
  const apiA = makeApi(server);
  const regA = await apiA('/projects');
  assert.match(regA.warning ?? '', /Temporary session/);
  const pidA = regA.launch as string;

  // Approve study then confirm Auto Mode is REFUSED (409) in temporary session
  const prep = await apiA(`/projects/${pidA}/studies/${autoStudy.id}/approve/prepare`, {});
  await apiA(`/projects/${pidA}/studies/${autoStudy.id}/approve`, {
    confirmed: true,
    approval_id: prep.approval_id,
    ...prep.binding,
  });
  const blockedStart = await apiA(`/projects/${pidA}/studies/${autoStudy.id}/auto-mode/start`, {}, 409);
  assert.match(String(blockedStart.error), /private project registry/i);

  // Confirm no workbench.sqlite or transcripts written inside the repository
  const repoFilesBefore = readdirSync(repo).sort();
  const threadA = await apiA(`/projects/${pidA}/threads`, { title: 'Temp Chat', study_id: autoStudy.id }, 201);
  await apiA(`/projects/${pidA}/chat/turn`, {
    thread_id: threadA.id,
    client_id: 'tab-s17',
    turn_id: 'temp-turn-1',
    study_id: autoStudy.id,
    mode: 'discuss',
    prompt: 'Hello in temporary session',
  });
  assert.deepEqual(readdirSync(repo).sort(), repoFilesBefore);
  assert.equal(existsSync(join(repo, '.mlstack', 'workbench.sqlite')), false);
  await server.close();
  server = null;

  // Case B: In-repository XDG_STATE_HOME rejected -> Temporary session, zero in-repo private DB writes
  process.env.XDG_STATE_HOME = join(repo, 'private-inside-repo');
  server = await createWorkbenchServer({ projectRoot: repo, port: 0, mockAcp: true });
  assert.match(server.storageWarning ?? '', /Unsafe state location or inside a repository/);
  assert.equal(existsSync(join(repo, 'private-inside-repo')), false);
  const apiB = makeApi(server);
  const pidB = (await apiB('/projects')).launch as string;
  await apiB(`/projects/${pidB}/studies/${autoStudy.id}/auto-mode/start`, {}, 409);
  await server.close();
  server = null;
});

test('Sprint 17 (3): provider/ACP failure sanitization, Stop without agent, and active detached jobs surviving server close/switch', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s17-resilience-'));
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, 'state');
  let server: WorkbenchServerHandle | null = null;
  let detachedRunId: string | null = null;
  const repoA = join(dir, 'repo-a');
  const repoB = join(dir, 'repo-b');
  t.after(async () => {
    if (server) await server.close();
    if (detachedRunId && existsSync(join(repoA, '.mlstack', 'ledger.db'))) {
      const cleanupStore = new Store(repoA);
      try {
        const job = cleanupStore.jobFor(detachedRunId);
        const wpid = job?.worker?.pid;
        if (wpid && isPidAlive(wpid)) {
          try { process.kill(-wpid, 'SIGTERM'); } catch { /* ignore */ }
          try { process.kill(wpid, 'SIGTERM'); } catch { /* ignore */ }
        }
      } finally {
        cleanupStore.close();
      }
    }
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  });

  createGitRepo(repoA);
  createGitRepo(repoB);
  new Store(repoB).close();

  const storeA = new Store(repoA);
  const studyA = createStudy(storeA, 'Resilience Study', 'Verify failures and detached jobs');
  const longRun = propose(storeA, studyA.id, {
    ...spec(),
    name: 'long-detached-job',
    command: [
      process.execPath,
      '-e',
      "setTimeout(() => { require('fs').writeFileSync('metrics.json', JSON.stringify({metrics:[{name:'accuracy',step:1,value:0.8}]})); }, 30000);",
    ],
  });
  detachedRunId = longRun.id;
  approve(storeA, longRun.id);
  launch(storeA, longRun.id);
  await until(() => Boolean(storeA.jobFor(longRun.id)?.worker?.pid), 5000);
  const launchedPid = storeA.jobFor(longRun.id)!.worker!.pid;
  assert.ok(isPidAlive(launchedPid), 'Detached supervisor must start alive');
  storeA.close();

  // Failing ACP adapter injecting raw stderr / RPC secret markers
  const failingAdapter: AgentAdapter = {
    name: 'failing-acp',
    async runTurn() {
      throw new Error('JSON-RPC -32000 subprocess stderr: PRIVATE_STDERR_SECRET_17 token=sk-live-secret-99');
    },
  };

  server = await createWorkbenchServer({ projectRoot: repoA, port: 0, adapter: failingAdapter });
  let api = makeApi(server);
  const reg = await api('/projects');
  const pidA = reg.launch as string;
  const pidB = (await api('/projects', { root: repoB, confirmed: true }, 201)).id as string;

  // Failing chat turn returns bounded 502 without leaking raw stderr/RPC markers
  const th = await api(`/projects/${pidA}/threads`, { title: 'Fail Chat', study_id: studyA.id }, 201);
  const failedChat = await api(
    `/projects/${pidA}/chat/turn`,
    {
      thread_id: th.id,
      client_id: 'tab-s17',
      turn_id: 'fail-turn-1',
      study_id: studyA.id,
      mode: 'discuss',
      prompt: 'Trigger ACP failure',
    },
    502,
  );
  assert.doesNotMatch(JSON.stringify(failedChat), /PRIVATE_STDERR_SECRET_17|sk-live-secret-99|-32000/);

  // Stop Auto Mode still responds cleanly even when agent fails / is unavailable
  const stopRes = await api(`/projects/${pidA}/studies/${studyA.id}/auto-mode/stop`, {});
  assert.equal(stopRes.auto_mode.running, false);

  // Switch to Repo B, then close workbench completely -> detached job on Repo A MUST survive!
  await api(`/projects/${pidB}/overview`);
  await server.close();
  server = null;
  assert.equal(isPidAlive(launchedPid!), true, 'Detached job must survive workbench server close');

  // Reopen workbench -> job is still active and cancellable with project+study ownership enforcement
  server = await createWorkbenchServer({ projectRoot: repoA, port: 0, mockAcp: true });
  api = makeApi(server);
  const statusA = await api(`/projects/${pidA}/status`);
  const activeJob = statusA.jobs.find((j: any) => j.run_id === longRun.id);
  assert.ok(activeJob && (activeJob.status === 'running' || activeJob.status === 'starting'));

  // Cross-project, wrong-study, and orphan cancellation rejected (409)
  await api(`/projects/${pidB}/runs/${longRun.id}/cancel`, { project_id: pidA, study_id: studyA.id }, 409);
  await api(`/projects/${pidA}/runs/${longRun.id}/cancel`, { project_id: pidA, study_id: 'wrong-study' }, 409);
  await api(`/projects/${pidA}/runs/${longRun.id}/cancel`, { project_id: pidA, study_id: studyA.id, orphan: true }, 409);

  // Valid individual run cancellation succeeds cleanly
  const cancelled = await api(`/projects/${pidA}/runs/${longRun.id}/cancel`, { study_id: studyA.id });
  assert.ok(cancelled.cancellation_state === 'requested' || cancelled.cancellation_state === 'terminated');

  // Wait for worker termination so temp dir cleanup is deterministic
  const waitStore = new Store(repoA);
  try {
    await settled(waitStore, longRun.id);
  } finally {
    waitStore.close();
  }
  await until(() => !isPidAlive(launchedPid!), 5000);
});

test('Sprint 17 (4): multi-project isolation preserves private history, background projects, ledger schemas 2 & 3, evidence hashes, and detached jobs without redirecting launch scope', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s17-rollback-'));
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, 'state');
  let server: WorkbenchServerHandle | null = null;
  let bgRunId: string | null = null;
  const repoLaunch = join(dir, 'repo-launch-v3');
  const repoBg = join(dir, 'repo-bg-v2');
  t.after(async () => {
    if (server) await server.close();
    if (bgRunId && existsSync(join(repoBg, '.mlstack', 'ledger.db'))) {
      const cleanupStore = new Store(repoBg);
      try {
        const job = cleanupStore.jobFor(bgRunId);
        const wpid = job?.worker?.pid;
        if (wpid && isPidAlive(wpid)) {
          try { process.kill(-wpid, 'SIGTERM'); } catch { /* ignore */ }
          try { process.kill(wpid, 'SIGTERM'); } catch { /* ignore */ }
        }
      } finally {
        cleanupStore.close();
      }
    }
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  });

  // Launch repo: Ledger schema 3 with verified run + evidence hashes
  createGitRepo(repoLaunch);
  const storeLaunch = new Store(repoLaunch);
  const studyLaunch = createStudy(storeLaunch, 'Launch Study v3', 'Schema 3 baseline');
  const runLaunch = propose(storeLaunch, studyLaunch.id, { ...spec(), name: 'launch-v3-run' });
  approve(storeLaunch, runLaunch.id);
  launch(storeLaunch, runLaunch.id);
  await settled(storeLaunch, runLaunch.id);
  const launchSchema = (
    storeLaunch.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }
  ).value;
  assert.equal(launchSchema, '3');
  const launchRunRec = storeLaunch.run(runLaunch.id);
  const launchMetricsRaw = readFileSync(join(runDirectory(storeLaunch, runLaunch.id), 'metrics.json'), 'utf8');
  const launchHashesBefore = {
    capture_sha256: launchRunRec.capture?.sha256 ?? null,
    metrics_sha256: createHash('sha256').update(launchMetricsRaw).digest('hex'),
    metrics: launchMetricsRaw,
  };
  assert.ok(launchHashesBefore.capture_sha256, 'Launch schema 3 run must have capture evidence hash');
  storeLaunch.close();

  // Background repo: authentic Schema 2 ledger (downgraded from fresh init before read-only rollback check)
  createGitRepo(repoBg);
  const storeBg = new Store(repoBg);
  const studyBg = createStudy(storeBg, 'Background Study v2', 'Schema 2 preservation');
  const runBgDone = propose(storeBg, studyBg.id, { ...spec(), name: 'bg-v2-done' });
  approve(storeBg, runBgDone.id);
  launch(storeBg, runBgDone.id);
  await settled(storeBg, runBgDone.id);
  const bgRunRec = storeBg.run(runBgDone.id);
  const bgMetricsRaw = readFileSync(join(runDirectory(storeBg, runBgDone.id), 'metrics.json'), 'utf8');
  const bgHashesBefore = {
    capture_sha256: bgRunRec.capture?.sha256 ?? null,
    metrics_sha256: createHash('sha256').update(bgMetricsRaw).digest('hex'),
    metrics: bgMetricsRaw,
  };
  assert.ok(bgHashesBefore.capture_sha256, 'Background schema 2 run must have capture evidence hash');
  storeBg.close();

  // Convert background ledger to genuine Schema 2 (matching v1.0 schema) and snapshot its schema version
  const bgDbPath = join(repoBg, '.mlstack', 'ledger.db');
  const bgRaw = new DatabaseSync(bgDbPath);
  bgRaw.exec(`
    DROP TABLE IF EXISTS migrations;
    DROP INDEX IF EXISTS idx_runs_study_status;
    DROP INDEX IF EXISTS idx_runs_parent;
    DROP INDEX IF EXISTS idx_events_seq;
    UPDATE meta SET value = '2' WHERE key = 'schema_version';
  `);
  bgRaw.close();
  const bgBytesBefore = readFileSync(bgDbPath);

  // Also test a third background repo with an active detached job surviving rollback
  const repoBgActive = join(dir, 'repo-bg-active');
  createGitRepo(repoBgActive);
  const storeBgActive = new Store(repoBgActive);
  const studyBgActive = createStudy(storeBgActive, 'Active BG Study', 'Detached job survives rollback');
  const runBgActive = propose(storeBgActive, studyBgActive.id, {
    ...spec(),
    name: 'bg-active-run',
    command: [
      process.execPath,
      '-e',
      "setTimeout(() => { require('fs').writeFileSync('metrics.json', JSON.stringify({metrics:[{name:'accuracy',step:1,value:0.81}]})); }, 20000);",
    ],
  });
  bgRunId = runBgActive.id;
  approve(storeBgActive, runBgActive.id);
  launch(storeBgActive, runBgActive.id);
  await until(() => Boolean(storeBgActive.jobFor(runBgActive.id)?.worker?.pid), 5000);
  const bgPid = storeBgActive.jobFor(runBgActive.id)!.worker!.pid;
  assert.ok(isPidAlive(bgPid));
  storeBgActive.close();

  server = await createWorkbenchServer({ projectRoot: repoLaunch, port: 0, mockAcp: true });
  const api = makeApi(server);

  const reg = await api('/projects');
  const pidLaunch = reg.launch as string;
  const pidBg = (await api('/projects', { root: repoBg, confirmed: true }, 201)).id as string;
  const pidBgActive = (await api('/projects', { root: repoBgActive, confirmed: true }, 201)).id as string;

  // Create & save private history in Version A on BOTH launch and background projects
  const thLaunch = await api(`/projects/${pidLaunch}/threads`, { title: 'Launch Thread', study_id: studyLaunch.id }, 201);
  await api(`/projects/${pidLaunch}/chat/turn`, {
    thread_id: thLaunch.id,
    client_id: 'tab-s17',
    turn_id: 'launch-plan-1',
    study_id: studyLaunch.id,
    mode: 'plan',
    prompt: 'Launch project history',
  });
  const thBg = await api(`/projects/${pidBg}/threads`, { title: 'BG Schema2 Thread', study_id: studyBg.id }, 201);
  await api(`/projects/${pidBg}/chat/turn`, {
    thread_id: thBg.id,
    client_id: 'tab-s17',
    turn_id: 'bg-plan-1',
    study_id: studyBg.id,
    mode: 'plan',
    prompt: 'Background project history',
  });

  // Read schema 2 background project via scoped read-only API (must NOT mutate schema 2 ledger!)
  const bgDetail = await api(`/projects/${pidBg}/runs/${runBgDone.id}?study=${studyBg.id}`);
  assert.equal(bgDetail.run.id, runBgDone.id);
  assert.ok(bgDetail.captured_files.length > 0);
  const bgRawCheck = new DatabaseSync(bgDbPath, { readOnly: true });
  const bgSchemaAfterRead = (
    bgRawCheck.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }
  ).value;
  bgRawCheck.close();
  assert.equal(bgSchemaAfterRead, '2', 'Read-only Workbench access must preserve ledger schema 2');
  assert.deepEqual(readFileSync(bgDbPath), bgBytesBefore, 'Schema 2 ledger bytes must remain untouched on read');

  // Verify multi-project isolation and launch-project binding:
  // 1) Legacy unscoped routes stay bound to launch project (NEVER redirect background project into legacy view)
  const legacyStatus = await api('/status');
  assert.equal(legacyStatus.studies.length, 1);
  assert.equal(legacyStatus.studies[0].id, studyLaunch.id);
  assert.equal(legacyStatus.studies.some((s: any) => s.id === studyBg.id), false);

  // 2) Registry still keeps launch === pidLaunch and preserves all background projects
  const regAfterRollback = await api('/projects');
  assert.equal(regAfterRollback.launch, pidLaunch);
  assert.equal(regAfterRollback.projects.length, 3);

  // 3) Private history on both launch and background projects remains intact
  assert.equal((await api(`/projects/${pidLaunch}/threads/${thLaunch.id}`)).messages.length, 2);
  assert.equal((await api(`/projects/${pidBg}/threads/${thBg.id}`)).messages.length, 2);

  // 4) Evidence hashes & metrics match byte-for-byte on both schema 3 and schema 2 repos
  const launchStoreCheck = new Store(repoLaunch, { readOnly: true });
  const launchAfterRec = launchStoreCheck.run(runLaunch.id);
  const launchMetricsAfter = readFileSync(join(runDirectory(launchStoreCheck, runLaunch.id), 'metrics.json'), 'utf8');
  assert.deepEqual(
    {
      capture_sha256: launchAfterRec.capture?.sha256 ?? null,
      metrics_sha256: createHash('sha256').update(launchMetricsAfter).digest('hex'),
      metrics: launchMetricsAfter,
    },
    launchHashesBefore,
  );
  launchStoreCheck.close();
  const bgStoreCheck = new Store(repoBg, { readOnly: true });
  const bgAfterRec = bgStoreCheck.run(runBgDone.id);
  const bgMetricsAfter = readFileSync(join(runDirectory(bgStoreCheck, runBgDone.id), 'metrics.json'), 'utf8');
  assert.deepEqual(
    {
      capture_sha256: bgAfterRec.capture?.sha256 ?? null,
      metrics_sha256: createHash('sha256').update(bgMetricsAfter).digest('hex'),
      metrics: bgMetricsAfter,
    },
    bgHashesBefore,
  );
  bgStoreCheck.close();

  // 5) Active detached job on background project is still running untouched during rollback
  assert.equal(isPidAlive(bgPid!), true);
  const bgActiveStatus = await api(`/projects/${pidBgActive}/status`);
  assert.ok(bgActiveStatus.jobs.some((j: any) => j.run_id === runBgActive.id && (j.status === 'running' || j.status === 'starting')));

  // Clean up background detached job cleanly
  await api(`/projects/${pidBgActive}/runs/${runBgActive.id}/cancel`, { study_id: studyBgActive.id });
  const waitBg = new Store(repoBgActive);
  try {
    await settled(waitBg, runBgActive.id);
  } finally {
    waitBg.close();
  }
  await until(() => !isPidAlive(bgPid!), 5000);
});

test('Sprint 17 (5): ACP model & effort option parsing, /api/chat/options, and validated forwarding on chat turns', async t => {
  const parsed = parseAcpSessionConfig({
    sessionId: 'sess-1',
    models: {
      availableModels: [
        { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
        { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
        { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
        { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      ],
    },
    configOptions: [
      {
        id: 'model',
        category: 'model',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        ],
      },
      {
        id: 'thought_level',
        category: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'xhigh', name: 'Extra' },
        ],
      },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.currentModel, 'gemini-4-neon');
  assert.equal(parsed.currentEffort, 'high');
  assert.deepEqual(parsed.effortsByModel['gemini-4-hydrogen'], ['low', 'xhigh']);
  assert.deepEqual(parsed.effortsByModel['gemini-4-carbon'], ['low']);
  assert.deepEqual(parsed.effortsByModel['gemini-pro-orchestrator-neon'], []);

  // Fallback when configOptions omits `model` and only `models.availableModels` is returned
  const fallbackParsed = parseAcpSessionConfig({
    sessionId: 'sess-2',
    models: {
      currentModelId: 'mistral-vibe-2',
      availableModels: [
        { modelId: 'mistral-vibe-2', name: 'Mistral Vibe 2' },
        { modelId: 'mistral-vibe-mini', displayName: 'Mistral Vibe Mini' },
      ],
    },
    configOptions: [],
  });
  assert.ok(fallbackParsed);
  assert.equal(fallbackParsed.currentModel, 'mistral-vibe-2');
  assert.deepEqual(
    fallbackParsed.models.map(m => [m.value, m.name]),
    [
      ['mistral-vibe-2', 'Mistral Vibe 2'],
      ['mistral-vibe-mini', 'Mistral Vibe Mini'],
    ],
  );

  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s17-model-'));
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, 'state');
  let server: WorkbenchServerHandle | null = null;
  t.after(async () => {
    if (server) await server.close();
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  });

  const repo = join(dir, 'repo');
  createGitRepo(repo);
  new Store(repo).close();

  server = await createWorkbenchServer({ projectRoot: repo, port: 0, mockAcp: true });
  const api = makeApi(server);
  const pid = (await api('/projects')).launch as string;

  const opts = await api(`/projects/${pid}/chat/options`);
  assert.equal(opts.available, true);
  assert.ok(opts.config.models.some((m: any) => m.value === 'gemini-4-hydrogen'));
  assert.ok(opts.config.efforts.some((e: any) => e.value === 'low'));

  const th = await api(`/projects/${pid}/threads`, { title: 'Model Test', study_id: null }, 201);
  const reply = await api(`/projects/${pid}/chat/turn`, {
    thread_id: th.id,
    client_id: 'tab-s17',
    turn_id: 'model-turn-1',
    study_id: null,
    mode: 'discuss',
    model: 'gemini-4-hydrogen',
    effort: 'low',
    prompt: 'Hello with Hydrogen low',
  });
  assert.match(reply.result.summary, /gemini-4-hydrogen/);
  assert.match(reply.result.summary, /low/);

  // Malformed model/effort identifiers are rejected (400)
  await api(
    `/projects/${pid}/chat/turn`,
    {
      thread_id: th.id,
      client_id: 'tab-s17',
      turn_id: 'bad-model-1',
      study_id: null,
      mode: 'discuss',
      model: 'bad model with spaces!',
      prompt: 'Should fail',
    },
    400,
  );
});
