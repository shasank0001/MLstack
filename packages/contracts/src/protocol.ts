import type { JobKind } from './status.js';
import {
  EXPERIMENT_PURPOSES,
  validateStartupCheckSpec,
  type ExperimentPurpose,
  type ProposalPrimitive,
  type StartupCheckSpec,
} from './proposal.js';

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
