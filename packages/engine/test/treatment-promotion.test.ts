import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProposalPrimitive, RunSpec } from '@mlstack/contracts';
import {
  Store,
  evaluatePromotionGate,
  findPromotableCandidates,
  resolveStudyBaselineAndPromotedGroups,
  type Run,
  type Study,
} from '@mlstack/engine';
import { finalizeWorkerRun } from '@mlstack/engine/worker-finalize';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../../..');

function makeProjectRoot(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-treatment-engine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function seedCompletedRun(
  store: Store,
  opts: {
    id: string;
    studyId: string;
    name: string;
    seed?: number;
    value: number;
    source_digest: string;
    command: string[];
    parameters?: Record<string, ProposalPrimitive>;
    purpose?: RunSpec['purpose'];
    created_at?: string;
    metric?: string;
    direction?: 'maximize' | 'minimize';
    protocol?: RunSpec['protocol'];
    status?: Run['status'];
  },
): Run {
  const metric = opts.metric ?? 'val_loss';
  const direction = opts.direction ?? 'minimize';
  const run: Run = {
    id: opts.id,
    study_id: opts.studyId,
    kind: 'managed',
    spec: {
      name: opts.name,
      command: [...opts.command],
      metric,
      direction,
      protocol: opts.protocol ?? { dataset: 'bench-v1', split: 'val', evaluation: 'cross_entropy' },
      timeout_seconds: 300,
      metrics_file: 'metrics.jsonl',
      source_files: ['train.py'],
      ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
      ...(opts.parameters ? { parameters: { ...opts.parameters } } : {}),
      ...(opts.purpose ? { purpose: opts.purpose } : {}),
    },
    provenance: {
      source_digest: opts.source_digest,
      files: ['train.py'],
      git_commit: '1111111',
      git_dirty: false,
      platform: 'linux',
      captured_at: opts.created_at ?? '2026-12-27T00:00:00.000Z',
    },
    status: opts.status ?? 'completed',
    ingestion: opts.status && opts.status !== 'completed' ? 'not_available' : 'complete',
    ingestion_error: null,
    approval_digest: `appr-${opts.id}`,
    approved_at: opts.created_at ?? '2026-12-27T00:00:00.000Z',
    created_at: opts.created_at ?? '2026-12-27T00:00:00.000Z',
    parent_run_id: null,
    protocol_epoch: 1,
    summary_metrics: opts.status && opts.status !== 'completed'
      ? null
      : { primary_final: opts.value, primary_best: opts.value, wall_time_sec: 10 },
    mlflow: null,
    mlflow_error: null,
  };
  store.put('runs', run);

  if (run.status === 'completed') {
    const runDir = join(store.state, 'runs', run.id);
    mkdirSync(runDir, { recursive: true });
    const points = [
      { name: metric, step: 1, value: direction === 'maximize' ? opts.value - 0.1 : opts.value + 0.5 },
      { name: metric, step: 2, value: opts.value },
    ];
    writeFileSync(join(runDir, 'metrics.snapshot.json'), JSON.stringify({ schema_version: 1, metrics: points }));
  }
  return run;
}

function seedAutonomousStudy(
  store: Store,
  opts: {
    id: string;
    metric?: string;
    direction?: 'maximize' | 'minimize';
    promote_after_seeds?: number;
    auto_promote?: boolean;
    root_run_id?: string | null;
    baseline_run_ids?: string[] | null;
  },
): Study {
  const study: Study = {
    id: opts.id,
    title: 'Treatment Identity Test Study',
    hypothesis: 'Same-source treatments must be separated by effective config',
    created_at: '2026-12-27T00:00:00.000Z',
    mode: 'autonomous',
    status: 'active',
    protocol_epoch: 1,
    root_run_id: opts.root_run_id ?? null,
    baseline_run_ids: opts.baseline_run_ids ?? null,
    config: {
      command_template: ['python3', 'train.py'],
      metric: opts.metric ?? 'val_loss',
      direction: opts.direction ?? 'minimize',
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.py'],
      immutable_digest: 'a'.repeat(64),
      max_runs: 50,
      max_wall_time_sec: 300,
      max_total_wall_time_sec: 3600,
      promote_after_seeds: opts.promote_after_seeds ?? 6,
      promote_require_ci: false,
      auto_promote: opts.auto_promote ?? false,
      approved_at: '2026-12-27T00:00:00.000Z',
      approval_digest: 'b'.repeat(64),
    },
  };
  store.put('studies', study);
  return study;
}

test('Engine gate & discovery reject mixed LRs on same source and discover same-source different-treatment pytorch fixture', t => {
  const root = makeProjectRoot(t);
  const store = new Store(root);
  t.after(() => store.close());

  const baseSpec = JSON.parse(readFileSync(resolve(REPO_ROOT, 'examples/pytorch-project/baseline.json'), 'utf8')) as RunSpec;
  const candSpec = JSON.parse(readFileSync(resolve(REPO_ROOT, 'examples/pytorch-project/candidate.json'), 'utf8')) as RunSpec;
  const sharedSourceDigest = 'f'.repeat(64);

  const study = seedAutonomousStudy(store, {
    id: 'study-pytorch-same-source',
    metric: baseSpec.metric,
    direction: baseSpec.direction,
    promote_after_seeds: 2,
  });

  // Baseline and candidate share identical source_digest (same train.py), differing by --lr 0.01 vs --lr 0.1.
  const baseRuns = [1, 2].map(seed =>
    seedCompletedRun(store, {
      id: `base-s${seed}`,
      studyId: study.id,
      name: `base-s${seed}`,
      seed,
      value: 0.70,
      source_digest: sharedSourceDigest,
      command: baseSpec.command.filter((_, idx, arr) => arr[idx] !== '--seed' && arr[idx - 1] !== '--seed'),
      metric: baseSpec.metric,
      direction: baseSpec.direction,
      protocol: baseSpec.protocol,
    }),
  );
  study.root_run_id = baseRuns[0]!.id;
  study.baseline_run_ids = baseRuns.map(r => r.id);
  store.put('studies', study);

  const candRuns = [1, 2].map(seed =>
    seedCompletedRun(store, {
      id: `cand-lr01-s${seed}`,
      studyId: study.id,
      name: `cand-lr01-s${seed}`,
      seed,
      value: 0.90,
      source_digest: sharedSourceDigest,
      command: candSpec.command.filter((_, idx, arr) => arr[idx] !== '--seed' && arr[idx - 1] !== '--seed'),
      metric: candSpec.metric,
      direction: candSpec.direction,
      protocol: candSpec.protocol,
    }),
  );

  // Also inject a higher-scoring mixed-LR pair sharing another source_digest.
  const mixedRuns = [
    seedCompletedRun(store, {
      id: 'mixed-s1',
      studyId: study.id,
      name: 'mixed-s1',
      seed: 1,
      value: 0.99,
      source_digest: 'e'.repeat(64),
      command: ['python3', 'train.py', '--lr', '0.2'],
      metric: candSpec.metric,
      direction: candSpec.direction,
      protocol: candSpec.protocol,
    }),
    seedCompletedRun(store, {
      id: 'mixed-s2',
      studyId: study.id,
      name: 'mixed-s2',
      seed: 2,
      value: 0.99,
      source_digest: 'e'.repeat(64),
      command: ['python3', 'train.py', '--lr', '0.3'],
      metric: candSpec.metric,
      direction: candSpec.direction,
      protocol: candSpec.protocol,
    }),
  ];

  // Explicit gate must reject mixedRuns.
  const mixedGate = evaluatePromotionGate(store, study.id, mixedRuns.map(r => r.id));
  assert.equal(mixedGate.eligible, false, 'Engine gate must reject mixed-LR runs');
  assert.ok(mixedGate.reasons.some(r => /treatment/i.test(r)));

  // Discovery must find candRuns (same source_digest as baseline!) and must NOT pick mixedRuns.
  const discovered = findPromotableCandidates(store, study.id);
  assert.equal(discovered.length, 1, 'Same-source different-treatment candidate must be discovered');
  assert.deepEqual([...discovered[0]!.run_ids].sort(), candRuns.map(r => r.id).sort());
});

test('Automatic worker path (finalizeWorkerRun): never auto-promotes mixed LRs, auto-promotes valid same-source treatment', t => {
  const root = makeProjectRoot(t);
  const store = new Store(root);
  t.after(() => store.close());

  const sharedSource = 'c'.repeat(64);
  const study = seedAutonomousStudy(store, {
    id: 'study-auto-worker',
    promote_after_seeds: 2,
    auto_promote: true,
  });

  const base1 = seedCompletedRun(store, {
    id: 'b1', studyId: study.id, name: 'b1', seed: 1, value: 2.0,
    source_digest: sharedSource, command: ['python3', 'train.py', '--lr', '0.01'], parameters: { lr: 0.01 },
  });
  const base2 = seedCompletedRun(store, {
    id: 'b2', studyId: study.id, name: 'b2', seed: 2, value: 2.0,
    source_digest: sharedSource, command: ['python3', 'train.py', '--lr', '0.01'], parameters: { lr: 0.01 },
  });
  study.root_run_id = base1.id;
  study.baseline_run_ids = [base1.id, base2.id];
  store.put('studies', study);

  // Two mixed-LR runs sharing a source digest finish; finalizeWorkerRun must NOT auto-promote them.
  seedCompletedRun(store, {
    id: 'm1', studyId: study.id, name: 'm1', seed: 1, value: 0.5,
    source_digest: 'd'.repeat(64), command: ['python3', 'train.py', '--lr', '0.02'], parameters: { lr: 0.02 },
  });
  const m2 = seedCompletedRun(store, {
    id: 'm2', studyId: study.id, name: 'm2', seed: 2, value: 0.5,
    source_digest: 'd'.repeat(64), command: ['python3', 'train.py', '--lr', '0.03'], parameters: { lr: 0.03 },
  });
  // Write metrics file in project root so ingest() succeeds cleanly during finalizeWorkerRun.
  writeFileSync(join(root, 'metrics.jsonl'), '{"name":"val_loss","step":1,"value":1.0}\n{"name":"val_loss","step":2,"value":0.5}\n');
  finalizeWorkerRun(store, m2, study);
  assert.equal(store.study(study.id).root_run_id, base1.id, 'Mixed-LR runs must never auto-promote');

  // Now two valid replicates of --lr 0.05 (same source_digest as baseline!) finish; finalizeWorkerRun MUST auto-promote them.
  seedCompletedRun(store, {
    id: 'c1', studyId: study.id, name: 'c1', seed: 1, value: 1.0,
    source_digest: sharedSource, command: ['python3', 'train.py', '--lr', '0.05'], parameters: { lr: 0.05 },
  });
  const c2 = seedCompletedRun(store, {
    id: 'c2', studyId: study.id, name: 'c2', seed: 2, value: 1.0,
    source_digest: sharedSource, command: ['python3', 'train.py', '--lr', '0.05'], parameters: { lr: 0.05 },
  });
  writeFileSync(join(root, 'metrics.jsonl'), '{"name":"val_loss","step":1,"value":1.5}\n{"name":"val_loss","step":2,"value":1.0}\n');
  finalizeWorkerRun(store, c2, store.study(study.id));
  const afterStudy = store.study(study.id);
  assert.ok(afterStudy.baseline_run_ids?.includes('c1') && afterStudy.baseline_run_ids?.includes('c2'),
    `Expected same-source --lr 0.05 cohort to auto-promote, got baseline_run_ids=${JSON.stringify(afterStudy.baseline_run_ids)}`);
});

test('Legacy promotion replay separates same-source different-treatment siblings', t => {
  const root = makeProjectRoot(t);
  const store = new Store(root);
  t.after(() => store.close());

  const sharedSource = 'a'.repeat(64);
  const study = seedAutonomousStudy(store, { id: 'study-legacy-replay', promote_after_seeds: 1 });

  const base1 = seedCompletedRun(store, {
    id: 'legacy-base-1', studyId: study.id, name: 'base-1', seed: 1, value: 2.0,
    source_digest: sharedSource, command: ['python3', 'train.py', '--lr', '0.01'],
  });
  const base2 = seedCompletedRun(store, {
    id: 'legacy-base-2', studyId: study.id, name: 'base-2', seed: 2, value: 2.1,
    source_digest: sharedSource, command: ['python3', 'train.py', '--lr', '0.01'],
  });
  const otherArm = seedCompletedRun(store, {
    id: 'legacy-other-arm', studyId: study.id, name: 'other-arm', seed: 3, value: 1.8,
    source_digest: sharedSource, command: ['python3', 'train.py', '--lr', '0.03'],
  });
  const winner = seedCompletedRun(store, {
    id: 'legacy-winner', studyId: study.id, name: 'winner', seed: 1, value: 1.0,
    source_digest: sharedSource, command: ['python3', 'train.py', '--lr', '0.05'],
  });

  study.root_run_id = winner.id;
  study.baseline_run_ids = [winner.id];
  store.put('studies', study);
  // Legacy promotion event with only previous_root_run_id (no previous_baseline_run_ids).
  store.event('study.candidate_promoted', study.id, {
    protocol_epoch: 1,
    previous_root_run_id: base1.id,
    promoted_run_id: winner.id,
    candidate_run_ids: [winner.id],
  });

  const groups = resolveStudyBaselineAndPromotedGroups(store, study.id);
  assert.deepEqual([...groups.baselineRunIds].sort(), [base1.id, base2.id].sort(),
    'Legacy sibling resolution must include same-treatment baseline replicates and exclude same-source different-treatment runs');
  assert.ok(!groups.baselineRunIds.includes(otherArm.id));
  assert.deepEqual(groups.promotedRunIds, [winner.id]);
});

test('Engine discovery handles duplicate seeds, failed-attempt retries, and disjoint exploration/confirmation cohorts', t => {
  const root = makeProjectRoot(t);
  const store = new Store(root);
  t.after(() => store.close());

  const study = seedAutonomousStudy(store, {
    id: 'study-retries-cohorts',
    promote_after_seeds: 2,
  });

  const baseRuns = [101, 102].map(seed =>
    seedCompletedRun(store, {
      id: `base-c${seed}`, studyId: study.id, name: `base-c${seed}`, seed, value: 2.0,
      source_digest: 'b'.repeat(64), command: ['python3', 'train.py', '--lr', '0.01'], purpose: 'confirmation',
    }),
  );
  study.root_run_id = baseRuns[0]!.id;
  study.baseline_run_ids = baseRuns.map(r => r.id);
  store.put('studies', study);

  // Exploration run (seed 1) + failed attempt (seed 101) + completed confirmation runs (101 early, 102).
  seedCompletedRun(store, {
    id: 'explore-s1', studyId: study.id, name: 'explore-s1', seed: 1, value: 0.7,
    source_digest: 'b'.repeat(64), command: ['python3', 'train.py', '--lr', '0.05'], purpose: 'exploration',
    created_at: '2026-12-27T00:00:10.000Z',
  });
  seedCompletedRun(store, {
    id: 'conf-s101-failed', studyId: study.id, name: 'conf-s101-failed', seed: 101, value: 0.2,
    source_digest: 'b'.repeat(64), command: ['python3', 'train.py', '--lr', '0.05'], purpose: 'confirmation',
    status: 'failed', created_at: '2026-12-27T00:00:20.000Z',
  });
  seedCompletedRun(store, {
    id: 'conf-s101-ok', studyId: study.id, name: 'conf-s101-ok', seed: 101, value: 1.2,
    source_digest: 'b'.repeat(64), command: ['python3', 'train.py', '--lr', '0.05'], purpose: 'confirmation',
    created_at: '2026-12-27T00:01:00.000Z',
  });
  seedCompletedRun(store, {
    id: 'conf-s102-ok', studyId: study.id, name: 'conf-s102-ok', seed: 102, value: 1.0,
    source_digest: 'b'.repeat(64), command: ['python3', 'train.py', '--lr', '0.05'], purpose: 'confirmation',
    created_at: '2026-12-27T00:02:00.000Z',
  });

  // Disjoint confirmation cohort [101, 102] is discovered cleanly without explore-s1.
  const cleanDiscovered = findPromotableCandidates(store, study.id);
  assert.equal(cleanDiscovered.length, 1);
  assert.ok(cleanDiscovered[0]!.treatment_id?.startsWith('trt_v1:'));
  assert.deepEqual([...cleanDiscovered[0]!.run_ids].sort(), ['conf-s101-ok', 'conf-s102-ok']);

  // Adding a second completed run for seed 101 blocks default retryPolicy='reject',
  // while explicit retryPolicy='first_completed' / 'latest_completed' resolves deterministically.
  seedCompletedRun(store, {
    id: 'conf-s101-retry', studyId: study.id, name: 'conf-s101-retry', seed: 101, value: 0.8,
    source_digest: 'b'.repeat(64), command: ['python3', 'train.py', '--lr', '0.05'], purpose: 'confirmation',
    created_at: '2026-12-27T00:05:00.000Z',
  });

  assert.equal(findPromotableCandidates(store, study.id).length, 0, 'Duplicate completed seed blocked by default');
  const firstOnly = findPromotableCandidates(store, study.id, undefined, { retryPolicy: 'first_completed' });
  assert.equal(firstOnly.length, 1);
  assert.deepEqual([...firstOnly[0]!.run_ids].sort(), ['conf-s101-ok', 'conf-s102-ok']);
  const latestOnly = findPromotableCandidates(store, study.id, undefined, { retryPolicy: 'latest_completed' });
  assert.equal(latestOnly.length, 1);
  assert.deepEqual([...latestOnly[0]!.run_ids].sort(), ['conf-s101-retry', 'conf-s102-ok']);
});

test('Engine follow-ups: reject unlabelled/non-confirmation mixing, block aux-only confirmation fallback, and validate null-provenance managed baselines', t => {
  const root = makeProjectRoot(t);
  const store = new Store(root);
  t.after(() => store.close());

  const study = seedAutonomousStudy(store, {
    id: 'study-followups',
    promote_after_seeds: 2,
  });

  const base1 = seedCompletedRun(store, {
    id: 'base-s1', studyId: study.id, name: 'base-s1', seed: 1, value: 2.0,
    source_digest: 'd'.repeat(64), command: ['python3', 'train.py', '--lr', '0.01'], purpose: 'confirmation',
  });
  const base2 = seedCompletedRun(store, {
    id: 'base-s2', studyId: study.id, name: 'base-s2', seed: 2, value: 2.0,
    source_digest: 'd'.repeat(64), command: ['python3', 'train.py', '--lr', '0.01'], purpose: 'confirmation',
  });
  study.root_run_id = base1.id;
  study.baseline_run_ids = [base1.id, base2.id];
  store.put('studies', study);

  // 1. Explicit gate rejects mixing confirmation with unlabelled or non-confirmation runs.
  const candConf1 = seedCompletedRun(store, {
    id: 'cand-conf-1', studyId: study.id, name: 'cand-conf-1', seed: 1, value: 1.0,
    source_digest: 'e'.repeat(64), command: ['python3', 'train.py', '--lr', '0.05'], purpose: 'confirmation',
  });
  const candUnlabelled2 = seedCompletedRun(store, {
    id: 'cand-unlabelled-2', studyId: study.id, name: 'cand-unlabelled-2', seed: 2, value: 1.0,
    source_digest: 'e'.repeat(64), command: ['python3', 'train.py', '--lr', '0.05'],
  });
  const candAblation2 = seedCompletedRun(store, {
    id: 'cand-ablation-2', studyId: study.id, name: 'cand-ablation-2', seed: 2, value: 1.0,
    source_digest: 'e'.repeat(64), command: ['python3', 'train.py', '--lr', '0.05'], purpose: 'ablation',
  });
  const unlabelledGate = evaluatePromotionGate(store, study.id, [candConf1.id, candUnlabelled2.id]);
  assert.equal(unlabelledGate.eligible, false);
  assert.ok(unlabelledGate.reasons.some(r => /confirmation/i.test(r)));
  const ablationGate = evaluatePromotionGate(store, study.id, [candConf1.id, candAblation2.id]);
  assert.equal(ablationGate.eligible, false);
  assert.ok(ablationGate.reasons.some(r => /confirmation/i.test(r)));

  // 2. Aux-only (unscored) confirmation run prevents exploration fallback in findPromotableCandidates.
  const auxStudy = seedAutonomousStudy(store, { id: 'study-aux-conf', promote_after_seeds: 2 });
  const auxBase = [10, 11].map(seed =>
    seedCompletedRun(store, {
      id: `aux-base-${seed}`, studyId: auxStudy.id, name: `aux-base-${seed}`, seed, value: 2.0,
      source_digest: 'f'.repeat(64), command: ['python3', 'train.py', '--lr', '0.01'], purpose: 'confirmation',
    }),
  );
  auxStudy.root_run_id = auxBase[0]!.id;
  auxStudy.baseline_run_ids = auxBase.map(r => r.id);
  store.put('studies', auxStudy);
  // Two scored exploration runs that would beat baseline if fallback occurred.
  for (const seed of [10, 11]) {
    seedCompletedRun(store, {
      id: `aux-expl-${seed}`, studyId: auxStudy.id, name: `aux-expl-${seed}`, seed, value: 0.9,
      source_digest: 'f'.repeat(64), command: ['python3', 'train.py', '--lr', '0.08'], purpose: 'exploration',
    });
  }
  // One completed confirmation run that only logged an auxiliary metric (no primary val_loss).
  const auxConf = seedCompletedRun(store, {
    id: 'aux-conf-10', studyId: auxStudy.id, name: 'aux-conf-10', seed: 10, value: 0.9,
    source_digest: 'f'.repeat(64), command: ['python3', 'train.py', '--lr', '0.08'], purpose: 'confirmation',
  });
  auxConf.summary_metrics = null;
  store.put('runs', auxConf);
  writeFileSync(
    join(store.state, 'runs', auxConf.id, 'metrics.snapshot.json'),
    JSON.stringify({ schema_version: 1, metrics: [{ name: 'aux_loss', step: 1, value: 0.5 }] }),
  );
  assert.deepEqual(
    findPromotableCandidates(store, auxStudy.id),
    [],
    'Aux-only confirmation run must block falling back to exploration runs for the same treatment',
  );

  // 3. Managed multi-seed baseline with null provenance must be rejected by explicit gate.
  const nullBase1 = seedCompletedRun(store, {
    id: 'null-base-1', studyId: study.id, name: 'null-base-1', seed: 1, value: 2.0,
    source_digest: 'd'.repeat(64), command: ['python3', 'train.py', '--lr', '0.01'], purpose: 'confirmation',
  });
  nullBase1.provenance = null;
  store.put('runs', nullBase1);
  const candConf2 = seedCompletedRun(store, {
    id: 'cand-conf-2', studyId: study.id, name: 'cand-conf-2', seed: 2, value: 1.0,
    source_digest: 'e'.repeat(64), command: ['python3', 'train.py', '--lr', '0.05'], purpose: 'confirmation',
  });
  const nullBaseGate = evaluatePromotionGate(store, study.id, [candConf1.id, candConf2.id], [nullBase1.id, base2.id]);
  assert.equal(nullBaseGate.eligible, false);
  assert.ok(nullBaseGate.reasons.some(r => /Baseline:.*source_digest|Baseline:.*Unresolvable/i.test(r)));
});
