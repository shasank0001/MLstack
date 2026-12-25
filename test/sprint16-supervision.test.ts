import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  approve,
  approveAutonomousStudy,
  createAutonomousStudy,
  createStudy,
  evaluateStudyReadiness,
  importExternalRun,
  launch,
  propose,
  proposeStudyUnlock,
  rejectStudyUnlock,
  runDirectory,
  Store,
  type CreateAutonomousStudyInput,
} from '@mlstack/engine';
import { buildDecisionReportPreview } from '@mlstack/autonomy';
import { createWorkbenchServer, type WorkbenchServerHandle } from '../apps/workbench/server/index.js';
import { desktopSession, commitGitFixture, settled, spec } from './fixtures.js';

function makeApi(server: WorkbenchServerHandle, clientId = 'tab-1') {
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
      "const fs=require('fs');const p=process.env.MLSTACK_METRICS_PATH;fs.writeFileSync(p,JSON.stringify({metrics:[{name:'accuracy',step:1,value:0.85}]})+'\\n');",
    ],
    metric: 'accuracy',
    direction: 'maximize',
    max_runs: 5,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 300,
    max_concurrent_runs: 1,
    ...overrides,
  };
}

function createGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.gitignore'), '.mlstack/\n*.patch\nNOTES.tmp\n');
  writeFileSync(join(dir, 'model.py'), '# model\n');
  writeFileSync(join(dir, 'train.py'), 'LR = 0.01\n');
  writeFileSync(join(dir, 'eval.py'), 'EVAL_VERSION = 1\n');
  commitGitFixture(dir);
}

test('Sprint 16 (1): readiness states match Engine; approval launches nothing; expired/replayed/mismatched/navigated challenges fail safely', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s16-ready-'));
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

  const store = new Store(repo);
  // 1. Blocked study (interactive, no autonomous config) + verified interactive baseline
  const blockedStudy = createStudy(store, 'Blocked Study', 'Interactive only');
  const baseRun = propose(store, blockedStudy.id, { ...spec(), name: 'verified-baseline' });
  approve(store, baseRun.id);
  launch(store, baseRun.id);
  await settled(store, baseRun.id);

  // 2. Ready-to-approve autonomous study adopting the verified baseline
  const autoStudy = createAutonomousStudy(
    store,
    makeAutonomousInput('Auto Study', 'Improve accuracy cleanly', { root_run_id: baseRun.id }),
  );

  const engineBlocked = evaluateStudyReadiness(store, blockedStudy.id);
  const engineBeforeApprove = evaluateStudyReadiness(store, autoStudy.id);
  store.close();

  // Short TTL (120ms) server to test expiration deterministically
  server = await createWorkbenchServer({ ...desktopSession(), projectRoot: repo, port: 0, mockAcp: true, approvalTtlMs: 120 });
  const api = makeApi(server);
  const reg = await api('/projects');
  const pid = reg.launch as string;

  const httpBlocked = await api(`/projects/${pid}/studies/${blockedStudy.id}/readiness`);
  assert.equal(httpBlocked.readiness, engineBlocked.readiness);
  assert.equal(httpBlocked.approved, false);
  assert.equal(httpBlocked.can_start_auto_mode, false);

  const httpReady = await api(`/projects/${pid}/studies/${autoStudy.id}/readiness`);
  assert.equal(httpReady.readiness, engineBeforeApprove.readiness);
  assert.equal(httpReady.approved, false);
  assert.equal(httpReady.can_start_auto_mode, false);

  // Verify status endpoint includes baseline provenance + full contract config
  const status = await api(`/projects/${pid}/status`);
  const sRow = status.studies.find((s: any) => s.id === autoStudy.id);
  assert.ok(sRow?.baseline_run);
  assert.equal(sRow.baseline_run.id, baseRun.id);
  assert.equal(sRow.baseline_run.provenance, 'managed');
  assert.ok(Array.isArray(sRow.config.command_template));

  // Expired challenge fails safely (409)
  const expPrepared = await api(`/projects/${pid}/studies/${autoStudy.id}/approve/prepare`, {});
  await new Promise(r => setTimeout(r, 160));
  await api(
    `/projects/${pid}/studies/${autoStudy.id}/approve`,
    { confirmed: true, approval_id: expPrepared.approval_id },
    409,
  );

  // Navigation invalidates prepared challenge (409)
  const navPrepared = await api(`/projects/${pid}/studies/${autoStudy.id}/approve/prepare`, {});
  await api(`/projects/${pid}/navigation`, {});
  await api(
    `/projects/${pid}/studies/${autoStudy.id}/approve`,
    { confirmed: true, approval_id: navPrepared.approval_id },
    409,
  );

  // Mismatched digest fails safely (409)
  const mismatchPrepared = await api(`/projects/${pid}/studies/${autoStudy.id}/approve/prepare`, {});
  await api(
    `/projects/${pid}/studies/${autoStudy.id}/approve`,
    {
      confirmed: true,
      approval_id: mismatchPrepared.approval_id,
      approval_digest: '0'.repeat(64),
    },
    409,
  );

  // Valid approval succeeds and launches NOTHING
  const validPrepared = await api(`/projects/${pid}/studies/${autoStudy.id}/approve/prepare`, {});
  const approvedRes = await api(`/projects/${pid}/studies/${autoStudy.id}/approve`, {
    confirmed: true,
    approval_id: validPrepared.approval_id,
    project_id: validPrepared.binding.project_id,
    study_id: validPrepared.binding.study_id,
    base_ref: validPrepared.binding.base_ref,
    base_ref_sha: validPrepared.binding.base_ref_sha,
    protocol_epoch: validPrepared.binding.protocol_epoch,
    immutable_digest: validPrepared.binding.immutable_digest,
    approval_digest: validPrepared.binding.approval_digest,
  });
  assert.equal(approvedRes.approved, true);

  // Replaying the used challenge fails safely (409)
  await api(
    `/projects/${pid}/studies/${autoStudy.id}/approve`,
    { confirmed: true, approval_id: validPrepared.approval_id },
    409,
  );

  // Readiness now reflects approved + can_start_auto_mode, and zero new runs were launched
  const httpApproved = await api(`/projects/${pid}/studies/${autoStudy.id}/readiness`);
  assert.equal(httpApproved.approved, true);
  assert.equal(httpApproved.can_start_auto_mode, true);
  const runsAfter = await api(`/projects/${pid}/runs?study=${autoStudy.id}`);
  assert.equal(runsAfter.runs.length, 0, 'Approval alone must not launch any runs');
});

test('Sprint 16 (2): bound immutable-path unlock approve and reject; delayed rejection cannot reject replacement proposal', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s16-unlock-'));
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

  const store = new Store(repo);
  const study = createAutonomousStudy(store, makeAutonomousInput('Unlock Study', 'Fix eval script safely'));
  approveAutonomousStudy(store, study.id);

  const patch1Path = join(repo, 'unlock-1.patch');
  writeFileSync(
    patch1Path,
    'diff --git a/eval.py b/eval.py\n--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-EVAL_VERSION = 1\n+EVAL_VERSION = 2\n',
  );
  const patch2Path = join(repo, 'unlock-2.patch');
  writeFileSync(
    patch2Path,
    'diff --git a/eval.py b/eval.py\n--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-EVAL_VERSION = 1\n+EVAL_VERSION = 3\n',
  );

  const studyWithU1 = proposeStudyUnlock(store, study.id, patch1Path, 'Fix metric bug v2');
  const proposal1 = studyWithU1.pending_unlock!;
  store.close();

  server = await createWorkbenchServer({ ...desktopSession(), projectRoot: repo, port: 0, mockAcp: true });
  const api = makeApi(server);
  const pid = (await api('/projects')).launch as string;

  // Prepare review for proposal 1
  const prep1 = await api(`/projects/${pid}/studies/${study.id}/approve-unlock/prepare`, {});
  assert.equal(prep1.binding.unlock_id, proposal1.id);
  assert.deepEqual(prep1.binding.affected_paths, ['eval.py']);
  assert.equal(prep1.patch_truncated, false);
  assert.match(prep1.patch_preview, /EVAL_VERSION = 2/);

  // Simulate proposal 1 being replaced by proposal 2 while user's modal was open
  const store2 = new Store(repo);
  rejectStudyUnlock(store2, study.id, 'Superseded internally');
  const studyWithU2 = proposeStudyUnlock(store2, study.id, patch2Path, 'Fix metric bug v3');
  const proposal2 = studyWithU2.pending_unlock!;
  store2.close();

  // Delayed rejection bound to proposal 1 MUST fail safely (409) and leave proposal 2 intact!
  await api(
    `/projects/${pid}/studies/${study.id}/reject-unlock`,
    {
      confirmed: true,
      approval_id: prep1.approval_id,
      project_id: prep1.binding.project_id,
      study_id: prep1.binding.study_id,
      unlock_id: prep1.binding.unlock_id,
      patch_sha256: prep1.binding.patch_sha256,
      protocol_epoch: prep1.binding.protocol_epoch,
      reason: 'Stale reject',
    },
    409,
  );
  const afterStaleReject = await api(`/projects/${pid}/studies/${study.id}`);
  assert.equal(afterStaleReject.study.status, 'paused_awaiting_approval');
  assert.equal(afterStaleReject.study.pending_unlock.id, proposal2.id);

  // Fresh review + bound rejection of proposal 2 succeeds without bumping epoch
  const prep2 = await api(`/projects/${pid}/studies/${study.id}/approve-unlock/prepare`, {});
  assert.equal(prep2.binding.unlock_id, proposal2.id);
  const rejRes = await api(`/projects/${pid}/studies/${study.id}/reject-unlock`, {
    confirmed: true,
    approval_id: prep2.approval_id,
    project_id: prep2.binding.project_id,
    study_id: prep2.binding.study_id,
    unlock_id: prep2.binding.unlock_id,
    patch_sha256: prep2.binding.patch_sha256,
    protocol_epoch: prep2.binding.protocol_epoch,
    reason: 'Not needed yet',
  });
  assert.equal(rejRes.rejected, true);
  assert.equal(rejRes.study.status, 'active');
  assert.equal(rejRes.study.pending_unlock, null);
  assert.equal(rejRes.study.protocol_epoch ?? 1, 1);

  // Propose unlock #3 and approve it -> bumps protocol_epoch 1 -> 2
  const store3 = new Store(repo);
  proposeStudyUnlock(store3, study.id, patch2Path, 'Approved eval fix v3');
  store3.close();

  const prep3 = await api(`/projects/${pid}/studies/${study.id}/approve-unlock/prepare`, {});
  const appRes = await api(`/projects/${pid}/studies/${study.id}/approve-unlock`, {
    confirmed: true,
    approval_id: prep3.approval_id,
    project_id: prep3.binding.project_id,
    study_id: prep3.binding.study_id,
    unlock_id: prep3.binding.unlock_id,
    patch_sha256: prep3.binding.patch_sha256,
    base_ref: prep3.binding.base_ref,
    base_ref_sha: prep3.binding.base_ref_sha,
    protocol_epoch: prep3.binding.protocol_epoch,
    immutable_digest: prep3.binding.immutable_digest,
    pre_unlock_approval_digest: prep3.binding.pre_unlock_approval_digest,
  });
  assert.equal(appRes.approved, true);
  assert.equal(appRes.result.study.protocol_epoch, 2);
});

test('Sprint 16 (3): individual run cancellation enforces project/study ownership, orphan boundary, and distinct requested vs terminal states', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s16-cancel-'));
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, 'state');
  let server: WorkbenchServerHandle | null = null;
  t.after(async () => {
    if (server) await server.close();
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
    rmSync(dir, { recursive: true, force: true });
  });

  const repoA = join(dir, 'repo-a');
  createGitRepo(repoA);
  const storeA = new Store(repoA);
  const study1 = createStudy(storeA, 'Study 1', 'Active job test');
  const study2 = createStudy(storeA, 'Study 2', 'Other study');
  storeA.close();

  // Clone repoA to repoB BEFORE launching so both share study1.id & study2.id
  const repoB = join(dir, 'repo-b');
  cpSync(repoA, repoB, { recursive: true });

  const storeALive = new Store(repoA);
  const slowRun = propose(storeALive, study1.id, {
    ...spec(),
    name: 'long-sleep-run',
    command: [process.execPath, '-e', 'setTimeout(() => {}, 30000);'],
  });
  approve(storeALive, slowRun.id);
  launch(storeALive, slowRun.id);

  server = await createWorkbenchServer({ projectRoot: repoA, port: 0, mockAcp: true });
  const api = makeApi(server);
  const pidA = (await api('/projects')).launch as string;
  const regB = await api('/projects', { root: repoB, confirmed: true }, 201);
  const pidB = regB.id as string;

  // Wrong-project body rejected (409)
  await api(
    `/projects/${pidA}/runs/${slowRun.id}/cancel?study=${study1.id}`,
    { project_id: pidB, study_id: study1.id },
    409,
  );
  // Wrong-study rejected (409)
  await api(
    `/projects/${pidA}/runs/${slowRun.id}/cancel?study=${study2.id}`,
    { project_id: pidA, study_id: study2.id },
    409,
  );
  // Orphan flag refused over HTTP (409)
  await api(
    `/projects/${pidA}/runs/${slowRun.id}/cancel?study=${study1.id}`,
    { project_id: pidA, study_id: study1.id, orphan: true },
    409,
  );

  // Pausing study or stopping Auto Mode must NOT cancel the detached run
  await api(`/projects/${pidA}/studies/${study1.id}/pause`, { reason: 'Pause test' });
  await api(`/projects/${pidA}/studies/${study1.id}/auto-mode/stop`, {});
  const detailBefore = await api(`/projects/${pidA}/runs/${slowRun.id}?study=${study1.id}`);
  assert.equal(detailBefore.run.status, 'active');
  assert.equal(detailBefore.job.cancel_requested, false);

  // Owned cancellation returns requested state distinct from confirmed termination
  const cancelRes = await api(`/projects/${pidA}/runs/${slowRun.id}/cancel?study=${study1.id}`, {
    project_id: pidA,
    study_id: study1.id,
  });
  assert.equal(cancelRes.cancelled, true);
  assert.equal(cancelRes.run_id, slowRun.id);
  assert.equal(cancelRes.study_id, study1.id);
  assert.equal(cancelRes.project_id, pidA);
  assert.ok(cancelRes.cancellation_state === 'requested' || cancelRes.cancellation_state === 'terminated');
  assert.equal(cancelRes.job.cancel_requested, true);

  // Wait for detached supervisor to finish cancelling cleanly
  await settled(storeALive, slowRun.id);
  assert.equal(storeALive.run(slowRun.id).status, 'cancelled');
  storeALive.close();
});

test('Sprint 16 (4): read-only morning summary matches decision report and safe apply creates exclusively review branch leaving main untouched', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s16-apply-'));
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
  const initialMainSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  const store = new Store(repo);
  // Create verified interactive baseline run
  const seedStudy = createStudy(store, 'Seed Study', 'Establish baseline');
  const baseRun = propose(store, seedStudy.id, {
    ...spec(),
    name: 'baseline',
  });
  approve(store, baseRun.id);
  launch(store, baseRun.id);
  await settled(store, baseRun.id);

  // Create autonomous study adopting the baseline, approve it, and run candidate
  const study = createAutonomousStudy(
    store,
    makeAutonomousInput('Apply Study', 'Tune LR safely', {
      root_run_id: baseRun.id,
      command_template: [
        process.execPath,
        '-e',
        "const fs=require('fs');fs.writeFileSync(process.env.MLSTACK_METRICS_PATH,JSON.stringify({metrics:[{name:'accuracy',step:1,value:0.91}]})+'\\n');",
      ],
    }),
  );
  approveAutonomousStudy(store, study.id);
  const st = store.study(study.id);

  const candRun = importExternalRun(store, study.id, {
    schema_version: 1,
    name: 'candidate-lr-005',
    evidence_provenance: 'reproduced',
    metric: 'accuracy',
    direction: 'maximize',
    protocol: spec().protocol,
    metrics: [{ name: 'accuracy', step: 1, value: 0.91 }],
    seed: 1,
    protocol_epoch: 1,
  });
  // Create candidate branch with verified mutable change on train.py
  const candBranch = `mlstack/run-${candRun.id}`;
  const wtDir = join(dir, 'cand-wt');
  execFileSync('git', ['worktree', 'add', '-b', candBranch, wtDir, st.base_ref!], { cwd: repo, stdio: 'pipe' });
  writeFileSync(join(wtDir, 'train.py'), 'LR = 0.005\n');
  execFileSync('git', ['add', 'train.py'], { cwd: wtDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'Candidate LR=0.005'], { cwd: wtDir, stdio: 'pipe' });
  execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repo, stdio: 'pipe' });

  const doneCand = store.run(candRun.id);
  doneCand.parent_run_id = baseRun.id;
  doneCand.worktree_branch = candBranch;
  store.put('runs', doneCand);

  const expectedPreview = buildDecisionReportPreview(store, study.id);
  store.close();

  // Add an uncommitted working-tree file to verify apply leaves working files & index untouched
  writeFileSync(join(repo, 'NOTES.tmp'), 'keep-me-untouched\n');

  server = await createWorkbenchServer({ ...desktopSession(), projectRoot: repo, port: 0, mockAcp: true });
  const api = makeApi(server);
  const pid = (await api('/projects')).launch as string;

  // Read-only morning summary preview matches decision report and creates zero exports
  const decisionRes = await api(`/projects/${pid}/studies/${study.id}/decision`);
  assert.equal(decisionRes.report.recommended_run.id, candRun.id);
  assert.equal(decisionRes.report.baseline_run.id, baseRun.id);
  assert.equal(decisionRes.report.runs_completed, expectedPreview.report.runs_completed);
  assert.equal(decisionRes.report.runs_failed, 0);
  assert.equal(decisionRes.report.runs_cancelled, 0);
  assert.equal(decisionRes.report.review_patch_path, null);
  assert.match(decisionRes.patch, /LR = 0\.005/);
  const studiesDir = join(repo, '.mlstack', 'studies', study.id);
  if (existsSync(studiesDir)) {
    assert.equal(readdirSync(studiesDir).filter(f => f.endsWith('.patch')).length, 0);
  }

  // Prepare apply review
  const prepApply = await api(`/projects/${pid}/studies/${study.id}/apply/prepare`, { run_id: candRun.id });
  assert.equal(prepApply.binding.run_id, candRun.id);
  assert.equal(prepApply.binding.branch, `mlstack/apply-${candRun.id}`);
  assert.equal(prepApply.binding.base_ref_sha.length, 40);
  assert.equal(prepApply.binding.run_branch_sha.length, 40);
  assert.deepEqual(prepApply.binding.modified_files, ['train.py']);
  assert.match(prepApply.patch, /LR = 0\.005/);

  // Navigation invalidates prepared apply (409)
  await api(`/projects/${pid}/navigation`, {});
  await api(
    `/projects/${pid}/studies/${study.id}/apply`,
    { confirmed: true, approval_id: prepApply.approval_id, run_id: candRun.id },
    409,
  );

  // Fresh prepare + execute apply -> creates exclusively mlstack/apply-<run_id>
  const prepApply2 = await api(`/projects/${pid}/studies/${study.id}/apply/prepare`, { run_id: candRun.id });
  const applied = await api(`/projects/${pid}/studies/${study.id}/apply`, {
    confirmed: true,
    approval_id: prepApply2.approval_id,
    project_id: prepApply2.binding.project_id,
    study_id: prepApply2.binding.study_id,
    run_id: prepApply2.binding.run_id,
    branch: prepApply2.binding.branch,
    base_ref: prepApply2.binding.base_ref,
    base_ref_sha: prepApply2.binding.base_ref_sha,
    worktree_branch: prepApply2.binding.worktree_branch,
    run_branch_sha: prepApply2.binding.run_branch_sha,
    patch_sha256: prepApply2.binding.patch_sha256,
    protocol_epoch: prepApply2.binding.protocol_epoch,
  });
  assert.equal(applied.applied, true);
  assert.equal(applied.result.branch, `mlstack/apply-${candRun.id}`);
  assert.match(applied.result.commit, /^[0-9a-f]{40}$/);

  // Verify review branch tree has LR = 0.005 while main, HEAD, index, and working files are untouched
  const appliedTrain = execFileSync('git', ['show', `${applied.result.branch}:train.py`], {
    cwd: repo,
    encoding: 'utf8',
  });
  assert.equal(appliedTrain, 'LR = 0.005\n');
  const mainShaAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  assert.equal(mainShaAfter, initialMainSha);
  assert.equal(execFileSync('git', ['show', 'HEAD:train.py'], { cwd: repo, encoding: 'utf8' }), 'LR = 0.01\n');
  assert.equal(existsSync(join(repo, 'NOTES.tmp')), true);

  // Applying again to existing destination branch fails safely (400)
  await api(`/projects/${pid}/studies/${study.id}/apply/prepare`, { run_id: candRun.id }, 400);
  void runDirectory;
});
