import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  approveAutonomousStudy,
  approveStudyUnlock,
  approveWithOutcome,
  assertAutonomousStudyReady,
  createAutonomousStudy,
  createStudy,
  evaluateStudyReadiness,
  externalGrantFilePath,
  formatRemoteChallengeReview,
  getStudyAuthorityStatus,
  launch,
  mintRemoteApprovalChallenge,
  prepareAutonomousRun,
  prepareStudyApproval,
  propose,
  proposeStudyUnlock,
  readExternalStudyGrant,
  resolveExternalGrantStoreDir,
  resolveStudyConcurrency,
  revokeStudyGrant,
  stopStudy,
  Store,
  type SandboxCapabilities,
} from '@mlstack/engine';

function initGit(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r2@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R2'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

function makeProject(trainScript?: string): { root: string; grantsDir: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r2-eng-'));
  const grantsDir = mkdtempSync(join(tmpdir(), 'mlstack-r2-grants-'));
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(
    join(root, 'train.mjs'),
    trainScript ??
      [
        "import { writeFileSync } from 'node:fs';",
        "const out = process.env.MLSTACK_METRICS_PATH;",
        "if (out) writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.91, step: 1 }] }));",
        '',
      ].join('\n'),
  );
  writeFileSync(join(root, 'eval.mjs'), '// immutable evaluator\n');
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

async function waitForTerminal(store: Store, runId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = store.run(runId);
    if (r.status !== 'active' && r.status !== 'approved' && r.status !== 'proposed') {
      const j = store.jobFor(runId);
      const finalized = !j?.finalization || Boolean(j.finalization.completed_at);
      if (finalized && (r.status !== 'completed' || r.ingestion !== 'pending')) return;
    }
    await new Promise(res => setTimeout(res, 50));
  }
  throw new Error(`Timed out waiting for run ${runId}`);
}

const GOOD_SANDBOX: SandboxCapabilities = { bwrap: true, bwrapNet: true, systemdScope: false };
const NO_SANDBOX: SandboxCapabilities = {
  bwrap: false,
  bwrapNet: false,
  systemdScope: false,
  bwrapError: 'bwrap blocked by AppArmor',
};

test('R2 distinct approval outcomes: expiry/cancel never trigger refusal cooldown, only explicit refusal does', async () => {
  const { root, cleanup } = makeProject();
  const store = new Store(root);
  try {
    const study = createStudy(store, 'R2 Outcomes', 'Distinguish expiry from refusal');
    const run = propose(store, study.id, {
      name: 'interactive-trial',
      command: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
      timeout_seconds: 30,
    });

    // 1. Expired dialog -> distinct outcome, zero refusal cooldown, never approved.
    const expRes = await approveWithOutcome(store, run.id, async () => ({
      outcome: 'expired',
      exit_code: 5,
      reason: 'Zenity timed out',
    }));
    assert.equal(expRes.approved, false);
    assert.equal(expRes.outcome, 'expired');
    assert.equal(store.run(run.id).status, 'proposed');
    assert.equal(store.events({ type: 'run.declined', aggregate_id: run.id }).length, 0);
    assert.equal(store.events({ type: 'run.approval_expired', aggregate_id: run.id }).length, 1);

    // 2. Cancelled dialog -> distinct outcome, zero refusal cooldown.
    const cancelRes = await approveWithOutcome(store, run.id, async () => ({
      outcome: 'cancelled',
      reason: 'SIGINT',
    }));
    assert.equal(cancelRes.approved, false);
    assert.equal(cancelRes.outcome, 'cancelled');
    assert.equal(store.events({ type: 'run.declined', aggregate_id: run.id }).length, 0);
    assert.equal(store.events({ type: 'run.approval_cancelled', aggregate_id: run.id }).length, 1);

    // 3. Display failure -> throws cleanly, zero refusal cooldown, never accepted.
    await assert.rejects(
      () =>
        approveWithOutcome(store, run.id, async () => ({
          outcome: 'display_failed',
          reason: 'GTK display unavailable',
        })),
      /GTK display unavailable/,
    );
    assert.equal(store.run(run.id).status, 'proposed');
    assert.equal(store.events({ type: 'run.declined', aggregate_id: run.id }).length, 0);
    assert.equal(store.events({ type: 'run.approval_display_failed', aggregate_id: run.id }).length, 1);

    // 4. Reopening after expiry/cancel/display_failed succeeds when user confirms.
    const reopenApproved = await approveWithOutcome(store, run.id, async () => ({ outcome: 'approved' }));
    assert.equal(reopenApproved.approved, true);
    assert.equal(reopenApproved.outcome, 'approved');
    assert.equal(store.run(run.id).status, 'approved');

    // 5. Explicit refusal on a second run DOES trigger refusal cooldown and blocks identical retry.
    const run2 = propose(store, study.id, {
      name: 'interactive-refuse',
      command: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
      timeout_seconds: 30,
    });
    const refRes = await approveWithOutcome(store, run2.id, async () => ({ outcome: 'refused' }));
    assert.equal(refRes.approved, false);
    assert.equal(refRes.outcome, 'refused');
    assert.equal(store.events({ type: 'run.declined', aggregate_id: run2.id }).length, 1);

    await assert.rejects(
      () => approveWithOutcome(store, run2.id, async () => ({ outcome: 'approved' })),
      /recently declined/i,
    );
  } finally {
    store.close();
    cleanup();
  }
});

test('R2 bounded study review, external grant store outside project, tamper resistance, expiry, and reserved confirmations', () => {
  const { root, grantsDir, cleanup } = makeProject();
  const store = new Store(root);
  try {
    // External grant store refuses any path inside project-controlled files.
    assert.throws(
      () => resolveExternalGrantStoreDir(root, join(root, '.mlstack', 'grants')),
      /outside project-controlled files/i,
    );
    const linkInside = join(grantsDir, 'escape-link');
    symlinkSync(root, linkInside);
    assert.throws(
      () => resolveExternalGrantStoreDir(root, linkInside),
      /symlink|inside project-controlled files/i,
    );
    // Dangling symlink pointing inside project files is ALSO refused (P1 #6).
    const danglingLink = join(grantsDir, 'dangling-escape');
    symlinkSync(join(root, 'nonexistent-grants'), danglingLink);
    assert.throws(
      () => resolveExternalGrantStoreDir(root, danglingLink),
      /non-symlink|symlink|inside project-controlled files/i,
    );

    const study = createAutonomousStudy(store, {
      title: 'Bounded Study R2',
      hypothesis: 'Bounded grants enforce expiry, reserved confirmations, and external authority',
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'cifar10-v1', split: 'val', evaluation: 'eval-v1' },
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      max_runs: 4,
      reserved_confirmations: 2,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 300,
      grant_ttl_sec: 3600,
      allowed_tools: [],
      allowed_device_ids: ['0'],
      sandbox: { mode: 'required', allow_network: false },
    });

    // Review prompt includes all required R2 items.
    const prepared = prepareStudyApproval(store, study.id, { sandboxCapabilities: GOOD_SANDBOX });
    assert.match(prepared.prompt, /Host:/);
    assert.match(prepared.prompt, /Project:/);
    assert.match(prepared.prompt, /Protocol epoch: 1/);
    assert.match(prepared.prompt, /Data & evaluator: dataset=cifar10-v1, split=val, evaluation=eval-v1/);
    assert.match(prepared.prompt, /Allowed tools: none \(external tools disabled/);
    assert.match(prepared.prompt, /Network: isolated \(--unshare-net\)/);
    assert.match(prepared.prompt, /Isolation: required \(effective: bwrap\)/);
    assert.match(prepared.prompt, /Devices: allowed=\[0\]/);
    assert.match(prepared.prompt, /Expiry: \+3600s/);
    assert.match(prepared.prompt, /2 exploration \+ 2 reserved confirmations/);
    assert.match(prepared.prompt, /Out of scope.*immutable unlocks, branch apply/i);

    const t0 = Date.parse('2026-12-26T10:00:00.000Z');
    const approved = approveAutonomousStudy(
      store,
      study.id,
      {
        expectedImmutableDigest: prepared.immutableDigest,
        expectedApprovalDigest: prepared.approvalDigest,
        expectedBaseRefSha: prepared.baseRefSha,
      },
      { grantStoreDir: grantsDir, nowMs: t0, approverChannel: 'cli_dialog' },
    );
    assert.ok(approved.config?.grant_id);
    assert.equal(approved.config?.grant_expires_at, '2026-12-26T11:00:00.000Z');

    // External grant file exists outside project root with mode 0600.
    const grantPath = externalGrantFilePath(root, study.id, grantsDir);
    assert.equal(existsSync(grantPath), true);
    assert.equal(statSync(grantPath).mode & 0o777, 0o600);
    const ext = readExternalStudyGrant(root, study.id, grantsDir);
    assert.equal(ext.record?.grant_id, approved.config?.grant_id);
    assert.equal(ext.record?.reserved_confirmations, 2);

    // Ledger tamper attempt (widening max_runs inside .mlstack/ledger.db) is caught by external grant verification!
    const tampered = store.study(study.id);
    const savedMaxRuns = tampered.config!.max_runs;
    tampered.config!.max_runs = 99;
    store.put('studies', tampered);
    const tamperedAuth = getStudyAuthorityStatus(store, study.id, {
      nowMs: t0 + 1000,
      grantStoreDir: grantsDir,
      sandboxCapabilities: GOOD_SANDBOX,
    });
    assert.equal(tamperedAuth?.grant_status, 'scope_changed');
    assert.throws(
      () =>
        assertAutonomousStudyReady(store, store.study(study.id), {
          checkNewRunCap: true,
          nowMs: t0 + 1000,
          grantStoreDir: grantsDir,
          sandboxCapabilities: GOOD_SANDBOX,
        }),
      /changed since approval|differs from host-side external grant/i,
    );
    // Restore original max_runs.
    const restored = store.study(study.id);
    restored.config!.max_runs = savedMaxRuns;
    store.put('studies', restored);

    // Ledger tamper attempt #2 (stripping grant_id & forging approval on a study without an external grant) MUST fail closed (P0 #1)!
    const forgedStudy = createAutonomousStudy(store, {
      title: 'Forged Ledger Study',
      hypothesis: 'No external grant exists',
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'cifar10-v1', split: 'val', evaluation: 'eval-v1' },
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      max_runs: 5,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 300,
    });
    const preparedForged = prepareStudyApproval(store, forgedStudy.id, { sandboxCapabilities: GOOD_SANDBOX });
    const rawForged = store.study(forgedStudy.id);
    rawForged.config!.approved_at = new Date(t0).toISOString();
    rawForged.config!.approval_digest = preparedForged.approvalDigest;
    rawForged.config!.grant_id = null;
    store.put('studies', rawForged);
    const forgedAuth = getStudyAuthorityStatus(store, forgedStudy.id, {
      nowMs: t0 + 1000,
      grantStoreDir: grantsDir,
      sandboxCapabilities: GOOD_SANDBOX,
    });
    assert.equal(forgedAuth?.grant_status, 'missing_external_grant');
    assert.throws(
      () =>
        assertAutonomousStudyReady(store, store.study(forgedStudy.id), {
          checkNewRunCap: true,
          nowMs: t0 + 1000,
          grantStoreDir: grantsDir,
          sandboxCapabilities: GOOD_SANDBOX,
        }),
      /External study grant record is missing/i,
    );

    // Remote study_approve challenge includes protocol data/eval and isolation info (P2 #11).
    const mintedStudyChallenge = mintRemoteApprovalChallenge(store, {
      action: 'study_approve',
      targetId: study.id,
    });
    const remoteReviewText = formatRemoteChallengeReview(mintedStudyChallenge.challenge);
    assert.match(remoteReviewText, /Data & Eval:\s+dataset=cifar10-v1, split=val, evaluation=eval-v1/);
    assert.match(remoteReviewText, /Isolation Mode:\s+required/);

    // allowed_device_ids with no matching GPUs fails closed (P1 #8).
    const noMatchConcurrency = resolveStudyConcurrency(study.config, { availableGpuIds: [] });
    assert.equal(noMatchConcurrency.effective_max_concurrent_runs, 0);
    const prevGpuEnv = process.env.MLSTACK_GPU_IDS;
    process.env.MLSTACK_GPU_IDS = 'none';
    try {
      const noGpuReadiness = evaluateStudyReadiness(store, study.id, {
        nowMs: t0 + 1000,
        grantStoreDir: grantsDir,
        sandboxCapabilities: GOOD_SANDBOX,
      });
      assert.equal(noGpuReadiness.can_start_auto_mode, false);
      assert.equal(noGpuReadiness.checks.find(c => c.id === 'concurrency_and_gpus')?.status, 'fail');
    } finally {
      if (prevGpuEnv === undefined) delete process.env.MLSTACK_GPU_IDS;
      else process.env.MLSTACK_GPU_IDS = prevGpuEnv;
    }

    // Reserved confirmations enforcement: 2 exploration runs succeed, 3rd exploration run blocked,
    // spoofing confirmation with a new patch or missing parent is blocked (P1 #9),
    // while 2 legitimate confirmation runs referencing r1 succeed!
    const r1 = prepareAutonomousRun(
      store,
      study.id,
      { name: 'exp-1', purpose: 'exploration', seed: 1 },
      { nowMs: t0 + 1000, grantStoreDir: grantsDir, sandboxCapabilities: GOOD_SANDBOX },
    );
    const r2 = prepareAutonomousRun(
      store,
      study.id,
      { name: 'exp-2', purpose: 'exploration', seed: 2 },
      { nowMs: t0 + 2000, grantStoreDir: grantsDir, sandboxCapabilities: GOOD_SANDBOX },
    );
    assert.ok(r1.id && r2.id);
    assert.throws(
      () =>
        prepareAutonomousRun(
          store,
          study.id,
          { name: 'exp-3-over-reserve', purpose: 'exploration', seed: 3 },
          { nowMs: t0 + 3000, grantStoreDir: grantsDir, sandboxCapabilities: GOOD_SANDBOX },
        ),
      /reserves 2 remaining launch\(es\) for confirmation/i,
    );
    // Spoofed confirmation without parent_run_id -> rejected!
    assert.throws(
      () =>
        prepareAutonomousRun(
          store,
          study.id,
          { name: 'spoof-no-parent', purpose: 'confirmation', seed: 10 },
          { nowMs: t0 + 3500, grantStoreDir: grantsDir, sandboxCapabilities: GOOD_SANDBOX },
        ),
      /must reference an existing parent_run_id/i,
    );
    // Spoofed confirmation carrying a new code patch -> rejected!
    assert.throws(
      () =>
        prepareAutonomousRun(
          store,
          study.id,
          { name: 'spoof-with-patch', purpose: 'confirmation', parent_run_id: r1.id, seed: 10 },
          {
            patch: 'diff --git a/train.mjs b/train.mjs\n--- a/train.mjs\n+++ b/train.mjs\n@@ -1 +1 @@\n-a\n+b\n',
            nowMs: t0 + 3600,
            grantStoreDir: grantsDir,
            sandboxCapabilities: GOOD_SANDBOX,
          },
        ),
      /cannot introduce new mutable-file edits/i,
    );
    const c1 = prepareAutonomousRun(
      store,
      study.id,
      { name: 'conf-1', purpose: 'confirmation', parent_run_id: r1.id, seed: 10 },
      { nowMs: t0 + 4000, grantStoreDir: grantsDir, sandboxCapabilities: GOOD_SANDBOX },
    );
    assert.ok(c1.id);

    // Expiry prevents any further dispatch even with 1 confirmation slot left.
    const expiredAuth = getStudyAuthorityStatus(store, study.id, {
      nowMs: t0 + 3600_000,
      grantStoreDir: grantsDir,
      sandboxCapabilities: GOOD_SANDBOX,
    });
    assert.equal(expiredAuth?.grant_status, 'expired');
    assert.equal(expiredAuth?.can_dispatch_confirmation, false);
    assert.throws(
      () =>
        prepareAutonomousRun(
          store,
          study.id,
          { name: 'conf-after-expiry', purpose: 'confirmation', parent_run_id: r1.id, seed: 11 },
          { nowMs: t0 + 3600_000, grantStoreDir: grantsDir, sandboxCapabilities: GOOD_SANDBOX },
        ),
      /grant expired/i,
    );

    // Missing required isolation prevents dispatch even before expiry.
    assert.throws(
      () =>
        prepareAutonomousRun(
          store,
          study.id,
          { name: 'conf-no-bwrap', purpose: 'confirmation', parent_run_id: r1.id, seed: 12 },
          { nowMs: t0 + 5000, grantStoreDir: grantsDir, sandboxCapabilities: NO_SANDBOX },
        ),
      /requires Linux sandbox/i,
    );
    const badReadiness = evaluateStudyReadiness(store, study.id, {
      nowMs: t0 + 5000,
      grantStoreDir: grantsDir,
      sandboxCapabilities: NO_SANDBOX,
    });
    assert.equal(badReadiness.can_start_auto_mode, false);
    assert.equal(badReadiness.checks.find(c => c.id === 'worker_isolation')?.status, 'fail');

    // Final confirmation succeeds before expiry with required isolation intact.
    const c2 = prepareAutonomousRun(
      store,
      study.id,
      { name: 'conf-2', purpose: 'confirmation', parent_run_id: r1.id, seed: 13 },
      { nowMs: t0 + 5000, grantStoreDir: grantsDir, sandboxCapabilities: GOOD_SANDBOX },
    );
    assert.ok(c2.id);

    // 5th request hits atomic max_runs cap cleanly.
    assert.throws(
      () =>
        prepareAutonomousRun(
          store,
          study.id,
          { name: 'conf-overflow', purpose: 'confirmation', parent_run_id: r1.id, seed: 14 },
          { nowMs: t0 + 6000, grantStoreDir: grantsDir, sandboxCapabilities: GOOD_SANDBOX },
        ),
      /reached max_runs cap/i,
    );
  } finally {
    store.close();
    cleanup();
  }
});

test('R2 revoke vs stop semantics: revoking future dispatch lets active detached job finish while blocking new launches', async () => {
  const slowTrain = [
    "import { writeFileSync } from 'node:fs';",
    'setTimeout(() => {',
    '  const out = process.env.MLSTACK_METRICS_PATH;',
    "  if (out) writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.88, step: 1 }] }));",
    '}, 700);',
    '',
  ].join('\n');
  const { root, grantsDir, cleanup } = makeProject(slowTrain);
  const prevGrantsEnv = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  const store = new Store(root);
  try {
    const study = createAutonomousStudy(store, {
      title: 'Revoke vs Stop',
      hypothesis: 'Revoke blocks future dispatch while active job completes cleanly',
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      max_runs: 5,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 300,
      sandbox: { mode: 'off' },
    });
    approveAutonomousStudy(store, study.id, undefined, { grantStoreDir: grantsDir });

    // Launch one eligible run without repeat prompt and wait until the worker has started the child process.
    const run1 = prepareAutonomousRun(store, study.id, { name: 'active-trial', seed: 1 }, { grantStoreDir: grantsDir });
    const job1 = launch(store, run1.id, { grantStoreDir: grantsDir });
    assert.ok(job1.id);
    const startDeadline = Date.now() + 5_000;
    while (Date.now() < startDeadline) {
      const cur = store.job(job1.id);
      if (cur.status === 'running') break;
      await new Promise(res => setTimeout(res, 25));
    }
    assert.equal(store.job(job1.id).status, 'running');

    // Revoke future dispatch while job1 is running.
    const revoked = revokeStudyGrant(store, study.id, {
      reason: 'Pausing authority after anomaly',
      by: 'researcher',
      grantStoreDir: grantsDir,
    });
    assert.equal(revoked.effect, 'future_dispatch_revoked_active_jobs_continue');
    assert.equal(revoked.study.status, 'active', 'revoke does NOT mark study terminal stopped');
    assert.ok(revoked.active_run_ids.includes(run1.id));

    // New dispatch is blocked immediately (even if someone tampers with ledger grant_revoked_at!).
    const tamper = store.study(study.id);
    tamper.config!.grant_revoked_at = null;
    tamper.config!.grant_revoked_reason = null;
    store.put('studies', tamper);
    assert.throws(
      () => prepareAutonomousRun(store, study.id, { name: 'blocked-after-revoke', seed: 2 }, { grantStoreDir: grantsDir }),
      /revoked/i,
    );

    // Already-running detached job finishes cleanly and records its evidence!
    await waitForTerminal(store, run1.id, 12_000);
    assert.equal(store.run(run1.id).status, 'completed');
    assert.equal(store.run(run1.id).ingestion, 'complete');

    // Contrast with stopStudy: transitions study to terminal 'stopped'.
    const stopped = stopStudy(store, study.id, 'Researcher finished study');
    assert.equal(stopped.status, 'stopped');
  } finally {
    store.close();
    if (prevGrantsEnv === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsEnv;
    cleanup();
  }
});

test('R2 Neon regressions: approveStudyUnlock never resurrects revoked grants and concurrent dispatch never overspends max_runs', async () => {
  const { root, grantsDir, cleanup } = makeProject();
  const prevGrantsEnv = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  const store = new Store(root);
  try {
    // 1. approveStudyUnlock on a revoked grant MUST NOT resurrect autonomous authority (P0 #2).
    const study = createAutonomousStudy(store, {
      title: 'Unlock Revoked Guard',
      hypothesis: 'Unlocking eval.mjs must not un-revoke a revoked grant',
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      max_runs: 3,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 120,
      sandbox: { mode: 'off' },
    });
    approveAutonomousStudy(store, study.id, undefined, { grantStoreDir: grantsDir });
    revokeStudyGrant(store, study.id, { reason: 'Revoked before unlock', grantStoreDir: grantsDir });

    const patchFile = join(root, 'unlock.patch');
    writeFileSync(
      patchFile,
      [
        'diff --git a/eval.mjs b/eval.mjs',
        '--- a/eval.mjs',
        '+++ b/eval.mjs',
        '@@ -1 +1 @@',
        '-// immutable evaluator',
        '+// immutable evaluator v2',
        '',
      ].join('\n'),
    );
    proposeStudyUnlock(store, study.id, 'unlock.patch', 'Fix evaluator bug', 'researcher');
    rmSync(patchFile, { force: true });
    const unlocked = approveStudyUnlock(store, study.id, undefined, { grantStoreDir: grantsDir });
    assert.equal(unlocked.new_epoch, 2);
    assert.equal(unlocked.study.config?.approved_at, null, 'revoked grant must remain unapproved after unlock');
    assert.equal(unlocked.study.config?.approval_digest, null);
    assert.throws(
      () => prepareAutonomousRun(store, study.id, { name: 'post-unlock-blocked', seed: 1 }, { grantStoreDir: grantsDir }),
      /revoked/i,
    );

    // 2. Concurrent dispatch calls racing against max_runs=2 never overspend cap (P2 #14).
    const raceStudy = createAutonomousStudy(store, {
      title: 'Concurrent Dispatch Race',
      hypothesis: 'SQLite BEGIN IMMEDIATE enforces max_runs under concurrent dispatches',
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'eval-v1' },
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      max_runs: 2,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 120,
      sandbox: { mode: 'off' },
    });
    approveAutonomousStudy(store, raceStudy.id, undefined, { grantStoreDir: grantsDir });

    const attempts = await Promise.allSettled(
      [1, 2, 3, 4].map(
        i =>
          new Promise<string>((resolveAttempt, rejectAttempt) => {
            setImmediate(() => {
              const s2 = new Store(root);
              try {
                const run = prepareAutonomousRun(
                  s2,
                  raceStudy.id,
                  { name: `race-${i}`, purpose: 'exploration', seed: i },
                  { grantStoreDir: grantsDir },
                );
                resolveAttempt(run.id);
              } catch (err) {
                rejectAttempt(err);
              } finally {
                s2.close();
              }
            });
          }),
      ),
    );
    const succeeded = attempts.filter(a => a.status === 'fulfilled');
    const rejected = attempts.filter(a => a.status === 'rejected');
    assert.equal(succeeded.length, 2, 'exactly max_runs=2 concurrent dispatches may succeed');
    assert.equal(rejected.length, 2, 'remaining concurrent dispatches must fail atomically');
    assert.equal(store.runsForStudy(raceStudy.id).length, 2);
  } finally {
    store.close();
    if (prevGrantsEnv === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsEnv;
    cleanup();
  }
});

test('a mutable file changed during autonomous training invalidates queued evaluation', async () => {
  const { root, grantsDir, cleanup } = makeProject("import { appendFileSync } from 'node:fs'; appendFileSync('train.mjs', '\\n// changed');");
  const previous = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  const store = new Store(root);
  try {
    const study = createAutonomousStudy(store, {
      title: 'Queued source binding', hypothesis: 'Mutable paths are bound at dispatch',
      command_template: [process.execPath, 'train.mjs'], eval_command_template: [process.execPath, 'eval.mjs'],
      metric: 'val_acc', direction: 'maximize', protocol: { dataset: 'fixture', split: 'val', evaluation: 'eval-v1' },
      immutable_paths: ['eval.mjs'], mutable_paths: ['train.mjs'],
      max_runs: 2, max_wall_time_sec: 30, max_total_wall_time_sec: 60, sandbox: { mode: 'off' },
    });
    approveAutonomousStudy(store, study.id, undefined, { grantStoreDir: grantsDir });
    const run = prepareAutonomousRun(store, study.id, { name: 'mutate', seed: 1 }, { grantStoreDir: grantsDir });
    const { id } = launch(store, run.id, { grantStoreDir: grantsDir });
    await waitForTerminal(store, run.id);
    assert.equal(store.events({ type: 'job.started', aggregate_id: id }).length, 1);
    assert.equal(store.events({ type: 'job.eval_started', aggregate_id: id }).length, 0);
    assert.match(store.job(id).reason ?? '', /changed since approval/);
  } finally {
    store.close();
    if (previous === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = previous;
    cleanup();
  }
});
