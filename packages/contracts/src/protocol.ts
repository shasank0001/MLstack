import type { JobKind } from './status.js';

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isProposalPrimitive(value: unknown): value is ProposalPrimitive {
  return (
    (typeof value === 'string' && value.length > 0 && !value.includes('\0')) ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function startupValuesMatch(expected: unknown, observed: unknown): boolean {
  if (typeof expected === 'number' && typeof observed === 'number') {
    if (Object.is(expected, observed)) return true;
    return Math.abs(expected - observed) <= 1e-9 * Math.max(1, Math.abs(expected), Math.abs(observed));
  }
  return expected === observed;
}

function validateExpectationEntry(value: unknown, field: string): string | Record<string, ProposalPrimitive> {
  if (typeof value === 'string') {
    if (!value.trim()) throw new Error(`${field} must be a nonempty string or primitive map`);
    return value.trim();
  }
  if (!isPlainRecord(value)) {
    throw new Error(`${field} must be a string or plain object of primitive values`);
  }
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > 64) {
    throw new Error(`${field} object must contain between 1 and 64 entries`);
  }
  const out: Record<string, ProposalPrimitive> = {};
  for (const [k, v] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (!k.trim()) throw new Error(`${field} keys must be nonempty`);
    if (!isProposalPrimitive(v)) throw new Error(`${field}.${k} must be a finite number, string, or boolean`);
    out[k.trim()] = v;
  }
  return out;
}

export function validateStartupCheckSpec(value: unknown): StartupCheckSpec {
  if (!isPlainRecord(value)) {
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
    if (!isPlainRecord(value.expected)) {
      throw new Error('startup_check.expected must be an object');
    }
    const expAllowed = new Set(['model', 'optimizer', 'scheduler', 'parameters']);
    for (const key of Object.keys(value.expected)) {
      if (!expAllowed.has(key)) throw new Error(`Unknown startup_check.expected field: ${key}`);
    }
    expected = {};
    if (value.expected.model !== undefined) {
      expected.model = validateExpectationEntry(value.expected.model, 'startup_check.expected.model');
    }
    if (value.expected.optimizer !== undefined) {
      expected.optimizer = validateExpectationEntry(value.expected.optimizer, 'startup_check.expected.optimizer');
    }
    if (value.expected.scheduler !== undefined) {
      expected.scheduler = validateExpectationEntry(value.expected.scheduler, 'startup_check.expected.scheduler');
    }
    if (value.expected.parameters !== undefined) {
      if (!isPlainRecord(value.expected.parameters)) {
        throw new Error('startup_check.expected.parameters must be a plain object of primitive values');
      }
      const params: Record<string, ProposalPrimitive> = {};
      for (const [k, v] of Object.entries(value.expected.parameters).sort(([a], [b]) => a.localeCompare(b))) {
        if (!k.trim()) throw new Error('startup_check.expected.parameters keys must be nonempty');
        if (!isProposalPrimitive(v)) {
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

/**
 * Pure comparator for an authorized startup-check report against declared expectations.
 * Stops on observable mismatches and explicitly marks missing/unreported fields as unverified.
 */
export function evaluateStartupCheckReport(
  rawObserved: unknown,
  expected: StartupCheckExpectations | undefined,
  checkedAt = new Date().toISOString(),
): StartupCheckReport {
  if (!isPlainRecord(rawObserved)) {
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
    ...(isPlainRecord(rawObserved.parameters) ? { parameters: rawObserved.parameters } : {}),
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
        : isPlainRecord(obsVal) && typeof obsVal.name === 'string'
          ? obsVal.name
          : isPlainRecord(obsVal) && typeof obsVal.arch === 'string'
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
    if (!isPlainRecord(obsVal)) {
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
      } else if (!startupValuesMatch(v, obsField)) {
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
      } else if (!startupValuesMatch(v, obsVal)) {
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
 * First-class immutable checkpoint reference.
 */
export interface CheckpointRef {
  run_id: string;
  step: number;
  path: string;
  sha256: string;
}

export function validateCheckpointRef(value: unknown): CheckpointRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('checkpoint_ref must be an object');
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(['run_id', 'step', 'path', 'sha256']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`Unknown checkpoint_ref field: ${key}`);
  }
  if (typeof obj.run_id !== 'string' || !obj.run_id.trim()) {
    throw new Error('checkpoint_ref.run_id must be a nonempty string');
  }
  const cleanRunId = obj.run_id.trim();
  if (cleanRunId === '.' || cleanRunId === '..' || !/^[a-zA-Z0-9._-]+$/.test(cleanRunId)) {
    throw new Error('checkpoint_ref.run_id must be a safe identifier without path separators or traversal');
  }
  if (typeof obj.step !== 'number' || !Number.isSafeInteger(obj.step) || obj.step < 0) {
    throw new Error('checkpoint_ref.step must be a nonnegative safe integer');
  }
  if (typeof obj.path !== 'string' || !obj.path.trim() || obj.path.includes('\0') || obj.path.startsWith('/') || obj.path.includes('\\')) {
    throw new Error('checkpoint_ref.path must be a canonical relative path');
  }
  if (obj.path.split('/').some(p => !p || p === '.' || p === '..')) {
    throw new Error('checkpoint_ref.path must not contain traversal segments');
  }
  if (typeof obj.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(obj.sha256)) {
    throw new Error('checkpoint_ref.sha256 must be a 64-character hex SHA-256 digest');
  }
  return {
    run_id: cleanRunId,
    step: obj.step,
    path: obj.path,
    sha256: obj.sha256.toLowerCase(),
  };
}

export const artifactLimits = {
  files: 32,
  fileBytes: 64 * 1024 * 1024,
  totalBytes: 256 * 1024 * 1024,
};

export type SplitRole = 'validation' | 'holdout' | 'test';
export type OptimizationDirection = 'maximize' | 'minimize';

export interface Protocol {
  dataset: string | null;
  split: string | null;
  evaluation: string | null;
}

export interface RunSpec {
  name: string;
  command: string[];
  metric: string;
  direction: OptimizationDirection;
  protocol: Protocol;
  seed?: number;
  baseline_run_id?: string;
  parent_run_id?: string;
  eval_command?: string[];
  split_digest?: string;
  split_role?: SplitRole;
  job_kind?: JobKind;
  checkpoint_ref?: CheckpointRef;
  metrics_file?: string;
  metrics_regex?: Record<string, string>;
  source_files?: string[];
  artifacts?: string[];
  purpose?: ExperimentPurpose;
  parameters?: Record<string, ProposalPrimitive>;
  repeat_reason?: string;
  startup_check?: StartupCheckSpec;
  timeout_seconds: number;
}

export interface EvalPeek {
  split_key: string;
  dataset_version: string;
  split_digest: string;
  split_role: SplitRole;
  peek_count: number;
  first_peeked_at: string;
  last_peeked_at: string;
  run_ids: string[];
}

export function resolveJobKind(spec: Pick<RunSpec, 'job_kind' | 'eval_command'>): JobKind {
  if (spec.job_kind) return spec.job_kind;
  if (spec.eval_command && spec.eval_command.length > 0) return 'train_eval';
  return 'train';
}

export function inferSplitRole(split: string | null, explicit?: SplitRole): SplitRole {
  if (explicit) return explicit;
  if (split && /(?:^|[^a-zA-Z0-9])(test|holdout|heldout|final)(?:$|[^a-zA-Z0-9])/i.test(split)) return 'holdout';
  return 'validation';
}

function isCanonicalProjectRelativePath(file: string): boolean {
  if (!file || file.includes('\0') || file.startsWith('/') || file.includes('\\')) return false;
  const parts = file.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return false;
  if (parts[0] === '.mlstack') return false;
  return true;
}

export function validateProtocol(value: unknown): Protocol {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('protocol requires dataset, split, evaluation (strings or explicit null)');
  }
  const protocol = value as Record<string, unknown>;
  if (['dataset', 'split', 'evaluation'].some(k => protocol[k] !== null && typeof protocol[k] !== 'string')) {
    throw new Error('protocol requires dataset, split, evaluation (strings or explicit null)');
  }
  return {
    dataset: protocol.dataset as string | null,
    split: protocol.split as string | null,
    evaluation: protocol.evaluation as string | null,
  };
}

export function validateSpec(value: unknown): RunSpec {
  if (!value || typeof value !== 'object') throw new Error('Run spec must be an object');
  const s = value as Record<string, unknown>;
  if (typeof s.name !== 'string' || !s.name.trim()) throw new Error('name is required');
  if (!Array.isArray(s.command) || !s.command.length || s.command.some(x => typeof x !== 'string' || !x || x.includes('\0'))) {
    throw new Error('command must be a nonempty array of strings, with no NUL characters');
  }
  if (typeof s.metric !== 'string' || !s.metric.trim()) throw new Error('metric is required');
  if (s.direction !== 'maximize' && s.direction !== 'minimize') throw new Error('direction must be maximize or minimize');
  const protocol = validateProtocol(s.protocol);
  if (typeof s.timeout_seconds !== 'number' || !Number.isInteger(s.timeout_seconds) || s.timeout_seconds < 1 || s.timeout_seconds > 604800) {
    throw new Error('timeout_seconds must be an integer between 1 and 604800');
  }
  for (const key of ['metrics_file', 'baseline_run_id', 'parent_run_id', 'split_digest']) {
    if (s[key] !== undefined && (typeof s[key] !== 'string' || !s[key])) throw new Error(`${key} must be a nonempty string`);
  }
  if (s.metrics_file !== undefined) {
    if (!isCanonicalProjectRelativePath(s.metrics_file as string)) {
      throw new Error('metrics_file must be a canonical project-relative path outside .mlstack');
    }
  }
  let metricsRegex: Record<string, string> | undefined;
  if (s.metrics_regex !== undefined) {
    if (!s.metrics_regex || typeof s.metrics_regex !== 'object' || Array.isArray(s.metrics_regex)) {
      throw new Error('metrics_regex must be a nonempty object mapping metric names to regex patterns');
    }
    const entries = Object.entries(s.metrics_regex as Record<string, unknown>);
    if (entries.length === 0 || entries.length > 32) {
      throw new Error('metrics_regex must contain between 1 and 32 entries');
    }
    const canonical: Record<string, string> = {};
    for (const [metricName, pattern] of entries.sort(([a], [b]) => a.localeCompare(b))) {
      if (!metricName.trim()) throw new Error('metrics_regex keys must be nonempty metric names');
      if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 512) {
        throw new Error(`metrics_regex pattern for "${metricName}" must be a nonempty string (<= 512 chars)`);
      }
      try {
        new RegExp(pattern);
      } catch (err) {
        throw new Error(`Invalid regex in metrics_regex["${metricName}"]: ${err instanceof Error ? err.message : String(err)}`);
      }
      // Reject obvious catastrophic-backtracking (ReDoS) nested quantifier patterns.
      if (/\([^)]*[+*][^)]*\)[+*]|\([^)]*\|[^)]*\)[+*]\{/.test(pattern)) {
        throw new Error(`metrics_regex pattern for "${metricName}" contains nested quantifiers (ReDoS risk)`);
      }
      // Require at least one capturing group (named `(?<value>...)` or positional `(...)`).
      if (!/(?<!\\)\((?!\?(?:[:=!]|<[=!]))/.test(pattern)) {
        throw new Error(`metrics_regex pattern for "${metricName}" must include a capturing group for the numeric value`);
      }
      canonical[metricName.trim()] = pattern;
    }
    metricsRegex = canonical;
  }
  if (s.split_role !== undefined && !['validation', 'holdout', 'test'].includes(s.split_role as string)) {
    throw new Error('split_role must be validation, holdout, or test');
  }
  if (s.job_kind !== undefined && !['train', 'eval', 'train_eval'].includes(s.job_kind as string)) {
    throw new Error('job_kind must be train, eval, or train_eval');
  }
  const checkpointRef = s.checkpoint_ref !== undefined ? validateCheckpointRef(s.checkpoint_ref) : undefined;
  if (s.eval_command !== undefined && (!Array.isArray(s.eval_command) || !s.eval_command.length || s.eval_command.some(x => typeof x !== 'string' || !x || x.includes('\0')))) {
    throw new Error('eval_command must be a nonempty array of strings, with no NUL characters');
  }
  if (s.source_files !== undefined) {
    if (!Array.isArray(s.source_files) || !s.source_files.length || s.source_files.some(x => typeof x !== 'string' || !x)) {
      throw new Error('source_files must be a nonempty string array');
    }
    for (const file of s.source_files as string[]) {
      if (!isCanonicalProjectRelativePath(file)) {
        throw new Error('source_files must contain canonical project-relative paths outside .mlstack');
      }
    }
  }
  if (s.artifacts !== undefined) {
    if (!Array.isArray(s.artifacts) || s.artifacts.length > artifactLimits.files || s.artifacts.some(x => typeof x !== 'string')) {
      throw new Error('artifacts must be an array of at most 32 project-relative file paths');
    }
    for (const file of s.artifacts as string[]) {
      if (!isCanonicalProjectRelativePath(file)) {
        throw new Error('Artifact paths must be canonical project-relative files outside .mlstack');
      }
    }
    if (new Set(s.artifacts).size !== s.artifacts.length) throw new Error('artifacts must not contain duplicate paths');
  }
  if (s.seed !== undefined && (typeof s.seed !== 'number' || !Number.isInteger(s.seed))) {
    throw new Error('seed must be an integer');
  }
  let purpose: ExperimentPurpose | undefined;
  if (s.purpose !== undefined) {
    if (typeof s.purpose !== 'string' || !(EXPERIMENT_PURPOSES as readonly string[]).includes(s.purpose)) {
      throw new Error(`purpose must be one of: ${EXPERIMENT_PURPOSES.join(', ')}`);
    }
    purpose = s.purpose as ExperimentPurpose;
  }
  let parameters: Record<string, ProposalPrimitive> | undefined;
  if (s.parameters !== undefined) {
    if (!s.parameters || typeof s.parameters !== 'object' || Array.isArray(s.parameters)) {
      throw new Error('parameters must be a plain object of primitive values');
    }
    const cleanParams: Record<string, ProposalPrimitive> = {};
    for (const [k, v] of Object.entries(s.parameters as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) {
      if (!k.trim()) throw new Error('parameters keys must be nonempty');
      if (typeof v !== 'string' && typeof v !== 'boolean' && (typeof v !== 'number' || !Number.isFinite(v))) {
        throw new Error(`parameters["${k}"] must be a finite number, string, or boolean`);
      }
      cleanParams[k.trim()] = v;
    }
    if (Object.keys(cleanParams).length > 0) parameters = cleanParams;
  }
  let repeatReason: string | undefined;
  if (s.repeat_reason !== undefined) {
    if (typeof s.repeat_reason !== 'string' || !s.repeat_reason.trim()) {
      throw new Error('repeat_reason must be a nonempty string');
    }
    repeatReason = s.repeat_reason.trim();
  }
  const startupCheck = s.startup_check !== undefined ? validateStartupCheckSpec(s.startup_check) : undefined;
  // Construct a canonical specification; unrecognized fields never become execution settings.
  return {
    name: s.name,
    command: s.command as string[],
    metric: s.metric,
    direction: s.direction,
    protocol,
    timeout_seconds: s.timeout_seconds,
    ...(s.metrics_file ? { metrics_file: s.metrics_file as string } : {}),
    ...(metricsRegex ? { metrics_regex: metricsRegex } : {}),
    ...(s.artifacts ? { artifacts: s.artifacts as string[] } : {}),
    ...(s.source_files ? { source_files: s.source_files as string[] } : {}),
    ...(s.baseline_run_id ? { baseline_run_id: s.baseline_run_id as string } : {}),
    ...(s.parent_run_id ? { parent_run_id: s.parent_run_id as string } : {}),
    ...(s.eval_command ? { eval_command: s.eval_command as string[] } : {}),
    ...(s.split_digest ? { split_digest: s.split_digest as string } : {}),
    ...(s.split_role ? { split_role: s.split_role as SplitRole } : {}),
    ...(s.job_kind ? { job_kind: s.job_kind as JobKind } : {}),
    ...(checkpointRef ? { checkpoint_ref: checkpointRef } : {}),
    ...(purpose ? { purpose } : {}),
    ...(parameters ? { parameters } : {}),
    ...(repeatReason ? { repeat_reason: repeatReason } : {}),
    ...(startupCheck ? { startup_check: startupCheck } : {}),
    ...(s.seed !== undefined ? { seed: s.seed as number } : {}),
  };
}

/** Explicit metadata can protect an additional split, never downgrade a named final split. */
export function evaluationRole(spec: Pick<RunSpec, 'protocol' | 'split_role'>): SplitRole {
  return spec.split_role === 'test' ? 'test'
    : inferSplitRole(spec.protocol.split) === 'holdout' ? 'holdout'
    : inferSplitRole(spec.protocol.split, spec.split_role);
}

/** Canonical lowercase SHA-256 digest (64 hex chars, with optional `sha256:` prefix). */
export const SHA256_SPLIT_DIGEST_RE = /^(?:sha256:)?[a-f0-9]{64}$/;

/**
 * Validate an explicit SHA-256 `split_digest` for Study Contract configuration.
 * Preserves the exact caller-supplied string (bare 64-char lowercase hex or `sha256:<64-char lowercase hex>`).
 */
export function validateSha256SplitDigest(value: unknown, label = 'split_digest'): string {
  if (typeof value !== 'string' || !SHA256_SPLIT_DIGEST_RE.test(value)) {
    throw new Error(`${label} must be a 64-character lowercase hex SHA-256 digest (optionally prefixed with "sha256:")`);
  }
  return value;
}

/**
 * Validate an explicit `split_role` for Study Contract configuration.
 * Only `"validation"` is permitted, and it can never downgrade a protected `protocol.split` name.
 */
export function validateValidationSplitRole(
  value: unknown,
  protocol?: Protocol | null,
  label = 'split_role',
): 'validation' {
  if (value === 'holdout' || value === 'test') {
    throw new Error(`${label} must be "validation" (protected "${value}" splits cannot be bound to autonomous studies)`);
  }
  if (value !== 'validation') {
    throw new Error(`${label} must be "validation"`);
  }
  if (protocol && evaluationRole({ protocol, split_role: 'validation' }) !== 'validation') {
    throw new Error(
      `${label} "validation" conflicts with protected protocol.split "${protocol.split}" (protected splits cannot be downgraded)`,
    );
  }
  return 'validation';
}

export type StudyObjective =
  | { kind: 'quality_at_fixed_time'; seconds: number; tolerance_sec?: number }
  | { kind: 'compute_at_quality'; threshold: number };

export function fixedTimeToleranceSec(objective: Extract<StudyObjective, { kind: 'quality_at_fixed_time' }>): number {
  return objective.tolerance_sec ?? Math.min(5, Math.round(objective.seconds * 0.05 * 100) / 100);
}

export function validateStudyObjective(input: unknown): StudyObjective {
  const obj = input as Record<string, unknown> | null;
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const keys = Object.keys(obj);
    if (
      obj.kind === 'quality_at_fixed_time' &&
      typeof obj.seconds === 'number' &&
      Number.isSafeInteger(obj.seconds) &&
      obj.seconds > 0 &&
      keys.every(k => k === 'kind' || k === 'seconds' || k === 'tolerance_sec')
    ) {
      if (obj.tolerance_sec === undefined) return { kind: obj.kind, seconds: obj.seconds };
      if (
        typeof obj.tolerance_sec === 'number' &&
        Number.isFinite(obj.tolerance_sec) &&
        obj.tolerance_sec >= 0 &&
        obj.tolerance_sec <= obj.seconds * 0.25
      ) {
        return { kind: obj.kind, seconds: obj.seconds, tolerance_sec: obj.tolerance_sec };
      }
      throw new Error('quality_at_fixed_time tolerance_sec must be a finite number between 0 and 25% of seconds.');
    }
    if (
      obj.kind === 'compute_at_quality' &&
      keys.length === 2 &&
      typeof obj.threshold === 'number' &&
      Number.isFinite(obj.threshold)
    ) {
      return { kind: obj.kind, threshold: obj.threshold };
    }
  }
  throw new Error('Invalid objective. Declare quality_at_fixed_time with positive integer seconds (optional tolerance_sec) or compute_at_quality with a finite threshold.');
}
