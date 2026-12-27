import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import {
  Store,
  applyRetentionPolicy,
  captureRunArtifacts,
  createStudy,
  evaluateTier2Watchdogs,
  freezeFinalists,
  importExternalRun,
  ingest,
  launch,
  loadPruningCurves,
  metricPoints,
  previewExperimentProposal,
  propose,
  publishToSinks,
  runDirectory,
  saveCheckpoint,
  setStudyStatus,
  verifyCheckpointRef,
  type Run,
} from '@mlstack/engine';
import { buildStudyStatePacket } from '../src/study-driver.js';
import { importMlflow, syncMlflow } from '../integrations/mlflow/index.js';
import { TrackioTelemetrySink } from '../integrations/trackio/index.js';
import { runMlctl } from '../mlctl.js';
import { commitGitFixture } from './fixtures.js';

function makeTempDir(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function seedManagedValidationRun(
  store: Store,
  root: string,
  studyId: string,
  opts: {
    name: string;
    seed: number;
    accuracy: number;
    sourceCode: string;
    checkpointBytes?: string;
    checkpointStep?: number;
    parentId?: string;
    timeoutSec?: number;
  },
): { run: Run; checkpointSha256: string | null } {
  writeFileSync(join(root, 'train.py'), opts.sourceCode);
  const proposed = propose(store, studyId, {
    name: opts.name,
    command: ['python3', 'train.py'],
    metric: 'accuracy',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
    split_digest: 'sha-val-split-v1',
    source_files: ['train.py'],
    seed: opts.seed,
    timeout_seconds: opts.timeoutSec ?? 60,
    ...(opts.parentId ? { parent_run_id: opts.parentId } : {}),
  });
  const cur = store.run(proposed.id);
  cur.status = 'completed';
  store.put('runs', cur);

  const dir = runDirectory(store, proposed.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'metrics.jsonl'),
    [
      JSON.stringify({ name: 'accuracy', step: 1, value: Math.max(0, opts.accuracy - 0.1), timestamp: 1000 }),
      JSON.stringify({ name: 'accuracy', step: 5, value: opts.accuracy, timestamp: 30000 }),
    ].join('\n') + '\n',
  );
  const ing = ingest(store, proposed.id);
  assert.equal(ing.status, 'complete');

  let checkpointSha256: string | null = null;
  if (opts.checkpointBytes !== undefined) {
    const ckptSrc = join(root, `${opts.name}.pt`);
    writeFileSync(ckptSrc, opts.checkpointBytes);
    const ref = saveCheckpoint(store, proposed.id, opts.checkpointStep ?? 5, ckptSrc);
    checkpointSha256 = ref.sha256;
  }

  return { run: store.run(proposed.id), checkpointSha256 };
}

test('R6 rehearsal: freezing finalists for external test keeps holdout labels/credentials outside project, enforces all binding refusals, and isolates aggregate import', async t => {
  const projectRoot = makeTempDir(t, 'mlstack-r6-rehearsal-project-');
  // Strictly OUTSIDE projectRoot: external evaluator vault containing holdout labels & credentials
  const externalVault = makeTempDir(t, 'mlstack-r6-external-vault-');
  assert.ok(relative(projectRoot, externalVault).startsWith('..'), 'external vault must be strictly outside project root');

  const holdoutLabelsPath = join(externalVault, 'holdout_labels.json');
  const evaluatorCredsPath = join(externalVault, 'evaluator_credentials.json');
  writeFileSync(holdoutLabelsPath, JSON.stringify({ split: 'blind-test-v1', labels: [0, 1, 1, 0, 1], secret_marker: 'DO_NOT_LEAK_LABELS' }));
  writeFileSync(evaluatorCredsPath, JSON.stringify({ evaluator_token: 'EXT_SECRET_TOKEN_999' }));

  writeFileSync(join(projectRoot, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(projectRoot, 'train.py'), '# initial\n');
  commitGitFixture(projectRoot);

  const store = new Store(projectRoot);
  t.after(() => store.close());

  const study = createStudy(store, 'R6 Protected Eval Rehearsal', 'Rehearse freeze-finalists and aggregate-only blind test import');
  const base = seedManagedValidationRun(store, projectRoot, study.id, {
    name: 'base-s1',
    seed: 1,
    accuracy: 0.72,
    sourceCode: '# base model v1\n',
    checkpointBytes: 'base-weights-v1',
    checkpointStep: 5,
  });
  const finalist = seedManagedValidationRun(store, projectRoot, study.id, {
    name: 'finalist-s1',
    seed: 1,
    accuracy: 0.84,
    sourceCode: '# finalist model v2\n',
    checkpointBytes: 'finalist-weights-step-1',
    checkpointStep: 1,
    parentId: base.run.id,
  });
  // Add higher-step checkpoint for finalist (step 5 must be selected by freeze)
  const step5File = join(projectRoot, 'finalist-step5.pt');
  writeFileSync(step5File, 'finalist-weights-step-5-best');
  const finalistStep5 = saveCheckpoint(store, finalist.run.id, 5, step5File);

  const runnerUp = seedManagedValidationRun(store, projectRoot, study.id, {
    name: 'runner-up-s1',
    seed: 1,
    accuracy: 0.78,
    sourceCode: '# runner up model\n',
    checkpointBytes: 'runner-up-weights',
    checkpointStep: 5,
    parentId: base.run.id,
  });

  const s0 = store.study(study.id);
  s0.root_run_id = base.run.id;
  s0.baseline_run_ids = [base.run.id];
  store.put('studies', s0);

  // 1. Before freeze: managed launch & proposal preview against test/holdout splits are REFUSED
  const disguisedPreview = previewExperimentProposal(store, study.id, {
    name: 'disguised-test-run',
    command: ['python3', 'train.py'],
    metric: 'accuracy',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'test', evaluation: 'top1-acc' },
    split_role: 'validation',
    timeout_seconds: 60,
  });
  assert.equal(disguisedPreview.eligible, false);
  assert.ok(disguisedPreview.errors.some(e => /Protected split/i.test(e.message)));

  const badManaged = propose(store, study.id, {
    name: 'managed-holdout',
    command: ['python3', 'train.py'],
    metric: 'accuracy',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'holdout', evaluation: 'top1-acc' },
    source_files: ['train.py'],
    timeout_seconds: 60,
  });
  const badManagedLoaded = store.run(badManaged.id);
  badManagedLoaded.approval_digest = 'dummy';
  badManagedLoaded.approved_at = new Date().toISOString();
  badManagedLoaded.status = 'approved';
  store.put('runs', badManagedLoaded);
  assert.throws(() => launch(store, badManaged.id), /Protected split|approval/i);
  // Mark it failed/cancelled so study can be completed cleanly
  const badManagedCancel = store.run(badManaged.id);
  badManagedCancel.status = 'cancelled';
  store.put('runs', badManagedCancel);

  // 2. Un-frozen study holdout import cannot bind as final_evaluation (only historical prior use)
  //    and freezing before completing the study is refused
  await assert.rejects(
    () => runMlctl(['--project', projectRoot, 'study', 'freeze-finalists', study.id, '--runs', finalist.run.id, '--json']),
    /Complete the study/,
    'freeze before study complete must fail',
  );

  const preFreezeHoldout = importExternalRun(store, study.id, {
    schema_version: 1,
    name: 'pre-freeze-holdout-peek',
    evidence_provenance: 'imported',
    metric: 'accuracy',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'legacy-holdout', evaluation: 'top1-acc' },
    split_role: 'holdout',
    metrics: [{ name: 'accuracy', step: 5, value: 0.991111 }],
  });
  assert.equal(preFreezeHoldout.final_evaluation, undefined, 'un-frozen holdout import must not carry final_evaluation binding');
  assert.equal(store.listEvalPeeks({ split_role: 'holdout' }).reduce((s, p) => s + p.peek_count, 0), 1);

  // 3. Complete study and freeze finalist via canonical mlctl CLI procedure
  const completeRes = await runMlctl(['--project', projectRoot, 'study', 'complete', study.id, '--json']);
  assert.equal(completeRes.code, 0);

  const freezeRes = await runMlctl(['--project', projectRoot, 'study', 'freeze-finalists', study.id, '--runs', finalist.run.id, '--json']);
  assert.equal(freezeRes.code, 0);
  const frozenManifest = store.study(study.id).finalists!;
  assert.ok(frozenManifest);
  assert.equal(frozenManifest.runs.length, 1);
  assert.equal(frozenManifest.runs[0]?.run_id, finalist.run.id);
  assert.equal(frozenManifest.runs[0]?.checkpoints.length, 1);
  assert.equal(frozenManifest.runs[0]?.checkpoints[0]?.sha256, finalistStep5.sha256);

  // 4. External evaluator (strictly outside projectRoot) verifies artifact hash and builds aggregate-only result.json
  const externalCkptBytes = readFileSync(resolve(projectRoot, finalistStep5.path));
  const verifiedExternalHash = createHash('sha256').update(externalCkptBytes).digest('hex');
  assert.equal(verifiedExternalHash, finalistStep5.sha256);
  const holdoutLabels = JSON.parse(readFileSync(holdoutLabelsPath, 'utf8')) as { split: string; labels: number[] };
  assert.equal(holdoutLabels.labels.length, 5);

  const validExternalResult = {
    schema_version: 1,
    name: 'blind-test-aggregate',
    evidence_provenance: 'imported' as const,
    metric: 'accuracy',
    direction: 'maximize' as const,
    protocol: { dataset: 'cifar100-v1', split: holdoutLabels.split, evaluation: 'top1-acc' },
    split_digest: 'sha-blind-test-split-v1',
    split_role: 'test' as const,
    parent_run_id: finalist.run.id,
    seed: 1,
    source_digest: frozenManifest.runs[0]!.source_digest,
    checkpoint_sha256: verifiedExternalHash,
    metrics: [{ name: 'accuracy', step: 5, value: 0.912345 }],
  };

  // 5. Verify every required refusal on post-freeze imports
  // 5a. Validation split role refused after freeze
  assert.throws(
    () => importExternalRun(store, study.id, {
      ...validExternalResult,
      protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
      split_role: 'validation',
    }),
    /After freeze only protected imports/,
  );
  // 5b. Non-finalist parent refused
  assert.throws(
    () => importExternalRun(store, study.id, {
      ...validExternalResult,
      parent_run_id: runnerUp.run.id,
      source_digest: runnerUp.run.provenance!.source_digest,
      checkpoint_sha256: runnerUp.checkpointSha256!,
    }),
    /frozen finalist/,
  );
  // 5c. Wrong dataset refused
  assert.throws(
    () => importExternalRun(store, study.id, {
      ...validExternalResult,
      protocol: { dataset: 'wrong-dataset', split: 'blind-test-v1', evaluation: 'top1-acc' },
    }),
    /dataset/,
  );
  // 5d. Wrong seed refused
  assert.throws(
    () => importExternalRun(store, study.id, { ...validExternalResult, seed: 99 }),
    /seed/,
  );
  // 5e. Wrong source_digest refused
  assert.throws(
    () => importExternalRun(store, study.id, { ...validExternalResult, source_digest: 'b'.repeat(64) }),
    /source/,
  );
  // 5f. Missing or wrong checkpoint_sha256 (e.g. step-1 hash instead of frozen step-5 hash) refused
  const { checkpoint_sha256: _omitted, ...missingCkptPayload } = validExternalResult;
  assert.throws(() => importExternalRun(store, study.id, missingCkptPayload), /checkpoint/);
  assert.throws(
    () => importExternalRun(store, study.id, { ...validExternalResult, checkpoint_sha256: finalist.checkpointSha256! }),
    /checkpoint/,
  );

  // 5g. Changed finalist checkpoint bytes on disk refused (simulate tampering, assert rejection, then restore exact bytes)
  const absFrozenCkpt = resolve(projectRoot, finalistStep5.path);
  chmodSync(absFrozenCkpt, 0o600);
  writeFileSync(absFrozenCkpt, 'tampered-bytes-after-freeze');
  chmodSync(absFrozenCkpt, 0o400);
  assert.throws(
    () => importExternalRun(store, study.id, validExternalResult),
    /checkpoint is changed on disk/,
  );
  // Restore original verified bytes so clean import rehearsal proceeds
  chmodSync(absFrozenCkpt, 0o600);
  writeFileSync(absFrozenCkpt, externalCkptBytes);
  chmodSync(absFrozenCkpt, 0o400);
  assert.equal(verifyCheckpointRef(store, finalistStep5), 'verified');

  // 6. Clean aggregate-only external import via mlctl CLI succeeds and records eval_peeks
  const aggregateResultPath = join(externalVault, 'result.json');
  writeFileSync(aggregateResultPath, JSON.stringify(validExternalResult, null, 2));
  const importRes = await runMlctl([
    '--project', projectRoot,
    'run', 'import',
    '--study', study.id,
    '--file', aggregateResultPath,
    '--json',
  ]);
  assert.equal(importRes.code, 0);
  const importedRun = (importRes.output as { run?: Run }).run ?? (importRes.output as Run);
  assert.equal(importedRun.final_evaluation?.checkpoint_sha256, finalistStep5.sha256);
  assert.equal(importedRun.final_evaluation?.source_digest, frozenManifest.runs[0]!.source_digest);

  const testPeeks = store.listEvalPeeks({ split_role: 'test' });
  assert.equal(testPeeks.length, 1);
  assert.equal(testPeeks[0]?.peek_count, 1);
  assert.ok(testPeeks[0]?.run_ids.includes(importedRun.id));

  // 7. Strict isolation checks:
  // 7a. Search packet excludes both historical holdout (0.991111) and final test (0.912345) scores/names
  const packet = buildStudyStatePacket(store, study.id);
  const serializedPacket = JSON.stringify(packet);
  assert.doesNotMatch(serializedPacket, /0\.912345|0\.991111|blind-test-aggregate|pre-freeze-holdout-peek|DO_NOT_LEAK_LABELS|EXT_SECRET_TOKEN_999/);

  // 7b. Retention (even with keepTopK=1 and higher-scoring protected imports) keeps frozen finalist checkpoint intact
  const retention = applyRetentionPolicy(store, study.id, { keepTopK: 1, dryRun: false });
  assert.ok(!retention.pruned_checkpoints.includes(finalist.run.id), 'frozen finalist checkpoint must stay pinned');
  assert.ok(retention.kept_checkpoints.includes(finalist.run.id));
  assert.equal(verifyCheckpointRef(store, finalistStep5), 'verified');

  // 7c. Early stopping peer selection excludes protected imports completely
  const { peerCurves } = loadPruningCurves(
    store,
    base.run,
    base.run.id,
    { asha_rungs: [0.25, 0.5] },
  );
  const allPeerValues = peerCurves.flat().map(p => p.value);
  assert.ok(!allPeerValues.includes(0.912345), 'blind test score must never reach early stopping peers');
  assert.ok(!allPeerValues.includes(0.991111), 'historical holdout score must never reach early stopping peers');
  // Also prove ASHA watchdog decision does not trigger with only 2 eligible peers (finalist + runnerUp) despite 2 extra protected imports
  const trigger = evaluateTier2Watchdogs({
    points: [{ name: 'accuracy', step: 5, value: 0.70, timestamp: 30000 }],
    primaryMetric: 'accuracy',
    direction: 'maximize',
    peerCurves,
    runElapsedSec: 30,
    maxWallTimeSec: 60,
    config: { asha_rungs: [0.5] },
  });
  assert.equal(trigger, null, 'protected imports must not inflate eligible ASHA peer count');

  // 7d. Verify external labels & credentials were never copied into projectRoot
  assert.equal(existsSync(join(projectRoot, 'holdout_labels.json')), false);
  assert.equal(existsSync(join(projectRoot, 'evaluator_credentials.json')), false);
});

test('P1 #8: MLflow adapter scopes duplicates by study, preserves idempotency/refresh/metadata, and enforces freeze & eval_peeks transactionally', async t => {
  const root = makeTempDir(t, 'mlstack-r6-mlflow-');
  const store = new Store(root);
  t.after(() => store.close());

  const studyA = createStudy(store, 'MLflow Study A', 'Isolate imports per study');
  const studyB = createStudy(store, 'MLflow Study B', 'Must never receive Study A record');

  const trackingUri = 'sqlite:///fake/mlflow.sqlite';
  const extRunId = 'mlflow-ext-run-1';
  const details = {
    name: 'ext-validation',
    metric: 'accuracy',
    direction: 'maximize' as const,
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
  };

  let helperCalls = 0;
  const mockFetch = async (_st: Store, req: unknown) => {
    helperCalls += 1;
    const r = req as { run_id: string };
    return {
      run_id: r.run_id,
      status: 'FINISHED',
      artifact_uri: 'file:///fake/artifacts',
      params: { lr: '0.01' },
      tags: { 'mlstack.revision_digest': 'rev-digest-001' },
      document: {
        schema_version: 1,
        metrics: [{ name: 'accuracy', step: 1, value: 0.81, timestamp: 1000 }],
      },
    };
  };

  // 1. Study-scoped deduplication: Study A and Study B get distinct runs for the same (uri, extRunId)
  const runA = await importMlflow(store, studyA.id, trackingUri, extRunId, details, { fetchRun: mockFetch });
  assert.equal(runA.study_id, studyA.id);
  assert.equal(runA.status, 'completed');
  assert.deepEqual(metricPoints(store, runA).map(p => p.value), [0.81]);

  const runB = await importMlflow(store, studyB.id, trackingUri, extRunId, details, { fetchRun: mockFetch });
  assert.equal(runB.study_id, studyB.id, 'Study B must NOT inherit Study A record');
  assert.notEqual(runB.id, runA.id);

  // 2. Concurrent idempotent repeat inside Study A commits only one run
  const extConcurrentId = 'mlflow-ext-concurrent';
  const [c1, c2] = await Promise.all([
    importMlflow(store, studyA.id, trackingUri, extConcurrentId, details, {
      fetchRun: async (st, req) => {
        await new Promise(resolve => setTimeout(resolve, 25));
        return mockFetch(st, req);
      },
    }),
    importMlflow(store, studyA.id, trackingUri, extConcurrentId, details, {
      fetchRun: async (st, req) => {
        await new Promise(resolve => setTimeout(resolve, 25));
        return mockFetch(st, req);
      },
    }),
  ]);
  assert.equal(c1.id, c2.id, 'concurrent repeat imports in same study must be idempotent');
  assert.equal(
    store.runsForStudy(studyA.id).filter(r => r.mlflow?.run_id === extConcurrentId).length,
    1,
  );

  // 3. Explicit refresh creates a new snapshot pointing to previous_snapshot_id and preserves FAILED status + revision metadata
  const refreshedA = await importMlflow(store, studyA.id, trackingUri, extRunId, details, {
    refresh: true,
    fetchRun: async () => ({
      run_id: extRunId,
      status: 'FAILED',
      artifact_uri: 'file:///fake/artifacts-v2',
      tags: { 'mlstack.revision_digest': 'rev-digest-002' },
      document: {
        schema_version: 1,
        metrics: [{ name: 'accuracy', step: 1, value: 0.85, timestamp: 2000 }],
      },
    }),
  });
  assert.notEqual(refreshedA.id, runA.id);
  assert.equal(refreshedA.status, 'failed');
  assert.equal(refreshedA.import_source?.previous_snapshot_id, runA.id);
  const importEv = store.events({ aggregate_id: refreshedA.id, type: 'run.imported', limit: 5 }).at(-1);
  assert.equal((importEv?.payload as Record<string, unknown>)?.revision_digest, 'rev-digest-002');

  // 4. Freeze during helper execution: transactional recheck rejects and cleans up staged dir
  const finalist = seedManagedValidationRun(store, root, studyA.id, {
    name: 'mlflow-finalist',
    seed: 11,
    accuracy: 0.88,
    sourceCode: '# mlflow finalist\n',
    checkpointBytes: 'mlflow-finalist-weights',
    checkpointStep: 5,
  });
  const runsBeforeRace = store.runsForStudy(studyA.id).length;
  await assert.rejects(
    () => importMlflow(store, studyA.id, trackingUri, 'mlflow-race-run', details, {
      fetchRun: async () => {
        // Freeze studyA mid-flight while MLflow helper is executing
        setStudyStatus(store, studyA.id, 'completed');
        freezeFinalists(store, studyA.id, [finalist.run.id]);
        return {
          run_id: 'mlflow-race-run',
          status: 'FINISHED',
          document: { schema_version: 1, metrics: [{ name: 'accuracy', step: 1, value: 0.9 }] },
        };
      },
    }),
    /After freeze only protected imports/,
  );
  assert.equal(store.runsForStudy(studyA.id).length, runsBeforeRace, 'aborted race import must not persist');

  // 5. Post-freeze MLflow protected import: rejected without binding, accepted with valid binding & records eval_peeks
  const callsBeforeReject = helperCalls;
  await assert.rejects(
    () => importMlflow(
      store,
      studyA.id,
      trackingUri,
      'mlflow-unbound-test',
      { ...details, protocol: { dataset: 'cifar100-v1', split: 'test', evaluation: 'top1-acc' }, split_role: 'test' },
      { fetchRun: mockFetch },
    ),
    /After freeze only protected imports/,
  );
  assert.equal(helperCalls, callsBeforeReject, 'pre-check must reject before invoking MLflow helper');

  const validFinalImport = await importMlflow(
    store,
    studyA.id,
    trackingUri,
    'mlflow-bound-test',
    {
      name: 'mlflow-final-test',
      metric: 'accuracy',
      direction: 'maximize',
      protocol: { dataset: 'cifar100-v1', split: 'blind-test', evaluation: 'top1-acc' },
      split_role: 'test',
      parent_run_id: finalist.run.id,
      seed: 11,
    },
    {
      source_digest: finalist.run.provenance!.source_digest,
      checkpoint_sha256: finalist.checkpointSha256!,
      fetchRun: mockFetch,
    },
  );
  assert.equal(validFinalImport.final_evaluation?.checkpoint_sha256, finalist.checkpointSha256);
  const peeks = store.listEvalPeeks({ split_role: 'test' });
  assert.equal(peeks.length, 1);
  assert.ok(peeks[0]?.run_ids.includes(validFinalImport.id));

  // 6. H7: Re-requesting an existing validation import as a test import (or with differing immutable metadata)
  //    MUST throw a conflict error instead of silently returning the validation run.
  await assert.rejects(
    () => importMlflow(
      store,
      studyA.id,
      trackingUri,
      extRunId,
      {
        name: 'reused-as-test',
        metric: 'accuracy',
        direction: 'maximize',
        protocol: { dataset: 'cifar100-v1', split: 'blind-test', evaluation: 'top1-acc' },
        split_role: 'test',
        parent_run_id: finalist.run.id,
        seed: 11,
      },
      {
        source_digest: finalist.run.provenance!.source_digest,
        checkpoint_sha256: finalist.checkpointSha256!,
        fetchRun: mockFetch,
      },
    ),
    /Import conflict/i,
    'validation import re-requested as test split must fail conflict check',
  );

  // 7. H7: Protected-split idempotent repeat revalidates finalist binding & frozen checkpoint integrity
  const validFinalRepeat = await importMlflow(
    store,
    studyA.id,
    trackingUri,
    'mlflow-bound-test',
    {
      name: 'mlflow-final-test',
      metric: 'accuracy',
      direction: 'maximize',
      protocol: { dataset: 'cifar100-v1', split: 'blind-test', evaluation: 'top1-acc' },
      split_role: 'test',
      parent_run_id: finalist.run.id,
      seed: 11,
    },
    {
      source_digest: finalist.run.provenance!.source_digest,
      checkpoint_sha256: finalist.checkpointSha256!,
      fetchRun: mockFetch,
    },
  );
  assert.equal(validFinalRepeat.id, validFinalImport.id);

  // Tamper the frozen finalist checkpoint on disk -> protected-split idempotent repeat MUST fail!
  const frozenCkptPath = resolve(root, store.study(studyA.id).finalists!.runs[0]!.checkpoints[0]!.path);
  const origBytes = readFileSync(frozenCkptPath);
  chmodSync(frozenCkptPath, 0o600);
  writeFileSync(frozenCkptPath, 'tampered-mlflow-ckpt');
  chmodSync(frozenCkptPath, 0o400);
  await assert.rejects(
    () => importMlflow(
      store,
      studyA.id,
      trackingUri,
      'mlflow-bound-test',
      {
        name: 'mlflow-final-test',
        metric: 'accuracy',
        direction: 'maximize',
        protocol: { dataset: 'cifar100-v1', split: 'blind-test', evaluation: 'top1-acc' },
        split_role: 'test',
        parent_run_id: finalist.run.id,
        seed: 11,
      },
      {
        source_digest: finalist.run.provenance!.source_digest,
        checkpoint_sha256: finalist.checkpointSha256!,
        fetchRun: mockFetch,
      },
    ),
    /checkpoint is changed on disk/,
  );
  chmodSync(frozenCkptPath, 0o600);
  writeFileSync(frozenCkptPath, origBytes);
  chmodSync(frozenCkptPath, 0o400);
});

test('H6: importMlflow refuses symlinked .mlstack/runs before writing snapshots or cleaning up', async t => {
  const root = makeTempDir(t, 'mlstack-h6-mlflow-symlink-');
  const outside = makeTempDir(t, 'mlstack-h6-mlflow-outside-');
  const store = new Store(root);
  t.after(() => store.close());

  const study = createStudy(store, 'MLflow Symlink Safety', 'Reject symlinked .mlstack/runs');
  const runsDir = join(store.state, 'runs');
  const outsideRuns = join(outside, 'runs-target');
  mkdirSync(outsideRuns, { recursive: true });
  if (existsSync(runsDir)) renameSync(runsDir, join(outside, 'orig-runs'));
  symlinkSync(outsideRuns, runsDir);

  let fetched = false;
  await assert.rejects(
    () => importMlflow(
      store,
      study.id,
      'sqlite:///fake/mlflow.sqlite',
      'mlflow-symlink-run',
      {
        name: 'symlink-test',
        metric: 'accuracy',
        direction: 'maximize',
        protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
      },
      {
        fetchRun: async () => {
          fetched = true;
          return {
            run_id: 'mlflow-symlink-run',
            status: 'FINISHED',
            document: { schema_version: 1, metrics: [{ name: 'accuracy', step: 1, value: 0.9 }] },
          };
        },
      },
    ),
    /must not traverse symlinks/i,
  );
  assert.equal(fetched, false, 'symlinked .mlstack/runs must be rejected before invoking MLflow helper');
  assert.deepEqual(readdirSync(outsideRuns), [], 'outside symlink target must remain untouched');
  assert.equal(store.runsForStudy(study.id).length, 0);
});

test('H6: syncMlflow and captureRunArtifacts refuse symlinked .mlstack/runs and captures without writing manifests or blobs outside project state', async t => {
  const root = makeTempDir(t, 'mlstack-h6-sync-symlink-');
  const outside = makeTempDir(t, 'mlstack-h6-sync-outside-');
  const store = new Store(root);
  t.after(() => store.close());

  const study = createStudy(store, 'MLflow Sync Symlink Safety', 'Reject symlinked .mlstack/runs before capture');
  const seeded = seedManagedValidationRun(store, root, study.id, {
    name: 'sync-symlink-run',
    seed: 7,
    accuracy: 0.88,
    sourceCode: '# sync symlink test\n',
  });

  // Clear capture so syncMlflow must enter captureRunArtifacts, then replace .mlstack/runs with a symlink outside project.
  const prepared = store.run(seeded.run.id);
  delete prepared.capture;
  prepared.capture_error = null;
  prepared.mlflow = null;
  prepared.mlflow_error = null;
  store.put('runs', prepared);

  const runsDir = join(store.state, 'runs');
  const origRunsBackup = join(outside, 'orig-runs');
  const outsideRuns = join(outside, 'runs-target');
  mkdirSync(outsideRuns, { recursive: true });
  renameSync(runsDir, origRunsBackup);
  symlinkSync(outsideRuns, runsDir);

  const synced = await syncMlflow(store, seeded.run.id);
  assert.equal(synced.mlflow, null);
  assert.match(synced.mlflow_error ?? '', /must not traverse symlinks/i);
  assert.equal(synced.capture, undefined, 'capture must not succeed through symlinked .mlstack/runs');
  assert.deepEqual(readdirSync(outsideRuns), [], 'syncMlflow must write zero files, manifests, or blobs to external target');

  assert.throws(
    () => captureRunArtifacts(store, seeded.run.id),
    /must not traverse symlinks/i,
  );
  assert.deepEqual(readdirSync(outsideRuns), [], 'captureRunArtifacts must write zero files, manifests, or blobs to external target');

  // Restore real runs dir and verify symlinked captures subdir is also rejected before writing anything.
  rmSync(runsDir);
  renameSync(origRunsBackup, runsDir);
  const runCapturesDir = join(runDirectory(store, seeded.run.id), 'captures');
  rmSync(runCapturesDir, { recursive: true, force: true });
  const outsideCaptures = join(outside, 'captures-target');
  mkdirSync(outsideCaptures, { recursive: true });
  symlinkSync(outsideCaptures, runCapturesDir);

  assert.throws(
    () => captureRunArtifacts(store, seeded.run.id, { refresh: true }),
    /must not traverse symlinks/i,
  );
  assert.deepEqual(readdirSync(outsideCaptures), [], 'symlinked captures directory must remain completely empty');

  // Restore real captures dir and verify symlinked state inputs (source/ ancestor, environment.json, fallback metrics.snapshot.json)
  // fail closed instead of copying external secrets into captures/blobs/.
  rmSync(runCapturesDir);
  const runDir = runDirectory(store, seeded.run.id);
  const secretSourceDir = join(outside, 'secret-source');
  mkdirSync(secretSourceDir, { recursive: true });
  writeFileSync(join(secretSourceDir, 'train.py'), 'SECRET_TOKEN_SHOULD_NEVER_BE_CAPTURED=1\n');
  const sourceDir = join(runDir, 'source');
  rmSync(sourceDir, { recursive: true, force: true });
  symlinkSync(secretSourceDir, sourceDir);

  assert.throws(
    () => captureRunArtifacts(store, seeded.run.id, { refresh: true }),
    /must not traverse symlinks/i,
  );
  rmSync(sourceDir);

  const secretEnv = join(outside, 'secret-env.json');
  writeFileSync(secretEnv, JSON.stringify({ secret: 'SHOULD_NOT_LEAK' }));
  const envPath = join(runDir, 'environment.json');
  rmSync(envPath, { force: true });
  symlinkSync(secretEnv, envPath);

  assert.throws(
    () => captureRunArtifacts(store, seeded.run.id, { refresh: true }),
    /must not traverse symlinks/i,
  );
  rmSync(envPath);
});

test('P1 #11: Trackio sink fails closed on corrupt complete evidence without invoking helper, while preserving metadata-only and valid publications', async t => {
  const root = makeTempDir(t, 'mlstack-r6-trackio-');
  const store = new Store(root);
  t.after(() => store.close());

  const markerFile = join(root, 'helper-invoked.json');
  const fakePython = join(root, 'fake-trackio-python.mjs');
  writeFileSync(
    fakePython,
    [
      `#!${process.execPath}`,
      `import { readFileSync, writeFileSync } from 'node:fs';`,
      `const payload = JSON.parse(readFileSync(0, 'utf8') || '{}');`,
      `writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify(payload, null, 2));`,
      `process.stdout.write(JSON.stringify({ ok: true, project: payload.project, run_id: payload.run_id, steps_logged: (payload.metrics || []).length }));`,
    ].join('\n') + '\n',
    { mode: 0o755 },
  );

  const study = createStudy(store, 'Trackio Integrity Study', 'Never publish empty series for corrupt evidence');
  const sink = new TrackioTelemetrySink({ project: 'r6-trackio', python: fakePython });

  // 1. Corrupt complete evidence -> fails BEFORE invoking helper; run.status stays completed
  const corruptRun = seedManagedValidationRun(store, root, study.id, {
    name: 'corrupt-evidence-run',
    seed: 1,
    accuracy: 0.77,
    sourceCode: '# corrupt test\n',
  });
  writeFileSync(resolve(root, corruptRun.run.metrics_evidence!.artifact), '{"corrupted":true}');

  const [corruptResult] = await publishToSinks(store, corruptRun.run.id, [sink]);
  assert.equal(corruptResult?.ok, false);
  assert.match(corruptResult?.error ?? '', /unreadable metric evidence/i);
  assert.equal(existsSync(markerFile), false, 'helper must NOT be invoked when complete metric evidence is unreadable');
  const reloadedCorrupt = store.run(corruptRun.run.id);
  assert.equal(reloadedCorrupt.status, 'completed', 'sink failure must not alter training run status');
  assert.equal(reloadedCorrupt.sink_status?.trackio?.status, 'error');

  // 2. Legitimate metadata-only publication (run.ingestion === 'not_available') succeeds and invokes helper with metrics: []
  writeFileSync(join(root, 'train.py'), '# meta-only\n');
  const metaRun = propose(store, study.id, {
    name: 'metadata-only-run',
    command: ['python3', 'train.py'],
    metric: 'accuracy',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1-acc' },
    source_files: ['train.py'],
    timeout_seconds: 60,
  });
  const m = store.run(metaRun.id);
  m.status = 'failed';
  m.ingestion = 'not_available';
  store.put('runs', m);

  const [metaResult] = await publishToSinks(store, metaRun.id, [sink]);
  assert.equal(metaResult?.ok, true, metaResult?.error ?? '');
  assert.equal(existsSync(markerFile), true, 'metadata-only publication should invoke helper');
  const metaPayload = JSON.parse(readFileSync(markerFile, 'utf8')) as { run_id: string; metrics: unknown[] };
  assert.equal(metaPayload.run_id, metaRun.id);
  assert.deepEqual(metaPayload.metrics, []);
  assert.equal(store.run(metaRun.id).sink_status?.trackio?.status, 'synced');

  // 3. Positive control: intact complete evidence invokes helper with verified metric points
  rmSync(markerFile, { force: true });
  const intactRun = seedManagedValidationRun(store, root, study.id, {
    name: 'intact-evidence-run',
    seed: 2,
    accuracy: 0.89,
    sourceCode: '# intact test\n',
  });
  const [intactResult] = await publishToSinks(store, intactRun.run.id, [sink]);
  assert.equal(intactResult?.ok, true, intactResult?.error ?? '');
  const intactPayload = JSON.parse(readFileSync(markerFile, 'utf8')) as {
    run_id: string;
    metrics: Array<{ name: string; step: number; value: number }>;
  };
  assert.equal(intactPayload.run_id, intactRun.run.id);
  assert.equal(intactPayload.metrics.length, 2);
  assert.equal(intactPayload.metrics.at(-1)?.value, 0.89);
});

for (const moveOutside of [false, true]) test(`manifest creation cannot follow a parent replaced before open (move outside: ${moveOutside})`, t => {
  const root = makeTempDir(t, 'mlstack-capture-swap-');
  const outside = makeTempDir(t, 'mlstack-capture-outside-');
  const store = new Store(root);
  t.after(() => store.close());
  const study = createStudy(store, 'Manifest creation', 'Pin the parent directory');
  const { run } = seedManagedValidationRun(store, root, study.id, {
    name: 'capture', seed: 1, accuracy: 0.8, sourceCode: '# capture test\n',
  });
  const current = store.run(run.id);
  delete current.capture;
  store.put('runs', current);
  rmSync(join(runDirectory(store, run.id), 'captures'), { recursive: true, force: true });
  const open = fs.openSync;
  let swapped = false;
  const hook = t.mock.method(fs, 'openSync', (path: string, flags: number, mode?: number) => {
    if (!swapped && String(path).endsWith('/manifest.json') && (flags & fs.constants.O_EXCL)) {
      const parent = fs.realpathSync(dirname(path));
      renameSync(parent, moveOutside ? outside : parent + '-original');
      symlinkSync(outside, parent);
      swapped = true;
    }
    return open(path, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => captureRunArtifacts(store, run.id, { refresh: true }), /symlink|changed/i);
    assert.ok(swapped);
    assert.deepEqual(readdirSync(outside), []);
    assert.equal(store.run(run.id).capture, undefined);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});
