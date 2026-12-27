import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { MetricPoint, RunRecord, StartupCheckReport } from '@mlstack/contracts';
import {
  Store,
  createStudy,
  evaluatePromotionGate,
  findPromotableCandidates,
  freezeFinalists,
  getRegisteredPromotionEvaluator,
  importExternalRun,
  ingest,
  metricPoints,
  propose,
  registerPromotionEvaluator,
  runDirectory,
  saveCheckpoint,
  saveEvidence,
  setStudyStatus,
  studyTreatmentContext,
  verifyCheckpointRef,
  type Run,
} from '@mlstack/engine';
import { evaluateStudyPromotionGate } from '@mlstack/autonomy';
import {
  evaluatePromotionEligibility,
  findPromotableCandidateGroups,
  type ExperimentResult,
  type PromotionStudyPolicy,
} from '@mlstack/evaluate';

function makeProjectRoot(t: { after: (fn: () => void) => void }, prefix = 'mlstack-r6-parity-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return root;
}

function makeStartupReport(status: StartupCheckReport['status']): StartupCheckReport {
  return {
    schema_version: 1,
    status,
    checked_at: '2026-12-27T00:00:00.000Z',
    mismatches: status === 'mismatch'
      ? [{ field: 'optimizer', expected: 'adamw', observed: 'sgd', message: 'optimizer mismatch' }]
      : [],
    unverified_fields: status === 'unverified' ? ['parameters.lr'] : [],
    error: status === 'error' ? 'startup check crashed' : null,
  };
}

function makeEvalResult(opts: {
  id: string;
  studyId?: string;
  seed?: number;
  value?: number;
  summaryPrimary?: number | null;
  wallSec?: number;
  digest?: string;
  metrics?: MetricPoint[];
  metricsError?: string | null;
  startupEnabled?: boolean;
  startupReport?: StartupCheckReport | null;
  metric?: string;
  direction?: 'maximize' | 'minimize';
  command?: string[];
  parameters?: Record<string, string | number | boolean>;
}): ExperimentResult {
  const metric = opts.metric ?? 'val_loss';
  const direction = opts.direction ?? 'minimize';
  const val = opts.value ?? 1.5;
  const run: RunRecord = {
    id: opts.id,
    study_id: opts.studyId ?? 'study-parity',
    kind: 'managed',
    evidence_provenance: 'managed',
    spec: {
      name: opts.id,
      command: opts.command ?? ['python3', 'train.py'],
      metric,
      direction,
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'mse' },
      timeout_seconds: 60,
      metrics_file: 'metrics.jsonl',
      source_files: ['train.py'],
      ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
      ...(opts.parameters ? { parameters: opts.parameters } : {}),
      ...(opts.startupEnabled !== undefined ? { startup_check: { enabled: opts.startupEnabled } } : {}),
    },
    provenance: {
      source_digest: opts.digest ?? 'a'.repeat(64),
      files: ['train.py'],
      git_commit: 'abc1234',
      git_dirty: false,
      platform: 'linux',
      captured_at: '2026-12-27T00:00:00.000Z',
    },
    status: 'completed',
    ingestion: 'complete',
    ingestion_error: null,
    created_at: '2026-12-27T00:00:00.000Z',
    parent_run_id: null,
    protocol_epoch: 1,
    summary_metrics: {
      primary_final: opts.summaryPrimary !== undefined ? opts.summaryPrimary : val,
      primary_best: opts.summaryPrimary !== undefined ? opts.summaryPrimary : val,
      wall_time_sec: opts.wallSec ?? 15,
    },
    ...(opts.startupReport !== undefined ? { startup_check_report: opts.startupReport } : {}),
  };
  const metrics = opts.metrics ?? [
    { name: metric, step: 1, value: direction === 'minimize' ? val + 0.5 : val - 0.5 },
    { name: metric, step: 2, value: val },
  ];
  return {
    run,
    metrics,
    ...(opts.metricsError !== undefined ? { metrics_error: opts.metricsError } : {}),
  };
}

function createIngestedManagedRun(
  store: Store,
  root: string,
  studyId: string,
  opts: {
    name: string;
    seed?: number;
    valLoss?: number;
    wallSec?: number;
    sourceContent?: string;
    points?: MetricPoint[];
    parameters?: Record<string, string | number | boolean>;
    startupEnabled?: boolean;
    startupReport?: StartupCheckReport | null;
  },
): Run {
  writeFileSync(join(root, 'train.py'), opts.sourceContent ?? '# baseline\n');
  const run = propose(store, studyId, {
    name: opts.name,
    command: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'mse' },
    source_files: ['train.py'],
    timeout_seconds: 60,
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    ...(opts.parameters ? { parameters: opts.parameters } : {}),
    ...(opts.startupEnabled !== undefined ? { startup_check: { enabled: opts.startupEnabled } } : {}),
  });
  const current = store.run(run.id);
  current.status = 'completed';
  if (opts.startupReport !== undefined) current.startup_check_report = opts.startupReport;
  store.put('runs', current);

  const dir = runDirectory(store, run.id);
  mkdirSync(dir, { recursive: true });
  const points = opts.points ?? [
    { name: 'val_loss', step: 1, value: (opts.valLoss ?? 1.0) + 0.5 },
    { name: 'val_loss', step: 2, value: opts.valLoss ?? 1.0 },
  ];
  writeFileSync(
    join(dir, 'metrics.jsonl'),
    points.map(p => JSON.stringify(p)).join('\n') + '\n',
  );
  const res = ingest(store, run.id);
  assert.equal(res.status, 'complete');

  const ingested = store.run(run.id);
  ingested.summary_metrics = {
    primary_final: ingested.summary_metrics?.primary_final ?? (opts.valLoss ?? 1.0),
    primary_best: ingested.summary_metrics?.primary_best ?? (opts.valLoss ?? 1.0),
    wall_time_sec: opts.wallSec ?? 15,
  };
  store.put('runs', ingested);
  return ingested;
}

test('P1 #7: unreadable baseline establishment rejects corrupt bytes, missing primary, non-finite points, and stale cache vs intact positive control', () => {
  const policy: PromotionStudyPolicy = {
    id: 'study-parity',
    protocol_epoch: 1,
    promote_after_seeds: 1,
    metric: 'val_loss',
    direction: 'minimize',
  };

  // 1. Corrupt bytes (metrics_error set) with valid-looking cached summary_metrics
  const corrupt = makeEvalResult({
    id: 'cand-corrupt',
    seed: 1,
    summaryPrimary: 1.0,
    metrics: [],
    metricsError: 'Evidence is missing or changed: .mlstack/evidence/deadbeef.json',
  });
  for (const strictAuto of [false, true]) {
    const gate = evaluatePromotionEligibility({
      study: policy,
      candidates: [corrupt],
      baseline: [],
      allow_baseline_establishment: true,
      strict_auto: strictAuto,
    });
    assert.equal(gate.eligible, false);
    assert.equal(gate.promotion_kind, 'baseline_establishment');
    assert.equal(gate.readiness, 'blocked_integrity_failure');
    assert.ok(gate.reasons.some(r => /Metric evidence unreadable/i.test(r)));
  }
  assert.deepEqual(
    findPromotableCandidateGroups(policy, [corrupt], { allow_baseline_establishment: true }),
    [],
  );

  // 2. Missing primary metric in readable points despite stale cached summary_metrics
  const missingPrimary = makeEvalResult({
    id: 'cand-missing-primary',
    seed: 1,
    summaryPrimary: 0.9,
    metrics: [{ name: 'train_loss', step: 1, value: 0.5 }],
  });
  const missingGate = evaluatePromotionEligibility({
    study: policy,
    candidates: [missingPrimary],
    baseline: [],
    allow_baseline_establishment: true,
    strict_auto: true,
  });
  assert.equal(missingGate.eligible, false);
  assert.ok(missingGate.reasons.some(r => /Primary metric unavailable/i.test(r)));
  assert.deepEqual(
    findPromotableCandidateGroups(policy, [missingPrimary], { allow_baseline_establishment: true }),
    [],
  );

  // 3. Non-finite primary value in points despite finite cached summary_metrics
  const nonFinite = makeEvalResult({
    id: 'cand-nan',
    seed: 1,
    summaryPrimary: 0.8,
    metrics: [{ name: 'val_loss', step: 1, value: Number.NaN }],
  });
  const nanGate = evaluatePromotionEligibility({
    study: policy,
    candidates: [nonFinite],
    baseline: [],
    allow_baseline_establishment: true,
  });
  assert.equal(nanGate.eligible, false);
  assert.ok(nanGate.reasons.some(r => /Primary metric unavailable/i.test(r)));

  // 4. Stale cached summary under compute_at_quality objective: cached 1.0 passes threshold 2.0, actual 3.0 fails
  const staleCacheObjective = makeEvalResult({
    id: 'cand-stale-obj',
    seed: 1,
    value: 3.0,
    summaryPrimary: 1.0,
    wallSec: 10,
    metrics: [{ name: 'val_loss', step: 2, value: 3.0 }],
  });
  const objGate = evaluatePromotionEligibility({
    study: { ...policy, objective: { kind: 'compute_at_quality', threshold: 2.0 } },
    candidates: [staleCacheObjective],
    baseline: [],
    allow_baseline_establishment: true,
  });
  assert.equal(objGate.eligible, false);
  assert.ok(objGate.reasons.some(r => /threshold/i.test(r)));

  // 5. Intact positive control succeeds with baseline_establishment warning
  const intact = makeEvalResult({ id: 'cand-intact', seed: 1, value: 1.2, wallSec: 10 });
  const intactGate = evaluatePromotionEligibility({
    study: policy,
    candidates: [intact],
    baseline: [],
    allow_baseline_establishment: true,
    strict_auto: true,
  });
  assert.equal(intactGate.eligible, true);
  assert.equal(intactGate.promotion_kind, 'baseline_establishment');
  assert.equal(intactGate.readiness, 'ready_with_warnings');
  assert.ok(intactGate.warning_codes.includes('baseline_establishment'));
  const discovered = findPromotableCandidateGroups(policy, [intact], {
    allow_baseline_establishment: true,
    strict_auto: true,
  });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0]?.representative_run_id, 'cand-intact');
});

test('P1 #7: baseline vs candidate startup-check parity rejects mismatch, unverified, error, and missing reports symmetrically', () => {
  const policy: PromotionStudyPolicy = {
    id: 'study-parity',
    protocol_epoch: 1,
    baseline_run_ids: ['base-1'],
    promote_after_seeds: 1,
    metric: 'val_loss',
    direction: 'minimize',
  };

  const verifiedBase = makeEvalResult({
    id: 'base-1',
    seed: 1,
    value: 2.0,
    digest: '1'.repeat(64),
    startupEnabled: true,
    startupReport: makeStartupReport('verified'),
  });
  const verifiedCand = makeEvalResult({
    id: 'cand-1',
    seed: 1,
    value: 1.2,
    digest: '2'.repeat(64),
    startupEnabled: true,
    startupReport: makeStartupReport('verified'),
  });

  // Positive control: both verified -> eligible
  const okGate = evaluatePromotionEligibility({
    study: policy,
    baseline: [verifiedBase],
    candidates: [verifiedCand],
    strict_auto: true,
  });
  assert.equal(okGate.eligible, true);
  assert.equal(
    findPromotableCandidateGroups(policy, [verifiedBase, verifiedCand], { strict_auto: true }).length,
    1,
  );

  // Symmetric negative controls for every unverified startup status on candidate AND baseline
  const failingCases: Array<{
    label: string;
    startupEnabled?: boolean;
    startupReport?: StartupCheckReport | null;
  }> = [
    { label: 'mismatch', startupEnabled: true, startupReport: makeStartupReport('mismatch') },
    { label: 'unverified', startupEnabled: true, startupReport: makeStartupReport('unverified') },
    { label: 'error', startupEnabled: true, startupReport: makeStartupReport('error') },
    { label: 'enabled-missing-report', startupEnabled: true, startupReport: null },
    { label: 'disabled-with-mismatch-report', startupEnabled: false, startupReport: makeStartupReport('mismatch') },
    { label: 'disabled-with-unverified-report', startupEnabled: false, startupReport: makeStartupReport('unverified') },
  ];

  for (const fc of failingCases) {
    const badCand = makeEvalResult({
      id: 'cand-1',
      seed: 1,
      value: 1.2,
      digest: '2'.repeat(64),
      startupEnabled: fc.startupEnabled,
      startupReport: fc.startupReport,
    });
    const badBase = makeEvalResult({
      id: 'base-1',
      seed: 1,
      value: 2.0,
      digest: '1'.repeat(64),
      startupEnabled: fc.startupEnabled,
      startupReport: fc.startupReport,
    });

    for (const [strictAuto, requireCi] of [
      [false, false],
      [true, false],
      [true, true],
    ] as const) {
      const p = { ...policy, promote_require_ci: requireCi };
      const candGate = evaluatePromotionEligibility({
        study: p,
        baseline: [verifiedBase],
        candidates: [badCand],
        strict_auto: strictAuto,
      });
      const baseGate = evaluatePromotionEligibility({
        study: p,
        baseline: [badBase],
        candidates: [verifiedCand],
        strict_auto: strictAuto,
      });
      assert.equal(candGate.eligible, false, `candidate ${fc.label} must be rejected`);
      assert.equal(baseGate.eligible, false, `baseline ${fc.label} must be rejected`);
      assert.ok(
        candGate.reasons.some(r => /Unverified implementation: cand-1/.test(r)),
        `candidate ${fc.label} reason missing: ${candGate.reasons.join('; ')}`,
      );
      assert.ok(
        baseGate.reasons.some(r => /Unverified implementation: base-1/.test(r)),
        `baseline ${fc.label} reason missing: ${baseGate.reasons.join('; ')}`,
      );
    }

    assert.deepEqual(
      findPromotableCandidateGroups(policy, [badBase, verifiedCand], { strict_auto: true }),
      [],
      `baseline ${fc.label} must block candidate discovery`,
    );
  }
});

test('P1 #8: freezeFinalists verifies readable primary metric and fails closed on ambiguous same-step checkpoints', t => {
  // Part A: stale cached summary_metrics with missing primary metric in verified evidence -> rejected
  {
    const root = makeProjectRoot(t, 'mlstack-freeze-primary-');
    const store = new Store(root);
    t.after(() => store.close());
    const study = createStudy(store, 'Missing Primary Freeze', 'Require readable finite primary metric');
    const run = createIngestedManagedRun(store, root, study.id, {
      name: 'aux-only',
      seed: 1,
      points: [{ name: 'train_loss', step: 1, value: 0.4 }],
    });
    // Inject stale summary_metrics to prove freezeFinalists does NOT trust cache alone.
    const r = store.run(run.id);
    r.summary_metrics = { primary_final: 0.4, primary_best: 0.4, wall_time_sec: 10 };
    store.put('runs', r);
    setStudyStatus(store, study.id, 'completed');

    assert.throws(
      () => freezeFinalists(store, study.id, [run.id]),
      /finite primary metric/,
    );
    assert.equal(store.study(study.id).finalists, undefined);
  }

  // Part B: same-step checkpoint tie with distinct hashes fails closed; explicit disambiguation succeeds deterministically
  {
    const root = makeProjectRoot(t, 'mlstack-freeze-tie-');
    const store = new Store(root);
    t.after(() => store.close());
    const study = createStudy(store, 'Checkpoint Tie Study', 'Disambiguate same-step checkpoints');
    const run = createIngestedManagedRun(store, root, study.id, { name: 'finalist-tie', seed: 7, valLoss: 0.65 });

    const ckptAFile = join(root, 'model_a.pt');
    const ckptBFile = join(root, 'model_b.pt');
    const ckptEarlyFile = join(root, 'model_early.pt');
    writeFileSync(ckptEarlyFile, 'weights-step-1');
    writeFileSync(ckptAFile, 'weights-step-5-variant-A');
    writeFileSync(ckptBFile, 'weights-step-5-variant-B');

    saveCheckpoint(store, run.id, 1, ckptEarlyFile);
    const ckptA = saveCheckpoint(store, run.id, 5, ckptAFile);
    const ckptB = saveCheckpoint(store, run.id, 5, ckptBFile);
    assert.notEqual(ckptA.sha256, ckptB.sha256);

    setStudyStatus(store, study.id, 'completed');

    // Ambiguous tie at highest step (step 5) MUST fail closed
    assert.throws(
      () => freezeFinalists(store, study.id, [run.id]),
      /ambiguous same-step checkpoints at step 5/,
    );
    assert.equal(store.study(study.id).finalists, undefined);

    // Wrong disambiguation hash (from step 1 or bogus) MUST fail closed
    assert.throws(
      () => freezeFinalists(store, study.id, [run.id], { checkpointSha256ByRunId: { [run.id]: 'f'.repeat(64) } }),
      /not found at highest step 5/,
    );
    assert.equal(store.study(study.id).finalists, undefined);

    // Explicit disambiguation selects the exact requested checkpoint deterministically
    const frozen = freezeFinalists(store, study.id, [run.id], {
      checkpointSha256ByRunId: { [run.id]: ckptB.sha256 },
    });
    assert.equal(frozen.runs.length, 1);
    assert.equal(frozen.runs[0]?.checkpoints.length, 1);
    assert.equal(frozen.runs[0]?.checkpoints[0]?.sha256, ckptB.sha256);
    assert.equal(frozen.runs[0]?.checkpoints[0]?.step, 5);
  }
});

test('P1 #8: tampered or missing frozen finalist checkpoint bytes on disk block external import', t => {
  // Part A: tampered checkpoint bytes on disk after freeze -> rejected before creating run or eval_peek
  {
    const root = makeProjectRoot(t, 'mlstack-tamper-ckpt-');
    const store = new Store(root);
    t.after(() => store.close());
    const study = createStudy(store, 'Tamper Check', 'Reject external claims if finalist checkpoint changed on disk');
    const run = createIngestedManagedRun(store, root, study.id, { name: 'winner', seed: 3, valLoss: 0.5 });
    const ckptSrc = join(root, 'winner.pt');
    writeFileSync(ckptSrc, 'verified-finalist-weights');
    const ckpt = saveCheckpoint(store, run.id, 10, ckptSrc);

    setStudyStatus(store, study.id, 'completed');
    const frozen = freezeFinalists(store, study.id, [run.id]);
    assert.equal(frozen.runs[0]?.checkpoints[0]?.sha256, ckpt.sha256);

    // Tamper the immutable checkpoint file on disk after freezing
    const absCkpt = resolve(root, ckpt.path);
    chmodSync(absCkpt, 0o600);
    writeFileSync(absCkpt, 'tampered-finalist-weights');
    chmodSync(absCkpt, 0o400);

    assert.throws(
      () => importExternalRun(store, study.id, {
        schema_version: 1,
        name: 'external-test-claim',
        evidence_provenance: 'imported',
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'bench-v1', split: 'test', evaluation: 'mse' },
        split_role: 'test',
        parent_run_id: run.id,
        seed: 3,
        source_digest: frozen.runs[0]!.source_digest,
        checkpoint_sha256: ckpt.sha256,
        metrics: [{ name: 'val_loss', step: 10, value: 0.48 }],
      }),
      /checkpoint is changed on disk/,
    );
    assert.equal(store.runsForStudy(study.id).length, 1, 'failed import must not create a run');
    assert.equal(store.listEvalPeeks({ split_role: 'test' }).length, 0, 'failed import must not record eval_peeks');
  }

  // Part B: missing checkpoint bytes on disk after freeze -> rejected
  {
    const root = makeProjectRoot(t, 'mlstack-missing-ckpt-');
    const store = new Store(root);
    t.after(() => store.close());
    const study = createStudy(store, 'Missing Ckpt Check', 'Reject external claims if finalist checkpoint deleted');
    const run = createIngestedManagedRun(store, root, study.id, { name: 'winner', seed: 4, valLoss: 0.5 });
    const ckptSrc = join(root, 'winner.pt');
    writeFileSync(ckptSrc, 'verified-finalist-weights-2');
    const ckpt = saveCheckpoint(store, run.id, 10, ckptSrc);

    setStudyStatus(store, study.id, 'completed');
    const frozen = freezeFinalists(store, study.id, [run.id]);
    rmSync(resolve(root, ckpt.path), { force: true });

    assert.throws(
      () => importExternalRun(store, study.id, {
        schema_version: 1,
        name: 'external-test-claim',
        evidence_provenance: 'imported',
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'bench-v1', split: 'test', evaluation: 'mse' },
        split_role: 'test',
        parent_run_id: run.id,
        seed: 4,
        source_digest: frozen.runs[0]!.source_digest,
        checkpoint_sha256: ckpt.sha256,
        metrics: [{ name: 'val_loss', step: 10, value: 0.48 }],
      }),
      /checkpoint is missing on disk/,
    );
  }
});

test('P1 #7: Engine and Evaluate produce identical decisions on shared fixtures (partial baseline, compute_at_quality ranking, corrupt establishment, baseline startup mismatch)', t => {
  const root = makeProjectRoot(t, 'mlstack-eng-eval-parity-');
  const store = new Store(root);
  const prevEvaluator = getRegisteredPromotionEvaluator();
  t.after(() => {
    registerPromotionEvaluator(prevEvaluator);
    store.close();
  });

  // Wire @mlstack/evaluate into Engine's promotion evaluator slot just like @mlstack/autonomy does
  const loadResult = (run: Run): ExperimentResult => {
    let metrics: MetricPoint[] | undefined;
    let metricsError: string | null = null;
    if (run.ingestion === 'complete') {
      try {
        metrics = metricPoints(store, run);
      } catch (error) {
        metricsError = error instanceof Error ? error.message : String(error);
      }
    }
    return { run, ...(metrics ? { metrics } : {}), ...(metricsError ? { metrics_error: metricsError } : {}) };
  };

  registerPromotionEvaluator((st, sId, candIds, baseIds, opts) => {
    const study = st.study(sId);
    const resolvedBaseIds = baseIds ?? (study.baseline_run_ids ?? (study.root_run_id ? [study.root_run_id] : []));
    return evaluatePromotionEligibility(
      {
        study: {
          id: study.id,
          protocol_epoch: study.protocol_epoch ?? 1,
          root_run_id: study.root_run_id ?? null,
          baseline_run_ids: study.baseline_run_ids ?? null,
          objective: study.config?.objective,
          metric: study.config?.metric,
          direction: study.config?.direction,
          promote_after_seeds: study.config?.promote_after_seeds,
          promote_require_ci: study.config?.promote_require_ci,
          allow_budget_mismatch: study.config?.allow_budget_mismatch,
          startup_check_enabled: Boolean(study.config?.startup_check?.enabled),
        },
        candidates: candIds.map(id => loadResult(st.run(id))),
        baseline: resolvedBaseIds.map(id => loadResult(st.run(id))),
        allow_baseline_establishment: opts?.allowBaselineEstablishment,
        strict_auto: opts?.strictAuto,
      },
      studyTreatmentContext(study, opts?.treatmentContext),
    );
  });

  const study = createStudy(store, 'Compute Parity Study', 'Compare Engine and Evaluate on identical fixtures');
  const base = createIngestedManagedRun(store, root, study.id, {
    name: 'base',
    seed: 1,
    valLoss: 2.0,
    wallSec: 30,
    sourceContent: '# base\n',
  });
  const slowBetter = createIngestedManagedRun(store, root, study.id, {
    name: 'slow-better',
    seed: 1,
    valLoss: 1.0,
    wallSec: 20,
    sourceContent: '# slow better\n',
  });
  const fastQualifying = createIngestedManagedRun(store, root, study.id, {
    name: 'fast-qualifying',
    seed: 1,
    valLoss: 1.5,
    wallSec: 10,
    sourceContent: '# fast qualifying\n',
  });

  const s = store.study(study.id);
  s.root_run_id = base.id;
  s.baseline_run_ids = [base.id];
  s.config = {
    command_template: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    objective: { kind: 'compute_at_quality', threshold: 2.0 },
    immutable_paths: [],
    mutable_paths: ['train.py'],
    immutable_digest: '0'.repeat(64),
    max_runs: 10,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 600,
    promote_after_seeds: 1,
    approved_at: null,
    approval_digest: null,
  };
  store.put('studies', s);

  const policy: PromotionStudyPolicy = {
    id: study.id,
    protocol_epoch: 1,
    root_run_id: base.id,
    baseline_run_ids: [base.id],
    objective: { kind: 'compute_at_quality', threshold: 2.0 },
    metric: 'val_loss',
    direction: 'minimize',
    promote_after_seeds: 1,
  };
  const allResults = [base, slowBetter, fastQualifying].map(loadResult);

  // 1. Both Engine and Evaluate rank the 10s arm ahead of the 20s arm with metric='wall_time_sec' and matching deltas
  const engineDiscovered = findPromotableCandidates(store, study.id, undefined, { strictAuto: true });
  const evalDiscovered = findPromotableCandidateGroups(policy, allResults, { strict_auto: true });
  assert.deepEqual(
    engineDiscovered.map(g => ({ rep: g.representative_run_id, metric: g.metric, dir: g.direction, delta: g.delta })),
    evalDiscovered.map(g => ({ rep: g.representative_run_id, metric: g.metric, dir: g.direction, delta: g.delta })),
  );
  assert.equal(engineDiscovered[0]?.representative_run_id, fastQualifying.id);
  assert.equal(engineDiscovered[0]?.metric, 'wall_time_sec');
  assert.equal(engineDiscovered[0]?.delta, -20);
  assert.equal(engineDiscovered[1]?.representative_run_id, slowBetter.id);
  assert.equal(engineDiscovered[1]?.delta, -10);

  // 2. Partial missing baseline ID blocks both Engine and Evaluate discovery
  const sPartial = store.study(study.id);
  sPartial.baseline_run_ids = [base.id, 'run-nonexistent'];
  store.put('studies', sPartial);
  assert.deepEqual(findPromotableCandidates(store, study.id, undefined, { strictAuto: true }), []);
  assert.deepEqual(
    findPromotableCandidateGroups({ ...policy, baseline_run_ids: [base.id, 'run-nonexistent'] }, allResults, {
      strict_auto: true,
    }),
    [],
  );

  // 3. Baseline startup-check mismatch produces identical rejection across Engine and Evaluate
  const sRestore = store.study(study.id);
  sRestore.baseline_run_ids = [base.id];
  store.put('studies', sRestore);
  const badBaseRun = store.run(base.id);
  badBaseRun.startup_check_report = makeStartupReport('mismatch');
  store.put('runs', badBaseRun);

  const engGate = evaluatePromotionGate(store, study.id, [fastQualifying.id], [base.id], undefined, {
    strictAuto: true,
  });
  const evalGate = evaluatePromotionEligibility({
    study: policy,
    baseline: [loadResult(store.run(base.id))],
    candidates: [loadResult(store.run(fastQualifying.id))],
    strict_auto: true,
  });
  assert.equal(engGate.eligible, false);
  assert.equal(evalGate.eligible, false);
  assert.deepEqual(engGate.reasons, evalGate.reasons);

  // 4. Corrupt metrics_evidence during baseline establishment fails identically in both Engine and Evaluate
  const sNoBase = store.study(study.id);
  sNoBase.root_run_id = null;
  sNoBase.baseline_run_ids = null;
  sNoBase.config = { ...sNoBase.config!, objective: undefined };
  store.put('studies', sNoBase);
  const tamperedRun = store.run(fastQualifying.id);
  // Corrupt the evidence file bytes on disk while cached summary_metrics remain intact
  const evidencePath = resolve(root, tamperedRun.metrics_evidence!.artifact);
  writeFileSync(evidencePath, '{"corrupted":true}');

  const engEst = evaluatePromotionGate(store, study.id, [fastQualifying.id], [], undefined, {
    allowBaselineEstablishment: true,
    strictAuto: true,
  });
  const evalEst = evaluatePromotionEligibility({
    study: { ...policy, root_run_id: null, baseline_run_ids: null, objective: undefined },
    candidates: [loadResult(store.run(fastQualifying.id))],
    baseline: [],
    allow_baseline_establishment: true,
    strict_auto: true,
  });
  assert.equal(engEst.eligible, false);
  assert.equal(evalEst.eligible, false);
  assert.deepEqual(engEst.reasons, evalEst.reasons);
  assert.ok(engEst.reasons.some(r => /Metric evidence unreadable/i.test(r)));

  // Sanity check saveEvidence import is used if needed for intact evidence verification
  const freshEvidence = saveEvidence(store, slowBetter.id, 'metrics', {
    schema_version: 1,
    metrics: metricPoints(store, store.run(slowBetter.id)),
  });
  assert.equal(freshEvidence.sha256, store.run(slowBetter.id).metrics_evidence?.sha256);
});

test('H5 / Neon #2: study-level startup_check.enabled is rejected identically by Engine fallback, @mlstack/autonomy Evaluate adapter, and freezeFinalists', t => {
  const root = makeProjectRoot(t, 'mlstack-h5-startup-parity-');
  const store = new Store(root);
  const prevEvaluator = getRegisteredPromotionEvaluator();
  t.after(() => {
    registerPromotionEvaluator(prevEvaluator);
    store.close();
  });

  const study = createStudy(store, 'Study-Level Startup Check', 'Enforce study.config.startup_check.enabled everywhere');
  const baseNoReport = createIngestedManagedRun(store, root, study.id, {
    name: 'base-no-report',
    seed: 1,
    valLoss: 2.0,
    sourceContent: '# base v1\n',
  });
  const baseVerified = createIngestedManagedRun(store, root, study.id, {
    name: 'base-verified',
    seed: 1,
    valLoss: 2.0,
    sourceContent: '# base v1\n',
    startupReport: makeStartupReport('verified'),
  });
  const candNoReport = createIngestedManagedRun(store, root, study.id, {
    name: 'cand-no-report',
    seed: 1,
    valLoss: 1.0,
    sourceContent: '# cand v2\n',
  });
  const candVerified = createIngestedManagedRun(store, root, study.id, {
    name: 'cand-verified',
    seed: 1,
    valLoss: 1.0,
    sourceContent: '# cand v2\n',
    startupReport: makeStartupReport('verified'),
  });

  // Enable startup_check ONLY at the study config level (runs themselves have no spec.startup_check)
  const s = store.study(study.id);
  s.root_run_id = baseVerified.id;
  s.baseline_run_ids = [baseVerified.id];
  s.config = {
    command_template: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    immutable_paths: [],
    mutable_paths: ['train.py'],
    immutable_digest: '0'.repeat(64),
    max_runs: 10,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 600,
    promote_after_seeds: 1,
    startup_check: { enabled: true },
    approved_at: null,
    approval_digest: null,
  };
  store.put('studies', s);

  // 1. Engine fallback (unregistered evaluator) rejects unverified candidate AND unverified baseline
  registerPromotionEvaluator(null);
  const engCandFail = evaluatePromotionGate(store, study.id, [candNoReport.id], [baseVerified.id], undefined, { strictAuto: true });
  const engBaseFail = evaluatePromotionGate(store, study.id, [candVerified.id], [baseNoReport.id], undefined, { strictAuto: true });
  const engBothOk = evaluatePromotionGate(store, study.id, [candVerified.id], [baseVerified.id], undefined, { strictAuto: true });

  assert.equal(engCandFail.eligible, false);
  assert.ok(engCandFail.reasons.some(r => r.includes(`Unverified implementation: ${candNoReport.id}`)));
  assert.equal(engBaseFail.eligible, false);
  assert.ok(engBaseFail.reasons.some(r => r.includes(`Unverified implementation: ${baseNoReport.id}`)));
  assert.equal(engBothOk.eligible, true);

  // 2. Registered Evaluate adapter via @mlstack/autonomy produces identical decisions
  registerPromotionEvaluator(evaluateStudyPromotionGate);
  const evalCandFail = evaluatePromotionGate(store, study.id, [candNoReport.id], [baseVerified.id], undefined, { strictAuto: true });
  const evalBaseFail = evaluatePromotionGate(store, study.id, [candVerified.id], [baseNoReport.id], undefined, { strictAuto: true });
  const evalBothOk = evaluatePromotionGate(store, study.id, [candVerified.id], [baseVerified.id], undefined, { strictAuto: true });

  assert.equal(evalCandFail.eligible, false);
  assert.deepEqual(evalCandFail.reasons, engCandFail.reasons);
  assert.equal(evalBaseFail.eligible, false);
  assert.deepEqual(evalBaseFail.reasons, engBaseFail.reasons);
  assert.equal(evalBothOk.eligible, true);
  assert.equal(evalBothOk.delta, engBothOk.delta);

  // 3. freezeFinalists rejects finalist missing verified startup_check_report when study.config.startup_check.enabled=true
  setStudyStatus(store, study.id, 'completed');
  assert.throws(
    () => freezeFinalists(store, study.id, [candNoReport.id]),
    /Finalists require verified/,
  );
  assert.equal(store.study(study.id).finalists, undefined);

  // Positive control: finalist with verified startup_check_report freezes cleanly
  const frozen = freezeFinalists(store, study.id, [candVerified.id]);
  assert.equal(frozen.runs.length, 1);
  assert.equal(frozen.runs[0]?.run_id, candVerified.id);
});

test('H6: symlinked .mlstack/runs causes verifyCheckpointRef to fail closed and saveCheckpoint to refuse', t => {
  const root = makeProjectRoot(t, 'mlstack-h6-symlink-');
  const outside = makeProjectRoot(t, 'mlstack-h6-outside-');
  const store = new Store(root);
  t.after(() => store.close());

  const study = createStudy(store, 'Symlink State Safety', 'Reject symlinked ancestors under .mlstack');
  const run = createIngestedManagedRun(store, root, study.id, {
    name: 'ckpt-run',
    seed: 1,
    valLoss: 0.7,
  });
  const srcFile = join(root, 'model.pt');
  writeFileSync(srcFile, 'legit-checkpoint-bytes');
  const ckpt = saveCheckpoint(store, run.id, 3, srcFile);
  assert.equal(verifyCheckpointRef(store, ckpt), 'verified');

  // Relocate .mlstack/runs outside the project and replace .mlstack/runs with a symlink to it.
  // Even though the target contains the exact matching checkpoint bytes, verifyCheckpointRef must fail closed!
  const runsDir = join(store.state, 'runs');
  const movedRunsDir = join(outside, 'runs-target');
  renameSync(runsDir, movedRunsDir);
  symlinkSync(movedRunsDir, runsDir);

  assert.equal(
    verifyCheckpointRef(store, ckpt),
    'changed',
    'symlinked .mlstack/runs must fail closed as changed',
  );

  // saveCheckpoint must also refuse to write through symlinked .mlstack/runs
  const srcFile2 = join(root, 'model2.pt');
  writeFileSync(srcFile2, 'second-checkpoint');
  assert.throws(
    () => saveCheckpoint(store, run.id, 4, srcFile2),
    /must not traverse symlinks/i,
  );
});
