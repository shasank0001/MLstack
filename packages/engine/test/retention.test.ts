import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  applyRetentionPolicy,
  captureRunArtifacts,
  compare,
  computeAndSaveDiagnostics,
  createStudy,
  freezeFinalists,
  importExternalRun,
  ingest,
  propose,
  runDirectory,
  saveCheckpoint,
  Store,
  verifyCapture,
  verifyCheckpointRef,
  type Run,
} from '@mlstack/engine';
import type { RunSpec } from '@mlstack/contracts';

interface FixtureRunOptions {
  studyId: string;
  name: string;
  valLoss: number;
  wallTimeSec?: number;
  timeoutSec?: number;
  seed?: number;
  split?: string;
  splitRole?: 'validation' | 'holdout' | 'test';
  evaluation?: string;
  purpose?: 'exploration' | 'confirmation';
  parentRunId?: string;
  checkpointRef?: RunSpec['checkpoint_ref'];
  withCheckpoint?: boolean;
  withCapture?: boolean;
  status?: Run['status'];
  startupCheckStatus?: 'verified' | 'unverified' | 'mismatch';
  sourceDigest?: string;
}

function makeFixture(t: test.TestContext): { root: string; store: Store } {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-retention-'));
  writeFileSync(join(root, 'train.py'), 'print("train")\n');
  const store = new Store(root);
  t.after(() => {
    try { store.close(); } catch { /* Ignore. */ }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, store };
}

function createCompletedRun(store: Store, root: string, opts: FixtureRunOptions): Run {
  const spec: RunSpec = {
    name: opts.name,
    command: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: {
      dataset: 'cifar10-v1',
      split: opts.split ?? 'val',
      evaluation: opts.evaluation ?? 'top1',
    },
    timeout_seconds: opts.timeoutSec ?? 60,
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    ...(opts.splitRole !== undefined ? { split_role: opts.splitRole } : {}),
    ...(opts.purpose !== undefined ? { purpose: opts.purpose } : {}),
    ...(opts.parentRunId !== undefined ? { parent_run_id: opts.parentRunId } : {}),
    ...(opts.checkpointRef !== undefined ? { checkpoint_ref: opts.checkpointRef } : {}),
    ...(opts.startupCheckStatus !== undefined ? { startup_check: { enabled: true } } : {}),
  };

  const run = propose(store, opts.studyId, spec);
  const dir = runDirectory(store, run.id);
  mkdirSync(dir, { recursive: true });
  const targetStatus = opts.status ?? 'completed';
  run.status = targetStatus;
  if (opts.parentRunId) run.parent_run_id = opts.parentRunId;
  run.provenance = {
    source_digest: opts.sourceDigest ?? 'a'.repeat(64),
    files: ['train.py'],
    git_commit: null,
    git_dirty: false,
    platform: process.platform,
    captured_at: new Date().toISOString(),
  };
  if (opts.startupCheckStatus !== undefined) {
    run.startup_check_report = {
      schema_version: 1,
      status: opts.startupCheckStatus,
      checked_at: new Date().toISOString(),
      mismatches: opts.startupCheckStatus === 'mismatch' ? [{ field: 'model', expected: 'a', observed: 'b', message: 'mismatch' }] : [],
      unverified_fields: opts.startupCheckStatus === 'unverified' ? ['model'] : [],
      error: null,
    };
  }
  store.put('runs', run);

  if (targetStatus === 'completed') {
    writeFileSync(join(dir, 'metrics.json'), JSON.stringify({
      schema_version: 1,
      metrics: [
        { name: 'train_loss', value: opts.valLoss + 0.1, step: 1 },
        { name: 'val_loss', value: opts.valLoss, step: 2 },
      ],
    }));
    ingest(store, run.id);
    computeAndSaveDiagnostics(store, run.id);
    if (opts.wallTimeSec !== undefined) {
      const updated = store.run(run.id);
      updated.summary_metrics = {
        ...(updated.summary_metrics ?? { primary_final: opts.valLoss, primary_best: opts.valLoss }),
        wall_time_sec: opts.wallTimeSec,
      };
      if (updated.diagnostics) {
        updated.diagnostics = { ...updated.diagnostics, wall_time_sec: opts.wallTimeSec };
      }
      store.put('runs', updated);
    }
  }

  if (opts.withCheckpoint !== false) {
    const src = join(root, `ckpt-${run.id}.bin`);
    writeFileSync(src, `checkpoint-bytes-${run.id}-${'x'.repeat(1024)}`);
    saveCheckpoint(store, run.id, 2, src);
    rmSync(src, { force: true });
  }

  if (opts.withCapture && targetStatus === 'completed') {
    captureRunArtifacts(store, run.id, { refresh: true });
  }

  return store.run(run.id);
}

test('P0 #3: retention pins frozen finalist and original baseline against post-freeze protected imports (K=1, dry run + real prune)', t => {
  const { root, store } = makeFixture(t);
  const study = createStudy(store, 'Frozen Finalist Study', 'Protect frozen finalist');

  const b0 = createCompletedRun(store, root, {
    studyId: study.id, name: 'baseline', valLoss: 2.0, seed: 1, withCapture: true,
  });
  const s = store.study(study.id);
  s.root_run_id = b0.id;
  s.baseline_run_ids = [b0.id];
  s.original_baseline_run_ids = [b0.id];
  store.put('studies', s);

  const c0 = createCompletedRun(store, root, {
    studyId: study.id, name: 'finalist-c0', valLoss: 1.1, seed: 1, withCapture: true,
    sourceDigest: 'b'.repeat(64),
  });
  const u0 = createCompletedRun(store, root, {
    studyId: study.id, name: 'unpinned-u0', valLoss: 1.8, seed: 1, withCapture: true,
    sourceDigest: 'c'.repeat(64),
  });
  const cBest = createCompletedRun(store, root, {
    studyId: study.id, name: 'better-later', valLoss: 0.9, seed: 1, withCapture: true,
    sourceDigest: 'd'.repeat(64),
  });

  // Mark study completed and freeze non-root run C0.
  const completedStudy = store.study(study.id);
  completedStudy.status = 'completed';
  store.put('studies', completedStudy);
  freezeFinalists(store, study.id, [c0.id]);

  // Supply a later imported test record with better loss than everything.
  importExternalRun(store, study.id, {
    schema_version: 1,
    name: 'post-freeze-test-import',
    evidence_provenance: 'imported',
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'cifar10-v1', split: 'test', evaluation: 'top1' },
    split_role: 'test',
    seed: 1,
    parent_run_id: c0.id,
    metrics: [{ name: 'val_loss', value: 0.1, step: 2 }],
    source_digest: c0.provenance!.source_digest,
    checkpoint_sha256: c0.checkpoints![0]!.sha256,
  });

  // Dry run must keep C0, B0, cBest; prune only U0; and report protected reasons + bytes.
  const dry = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: true });
  assert.ok(!dry.pruned_checkpoints.includes(c0.id), 'frozen finalist C0 must not be pruned in dry run');
  assert.ok(dry.kept_checkpoints.includes(c0.id));
  assert.ok(dry.kept_checkpoints.includes(b0.id));
  assert.ok(dry.pruned_checkpoints.includes(u0.id));
  assert.ok(dry.protected_bytes > 0, 'dry run must report protected_bytes');
  const c0Info = dry.protected_runs.find(p => p.run_id === c0.id);
  assert.ok(c0Info, 'dry run must report protected_runs entry for C0');
  assert.ok(c0Info.reasons.includes('frozen_finalist'), `expected frozen_finalist reason, got ${JSON.stringify(c0Info.reasons)}`);
  assert.ok(c0Info.checkpoint_bytes > 0);
  assert.ok(existsSync(resolve(root, u0.checkpoints![0]!.path)), 'dry run must not delete files');

  // Real pruning.
  const applied = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: false });
  assert.ok(!applied.pruned_checkpoints.includes(c0.id));
  assert.ok(applied.pruned_checkpoints.includes(u0.id));
  assert.ok(applied.bytes_freed > 0);

  // Every pinned reference and capture manifest must still verify.
  for (const pinnedId of [b0.id, c0.id, cBest.id]) {
    const pinned = store.run(pinnedId);
    assert.equal(verifyCheckpointRef(store, pinned.checkpoints![0]!), 'verified', `checkpoint must verify for ${pinnedId}`);
    assert.doesNotThrow(() => verifyCapture(store, pinned), `capture manifest must verify for ${pinnedId}`);
  }

  // Unpinned U0 is intentionally evicted; never certify absent bytes from stored digest.
  const evictedU0 = store.run(u0.id);
  assert.equal(verifyCheckpointRef(store, evictedU0.checkpoints![0]!), 'missing');
  assert.throws(() => verifyCapture(store, evictedU0));
  const eviction = evictedU0.annotations?.retention_eviction as Record<string, unknown> | undefined;
  assert.ok(eviction, 'unpinned run must explicitly record retention_eviction metadata');
  assert.equal(eviction.checkpoints_evicted, true);
  assert.equal(eviction.reason, 'unpinned_retention_policy');
});

test('P0 #3: retention pins original baseline after promotion, nonwinning comparators, and declared confirmation cohorts', t => {
  const { root, store } = makeFixture(t);
  const study = createStudy(store, 'Comparators & Confirmation', 'Protect comparators and confirmation');

  const origBase = createCompletedRun(store, root, {
    studyId: study.id, name: 'orig-base', valLoss: 2.5, seed: 1, withCapture: true,
  });
  const winner = createCompletedRun(store, root, {
    studyId: study.id, name: 'promoted-winner', valLoss: 0.7, seed: 1, withCapture: true,
    sourceDigest: 'b'.repeat(64),
  });
  const nonwinningComparator = createCompletedRun(store, root, {
    studyId: study.id, name: 'nonwinning-comparator', valLoss: 1.9, seed: 1, withCapture: true,
    sourceDigest: 'c'.repeat(64),
  });
  const confParent = createCompletedRun(store, root, {
    studyId: study.id, name: 'conf-parent', valLoss: 1.6, seed: 1, withCapture: true,
    sourceDigest: 'd'.repeat(64),
  });
  const confSeed2 = createCompletedRun(store, root, {
    studyId: study.id, name: 'conf-seed2', valLoss: 1.7, seed: 2, purpose: 'confirmation',
    parentRunId: confParent.id, withCapture: true, sourceDigest: 'd'.repeat(64),
  });
  const unpinnedLoser = createCompletedRun(store, root, {
    studyId: study.id, name: 'unpinned-loser', valLoss: 2.2, seed: 1, withCapture: true,
    sourceDigest: 'e'.repeat(64),
  });
  const latest = createCompletedRun(store, root, {
    studyId: study.id, name: 'latest-run', valLoss: 2.1, seed: 1, withCapture: true,
    sourceDigest: 'f'.repeat(64),
  });

  // Simulate post-promotion state: root_run_id & baseline_run_ids moved to winner, original_baseline_run_ids holds origBase.
  const s = store.study(study.id);
  s.root_run_id = winner.id;
  s.baseline_run_ids = [winner.id];
  s.original_baseline_run_ids = [origBase.id];
  store.put('studies', s);

  // Record explicit comparison with nonwinningComparator.
  compare(store, winner.id, nonwinningComparator.id);

  const dry = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: true });
  assert.deepEqual(dry.pruned_checkpoints, [unpinnedLoser.id]);
  assert.ok(dry.protected_runs.find(r => r.run_id === origBase.id)?.reasons.includes('original_baseline'));
  assert.ok(dry.protected_runs.find(r => r.run_id === nonwinningComparator.id)?.reasons.includes('comparison_reference'));
  assert.ok(dry.protected_runs.find(r => r.run_id === confSeed2.id)?.reasons.includes('confirmation_cohort'));
  assert.ok(dry.protected_runs.find(r => r.run_id === confParent.id)?.reasons.includes('confirmation_reference'));

  const applied = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: false });
  assert.deepEqual(applied.pruned_checkpoints, [unpinnedLoser.id]);
  for (const pinnedId of [origBase.id, winner.id, nonwinningComparator.id, confParent.id, confSeed2.id, latest.id]) {
    const pinned = store.run(pinnedId);
    assert.equal(verifyCheckpointRef(store, pinned.checkpoints![0]!), 'verified', `checkpoint must verify for ${pinnedId}`);
    assert.doesNotThrow(() => verifyCapture(store, pinned));
  }
  assert.equal(verifyCheckpointRef(store, store.run(unpinnedLoser.id).checkpoints![0]!), 'missing');
});

test('P0 #3: retention pins cross-study checkpoint consumers and pending auto-mode checkpoint evals', t => {
  const { root, store } = makeFixture(t);
  const studyA = createStudy(store, 'Study A', 'Producer study');
  const studyB = createStudy(store, 'Study B', 'Consumer study');

  const baseA = createCompletedRun(store, root, {
    studyId: studyA.id, name: 'base-a', valLoss: 1.0, withCapture: true,
  });
  const sA = store.study(studyA.id);
  sA.root_run_id = baseA.id;
  sA.baseline_run_ids = [baseA.id];
  store.put('studies', sA);

  const sharedConsumerTarget = createCompletedRun(store, root, {
    studyId: studyA.id, name: 'shared-ckpt-run', valLoss: 2.5, withCapture: true,
  });
  const pendingAutoTarget = createCompletedRun(store, root, {
    studyId: studyA.id, name: 'pending-auto-ckpt', valLoss: 2.6, withCapture: true,
  });
  const unpinnedA = createCompletedRun(store, root, {
    studyId: studyA.id, name: 'unpinned-a', valLoss: 2.7, withCapture: true,
  });
  const latestA = createCompletedRun(store, root, {
    studyId: studyA.id, name: 'latest-a', valLoss: 2.8, withCapture: true,
  });

  // Study B has a proposed standalone eval run consuming sharedConsumerTarget's checkpoint.
  createCompletedRun(store, root, {
    studyId: studyB.id,
    name: 'cross-study-eval',
    valLoss: 0,
    status: 'proposed',
    checkpointRef: sharedConsumerTarget.checkpoints![0]!,
    withCheckpoint: false,
  });

  // Study B has pending auto-mode checkpoint state referencing pendingAutoTarget's checkpoint.
  store.putAutoModeCheckpointState({
    study_id: studyB.id,
    wakeup_cursor_seq: 0,
    pending_checkpoints: [pendingAutoTarget.checkpoints![0]!],
    dispatched_keys: [],
    updated_at: new Date().toISOString(),
  });

  const dry = applyRetentionPolicy(store, studyA.id, { keepTopK: 1, dryRun: true });
  assert.deepEqual(dry.pruned_checkpoints, [unpinnedA.id]);
  assert.ok(dry.protected_runs.find(r => r.run_id === sharedConsumerTarget.id)?.reasons.includes('cross_study_checkpoint_consumer'));
  assert.ok(dry.protected_runs.find(r => r.run_id === pendingAutoTarget.id)?.reasons.includes('cross_study_pending_checkpoint_eval'));

  const applied = applyRetentionPolicy(store, studyA.id, { keepTopK: 1, dryRun: false });
  assert.deepEqual(applied.pruned_checkpoints, [unpinnedA.id]);
  assert.equal(verifyCheckpointRef(store, store.run(sharedConsumerTarget.id).checkpoints![0]!), 'verified');
  assert.equal(verifyCheckpointRef(store, store.run(pendingAutoTarget.id).checkpoints![0]!), 'verified');
  assert.equal(verifyCheckpointRef(store, store.run(latestA.id).checkpoints![0]!), 'verified');
  assert.equal(verifyCheckpointRef(store, store.run(unpinnedA.id).checkpoints![0]!), 'missing');
});

test('P0 #2 (retention): protected imports, disguised tests, unverified startups, different evaluators, and corrupt evidence do not alter retention', t => {
  const buildHistory = (withDistractors: boolean) => {
    const { root, store } = makeFixture(t);
    const study = createStudy(store, 'P0-2 Cleanliness', 'No protected/unverified leakage');
    const b0 = createCompletedRun(store, root, { studyId: study.id, name: 'base', valLoss: 1.0, withCapture: true });
    const s = store.study(study.id);
    s.root_run_id = b0.id;
    s.baseline_run_ids = [b0.id];
    store.put('studies', s);

    const good = createCompletedRun(store, root, { studyId: study.id, name: 'good', valLoss: 0.5, withCapture: true });
    const mid = createCompletedRun(store, root, { studyId: study.id, name: 'mid', valLoss: 0.7, withCapture: true });
    const latest = createCompletedRun(store, root, { studyId: study.id, name: 'latest', valLoss: 0.9, withCapture: true });

    if (withDistractors) {
      // 1. High-scoring protected import.
      importExternalRun(store, study.id, {
        schema_version: 1,
        name: 'protected-import',
        evidence_provenance: 'imported',
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'cifar10-v1', split: 'test', evaluation: 'top1' },
        split_role: 'test',
        metrics: [{ name: 'val_loss', value: 0.01, step: 2 }],
      });
      // 2. Disguised test (protocol.split='test' with split_role='validation').
      createCompletedRun(store, root, {
        studyId: study.id, name: 'disguised-test', valLoss: 0.02,
        split: 'test', splitRole: 'validation', withCheckpoint: false,
      });
      // 3. Unverified startup.
      createCompletedRun(store, root, {
        studyId: study.id, name: 'unverified-startup', valLoss: 0.03,
        startupCheckStatus: 'unverified', withCheckpoint: false,
      });
      // 4. Different evaluator.
      createCompletedRun(store, root, {
        studyId: study.id, name: 'diff-evaluator', valLoss: 0.04,
        evaluation: 'other_eval', withCheckpoint: false,
      });
      createCompletedRun(store, root, { studyId: study.id, name: 'failed', valLoss: 0.01, status: 'failed', withCheckpoint: false });
      const missing = createCompletedRun(store, root, { studyId: study.id, name: 'missing', valLoss: 0.01, withCheckpoint: false });
      delete missing.metrics_evidence;
      store.put('runs', missing);
      // 5. Corrupted metrics evidence.
      const corrupt = createCompletedRun(store, root, {
        studyId: study.id, name: 'corrupt-metrics', valLoss: 0.05, withCheckpoint: false,
      });
      writeFileSync(resolve(root, corrupt.metrics_evidence!.artifact), '{"tampered":true}');
    }

    const dry = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: true });
    const applied = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: false });
    return { store, b0, good, mid, latest, dry, applied };
  };

  const clean = buildHistory(false);
  const polluted = buildHistory(true);

  const mapByName = (store: Store, ids: string[]) => ids.map(id => store.run(id).spec.name).sort();
  assert.deepEqual(mapByName(polluted.store, polluted.dry.kept_checkpoints), mapByName(clean.store, clean.dry.kept_checkpoints));
  assert.deepEqual(mapByName(polluted.store, polluted.dry.pruned_checkpoints), mapByName(clean.store, clean.dry.pruned_checkpoints));
  assert.deepEqual(mapByName(polluted.store, polluted.applied.kept_checkpoints), ['base', 'good', 'latest']);
  assert.deepEqual(mapByName(polluted.store, polluted.applied.pruned_checkpoints), ['mid']);
  assert.equal(verifyCheckpointRef(polluted.store, polluted.store.run(polluted.good.id).checkpoints![0]!), 'verified');
  assert.equal(verifyCheckpointRef(polluted.store, polluted.store.run(polluted.latest.id).checkpoints![0]!), 'verified');
});

test('P0 #3: retention ranks by declared objective (compute_at_quality, quality_at_fixed_time, and conservative unknown objective)', t => {
  // Part A: compute_at_quality
  {
    const { root, store } = makeFixture(t);
    const study = createStudy(store, 'Compute Objective', 'Fastest meeting threshold');
    const s = store.study(study.id);
    s.config = {
      objective: { kind: 'compute_at_quality', threshold: 1.5 },
      command_template: ['python3', 'train.py'],
      immutable_paths: [],
      mutable_paths: ['train.py'],
      immutable_digest: '0'.repeat(64),
      max_runs: 10,
      max_wall_time_sec: 60,
      max_total_wall_time_sec: 600,
      approved_at: null,
      approval_digest: null,
    };
    store.put('studies', s);

    const b0 = createCompletedRun(store, root, { studyId: study.id, name: 'base', valLoss: 2.0, wallTimeSec: 30 });
    const s2 = store.study(study.id);
    s2.root_run_id = b0.id;
    s2.baseline_run_ids = [b0.id];
    store.put('studies', s2);

    const fastOk = createCompletedRun(store, root, { studyId: study.id, name: 'fast-ok', valLoss: 1.4, wallTimeSec: 10 });
    const slowBestLoss = createCompletedRun(store, root, { studyId: study.id, name: 'slow-best-loss', valLoss: 0.8, wallTimeSec: 25 });
    const missed = createCompletedRun(store, root, { studyId: study.id, name: 'missed', valLoss: 1.8, wallTimeSec: 5 });
    const latest = createCompletedRun(store, root, { studyId: study.id, name: 'latest', valLoss: 2.1, wallTimeSec: 40 });

    const dry = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: true });
    assert.ok(dry.kept_checkpoints.includes(fastOk.id), 'faster model meeting threshold must win top-K');
    assert.ok(dry.pruned_checkpoints.includes(slowBestLoss.id), 'slower model with better raw quality must not beat faster qualifying model');
    assert.ok(dry.pruned_checkpoints.includes(missed.id));
    assert.ok(dry.kept_checkpoints.includes(latest.id));
  }

  // Part B: quality_at_fixed_time
  {
    const { root, store } = makeFixture(t);
    const study = createStudy(store, 'Fixed Time Objective', 'Best within 60s');
    const s = store.study(study.id);
    s.config = {
      objective: { kind: 'quality_at_fixed_time', seconds: 60, tolerance_sec: 3 },
      command_template: ['python3', 'train.py'],
      immutable_paths: [],
      mutable_paths: ['train.py'],
      immutable_digest: '0'.repeat(64),
      max_runs: 10,
      max_wall_time_sec: 120,
      max_total_wall_time_sec: 600,
      approved_at: null,
      approval_digest: null,
    };
    store.put('studies', s);

    const b0 = createCompletedRun(store, root, { studyId: study.id, name: 'base', valLoss: 2.0, wallTimeSec: 60, timeoutSec: 60 });
    const s2 = store.study(study.id);
    s2.root_run_id = b0.id;
    s2.baseline_run_ids = [b0.id];
    store.put('studies', s2);

    const onBudget = createCompletedRun(store, root, { studyId: study.id, name: 'on-budget', valLoss: 1.2, wallTimeSec: 60, timeoutSec: 60 });
    const overBudget = createCompletedRun(store, root, { studyId: study.id, name: 'over-budget', valLoss: 0.4, wallTimeSec: 120, timeoutSec: 120 });
    const latest = createCompletedRun(store, root, { studyId: study.id, name: 'latest', valLoss: 1.9, wallTimeSec: 60, timeoutSec: 60 });

    const dry = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: true });
    assert.ok(dry.kept_checkpoints.includes(onBudget.id), 'on-budget run must win top-K');
    assert.ok(dry.pruned_checkpoints.includes(overBudget.id), 'over-budget run must not displace on-budget run');
    assert.ok(dry.kept_checkpoints.includes(latest.id));
  }

  // Part C: unknown objective kind is handled conservatively (no pruning of eligible runs)
  {
    const { root, store } = makeFixture(t);
    const study = createStudy(store, 'Unknown Objective', 'Conservative fallback');
    const s = store.study(study.id);
    s.config = {
      objective: { kind: 'future_objective' } as unknown as NonNullable<typeof s.config>['objective'],
      command_template: ['python3', 'train.py'],
      immutable_paths: [],
      mutable_paths: ['train.py'],
      immutable_digest: '0'.repeat(64),
      max_runs: 10,
      max_wall_time_sec: 60,
      max_total_wall_time_sec: 600,
      approved_at: null,
      approval_digest: null,
    };
    store.put('studies', s);

    const b0 = createCompletedRun(store, root, { studyId: study.id, name: 'base', valLoss: 2.0 });
    const s2 = store.study(study.id);
    s2.root_run_id = b0.id;
    s2.baseline_run_ids = [b0.id];
    store.put('studies', s2);

    const c1 = createCompletedRun(store, root, { studyId: study.id, name: 'c1', valLoss: 1.5 });
    const c2 = createCompletedRun(store, root, { studyId: study.id, name: 'c2', valLoss: 1.8 });

    const dry = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: true });
    assert.deepEqual(dry.pruned_checkpoints, []);
    assert.ok(dry.kept_checkpoints.includes(c1.id));
    assert.ok(dry.kept_checkpoints.includes(c2.id));
  }
});

test('P0 #3: concurrent freeze during retention rechecks pins under transaction and preserves frozen checkpoint', t => {
  const { root, store } = makeFixture(t);
  const store2 = new Store(root);
  t.after(() => { try { store2.close(); } catch { /* Ignore. */ } });

  const study = createStudy(store, 'Concurrent Freeze', 'Serialize pin check vs deletion');
  const b0 = createCompletedRun(store, root, { studyId: study.id, name: 'base', valLoss: 2.0, withCapture: true });
  const s = store.study(study.id);
  s.root_run_id = b0.id;
  s.baseline_run_ids = [b0.id];
  store.put('studies', s);

  const target = createCompletedRun(store, root, { studyId: study.id, name: 'concurrent-target', valLoss: 1.5, withCapture: true });
  const best = createCompletedRun(store, root, { studyId: study.id, name: 'best', valLoss: 0.8, withCapture: true });
  const latest = createCompletedRun(store, root, { studyId: study.id, name: 'latest', valLoss: 1.9, withCapture: true });

  const sDone = store.study(study.id);
  sDone.status = 'completed';
  store.put('studies', sDone);

  // Target is initially unpinned; right before deleting it, another connection freezes it!
  const result = applyRetentionPolicy(store, study.id, {
    keepTopK: 1,
    dryRun: false,
    hooks: {
      onBeforePrune: (runId) => {
        if (runId === target.id) {
          freezeFinalists(store2, study.id, [target.id]);
        }
      },
    },
  });

  assert.ok(!result.pruned_checkpoints.includes(target.id), 'concurrently frozen run must not be pruned');
  assert.ok(result.kept_checkpoints.includes(target.id));
  assert.ok(result.skipped_concurrent_pins.includes(target.id));
  assert.equal(verifyCheckpointRef(store, store.run(target.id).checkpoints![0]!), 'verified');
  assert.doesNotThrow(() => verifyCapture(store, store.run(target.id)));
  assert.equal(verifyCheckpointRef(store, store.run(best.id).checkpoints![0]!), 'verified');
  assert.equal(verifyCheckpointRef(store, store.run(latest.id).checkpoints![0]!), 'verified');
});

test('P0 #3: interrupted deletion journals partial outcomes and preserves all pinned references', t => {
  const { root, store } = makeFixture(t);
  const study = createStudy(store, 'Interrupted Deletion', 'Journal partial outcomes');

  const b0 = createCompletedRun(store, root, { studyId: study.id, name: 'base', valLoss: 2.0, withCapture: true });
  const s = store.study(study.id);
  s.root_run_id = b0.id;
  s.baseline_run_ids = [b0.id];
  store.put('studies', s);

  const u1 = createCompletedRun(store, root, { studyId: study.id, name: 'unpinned-1', valLoss: 1.7, withCapture: true });
  const u2 = createCompletedRun(store, root, { studyId: study.id, name: 'unpinned-2', valLoss: 1.8, withCapture: true });
  const best = createCompletedRun(store, root, { studyId: study.id, name: 'best', valLoss: 0.7, withCapture: true });
  const latest = createCompletedRun(store, root, { studyId: study.id, name: 'latest', valLoss: 1.9, withCapture: true });

  assert.throws(
    () =>
      applyRetentionPolicy(store, study.id, {
        keepTopK: 1,
        dryRun: false,
        hooks: {
          removePath: (targetPath, _kind, runId) => {
            if (runId === u2.id) {
              throw new Error('EIO: simulated interrupted deletion');
            }
            rmSync(targetPath, { recursive: true, force: true });
          },
        },
      }),
    /simulated interrupted deletion/,
  );

  // U1 was pruned and durably journaled before U2 failed.
  assert.equal(verifyCheckpointRef(store, store.run(u1.id).checkpoints![0]!), 'missing');
  assert.ok(store.run(u1.id).annotations?.retention_eviction, 'U1 eviction must be recorded');

  // U2 was not deleted and not marked evicted.
  assert.equal(verifyCheckpointRef(store, store.run(u2.id).checkpoints![0]!), 'verified');
  assert.equal(store.run(u2.id).annotations?.retention_eviction, undefined);

  // Partial outcome event is journaled in the ledger.
  const interruptedEvents = store.events({ aggregate_id: study.id, type: 'study.retention_interrupted' });
  assert.equal(interruptedEvents.length, 1);
  const payload = interruptedEvents[0]!.payload as Record<string, unknown>;
  assert.deepEqual(payload.pruned_checkpoints, [u1.id]);
  assert.equal(payload.failed_run_id, u2.id);

  // Every pinned reference and manifest still verifies.
  for (const pinnedId of [b0.id, best.id, latest.id]) {
    const pinned = store.run(pinnedId);
    assert.equal(verifyCheckpointRef(store, pinned.checkpoints![0]!), 'verified');
    assert.doesNotThrow(() => verifyCapture(store, pinned));
  }
});

test('retention protects earlier promotions and rejected comparison groups beyond one page', t => {
  const { root, store } = makeFixture(t);
  const { id: studyId } = createStudy(store, 'History', 'Recover every comparison');
  const old = createCompletedRun(store, root, { studyId, name: 'old', valLoss: 3 });
  const rejected = createCompletedRun(store, root, { studyId, name: 'rejected', valLoss: 4 });
  const best = createCompletedRun(store, root, { studyId, name: 'best', valLoss: 1 });
  store.transaction(() => {
    store.event('study.comparison_decided', studyId, { gate: { eligible: false, candidate_run_ids: [rejected.id] } });
    store.event('study.candidate_promoted', studyId, { promoted_run_id: old.id });
    for (let i = 0; i < 500; i++) store.event('study.candidate_promoted', studyId, { promoted_run_id: best.id });
  });
  assert.deepEqual(applyRetentionPolicy(store, studyId, { keepTopK: 1, dryRun: true }).pruned_checkpoints, []);
});

test('a failed worktree removal preserves the checkpoint eviction record for the same run', t => {
  const { root, store } = makeFixture(t);
  const { id: studyId } = createStudy(store, 'Partial removal', 'Journal each successful operation');
  const loser = createCompletedRun(store, root, { studyId, name: 'loser', valLoss: 3 });
  createCompletedRun(store, root, { studyId, name: 'best', valLoss: 1 });
  loser.worktree_path = '.mlstack/worktrees/loser';
  mkdirSync(join(root, loser.worktree_path), { recursive: true });
  writeFileSync(join(runDirectory(store, loser.id), 'diff.patch'), 'fixture');
  store.put('runs', loser);
  assert.throws(() => applyRetentionPolicy(store, studyId, {
    keepTopK: 1,
    hooks: { removePath(path, kind) {
      if (kind === 'checkpoint') rmSync(path, { recursive: true });
      // Simulate best-effort Git cleanup returning without removing the worktree.
    } },
  }), /could not remove worktree/);
  assert.equal(verifyCheckpointRef(store, loser.checkpoints![0]!), 'missing');
  assert.ok(existsSync(join(root, loser.worktree_path)));
  const eviction = store.run(loser.id).annotations?.retention_eviction as Record<string, unknown>;
  assert.equal(eviction.checkpoints_evicted, true);
  assert.equal(eviction.worktree_evicted, false);
});

test('P0 #3: saveCheckpoint and retention serialize placement+registration in both concurrency orderings and protect pending files', t => {
  // Ordering A: retention runs after saveCheckpoint stages its pending .tmp file, before transaction commit.
  {
    const { root, store } = makeFixture(t);
    const store2 = new Store(root);
    t.after(() => { try { store2.close(); } catch { /* Ignore. */ } });
    const study = createStudy(store, 'Save vs Retention A', 'Protect pending checkpoint file');
    const b0 = createCompletedRun(store, root, { studyId: study.id, name: 'base', valLoss: 2.0 });
    const s = store.study(study.id);
    s.root_run_id = b0.id;
    s.baseline_run_ids = [b0.id];
    store.put('studies', s);

    const target = createCompletedRun(store, root, { studyId: study.id, name: 'target', valLoss: 1.5 });
    createCompletedRun(store, root, { studyId: study.id, name: 'best', valLoss: 0.7 });
    createCompletedRun(store, root, { studyId: study.id, name: 'latest', valLoss: 1.9 });

    const newSrc = join(root, 'new-step-5.bin');
    writeFileSync(newSrc, `step-5-bytes-${'z'.repeat(1500)}`);

    let retentionRan = false;
    const savedRef = saveCheckpoint(store, target.id, 5, newSrc, {
      onAfterStage: (tmpPath) => {
        assert.ok(existsSync(tmpPath), 'pending staged file must exist before retention');
        applyRetentionPolicy(store2, study.id, { keepTopK: 1, dryRun: false });
        retentionRan = true;
        assert.ok(existsSync(tmpPath), 'retention must protect pending .tmp file');
      },
    });
    assert.equal(retentionRan, true);
    assert.equal(verifyCheckpointRef(store, savedRef), 'verified', 'checkpoint placed+registered in transaction must survive');
    assert.ok(store.run(target.id).checkpoints?.some(c => c.step === 5 && c.sha256 === savedRef.sha256));
  }

  // Ordering B: saveCheckpoint commits placement+registration before retention acquires its transaction.
  {
    const { root, store } = makeFixture(t);
    const store2 = new Store(root);
    t.after(() => { try { store2.close(); } catch { /* Ignore. */ } });
    const study = createStudy(store, 'Save vs Retention B', 'Retention observes committed checkpoint');
    const b0 = createCompletedRun(store, root, { studyId: study.id, name: 'base', valLoss: 2.0 });
    const s = store.study(study.id);
    s.root_run_id = b0.id;
    s.baseline_run_ids = [b0.id];
    store.put('studies', s);

    const target = createCompletedRun(store, root, { studyId: study.id, name: 'target', valLoss: 1.5 });
    createCompletedRun(store, root, { studyId: study.id, name: 'best', valLoss: 0.7 });
    createCompletedRun(store, root, { studyId: study.id, name: 'latest', valLoss: 1.9 });

    const newSrc = join(root, 'new-step-6.bin');
    writeFileSync(newSrc, `step-6-bytes-${'q'.repeat(1600)}`);
    let committedRefPath = '';
    const result = applyRetentionPolicy(store, study.id, {
      keepTopK: 1,
      dryRun: false,
      hooks: {
        onBeforePrune: (runId) => {
          if (runId === target.id) {
            committedRefPath = saveCheckpoint(store2, target.id, 6, newSrc).path;
          }
        },
      },
    });
    assert.ok(committedRefPath.length > 0);
    const ev = result.evicted_runs.find(e => e.run_id === target.id);
    assert.ok(ev, 'retention must record eviction for target');
    assert.ok(ev.evicted_checkpoint_paths.includes(committedRefPath), 'eviction record must include newly registered checkpoint');
    assert.equal(verifyCheckpointRef(store, store.run(target.id).checkpoints!.find(c => c.step === 6)!), 'missing');
  }
});

test('P0 #3: freezeFinalists rejects evicted checkpoints and corrupt metric evidence, while preserving non-checkpoint studies', t => {
  // Part A: eviction before freeze -> freezeFinalists rejects missing checkpoint bytes.
  {
    const { root, store } = makeFixture(t);
    const study = createStudy(store, 'Evict Before Freeze', 'Reject missing checkpoint bytes');
    const b0 = createCompletedRun(store, root, { studyId: study.id, name: 'base', valLoss: 2.0 });
    const s = store.study(study.id);
    s.root_run_id = b0.id;
    s.baseline_run_ids = [b0.id];
    store.put('studies', s);

    const evictedCandidate = createCompletedRun(store, root, { studyId: study.id, name: 'evicted', valLoss: 1.5 });
    createCompletedRun(store, root, { studyId: study.id, name: 'best', valLoss: 0.7 });
    createCompletedRun(store, root, { studyId: study.id, name: 'latest', valLoss: 1.9 });

    const ret = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: false });
    assert.deepEqual(ret.pruned_checkpoints, [evictedCandidate.id]);

    const done = store.study(study.id);
    done.status = 'completed';
    store.put('studies', done);

    assert.throws(
      () => freezeFinalists(store, study.id, [evictedCandidate.id]),
      /checkpoint is missing/,
    );
    assert.equal(store.study(study.id).finalists, undefined, 'failed freeze must not persist finalists');
  }

  // Part B: tampered or missing metric evidence is rejected in transaction.
  {
    const { root, store } = makeFixture(t);
    const study = createStudy(store, 'Corrupt Metric Freeze', 'Verify metric evidence');
    const c1 = createCompletedRun(store, root, { studyId: study.id, name: 'c1', valLoss: 0.8 });
    writeFileSync(resolve(root, c1.metrics_evidence!.artifact), '{"tampered":true}');
    const done = store.study(study.id);
    done.status = 'completed';
    store.put('studies', done);

    assert.throws(
      () => freezeFinalists(store, study.id, [c1.id]),
      /verified metric evidence/,
    );
    assert.equal(store.study(study.id).finalists, undefined);
  }

  // Part C: non-checkpoint study freezes cleanly when metric evidence is verified.
  {
    const { root, store } = makeFixture(t);
    const study = createStudy(store, 'Non-Checkpoint Study', 'Allow studies without checkpoints');
    const c1 = createCompletedRun(store, root, {
      studyId: study.id, name: 'tabular-run', valLoss: 0.5, withCheckpoint: false,
    });
    const done = store.study(study.id);
    done.status = 'completed';
    store.put('studies', done);

    const frozen = freezeFinalists(store, study.id, [c1.id]);
    assert.equal(frozen.runs.length, 1);
    assert.equal(frozen.runs[0]?.run_id, c1.id);
    assert.deepEqual(frozen.runs[0]?.checkpoints, []);
  }
});

test('P0 #3: retention scans comparison_decided and candidate_promoted events project-wide across studies', t => {
  const { root, store } = makeFixture(t);
  const studyA = createStudy(store, 'Study A', 'Source runs');
  const studyB = createStudy(store, 'Study B', 'Cross-study events');

  const baseA = createCompletedRun(store, root, { studyId: studyA.id, name: 'base-a', valLoss: 1.0 });
  const sA = store.study(studyA.id);
  sA.root_run_id = baseA.id;
  sA.baseline_run_ids = [baseA.id];
  store.put('studies', sA);

  const crossDecided = createCompletedRun(store, root, { studyId: studyA.id, name: 'cross-decided', valLoss: 2.5 });
  const crossPromoted = createCompletedRun(store, root, { studyId: studyA.id, name: 'cross-promoted', valLoss: 2.6 });
  const unpinnedA = createCompletedRun(store, root, { studyId: studyA.id, name: 'unpinned-a', valLoss: 2.7 });
  const latestA = createCompletedRun(store, root, { studyId: studyA.id, name: 'latest-a', valLoss: 2.8 });

  // Events belong to studyB's aggregate_id, referencing runs owned by studyA.
  store.event('study.comparison_decided', studyB.id, {
    gate: { eligible: false, baseline_run_ids: [crossDecided.id], candidate_run_ids: [] },
  });
  store.event('study.candidate_promoted', studyB.id, {
    previous_root_run_id: crossPromoted.id,
    promoted_run_id: baseA.id,
  });

  const applied = applyRetentionPolicy(store, studyA.id, { keepTopK: 1, dryRun: false });
  assert.deepEqual(applied.pruned_checkpoints, [unpinnedA.id]);
  assert.ok(applied.protected_runs.find(r => r.run_id === crossDecided.id)?.reasons.includes('promoted_comparison_reference'));
  assert.ok(applied.protected_runs.find(r => r.run_id === crossPromoted.id)?.reasons.includes('promoted_comparison_reference'));
  assert.equal(verifyCheckpointRef(store, store.run(crossDecided.id).checkpoints![0]!), 'verified');
  assert.equal(verifyCheckpointRef(store, store.run(crossPromoted.id).checkpoints![0]!), 'verified');
  assert.equal(verifyCheckpointRef(store, store.run(latestA.id).checkpoints![0]!), 'verified');
  assert.equal(verifyCheckpointRef(store, store.run(unpinnedA.id).checkpoints![0]!), 'missing');
});

test('P0 #3: partial recursive checkpoint deletion journals intent and reconciles per-file outcomes, annotation, bytes, and retry', t => {
  const { root, store } = makeFixture(t);
  const study = createStudy(store, 'Partial Recursive Removal', 'Reconcile per-file outcomes');

  const b0 = createCompletedRun(store, root, { studyId: study.id, name: 'base', valLoss: 2.0 });
  const s = store.study(study.id);
  s.root_run_id = b0.id;
  s.baseline_run_ids = [b0.id];
  store.put('studies', s);

  const loser = createCompletedRun(store, root, { studyId: study.id, name: 'two-ckpt-loser', valLoss: 1.8 });
  const secondSrc = join(root, 'second-ckpt.bin');
  writeFileSync(secondSrc, `second-checkpoint-${'y'.repeat(2048)}`);
  const ckpt2 = saveCheckpoint(store, loser.id, 4, secondSrc);
  rmSync(secondSrc, { force: true });
  const ckpt1 = store.run(loser.id).checkpoints!.find(c => c.step === 2)!;
  const ckpt1Bytes = statSync(resolve(root, ckpt1.path)).size;
  const ckpt2Bytes = statSync(resolve(root, ckpt2.path)).size;

  createCompletedRun(store, root, { studyId: study.id, name: 'best', valLoss: 0.7 });
  createCompletedRun(store, root, { studyId: study.id, name: 'latest', valLoss: 1.9 });

  // Simulate partial recursive deletion: remove ckpt1, leave ckpt2, then throw EIO.
  assert.throws(
    () =>
      applyRetentionPolicy(store, study.id, {
        keepTopK: 1,
        dryRun: false,
        hooks: {
          removePath: (_targetPath, kind, runId) => {
            if (kind === 'checkpoint' && runId === loser.id) {
              rmSync(resolve(root, ckpt1.path), { force: true });
              throw new Error('EIO: interrupted mid-recursive checkpoint delete');
            }
          },
        },
      }),
    /interrupted mid-recursive checkpoint delete/,
  );

  // 1. Intent event recorded both planned checkpoint files and combined bytes.
  const intentEvents = store.events({ aggregate_id: study.id, type: 'study.retention_run_intent' });
  assert.equal(intentEvents.length, 1);
  const intentPayload = intentEvents[0]!.payload as Record<string, unknown>;
  assert.equal(intentPayload.run_id, loser.id);
  assert.deepEqual((intentPayload.planned_checkpoint_paths as string[]).sort(), [ckpt1.path, ckpt2.path].sort());
  assert.equal(intentPayload.planned_checkpoint_bytes, ckpt1Bytes + ckpt2Bytes);

  // 2. Per-file filesystem state and reconciled annotation reflect exact partial outcome.
  assert.equal(verifyCheckpointRef(store, ckpt1), 'missing');
  assert.equal(verifyCheckpointRef(store, ckpt2), 'verified');
  const partialEviction = store.run(loser.id).annotations?.retention_eviction as Record<string, unknown>;
  assert.ok(partialEviction, 'partial eviction annotation must be persisted');
  assert.equal(partialEviction.checkpoints_evicted, true);
  assert.equal(partialEviction.partial_checkpoint_eviction, true);
  assert.deepEqual(partialEviction.evicted_checkpoint_paths, [ckpt1.path]);
  assert.deepEqual(partialEviction.remaining_checkpoint_paths, [ckpt2.path]);
  assert.equal(partialEviction.checkpoint_bytes, ckpt1Bytes);
  assert.equal(partialEviction.total_bytes, ckpt1Bytes);

  // 3. Interruption event includes reconciled pruned run and freed bytes.
  const interrupted = store.events({ aggregate_id: study.id, type: 'study.retention_interrupted' });
  assert.equal(interrupted.length, 1);
  const interruptedPayload = interrupted[0]!.payload as Record<string, unknown>;
  assert.deepEqual(interruptedPayload.pruned_checkpoints, [loser.id]);
  assert.equal(interruptedPayload.bytes_freed, ckpt1Bytes);
  assert.equal(interruptedPayload.failed_run_id, loser.id);

  // 4. Subsequent retention run finishes removing ckpt2 and converges the merged annotation.
  const retry = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: false });
  assert.deepEqual(retry.pruned_checkpoints, [loser.id]);
  assert.equal(retry.bytes_freed, ckpt2Bytes);
  assert.equal(verifyCheckpointRef(store, ckpt2), 'missing');
  const finalEviction = store.run(loser.id).annotations?.retention_eviction as Record<string, unknown>;
  assert.equal(finalEviction.checkpoints_evicted, true);
  assert.equal(finalEviction.partial_checkpoint_eviction, false);
  assert.deepEqual((finalEviction.evicted_checkpoint_paths as string[]).sort(), [ckpt1.path, ckpt2.path].sort());
  assert.equal(finalEviction.remaining_checkpoint_paths, undefined);
  assert.equal(finalEviction.checkpoint_bytes, ckpt1Bytes + ckpt2Bytes);
  assert.equal(finalEviction.total_bytes, ckpt1Bytes + ckpt2Bytes);
});

test('P0 #3: standalone job_kind=eval validation runs cannot enter top_k/latest_run or evict training checkpoints', t => {
  const { root, store } = makeFixture(t);
  const study = createStudy(store, 'Standalone eval retention isolation', 'eval jobs must not displace train checkpoints');
  const base = createCompletedRun(store, root, { studyId: study.id, name: 'base', valLoss: 1.0 });
  study.root_run_id = base.id;
  study.baseline_run_ids = [base.id];
  store.put('studies', study);

  const trainBest = createCompletedRun(store, root, { studyId: study.id, name: 'train-best', valLoss: 0.5, withCheckpoint: true });
  const standaloneEval = createCompletedRun(store, root, { studyId: study.id, name: 'standalone-eval', valLoss: 0.1 });
  const evalRun = store.run(standaloneEval.id);
  evalRun.spec = { ...evalRun.spec, job_kind: 'eval' };
  store.put('runs', evalRun);

  const preview = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: true });
  assert.ok(!preview.pruned_checkpoints.includes(trainBest.id), 'standalone eval must not evict best training checkpoint');
  assert.ok(preview.kept_checkpoints.includes(trainBest.id));
  assert.ok(!preview.protected_runs.some(p => p.run_id === standaloneEval.id));
});
