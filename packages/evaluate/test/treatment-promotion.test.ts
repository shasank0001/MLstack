import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CheckpointRef, ProposalPrimitive, RunRecord } from '@mlstack/contracts';
import {
  evaluatePromotionEligibility,
  findPromotableCandidateGroups,
  type ExperimentResult,
  type PromotionStudyPolicy,
} from '@mlstack/evaluate';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../../..');

interface BundleFixture {
  study: {
    id: string;
    protocol_epoch: number;
    root_run_id: string;
    baseline_run_ids: string[];
    config: { metric: string; direction: 'maximize' | 'minimize' };
  };
  baseline: ExperimentResult[];
  candidates: ExperimentResult[];
}

function loadEvidenceBundle(): BundleFixture {
  return JSON.parse(
    readFileSync(resolve(REPO_ROOT, 'packages/evaluate/test/fixtures/evidence-bundle.json'), 'utf8'),
  ) as BundleFixture;
}

function cloneResult(
  template: ExperimentResult,
  overrides: {
    id: string;
    name?: string;
    seed?: number;
    value: number;
    step?: number;
    source_digest?: string;
    command?: string[];
    parameters?: Record<string, ProposalPrimitive>;
    checkpoint_ref?: CheckpointRef;
    purpose?: RunRecord['spec']['purpose'];
    created_at?: string;
    provenance?: RunRecord['provenance'];
    protocol?: RunRecord['spec']['protocol'];
    split_digest?: string;
    timeout_seconds?: number;
  },
): ExperimentResult {
  const baseRun = structuredClone(template.run);
  const step = overrides.step ?? 2;
  baseRun.id = overrides.id;
  baseRun.spec.name = overrides.name ?? overrides.id;
  if (overrides.seed !== undefined) baseRun.spec.seed = overrides.seed;
  else delete baseRun.spec.seed;
  if (overrides.command) baseRun.spec.command = [...overrides.command];
  if (overrides.parameters) baseRun.spec.parameters = { ...overrides.parameters };
  else delete baseRun.spec.parameters;
  if (overrides.checkpoint_ref) baseRun.spec.checkpoint_ref = { ...overrides.checkpoint_ref };
  else delete baseRun.spec.checkpoint_ref;
  if (overrides.purpose) baseRun.spec.purpose = overrides.purpose;
  else delete baseRun.spec.purpose;
  if (overrides.protocol) baseRun.spec.protocol = { ...overrides.protocol };
  if (overrides.split_digest) baseRun.spec.split_digest = overrides.split_digest;
  if (overrides.timeout_seconds !== undefined) baseRun.spec.timeout_seconds = overrides.timeout_seconds;
  if (overrides.created_at) baseRun.created_at = overrides.created_at;
  if (overrides.provenance !== undefined) {
    baseRun.provenance = overrides.provenance;
  } else if (baseRun.provenance && overrides.source_digest) {
    baseRun.provenance.source_digest = overrides.source_digest;
  }
  baseRun.summary_metrics = {
    primary_final: overrides.value,
    primary_best: overrides.value,
    wall_time_sec: 10,
  };
  return {
    run: baseRun,
    metrics: [
      { name: baseRun.spec.metric, step: 1, value: overrides.value + 0.5 },
      { name: baseRun.spec.metric, step, value: overrides.value },
    ],
  };
}

test('P0 #1 counterexample: six different candidate learning rates sharing source_digest must be rejected', () => {
  const bundle = loadEvidenceBundle();
  const template = bundle.baseline[0]!;

  const baseline = [0, 1, 2, 3, 4, 5].map(seed =>
    cloneResult(template, {
      id: `base-s${seed}`,
      seed,
      value: 2.0,
      step: 2,
      source_digest: 'digest-base-arm',
      command: ['python3', 'train.py', '--lr', '0.01'],
      parameters: { lr: 0.01 },
    }),
  );

  // Exact audit counterexample: candidate LRs 0.02..0.07 across seeds 0..5, same source_digest.
  const mixedCandidates = [0, 1, 2, 3, 4, 5].map(seed => {
    const lr = Number((0.02 + seed * 0.01).toFixed(2));
    return cloneResult(template, {
      id: `cand-mixed-s${seed}`,
      seed,
      value: 1.0,
      step: 2,
      source_digest: 'digest-cand-arm',
      command: ['python3', 'train.py', '--lr', String(lr)],
      parameters: { lr },
    });
  });

  const policy: PromotionStudyPolicy = {
    id: bundle.study.id,
    protocol_epoch: 1,
    baseline_run_ids: baseline.map(b => b.run.id),
    promote_after_seeds: 6,
    promote_require_ci: true,
    metric: 'val_loss',
    direction: 'minimize',
  };

  const gate = evaluatePromotionEligibility({
    study: policy,
    candidates: mixedCandidates,
    baseline,
    strict_auto: true,
  });
  assert.equal(gate.eligible, false, 'Mixed-LR candidate group must not be eligible');
  assert.equal(gate.readiness, 'blocked_integrity_failure');
  assert.ok(gate.reasons.some(r => /treatment/i.test(r)), `Expected treatment mismatch reason, got: ${gate.reasons.join('; ')}`);

  // Discovery must not promote the mixed-LR group either.
  const discovered = findPromotableCandidateGroups(policy, [...baseline, ...mixedCandidates], {
    strict_auto: true,
  });
  assert.equal(discovered.length, 0, 'Discovery must not group six different treatments into a 6-seed candidate');
});

test('P0 #1: mixed argv, mixed parameters, mixed checkpoints, and duplicate seeds are rejected; real 6-replicate control passes', () => {
  const bundle = loadEvidenceBundle();
  const template = bundle.baseline[0]!;

  const baseline = [0, 1, 2, 3, 4, 5].map(seed =>
    cloneResult(template, {
      id: `base-s${seed}`,
      seed,
      value: 2.0,
      step: 2,
      source_digest: 'digest-shared-source',
      command: ['python3', 'train.py', '--lr', '0.01'],
      parameters: { lr: 0.01 },
    }),
  );

  const policy: PromotionStudyPolicy = {
    id: bundle.study.id,
    protocol_epoch: 1,
    baseline_run_ids: baseline.map(b => b.run.id),
    promote_after_seeds: 6,
    promote_require_ci: true,
    metric: 'val_loss',
    direction: 'minimize',
  };

  // 1. Real 6-replicate positive control sharing the SAME source_digest as baseline, differing only by --lr 0.05.
  const realCand = [0, 1, 2, 3, 4, 5].map(seed =>
    cloneResult(template, {
      id: `cand-real-s${seed}`,
      seed,
      value: 1.0,
      step: 2,
      source_digest: 'digest-shared-source',
      command: ['python3', 'train.py', '--lr', '0.05'],
      parameters: { lr: 0.05 },
    }),
  );

  const realGate = evaluatePromotionEligibility({
    study: policy,
    candidates: realCand,
    baseline,
    strict_auto: true,
  });
  assert.equal(realGate.eligible, true, `Positive control failed: ${realGate.reasons.join('; ')}`);
  assert.equal(realGate.readiness, 'strict_ready');
  assert.equal(realGate.delta, -1);
  assert.deepEqual(realGate.warning_codes, []);

  // Same-source baseline must NOT cause discovery to drop the --lr 0.05 candidate!
  const discoveredSameSource = findPromotableCandidateGroups(policy, [...baseline, ...realCand], {
    strict_auto: true,
  });
  assert.equal(discoveredSameSource.length, 1, 'Same-source different-treatment candidate must be discovered');
  assert.deepEqual(
    [...discoveredSameSource[0]!.run_ids].sort(),
    realCand.map(c => c.run.id).sort(),
  );

  // 2. Mixed argv only (no parameters field).
  const mixedArgv = [0, 1, 2, 3, 4, 5].map(seed =>
    cloneResult(template, {
      id: `cand-argv-s${seed}`,
      seed,
      value: 0.5,
      step: 2,
      source_digest: 'digest-argv',
      command: ['python3', 'train.py', '--lr', `0.0${seed + 2}`],
    }),
  );
  const argvGate = evaluatePromotionEligibility({ study: policy, candidates: mixedArgv, baseline, strict_auto: true });
  assert.equal(argvGate.eligible, false);
  assert.ok(argvGate.reasons.some(r => /treatment|command/i.test(r)));

  // 3. Mixed parameters only (same command & source).
  const mixedParams = [0, 1, 2, 3, 4, 5].map(seed =>
    cloneResult(template, {
      id: `cand-param-s${seed}`,
      seed,
      value: 0.5,
      step: 2,
      source_digest: 'digest-param',
      command: ['python3', 'train.py'],
      parameters: { dropout: Number((0.1 * (seed + 1)).toFixed(1)) },
    }),
  );
  const paramGate = evaluatePromotionEligibility({ study: policy, candidates: mixedParams, baseline, strict_auto: true });
  assert.equal(paramGate.eligible, false);
  assert.ok(paramGate.reasons.some(r => /treatment|parameter/i.test(r)));

  // 4. Mixed checkpoint inputs (same source & command, different checkpoint_ref).
  const mixedCkpt = [0, 1, 2, 3, 4, 5].map(seed =>
    cloneResult(template, {
      id: `cand-ckpt-s${seed}`,
      seed,
      value: 0.5,
      step: 2,
      source_digest: 'digest-ckpt',
      command: ['python3', 'train.py'],
      checkpoint_ref: {
        run_id: `pretrain-${seed}`,
        step: 100,
        path: `checkpoints/step-100.pt`,
        sha256: `${seed}`.repeat(64),
      },
    }),
  );
  const ckptGate = evaluatePromotionEligibility({ study: policy, candidates: mixedCkpt, baseline, strict_auto: true });
  assert.equal(ckptGate.eligible, false);
  assert.ok(ckptGate.reasons.some(r => /treatment|checkpoint/i.test(r)));

  // 5. Mixed group with better score (0.5) must NEVER beat or replace the real winner (1.0) in discovery!
  const discoveredWithNoise = findPromotableCandidateGroups(
    policy,
    [...baseline, ...realCand, ...mixedArgv, ...mixedParams, ...mixedCkpt],
    { strict_auto: true },
  );
  assert.equal(discoveredWithNoise.length, 1);
  assert.deepEqual(
    [...discoveredWithNoise[0]!.run_ids].sort(),
    realCand.map(c => c.run.id).sort(),
  );

  // 6. Duplicate seed in explicit promotion gate is rejected even when 6 distinct seeds exist.
  const dupSeedCand = [
    ...realCand,
    cloneResult(template, {
      id: 'cand-real-s0-dup',
      seed: 0,
      value: 0.4,
      step: 2,
      source_digest: 'digest-shared-source',
      command: ['python3', 'train.py', '--lr', '0.05'],
      parameters: { lr: 0.05 },
      created_at: '2026-12-12T01:00:00.000Z',
    }),
  ];
  const dupGate = evaluatePromotionEligibility({
    study: policy,
    candidates: dupSeedCand,
    baseline,
    strict_auto: true,
  });
  assert.equal(dupGate.eligible, false, 'Duplicate seed in candidate group must be rejected');
  assert.ok(dupGate.reasons.some(r => /duplicate seed/i.test(r)));
});

test('P0 #1: disjoint exploration/confirmation cohorts and unresolvable legacy grouping', () => {
  const bundle = loadEvidenceBundle();
  const template = bundle.baseline[0]!;

  // Baseline has confirmation seeds 101..106.
  const baseline = [101, 102, 103, 104, 105, 106].map(seed =>
    cloneResult(template, {
      id: `base-c${seed}`,
      seed,
      value: 2.0,
      step: 2,
      source_digest: 'digest-base',
      command: ['python3', 'train.py', '--lr', '0.01'],
      purpose: 'confirmation',
    }),
  );

  const policy: PromotionStudyPolicy = {
    id: bundle.study.id,
    protocol_epoch: 1,
    baseline_run_ids: baseline.map(b => b.run.id),
    promote_after_seeds: 6,
    promote_require_ci: true,
    metric: 'val_loss',
    direction: 'minimize',
  };

  // Candidate has 1 exploration run (seed 1) + 6 disjoint confirmation runs (seeds 101..106).
  const exploreRun = cloneResult(template, {
    id: 'cand-explore-s1',
    seed: 1,
    value: 0.8,
    step: 2,
    source_digest: 'digest-cand',
    command: ['python3', 'train.py', '--lr', '0.05'],
    purpose: 'exploration',
  });
  const confirmRuns = [101, 102, 103, 104, 105, 106].map(seed =>
    cloneResult(template, {
      id: `cand-confirm-s${seed}`,
      seed,
      value: 1.0,
      step: 2,
      source_digest: 'digest-cand',
      command: ['python3', 'train.py', '--lr', '0.05'],
      purpose: 'confirmation',
    }),
  );

  // Discovery must evaluate the clean 6-seed confirmation cohort without being polluted by seed 1.
  const discovered = findPromotableCandidateGroups(
    policy,
    [...baseline, exploreRun, ...confirmRuns],
    { strict_auto: true },
  );
  assert.equal(discovered.length, 1, 'Disjoint confirmation cohort must be discovered and paired cleanly');
  assert.deepEqual(
    [...discovered[0]!.run_ids].sort(),
    confirmRuns.map(r => r.run.id).sort(),
  );

  // Only 5 confirmation runs + 1 exploration run must NOT promote as 6 confirmation seeds.
  const incomplete = findPromotableCandidateGroups(
    policy,
    [...baseline, exploreRun, ...confirmRuns.slice(0, 5)],
    { strict_auto: true },
  );
  assert.equal(incomplete.length, 0, '5 confirmation seeds + 1 exploration seed must not satisfy 6-seed confirmation');

  // Matching a baseline seed does not convert exploration into a confirmation.
  exploreRun.run.spec.seed = 106;
  const mixed = [...confirmRuns.slice(0, 5), exploreRun];
  assert.deepEqual(findPromotableCandidateGroups(policy, [...baseline, ...mixed], { strict_auto: true }), []);
  assert.equal(evaluatePromotionEligibility({ study: policy, candidates: mixed, baseline, strict_auto: true }).eligible, false);

  // Unresolvable grouping (missing provenance/source_digest) is explicitly flagged.
  const unresolvable = [101, 102].map(seed =>
    cloneResult(template, {
      id: `legacy-no-prov-${seed}`,
      seed,
      value: 1.0,
      step: 2,
      provenance: null,
    }),
  );
  const legacyGate = evaluatePromotionEligibility({
    study: { ...policy, promote_after_seeds: 2, promote_require_ci: false, baseline_run_ids: [baseline[0]!.run.id, baseline[1]!.run.id] },
    candidates: unresolvable,
    baseline: baseline.slice(0, 2),
  });
  assert.equal(legacyGate.eligible, false);
  assert.ok(legacyGate.reasons.some(r => /unresolvable|source_digest/i.test(r)));
});

test('P0 #1: retry policies (failed attempt + completed retry, duplicate completed seed reject vs deterministic first/latest) and declared seed binding', () => {
  const bundle = loadEvidenceBundle();
  const template = bundle.baseline[0]!;

  const baseline = [1, 2].map(seed =>
    cloneResult(template, {
      id: `base-s${seed}`,
      seed,
      value: 2.0,
      step: 2,
      source_digest: 'digest-shared',
      command: ['python3', 'train.py', '--lr', '0.01', '--seed', String(seed)],
    }),
  );

  const policy: PromotionStudyPolicy = {
    id: bundle.study.id,
    protocol_epoch: 1,
    baseline_run_ids: baseline.map(b => b.run.id),
    promote_after_seeds: 2,
    promote_require_ci: false,
    metric: 'val_loss',
    direction: 'minimize',
  };

  // Candidate replicates carry --seed <seed> in argv.
  const cand1Early = cloneResult(template, {
    id: 'cand-s1-early',
    seed: 1,
    value: 1.4,
    step: 2,
    source_digest: 'digest-shared',
    command: ['python3', 'train.py', '--lr', '0.1', '--seed', '1'],
    created_at: '2026-12-27T00:01:00.000Z',
  });
  const cand1Late = cloneResult(template, {
    id: 'cand-s1-late',
    seed: 1,
    value: 0.9,
    step: 2,
    source_digest: 'digest-shared',
    command: ['python3', 'train.py', '--lr', '0.1', '--seed', '1'],
    created_at: '2026-12-27T00:05:00.000Z',
  });
  const cand2 = cloneResult(template, {
    id: 'cand-s2',
    seed: 2,
    value: 1.2,
    step: 2,
    source_digest: 'digest-shared',
    command: ['python3', 'train.py', '--lr', '0.1', '--seed', '2'],
    created_at: '2026-12-27T00:02:00.000Z',
  });
  const failedAttempt = cloneResult(template, {
    id: 'cand-s2-failed',
    seed: 2,
    value: 0.1,
    step: 2,
    source_digest: 'digest-shared',
    command: ['python3', 'train.py', '--lr', '0.1', '--seed', '2'],
    created_at: '2026-12-27T00:00:30.000Z',
  });
  failedAttempt.run.status = 'failed';
  failedAttempt.run.ingestion = 'not_available';

  // Without declared replicate seed binding, --seed 1 and --seed 2 are NOT arbitrarily stripped.
  const withoutBinding = findPromotableCandidateGroups(policy, [...baseline, cand1Early, cand2]);
  assert.equal(withoutBinding.length, 0, 'Arbitrary --seed argv must not be stripped without declared replicate binding');

  const seedCtx = { replicate_seed_flag: '--seed' };
  const gateInput = { study: policy, candidates: [cand1Early, cand2], baseline };
  assert.equal(evaluatePromotionEligibility(gateInput).eligible, false);
  assert.equal(evaluatePromotionEligibility(gateInput, seedCtx).eligible, true);

  // Failed attempt + single completed retry per seed succeeds under default reject policy.
  const afterFailedRetry = findPromotableCandidateGroups(
    policy,
    [...baseline, cand1Early, failedAttempt, cand2],
    { treatment_context: seedCtx },
  );
  assert.equal(afterFailedRetry.length, 1);
  assert.deepEqual([...afterFailedRetry[0]!.run_ids].sort(), ['cand-s1-early', 'cand-s2']);

  // Duplicate completed seed 1 is rejected by default ('reject' policy).
  const dupRejected = findPromotableCandidateGroups(
    policy,
    [...baseline, cand1Early, cand1Late, cand2],
    { treatment_context: seedCtx },
  );
  assert.equal(dupRejected.length, 0, 'Duplicate completed seed must be rejected under default retry_policy="reject"');

  // Predeclared 'first_completed' selects cand-s1-early (worse loss 1.4, NOT cherry-picking 0.9!).
  const firstPolicy = findPromotableCandidateGroups(
    policy,
    [...baseline, cand1Late, cand1Early, cand2],
    { treatment_context: seedCtx, retry_policy: 'first_completed' },
  );
  assert.equal(firstPolicy.length, 1);
  assert.deepEqual([...firstPolicy[0]!.run_ids].sort(), ['cand-s1-early', 'cand-s2']);
  assert.equal(firstPolicy[0]!.mean_value, 1.3);

  // Predeclared 'latest_completed' selects cand-s1-late (loss 0.9).
  const latestPolicy = findPromotableCandidateGroups(
    policy,
    [...baseline, cand1Early, cand1Late, cand2],
    { treatment_context: seedCtx, retry_policy: 'latest_completed' },
  );
  assert.equal(latestPolicy.length, 1);
  assert.deepEqual([...latestPolicy[0]!.run_ids].sort(), ['cand-s1-late', 'cand-s2']);
  assert.equal(latestPolicy[0]!.mean_value, 1.05);
});

test('P0 #1/#2 follow-ups: unlabelled mixing, aux-only confirmation blocking exploration fallback, null-provenance managed baseline, and compute_at_quality discovery ranking', () => {
  const bundle = loadEvidenceBundle();
  const template = bundle.baseline[0]!;

  const baseline = [1, 2].map(seed =>
    cloneResult(template, {
      id: `f-base-s${seed}`,
      seed,
      value: 2.0,
      step: 2,
      source_digest: 'digest-base-f',
      command: ['python3', 'train.py', '--lr', '0.01'],
      purpose: 'confirmation',
    }),
  );
  const policy: PromotionStudyPolicy = {
    id: bundle.study.id,
    protocol_epoch: 1,
    baseline_run_ids: baseline.map(b => b.run.id),
    promote_after_seeds: 2,
    promote_require_ci: false,
    metric: 'val_loss',
    direction: 'minimize',
  };

  // 1. Explicit gate rejects mixing confirmation with unlabelled or non-confirmation runs.
  const conf1 = cloneResult(template, {
    id: 'f-conf-1', seed: 1, value: 1.0, step: 2,
    source_digest: 'digest-cand-f', command: ['python3', 'train.py', '--lr', '0.05'], purpose: 'confirmation',
  });
  const unlabelled2 = cloneResult(template, {
    id: 'f-unlabelled-2', seed: 2, value: 1.0, step: 2,
    source_digest: 'digest-cand-f', command: ['python3', 'train.py', '--lr', '0.05'],
  });
  const ablation2 = cloneResult(template, {
    id: 'f-ablation-2', seed: 2, value: 1.0, step: 2,
    source_digest: 'digest-cand-f', command: ['python3', 'train.py', '--lr', '0.05'], purpose: 'ablation',
  });
  assert.equal(evaluatePromotionEligibility({ study: policy, candidates: [conf1, unlabelled2], baseline }).eligible, false);
  assert.equal(evaluatePromotionEligibility({ study: policy, candidates: [conf1, ablation2], baseline }).eligible, false);

  // 2. Aux-only confirmation run blocks fallback to exploration runs in findPromotableCandidateGroups.
  const explRuns = [1, 2].map(seed =>
    cloneResult(template, {
      id: `f-expl-s${seed}`, seed, value: 0.9, step: 2,
      source_digest: 'digest-aux-f', command: ['python3', 'train.py', '--lr', '0.08'], purpose: 'exploration',
    }),
  );
  const auxConf = cloneResult(template, {
    id: 'f-aux-conf-1', seed: 1, value: 0.9, step: 2,
    source_digest: 'digest-aux-f', command: ['python3', 'train.py', '--lr', '0.08'], purpose: 'confirmation',
  });
  auxConf.run.summary_metrics = null;
  auxConf.metrics = [{ name: 'aux_loss', step: 1, value: 0.5 }];
  assert.deepEqual(
    findPromotableCandidateGroups(policy, [...baseline, ...explRuns, auxConf]),
    [],
    'Aux-only confirmation run must prevent falling back to exploration runs',
  );

  // 3. Managed multi-seed baseline with null provenance must be rejected.
  const nullBase1 = cloneResult(template, {
    id: 'f-null-base-1', seed: 1, value: 2.0, step: 2,
    provenance: null, command: ['python3', 'train.py', '--lr', '0.01'], purpose: 'confirmation',
  });
  const conf2 = cloneResult(template, {
    id: 'f-conf-2', seed: 2, value: 1.0, step: 2,
    source_digest: 'digest-cand-f', command: ['python3', 'train.py', '--lr', '0.05'], purpose: 'confirmation',
  });
  const nullBaseGate = evaluatePromotionEligibility({
    study: policy,
    candidates: [conf1, conf2],
    baseline: [nullBase1, baseline[1]!],
  });
  assert.equal(nullBaseGate.eligible, false);
  assert.ok(nullBaseGate.reasons.some(r => /Baseline:.*source_digest|Baseline:.*Unresolvable/i.test(r)));

  // 4. Pure Evaluate discovery ranks compute_at_quality by measured wall_time_sec (minimize, units, mean).
  const makeComputeRun = (id: string, seed: number, acc: number, wallSec: number, lr: string): ExperimentResult => {
    const res = cloneResult(template, {
      id, seed, value: acc, step: 2,
      source_digest: 'digest-compute', command: ['python3', 'train.py', '--lr', lr],
    });
    res.run.spec.metric = 'val_acc';
    res.run.spec.direction = 'maximize';
    res.run.summary_metrics = { primary_final: acc, primary_best: acc, wall_time_sec: wallSec };
    res.metrics = [{ name: 'val_acc', step: 2, value: acc }];
    return res;
  };
  const compBase = [
    makeComputeRun('cb-1', 1, 0.81, 60, '0.01'),
    makeComputeRun('cb-2', 2, 0.81, 60, '0.01'),
  ];
  const fastArm = [
    makeComputeRun('cf-1', 1, 0.82, 20, '0.05'),
    makeComputeRun('cf-2', 2, 0.82, 30, '0.05'),
  ];
  const slowHighAccArm = [
    makeComputeRun('cs-1', 1, 0.96, 40, '0.02'),
    makeComputeRun('cs-2', 2, 0.96, 50, '0.02'),
  ];
  const computePolicy: PromotionStudyPolicy = {
    id: bundle.study.id,
    protocol_epoch: 1,
    baseline_run_ids: compBase.map(b => b.run.id),
    promote_after_seeds: 2,
    promote_require_ci: false,
    metric: 'val_acc',
    direction: 'maximize',
    objective: { kind: 'compute_at_quality', threshold: 0.80 },
  };
  const ranked = findPromotableCandidateGroups(computePolicy, [...compBase, ...slowHighAccArm, ...fastArm]);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0]!.metric, 'wall_time_sec');
  assert.equal(ranked[0]!.direction, 'minimize');
  assert.equal(ranked[0]!.mean_value, 25);
  assert.equal(ranked[0]!.representative_run_id, 'cf-1');
  assert.equal(ranked[1]!.metric, 'wall_time_sec');
  assert.equal(ranked[1]!.direction, 'minimize');
  assert.equal(ranked[1]!.mean_value, 45);
});
