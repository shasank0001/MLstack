import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createStudy, ingest, propose, runDirectory } from '../src/core.js';
import type { RunSpec } from '../src/types.js';
import { evidenceCandidates } from '../integrations/memory/evidence.js';

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-evidence-candidates-'));
  writeFileSync(join(root, 'model.py'), '# source\n');
  const store = new Store(root);
  return {
    root,
    store,
    cleanup: () => { store.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); },
  };
}

function baseSpec(overrides: Partial<RunSpec> = {}): RunSpec {
  return {
    name: 'Test run',
    command: [process.execPath, '-e', 'console.log("ok")'],
    metric: 'accuracy',
    direction: 'maximize',
    protocol: { dataset: 'cifar10', split: 'validation', evaluation: 'accuracy' },
    source_files: ['model.py'],
    timeout_seconds: 10,
    ...overrides,
  };
}

function completedRun(
  store: Store,
  studyId: string,
  value: number,
  overrides: Partial<RunSpec> = {},
) {
  const input = baseSpec(overrides);
  const run = propose(store, studyId, input);
  run.status = 'completed';
  store.put('runs', run);
  const dir = runDirectory(store, run.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'metrics.json'),
    JSON.stringify({ schema_version: 1, metrics: [{ name: input.metric, value, step: 1 }] }),
  );
  ingest(store, run.id);
  return store.run(run.id);
}

function failedRun(store: Store, studyId: string, overrides: Partial<RunSpec> = {}) {
  const run = propose(store, studyId, baseSpec(overrides));
  run.status = 'failed';
  store.put('runs', run);
  return store.run(run.id);
}

test('extracts verified observation with hypothesis, metric, and seed', () => {
  const f = makeFixture();
  try {
    const study = createStudy(f.store, 'LR sweep', 'Lower learning rate improves validation accuracy');
    const run = completedRun(f.store, study.id, 0.87, { seed: 42, name: 'lr-0.001' });

    const candidates = evidenceCandidates(f.store, study.id);
    assert.equal(candidates.length, 1);
    const c = candidates[0]!;
    assert.equal(c.runId, run.id);
    assert.equal(c.studyId, study.id);
    assert.equal(c.outcome, 'observation');
    assert.match(c.text, /Lower learning rate improves validation accuracy/);
    assert.match(c.text, /accuracy=0\.87/);
    assert.match(c.text, /Seed: 42/);
    assert.equal(c.staleReasons.length, 0);
    assert.match(c.conditions, /dataset=cifar10/);
    assert.match(c.conditions, /seed=42/);
    assert.equal(c.digest.length, 64);
    assert.match(c.title, /LR sweep/);
  } finally { f.cleanup(); }
});

test('extracts execution failure without metric or negative inference', () => {
  const f = makeFixture();
  try {
    const study = createStudy(f.store, 'Setup test', 'Higher batch size improves throughput');
    const run = failedRun(f.store, study.id, { name: 'oom-run' });

    const candidates = evidenceCandidates(f.store, study.id);
    assert.equal(candidates.length, 1);
    const c = candidates[0]!;
    assert.equal(c.runId, run.id);
    assert.equal(c.outcome, 'failure');
    assert.match(c.text, /Execution\/setup failure/);
    assert.match(c.text, /No metric or negative inference/);
    assert.doesNotMatch(c.text, /accuracy=/);
    assert.doesNotMatch(c.text, /0\.\d+/);
  } finally { f.cleanup(); }
});

test('excludes protected holdout and test split results', () => {
  const f = makeFixture();
  try {
    const study = createStudy(f.store, 'Split test', 'Model generalizes across splits');
    completedRun(f.store, study.id, 0.91, { split_role: 'holdout', name: 'holdout-run' });
    completedRun(f.store, study.id, 0.88, { split_role: 'test', name: 'test-run' });
    completedRun(f.store, study.id, 0.85, { split_role: 'validation', name: 'val-run' });

    const candidates = evidenceCandidates(f.store, study.id);
    assert.equal(candidates.length, 1);
    assert.match(candidates[0]!.title, /val-run/);
  } finally { f.cleanup(); }
});

test('excludes imported, reported, and eval-only runs', () => {
  const f = makeFixture();
  try {
    const study = createStudy(f.store, 'Eligibility', 'Only managed validation counts');

    // Imported kind
    const imported = propose(f.store, study.id, baseSpec({ name: 'imported' }));
    imported.kind = 'imported';
    imported.status = 'completed';
    imported.ingestion = 'complete';
    f.store.put('runs', imported);

    // Reported provenance
    const reported = propose(f.store, study.id, baseSpec({ name: 'reported' }));
    reported.evidence_provenance = 'reported';
    reported.status = 'completed';
    reported.ingestion = 'complete';
    f.store.put('runs', reported);

    // Eval-only job
    completedRun(f.store, study.id, 0.77, { job_kind: 'eval', name: 'eval-only' });

    // Valid managed validation run
    completedRun(f.store, study.id, 0.82, { name: 'valid' });

    const candidates = evidenceCandidates(f.store, study.id);
    assert.equal(candidates.length, 1);
    assert.match(candidates[0]!.title, /valid/);
  } finally { f.cleanup(); }
});

test('digest is stable and independent of currently selected study', () => {
  const f = makeFixture();
  try {
    const studyA = createStudy(f.store, 'Study A', 'Hypothesis A');
    const studyB = createStudy(f.store, 'Study B', 'Hypothesis B');
    const runA = completedRun(f.store, studyA.id, 0.90, { seed: 7, name: 'run-a' });
    completedRun(f.store, studyB.id, 0.85, { seed: 8, name: 'run-b' });

    const fromA = evidenceCandidates(f.store, studyA.id);
    const fromB = evidenceCandidates(f.store, studyB.id);

    const candA_fromA = fromA.find(c => c.runId === runA.id)!;
    const candA_fromB = fromB.find(c => c.runId === runA.id)!;
    assert.equal(candA_fromA.digest, candA_fromB.digest, 'digest must not depend on selected study');
    assert.equal(candA_fromA.conditions, candA_fromB.conditions, 'conditions must not depend on selected study');
    assert.equal(candA_fromA.text, candA_fromB.text, 'text must not depend on selected study');
  } finally { f.cleanup(); }
});

test('flags dataset drift between originating and current study', () => {
  const f = makeFixture();
  try {
    const studyA = createStudy(f.store, 'Study A', 'Hypothesis A');
    const studyB = createStudy(f.store, 'Study B', 'Hypothesis B');
    completedRun(f.store, studyA.id, 0.90, {
      protocol: { dataset: 'cifar10', split: 'validation', evaluation: 'accuracy' },
      name: 'run-a',
    });
    completedRun(f.store, studyB.id, 0.85, {
      protocol: { dataset: 'cifar100', split: 'validation', evaluation: 'accuracy' },
      name: 'run-b',
    });

    const candidates = evidenceCandidates(f.store, studyB.id);
    const fromA = candidates.find(c => c.studyId === studyA.id)!;
    assert.ok(fromA.staleReasons.includes('dataset_drift'), 'should flag dataset drift');

    const fromB = candidates.find(c => c.studyId === studyB.id)!;
    assert.equal(fromB.staleReasons.length, 0, 'same-study candidate has no drift');
  } finally { f.cleanup(); }
});

test('flags protocol drift when metric or direction differs', () => {
  const f = makeFixture();
  try {
    const studyA = createStudy(f.store, 'Study A', 'Hypothesis A');
    const studyB = createStudy(f.store, 'Study B', 'Hypothesis B');
    completedRun(f.store, studyA.id, 0.90, { metric: 'accuracy', direction: 'maximize', name: 'run-a' });
    completedRun(f.store, studyB.id, 0.45, { metric: 'loss', direction: 'minimize', name: 'run-b' });

    const candidates = evidenceCandidates(f.store, studyB.id);
    const fromA = candidates.find(c => c.studyId === studyA.id)!;
    assert.ok(fromA.staleReasons.includes('protocol_drift'), 'should flag protocol drift');
  } finally { f.cleanup(); }
});

test('does not assume unknown fingerprints match', () => {
  const f = makeFixture();
  try {
    const studyA = createStudy(f.store, 'Study A', 'Hypothesis A');
    const studyB = createStudy(f.store, 'Study B', 'Hypothesis B');

    completedRun(f.store, studyA.id, 0.90, { name: 'run-a' });
    const [candidate] = evidenceCandidates(f.store, studyB.id);
    assert.ok(candidate?.staleReasons.includes('Unknown dataset'));
  } finally { f.cleanup(); }
});

test('supports older history beyond 8 runs', () => {
  const f = makeFixture();
  try {
    const study = createStudy(f.store, 'Long history', 'Many runs accumulate');
    for (let i = 0; i < 15; i++) {
      completedRun(f.store, study.id, 0.70 + i * 0.01, { name: `run-${i}`, seed: i });
    }

    const candidates = evidenceCandidates(f.store, study.id);
    assert.equal(candidates.length, 15, 'should include all 15 runs, not just the latest 8');
  } finally { f.cleanup(); }
});

test('bounds text, conditions, and title lengths', () => {
  const f = makeFixture();
  try {
    const longHypothesis = 'A'.repeat(5000);
    const study = createStudy(f.store, 'Long'.repeat(200), longHypothesis);
    completedRun(f.store, study.id, 0.90, { name: 'N'.repeat(500) });

    const candidates = evidenceCandidates(f.store, study.id);
    assert.equal(candidates.length, 1);
    const c = candidates[0]!;
    assert.ok(c.text.length <= 2000, `text length ${c.text.length} should be <= 2000`);
    assert.ok(c.conditions.length <= 500, `conditions length ${c.conditions.length} should be <= 500`);
    assert.ok(c.title.length <= 200, `title length ${c.title.length} should be <= 200`);
    assert.ok(c.staleReasons.length <= 8, 'stale reasons should be bounded');
  } finally { f.cleanup(); }
});

test('avoids sensitive paths and raw annotations in output', () => {
  const f = makeFixture();
  try {
    const study = createStudy(f.store, 'Safety', 'No sensitive data leaks');
    const secretPath = '/home/user/secret/api_key.txt';
    const run = completedRun(f.store, study.id, 0.90, {
      name: 'safe-run',
      artifacts: ['outputs/model.pt'],
    });
    // Add untrusted annotations
    run.annotations = { internal_note: `path=${secretPath}`, token: 'secret-token-123' };
    f.store.put('runs', run);

    const candidates = evidenceCandidates(f.store, study.id);
    assert.equal(candidates.length, 1);
    const c = candidates[0]!;
    const allOutput = JSON.stringify(c);
    assert.ok(!allOutput.includes(secretPath), 'must not leak sensitive paths');
    assert.ok(!allOutput.includes('secret-token-123'), 'must not leak annotation secrets');
    assert.ok(!allOutput.includes('internal_note'), 'must not leak raw annotation keys');
    assert.ok(!allOutput.includes('/home/'), 'must not leak absolute paths');
  } finally { f.cleanup(); }
});

test('returns empty array for unknown study ID', () => {
  const f = makeFixture();
  try {
    const candidates = evidenceCandidates(f.store, 'nonexistent-study-id');
    assert.deepEqual(candidates, []);
  } finally { f.cleanup(); }
});

test('returns empty array when no eligible runs exist', () => {
  const f = makeFixture();
  try {
    createStudy(f.store, 'Empty', 'No runs yet');
    const candidates = evidenceCandidates(f.store, f.store.list<{ id: string }>('studies')[0]!.id);
    assert.deepEqual(candidates, []);
  } finally { f.cleanup(); }
});

test('cross-study candidates include originating study hypothesis', () => {
  const f = makeFixture();
  try {
    const studyA = createStudy(f.store, 'Study A', 'Dropout reduces overfitting');
    const studyB = createStudy(f.store, 'Study B', 'Batch norm speeds convergence');
    completedRun(f.store, studyA.id, 0.88, {
      protocol: { dataset: 'cifar10', split: 'validation', evaluation: 'accuracy' },
      name: 'dropout-run',
    });
    completedRun(f.store, studyB.id, 0.91, {
      protocol: { dataset: 'cifar10', split: 'validation', evaluation: 'accuracy' },
      name: 'batchnorm-run',
    });

    const candidates = evidenceCandidates(f.store, studyB.id);
    const fromA = candidates.find(c => c.studyId === studyA.id)!;
    assert.match(fromA.text, /Dropout reduces overfitting/);
    assert.match(fromA.title, /Study A/);
    // Same dataset, same protocol -> no drift
    assert.equal(fromA.staleReasons.length, 0);
  } finally { f.cleanup(); }
});

test('platform drift is separate from changes to training code', () => {
  const f = makeFixture();
  try {
    const studyA = createStudy(f.store, 'Study A', 'Hypothesis A');
    const studyB = createStudy(f.store, 'Study B', 'Hypothesis B');

    // Create run in study A, then modify source to change digest for study B
    completedRun(f.store, studyA.id, 0.90, { name: 'run-a' });
    writeFileSync(join(f.root, 'model.py'), '# changed source\n');
    completedRun(f.store, studyB.id, 0.85, { name: 'run-b' });

    assert.deepEqual(evidenceCandidates(f.store, studyB.id).find(c => c.studyId === studyA.id)!.staleReasons, []);
    const run = f.store.runsForStudy(studyB.id)[0]!;
    run.provenance!.platform = 'other-platform';
    f.store.put('runs', run);
    const fromA = evidenceCandidates(f.store, studyB.id).find(c => c.studyId === studyA.id)!;
    assert.ok(
      fromA.staleReasons.includes('environment_drift'),
      `should flag environment drift, got: ${fromA.staleReasons.join(', ')}`,
    );
  } finally { f.cleanup(); }
});

test('failed runs are separated from observations in mixed history', () => {
  const f = makeFixture();
  try {
    const study = createStudy(f.store, 'Mixed', 'Some runs succeed, some fail');
    completedRun(f.store, study.id, 0.85, { name: 'success-1' });
    failedRun(f.store, study.id, { name: 'failure-1' });
    completedRun(f.store, study.id, 0.90, { name: 'success-2' });
    failedRun(f.store, study.id, { name: 'failure-2' });

    const candidates = evidenceCandidates(f.store, study.id);
    assert.equal(candidates.length, 4);
    const observations = candidates.filter(c => c.outcome === 'observation');
    const failures = candidates.filter(c => c.outcome === 'failure');
    assert.equal(observations.length, 2);
    assert.equal(failures.length, 2);
    for (const f of failures) {
      assert.match(f.text, /No metric or negative inference/);
      assert.doesNotMatch(f.text, /accuracy=0/);
    }
  } finally { f.cleanup(); }
});

test('runs without verified metric evidence are excluded from observations', () => {
  const f = makeFixture();
  try {
    const study = createStudy(f.store, 'Unverified', 'Missing evidence is not an observation');

    // Completed but no metrics file -> ingestion not_available
    const run = propose(f.store, study.id, baseSpec({ name: 'no-metrics' }));
    run.status = 'completed';
    f.store.put('runs', run);
    ingest(f.store, run.id); // will set ingestion to 'not_available'

    const candidates = evidenceCandidates(f.store, study.id);
    assert.equal(candidates.length, 0, 'completed run without verified metrics is not an observation');
  } finally { f.cleanup(); }
});

test('new studies use adopted baseline conditions and skip unverified implementations', () => {
  const f = makeFixture();
  try {
    const source = createStudy(f.store, 'Optimizer', 'Adjust batch size');
    const target = createStudy(f.store, 'Continuation', 'Continue testing');
    const run = completedRun(f.store, source.id, 0.81);
    target.root_run_id = run.id;
    f.store.put('studies', target);
    assert.deepEqual(evidenceCandidates(f.store, target.id)[0]?.staleReasons, []);
    run.spec.startup_check = { enabled: true };
    f.store.put('runs', run);
    assert.deepEqual(evidenceCandidates(f.store, target.id), []);
  } finally { f.cleanup(); }
});

test('incomplete runs and damaged adopted baselines cannot anchor research recall', () => {
  const f = makeFixture();
  try {
    const origin = createStudy(f.store, 'Reference', 'Compare measurements');
    const target = createStudy(f.store, 'Target', 'Use a compatible reference');
    const source = completedRun(f.store, origin.id, 0.9);
    const baseline = completedRun(f.store, origin.id, 0.8, { name: 'Adopted' });
    target.root_run_id = baseline.id;
    f.store.put('studies', target);
    const latest = completedRun(f.store, target.id, 0.7, {
      protocol: { dataset: 'other', split: 'validation', evaluation: 'accuracy' },
    });
    latest.metrics_evidence = undefined;
    f.store.put('runs', latest);
    const reasons = () => evidenceCandidates(f.store, target.id).find(c => c.runId === source.id)!.staleReasons;
    assert.deepEqual(reasons(), []);
    baseline.metrics_evidence!.sha256 = '0'.repeat(64);
    f.store.put('runs', baseline);
    assert.ok(reasons().includes('Unknown dataset'));
  } finally { f.cleanup(); }
});
