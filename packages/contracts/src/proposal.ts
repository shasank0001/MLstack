import type { JobKind } from './status.js';
import type { OptimizationDirection, Protocol, SplitRole, CheckpointRef } from './protocol.js';

export type ExperimentPurpose =
  | 'baseline'
  | 'exploration'
  | 'repair'
  | 'replication'
  | 'confirmation'
  | 'ablation'
  | 'eval';

export const EXPERIMENT_PURPOSES: readonly ExperimentPurpose[] = [
  'baseline',
  'exploration',
  'repair',
  'replication',
  'confirmation',
  'ablation',
  'eval',
] as const;

export const REPEAT_PERMITTED_PURPOSES: ReadonlySet<ExperimentPurpose> = new Set([
  'baseline',
  'replication',
  'confirmation',
  'eval',
]);

export type ProposalPrimitive = string | number | boolean;

export interface StudyParameterSpec {
  type: 'number' | 'integer' | 'boolean' | 'string';
  min?: number;
  max?: number;
  enum?: ProposalPrimitive[];
  /** Optional CLI flag token (e.g. '--lr') appended safely when rendering effective command. */
  flag?: string;
  /** Optional project-relative config file path inside mutable_paths. */
  config_file?: string;
  /** Optional key inside config_file. */
  config_key?: string;
  description?: string;
}

export type StudyParameterSchema = Record<string, StudyParameterSpec>;

export interface StartupCheckExpectations {
  model?: string | Record<string, ProposalPrimitive>;
  optimizer?: string | Record<string, ProposalPrimitive>;
  scheduler?: string | Record<string, ProposalPrimitive>;
  parameters?: Record<string, ProposalPrimitive>;
}

export interface StartupCheckSpec {
  enabled: boolean;
  command?: string[];
  timeout_seconds?: number;
  expected?: StartupCheckExpectations;
  stop_on_mismatch?: boolean;
}

export interface StartupCheckMismatch {
  field: string;
  expected: unknown;
  observed: unknown;
  message: string;
}

export interface StartupCheckObserved {
  model?: string | Record<string, unknown> | null;
  optimizer?: string | Record<string, unknown> | null;
  scheduler?: string | Record<string, unknown> | null;
  parameters?: Record<string, unknown> | null;
  batch_loss?: number | null;
  grad_norm?: number | null;
  estimated_vram_mib?: number | null;
}

export interface StartupCheckReport {
  schema_version: 1;
  status: 'verified' | 'mismatch' | 'unverified' | 'error';
  checked_at: string;
  observed?: StartupCheckObserved;
  mismatches: StartupCheckMismatch[];
  unverified_fields: string[];
  error?: string | null;
}

export type ProposalIssueCode =
  | 'invalid_proposal_shape'
  | 'invalid_field_type'
  | 'unsupported_execution_field'
  | 'unknown_field'
  | 'undeclared_parameter'
  | 'invalid_parameter_value'
  | 'invalid_mutable_edit_path'
  | 'parent_alias_used'
  | 'inline_diff_not_applied'
  | 'unresolved_parent'
  | 'unchanged_from_parent'
  | 'duplicate_of_queued_run'
  | 'duplicate_of_completed_run'
  | 'missing_repeat_reason'
  | 'mutable_edit_mismatch'
  | 'invalid_startup_check'
  | 'command_template_mismatch'
  | 'budget_or_slot_unavailable';

export interface ProposalIssue {
  code: ProposalIssueCode;
  field?: string;
  severity: 'error' | 'warning';
  message: string;
  correction?: string;
}

export interface ExperimentProposal {
  proposal_version: 1 | 2;
  name?: string;
  purpose?: ExperimentPurpose;
  /** Exact run ID or alias (`best`, `best_verified`, `root`, `baseline`, `latest`, or run name) before resolution. */
  parent_ref?: string;
  parent_run_id?: string;
  baseline_run_id?: string;
  seed?: number;
  parameters?: Record<string, ProposalPrimitive>;
  mutable_edits?: string[];
  repeat_reason?: string;
  annotations?: Record<string, unknown>;
  startup_check?: StartupCheckSpec;
  command?: string[];
  eval_command?: string[];
  metric?: string;
  direction?: OptimizationDirection;
  protocol?: Protocol;
  timeout_seconds?: number;
  metrics_file?: string;
  metrics_regex?: Record<string, string>;
  source_files?: string[];
  artifacts?: string[];
  split_digest?: string;
  split_role?: SplitRole;
  job_kind?: JobKind;
  checkpoint_ref?: CheckpointRef;
}

export interface ProposalValidationOptions {
  /** Optional study parameter schema to validate `parameters` keys, types, and ranges. */
  parameterSchema?: StudyParameterSchema | null;
  /** Optional study mutable paths to validate declared `mutable_edits`. */
  mutablePaths?: readonly string[];
  /** Require `name` to be present and non-empty. */
  requireName?: boolean;
}

export interface ProposalValidationResult {
  ok: boolean;
  proposal: ExperimentProposal | null;
  errors: ProposalIssue[];
  warnings: ProposalIssue[];
  unsupported_execution_fields: string[];
  hoisted_annotation_fields: string[];
}

export const CANONICAL_PROPOSAL_FIELDS: ReadonlySet<string> = new Set([
  'proposal_version',
  'name',
  'purpose',
  'parent_ref',
  'parent_run_id',
  'baseline_run_id',
  'seed',
  'parameters',
  'mutable_edits',
  'repeat_reason',
  'annotations',
  'startup_check',
  'command',
  'eval_command',
  'metric',
  'direction',
  'protocol',
  'timeout_seconds',
  'metrics_file',
  'metrics_regex',
  'source_files',
  'artifacts',
  'split_digest',
  'split_role',
  'job_kind',
  'checkpoint_ref',
]);

/** Pure prose metadata keys preserved in `annotations` and never executed. */
export const PROSE_ANNOTATION_FIELDS: ReadonlySet<string> = new Set([
  'hypothesis',
  'rationale',
  'notes',
  'summary',
  'description',
  'falsification',
  'expected_wall_time_sec',
  'expected_outcome',
  'tags',
  'title',
  'category',
]);

/**
 * Unsupported execution fields frequently invented by agents expecting MLStack to forward
 * CLI args, apply inline patches, or override config/env implicitly. Always rejected with
 * actionable field-specific corrections.
 */
export const UNSUPPORTED_EXECUTION_FIELDS: ReadonlyMap<string, string> = new Map([
  ['args', 'Unsupported execution field "args" is not forwarded to command_template. Edit files in mutable_paths directly or pass declared "parameters" configured in the study parameter_schema.'],
  ['train_args', 'Unsupported execution field "train_args" is not forwarded to command_template. Edit files in mutable_paths directly or pass declared "parameters" configured in the study parameter_schema.'],
  ['cli_args', 'Unsupported execution field "cli_args" is not forwarded to command_template. Edit files in mutable_paths directly or pass declared "parameters" configured in the study parameter_schema.'],
  ['extra_args', 'Unsupported execution field "extra_args" is not forwarded to command_template. Edit files in mutable_paths directly or pass declared "parameters" configured in the study parameter_schema.'],
  ['eval_args', 'Unsupported execution field "eval_args" is not forwarded to eval_command_template.'],
  ['command_args', 'Unsupported execution field "command_args" is not forwarded to command_template. Edit files in mutable_paths directly or pass declared "parameters".'],
  ['flags', 'Unsupported execution field "flags" is not forwarded to command_template. Edit files in mutable_paths directly or use declared "parameters".'],
  ['overrides', 'Unsupported execution field "overrides" is ignored by the runner. Edit config/code files in mutable_paths directly or use declared "parameters".'],
  ['params', 'Unsupported execution field "params" is ignored by the runner. Use the canonical "parameters" field for study-declared parameters, or edit mutable_paths directly.'],
  ['hyperparams', 'Unsupported execution field "hyperparams" is ignored by the runner. Use the canonical "parameters" field or edit mutable_paths directly.'],
  ['hparams', 'Unsupported execution field "hparams" is ignored by the runner. Use the canonical "parameters" field or edit mutable_paths directly.'],
  ['config_overrides', 'Unsupported execution field "config_overrides" is ignored by the runner. Edit config files in mutable_paths directly or use declared "parameters".'],
  ['changes', 'Inline "changes" is never applied automatically. Edit files in mutable_paths directly in the workspace before proposing, and optionally list edited paths in "mutable_edits".'],
  ['patch', 'Inline "patch" is never applied automatically. Edit files in mutable_paths directly in the workspace before proposing.'],
  ['patches', 'Inline "patches" is never applied automatically. Edit files in mutable_paths directly in the workspace before proposing.'],
  ['edits', 'Inline "edits" is never applied automatically. Edit files in mutable_paths directly in the workspace before proposing, and optionally list edited paths in "mutable_edits".'],
  ['files', 'Inline "files" is never written automatically. Edit files in mutable_paths directly in the workspace before proposing.'],
  ['script', 'Inline "script" is never executed. Keep execution bound to the approved command_template and edit mutable_paths directly.'],
  ['code', 'Inline "code" is never executed. Edit files in mutable_paths directly in the workspace before proposing.'],
  ['env', 'Arbitrary environment overrides ("env") are not supported in proposals.'],
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isCanonicalRelativePath(file: string): boolean {
  if (!file || file.includes('\0') || file.startsWith('/') || file.includes('\\')) return false;
  const parts = file.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) return false;
  if (parts[0] === '.mlstack') return false;
  return true;
}

function isPrimitive(value: unknown): value is ProposalPrimitive {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function validateExpectationValue(value: unknown, field: string): string | Record<string, ProposalPrimitive> {
  if (typeof value === 'string') {
    if (!value.trim()) throw new Error(`${field} must be a nonempty string or primitive map`);
    return value.trim();
  }
  if (!isPlainObject(value)) {
    throw new Error(`${field} must be a string or plain object of primitive values`);
  }
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > 64) {
    throw new Error(`${field} object must contain between 1 and 64 entries`);
  }
  const out: Record<string, ProposalPrimitive> = {};
  for (const [k, v] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (!k.trim()) throw new Error(`${field} keys must be nonempty`);
    if (!isPrimitive(v)) throw new Error(`${field}.${k} must be a finite number, string, or boolean`);
    out[k.trim()] = v;
  }
  return out;
}

export function validateStartupCheckSpec(value: unknown): StartupCheckSpec {
  if (!isPlainObject(value)) {
    throw new Error('startup_check must be an object');
  }
  const allowed = new Set(['enabled', 'command', 'timeout_seconds', 'expected', 'stop_on_mismatch']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`Unknown startup_check field: ${key}`);
  }
  if (typeof value.enabled !== 'boolean') {
    throw new Error('startup_check.enabled must be a boolean');
  }
  let command: string[] | undefined;
  if (value.command !== undefined) {
    if (
      !Array.isArray(value.command) ||
      value.command.length === 0 ||
      value.command.some(x => typeof x !== 'string' || !x || x.includes('\0'))
    ) {
      throw new Error('startup_check.command must be a nonempty array of strings without NUL characters');
    }
    command = [...value.command];
  }
  let timeout_seconds: number | undefined;
  if (value.timeout_seconds !== undefined) {
    if (
      typeof value.timeout_seconds !== 'number' ||
      !Number.isInteger(value.timeout_seconds) ||
      value.timeout_seconds < 1 ||
      value.timeout_seconds > 300
    ) {
      throw new Error('startup_check.timeout_seconds must be an integer between 1 and 300');
    }
    timeout_seconds = value.timeout_seconds;
  }
  let stop_on_mismatch: boolean | undefined;
  if (value.stop_on_mismatch !== undefined) {
    if (typeof value.stop_on_mismatch !== 'boolean') {
      throw new Error('startup_check.stop_on_mismatch must be a boolean');
    }
    stop_on_mismatch = value.stop_on_mismatch;
  }
  let expected: StartupCheckExpectations | undefined;
  if (value.expected !== undefined) {
    if (!isPlainObject(value.expected)) {
      throw new Error('startup_check.expected must be an object');
    }
    const expAllowed = new Set(['model', 'optimizer', 'scheduler', 'parameters']);
    for (const key of Object.keys(value.expected)) {
      if (!expAllowed.has(key)) throw new Error(`Unknown startup_check.expected field: ${key}`);
    }
    expected = {};
    if (value.expected.model !== undefined) {
      expected.model = validateExpectationValue(value.expected.model, 'startup_check.expected.model');
    }
    if (value.expected.optimizer !== undefined) {
      expected.optimizer = validateExpectationValue(value.expected.optimizer, 'startup_check.expected.optimizer');
    }
    if (value.expected.scheduler !== undefined) {
      expected.scheduler = validateExpectationValue(value.expected.scheduler, 'startup_check.expected.scheduler');
    }
    if (value.expected.parameters !== undefined) {
      if (!isPlainObject(value.expected.parameters)) {
        throw new Error('startup_check.expected.parameters must be a plain object of primitive values');
      }
      const params: Record<string, ProposalPrimitive> = {};
      for (const [k, v] of Object.entries(value.expected.parameters).sort(([a], [b]) => a.localeCompare(b))) {
        if (!k.trim()) throw new Error('startup_check.expected.parameters keys must be nonempty');
        if (!isPrimitive(v)) {
          throw new Error(`startup_check.expected.parameters.${k} must be a finite number, string, or boolean`);
        }
        params[k.trim()] = v;
      }
      expected.parameters = params;
    }
  }
  return {
    enabled: value.enabled,
    ...(command ? { command } : {}),
    ...(timeout_seconds !== undefined ? { timeout_seconds } : {}),
    ...(expected && Object.keys(expected).length > 0 ? { expected } : {}),
    ...(stop_on_mismatch !== undefined ? { stop_on_mismatch } : {}),
  };
}

export function validateStudyParameterSchema(raw: unknown): StudyParameterSchema {
  if (!isPlainObject(raw)) {
    throw new Error('parameter_schema must be a plain object mapping parameter names to specs');
  }
  const allowedSpecKeys = new Set(['type', 'min', 'max', 'enum', 'flag', 'config_file', 'config_key', 'description']);
  const out: StudyParameterSchema = {};
  for (const [name, specRaw] of Object.entries(raw).sort(([a], [b]) => a.localeCompare(b))) {
    const cleanName = name.trim();
    if (!cleanName || !/^[a-zA-Z0-9._-]+$/.test(cleanName)) {
      throw new Error(`Invalid parameter_schema key: ${name}`);
    }
    if (!isPlainObject(specRaw)) {
      throw new Error(`parameter_schema["${cleanName}"] must be an object`);
    }
    for (const k of Object.keys(specRaw)) {
      if (!allowedSpecKeys.has(k)) {
        throw new Error(`Unknown parameter_schema["${cleanName}"] field: ${k}`);
      }
    }
    const type = specRaw.type;
    if (type !== 'number' && type !== 'integer' && type !== 'boolean' && type !== 'string') {
      throw new Error(`parameter_schema["${cleanName}"].type must be number, integer, boolean, or string`);
    }
    const spec: StudyParameterSpec = { type };
    if (specRaw.min !== undefined) {
      if (typeof specRaw.min !== 'number' || !Number.isFinite(specRaw.min)) {
        throw new Error(`parameter_schema["${cleanName}"].min must be a finite number`);
      }
      spec.min = specRaw.min;
    }
    if (specRaw.max !== undefined) {
      if (typeof specRaw.max !== 'number' || !Number.isFinite(specRaw.max)) {
        throw new Error(`parameter_schema["${cleanName}"].max must be a finite number`);
      }
      spec.max = specRaw.max;
    }
    if (spec.min !== undefined && spec.max !== undefined && spec.min > spec.max) {
      throw new Error(`parameter_schema["${cleanName}"].min cannot exceed max`);
    }
    if (specRaw.enum !== undefined) {
      if (!Array.isArray(specRaw.enum) || specRaw.enum.length === 0 || !specRaw.enum.every(isPrimitive)) {
        throw new Error(`parameter_schema["${cleanName}"].enum must be a nonempty array of primitives`);
      }
      spec.enum = [...specRaw.enum];
    }
    if (specRaw.flag !== undefined) {
      if (
        typeof specRaw.flag !== 'string' ||
        !/^--?[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(specRaw.flag)
      ) {
        throw new Error(`parameter_schema["${cleanName}"].flag must be a safe CLI flag token like "--lr"`);
      }
      spec.flag = specRaw.flag;
    }
    if (specRaw.config_file !== undefined) {
      if (typeof specRaw.config_file !== 'string' || !isCanonicalRelativePath(specRaw.config_file)) {
        throw new Error(`parameter_schema["${cleanName}"].config_file must be a canonical relative path outside .mlstack`);
      }
      spec.config_file = specRaw.config_file;
    }
    if (specRaw.config_key !== undefined) {
      if (typeof specRaw.config_key !== 'string' || !specRaw.config_key.trim()) {
        throw new Error(`parameter_schema["${cleanName}"].config_key must be a nonempty string`);
      }
      spec.config_key = specRaw.config_key.trim();
    }
    if (specRaw.description !== undefined) {
      if (typeof specRaw.description !== 'string') {
        throw new Error(`parameter_schema["${cleanName}"].description must be a string`);
      }
      spec.description = specRaw.description;
    }
    out[cleanName] = spec;
  }
  return out;
}

function valuesMatch(expected: unknown, observed: unknown): boolean {
  if (typeof expected === 'number' && typeof observed === 'number') {
    if (Object.is(expected, observed)) return true;
    return Math.abs(expected - observed) <= 1e-9 * Math.max(1, Math.abs(expected), Math.abs(observed));
  }
  return expected === observed;
}

/**
 * Pure comparator for an authorized startup-check report against declared expectations.
 * Stops on observable mismatches and explicitly marks missing/unreported fields as unverified.
 */
export function evaluateStartupCheckReport(
  rawObserved: unknown,
  expected: StartupCheckExpectations | undefined,
  checkedAt = new Date().toISOString(),
): StartupCheckReport {
  if (!isPlainObject(rawObserved)) {
    const missing: string[] = [];
    if (expected?.model !== undefined) missing.push('model');
    if (expected?.optimizer !== undefined) missing.push('optimizer');
    if (expected?.scheduler !== undefined) missing.push('scheduler');
    if (expected?.parameters) {
      for (const k of Object.keys(expected.parameters).sort()) missing.push(`parameters.${k}`);
    }
    if (missing.length === 0) missing.push('model', 'optimizer', 'scheduler');
    return {
      schema_version: 1,
      status: 'unverified',
      checked_at: checkedAt,
      mismatches: [],
      unverified_fields: missing,
      error: null,
    };
  }

  const observed: StartupCheckObserved = {
    ...(rawObserved.model !== undefined ? { model: rawObserved.model as StartupCheckObserved['model'] } : {}),
    ...(rawObserved.optimizer !== undefined ? { optimizer: rawObserved.optimizer as StartupCheckObserved['optimizer'] } : {}),
    ...(rawObserved.scheduler !== undefined ? { scheduler: rawObserved.scheduler as StartupCheckObserved['scheduler'] } : {}),
    ...(isPlainObject(rawObserved.parameters) ? { parameters: rawObserved.parameters } : {}),
    ...(typeof rawObserved.batch_loss === 'number' && Number.isFinite(rawObserved.batch_loss) ? { batch_loss: rawObserved.batch_loss } : {}),
    ...(typeof rawObserved.grad_norm === 'number' && Number.isFinite(rawObserved.grad_norm) ? { grad_norm: rawObserved.grad_norm } : {}),
    ...(typeof rawObserved.estimated_vram_mib === 'number' && Number.isFinite(rawObserved.estimated_vram_mib) ? { estimated_vram_mib: rawObserved.estimated_vram_mib } : {}),
  };

  const mismatches: StartupCheckMismatch[] = [];
  const unverified_fields: string[] = [];

  const checkSection = (sectionName: 'model' | 'optimizer' | 'scheduler', expVal: string | Record<string, ProposalPrimitive> | undefined) => {
    const obsVal = observed[sectionName];
    if (expVal === undefined) {
      if (obsVal === undefined || obsVal === null) unverified_fields.push(sectionName);
      return;
    }
    if (obsVal === undefined || obsVal === null) {
      unverified_fields.push(sectionName);
      return;
    }
    if (typeof expVal === 'string') {
      const obsStr = typeof obsVal === 'string'
        ? obsVal
        : isPlainObject(obsVal) && typeof obsVal.name === 'string'
          ? obsVal.name
          : isPlainObject(obsVal) && typeof obsVal.arch === 'string'
            ? obsVal.arch
            : null;
      if (obsStr === null) {
        unverified_fields.push(sectionName);
      } else if (obsStr !== expVal) {
        mismatches.push({
          field: sectionName,
          expected: expVal,
          observed: obsStr,
          message: `Startup check mismatch for ${sectionName}: expected ${JSON.stringify(expVal)}, observed ${JSON.stringify(obsStr)}.`,
        });
      }
      return;
    }
    if (!isPlainObject(obsVal)) {
      mismatches.push({
        field: sectionName,
        expected: expVal,
        observed: obsVal,
        message: `Startup check mismatch for ${sectionName}: expected object properties, observed ${JSON.stringify(obsVal)}.`,
      });
      return;
    }
    for (const [k, v] of Object.entries(expVal)) {
      const obsField = obsVal[k];
      if (obsField === undefined || obsField === null) {
        unverified_fields.push(`${sectionName}.${k}`);
      } else if (!valuesMatch(v, obsField)) {
        mismatches.push({
          field: `${sectionName}.${k}`,
          expected: v,
          observed: obsField,
          message: `Startup check mismatch for ${sectionName}.${k}: expected ${JSON.stringify(v)}, observed ${JSON.stringify(obsField)}.`,
        });
      }
    }
  };

  checkSection('model', expected?.model);
  checkSection('optimizer', expected?.optimizer);
  checkSection('scheduler', expected?.scheduler);

  if (expected?.parameters) {
    const obsParams = observed.parameters;
    for (const [k, v] of Object.entries(expected.parameters)) {
      const obsVal = obsParams?.[k];
      if (obsVal === undefined || obsVal === null) {
        unverified_fields.push(`parameters.${k}`);
      } else if (!valuesMatch(v, obsVal)) {
        mismatches.push({
          field: `parameters.${k}`,
          expected: v,
          observed: obsVal,
          message: `Startup check mismatch for parameters.${k}: expected ${JSON.stringify(v)}, observed ${JSON.stringify(obsVal)}.`,
        });
      }
    }
  }

  const status: StartupCheckReport['status'] =
    mismatches.length > 0
      ? 'mismatch'
      : unverified_fields.length > 0
        ? 'unverified'
        : 'verified';

  return {
    schema_version: 1,
    status,
    checked_at: checkedAt,
    observed,
    mismatches,
    unverified_fields,
    error: null,
  };
}

/**
 * Lightweight structural check used when parsing agent output blocks.
 * Accepts any JSON object containing at least a valid `name` or integer `seed` (or `purpose`)
 * so that unsupported execution fields are preserved for actionable validation errors instead
 * of failing with an opaque JSON block parse error.
 */
export function isProposalCandidateObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  const { name, seed, purpose } = value;
  if (name !== undefined && (typeof name !== 'string' || !name.trim())) return false;
  if (seed !== undefined && (typeof seed !== 'number' || !Number.isSafeInteger(seed))) return false;
  if (purpose !== undefined && typeof purpose !== 'string') return false;
  return name !== undefined || seed !== undefined || purpose !== undefined;
}

/**
 * Single canonical proposal validator shared across adapters, CLI, MCP, Autonomy, Engine, and Daemon.
 * - Normalizes v1/v2 proposals with purpose, parent/parent_run_id, seed, parameters, mutable_edits, annotations.
 * - Preserves prose fields as inert `annotations` metadata without executing inline patches or unknown args.
 * - Returns actionable field-specific corrections for unsupported execution fields and unknown keys.
 */
export function validateExperimentProposal(
  raw: unknown,
  options: ProposalValidationOptions = {},
): ProposalValidationResult {
  const errors: ProposalIssue[] = [];
  const warnings: ProposalIssue[] = [];
  const unsupported_execution_fields: string[] = [];
  const hoisted_annotation_fields: string[] = [];

  if (!isPlainObject(raw)) {
    errors.push({
      code: 'invalid_proposal_shape',
      severity: 'error',
      message: 'Experiment proposal must be a JSON object.',
      correction: 'Provide a JSON object with canonical fields such as { "name": "...", "purpose": "exploration", "seed": 1 }.',
    });
    return {
      ok: false,
      proposal: null,
      errors,
      warnings,
      unsupported_execution_fields,
      hoisted_annotation_fields,
    };
  }

  const annotations: Record<string, unknown> = {};
  if (raw.annotations !== undefined) {
    if (!isPlainObject(raw.annotations)) {
      errors.push({
        code: 'invalid_field_type',
        field: 'annotations',
        severity: 'error',
        message: 'annotations must be a plain object when provided.',
        correction: 'Pass narrative metadata as an object under "annotations", e.g. { "annotations": { "hypothesis": "..." } }.',
      });
    } else {
      Object.assign(annotations, raw.annotations);
    }
  }

  // Classify every top-level key deterministically.
  for (const key of Object.keys(raw).sort()) {
    if (CANONICAL_PROPOSAL_FIELDS.has(key)) continue;

    if (key === 'parent') {
      const parentVal = raw.parent;
      if (typeof parentVal !== 'string' || !parentVal.trim()) {
        errors.push({
          code: 'invalid_field_type',
          field: 'parent',
          severity: 'error',
          message: 'parent alias must be a nonempty string.',
          correction: 'Use "parent_run_id": "<exact_run_id>" (or a nonempty alias such as "best" or a run name).',
        });
      } else {
        warnings.push({
          code: 'parent_alias_used',
          field: 'parent',
          severity: 'warning',
          message: `Parent alias "${parentVal.trim()}" will be resolved to an immutable parent_run_id before review.`,
          correction: 'Prefer passing the immutable "parent_run_id" directly when known.',
        });
      }
      continue;
    }

    if (key === 'diff') {
      annotations.diff = raw.diff;
      hoisted_annotation_fields.push('diff');
      warnings.push({
        code: 'inline_diff_not_applied',
        field: 'diff',
        severity: 'warning',
        message: 'Field "diff" is kept as descriptive metadata only and is never applied to worktree files.',
        correction: 'Edit files in mutable_paths directly in the workspace; move narrative descriptions into "annotations".',
      });
      continue;
    }

    if (PROSE_ANNOTATION_FIELDS.has(key)) {
      annotations[key] = raw[key];
      hoisted_annotation_fields.push(key);
      continue;
    }

    const unsupportedCorrection = UNSUPPORTED_EXECUTION_FIELDS.get(key);
    if (unsupportedCorrection) {
      unsupported_execution_fields.push(key);
      errors.push({
        code: 'unsupported_execution_field',
        field: key,
        severity: 'error',
        message: `Unsupported execution field "${key}" is ignored by MLStack execution.`,
        correction: unsupportedCorrection,
      });
      continue;
    }

    errors.push({
      code: 'unknown_field',
      field: key,
      severity: 'error',
      message: `Unknown proposal field "${key}" cannot affect execution.`,
      correction: `Remove "${key}", move descriptive notes under "annotations.${key}", or use declared "parameters" / edits in mutable_paths.`,
    });
  }

  let proposal_version: 1 | 2 = 1;
  if (raw.proposal_version !== undefined) {
    if (raw.proposal_version !== 1 && raw.proposal_version !== 2) {
      errors.push({
        code: 'invalid_field_type',
        field: 'proposal_version',
        severity: 'error',
        message: 'proposal_version must be 1 or 2.',
        correction: 'Set "proposal_version": 2 for versioned proposals or omit for legacy v1 compatibility.',
      });
    } else {
      proposal_version = raw.proposal_version;
    }
  } else if (
    raw.purpose !== undefined ||
    raw.parameters !== undefined ||
    raw.mutable_edits !== undefined ||
    raw.repeat_reason !== undefined ||
    raw.annotations !== undefined ||
    raw.startup_check !== undefined
  ) {
    proposal_version = 2;
  }

  let name: string | undefined;
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string' || !raw.name.trim()) {
      errors.push({
        code: 'invalid_field_type',
        field: 'name',
        severity: 'error',
        message: 'name must be a nonempty string.',
        correction: 'Provide a descriptive non-empty string for "name".',
      });
    } else {
      name = raw.name.trim();
    }
  } else if (options.requireName) {
    errors.push({
      code: 'invalid_field_type',
      field: 'name',
      severity: 'error',
      message: 'name is required.',
      correction: 'Provide a descriptive non-empty string for "name".',
    });
  }

  let purpose: ExperimentPurpose | undefined;
  if (raw.purpose !== undefined) {
    if (typeof raw.purpose !== 'string' || !(EXPERIMENT_PURPOSES as readonly string[]).includes(raw.purpose)) {
      errors.push({
        code: 'invalid_field_type',
        field: 'purpose',
        severity: 'error',
        message: `Invalid purpose "${String(raw.purpose)}".`,
        correction: `Set "purpose" to one of: ${EXPERIMENT_PURPOSES.join(', ')}.`,
      });
    } else {
      purpose = raw.purpose as ExperimentPurpose;
    }
  } else if (raw.job_kind === 'eval') {
    purpose = 'eval';
  }

  let parent_run_id: string | undefined;
  if (raw.parent_run_id !== undefined) {
    if (typeof raw.parent_run_id !== 'string' || !raw.parent_run_id.trim()) {
      errors.push({
        code: 'invalid_field_type',
        field: 'parent_run_id',
        severity: 'error',
        message: 'parent_run_id must be a nonempty string.',
      });
    } else {
      parent_run_id = raw.parent_run_id.trim();
    }
  }

  let parent_ref: string | undefined;
  if (raw.parent_ref !== undefined) {
    if (typeof raw.parent_ref !== 'string' || !raw.parent_ref.trim()) {
      errors.push({
        code: 'invalid_field_type',
        field: 'parent_ref',
        severity: 'error',
        message: 'parent_ref must be a nonempty string.',
      });
    } else {
      parent_ref = raw.parent_ref.trim();
    }
  }
  if (typeof raw.parent === 'string' && raw.parent.trim()) {
    const alias = raw.parent.trim();
    if (parent_run_id && parent_run_id !== alias) {
      errors.push({
        code: 'invalid_field_type',
        field: 'parent',
        severity: 'error',
        message: `Conflicting parent ("${alias}") and parent_run_id ("${parent_run_id}").`,
        correction: 'Specify only the exact immutable "parent_run_id".',
      });
    } else if (!parent_ref) {
      parent_ref = alias;
    }
  }
  if (!parent_ref && parent_run_id) {
    parent_ref = parent_run_id;
  }

  let baseline_run_id: string | undefined;
  if (raw.baseline_run_id !== undefined) {
    if (typeof raw.baseline_run_id !== 'string' || !raw.baseline_run_id.trim()) {
      errors.push({
        code: 'invalid_field_type',
        field: 'baseline_run_id',
        severity: 'error',
        message: 'baseline_run_id must be a nonempty string.',
      });
    } else {
      baseline_run_id = raw.baseline_run_id.trim();
    }
  }

  let seed: number | undefined;
  if (raw.seed !== undefined) {
    if (typeof raw.seed !== 'number' || !Number.isSafeInteger(raw.seed)) {
      errors.push({
        code: 'invalid_field_type',
        field: 'seed',
        severity: 'error',
        message: 'seed must be a safe integer.',
        correction: 'Provide an integer seed such as 1 or 101.',
      });
    } else {
      seed = raw.seed;
    }
  }

  let repeat_reason: string | undefined;
  if (raw.repeat_reason !== undefined) {
    if (typeof raw.repeat_reason !== 'string' || !raw.repeat_reason.trim()) {
      errors.push({
        code: 'invalid_field_type',
        field: 'repeat_reason',
        severity: 'error',
        message: 'repeat_reason must be a nonempty string when provided.',
      });
    } else {
      repeat_reason = raw.repeat_reason.trim();
    }
  }

  let parameters: Record<string, ProposalPrimitive> | undefined;
  if (raw.parameters !== undefined) {
    if (!isPlainObject(raw.parameters)) {
      errors.push({
        code: 'invalid_field_type',
        field: 'parameters',
        severity: 'error',
        message: 'parameters must be a plain object mapping parameter names to primitive values.',
        correction: 'Pass declared parameter overrides as { "parameters": { "lr": 0.05 } }.',
      });
    } else {
      const schema = options.parameterSchema ?? null;
      const cleanParams: Record<string, ProposalPrimitive> = {};
      for (const [k, v] of Object.entries(raw.parameters).sort(([a], [b]) => a.localeCompare(b))) {
        const cleanKey = k.trim();
        if (!cleanKey) {
          errors.push({
            code: 'invalid_parameter_value',
            field: 'parameters',
            severity: 'error',
            message: 'Parameter names must be nonempty strings.',
          });
          continue;
        }
        if (!isPrimitive(v)) {
          errors.push({
            code: 'invalid_parameter_value',
            field: `parameters.${cleanKey}`,
            severity: 'error',
            message: `Parameter "${cleanKey}" must be a finite number, string, or boolean.`,
          });
          continue;
        }
        if (schema) {
          const spec = schema[cleanKey];
          if (!spec) {
            const declaredKeys = Object.keys(schema);
            errors.push({
              code: 'undeclared_parameter',
              field: `parameters.${cleanKey}`,
              severity: 'error',
              message: `Parameter "${cleanKey}" is not declared in study parameter_schema.`,
              correction: declaredKeys.length > 0
                ? `Use one of the declared parameters [${declaredKeys.join(', ')}] or edit files in mutable_paths directly.`
                : 'This study declares no parameter_schema; edit files in mutable_paths directly.',
            });
            continue;
          }
          if (spec.type === 'integer' && (typeof v !== 'number' || !Number.isInteger(v))) {
            errors.push({
              code: 'invalid_parameter_value',
              field: `parameters.${cleanKey}`,
              severity: 'error',
              message: `Parameter "${cleanKey}" must be an integer.`,
            });
            continue;
          }
          if (spec.type === 'number' && typeof v !== 'number') {
            errors.push({
              code: 'invalid_parameter_value',
              field: `parameters.${cleanKey}`,
              severity: 'error',
              message: `Parameter "${cleanKey}" must be a finite number.`,
            });
            continue;
          }
          if (spec.type === 'boolean' && typeof v !== 'boolean') {
            errors.push({
              code: 'invalid_parameter_value',
              field: `parameters.${cleanKey}`,
              severity: 'error',
              message: `Parameter "${cleanKey}" must be a boolean.`,
            });
            continue;
          }
          if (spec.type === 'string' && typeof v !== 'string') {
            errors.push({
              code: 'invalid_parameter_value',
              field: `parameters.${cleanKey}`,
              severity: 'error',
              message: `Parameter "${cleanKey}" must be a string.`,
            });
            continue;
          }
          if (typeof v === 'number') {
            if (spec.min !== undefined && v < spec.min) {
              errors.push({
                code: 'invalid_parameter_value',
                field: `parameters.${cleanKey}`,
                severity: 'error',
                message: `Parameter "${cleanKey}" (${v}) is below allowed minimum ${spec.min}.`,
                correction: `Choose a value for "${cleanKey}" >= ${spec.min}${spec.max !== undefined ? ` and <= ${spec.max}` : ''}.`,
              });
              continue;
            }
            if (spec.max !== undefined && v > spec.max) {
              errors.push({
                code: 'invalid_parameter_value',
                field: `parameters.${cleanKey}`,
                severity: 'error',
                message: `Parameter "${cleanKey}" (${v}) exceeds allowed maximum ${spec.max}.`,
                correction: `Choose a value for "${cleanKey}" <= ${spec.max}${spec.min !== undefined ? ` and >= ${spec.min}` : ''}.`,
              });
              continue;
            }
          }
          if (spec.enum && !spec.enum.some(allowedVal => valuesMatch(allowedVal, v))) {
            errors.push({
              code: 'invalid_parameter_value',
              field: `parameters.${cleanKey}`,
              severity: 'error',
              message: `Parameter "${cleanKey}" value ${JSON.stringify(v)} is not in allowed enum [${spec.enum.map(x => JSON.stringify(x)).join(', ')}].`,
            });
            continue;
          }
        }
        cleanParams[cleanKey] = v;
      }
      if (Object.keys(cleanParams).length > 0) {
        parameters = cleanParams;
      }
    }
  }

  let mutable_edits: string[] | undefined;
  if (raw.mutable_edits !== undefined) {
    if (!Array.isArray(raw.mutable_edits) || raw.mutable_edits.some(x => typeof x !== 'string' || !x.trim())) {
      errors.push({
        code: 'invalid_mutable_edit_path',
        field: 'mutable_edits',
        severity: 'error',
        message: 'mutable_edits must be an array of nonempty relative file paths.',
      });
    } else {
      const cleaned: string[] = [];
      for (const p of raw.mutable_edits as string[]) {
        const trimmed = p.trim();
        if (!isCanonicalRelativePath(trimmed)) {
          errors.push({
            code: 'invalid_mutable_edit_path',
            field: 'mutable_edits',
            severity: 'error',
            message: `mutable_edits path "${trimmed}" must be a canonical project-relative path outside .mlstack.`,
          });
          continue;
        }
        if (options.mutablePaths && options.mutablePaths.length > 0) {
          const allowed = options.mutablePaths.some(mp => trimmed === mp || trimmed.startsWith(`${mp}/`));
          if (!allowed) {
            errors.push({
              code: 'invalid_mutable_edit_path',
              field: 'mutable_edits',
              severity: 'error',
              message: `mutable_edits path "${trimmed}" is outside study mutable_paths ([${options.mutablePaths.join(', ')}]).`,
              correction: `Only edit paths within mutable_paths: ${options.mutablePaths.join(', ')}.`,
            });
            continue;
          }
        }
        if (!cleaned.includes(trimmed)) cleaned.push(trimmed);
      }
      mutable_edits = cleaned.sort();
    }
  }

  let startup_check: StartupCheckSpec | undefined;
  if (raw.startup_check !== undefined) {
    try {
      startup_check = validateStartupCheckSpec(raw.startup_check);
    } catch (err) {
      errors.push({
        code: 'invalid_startup_check',
        field: 'startup_check',
        severity: 'error',
        message: err instanceof Error ? err.message : String(err),
        correction: 'Provide { "enabled": true, "expected": { "model": ..., "optimizer": ..., "scheduler": ..., "parameters": { ... } } }.',
      });
    }
  }

  // Type-check optional RunSpec fields passed on the proposal.
  if (raw.command !== undefined && (!Array.isArray(raw.command) || raw.command.length === 0 || raw.command.some(x => typeof x !== 'string' || !x || x.includes('\0')))) {
    errors.push({
      code: 'invalid_field_type',
      field: 'command',
      severity: 'error',
      message: 'command must be a nonempty array of strings without NUL characters.',
    });
  }
  if (raw.eval_command !== undefined && (!Array.isArray(raw.eval_command) || raw.eval_command.length === 0 || raw.eval_command.some(x => typeof x !== 'string' || !x || x.includes('\0')))) {
    errors.push({
      code: 'invalid_field_type',
      field: 'eval_command',
      severity: 'error',
      message: 'eval_command must be a nonempty array of strings without NUL characters.',
    });
  }
  if (raw.timeout_seconds !== undefined && (typeof raw.timeout_seconds !== 'number' || !Number.isInteger(raw.timeout_seconds) || raw.timeout_seconds < 1 || raw.timeout_seconds > 604800)) {
    errors.push({
      code: 'invalid_field_type',
      field: 'timeout_seconds',
      severity: 'error',
      message: 'timeout_seconds must be an integer between 1 and 604800.',
    });
  }
  if (raw.direction !== undefined && raw.direction !== 'maximize' && raw.direction !== 'minimize') {
    errors.push({
      code: 'invalid_field_type',
      field: 'direction',
      severity: 'error',
      message: 'direction must be maximize or minimize.',
    });
  }
  if (raw.job_kind !== undefined && raw.job_kind !== 'train' && raw.job_kind !== 'eval' && raw.job_kind !== 'train_eval') {
    errors.push({
      code: 'invalid_field_type',
      field: 'job_kind',
      severity: 'error',
      message: 'job_kind must be train, eval, or train_eval.',
    });
  }

  const proposal: ExperimentProposal = {
    proposal_version,
    ...(name !== undefined ? { name } : {}),
    ...(purpose !== undefined ? { purpose } : {}),
    ...(parent_ref !== undefined ? { parent_ref } : {}),
    ...(parent_run_id !== undefined ? { parent_run_id } : {}),
    ...(baseline_run_id !== undefined ? { baseline_run_id } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(parameters !== undefined ? { parameters } : {}),
    ...(mutable_edits !== undefined ? { mutable_edits } : {}),
    ...(repeat_reason !== undefined ? { repeat_reason } : {}),
    ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
    ...(startup_check !== undefined ? { startup_check } : {}),
    ...(Array.isArray(raw.command) ? { command: raw.command as string[] } : {}),
    ...(Array.isArray(raw.eval_command) ? { eval_command: raw.eval_command as string[] } : {}),
    ...(typeof raw.metric === 'string' && raw.metric.trim() ? { metric: raw.metric.trim() } : {}),
    ...(raw.direction === 'maximize' || raw.direction === 'minimize' ? { direction: raw.direction } : {}),
    ...(isPlainObject(raw.protocol) ? { protocol: raw.protocol as unknown as Protocol } : {}),
    ...(typeof raw.timeout_seconds === 'number' ? { timeout_seconds: raw.timeout_seconds } : {}),
    ...(typeof raw.metrics_file === 'string' && raw.metrics_file ? { metrics_file: raw.metrics_file } : {}),
    ...(isPlainObject(raw.metrics_regex) ? { metrics_regex: raw.metrics_regex as Record<string, string> } : {}),
    ...(Array.isArray(raw.source_files) ? { source_files: raw.source_files as string[] } : {}),
    ...(Array.isArray(raw.artifacts) ? { artifacts: raw.artifacts as string[] } : {}),
    ...(typeof raw.split_digest === 'string' && raw.split_digest ? { split_digest: raw.split_digest } : {}),
    ...(raw.split_role === 'validation' || raw.split_role === 'holdout' || raw.split_role === 'test' ? { split_role: raw.split_role } : {}),
    ...(raw.job_kind === 'train' || raw.job_kind === 'eval' || raw.job_kind === 'train_eval' ? { job_kind: raw.job_kind } : {}),
    ...(isPlainObject(raw.checkpoint_ref) ? { checkpoint_ref: raw.checkpoint_ref as unknown as CheckpointRef } : {}),
  };

  return {
    ok: errors.length === 0,
    proposal,
    errors,
    warnings,
    unsupported_execution_fields,
    hoisted_annotation_fields,
  };
}

/**
 * Deterministically resolve an effective command array from a study's approved command template
 * and validated declared parameters. Only parameters with a declared `flag` in `parameterSchema`
 * may append tokens — arbitrary unknown arguments are never appended.
 */
export function computeEffectiveCommand(
  baseTemplate: readonly string[],
  parameterSchema: StudyParameterSchema | null | undefined,
  parameters: Record<string, ProposalPrimitive> | null | undefined,
): string[] {
  const cmd = [...baseTemplate];
  if (!parameterSchema || !parameters) return cmd;
  for (const key of Object.keys(parameters).sort()) {
    const spec = parameterSchema[key];
    if (!spec?.flag) continue;
    cmd.push(spec.flag, String(parameters[key]));
  }
  return cmd;
}
