import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Store,
  approveAutonomousStudy,
  approveStudyUnlock,
  assertAutonomousRunMatchesStudy,
  attachStudyContract,
  createAutonomousStudy,
  createStudy,
  launch,
  mintRemoteApprovalChallenge,
  prepareAutonomousRun,
  prepareStudyApproval,
  previewExperimentProposal,
  previewStudyContract,
  proposeCalibrationRun,
  proposeStudyUnlock,
  saveCheckpoint,
  selectAssistedCandidate,
  studyApprovalDigest,
  validateAutonomousStudyConfig,
  validatePersistedAutonomousStudyConfig,
  verifyStudyGrantAuthority,
  type CreateAutonomousStudyInput,
} from '@mlstack/engine';
import { isRunSettled } from '@mlstack/engine/worker-finalize';

const BARE_SHA = 'a1b2c3d4e5f60718'.repeat(4);
const PREFIXED_SHA = `sha256:${BARE_SHA}`;
const OTHER_SHA = 'f0e1d2c3b4a59687'.repeat(4);

function initGit(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r6-split@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R6 Split Test'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

function makeProject(t: TestContext): { root: string; grantsDir: string; store: Store } {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-split-'));
  const grantsDir = mkdtempSync(join(tmpdir(), 'mlstack-r6-split-grants-'));
  const prevGrantsDir = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(
    join(root, 'train.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      'const out = process.env.MLSTACK_METRICS_JSONL_PATH;',
      "if (out) writeFileSync(out, JSON.stringify({ name: 'val_acc', value: 0.85, step: 1 }) + '\\n');",
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(root, 'eval.mjs'),
    [
      '// immutable evaluator v1',
      "import { writeFileSync } from 'node:fs';",
      'const out = process.env.MLSTACK_METRICS_JSONL_PATH;',
      "if (out) writeFileSync(out, JSON.stringify({ name: 'val_acc', value: 0.85, step: 1 }) + '\\n');",
      '',
    ].join('\n'),
  );
  initGit(root);
  const store = new Store(root);
  writeFileSync(join(store.state, 'sinks.json'), JSON.stringify({ sinks: [] }));
  t.after(() => {
    if (prevGrantsDir === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsDir;
    try {
      store.close();
    } catch {
      /* already closed */
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(grantsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { root, grantsDir, store };
}

function baseStudyInput(overrides: Partial<CreateAutonomousStudyInput> = {}): CreateAutonomousStudyInput {
  return {
    title: 'Split Metadata Study',
    hypothesis: 'Explicit validation split metadata propagates from study contract to every prepared run',
    command_template: [process.execPath, 'train.mjs'],
    eval_command_template: [process.execPath, 'eval.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1' },
    immutable_paths: ['eval.mjs'],
    mutable_paths: ['train.mjs'],
    max_runs: 6,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 300,
    sandbox: { mode: 'off' },
    ...overrides,
  };
}

async function waitForSettled(store: Store, runId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = store.run(runId);
    const job = store.jobFor(runId) ?? null;
    if (isRunSettled(run, job)) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  const run = store.run(runId);
  const job = store.jobFor(runId);
  throw new Error(
    `Timed out waiting for run ${runId} to settle (run.status=${run.status}, ingestion=${run.ingestion}, job.status=${job?.status}, reason=${job?.reason})`,
  );
}

test('R6 study config validates explicit validation split_role and SHA-256 split_digest while keeping legacy contracts intact', () => {
  const base = baseStudyInput();

  // 1. Legacy contract omits split_role and split_digest -> accepted with neither key present.
  const legacy = validateAutonomousStudyConfig(base);
  assert.equal('split_role' in legacy, false);
  assert.equal('split_digest' in legacy, false);

  // 2. Explicit validation split_role + bare 64-hex and sha256:-prefixed SHA-256 split_digest are accepted identically.
  const withBare = validateAutonomousStudyConfig({ ...base, split_role: 'validation', split_digest: BARE_SHA });
  assert.equal(withBare.split_role, 'validation');
  assert.equal(withBare.split_digest, BARE_SHA);

  const withPrefixed = validateAutonomousStudyConfig({ ...base, split_role: 'validation', split_digest: PREFIXED_SHA });
  assert.equal(withPrefixed.split_role, 'validation');
  assert.equal(withPrefixed.split_digest, PREFIXED_SHA);

  // 3. Single-field declarations do not guess the omitted field.
  const digestOnly = validateAutonomousStudyConfig({ ...base, split_digest: BARE_SHA });
  assert.equal(digestOnly.split_digest, BARE_SHA);
  assert.equal('split_role' in digestOnly, false);

  const roleOnly = validateAutonomousStudyConfig({ ...base, split_role: 'validation' });
  assert.equal(roleOnly.split_role, 'validation');
  assert.equal('split_digest' in roleOnly, false);

  // 4. Rejects non-SHA-256 split_digest values.
  for (const badDigest of ['', 'sha256:val-v1', 'abc123', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), ` ${BARE_SHA}`, null, 42]) {
    assert.throws(
      () => validateAutonomousStudyConfig({ ...base, split_digest: badDigest }),
      /split_digest.*SHA-256/i,
      `expected bad split_digest ${JSON.stringify(badDigest)} to fail`,
    );
  }

  // 5. Rejects protected or invalid split_role values.
  for (const badRole of ['test', 'holdout', 'train', '', null, 99]) {
    assert.throws(
      () => validateAutonomousStudyConfig({ ...base, split_role: badRole }),
      /split_role/i,
      `expected bad split_role ${JSON.stringify(badRole)} to fail`,
    );
  }

  // 6. Rejects disguised protected protocol.split even when split_role='validation' is supplied.
  for (const protectedSplit of ['test', 'holdout', 'heldout', 'final', 'cifar100-test']) {
    assert.throws(
      () =>
        validateAutonomousStudyConfig({
          ...base,
          protocol: { dataset: 'cifar100-v1', split: protectedSplit, evaluation: 'top1' },
          split_role: 'validation',
          split_digest: BARE_SHA,
        }),
      /protected/i,
      `expected protected protocol.split "${protectedSplit}" to be rejected`,
    );
    assert.throws(
      () =>
        validateAutonomousStudyConfig({
          ...base,
          protocol: { dataset: 'cifar100-v1', split: protectedSplit, evaluation: 'top1' },
        }),
      /protected/i,
      `expected protected protocol.split "${protectedSplit}" without split_role to be rejected on creation`,
    );
  }

  // 7. Persisted validator preserves valid split metadata and rejects tampered/malformed persisted values.
  const persistedValid = validatePersistedAutonomousStudyConfig({
    ...base,
    split_role: 'validation',
    split_digest: PREFIXED_SHA,
    immutable_digest: 'b'.repeat(64),
    approved_at: null,
    approval_digest: null,
  });
  assert.equal(persistedValid.split_role, 'validation');
  assert.equal(persistedValid.split_digest, PREFIXED_SHA);

  assert.throws(
    () =>
      validatePersistedAutonomousStudyConfig({
        ...base,
        split_role: 'test',
        immutable_digest: 'b'.repeat(64),
        approved_at: null,
        approval_digest: null,
      }),
    /split_role/i,
  );
  assert.throws(
    () =>
      validatePersistedAutonomousStudyConfig({
        ...base,
        split_digest: 'not-a-sha256',
        immutable_digest: 'b'.repeat(64),
        approved_at: null,
        approval_digest: null,
      }),
    /SHA-256/i,
  );
});

test('R6 study approval cryptographically binds split_role and split_digest (TOCTOU, tamper, remote challenge, unlock)', t => {
  const { root, grantsDir, store } = makeProject(t);

  const study = createAutonomousStudy(
    store,
    baseStudyInput({ split_role: 'validation', split_digest: BARE_SHA }),
  );
  assert.equal(study.config?.split_role, 'validation');
  assert.equal(study.config?.split_digest, BARE_SHA);

  // 1. Approval prompt and remote challenge binding surface exact split_role and split_digest.
  const prepared = prepareStudyApproval(store, study.id);
  assert.match(prepared.prompt, new RegExp(`split_role=validation`));
  assert.match(prepared.prompt, new RegExp(`split_digest=${BARE_SHA}`));

  const remote = mintRemoteApprovalChallenge(store, { action: 'study_approve', targetId: study.id });
  assert.equal(remote.challenge.binding.split_role, 'validation');
  assert.equal(remote.challenge.binding.split_digest, BARE_SHA);

  // 2. TOCTOU: tampering with split_digest while approval is pending invalidates expectedApprovalDigest.
  const tamperedDraft = store.study(study.id);
  tamperedDraft.config!.split_digest = OTHER_SHA;
  store.put('studies', tamperedDraft);
  assert.throws(
    () =>
      approveAutonomousStudy(
        store,
        study.id,
        { expectedImmutableDigest: prepared.immutableDigest, expectedApprovalDigest: prepared.approvalDigest },
        { grantStoreDir: grantsDir },
      ),
    /configuration changed while approval was pending/i,
  );

  // Restore original digest and approve cleanly.
  tamperedDraft.config!.split_digest = BARE_SHA;
  store.put('studies', tamperedDraft);
  const approved = approveAutonomousStudy(
    store,
    study.id,
    { expectedImmutableDigest: prepared.immutableDigest, expectedApprovalDigest: prepared.approvalDigest },
    { grantStoreDir: grantsDir },
  );

  // 3. Post-approval tamper of split_digest in SQLite fails verifyStudyGrantAuthority with scope_changed.
  const tamperedApproved = store.study(approved.id);
  tamperedApproved.config!.split_digest = OTHER_SHA;
  store.put('studies', tamperedApproved);
  const authAfterTamper = verifyStudyGrantAuthority(root, tamperedApproved, {
    expectedApprovalDigest: studyApprovalDigest(tamperedApproved),
    overrideDir: grantsDir,
  });
  assert.equal(authAfterTamper.ok, false);
  assert.equal(authAfterTamper.status, 'scope_changed');

  // Restore and verify unlock preserves split_role and split_digest across protocol_epoch bump.
  tamperedApproved.config!.split_digest = BARE_SHA;
  store.put('studies', tamperedApproved);
  const patchPath = join(root, 'unlock.patch');
  writeFileSync(
    patchPath,
    [
      '--- a/eval.mjs',
      '+++ b/eval.mjs',
      '@@ -1,4 +1,4 @@',
      '-// immutable evaluator v1',
      '+// immutable evaluator v2',
      " import { writeFileSync } from 'node:fs';",
      ' const out = process.env.MLSTACK_METRICS_JSONL_PATH;',
      " if (out) writeFileSync(out, JSON.stringify({ name: 'val_acc', value: 0.85, step: 1 }) + '\\n');",
      '',
    ].join('\n'),
  );
  t.after(() => rmSync(patchPath, { force: true }));
  proposeStudyUnlock(store, approved.id, patchPath, 'Update eval comment');
  rmSync(patchPath, { force: true });
  const unlocked = approveStudyUnlock(store, approved.id, undefined, { grantStoreDir: grantsDir });
  assert.equal(unlocked.new_epoch, 2);
  assert.equal(unlocked.study.config?.split_role, 'validation');
  assert.equal(unlocked.study.config?.split_digest, BARE_SHA);
});

test('R6 autonomous and deterministic preparation propagate split_role and split_digest identically to run.spec and eval_peeks without guessing', async t => {
  const { grantsDir, store } = makeProject(t);

  // 1. Study with explicit split_role + sha256:-prefixed split_digest
  const study = createAutonomousStudy(
    store,
    baseStudyInput({ split_role: 'validation', split_digest: PREFIXED_SHA }),
  );
  approveAutonomousStudy(store, study.id, undefined, { grantStoreDir: grantsDir });

  // Preview inherits bound split_role & split_digest even when proposal omits them.
  const preview = previewExperimentProposal(store, study.id, { name: 'baseline-s1', seed: 1 });
  assert.equal(preview.eligible, true);
  assert.equal(preview.dataset_version.split_role, 'validation');
  assert.equal(preview.dataset_version.split_digest, PREFIXED_SHA);

  // Preview rejects conflicting split_digest or split_role.
  const badDigestPreview = previewExperimentProposal(store, study.id, {
    name: 'bad-digest',
    seed: 1,
    split_digest: OTHER_SHA,
  });
  assert.equal(badDigestPreview.eligible, false);
  assert.ok(badDigestPreview.errors.some(e => e.field === 'split_digest'));

  const badRolePreview = previewExperimentProposal(store, study.id, {
    name: 'bad-role',
    seed: 1,
    split_role: 'test',
  });
  assert.equal(badRolePreview.eligible, false);
  assert.ok(badRolePreview.errors.some(e => e.field === 'split_role'));

  // prepareAutonomousRun propagates bound split_role and split_digest identically when omitted in input.
  const trainRun = prepareAutonomousRun(store, study.id, { name: 'baseline-s1', seed: 1 }, { grantStoreDir: grantsDir });
  assert.equal(trainRun.spec.split_role, 'validation');
  assert.equal(trainRun.spec.split_digest, PREFIXED_SHA);

  // Duplicate detection in previewExperimentProposal still catches the exact duplicate when proposal omits split_digest!
  const dupPreview = previewExperimentProposal(store, study.id, { name: 'dup-baseline-s1', seed: 1 });
  assert.equal(dupPreview.eligible, false);
  assert.ok(dupPreview.errors.some(e => e.code === 'duplicate_of_queued_run'));

  // prepareAutonomousRun rejects conflicting split_digest or protected split_role.
  assert.throws(
    () =>
      prepareAutonomousRun(
        store,
        study.id,
        { name: 'conflict-digest', seed: 2, split_digest: OTHER_SHA },
        { grantStoreDir: grantsDir },
      ),
    /split_digest.*does not match approved study/i,
  );
  assert.throws(
    () =>
      prepareAutonomousRun(
        store,
        study.id,
        { name: 'conflict-role', seed: 2, split_role: 'test' },
        { grantStoreDir: grantsDir },
      ),
    /Protected evaluation|split_role/i,
  );

  // Post-prep tamper of run.spec.split_digest is caught by assertAutonomousRunMatchesStudy before launch.
  const tamperedRun = { ...trainRun, spec: { ...trainRun.spec, split_digest: OTHER_SHA } };
  assert.throws(
    () => assertAutonomousRunMatchesStudy(store.study(study.id), tamperedRun),
    /split_digest.*does not match approved study/i,
  );
  const strippedRun = { ...trainRun, spec: { ...trainRun.spec, split_role: undefined } };
  assert.throws(
    () => assertAutonomousRunMatchesStudy(store.study(study.id), strippedRun),
    /split_role.*does not match approved study/i,
  );

  // Launch and verify eval_peeks records exact (dataset_version, split_digest, 'validation', run.id).
  launch(store, trainRun.id, { grantStoreDir: grantsDir });
  await waitForSettled(store, trainRun.id);
  assert.equal(store.run(trainRun.id).status, 'completed');
  const peek = store.getEvalPeek('cifar100-v1', PREFIXED_SHA, 'validation');
  assert.ok(peek, 'expected eval_peeks row keyed to exact study split_digest and validation role');
  assert.equal(peek.peek_count, 1);
  assert.deepEqual(peek.run_ids, [trainRun.id]);

  // Standalone checkpoint eval run also inherits study split_role and split_digest identically.
  const ckptSrc = join(store.root, 'ckpt.pt');
  writeFileSync(ckptSrc, 'fake-checkpoint-bytes');
  const ckptRef = saveCheckpoint(store, trainRun.id, 1, ckptSrc);
  rmSync(ckptSrc, { force: true });
  const evalRun = prepareAutonomousRun(
    store,
    study.id,
    { name: 'eval-step-1', job_kind: 'eval', checkpoint_ref: ckptRef, parent_run_id: trainRun.id },
    { grantStoreDir: grantsDir },
  );
  assert.equal(evalRun.spec.split_role, 'validation');
  assert.equal(evalRun.spec.split_digest, PREFIXED_SHA);

  // 2. Legacy study (omits split_role and split_digest) NEVER guesses metadata.
  const legacyStudy = createAutonomousStudy(store, baseStudyInput({ title: 'Legacy Study' }));
  approveAutonomousStudy(store, legacyStudy.id, undefined, { grantStoreDir: grantsDir });
  const legacyRun = prepareAutonomousRun(
    store,
    legacyStudy.id,
    { name: 'legacy-s1', seed: 1 },
    { grantStoreDir: grantsDir },
  );
  assert.equal(legacyRun.spec.split_role, undefined);
  assert.equal(legacyRun.spec.split_digest, undefined);

  // 3. Partial study (split_digest only) propagates split_digest without guessing split_role.
  const partialStudy = createAutonomousStudy(
    store,
    baseStudyInput({ title: 'Digest Only Study', split_digest: BARE_SHA }),
  );
  approveAutonomousStudy(store, partialStudy.id, undefined, { grantStoreDir: grantsDir });
  const partialRun = prepareAutonomousRun(
    store,
    partialStudy.id,
    { name: 'partial-s1', seed: 1 },
    { grantStoreDir: grantsDir },
  );
  assert.equal(partialRun.spec.split_digest, BARE_SHA);
  assert.equal(partialRun.spec.split_role, undefined);
});

test('R6 contract preview, assisted draft, and calibration draft propagate explicit study split metadata without guessing', t => {
  const { store } = makeProject(t);

  // 1. Plain interactive study with no contract -> assisted draft does NOT guess split_role or split_digest.
  const interactive = createStudy(store, 'Interactive Study', 'Check no guessing');
  const plainAssisted = selectAssistedCandidate(store, interactive.id, {
    name: 'assisted-plain',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1' },
    timeout_seconds: 30,
  });
  assert.equal(plainAssisted.run.spec.split_role, undefined);
  assert.equal(plainAssisted.run.spec.split_digest, undefined);

  // 2. Contract preview & attach include explicit split_role and split_digest.
  const { title: _t, hypothesis: _h, ...contractInput } = baseStudyInput({
    split_role: 'validation',
    split_digest: BARE_SHA,
  });
  const contractPreview = previewStudyContract(store, interactive.id, contractInput);
  assert.equal(contractPreview.config.split_role, 'validation');
  assert.equal(contractPreview.config.split_digest, BARE_SHA);
  assert.match(contractPreview.review_prompt, new RegExp(`split_role=validation`));
  assert.match(contractPreview.review_prompt, new RegExp(`split_digest=${BARE_SHA}`));

  const attached = attachStudyContract(store, interactive.id, contractInput);
  assert.equal(attached.study.config?.split_role, 'validation');
  assert.equal(attached.study.config?.split_digest, BARE_SHA);

  // 3. Assisted draft after contract attach inherits explicit split_role and split_digest identically.
  const boundAssisted = selectAssistedCandidate(store, interactive.id, {
    name: 'assisted-bound',
    purpose: 'baseline',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1' },
    timeout_seconds: 30,
  });
  assert.equal(boundAssisted.run.spec.split_role, 'validation');
  assert.equal(boundAssisted.run.spec.split_digest, BARE_SHA);

  // 4. Calibration draft proposed on interactive study with attached contract propagates explicit split metadata.
  const cal = proposeCalibrationRun(store, interactive.id, { availableGpuIds: [], calibrationTimeoutSec: 30 });
  assert.equal(cal.run.spec.split_role, 'validation');
  assert.equal(cal.run.spec.split_digest, BARE_SHA);
});
