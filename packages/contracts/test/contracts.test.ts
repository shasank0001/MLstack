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
  validateSha256SplitDigest,
  validateValidationSplitRole,
  evaluateStartupCheckReport,
  EXPERIMENT_PURPOSES,
  validateExperimentProposal,
  validateStartupCheckSpec,
  validateStudyParameterSchema,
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

test('R1 validateExperimentProposal normalizes v2 proposals, preserves prose as metadata, and rejects unsupported execution fields with corrections', () => {
  // 1. Valid winner shape (wide2x-s1): descriptive hypothesis + diff stay inert metadata, proposal remains valid with warning.
  const winnerRes = validateExperimentProposal({
    name: 'wide2x-s1',
    seed: 1,
    hypothesis: 'Double width improves accuracy',
    diff: 'WIDTH_MULT 1.0 -> 2.0',
  });
  assert.equal(winnerRes.ok, true);
  assert.equal(winnerRes.proposal?.name, 'wide2x-s1');
  assert.equal(winnerRes.proposal?.annotations?.hypothesis, 'Double width improves accuracy');
  assert.equal(winnerRes.proposal?.annotations?.diff, 'WIDTH_MULT 1.0 -> 2.0');
  assert.ok(winnerRes.warnings.some(w => w.code === 'inline_diff_not_applied'));

  // 2. Unsupported execution fields (args, train_args, overrides, changes) produce field-specific corrections.
  for (const [key, value] of [
    ['args', ['--width-mult', '2.0']],
    ['train_args', ['--wd', '5e-4']],
    ['overrides', { scheduler: 'cosine' }],
    ['changes', ['enable mixup']],
  ] as const) {
    const res = validateExperimentProposal({ name: 'bad', seed: 1, [key]: value });
    assert.equal(res.ok, false, `expected ${key} to fail validation`);
    assert.ok(res.unsupported_execution_fields.includes(key));
    assert.ok(res.errors.some(e => e.code === 'unsupported_execution_field' && e.field === key && Boolean(e.correction)));
  }

  // 3. All 7 ExperimentPurpose values validate; invalid purpose fails with actionable correction.
  for (const purpose of EXPERIMENT_PURPOSES) {
    const res = validateExperimentProposal({ name: `p-${purpose}`, purpose, seed: 1 });
    assert.equal(res.ok, true);
    assert.equal(res.proposal?.purpose, purpose);
    assert.equal(res.proposal?.proposal_version, 2);
  }
  const badPurpose = validateExperimentProposal({ name: 'x', purpose: 'random_guess', seed: 1 });
  assert.equal(badPurpose.ok, false);
  assert.ok(badPurpose.errors.some(e => e.field === 'purpose' && Boolean(e.correction)));

  // 4. Parent alias resolves into parent_ref with advisory warning; conflicting parent + parent_run_id fails.
  const aliasRes = validateExperimentProposal({ name: 'child', parent: 'wide2x-s1', seed: 7 });
  assert.equal(aliasRes.ok, true);
  assert.equal(aliasRes.proposal?.parent_ref, 'wide2x-s1');
  assert.ok(aliasRes.warnings.some(w => w.code === 'parent_alias_used'));

  const conflictRes = validateExperimentProposal({ name: 'child', parent: 'wide2x-s1', parent_run_id: 'run-other', seed: 7 });
  assert.equal(conflictRes.ok, false);

  // 5. Declared parameter_schema validation catches undeclared parameters and out-of-range values.
  const schema = validateStudyParameterSchema({
    lr: { type: 'number', min: 1e-5, max: 1.0, flag: '--lr' },
    scheduler: { type: 'string', enum: ['cosine', 'multistep'], flag: '--scheduler' },
  });
  assert.equal(validateExperimentProposal({ name: 'ok-p', parameters: { lr: 0.05, scheduler: 'cosine' } }, { parameterSchema: schema }).ok, true);
  const undeclared = validateExperimentProposal({ name: 'bad-p', parameters: { mixup_alpha: 0.2 } }, { parameterSchema: schema });
  assert.equal(undeclared.ok, false);
  assert.ok(undeclared.errors.some(e => e.code === 'undeclared_parameter' && e.field === 'parameters.mixup_alpha'));
  const outOfRange = validateExperimentProposal({ name: 'bad-r', parameters: { lr: 10.0 } }, { parameterSchema: schema });
  assert.equal(outOfRange.ok, false);
  assert.ok(outOfRange.errors.some(e => e.code === 'invalid_parameter_value' && e.field === 'parameters.lr'));

  // 6. StartupCheckSpec validation and report evaluation distinguish verified, mismatch, and unverified cleanly.
  const sc = validateStartupCheckSpec({
    enabled: true,
    timeout_seconds: 20,
    expected: { model: { arch: 'preact_resnet', width_mult: 2.0 }, optimizer: 'sgd', parameters: { mixup_alpha: 0.2 } },
  });
  assert.equal(sc.enabled, true);

  const verified = evaluateStartupCheckReport(
    { model: { arch: 'preact_resnet', width_mult: 2.0 }, optimizer: { name: 'sgd' }, scheduler: { name: 'cosine' }, parameters: { mixup_alpha: 0.2 } },
    sc.expected,
  );
  assert.equal(verified.status, 'verified');
  assert.equal(verified.mismatches.length, 0);

  const mismatch = evaluateStartupCheckReport(
    { model: { arch: 'preact_resnet', width_mult: 1.0 }, optimizer: { name: 'sgd' }, scheduler: { name: 'cosine' }, parameters: { mixup_alpha: 0.0 } },
    sc.expected,
  );
  assert.equal(mismatch.status, 'mismatch');
  assert.equal(mismatch.mismatches.length, 2);
  assert.ok(mismatch.mismatches.some(m => m.field === 'model.width_mult'));
  assert.ok(mismatch.mismatches.some(m => m.field === 'parameters.mixup_alpha'));

  const unverified = evaluateStartupCheckReport(null, sc.expected);
  assert.equal(unverified.status, 'unverified');
  assert.ok(unverified.unverified_fields.includes('parameters.mixup_alpha'));
});

test('R6 validateSha256SplitDigest and validateValidationSplitRole validate strict study split metadata without breaking legacy RunSpec', () => {
  const bareSha = '0123456789abcdef'.repeat(4);
  const prefixedSha = `sha256:${bareSha}`;

  // Accepts canonical lowercase 64-hex and sha256:-prefixed 64-hex identically without mutation.
  assert.equal(validateSha256SplitDigest(bareSha), bareSha);
  assert.equal(validateSha256SplitDigest(prefixedSha), prefixedSha);

  // Rejects non-SHA-256 values, wrong lengths, uppercase hex, whitespace, and non-strings.
  for (const bad of [
    '',
    ' ',
    'abc123',
    'sha256:val-v1',
    'sha256:abc',
    'a'.repeat(63),
    'a'.repeat(65),
    'g'.repeat(64),
    'A'.repeat(64),
    `sha256:${'A'.repeat(64)}`,
    `SHA256:${bareSha}`,
    ` ${bareSha}`,
    `${bareSha}\n`,
    null,
    123,
    {},
  ]) {
    assert.throws(() => validateSha256SplitDigest(bad), /SHA-256/i, `expected ${JSON.stringify(bad)} to be rejected`);
  }

  // Validation split_role accepts explicit "validation" with benign or omitted protocol.
  assert.equal(validateValidationSplitRole('validation'), 'validation');
  assert.equal(validateValidationSplitRole('validation', { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1' }), 'validation');
  assert.equal(validateValidationSplitRole('validation', { dataset: 'cifar100-v1', split: null, evaluation: 'top1' }), 'validation');

  // Rejects protected roles, unknown roles, non-strings, and disguised protected protocol.split names.
  for (const badRole of ['test', 'holdout', 'train', 'VALIDATION', ' validation ', '', null, 42]) {
    assert.throws(() => validateValidationSplitRole(badRole), /validation/i, `expected role ${JSON.stringify(badRole)} to be rejected`);
  }
  for (const protectedSplit of ['test', 'holdout', 'heldout', 'final', 'cifar100_test', 'final-eval']) {
    assert.throws(
      () => validateValidationSplitRole('validation', { dataset: 'cifar100-v1', split: protectedSplit, evaluation: 'top1' }),
      /protected/i,
      `expected protected protocol.split "${protectedSplit}" to be rejected`,
    );
  }

  // Legacy RunSpec and ExperimentProposal contracts still accept non-64-hex split_digest values.
  const legacySpec = validateSpec({
    name: 'legacy-run',
    command: ['python3', 'train.py'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
    split_digest: 'sha256:legacy-val-v1',
    split_role: 'validation',
    timeout_seconds: 60,
  });
  assert.equal(legacySpec.split_digest, 'sha256:legacy-val-v1');
  assert.equal(legacySpec.split_role, 'validation');

  const legacyProposal = validateExperimentProposal({
    name: 'legacy-prop',
    split_digest: 'sha256:legacy-val-v1',
    split_role: 'validation',
  });
  assert.equal(legacyProposal.ok, true);
  assert.equal(legacyProposal.proposal?.split_digest, 'sha256:legacy-val-v1');
});
