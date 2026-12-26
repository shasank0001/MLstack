import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createAutonomousStudy,
  createStudy,
  decodeChallengeToken,
  formatRemoteChallengeReview,
  generateApproverKeypair,
  getRemoteApprovalChallenge,
  importExternalRun,
  loadTrustedApproverKeys,
  mintRemoteApprovalChallenge,
  propose,
  proposeStudyUnlock,
  revokeApproverKey,
  signRemoteApprovalChallenge,
  Store,
  trustApproverPublicKey,
  verifyAndExecuteRemoteApproval,
} from '@mlstack/engine';

function makeGitProject(work: string, name: string): string {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'train.mjs'),
    `import { writeFileSync } from 'node:fs';
const out = process.env.MLSTACK_METRICS_PATH;
if (out) writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.91 }] }));
`,
  );
  writeFileSync(join(dir, 'eval.py'), 'print("eval")\n');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@mlstack.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'MLStack Test'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

test('Phase 8B: Ed25519 remote approval lifecycle, TOCTOU, single-use replay, TTL, revocation, study_approve & study_unlock', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-8b-')));
  try {
    const project = makeGitProject(work, 'proj');
    const keyPath = join(work, 'laptop', 'approver.key');
    const otherKeyPath = join(work, 'attacker', 'approver.key');
    const trustPath = join(work, 'remote', 'trusted-approvers.pub');

    // 1. Keygen (passphrase-encrypted + mode 0600) & trust store
    const gen = generateApproverKeypair({
      keyPath,
      passphrase: 'correct-horse-battery',
      label: 'my-laptop',
    });
    assert.equal(gen.encrypted, true);
    assert.equal(gen.warning, null);
    assert.equal(statSync(gen.key_path).mode & 0o777, 0o600);

    const attackerGen = generateApproverKeypair({ keyPath: otherKeyPath, label: 'attacker' });
    assert.equal(attackerGen.encrypted, false);
    assert.ok(attackerGen.warning);

    const trusted = trustApproverPublicKey(gen.public_key_line, { trustStorePath: trustPath });
    assert.equal(trusted.added, true);
    assert.equal(loadTrustedApproverKeys(trustPath).keys.length, 1);

    const store = new Store(project);
    try {
      const study = createStudy(store, 'Remote Study', 'Verify Ed25519 remote launch');
      const run = propose(store, study.id, {
        name: 'remote-baseline',
        command: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'acc' },
        source_files: ['train.mjs'],
        timeout_seconds: 30,
        seed: 7,
      });

      // 2. Mint challenge + regenerate without creating duplicate runs
      const m1 = mintRemoteApprovalChallenge(store, {
        action: 'run_launch',
        targetId: run.id,
        ttlSeconds: 120,
      });
      const m2 = mintRemoteApprovalChallenge(store, {
        action: 'run_launch',
        targetId: run.id,
        ttlSeconds: 120,
      });
      assert.notEqual(m1.challenge.challenge_id, m2.challenge.challenge_id);
      assert.equal(store.list('runs').length, 1, 'Regenerating challenge must not create duplicate runs');

      const decoded = decodeChallengeToken(m2.challenge_token);
      assert.equal(decoded.challenge_id, m2.challenge.challenge_id);
      const review = formatRemoteChallengeReview(decoded, gen.fingerprint);
      assert.match(review, /remote-baseline/);
      assert.match(review, /Canonical Binding SHA-256:/);
      assert.ok(getRemoteApprovalChallenge(store, m2.challenge.challenge_id));

      // 3. Untrusted key rejected
      const badKeyReceipt = signRemoteApprovalChallenge(m2.challenge, { keyPath: otherKeyPath });
      assert.throws(
        () => verifyAndExecuteRemoteApproval(store, badKeyReceipt.receipt_token, { trustStorePath: trustPath }),
        /Untrusted or revoked/,
      );

      // 4. Wrong passphrase cannot sign
      assert.throws(
        () => signRemoteApprovalChallenge(m2.challenge, { keyPath, passphrase: 'wrong' }),
      );

      // 5. Expired challenge rejected
      const signedM1 = signRemoteApprovalChallenge(m1.challenge, {
        keyPath,
        passphrase: 'correct-horse-battery',
      });
      assert.throws(
        () =>
          verifyAndExecuteRemoteApproval(store, signedM1.receipt_token, {
            trustStorePath: trustPath,
            nowMs: Date.parse(m1.challenge.expires_at) + 5_000,
          }),
        /expired/i,
      );

      // 6. Wrong machine rejected
      assert.throws(
        () =>
          verifyAndExecuteRemoteApproval(store, signedM1.receipt_token, {
            trustStorePath: trustPath,
            expectedMachineId: 'other-machine.local',
          }),
        /machine mismatch/i,
      );

      // 7. Source tamper between mint and verify rejected by TOCTOU (challenge remains unconsumed on rollback)
      const signedM2 = signRemoteApprovalChallenge(m2.challenge, {
        keyPath,
        passphrase: 'correct-horse-battery',
      });
      const origTrain = `import { writeFileSync } from 'node:fs';
const out = process.env.MLSTACK_METRICS_PATH;
if (out) writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', step: 1, value: 0.91 }] }));
`;
      writeFileSync(join(project, 'train.mjs'), `${origTrain}\n// tampered\n`);
      assert.throws(
        () => verifyAndExecuteRemoteApproval(store, signedM2.receipt_token, { trustStorePath: trustPath }),
        /Source files changed/,
      );
      // Restore exact original bytes -> valid receipt succeeds atomically and launches worker!
      writeFileSync(join(project, 'train.mjs'), origTrain);

      const execRes = verifyAndExecuteRemoteApproval(store, signedM2.receipt_token, {
        trustStorePath: trustPath,
      });
      assert.equal(execRes.verified, true);
      assert.equal(execRes.action, 'run_launch');
      assert.equal(execRes.key_fingerprint, gen.fingerprint);

      // 8. Single-use replay rejected immediately
      assert.throws(
        () => verifyAndExecuteRemoteApproval(store, signedM2.receipt_token, { trustStorePath: trustPath }),
        /already consumed/i,
      );

      const deadline = Date.now() + 15_000;
      let latest = store.run(run.id);
      while ((latest.status === 'active' || latest.ingestion === 'pending') && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 100));
        latest = store.run(run.id);
      }
      assert.equal(latest.status, 'completed');
      assert.equal(latest.ingestion, 'complete');

      // 9. Autonomous Study Contract + Protocol Unlock remote approvals
      const autoStudy = createAutonomousStudy(store, {
        title: 'Remote Auto Study',
        hypothesis: 'Verify remote contract & unlock signing',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'acc' },
        command_template: [process.execPath, 'train.mjs'],
        mutable_paths: ['train.mjs'],
        immutable_paths: ['eval.py'],
        max_runs: 3,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
      });
      const studyCh = mintRemoteApprovalChallenge(store, {
        action: 'study_approve',
        targetId: autoStudy.id,
      });
      const studyRc = signRemoteApprovalChallenge(studyCh.challenge, {
        keyPath,
        passphrase: 'correct-horse-battery',
      });
      const studyApproved = verifyAndExecuteRemoteApproval(store, studyRc.receipt_token, {
        trustStorePath: trustPath,
      });
      assert.equal(studyApproved.action, 'study_approve');
      assert.ok(store.study(autoStudy.id).config?.approved_at);

      writeFileSync(
        join(project, 'fix-eval.patch'),
        '--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-print("eval")\n+print("eval-v2")\n',
      );
      proposeStudyUnlock(store, autoStudy.id, 'fix-eval.patch', 'Fix eval metric bug', 'agent');
      const unlockCh = mintRemoteApprovalChallenge(store, {
        action: 'study_unlock',
        targetId: autoStudy.id,
      });
      const unlockRc = signRemoteApprovalChallenge(unlockCh.challenge, {
        keyPath,
        passphrase: 'correct-horse-battery',
      });
      const unlockRes = verifyAndExecuteRemoteApproval(store, unlockRc.receipt_token, {
        trustStorePath: trustPath,
      });
      assert.equal(unlockRes.action, 'study_unlock');
      assert.equal(store.study(autoStudy.id).protocol_epoch, 2);

      // 9b. Remote study_apply for an imported validation run carries the external-evidence warning
      const extRun = importExternalRun(store, autoStudy.id, {
        schema_version: 1,
        name: 'external-cand',
        evidence_provenance: 'imported',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'acc' },
        metrics: [{ name: 'val_acc', step: 1, value: 0.9 }],
        seed: 7,
      });
      const extBranch = `mlstack/run-${extRun.id}`;
      const extWt = join(work, `wt-${extRun.id}`);
      execFileSync('git', ['worktree', 'add', '-b', extBranch, extWt, store.study(autoStudy.id).base_ref!], { cwd: store.root, stdio: 'pipe' });
      writeFileSync(join(extWt, 'train.mjs'), 'console.log("external patch");\n');
      execFileSync('git', ['add', 'train.mjs'], { cwd: extWt, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'external patch'], { cwd: extWt, stdio: 'pipe' });
      execFileSync('git', ['worktree', 'remove', '--force', extWt], { cwd: store.root, stdio: 'pipe' });
      const extSaved = store.run(extRun.id);
      extSaved.worktree_branch = extBranch;
      store.put('runs', extSaved);
      const extApplyCh = mintRemoteApprovalChallenge(store, {
        action: 'study_apply',
        studyId: autoStudy.id,
        targetId: extRun.id,
      });
      const extReview = formatRemoteChallengeReview(extApplyCh.challenge);
      assert.match(extReview, /Provenance:\s+imported/);
      assert.match(extReview, /WARNING:\s+External evidence/i);
      assert.match(extApplyCh.challenge.summary, /EXTERNAL/i);

      // 10. Revoked key rejected
      const rev = revokeApproverKey(gen.fingerprint, { trustStorePath: trustPath });
      assert.equal(rev.revoked, true);
      assert.equal(rev.remaining, 0);
      const run2 = propose(store, study.id, {
        name: 'after-revoke',
        command: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'acc' },
        source_files: ['train.mjs'],
        timeout_seconds: 30,
        seed: 9,
      });
      const revCh = mintRemoteApprovalChallenge(store, { action: 'run_launch', targetId: run2.id });
      const revRc = signRemoteApprovalChallenge(revCh.challenge, {
        keyPath,
        passphrase: 'correct-horse-battery',
      });
      assert.throws(
        () => verifyAndExecuteRemoteApproval(store, revRc.receipt_token, { trustStorePath: trustPath }),
        /No trusted remote approver keys/,
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
