import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TREATMENT_IDENTITY_VERSION,
  checkTreatmentGroupConsistency,
  computeTreatmentIdentity,
  groupRunsByTreatment,
  resolveSeedReplicates,
  splitConfirmationCohort,
  treatmentKeyForRun,
  type RunRecord,
  type TreatmentIdentityContext,
} from '@mlstack/contracts';
import * as treatmentMod from '@mlstack/contracts/treatment';

function makeRun(overrides: Omit<Partial<RunRecord>, 'spec'> & { spec?: Partial<RunRecord['spec']> } = {}): RunRecord {
  const baseSpec: RunRecord['spec'] = {
    name: 'run-1',
    command: ['python3', 'train.py', '--lr', '0.01'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'cross_entropy' },
    timeout_seconds: 300,
    seed: 1,
    ...(overrides.spec ?? {}),
  };
  return {
    id: overrides.id ?? 'run-1',
    study_id: overrides.study_id ?? 'study-1',
    kind: overrides.kind ?? 'managed',
    spec: baseSpec,
    provenance: overrides.provenance !== undefined
      ? overrides.provenance
      : {
          source_digest: 'a'.repeat(64),
          files: ['train.py'],
          git_commit: '1111111',
          git_dirty: false,
          platform: 'linux',
          captured_at: '2026-12-27T00:00:00.000Z',
        },
    status: overrides.status ?? 'completed',
    ingestion: overrides.ingestion ?? 'complete',
    ingestion_error: null,
    created_at: overrides.created_at ?? '2026-12-27T00:00:00.000Z',
    protocol_epoch: overrides.protocol_epoch ?? 1,
  };
}

test('subpath export @mlstack/contracts/treatment matches root exports', () => {
  assert.equal(treatmentMod.computeTreatmentIdentity, computeTreatmentIdentity);
  assert.equal(treatmentMod.treatmentKeyForRun, treatmentKeyForRun);
  assert.equal(treatmentMod.checkTreatmentGroupConsistency, checkTreatmentGroupConsistency);
  assert.equal(treatmentMod.groupRunsByTreatment, groupRunsByTreatment);
  assert.equal(treatmentMod.resolveSeedReplicates, resolveSeedReplicates);
  assert.equal(treatmentMod.splitConfirmationCohort, splitConfirmationCohort);
  assert.equal(TREATMENT_IDENTITY_VERSION, 1);
});

test('computeTreatmentIdentity is deterministic, ignores seed/name, and separates argv, params, checkpoints, and protocol', () => {
  const r1 = makeRun({ id: 'r1', spec: { name: 'cand-s1', seed: 1, command: ['python3', 'train.py', '--lr', '0.05'], parameters: { lr: 0.05, wd: 0.01 } } });
  const r2 = makeRun({ id: 'r2', spec: { name: 'cand-s2', seed: 2, command: ['python3', 'train.py', '--lr', '0.05'], parameters: { wd: 0.01, lr: 0.05 } } });

  const id1 = computeTreatmentIdentity(r1);
  const id2 = computeTreatmentIdentity(r2);
  assert.equal(id1.resolvable, true);
  assert.deepEqual(JSON.parse(id1.treatment_key!), id1.payload);
  assert.equal(id1.treatment_key, id2.treatment_key, 'Same treatment with different seed, name, and param key order must match');
  assert.equal(treatmentKeyForRun(r1), id1.treatment_key);

  // Different argv -> different treatment_key
  const diffArgv = makeRun({ id: 'r3', spec: { command: ['python3', 'train.py', '--lr', '0.06'], parameters: { lr: 0.05, wd: 0.01 } } });
  assert.notEqual(treatmentKeyForRun(diffArgv), id1.treatment_key);

  // Different parameters -> different treatment_key
  const diffParam = makeRun({ id: 'r4', spec: { command: ['python3', 'train.py', '--lr', '0.05'], parameters: { lr: 0.06, wd: 0.01 } } });
  assert.notEqual(treatmentKeyForRun(diffParam), id1.treatment_key);

  // Different checkpoint_ref -> different treatment_key
  const withCkptA = makeRun({
    id: 'r5',
    spec: {
      command: ['python3', 'train.py', '--lr', '0.05'],
      parameters: { lr: 0.05, wd: 0.01 },
      checkpoint_ref: { run_id: 'pre-1', step: 100, path: 'ckpt.pt', sha256: '1'.repeat(64) },
    },
  });
  const withCkptB = makeRun({
    id: 'r6',
    spec: {
      command: ['python3', 'train.py', '--lr', '0.05'],
      parameters: { lr: 0.05, wd: 0.01 },
      checkpoint_ref: { run_id: 'pre-1', step: 100, path: 'ckpt.pt', sha256: '2'.repeat(64) },
    },
  });
  assert.notEqual(treatmentKeyForRun(withCkptA), id1.treatment_key);
  assert.notEqual(treatmentKeyForRun(withCkptA), treatmentKeyForRun(withCkptB));

  // Different protocol / evaluator -> different treatment_key
  const diffEval = makeRun({
    id: 'r7',
    spec: {
      command: ['python3', 'train.py', '--lr', '0.05'],
      parameters: { lr: 0.05, wd: 0.01 },
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'f1_macro' },
    },
  });
  assert.notEqual(treatmentKeyForRun(diffEval), id1.treatment_key);
});

test('seed in argv/parameters is only separated when a replicate binding is explicitly declared and matches spec.seed', () => {
  const s1 = makeRun({ id: 's1', spec: { seed: 1, command: ['python3', 'train.py', '--lr', '0.05', '--seed', '1'], parameters: { lr: 0.05, seed: 1 } } });
  const s2 = makeRun({ id: 's2', spec: { seed: 2, command: ['python3', 'train.py', '--lr', '0.05', '--seed', '2'], parameters: { lr: 0.05, seed: 2 } } });
  const s2Eq = makeRun({ id: 's2eq', spec: { seed: 2, command: ['python3', 'train.py', '--lr', '0.05', '--seed=2'], parameters: { lr: 0.05, seed: 2 } } });
  const mismatchedSeedArg = makeRun({ id: 'smis', spec: { seed: 2, command: ['python3', 'train.py', '--lr', '0.05', '--seed', '99'], parameters: { lr: 0.05, seed: 2 } } });

  // Without declared replicate binding: arbitrary --seed tokens are NEVER stripped!
  assert.notEqual(treatmentKeyForRun(s1), treatmentKeyForRun(s2));

  // With declared replicate binding: matching --seed and seed parameter are separated.
  const ctx: TreatmentIdentityContext = {
    command_template: ['python3', 'train.py'],
    replicate_seed_param: 'seed',
    replicate_seed_flag: '--seed',
  };
  assert.equal(treatmentKeyForRun(s1, ctx), treatmentKeyForRun(s2, ctx));
  // Mismatched --seed 99 while spec.seed=2 is NOT stripped!
  assert.notEqual(treatmentKeyForRun(s1, ctx), treatmentKeyForRun(mismatchedSeedArg, ctx));
  // --seed=2 keeps its flag form distinct from --seed 2, while still normalizing the seed value itself.
  assert.equal(
    treatmentKeyForRun(makeRun({ id: 's1eq', spec: { seed: 1, command: ['python3', 'train.py', '--lr', '0.05', '--seed=1'], parameters: { lr: 0.05, seed: 1 } } }), ctx),
    treatmentKeyForRun(s2Eq, ctx),
  );
});

test('groupRunsByTreatment, checkTreatmentGroupConsistency, and resolveSeedReplicates handle unresolvable runs and retry policies', () => {
  const a1 = makeRun({ id: 'a1', created_at: '2026-12-27T00:01:00.000Z', spec: { seed: 1, command: ['python3', 'train.py', '--lr', '0.05'] } });
  const a1Retry = makeRun({ id: 'a1-retry', created_at: '2026-12-27T00:05:00.000Z', spec: { seed: 1, command: ['python3', 'train.py', '--lr', '0.05'] } });
  const a2 = makeRun({ id: 'a2', created_at: '2026-12-27T00:02:00.000Z', spec: { seed: 2, command: ['python3', 'train.py', '--lr', '0.05'] } });
  const b1 = makeRun({ id: 'b1', created_at: '2026-12-27T00:03:00.000Z', spec: { seed: 1, command: ['python3', 'train.py', '--lr', '0.1'] } });
  const unresolvable = makeRun({ id: 'legacy-1', provenance: null });

  const grouped = groupRunsByTreatment([a1, a2, b1, unresolvable]);
  assert.equal(grouped.groups.length, 2);
  assert.equal(grouped.unresolvable.length, 1);
  assert.equal(grouped.unresolvable[0]!.run.id, 'legacy-1');

  const mixedCheck = checkTreatmentGroupConsistency([a1, b1]);
  assert.equal(mixedCheck.consistent, false);
  assert.equal(mixedCheck.resolvable, true);
  assert.ok(mixedCheck.reasons.some(r => /command/.test(r)));

  const unresCheck = checkTreatmentGroupConsistency([a1, unresolvable]);
  assert.equal(unresCheck.consistent, false);
  assert.equal(unresCheck.resolvable, false);
  assert.deepEqual(unresCheck.unresolvable_run_ids, ['legacy-1']);

  // Duplicate seed policies (never metric-based)
  const rejected = resolveSeedReplicates([a1, a1Retry, a2], 'reject');
  assert.equal(rejected.ok, false);
  assert.deepEqual(rejected.duplicate_seeds, [1]);

  const first = resolveSeedReplicates([a1Retry, a1, a2], 'first_completed');
  assert.equal(first.ok, true);
  assert.deepEqual(first.selected.map(r => r.id), ['a1', 'a2']);
  assert.deepEqual(first.dropped_retries.map(r => r.id), ['a1-retry']);

  const latest = resolveSeedReplicates([a1, a1Retry, a2], 'latest_completed');
  assert.equal(latest.ok, true);
  assert.deepEqual(latest.selected.map(r => r.id), ['a1-retry', 'a2']);
  assert.deepEqual(latest.dropped_retries.map(r => r.id), ['a1']);

  // Mixing confirmation with ANY unlabelled or non-confirmation run must fail.
  const conf1 = makeRun({ id: 'conf-1', spec: { seed: 1, purpose: 'confirmation', command: ['python3', 'train.py', '--lr', '0.05'] } });
  const unlabelled2 = makeRun({ id: 'unlabelled-2', spec: { seed: 2, command: ['python3', 'train.py', '--lr', '0.05'] } });
  const baseline2 = makeRun({ id: 'baseline-2', spec: { seed: 2, purpose: 'baseline', command: ['python3', 'train.py', '--lr', '0.05'] } });
  const ablation2 = makeRun({ id: 'ablation-2', spec: { seed: 2, purpose: 'ablation', command: ['python3', 'train.py', '--lr', '0.05'] } });

  assert.equal(resolveSeedReplicates([conf1, unlabelled2], 'reject').ok, false);
  assert.equal(resolveSeedReplicates([conf1, baseline2], 'reject').ok, false);
  assert.equal(resolveSeedReplicates([conf1, ablation2], 'reject').ok, false);
});
