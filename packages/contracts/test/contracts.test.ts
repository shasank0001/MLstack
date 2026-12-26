import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  artifactLimits,
  externalImportToRunRecord,
  inferSplitRole,
  parseMetricsJsonl,
  resolveEvidenceProvenance,
  resolveJobKind,
  validateCheckpointRef,
  validateExternalExperimentImport,
  validateMetrics,
  validateProtocol,
  validateSpec,
  type CheckpointRef,
  type Comparison,
  type EvidenceProvenance,
  type JobKind,
  type MetricsDocument,
  type Protocol,
  type RunDiagnostics,
  type RunKind,
  type RunRecord,
  type RunSpec,
  type StudyRecord,
} from '@mlstack/contracts';
import * as statusMod from '@mlstack/contracts/status';
import * as protocolMod from '@mlstack/contracts/protocol';
import * as metricsMod from '@mlstack/contracts/metrics';
import * as evidenceMod from '@mlstack/contracts/evidence';
import * as diagnosticsMod from '@mlstack/contracts/diagnostics';
import * as experimentMod from '@mlstack/contracts/experiment';

test('subpath exports resolve cleanly and match root exports', () => {
  assert.equal(protocolMod.validateSpec, validateSpec);
  assert.equal(protocolMod.validateProtocol, validateProtocol);
  assert.equal(protocolMod.inferSplitRole, inferSplitRole);
  assert.equal(metricsMod.validateMetrics, validateMetrics);
  assert.equal(metricsMod.parseMetricsJsonl, parseMetricsJsonl);
  assert.equal(evidenceMod.artifactLimits, artifactLimits);
  assert.equal(typeof statusMod, 'object');
  assert.equal(typeof diagnosticsMod, 'object');
  assert.equal(typeof experimentMod, 'object');
  assert.deepEqual(artifactLimits, {
    files: 32,
    fileBytes: 64 * 1024 * 1024,
    totalBytes: 256 * 1024 * 1024,
  });
});

test('validateMetrics validates schema, bounds, duplicates, and optional timestamps', () => {
  const valid: MetricsDocument = validateMetrics({
    schema_version: 1,
    metrics: [
      { name: 'val_loss', value: 1.25, step: 0 },
      { name: 'val_loss', value: 0.95, step: 10, timestamp: 1700000000000 },
    ],
  });
  assert.equal(valid.schema_version, 1);
  assert.equal(valid.metrics.length, 2);
  assert.equal(valid.metrics[0]!.timestamp, undefined);
  assert.equal(valid.metrics[1]!.timestamp, 1700000000000);

  assert.throws(() => validateMetrics(null), /Metrics must be an object/);
  assert.throws(() => validateMetrics({ schema_version: 1, metrics: [], extra: true }), /Unknown metrics document field/);
  assert.throws(() => validateMetrics({ schema_version: 2, metrics: [{ name: 'a', value: 1, step: 0 }] }), /schema_version: 1/);
  assert.throws(() => validateMetrics({ schema_version: 1, metrics: [] }), /nonempty metrics array/);
  assert.throws(() => validateMetrics({ schema_version: 1, metrics: [{ name: 'a', value: 1, step: 0, extra: 1 }] }), /Unknown metric point field/);
  assert.throws(() => validateMetrics({ schema_version: 1, metrics: [{ name: '  ', value: 1, step: 0 }] }), /1–250 characters/);
  assert.throws(() => validateMetrics({ schema_version: 1, metrics: [{ name: 'a', value: Number.NaN, step: 0 }] }), /finite/);
  assert.throws(() => validateMetrics({ schema_version: 1, metrics: [{ name: 'a', value: Number.POSITIVE_INFINITY, step: 0 }] }), /finite/);
  assert.throws(() => validateMetrics({ schema_version: 1, metrics: [{ name: 'a', value: 1, step: -1 }] }), /nonnegative safe integer/);
  assert.throws(() => validateMetrics({ schema_version: 1, metrics: [{ name: 'a', value: 1, step: 1.5 }] }), /nonnegative safe integer/);
  assert.throws(() => validateMetrics({ schema_version: 1, metrics: [{ name: 'a', value: 1, step: 0, timestamp: -5 }] }), /epoch milliseconds/);
  assert.throws(
    () => validateMetrics({
      schema_version: 1,
      metrics: [
        { name: 'loss', value: 1, step: 5 },
        { name: 'loss', value: 2, step: 5 },
      ],
    }),
    /Duplicate metric\/step: loss\/5/,
  );
});

test('parseMetricsJsonl supports single-point, multi-metric, last-write-wins, and partial tail tolerance', () => {
  const raw = [
    JSON.stringify({ name: 'loss', value: 2.0, step: 1 }),
    JSON.stringify({ step: 2, metrics: { loss: 1.5, acc: 0.7 }, timestamp: 1700000001000 }),
    JSON.stringify({ name: 'loss', value: 1.4, step: 2 }),
    '',
  ].join('\n');

  const doc = parseMetricsJsonl(raw);
  assert.deepEqual(doc.metrics, [
    { name: 'loss', value: 2.0, step: 1 },
    { name: 'loss', value: 1.4, step: 2 },
    { name: 'acc', value: 0.7, step: 2, timestamp: 1700000001000 },
  ]);

  const withPartialTail = `${JSON.stringify({ name: 'loss', value: 1.1, step: 1 })}\n{"name":"loss","val`;
  assert.throws(() => parseMetricsJsonl(withPartialTail), /Invalid JSONL at line 2/);
  const tolerated = parseMetricsJsonl(withPartialTail, { toleratePartialTail: true });
  assert.deepEqual(tolerated.metrics, [{ name: 'loss', value: 1.1, step: 1 }]);

  assert.throws(() => parseMetricsJsonl('42\n'), /JSONL line 1 must be a JSON object/);
  assert.throws(() => parseMetricsJsonl('{"name":"loss","value":null,"step":1}\n'), /finite/);
  assert.throws(() => parseMetricsJsonl('   \n\n'), /nonempty metrics array/);
  assert.throws(
    () => parseMetricsJsonl('{"bad\n{"name":"loss","value":1.0,"step":1}\n', { toleratePartialTail: true }),
    /Invalid JSONL at line 1/,
  );
});

test('validateSpec constructs canonical RunSpec with stable key order and rejects invalid inputs', () => {
  const input = {
    extra_ignored: 'must-be-stripped',
    seed: 42,
    split_role: 'validation',
    split_digest: 'sha256:abc',
    eval_command: ['python3', 'eval.py'],
    parent_run_id: 'run-parent',
    baseline_run_id: 'run-base',
    source_files: ['train.py', 'lib/model.py'],
    artifacts: ['outputs/model.pt'],
    metrics_file: 'results/metrics.jsonl',
    timeout_seconds: 600,
    protocol: { evaluation: 'top1', split: 'val', dataset: 'cifar10', ignored: true },
    direction: 'minimize',
    metric: 'val_loss',
    command: ['python3', 'train.py'],
    name: 'canonical-run',
  };

  const spec: RunSpec = validateSpec(input);
  assert.equal('extra_ignored' in spec, false);
  assert.deepEqual(Object.keys(spec), [
    'name',
    'command',
    'metric',
    'direction',
    'protocol',
    'timeout_seconds',
    'metrics_file',
    'artifacts',
    'source_files',
    'baseline_run_id',
    'parent_run_id',
    'eval_command',
    'split_digest',
    'split_role',
    'seed',
  ]);
  assert.deepEqual(Object.keys(spec.protocol), ['dataset', 'split', 'evaluation']);

  // Reject path traversal, absolute paths, backslashes, .mlstack, NUL bytes, duplicates, bad bounds
  const base = {
    name: 'ok',
    command: ['python3', 'train.py'],
    metric: 'loss',
    direction: 'minimize',
    protocol: { dataset: null, split: null, evaluation: null },
    timeout_seconds: 60,
  };
  assert.throws(() => validateSpec({ ...base, command: ['python3', 'bad\0arg'] }), /NUL/);
  assert.throws(() => validateSpec({ ...base, metrics_file: '/abs/metrics.json' }), /canonical project-relative/);
  assert.throws(() => validateSpec({ ...base, metrics_file: '../escape.json' }), /canonical project-relative/);
  assert.throws(() => validateSpec({ ...base, metrics_file: '.mlstack/metrics.json' }), /outside \.mlstack/);
  assert.throws(() => validateSpec({ ...base, metrics_file: 'a\\b.json' }), /canonical project-relative/);
  assert.throws(() => validateSpec({ ...base, source_files: ['./train.py'] }), /canonical project-relative/);
  assert.throws(() => validateSpec({ ...base, artifacts: ['a.pt', 'a.pt'] }), /duplicate paths/);
  assert.throws(() => validateSpec({ ...base, timeout_seconds: 0 }), /between 1 and 604800/);
  assert.throws(() => validateSpec({ ...base, seed: 1.5 }), /integer/);
  assert.throws(() => validateSpec({ ...base, protocol: { dataset: 123, split: null, evaluation: null } }), /protocol requires/);
  assert.throws(() => validateSpec({ ...base, protocol: null }), /protocol requires/);
  assert.throws(() => validateSpec({ ...base, protocol: [] }), /protocol requires/);
  assert.throws(() => validateSpec({ ...base, eval_command: [] }), /eval_command/);
  assert.throws(() => validateSpec({ ...base, eval_command: ['python3', 'bad\0arg'] }), /NUL/);
  assert.throws(() => validateSpec({ ...base, split_role: 'train' }), /split_role/);
  assert.throws(() => validateSpec({ ...base, source_files: [] }), /source_files/);
  assert.throws(() => validateSpec({ ...base, artifacts: Array.from({ length: 33 }, (_, i) => `out_${i}.pt`) }), /at most 32/i);
  assert.throws(() => validateSpec({ ...base, baseline_run_id: '' }), /baseline_run_id/);
  assert.throws(() => validateSpec({ ...base, parent_run_id: '' }), /parent_run_id/);
  assert.throws(() => validateSpec({ ...base, split_digest: '' }), /split_digest/);
});

test('inferSplitRole classifies holdout/test vs validation splits', () => {
  assert.equal(inferSplitRole('val'), 'validation');
  assert.equal(inferSplitRole(null), 'validation');
  assert.equal(inferSplitRole('test'), 'holdout');
  assert.equal(inferSplitRole('final_holdout_v2'), 'holdout');
  assert.equal(inferSplitRole('heldout-2026'), 'holdout');
  assert.equal(inferSplitRole('val', 'test'), 'test');
  assert.equal(inferSplitRole('test', 'validation'), 'validation');
});

test('evaluation specs normalize checkpoint digests and preserve the comparison metric', () => {
  const protocol: Protocol = validateProtocol({ dataset: 'd1', split: 'val', evaluation: 'rmse' });
  const kind: RunKind = 'managed';
  const jobKind: JobKind = 'eval';
  const ckpt: CheckpointRef = { run_id: 'train-1', step: 100, path: 'checkpoints/step-100.pt', sha256: 'AB'.repeat(32) };
  const study: StudyRecord = { id: 'study-1', title: 'T', hypothesis: 'H', created_at: '2026-12-14T00:00:00.000Z' };
  const diagnostics: RunDiagnostics = {
    schema_version: 1,
    run_id: 'run-1',
    generated_at: '2026-12-14T00:00:00.000Z',
    loss_metric: 'loss',
    loss_slope_overall: -0.1,
    loss_slope_early: -0.2,
    loss_slope_late: -0.05,
    train_val_gap: 0.02,
    total_steps: 100,
    steps_per_sec: 10,
    wall_time_sec: 10,
    peak_vram_mib: 1024,
    mean_gpu_util_pct: 80,
    watchdog_trigger: null,
    flags: [],
  };
  const run: RunRecord = {
    id: 'run-1',
    study_id: study.id,
    kind,
    spec: validateSpec({
      name: 'base',
      command: ['python3', 'eval.py'],
      job_kind: jobKind,
      checkpoint_ref: ckpt,
      metric: 'val_loss',
      direction: 'minimize',
      protocol,
      timeout_seconds: 60,
    }),
    provenance: null,
    status: 'completed',
    ingestion: 'complete',
    ingestion_error: null,
    created_at: '2026-12-14T00:00:00.000Z',
    diagnostics,
  };
  const cmp: Comparison = {
    id: 'cmp-1',
    created_at: '2026-12-14T00:00:00.000Z',
    run_ids: ['run-1', 'run-2'],
    metric: 'val_loss',
    compatibility: 'comparable',
    reasons: [],
    values: [{ run_id: 'run-1', metric: 'val_loss', value: 1.0, step: 100 }],
    delta: -0.1,
    interpretation: 'ok',
  };

  assert.equal(resolveJobKind(run.spec), 'eval');
  assert.deepEqual(run.spec.checkpoint_ref, { ...ckpt, sha256: 'ab'.repeat(32) });
  assert.equal(run.spec.metric, cmp.metric);
});

test('evidence provenance classification and external experiment import validation', () => {
  assert.equal(resolveEvidenceProvenance({ kind: 'managed' }), 'managed');
  assert.equal(resolveEvidenceProvenance({ kind: 'imported' }), 'imported');
  const prov: EvidenceProvenance = resolveEvidenceProvenance({ kind: 'imported', evidence_provenance: 'reported' });
  assert.equal(prov, 'reported');
  assert.equal(resolveEvidenceProvenance({ kind: 'managed', evidence_provenance: 'reproduced' }), 'reproduced');

  const validated = validateExternalExperimentImport({
    schema_version: 1,
    name: 'paper-baseline',
    evidence_provenance: 'reported',
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar10', split: 'val', evaluation: 'top1' },
    metrics: [
      { name: 'val_acc', step: 100, value: 0.88 },
      { name: 'val_acc', step: 200, value: 0.91 },
    ],
    seed: 7,
    wall_time_sec: 42.5,
    source: { uri: 'https://example.org/paper', notes: 'Table 2' },
  });
  assert.equal(validated.evidence_provenance, 'reported');
  assert.equal(validated.metrics.length, 2);

  const { run, metrics } = externalImportToRunRecord(validated, {
    runId: 'run-ext-1',
    studyId: 'study-1',
    createdAt: '2026-12-14T00:00:00.000Z',
  });
  assert.equal(run.kind, 'imported');
  assert.equal(run.evidence_provenance, 'reported');
  assert.equal(run.summary_metrics?.primary_final, 0.91);
  assert.equal(run.summary_metrics?.primary_best, 0.91);
  assert.equal(metrics.length, 2);

  // Rejects managed provenance for external imports and unknown fields
  assert.throws(
    () => validateExternalExperimentImport({ ...validated, evidence_provenance: 'managed' }),
    /reported.*imported.*reproduced/,
  );
  assert.throws(
    () => validateExternalExperimentImport({ ...validated, unknown_field: true }),
    /Unknown external experiment import field/,
  );
});

test('job_kind and checkpoint_ref validation preserve additive RunSpec contracts', () => {
  const validCkpt = validateCheckpointRef({
    run_id: 'run-train-1',
    step: 500,
    path: '.mlstack/runs/run-train-1/checkpoints/step-500-abcdef012345.pt',
    sha256: 'a'.repeat(64),
  });
  assert.equal(validCkpt.step, 500);
  assert.throws(() => validateCheckpointRef({ ...validCkpt, step: -1 }), /nonnegative safe integer/);
  assert.throws(() => validateCheckpointRef({ ...validCkpt, sha256: 'not-hex' }), /64-character hex/);
  assert.throws(() => validateCheckpointRef({ ...validCkpt, path: '../escape.pt' }), /traversal/);

  const trainSpec = validateSpec({
    name: 'train-only',
    command: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'd', split: 'val', evaluation: 'e' },
    timeout_seconds: 60,
  });
  assert.equal(trainSpec.job_kind, undefined);
  assert.equal(resolveJobKind(trainSpec), 'train');

  const trainEvalSpec = validateSpec({
    name: 'two-phase',
    command: ['python3', 'train.py'],
    eval_command: ['python3', 'eval.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'd', split: 'val', evaluation: 'e' },
    timeout_seconds: 60,
  });
  assert.equal(resolveJobKind(trainEvalSpec), 'train_eval');

  const evalSpec = validateSpec({
    name: 'eval-ckpt',
    command: ['python3', 'eval.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'd', split: 'val', evaluation: 'e' },
    timeout_seconds: 60,
    job_kind: 'eval',
    checkpoint_ref: validCkpt,
  });
  assert.equal(evalSpec.job_kind, 'eval');
  assert.deepEqual(evalSpec.checkpoint_ref, validCkpt);
  assert.equal(resolveJobKind(evalSpec), 'eval');
  assert.throws(
    () => validateSpec({ ...evalSpec, job_kind: 'invalid' }),
    /job_kind must be train, eval, or train_eval/,
  );
});

test('validateSpec validates opt-in metrics_regex canonically while omitting it when absent', () => {
  const withoutRegex = validateSpec({
    name: 'baseline',
    command: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: null, split: null, evaluation: null },
    timeout_seconds: 60,
  });
  assert.equal('metrics_regex' in withoutRegex, false);

  const withRegex = validateSpec({
    name: 'zero-edit',
    command: ['python3', 'train.py'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'corpus-v1', split: 'val', evaluation: 'bpb' },
    timeout_seconds: 60,
    metrics_regex: {
      val_loss: 'val_loss=([0-9.eE+-]+)',
      train_loss: 'step=(?<step>\\d+)\\s+train_loss=(?<value>[0-9.eE+-]+)',
    },
  });
  assert.deepEqual(Object.keys(withRegex.metrics_regex!), ['train_loss', 'val_loss']);
  assert.throws(() => validateSpec({ ...withRegex, metrics_regex: {} }), /between 1 and 32/);
  assert.throws(() => validateSpec({ ...withRegex, metrics_regex: { val_loss: '[unclosed' } }), /Invalid regex/);
  assert.throws(() => validateSpec({ ...withRegex, metrics_regex: ['not-an-object'] }), /must be a nonempty object/);
});
