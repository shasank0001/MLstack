import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { MetricPoint, RunRecord } from '@mlstack/contracts';
import {
  aggregateMetric,
  buildReportData,
  buildRunTreeFromResults,
  compareExperimentGroups,
  compareRunPair,
  computeRunDiagnostics,
  evaluatePromotionEligibility,
  findPromotableCandidateGroups,
  linearSlope,
  parseAndRankErrorSlices,
  validateExternalExperimentResult,
  type ExperimentResult,
  type ReportInput,
} from '@mlstack/evaluate';

const FIXTURE_PATH = resolve(import.meta.dirname, '../../test/fixtures/evidence-bundle.json');

interface EvidenceFixture {
  study: ReportInput['study'];
  baseline: ExperimentResult[];
  candidates: ExperimentResult[];
}

function loadFixture(): EvidenceFixture {
  return JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as EvidenceFixture;
}

function makeResult(opts: {
  id: string;
  studyId?: string;
  name?: string;
  seed?: number;
  value: number;
  digest?: string;
  epoch?: number;
  parentId?: string | null;
  metric?: string;
  direction?: 'maximize' | 'minimize';
  status?: RunRecord['status'];
  wallSec?: number;
  finalStep?: number;
  split?: string;
  splitDigest?: string;
  splitRole?: 'validation' | 'holdout' | 'test';
}): ExperimentResult {
  const metric = opts.metric ?? 'val_loss';
  const direction = opts.direction ?? 'minimize';
  const finalStep = opts.finalStep ?? 2;
  const run: RunRecord = {
    id: opts.id,
    study_id: opts.studyId ?? 'study-1',
    kind: 'managed',
    spec: {
      name: opts.name ?? opts.id,
      command: ['python3', 'train.py'],
      metric,
      direction,
      protocol: { dataset: 'bench-v1', split: opts.split ?? 'val', evaluation: 'mse' },
      timeout_seconds: 60,
      metrics_file: 'metrics.jsonl',
      artifacts: [],
      source_files: ['train.py'],
      ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
      ...(opts.splitDigest !== undefined ? { split_digest: opts.splitDigest } : {}),
      ...(opts.splitRole !== undefined ? { split_role: opts.splitRole } : {}),
    },
    provenance: {
      source_digest: opts.digest ?? 'digest-default',
      files: ['train.py'],
      git_commit: 'abc1234',
      git_dirty: false,
      platform: 'linux',
      captured_at: '2026-12-12T00:00:00.000Z',
    },
    status: opts.status ?? 'completed',
    ingestion: 'complete',
    ingestion_error: null,
    created_at: '2026-12-12T00:00:00.000Z',
    parent_run_id: opts.parentId ?? null,
    protocol_epoch: opts.epoch ?? 1,
    summary_metrics: {
      primary_final: opts.value,
      primary_best: opts.value,
      wall_time_sec: opts.wallSec ?? null,
    },
  };
  const metrics: MetricPoint[] = [
    { name: metric, step: Math.max(0, finalStep - 1), value: opts.value + (direction === 'minimize' ? 0.5 : -0.5) },
    { name: metric, step: finalStep, value: opts.value },
  ];
  return { run, metrics };
}

test('compareExperimentGroups and compareRunPair operate on JSON fixtures with zero DB/Git/Engine deps', () => {
  const fixture = loadFixture();
  const cmp = compareExperimentGroups(fixture.baseline, fixture.candidates);

  assert.equal(cmp.compatibility, 'comparable');
  assert.equal(cmp.paired, false);
  assert.equal(cmp.n_baseline, 1);
  assert.equal(cmp.n_candidate, 2);
  assert.equal(cmp.n, 1);
  assert.equal(cmp.rng_seed, 20261210);
  assert.equal(Number(cmp.baseline_mean!.toFixed(6)), 2.449232);
  assert.equal(Number(cmp.candidate_mean!.toFixed(6)), 1.746485);
  assert.equal(Number(cmp.delta!.toFixed(6)), -0.702747);
  assert.equal(cmp.probability_of_improvement, 1);
  assert.equal(cmp.paired_permutation_p_value, null);
  assert.equal(cmp.bootstrap_ci, null);
  assert.equal(cmp.ci_omitted_reason, 'omitted when n < 5 (observed n=1)');
  assert.deepEqual(cmp.tie_breaker_diff, {
    run_id: 'run-cand-1',
    parent_run_id: 'run-base-1',
    lines_added: 3,
    lines_removed: 3,
    files_changed: 1,
    mutable_paths_only: true,
  });

  // Pairwise comparability check
  const pair = compareRunPair(fixture.baseline[0]!, fixture.candidates[0]!);
  assert.equal(pair.compatibility, 'comparable');
  assert.equal(Number(pair.delta!.toFixed(6)), Number((1.751234 - 2.449232).toFixed(6)));
  assert.match(pair.interpretation, /better final observed metric/);

  // Aggregation points
  const pts: MetricPoint[] = [
    { name: 'val_loss', step: 1, value: 3.0 },
    { name: 'val_loss', step: 2, value: 1.5 },
    { name: 'val_loss', step: 3, value: 2.1 },
  ];
  assert.equal(aggregateMetric(pts, 'val_loss', 'minimize', 'final'), 2.1);
  assert.equal(aggregateMetric(pts, 'val_loss', 'minimize', 'best'), 1.5);
  assert.equal(Number(aggregateMetric(pts, 'val_loss', 'minimize', 'mean')!.toFixed(6)), 2.2);

  // Cross-epoch refusal
  const epoch2 = makeResult({ id: 'run-e2', value: 1.0, epoch: 2 });
  assert.throws(
    () => compareExperimentGroups(fixture.baseline, [epoch2]),
    /Refusing cross-epoch comparison/,
  );
});

test('paired 5-seed comparison produces deterministic bootstrap CI and exact permutation p-value', () => {
  const baseVals = [2.0, 2.1, 1.9, 2.05, 1.95];
  const candVals = [1.5, 1.55, 1.45, 1.52, 1.48];
  const baseline = baseVals.map((v, i) => makeResult({ id: `b-${i}`, seed: i + 1, value: v, digest: 'd-base' }));
  const candidate = candVals.map((v, i) => makeResult({ id: `c-${i}`, seed: i + 1, value: v, digest: 'd-cand' }));

  const cmp1 = compareExperimentGroups(baseline, candidate, { rngSeed: 42 });
  const cmp2 = compareExperimentGroups(baseline, candidate, { rngSeed: 42 });
  assert.deepEqual(cmp1, cmp2);
  assert.equal(cmp1.paired, true);
  assert.equal(cmp1.n, 5);
  assert.equal(cmp1.probability_of_improvement, 1);
  assert.equal(cmp1.paired_permutation_p_value, 0.0625); // exact 2 / 2^5
  assert.ok(cmp1.bootstrap_ci !== null);
  assert.equal(cmp1.bootstrap_ci.level, 0.95);
  assert.equal(cmp1.bootstrap_ci.resamples, 2000);
  assert.ok(cmp1.bootstrap_ci.upper < 0);
  assert.equal(cmp1.ci_omitted_reason, null);
});

test('computeRunDiagnostics computes slopes, overfitting gap, VRAM flag, and ranks error slices', () => {
  const points: MetricPoint[] = [
    { name: 'train_loss', step: 1, value: 1.0, timestamp: 1000 },
    { name: 'train_loss', step: 2, value: 0.7, timestamp: 2000 },
    { name: 'train_loss', step: 3, value: 0.4, timestamp: 3000 },
    { name: 'train_loss', step: 4, value: 0.1, timestamp: 4000 },
    { name: 'val_loss', step: 4, value: 0.6, timestamp: 4000 },
  ];

  assert.equal(linearSlope(points.filter(p => p.name === 'train_loss')), -0.3);

  const rawSlices = {
    schema_version: 1,
    slices: [
      { slice: 'short_seq', metric: 'val_loss', value: 0.2, count: 100 },
      { slice: 'long_seq', metric: 'val_loss', value: 1.4, count: 40, worst_examples: ['ex-1'] },
      { slice: 'rare_tok', metric: 'val_loss', value: 0.9, count: 25 },
      { slice: 'med_seq', metric: 'val_loss', value: 0.5, count: 60 },
    ],
  };

  const diag = computeRunDiagnostics({
    run: {
      id: 'run-diag-1',
      status: 'completed',
      spec: {
        name: 'diag',
        command: ['python3', 'train.py'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'd', split: 'val', evaluation: 'e' },
        timeout_seconds: 60,
        metrics_file: 'm.jsonl',
        artifacts: [],
        source_files: ['train.py'],
      },
    },
    points,
    telemetry: {
      samples: 4,
      peak_vram_mib: 9500,
      total_vram_mib: 10000,
      mean_gpu_util_pct: 88,
      last_gpu_util_pct: 90,
      steps_per_sec: null,
      wall_time_sec: 3,
      captured_at: '2026-12-12T00:00:00.000Z',
    },
    raw_error_slices: rawSlices,
    generated_at: '2026-12-12T00:00:05.000Z',
  });

  assert.equal(diag.loss_metric, 'train_loss');
  assert.equal(diag.loss_slope_overall, -0.3);
  assert.equal(diag.train_val_gap, 0.5);
  assert.equal(diag.train_val_relative_gap, 5);
  assert.equal(diag.steps_per_sec, 1);
  assert.ok(diag.flags.includes('loss_decreasing'));
  assert.ok(diag.flags.includes('overfitting_gap'));
  assert.ok(diag.flags.includes('high_vram_utilization'));
  assert.ok(diag.flags.includes('has_error_slices'));
  assert.deepEqual(
    diag.error_slices?.worst_slices.map(s => s.slice),
    ['long_seq', 'rare_tok', 'med_seq'],
  );

  // Maximize direction ranks lowest values as worst
  const maxSlices = parseAndRankErrorSlices(rawSlices, 'maximize');
  assert.deepEqual(
    maxSlices?.worst_slices.map(s => s.slice),
    ['short_seq', 'med_seq', 'rare_tok'],
  );
});

test('evaluatePromotionEligibility and findPromotableCandidateGroups enforce seed, digest, and CI gates', () => {
  const fixture = loadFixture();
  const policy = {
    id: fixture.study.id,
    protocol_epoch: 1,
    root_run_id: 'run-base-1',
    baseline_run_ids: ['run-base-1'],
    promote_after_seeds: 2,
    promote_require_ci: true,
    metric: 'val_loss',
    direction: 'minimize' as const,
  };

  // 1 seed fails multi-seed gate
  const singleGate = evaluatePromotionEligibility({
    study: policy,
    candidates: [fixture.candidates[0]!],
    baseline: fixture.baseline,
  });
  assert.equal(singleGate.eligible, false);
  assert.match(singleGate.reasons[0]!, /requires 2 distinct seeds/);

  // E1: 2 distinct seeds with promote_require_ci=true fails closed when n < 5
  const twoSeedGateStrict = evaluatePromotionEligibility({
    study: policy,
    candidates: fixture.candidates,
    baseline: fixture.baseline,
  });
  assert.equal(twoSeedGateStrict.eligible, false);
  assert.equal(twoSeedGateStrict.promoted_run_id, null);
  assert.match(twoSeedGateStrict.reasons[0]!, /requires n >= 5/);

  // Without promote_require_ci, 2 distinct seeds with same digest passes
  const twoSeedGate = evaluatePromotionEligibility({
    study: { ...policy, promote_require_ci: false },
    candidates: fixture.candidates,
    baseline: fixture.baseline,
  });
  assert.equal(twoSeedGate.eligible, true);
  assert.equal(twoSeedGate.promoted_run_id, 'run-cand-1');

  // 5-seed noisy group fails promote_require_ci=true; clean group passes
  const base5 = [2.0, 2.0, 2.0, 2.0, 2.0].map((v, i) => makeResult({ id: `b5-${i}`, studyId: 's5', seed: i + 1, value: v, digest: 'd-base' }));
  const noisy5 = [1.0, 2.9, 1.0, 2.9, 2.15].map((v, i) => makeResult({ id: `n5-${i}`, studyId: 's5', seed: i + 1, value: v, digest: 'd-noisy' }));
  const clean5 = [1.5, 1.52, 1.48, 1.51, 1.49].map((v, i) => makeResult({ id: `c5-${i}`, studyId: 's5', seed: i + 1, value: v, digest: 'd-clean' }));

  const policy5 = {
    id: 's5',
    protocol_epoch: 1,
    baseline_run_ids: base5.map(r => r.run.id),
    promote_after_seeds: 5,
    promote_require_ci: true,
    metric: 'val_loss',
    direction: 'minimize' as const,
  };
  const noisyGate = evaluatePromotionEligibility({ study: policy5, candidates: noisy5, baseline: base5 });
  assert.equal(noisyGate.eligible, false);
  assert.match(noisyGate.reasons[0]!, /includes 0/);

  const cleanGate = evaluatePromotionEligibility({ study: policy5, candidates: clean5, baseline: base5 });
  assert.equal(cleanGate.eligible, true);

  // findPromotableCandidateGroups discovers only clean5 and ranks best replicate first
  const promotable = findPromotableCandidateGroups(policy5, [...base5, ...noisy5, ...clean5]);
  assert.equal(promotable.length, 1);
  assert.equal(promotable[0]!.source_digest, 'd-clean');
  assert.equal(promotable[0]!.representative_run_id, 'c5-2'); // lowest val_loss (1.48)
});

test('buildRunTreeFromResults and buildReportData work purely on supplied JSON evidence', () => {
  const fixture = loadFixture();
  const all = [...fixture.baseline, ...fixture.candidates];

  const tree = buildRunTreeFromResults(all);
  assert.equal(tree.length, 1);
  assert.equal(tree[0]!.id, 'run-base-1');
  assert.equal(tree[0]!.children.length, 2);
  assert.equal(
    Number(tree[0]!.children[0]!.delta_vs_parent!.toFixed(6)),
    Number((1.751234 - 2.449232).toFixed(6)),
  );

  const reportData = buildReportData({
    study: fixture.study,
    results: all,
    eval_peeks: [{ dataset_version: 'bench-v1', split_role: 'val', peek_count: 3 }],
    promotions: [
      {
        promoted_run_id: 'run-cand-1',
        observed_distinct_seeds: 2,
        required_seeds: 2,
        delta: -0.702747,
        created_at: '2026-12-12T00:10:00.000Z',
      },
    ],
  });

  assert.equal(reportData.metric, 'val_loss');
  assert.equal(reportData.direction, 'minimize');
  assert.equal(reportData.runs_count, 3);
  assert.equal(reportData.best_value, 1.741736);
  assert.equal(reportData.total_wall_time_sec, 33.7);
  assert.equal(reportData.trajectory_points.length, 3);
  assert.equal(reportData.pareto_points.length, 3);
  assert.equal(reportData.rows[0]!.is_root, true);
  assert.equal(reportData.promotions_count, 1);
  assert.equal(reportData.eval_peeks[0]!.peek_count, 3);
});

test('E2: comparability_tier distinguishes strict_matched, label_matched_budget_differs, and unmatched (split_digest)', () => {
  const base300 = makeResult({ id: 'b-300', seed: 1, value: 2.0, finalStep: 300, splitDigest: 'sha-split-a', splitRole: 'validation' });
  const cand300 = makeResult({ id: 'c-300', seed: 1, value: 1.5, finalStep: 300, splitDigest: 'sha-split-a', splitRole: 'validation' });
  const cand500 = makeResult({ id: 'c-500', seed: 2, value: 1.4, finalStep: 500, splitDigest: 'sha-split-a', splitRole: 'validation' });
  const candDiffDigest = makeResult({ id: 'c-diff', seed: 1, value: 1.3, finalStep: 300, splitDigest: 'sha-split-b', splitRole: 'validation' });
  const candHoldout = makeResult({ id: 'c-holdout', seed: 1, value: 1.6, finalStep: 300, splitDigest: 'sha-split-a', splitRole: 'holdout' });

  // Strict match
  const strictPair = compareRunPair(base300, cand300);
  assert.equal(strictPair.compatibility, 'comparable');
  assert.equal(strictPair.comparability_tier, 'strict_matched');
  assert.deepEqual(strictPair.warnings, []);

  const strictGroup = compareExperimentGroups([base300], [cand300]);
  assert.equal(strictGroup.compatibility, 'comparable');
  assert.equal(strictGroup.comparability_tier, 'strict_matched');
  assert.deepEqual(strictGroup.warnings, []);

  // Budget differs (300 vs 500 steps) + seed differs
  const budgetPair = compareRunPair(base300, cand500);
  assert.equal(budgetPair.compatibility, 'comparable');
  assert.equal(budgetPair.comparability_tier, 'label_matched_budget_differs');
  assert.ok(budgetPair.warnings!.some(w => /step\/budget/.test(w)));
  assert.ok(budgetPair.warnings!.some(w => /Different seeds/.test(w)));

  const budgetGroup = compareExperimentGroups([base300], [cand500]);
  assert.equal(budgetGroup.compatibility, 'comparable');
  assert.equal(budgetGroup.comparability_tier, 'label_matched_budget_differs');
  assert.ok(budgetGroup.warnings.some(w => /step\/budget/.test(w)));
  assert.ok(budgetGroup.warnings.some(w => /seed sets do not match/.test(w)));

  // Split digest mismatch fails comparable and sets unmatched
  const digestPair = compareRunPair(base300, candDiffDigest);
  assert.equal(digestPair.compatibility, 'not_directly_comparable');
  assert.equal(digestPair.comparability_tier, 'unmatched');
  assert.ok(digestPair.reasons.some(r => /Different split_digest/.test(r)));

  const digestGroup = compareExperimentGroups([base300], [candDiffDigest]);
  assert.equal(digestGroup.compatibility, 'not_directly_comparable');
  assert.equal(digestGroup.comparability_tier, 'unmatched');
  assert.ok(digestGroup.reasons.some(r => /Different split_digest/.test(r)));

  // Holdout / split_role mismatch produces explicit warning
  const holdoutGroup = compareExperimentGroups([base300], [candHoldout]);
  assert.equal(holdoutGroup.compatibility, 'comparable');
  assert.ok(holdoutGroup.warnings.some(w => /Holdout\/split_role mismatch/.test(w)));
});

test('external experiment import validation surfaces provenance warnings and blocks reported promotions', () => {
  const reported = validateExternalExperimentResult(
    {
      schema_version: 1,
      name: 'reported-claim',
      evidence_provenance: 'reported',
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'mse' },
      metrics: [{ name: 'val_loss', step: 2, value: 1.1 }],
      seed: 1,
    },
    { runId: 'run-reported-1', studyId: 'study-1' },
  );
  const managed = makeResult({ id: 'run-managed-1', studyId: 'study-1', seed: 1, value: 1.8 });

  const cmp = compareExperimentGroups([managed], [reported]);
  assert.equal(cmp.compatibility, 'comparable');
  assert.ok(cmp.warnings.some(w => /Unverified reported evidence/.test(w)));
  assert.ok(cmp.warnings.some(w => /Mixed evidence provenance/.test(w)));

  const gate = evaluatePromotionEligibility({
    study: { id: 'study-1', protocol_epoch: 1, baseline_run_ids: [managed.run.id], promote_after_seeds: 1 },
    candidates: [reported],
    baseline: [managed],
  });
  assert.equal(gate.eligible, false);
  assert.ok(gate.reasons.some(r => /evidence_provenance=reported/.test(r)));
});

test('buildReportData computes time/score Pareto frontier only across runs with both measurements', () => {
  const fixture = loadFixture();
  const timedFast = makeResult({ id: 'run-timed-fast', studyId: fixture.study.id, seed: 1, value: 1.8 });
  timedFast.run.summary_metrics = { primary_final: 1.8, primary_best: 1.8, wall_time_sec: 10 };
  const timedBetter = makeResult({ id: 'run-timed-better', studyId: fixture.study.id, seed: 1, value: 1.5 });
  timedBetter.run.summary_metrics = { primary_final: 1.5, primary_best: 1.5, wall_time_sec: 25 };
  const timedDominated = makeResult({ id: 'run-timed-dom', studyId: fixture.study.id, seed: 1, value: 1.9 });
  timedDominated.run.summary_metrics = { primary_final: 1.9, primary_best: 1.9, wall_time_sec: 30 };
  const untimedBest = makeResult({ id: 'run-untimed-best', studyId: fixture.study.id, seed: 1, value: 1.0 });
  // No wall_time_sec on untimedBest (neither diagnostics nor summary_metrics)
  untimedBest.run.diagnostics = undefined;
  untimedBest.run.summary_metrics = undefined;

  const report = buildReportData({
    study: fixture.study,
    results: [timedFast, timedBetter, timedDominated, untimedBest],
  });

  // Untimed run is excluded from pareto_points and must not knock measured runs off the frontier
  assert.equal(report.pareto_points.length, 3);
  const byId = new Map(report.pareto_points.map(p => [p.runId, p]));
  assert.equal(byId.get('run-timed-fast')?.isPareto, true);
  assert.equal(byId.get('run-timed-better')?.isPareto, true);
  assert.equal(byId.get('run-timed-dom')?.isPareto, false);
  assert.equal(byId.has('run-untimed-best'), false);

  const rowById = new Map(report.rows.map(r => [r.id, r]));
  assert.equal(rowById.get('run-timed-fast')?.is_pareto, true);
  assert.equal(rowById.get('run-timed-better')?.is_pareto, true);
  assert.equal(rowById.get('run-timed-dom')?.is_pareto, false);
  assert.equal(rowById.get('run-untimed-best')?.is_pareto, false);

  // Epoch series should match
  assert.equal(report.epochs.length, 1);
  const epById = new Map(report.epochs[0]!.pareto_points.map(p => [p.runId, p]));
  assert.equal(epById.get('run-timed-fast')?.isPareto, true);
  assert.equal(epById.get('run-timed-better')?.isPareto, true);
  assert.equal(epById.get('run-timed-dom')?.isPareto, false);
});

test('evidence integrity & agent-guided promotion: unpaired seeds, missing baseline, imported provenance, budget mismatch, and n=5 vs n=6 exact p floor', () => {
  const base5 = [2.0, 2.01, 1.99, 2.02, 1.98].map((v, i) =>
    makeResult({ id: `b5-${i}`, studyId: 's-int', seed: i + 1, value: v, digest: 'd-base', finalStep: 180 }),
  );
  const unpaired5 = [1.4, 1.41, 1.39, 1.42, 1.38].map((v, i) =>
    makeResult({ id: `u5-${i}`, studyId: 's-int', seed: i + 101, value: v, digest: 'd-unpaired', finalStep: 180 }),
  );
  const policyStrict = {
    id: 's-int',
    protocol_epoch: 1,
    baseline_run_ids: base5.map(r => r.run.id),
    promote_after_seeds: 5,
    promote_require_ci: true,
    metric: 'val_loss',
    direction: 'minimize' as const,
  };

  // 1. Unpaired 5-seed comparison must NOT be labeled strict_matched and fails closed when promote_require_ci=true
  const unpairedCmp = compareExperimentGroups(base5, unpaired5);
  assert.equal(unpairedCmp.paired, false);
  assert.equal(unpairedCmp.comparability_tier, 'label_matched_unpaired');
  const unpairedGate = evaluatePromotionEligibility({
    study: policyStrict,
    candidates: unpaired5,
    baseline: base5,
  });
  assert.equal(unpairedGate.eligible, false);
  assert.equal(unpairedGate.readiness, 'blocked_integrity_failure');
  assert.ok(unpairedGate.reasons.some(r => /Paired baseline and candidate seeds are required/i.test(r)));

  // 2. Missing baseline fails closed by default even with promote_require_ci=true; explicit baseline_establishment succeeds only when study has no configured baseline
  const noBasePolicy = {
    id: 's-int',
    protocol_epoch: 1,
    promote_after_seeds: 5,
    promote_require_ci: true,
    metric: 'val_loss',
    direction: 'minimize' as const,
  };
  const noBaseDefault = evaluatePromotionEligibility({
    study: noBasePolicy,
    candidates: base5,
    baseline: [],
  });
  assert.equal(noBaseDefault.eligible, false);
  assert.equal(noBaseDefault.promotion_kind, 'competitive_promotion');
  assert.equal(noBaseDefault.readiness, 'blocked_integrity_failure');
  assert.ok(noBaseDefault.reasons.some(r => /requires at least one current-epoch baseline/i.test(r)));

  const establishGate = evaluatePromotionEligibility({
    study: noBasePolicy,
    candidates: base5,
    baseline: [],
    allow_baseline_establishment: true,
  });
  assert.equal(establishGate.eligible, true);
  assert.equal(establishGate.promotion_kind, 'baseline_establishment');
  assert.equal(establishGate.readiness, 'ready_with_warnings');
  assert.ok(establishGate.warning_codes.includes('baseline_establishment'));

  // Configured baseline on study still blocks baseline_establishment with empty baseline array
  const staleEstablish = evaluatePromotionEligibility({
    study: policyStrict,
    candidates: unpaired5,
    baseline: [],
    allow_baseline_establishment: true,
  });
  assert.equal(staleEstablish.eligible, false);
  assert.equal(staleEstablish.promotion_kind, 'competitive_promotion');

  // 3. External imported candidate beating managed baseline is blocked from promotion
  const imported = validateExternalExperimentResult(
    {
      schema_version: 1,
      name: 'imported-cand',
      evidence_provenance: 'imported',
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'mse' },
      metrics: [{ name: 'val_loss', step: 180, value: 0.9 }],
      seed: 1,
    },
    { runId: 'run-imported-1', studyId: 's-int' },
  );
  const importedGate = evaluatePromotionEligibility({
    study: { id: 's-int', protocol_epoch: 1, baseline_run_ids: [base5[0]!.run.id], promote_after_seeds: 1 },
    candidates: [imported],
    baseline: [base5[0]!],
  });
  assert.equal(importedGate.eligible, false);
  assert.equal(importedGate.readiness, 'blocked_integrity_failure');
  assert.ok(importedGate.reasons.some(r => /evidence_provenance=imported/i.test(r)));
  const discoveredWithImport = findPromotableCandidateGroups(
    { id: 's-int', protocol_epoch: 1, baseline_run_ids: [base5[0]!.run.id], promote_after_seeds: 1 },
    [base5[0]!, imported],
  );
  assert.equal(discoveredWithImport.length, 0);

  // 4. Budget mismatch (600 vs 180 steps): agent-guided surfaces warning; strict unattended auto blocks unless opted in
  const cand600 = [1.2, 1.21, 1.19, 1.22, 1.18].map((v, i) =>
    makeResult({ id: `c600-${i}`, studyId: 's-int', seed: i + 1, value: v, digest: 'd-600', finalStep: 600 }),
  );
  const agentBudgetGate = evaluatePromotionEligibility({
    study: policyStrict,
    candidates: cand600,
    baseline: base5,
  });
  assert.equal(agentBudgetGate.eligible, true);
  assert.equal(agentBudgetGate.readiness, 'ready_with_warnings');
  assert.ok(agentBudgetGate.warning_codes.includes('budget_mismatch'));
  assert.ok(agentBudgetGate.warning_codes.includes('low_n_exact_p_floor'));

  const strictAutoBlocked = evaluatePromotionEligibility({
    study: policyStrict,
    candidates: cand600,
    baseline: base5,
    strict_auto: true,
  });
  assert.equal(strictAutoBlocked.eligible, false);
  assert.ok(strictAutoBlocked.reasons.some(r => /allow_budget_mismatch=true/i.test(r)));

  const strictAutoOptIn = evaluatePromotionEligibility({
    study: { ...policyStrict, allow_budget_mismatch: true },
    candidates: cand600,
    baseline: base5,
    strict_auto: true,
  });
  assert.equal(strictAutoOptIn.eligible, true);
  assert.ok(strictAutoOptIn.warning_codes.includes('budget_mismatch'));

  // 5. Exact paired permutation floor: n=5 has min p=0.0625 (warning), n=6 reaches 0.03125 (strict_ready)
  const base6 = [2.0, 2.01, 1.99, 2.02, 1.98, 2.0].map((v, i) =>
    makeResult({ id: `b6-${i}`, studyId: 's-int', seed: i + 1, value: v, digest: 'd-base6', finalStep: 180 }),
  );
  const cand6 = [1.5, 1.51, 1.49, 1.52, 1.48, 1.5].map((v, i) =>
    makeResult({ id: `c6-${i}`, studyId: 's-int', seed: i + 1, value: v, digest: 'd-cand6', finalStep: 180 }),
  );
  const cmp5 = compareExperimentGroups(base5, cand6.slice(0, 5));
  assert.equal(cmp5.min_achievable_permutation_p_value, 0.0625);
  assert.ok(cmp5.warnings.some(w => /minimum achievable p=0\.0625/i.test(w)));

  const cmp6 = compareExperimentGroups(base6, cand6);
  assert.equal(cmp6.min_achievable_permutation_p_value, 0.03125);
  assert.equal(cmp6.paired_permutation_p_value, 0.03125);
  const gate6 = evaluatePromotionEligibility({
    study: { ...policyStrict, baseline_run_ids: base6.map(r => r.run.id) },
    candidates: cand6,
    baseline: base6,
  });
  assert.equal(gate6.eligible, true);
  assert.equal(gate6.readiness, 'strict_ready');
  assert.deepEqual(gate6.warning_codes, []);

  // 6. R2/R3/R4 regressions: precomputed comparison cannot bypass baseline/pairing/budget/n checks,
  // missing configured baseline fails closed, and unverified baseline cannot anchor strict_auto or CI promotion
  const forgedComparison = evaluatePromotionEligibility({
    study: policyStrict,
    candidates: [cand6[0]!],
    baseline: [],
    comparison: {
      compatibility: 'comparable',
      reasons: [],
      direction: 'minimize',
      baseline_mean: 2.0,
      candidate_mean: 1.0,
      delta: -1.0,
      n: 6,
      bootstrap_ci: { lower: -1.1, upper: -0.9 },
    },
    strict_auto: true,
  });
  assert.equal(forgedComparison.eligible, false);
  assert.ok(forgedComparison.reasons.some(r => /baseline/i.test(r)));

  const omittedMetaComparison = evaluatePromotionEligibility({
    study: policyStrict,
    candidates: cand6,
    baseline: base6,
    comparison: {
      compatibility: 'comparable',
      reasons: [],
      direction: 'minimize',
      baseline_mean: 2.0,
      candidate_mean: 1.5,
      delta: -0.5,
      n: 6,
      bootstrap_ci: { lower: -0.6, upper: -0.4 },
    },
    strict_auto: true,
  });
  assert.equal(omittedMetaComparison.eligible, false);
  assert.ok(omittedMetaComparison.reasons.some(r => /strict_matched/i.test(r)));
  assert.ok(omittedMetaComparison.reasons.some(r => /Paired baseline and candidate seeds/i.test(r)));

  // R3: missing configured baseline record blocks findPromotableCandidateGroups even with allow_baseline_establishment
  const missingConfigured = findPromotableCandidateGroups(
    { ...noBasePolicy, baseline_run_ids: ['run-missing-id'] },
    cand6,
    { allow_baseline_establishment: true },
  );
  assert.equal(missingConfigured.length, 0);

  // R4: reported baseline cannot anchor promotion even under non-CI strict_auto
  const reportedBase = validateExternalExperimentResult(
    {
      schema_version: 1,
      name: 'reported-base',
      evidence_provenance: 'reported',
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'mse' },
      metrics: [{ name: 'val_loss', step: 180, value: 2.5 }],
      seed: 1,
    },
    { runId: 'run-rep-base', studyId: 's-int' },
  );
  const vsReportedBase = evaluatePromotionEligibility({
    study: { id: 's-int', protocol_epoch: 1, baseline_run_ids: [reportedBase.run.id], promote_after_seeds: 1 },
    candidates: [cand6[0]!],
    baseline: [reportedBase],
    strict_auto: true,
  });
  assert.equal(vsReportedBase.eligible, false);
  assert.ok(vsReportedBase.reasons.some(r => /Baseline run .* unverified evidence_provenance=reported/i.test(r)));
});

test('R5 compares qualified elapsed time and refuses misses, unequal caps and disguised holdouts', () => {
  const base = makeResult({ id: 'base', seed: 1, value: 0.2, wallSec: 40 });
  const fast = makeResult({ id: 'fast', seed: 1, value: 0.25, wallSec: 20 });
  const study = { id: 'study-1', metric: 'val_loss', direction: 'minimize' as const,
    objective: { kind: 'compute_at_quality' as const, threshold: 0.3 } };
  const gate = () => evaluatePromotionEligibility({ study, baseline: [base], candidates: [fast], strict_auto: true });
  assert.equal(gate().eligible, true);
  assert.equal(gate().delta, -20);
  study.objective.threshold = 0.23;
  assert.match(gate().reasons.join(' '), /threshold/);
  study.objective.threshold = 0.3;
  fast.run.spec.timeout_seconds = 30;
  assert.match(gate().reasons.join(' '), /timeout budgets/);
  const fixed = { ...study, objective: { kind: 'quality_at_fixed_time' as const, seconds: 60 } };
  assert.match(evaluatePromotionEligibility({ study: fixed, candidates: [fast], baseline: [base] }).reasons.join(' '), /Fixed time/);
  fast.run.spec.timeout_seconds = 60;
  const early = makeResult({ id: 'early', seed: 1, value: 0.18, wallSec: 55 });
  const tiny = makeResult({ id: 'tiny', seed: 1, value: 0.25, wallSec: 10 });
  assert.match(evaluatePromotionEligibility({ study: fixed, candidates: [early], baseline: [tiny], strict_auto: true })
    .reasons.join(' '), /Fixed time/);
  // Realistic managed worker wall times within default +/-3s tolerance (with headroom timeout) qualify.
  early.run.spec.timeout_seconds = 65;
  base.run.spec.timeout_seconds = 65;
  early.run.summary_metrics!.wall_time_sec = 59.4;
  base.run.summary_metrics!.wall_time_sec = 60.2;
  assert.equal(evaluatePromotionEligibility({ study: fixed, candidates: [early], baseline: [base], strict_auto: true }).eligible, true);
  // Explicit tolerance_sec: 0 enforces exact equality.
  const exactFixed = { ...study, objective: { kind: 'quality_at_fixed_time' as const, seconds: 60, tolerance_sec: 0 } };
  assert.match(evaluatePromotionEligibility({ study: exactFixed, candidates: [early], baseline: [base], strict_auto: true })
    .reasons.join(' '), /Fixed time/);
  early.run.summary_metrics!.wall_time_sec = 60;
  base.run.summary_metrics!.wall_time_sec = 60;
  assert.equal(evaluatePromotionEligibility({ study: exactFixed, candidates: [early], baseline: [base], strict_auto: true }).eligible, true);
  fast.run.spec.protocol.split = 'test';
  fast.run.spec.split_role = 'validation';
  assert.match(gate().reasons.join(' '), /Protected/);
  const disguisedCmp = compareExperimentGroups([base], [fast]);
  assert.ok(disguisedCmp.warnings.some(w => /Holdout\/split_role mismatch/i.test(w)));
});
