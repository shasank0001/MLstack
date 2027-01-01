import type { JobKind } from './status.js';
import {
  EXPERIMENT_PURPOSES,
  REPEAT_PERMITTED_PURPOSES,
  artifactLimits,
  evaluateStartupCheckReport,
  validateCheckpointRef,
  validateProtocol,
  validateStartupCheckSpec,
  type CheckpointRef,
  type ExperimentPurpose,
  type OptimizationDirection,
  type ProposalPrimitive,
  type Protocol,
  type SplitRole,
  type StartupCheckExpectations,
  type StartupCheckMismatch,
  type StartupCheckObserved,
  type StartupCheckReport,
  type StartupCheckSpec,
} from './protocol.js';

export {
  EXPERIMENT_PURPOSES,
  REPEAT_PERMITTED_PURPOSES,
  evaluateStartupCheckReport,
  validateStartupCheckSpec,
  type ExperimentPurpose,
  type ProposalPrimitive,
  type StartupCheckExpectations,
  type StartupCheckMismatch,
  type StartupCheckObserved,
  type StartupCheckReport,
  type StartupCheckSpec,
};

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
  | 'missing_seed'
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
    (typeof value === 'string' && value.length > 0 && !value.includes('\0')) ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function normalizePathPrefix(path: string): string {
  return path.replace(/\/+$/, '');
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
      if (parent_run_id && parent_run_id !== parent_ref) {
        errors.push({
          code: 'invalid_field_type',
          field: 'parent_ref',
          severity: 'error',
          message: `Conflicting parent_ref ("${parent_ref}") and parent_run_id ("${parent_run_id}").`,
          correction: 'Specify only the exact immutable "parent_run_id".',
        });
      }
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
    } else if (parent_ref && parent_ref !== alias) {
      errors.push({
        code: 'invalid_field_type',
        field: 'parent',
        severity: 'error',
        message: `Conflicting parent ("${alias}") and parent_ref ("${parent_ref}").`,
        correction: 'Specify only one parent reference, preferring immutable "parent_run_id".',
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
          const allowed = options.mutablePaths.some(rawMp => {
            const mp = normalizePathPrefix(rawMp);
            return trimmed === mp || trimmed.startsWith(`${mp}/`);
          });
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

  // Validate all optional RunSpec fields passed on the proposal (never silently drop invalid values).
  let command: string[] | undefined;
  if (raw.command !== undefined) {
    if (!Array.isArray(raw.command) || raw.command.length === 0 || raw.command.some(x => typeof x !== 'string' || !x || x.includes('\0'))) {
      errors.push({
        code: 'invalid_field_type',
        field: 'command',
        severity: 'error',
        message: 'command must be a nonempty array of strings without NUL characters.',
      });
    } else {
      command = [...(raw.command as string[])];
    }
  }
  let eval_command: string[] | undefined;
  if (raw.eval_command !== undefined) {
    if (!Array.isArray(raw.eval_command) || raw.eval_command.length === 0 || raw.eval_command.some(x => typeof x !== 'string' || !x || x.includes('\0'))) {
      errors.push({
        code: 'invalid_field_type',
        field: 'eval_command',
        severity: 'error',
        message: 'eval_command must be a nonempty array of strings without NUL characters.',
      });
    } else {
      eval_command = [...(raw.eval_command as string[])];
    }
  }
  let metric: string | undefined;
  if (raw.metric !== undefined) {
    if (typeof raw.metric !== 'string' || !raw.metric.trim() || raw.metric.includes('\0')) {
      errors.push({
        code: 'invalid_field_type',
        field: 'metric',
        severity: 'error',
        message: 'metric must be a nonempty string without NUL characters.',
      });
    } else {
      metric = raw.metric.trim();
    }
  }
  let direction: OptimizationDirection | undefined;
  if (raw.direction !== undefined) {
    if (raw.direction !== 'maximize' && raw.direction !== 'minimize') {
      errors.push({
        code: 'invalid_field_type',
        field: 'direction',
        severity: 'error',
        message: 'direction must be maximize or minimize.',
      });
    } else {
      direction = raw.direction;
    }
  }
  let protocol: Protocol | undefined;
  if (raw.protocol !== undefined) {
    try {
      protocol = validateProtocol(raw.protocol);
    } catch (err) {
      errors.push({
        code: 'invalid_field_type',
        field: 'protocol',
        severity: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  let timeout_seconds: number | undefined;
  if (raw.timeout_seconds !== undefined) {
    if (typeof raw.timeout_seconds !== 'number' || !Number.isInteger(raw.timeout_seconds) || raw.timeout_seconds < 1 || raw.timeout_seconds > 604800) {
      errors.push({
        code: 'invalid_field_type',
        field: 'timeout_seconds',
        severity: 'error',
        message: 'timeout_seconds must be an integer between 1 and 604800.',
      });
    } else {
      timeout_seconds = raw.timeout_seconds;
    }
  }
  let metrics_file: string | undefined;
  if (raw.metrics_file !== undefined) {
    if (typeof raw.metrics_file !== 'string' || !isCanonicalRelativePath(raw.metrics_file)) {
      errors.push({
        code: 'invalid_field_type',
        field: 'metrics_file',
        severity: 'error',
        message: 'metrics_file must be a canonical project-relative path outside .mlstack.',
      });
    } else {
      metrics_file = raw.metrics_file;
    }
  }
  let metrics_regex: Record<string, string> | undefined;
  if (raw.metrics_regex !== undefined) {
    if (!isPlainObject(raw.metrics_regex)) {
      errors.push({
        code: 'invalid_field_type',
        field: 'metrics_regex',
        severity: 'error',
        message: 'metrics_regex must be a nonempty object mapping metric names to regex patterns.',
      });
    } else {
      const entries = Object.entries(raw.metrics_regex);
      if (entries.length === 0 || entries.length > 32) {
        errors.push({
          code: 'invalid_field_type',
          field: 'metrics_regex',
          severity: 'error',
          message: 'metrics_regex must contain between 1 and 32 entries.',
        });
      } else {
        const canonical: Record<string, string> = {};
        for (const [mName, pat] of entries.sort(([a], [b]) => a.localeCompare(b))) {
          if (!mName.trim() || typeof pat !== 'string' || !pat.trim() || pat.length > 512) {
            errors.push({
              code: 'invalid_field_type',
              field: `metrics_regex.${mName}`,
              severity: 'error',
              message: `metrics_regex pattern for "${mName}" must be a nonempty string (<= 512 chars).`,
            });
            continue;
          }
          try {
            new RegExp(pat);
          } catch (err) {
            errors.push({
              code: 'invalid_field_type',
              field: `metrics_regex.${mName}`,
              severity: 'error',
              message: `Invalid regex in metrics_regex["${mName}"]: ${err instanceof Error ? err.message : String(err)}`,
            });
            continue;
          }
          if (/\([^)]*[+*][^)]*\)[+*]|\([^)]*\|[^)]*\)[+*]\{/.test(pat)) {
            errors.push({
              code: 'invalid_field_type',
              field: `metrics_regex.${mName}`,
              severity: 'error',
              message: `metrics_regex pattern for "${mName}" contains nested quantifiers (ReDoS risk).`,
            });
            continue;
          }
          if (!/(?<!\\)\((?!\?(?:[:=!]|<[=!]))/.test(pat)) {
            errors.push({
              code: 'invalid_field_type',
              field: `metrics_regex.${mName}`,
              severity: 'error',
              message: `metrics_regex pattern for "${mName}" must include a capturing group for the numeric value.`,
            });
            continue;
          }
          canonical[mName.trim()] = pat;
        }
        if (Object.keys(canonical).length > 0) metrics_regex = canonical;
      }
    }
  }
  let source_files: string[] | undefined;
  if (raw.source_files !== undefined) {
    if (!Array.isArray(raw.source_files) || raw.source_files.length === 0 || raw.source_files.some(x => typeof x !== 'string' || !isCanonicalRelativePath(x))) {
      errors.push({
        code: 'invalid_field_type',
        field: 'source_files',
        severity: 'error',
        message: 'source_files must be a nonempty array of canonical project-relative paths outside .mlstack.',
      });
    } else {
      source_files = [...(raw.source_files as string[])];
    }
  }
  let artifacts: string[] | undefined;
  if (raw.artifacts !== undefined) {
    if (
      !Array.isArray(raw.artifacts) ||
      raw.artifacts.length > artifactLimits.files ||
      raw.artifacts.some(x => typeof x !== 'string' || !isCanonicalRelativePath(x)) ||
      new Set(raw.artifacts).size !== raw.artifacts.length
    ) {
      errors.push({
        code: 'invalid_field_type',
        field: 'artifacts',
        severity: 'error',
        message: 'artifacts must be a unique array of at most 32 canonical project-relative paths outside .mlstack.',
      });
    } else {
      artifacts = [...(raw.artifacts as string[])];
    }
  }
  let split_digest: string | undefined;
  if (raw.split_digest !== undefined) {
    if (typeof raw.split_digest !== 'string' || !raw.split_digest.trim()) {
      errors.push({
        code: 'invalid_field_type',
        field: 'split_digest',
        severity: 'error',
        message: 'split_digest must be a nonempty string.',
      });
    } else {
      split_digest = raw.split_digest;
    }
  }
  let split_role: SplitRole | undefined;
  if (raw.split_role !== undefined) {
    if (raw.split_role !== 'validation' && raw.split_role !== 'holdout' && raw.split_role !== 'test') {
      errors.push({
        code: 'invalid_field_type',
        field: 'split_role',
        severity: 'error',
        message: 'split_role must be validation, holdout, or test.',
      });
    } else {
      split_role = raw.split_role;
    }
  }
  let job_kind: JobKind | undefined;
  if (raw.job_kind !== undefined) {
    if (raw.job_kind !== 'train' && raw.job_kind !== 'eval' && raw.job_kind !== 'train_eval') {
      errors.push({
        code: 'invalid_field_type',
        field: 'job_kind',
        severity: 'error',
        message: 'job_kind must be train, eval, or train_eval.',
      });
    } else {
      job_kind = raw.job_kind;
    }
  } else if (purpose === 'eval') {
    job_kind = 'eval';
  }
  if (purpose === 'eval' && job_kind !== undefined && job_kind !== 'eval') {
    errors.push({
      code: 'invalid_field_type',
      field: 'job_kind',
      severity: 'error',
      message: `purpose="eval" requires job_kind="eval" (got "${job_kind}").`,
      correction: 'Set job_kind="eval" or omit job_kind for standalone evaluations.',
    });
  }
  let checkpoint_ref: CheckpointRef | undefined;
  if (raw.checkpoint_ref !== undefined) {
    try {
      checkpoint_ref = validateCheckpointRef(raw.checkpoint_ref);
    } catch (err) {
      errors.push({
        code: 'invalid_field_type',
        field: 'checkpoint_ref',
        severity: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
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
    ...(command !== undefined ? { command } : {}),
    ...(eval_command !== undefined ? { eval_command } : {}),
    ...(metric !== undefined ? { metric } : {}),
    ...(direction !== undefined ? { direction } : {}),
    ...(protocol !== undefined ? { protocol } : {}),
    ...(timeout_seconds !== undefined ? { timeout_seconds } : {}),
    ...(metrics_file !== undefined ? { metrics_file } : {}),
    ...(metrics_regex !== undefined ? { metrics_regex } : {}),
    ...(source_files !== undefined ? { source_files } : {}),
    ...(artifacts !== undefined ? { artifacts } : {}),
    ...(split_digest !== undefined ? { split_digest } : {}),
    ...(split_role !== undefined ? { split_role } : {}),
    ...(job_kind !== undefined ? { job_kind } : {}),
    ...(checkpoint_ref !== undefined ? { checkpoint_ref } : {}),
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
