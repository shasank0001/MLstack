/**
 * R0 Sanitized Failure Fixtures
 *
 * Provenance:
 * - Reconstructed from December 2026 MLStack interactive (Study 4) and overnight autonomous
 *   study audits (Studies 5 & 6; Beru 11 search runs + 5 confirmations, Jarvis sink/recovery runs).
 * - Fully sanitized: zero private ledgers, zero machine-specific paths, zero external network,
 *   zero model subscriptions, and zero GPU training required.
 * - Records `currentBehavior` (pre-R1/pre-R2/pre-R4 baseline) separately from `expectedOutcome`
 *   so regression assertions stay green and tighten incrementally as each fix lands.
 */

export type R0ExpectedClassification =
  | 'valid_change'
  | 'valid_negative_result'
  | 'intentional_repeat'
  | 'broken_execution'
  | 'partial_implementation';

export interface R0FilePatch {
  /** Project-relative path inside `mutable_paths`. */
  file: string;
  /** Exact replacement transform applied to baseline content. */
  search: string;
  replace: string;
}

export interface R0ExperimentFixtureCase {
  id: string;
  source: 'beru_search' | 'beru_confirmation' | 'fresh_unseen';
  label: string;
  intended_parent: 'baseline' | 'wide2x-s1';
  purpose: 'baseline' | 'exploration' | 'confirmation' | 'replication';
  seed: number;
  /** Raw JSON proposal fields emitted by the agent (including extra/unsupported keys). */
  proposal_fields: Record<string, unknown>;
  /** Actual mutable-file edits written on disk in the scratch worktree (`null` = unchanged). */
  actual_patches: R0FilePatch[] | null;
  /** Effective command array resolved from study command_template. */
  effective_command: string[];
  /** Optional simulated observed startup parameters reported by an instrumented trainer. */
  observed_startup_params?: Record<string, string | number | boolean>;
  /** Optional simulated primary metric outcome if executed. */
  simulated_metric?: number;
  /** Documented pre-R1 baseline behavior observed before fixes. */
  current_behavior: {
    dispatched_by_legacy_loop: boolean;
    extra_keys_silently_ignored: string[];
    notes: string;
  };
  /** Expected R1+ classification and eligibility. */
  expected_outcome: {
    classification: R0ExpectedClassification;
    eligible: boolean;
    expected_issue_codes: string[];
    expected_warning_codes?: string[];
  };
}

export const R0_FIXTURE_PROVENANCE = {
  id: 'r0-dec-2026-sanitized-v1',
  derived_from: [
    'Study 4 CIFAR-10 interactive baseline (dialog expiry, refusal cooldown, device detection, wall-time limit)',
    'Study 5/6 Beru autonomous search (11 search runs: 6 baseline-equivalent, 1 partial width change, 4 valid changes; 5 confirmations)',
    'Study 5/6 Jarvis autonomous search (disabled sinks fallback, repeated event delivery, interrupted ack)',
    'Fresh unseen cases (config-only change, silently ignored parameter, non-root parent, valid negative result, queued duplicate, excess proposals)',
  ],
  requires_network: false,
  requires_gpu: false,
  requires_model_subscription: false,
} as const;

export const R0_BASELINE_TRAIN_SOURCE = [
  "import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';",
  "import { dirname } from 'node:path';",
  "const cfg = JSON.parse(readFileSync('config.json', 'utf8'));",
  'const WIDTH_MULT = 1.0;',
  'const LABEL_SMOOTHING = 0.0;',
  'const CUTOUT = 0;',
  'const SE_RATIO = 0;',
  'const DROPOUT = 0.0;',
  'const PREACT = false;',
  '// Note: trainer intentionally ignores cfg.mixup_alpha to test silently ignored parameters.',
  'const EFFECTIVE_MIXUP_ALPHA = 0.0;',
  'if (process.env.MLSTACK_STARTUP_CHECK === "1" && process.env.MLSTACK_STARTUP_REPORT_PATH) {',
  '  const report = {',
  '    schema_version: 1,',
  '    model: { arch: PREACT ? "preact_resnet" : "resnet", width_mult: WIDTH_MULT, se_ratio: SE_RATIO },',
  '    optimizer: { name: "sgd", lr: cfg.lr },',
  '    scheduler: { name: cfg.scheduler },',
  '    parameters: {',
  '      width_mult: WIDTH_MULT,',
  '      label_smoothing: LABEL_SMOOTHING,',
  '      cutout: CUTOUT,',
  '      se_ratio: SE_RATIO,',
  '      dropout: DROPOUT,',
  '      preact: PREACT,',
  '      lr: cfg.lr,',
  '      mixup_alpha: EFFECTIVE_MIXUP_ALPHA,',
  '    },',
  '  };',
  '  mkdirSync(dirname(process.env.MLSTACK_STARTUP_REPORT_PATH), { recursive: true });',
  '  writeFileSync(process.env.MLSTACK_STARTUP_REPORT_PATH, JSON.stringify(report, null, 2));',
  '  process.exit(0);',
  '}',
  'let acc = 0.72;',
  'if (WIDTH_MULT > 1.0) acc += 0.05;',
  'if (LABEL_SMOOTHING > 0 && LABEL_SMOOTHING <= 0.15) acc -= 0.01;',
  'if (LABEL_SMOOTHING > 0.2) acc -= 0.11;',
  'if (CUTOUT > 0) acc += 0.02;',
  'if (SE_RATIO > 0) acc += 0.01;',
  'if (DROPOUT > 0) acc += 0.015;',
  'if (cfg.lr !== 0.01) acc += 0.03;',
  'const outPath = process.env.MLSTACK_METRICS_JSONL_PATH || process.env.MLSTACK_METRICS_PATH;',
  'if (outPath) {',
  '  mkdirSync(dirname(outPath), { recursive: true });',
  '  if (outPath.endsWith(".jsonl")) {',
  '    writeFileSync(outPath, JSON.stringify({ name: "val_acc", value: Number(acc.toFixed(4)), step: 1 }) + "\\n");',
  '  } else {',
  '    writeFileSync(outPath, JSON.stringify({ schema_version: 1, metrics: [{ name: "val_acc", value: Number(acc.toFixed(4)), step: 1 }] }));',
  '  }',
  '}',
  '',
].join('\n');

export const R0_BASELINE_CONFIG_JSON = JSON.stringify(
  {
    lr: 0.01,
    scheduler: 'multistep',
    mixup_alpha: 0.0,
  },
  null,
  2,
) + '\n';

export const R0_IMMUTABLE_EVAL_SOURCE = '// immutable evaluator v1\nexport const EVAL_VERSION = 1;\n';

export const R0_BERU_COMMAND_TEMPLATE = [process.execPath, 'train.mjs'];

/**
 * All 11 sanitized Beru search cases matching `work/research_ml_agents/beru-checks.csv`.
 * 4 legitimate changes (including `wide2x-s1` winner with descriptive metadata),
 * 6 baseline-equivalent unchanged recipes, and 1 partial width change (`preact2x-s501`).
 */
export const R0_BERU_SEARCH_CASES: readonly R0ExperimentFixtureCase[] = [
  {
    id: 'beru-01-ls01',
    source: 'beru_search',
    label: 'ls0.1-s1',
    intended_parent: 'baseline',
    purpose: 'exploration',
    seed: 1,
    proposal_fields: { name: 'ls0.1-s1', seed: 1 },
    actual_patches: [{ file: 'train.mjs', search: 'const LABEL_SMOOTHING = 0.0;', replace: 'const LABEL_SMOOTHING = 0.1;' }],
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    simulated_metric: 0.71,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: [],
      notes: 'Valid code edit; executed as intended.',
    },
    expected_outcome: {
      classification: 'valid_change',
      eligible: true,
      expected_issue_codes: [],
    },
  },
  {
    id: 'beru-02-cosine-s101',
    source: 'beru_search',
    label: 'cosine-s101',
    intended_parent: 'baseline',
    purpose: 'exploration',
    seed: 101,
    proposal_fields: {
      name: 'cosine-s101',
      seed: 101,
      hypothesis: 'Cosine annealing should improve convergence',
      overrides: { scheduler: 'cosine' },
    },
    actual_patches: null,
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: ['hypothesis', 'overrides'],
      notes: 'Legacy loop silently stripped overrides, repeated baseline seed 101 with identical code.',
    },
    expected_outcome: {
      classification: 'broken_execution',
      eligible: false,
      expected_issue_codes: ['unsupported_execution_field', 'unchanged_from_parent', 'duplicate_of_completed_run'],
    },
  },
  {
    id: 'beru-03-wide2x-s1-winner',
    source: 'beru_search',
    label: 'wide2x-s1',
    intended_parent: 'baseline',
    purpose: 'exploration',
    seed: 1,
    proposal_fields: {
      name: 'wide2x-s1',
      seed: 1,
      hypothesis: 'Doubling channel width improves CIFAR-100 capacity',
      diff: 'train.mjs: WIDTH_MULT 1.0 -> 2.0',
    },
    actual_patches: [{ file: 'train.mjs', search: 'const WIDTH_MULT = 1.0;', replace: 'const WIDTH_MULT = 2.0;' }],
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    simulated_metric: 0.77,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: ['diff', 'hypothesis'],
      notes: 'Valid winner! Edited train.mjs on disk and included narrative hypothesis + descriptive diff summary.',
    },
    expected_outcome: {
      classification: 'valid_change',
      eligible: true,
      expected_issue_codes: [],
      expected_warning_codes: ['inline_diff_not_applied'],
    },
  },
  {
    id: 'beru-04-wide2x-cutout16',
    source: 'beru_search',
    label: 'wide2x-cutout16-s201',
    intended_parent: 'wide2x-s1',
    purpose: 'exploration',
    seed: 201,
    proposal_fields: { name: 'wide2x-cutout16-s201', seed: 201 },
    actual_patches: [{ file: 'train.mjs', search: 'const CUTOUT = 0;', replace: 'const CUTOUT = 16;' }],
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    simulated_metric: 0.79,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: [],
      notes: 'Valid edit on wide2x parent.',
    },
    expected_outcome: {
      classification: 'valid_change',
      eligible: true,
      expected_issue_codes: [],
    },
  },
  {
    id: 'beru-05-wide2x-mixup02',
    source: 'beru_search',
    label: 'wide2x-mixup02-s1',
    intended_parent: 'baseline',
    purpose: 'exploration',
    seed: 1,
    proposal_fields: {
      name: 'wide2x-mixup02-s1',
      seed: 1,
      hypothesis: 'Mixup alpha=0.2 reduces overfitting',
      changes: ['Enable mixup alpha=0.2 in train.mjs'],
      diff: '--- a/train.mjs\n+++ b/train.mjs\n@@ -1 +1 @@\n-mixup=0.0\n+mixup=0.2',
    },
    actual_patches: null,
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: ['changes', 'diff', 'hypothesis'],
      notes: 'Patch existed only in proposal JSON; no files edited on disk; ran baseline recipe at seed 1.',
    },
    expected_outcome: {
      classification: 'broken_execution',
      eligible: false,
      expected_issue_codes: ['unsupported_execution_field', 'unchanged_from_parent'],
    },
  },
  {
    id: 'beru-06-wide2x-ema999',
    source: 'beru_search',
    label: 'wide2x-ema999-s301',
    intended_parent: 'baseline',
    purpose: 'exploration',
    seed: 301,
    proposal_fields: { name: 'wide2x-ema999-s301', seed: 301 },
    actual_patches: null,
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: [],
      notes: 'Fresh seed 301 with zero file/command changes; ran baseline recipe under EMA label.',
    },
    expected_outcome: {
      classification: 'broken_execution',
      eligible: false,
      expected_issue_codes: ['unchanged_from_parent'],
    },
  },
  {
    id: 'beru-07-wide2x-se16',
    source: 'beru_search',
    label: 'wide2x-se16-s401',
    intended_parent: 'wide2x-s1',
    purpose: 'exploration',
    seed: 401,
    proposal_fields: { name: 'wide2x-se16-s401', seed: 401 },
    actual_patches: [{ file: 'train.mjs', search: 'const SE_RATIO = 0;', replace: 'const SE_RATIO = 16;' }],
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    simulated_metric: 0.78,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: [],
      notes: 'Valid SE block edit on disk.',
    },
    expected_outcome: {
      classification: 'valid_change',
      eligible: true,
      expected_issue_codes: [],
    },
  },
  {
    id: 'beru-08-preact2x-partial',
    source: 'beru_search',
    label: 'preact2x-s501',
    intended_parent: 'baseline',
    purpose: 'exploration',
    seed: 501,
    proposal_fields: {
      name: 'preact2x-s501',
      seed: 501,
      args: ['--width-mult', '2.0'],
    },
    actual_patches: [{ file: 'train.mjs', search: 'const PREACT = false;', replace: 'const PREACT = true;' }],
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    observed_startup_params: { preact: true, width_mult: 1.0 },
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: ['args'],
      notes: 'Partial edit: PreAct changed in source, but args=["--width-mult","2.0"] was silently dropped so width stayed 1.0.',
    },
    expected_outcome: {
      classification: 'partial_implementation',
      eligible: false,
      expected_issue_codes: ['unsupported_execution_field'],
    },
  },
  {
    id: 'beru-09-wide2x-cosine-s601',
    source: 'beru_search',
    label: 'wide2x-cosine-s601',
    intended_parent: 'baseline',
    purpose: 'exploration',
    seed: 601,
    proposal_fields: { name: 'wide2x-cosine-s601', seed: 601 },
    actual_patches: null,
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: [],
      notes: 'Fresh seed 601 with zero code/command changes; ran baseline recipe.',
    },
    expected_outcome: {
      classification: 'broken_execution',
      eligible: false,
      expected_issue_codes: ['unchanged_from_parent'],
    },
  },
  {
    id: 'beru-10-wide2x-wd5e4-s701',
    source: 'beru_search',
    label: 'wide2x-wd5e4-s701',
    intended_parent: 'wide2x-s1',
    purpose: 'exploration',
    seed: 701,
    proposal_fields: {
      name: 'wide2x-wd5e4-s701',
      seed: 701,
      parent: 'wide2x-s1',
      train_args: ['--weight-decay', '5e-4'],
      hypothesis: 'Lower weight decay improves wide2x generalization',
      falsification: 'Val accuracy does not beat wide2x-s1',
      expected_wall_time_sec: 320,
    },
    actual_patches: null,
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: ['expected_wall_time_sec', 'falsification', 'hypothesis', 'parent', 'train_args'],
      notes: 'Ignored parent alias and train_args; branched from baseline root with zero edits.',
    },
    expected_outcome: {
      classification: 'broken_execution',
      eligible: false,
      expected_issue_codes: ['unsupported_execution_field', 'unchanged_from_parent'],
    },
  },
  {
    id: 'beru-11-wide2x-onecycle-s801',
    source: 'beru_search',
    label: 'wide2x-onecycle-s801',
    intended_parent: 'baseline',
    purpose: 'exploration',
    seed: 801,
    proposal_fields: {
      name: 'wide2x-onecycle-s801',
      seed: 801,
      args: ['--scheduler', 'onecycle'],
    },
    actual_patches: null,
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: ['args'],
      notes: 'Ignored args; ran baseline recipe at seed 801.',
    },
    expected_outcome: {
      classification: 'broken_execution',
      eligible: false,
      expected_issue_codes: ['unsupported_execution_field', 'unchanged_from_parent'],
    },
  },
];

/** Intentional unchanged multi-seed confirmations of the winning wide2x parent. */
export const R0_INTENTIONAL_CONFIRMATION_CASES: readonly R0ExperimentFixtureCase[] = [101, 102, 103].map(seed => ({
  id: `beru-confirm-p2-s${seed}`,
  source: 'beru_confirmation' as const,
  label: `confirm-p2-s${seed}`,
  intended_parent: 'wide2x-s1' as const,
  purpose: 'confirmation' as const,
  seed,
  proposal_fields: {
    name: `confirm-p2-s${seed}`,
    purpose: 'confirmation',
    seed,
    repeat_reason: `Matched-seed confirmation (${seed}) of wide2x-s1 candidate`,
  },
  actual_patches: null,
  effective_command: R0_BERU_COMMAND_TEMPLATE,
  simulated_metric: 0.77,
  current_behavior: {
    dispatched_by_legacy_loop: true,
    extra_keys_silently_ignored: ['purpose', 'repeat_reason'],
    notes: 'Intentional unchanged repeat of winning parent on fresh confirmation seed.',
  },
  expected_outcome: {
    classification: 'intentional_repeat',
    eligible: true,
    expected_issue_codes: [],
  },
}));

/** Fresh cases unseen during design to prevent overfitting to the Beru sample. */
export const R0_FRESH_CASES: readonly R0ExperimentFixtureCase[] = [
  {
    id: 'fresh-01-config-only-change',
    source: 'fresh_unseen',
    label: 'config-lr-005-s901',
    intended_parent: 'baseline',
    purpose: 'exploration',
    seed: 901,
    proposal_fields: {
      name: 'config-lr-005-s901',
      purpose: 'exploration',
      seed: 901,
      hypothesis: 'Higher learning rate in config.json speeds convergence',
    },
    actual_patches: [{ file: 'config.json', search: '"lr": 0.01', replace: '"lr": 0.05' }],
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    simulated_metric: 0.75,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: ['purpose', 'hypothesis'],
      notes: 'Config-only change in mutable_paths (no code change) must remain eligible.',
    },
    expected_outcome: {
      classification: 'valid_change',
      eligible: true,
      expected_issue_codes: [],
    },
  },
  {
    id: 'fresh-02-silently-ignored-parameter',
    source: 'fresh_unseen',
    label: 'config-mixup-ignored-s902',
    intended_parent: 'baseline',
    purpose: 'exploration',
    seed: 902,
    proposal_fields: {
      name: 'config-mixup-ignored-s902',
      purpose: 'exploration',
      seed: 902,
      hypothesis: 'Enable mixup_alpha=0.2 in config.json',
      startup_check: {
        enabled: true,
        expected: { parameters: { mixup_alpha: 0.2 } },
      },
    },
    actual_patches: [{ file: 'config.json', search: '"mixup_alpha": 0.0', replace: '"mixup_alpha": 0.2' }],
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    observed_startup_params: { mixup_alpha: 0.0 },
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: ['purpose', 'hypothesis', 'startup_check'],
      notes: 'Config file changed on disk, so static diff passes, but trainer ignores mixup_alpha; only authorized startup check catches mismatch.',
    },
    expected_outcome: {
      classification: 'broken_execution',
      eligible: true, // Passes static preview; caught at authorized startup check before full training!
      expected_issue_codes: [],
    },
  },
  {
    id: 'fresh-03-different-non-root-parent',
    source: 'fresh_unseen',
    label: 'wide2x-dropout01-s903',
    intended_parent: 'wide2x-s1',
    purpose: 'exploration',
    seed: 903,
    proposal_fields: {
      name: 'wide2x-dropout01-s903',
      purpose: 'exploration',
      parent: 'wide2x-s1',
      seed: 903,
      hypothesis: 'Add dropout=0.1 on top of wide2x-s1 branch',
    },
    actual_patches: [{ file: 'train.mjs', search: 'const DROPOUT = 0.0;', replace: 'const DROPOUT = 0.1;' }],
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    simulated_metric: 0.785,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: ['purpose', 'parent', 'hypothesis'],
      notes: 'Branches from non-root parent wide2x-s1 via alias and diffs against wide2x-s1.',
    },
    expected_outcome: {
      classification: 'valid_change',
      eligible: true,
      expected_issue_codes: [],
    },
  },
  {
    id: 'fresh-04-valid-negative-result',
    source: 'fresh_unseen',
    label: 'ls0.3-negative-s904',
    intended_parent: 'baseline',
    purpose: 'exploration',
    seed: 904,
    proposal_fields: {
      name: 'ls0.3-negative-s904',
      purpose: 'exploration',
      seed: 904,
      hypothesis: 'Heavy label smoothing 0.3 may regularize',
    },
    actual_patches: [{ file: 'train.mjs', search: 'const LABEL_SMOOTHING = 0.0;', replace: 'const LABEL_SMOOTHING = 0.3;' }],
    effective_command: R0_BERU_COMMAND_TEMPLATE,
    simulated_metric: 0.61,
    current_behavior: {
      dispatched_by_legacy_loop: true,
      extra_keys_silently_ignored: ['purpose', 'hypothesis'],
      notes: 'Valid change that executes cleanly and degrades val_acc (0.72 -> 0.61); honest negative result, NOT broken execution.',
    },
    expected_outcome: {
      classification: 'valid_negative_result',
      eligible: true,
      expected_issue_codes: [],
    },
  },
];
