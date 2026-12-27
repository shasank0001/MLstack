import type { RunRecord } from './experiment.js';
import type { StudyParameterSchema } from './proposal.js';
import {
  evaluationRole,
  resolveJobKind,
  type CheckpointRef,
  type OptimizationDirection,
  type ProposalPrimitive,
  type Protocol,
  type SplitRole,
} from './protocol.js';
import type { JobKind } from './status.js';

export const TREATMENT_IDENTITY_VERSION = 1 as const;

export type TreatmentRetryPolicy = 'reject' | 'first_completed' | 'latest_completed';

/**
 * Optional study-level context binding command templates, parameter schema bindings,
 * and an explicit declared replicate seed binding.
 *
 * Seed is separated from treatment identity ONLY for `run.spec.seed` (the declared
 * replicate field) and, when explicitly declared here, a matching `replicate_seed_param`
 * or `replicate_seed_flag` whose value equals `run.spec.seed`. Arbitrary CLI arguments
 * are never stripped.
 */
export interface TreatmentIdentityContext {
  command_template?: readonly string[] | null;
  eval_command_template?: readonly string[] | null;
  parameter_schema?: StudyParameterSchema | null;
  replicate_seed_param?: string | null;
  replicate_seed_flag?: string | null;
}

export interface TreatmentParameterBinding {
  flag?: string;
  config_file?: string;
  config_key?: string;
}

export interface TreatmentIdentityPayload {
  version: typeof TREATMENT_IDENTITY_VERSION;
  source_digest: string | null;
  protocol_epoch: number;
  protocol: Protocol;
  split_digest: string | null;
  evaluation_role: SplitRole;
  metric: string;
  direction: OptimizationDirection;
  job_kind: JobKind;
  command_template: string[] | null;
  eval_command_template: string[] | null;
  command: string[];
  eval_command: string[] | null;
  parameters: Record<string, ProposalPrimitive> | null;
  parameter_bindings: Record<string, TreatmentParameterBinding> | null;
  metrics_file: string | null;
  metrics_regex: Record<string, string> | null;
  checkpoint_input: CheckpointRef | null;
}

export interface TreatmentIdentity {
  version: typeof TREATMENT_IDENTITY_VERSION;
  /** Canonical in-memory grouping key. Contains command arguments. Never log or persist it. */
  treatment_key: string | null;
  /** True when all required identity components are present and well-formed. */
  resolvable: boolean;
  /** Human-readable reasons when `resolvable === false`. */
  unresolved_reasons: string[];
  /** Canonical treatment fields. */
  payload: TreatmentIdentityPayload;
}

export type TreatmentRunInput = Pick<RunRecord, 'spec' | 'provenance' | 'protocol_epoch'>;

export interface TreatmentGroupCheckResult {
  consistent: boolean;
  resolvable: boolean;
  treatment_key: string | null;
  distinct_treatment_keys: string[];
  unresolvable_run_ids: string[];
  reasons: string[];
}

export interface TreatmentGroup<T> {
  treatment_key: string;
  source_digest: string;
  runs: T[];
}

export interface TreatmentGroupingResult<T> {
  groups: TreatmentGroup<T>[];
  unresolvable: Array<{ run: T; reasons: string[] }>;
}

export interface SeedReplicateResolution<T> {
  ok: boolean;
  selected: T[];
  duplicate_seeds: number[];
  dropped_retries: T[];
  unseeded_runs: T[];
  policy: TreatmentRetryPolicy;
  reasons: string[];
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .filter(k => record[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${canonicalJson(record[k])}`);
    return `{${entries.join(',')}}`;
  }
  return 'null';
}

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

const REPLICATE_SEED_PLACEHOLDER = '<replicate:seed>';

function normalizeCommandWithDeclaredSeedBinding(
  command: readonly string[],
  declaredSeedFlag: string | null,
  seed: number | undefined,
): string[] {
  if (!declaredSeedFlag || typeof seed !== 'number' || !Number.isInteger(seed)) {
    return [...command];
  }
  const seedStr = String(seed);
  const eqPrefix = `${declaredSeedFlag}=`;
  const out: string[] = [];
  for (let i = 0; i < command.length; i++) {
    const token = command[i]!;
    if (token === declaredSeedFlag && i + 1 < command.length && command[i + 1] === seedStr) {
      out.push(declaredSeedFlag, REPLICATE_SEED_PLACEHOLDER);
      i++;
      continue;
    }
    if (token.startsWith(eqPrefix) && token.slice(eqPrefix.length) === seedStr) {
      out.push(`${eqPrefix}${REPLICATE_SEED_PLACEHOLDER}`);
      continue;
    }
    out.push(token);
  }
  return out;
}

function normalizeParametersAndBindings(
  parameters: Record<string, ProposalPrimitive> | undefined,
  context: TreatmentIdentityContext | undefined,
  seed: number | undefined,
): {
  parameters: Record<string, ProposalPrimitive> | null;
  parameter_bindings: Record<string, TreatmentParameterBinding> | null;
} {
  if (!parameters) return { parameters: null, parameter_bindings: null };
  const seedParam = context?.replicate_seed_param?.trim() || null;
  const schema = context?.parameter_schema ?? null;
  const cleanParams: Record<string, ProposalPrimitive> = {};
  const bindings: Record<string, TreatmentParameterBinding> = {};

  for (const key of Object.keys(parameters).sort()) {
    const value = parameters[key];
    if (value === undefined) continue;
    // Separate declared replicate seed parameter ONLY when its value matches run.spec.seed.
    if (seedParam && key === seedParam && typeof seed === 'number' && Object.is(value, seed)) {
      continue;
    }
    cleanParams[key] = typeof value === 'number' && Object.is(value, -0) ? 0 : value;
    const spec = schema?.[key];
    if (spec && (spec.flag !== undefined || spec.config_file !== undefined || spec.config_key !== undefined)) {
      const binding: TreatmentParameterBinding = {};
      if (spec.flag !== undefined) binding.flag = spec.flag;
      if (spec.config_file !== undefined) binding.config_file = spec.config_file;
      if (spec.config_key !== undefined) binding.config_key = spec.config_key;
      bindings[key] = binding;
    }
  }

  return {
    parameters: Object.keys(cleanParams).length > 0 ? cleanParams : null,
    parameter_bindings: Object.keys(bindings).length > 0 ? bindings : null,
  };
}

function normalizeStringMap(map: Record<string, string> | undefined): Record<string, string> | null {
  if (!map) return null;
  const keys = Object.keys(map).sort();
  if (keys.length === 0) return null;
  const out: Record<string, string> = {};
  for (const key of keys) {
    const val = map[key];
    if (val !== undefined) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeCheckpointInput(ref: CheckpointRef | undefined): CheckpointRef | null {
  if (!ref) return null;
  return {
    run_id: ref.run_id,
    step: ref.step,
    path: ref.path,
    sha256: ref.sha256.toLowerCase(),
  };
}

/**
 * Compute the versioned, canonical treatment identity for a run.
 *
 * Shared by preview, discovery, explicit promotion gates, legacy replay, and retention.
 * Does NOT modify or replace per-run approval digests.
 */
export function computeTreatmentIdentity(
  run: TreatmentRunInput,
  context?: TreatmentIdentityContext,
): TreatmentIdentity {
  const unresolved: string[] = [];
  const sourceDigest = run.provenance?.source_digest?.trim() || null;
  if (!sourceDigest) {
    unresolved.push('Missing source_digest in run provenance');
  }
  if (!Array.isArray(run.spec?.command) || run.spec.command.length === 0) {
    unresolved.push('Missing command in run specification');
  }
  if (typeof run.spec?.metric !== 'string' || !run.spec.metric.trim()) {
    unresolved.push('Missing metric in run specification');
  }
  if (run.spec?.direction !== 'maximize' && run.spec?.direction !== 'minimize') {
    unresolved.push('Missing optimization direction in run specification');
  }

  const seedParam = context?.replicate_seed_param?.trim() || null;
  const declaredSeedFlag =
    context?.replicate_seed_flag?.trim() ||
    (seedParam ? context?.parameter_schema?.[seedParam]?.flag ?? null : null);

  const normalizedCommand = Array.isArray(run.spec?.command)
    ? normalizeCommandWithDeclaredSeedBinding(run.spec.command, declaredSeedFlag, run.spec.seed)
    : [];
  const normalizedEvalCommand =
    Array.isArray(run.spec?.eval_command) && run.spec.eval_command.length > 0
      ? [...run.spec.eval_command]
      : null;

  const { parameters, parameter_bindings } = normalizeParametersAndBindings(
    run.spec?.parameters,
    context,
    run.spec?.seed,
  );

  const payload: TreatmentIdentityPayload = {
    version: TREATMENT_IDENTITY_VERSION,
    source_digest: sourceDigest,
    protocol_epoch: run.protocol_epoch ?? 1,
    protocol: {
      dataset: run.spec?.protocol?.dataset ?? null,
      split: run.spec?.protocol?.split ?? null,
      evaluation: run.spec?.protocol?.evaluation ?? null,
    },
    split_digest: run.spec?.split_digest?.trim() || null,
    evaluation_role: run.spec?.protocol ? evaluationRole(run.spec) : 'validation',
    metric: run.spec?.metric ?? '',
    direction: run.spec?.direction === 'maximize' ? 'maximize' : 'minimize',
    job_kind: run.spec ? resolveJobKind(run.spec) : 'train',
    command_template: context?.command_template?.length ? [...context.command_template] : null,
    eval_command_template: context?.eval_command_template?.length ? [...context.eval_command_template] : null,
    command: normalizedCommand,
    eval_command: normalizedEvalCommand,
    parameters,
    parameter_bindings,
    metrics_file: run.spec?.metrics_file ?? null,
    metrics_regex: normalizeStringMap(run.spec?.metrics_regex),
    checkpoint_input: normalizeCheckpointInput(run.spec?.checkpoint_ref),
  };

  const resolvable = unresolved.length === 0;
  const treatment_key = resolvable ? canonicalJson(payload) : null;

  return {
    version: TREATMENT_IDENTITY_VERSION,
    treatment_key,
    resolvable,
    unresolved_reasons: unresolved,
    payload,
  };
}

/**
 * Convenience helper returning the versioned `treatment_key` key (or `null` when unresolvable).
 * Intended for retention pinning, grouping, and lookup tables.
 */
export function treatmentKeyForRun(
  run: TreatmentRunInput,
  context?: TreatmentIdentityContext,
): string | null {
  return computeTreatmentIdentity(run, context).treatment_key;
}

function summarizePayloadDifferences(identities: readonly TreatmentIdentity[]): string[] {
  const diffs: string[] = [];
  const check = (label: string, selector: (p: TreatmentIdentityPayload) => unknown) => {
    const distinct = new Set(identities.map(id => canonicalJson(selector(id.payload))));
    if (distinct.size > 1) diffs.push(label);
  };
  check('source_digest', p => p.source_digest);
  check('command', p => p.command);
  check('eval_command', p => p.eval_command);
  check('parameters', p => p.parameters);
  check('parameter_bindings', p => p.parameter_bindings);
  check('checkpoint_ref', p => p.checkpoint_input);
  check('protocol', p => p.protocol);
  check('split_digest', p => p.split_digest);
  check('evaluation_role', p => p.evaluation_role);
  check('metric/direction', p => [p.metric, p.direction]);
  check('protocol_epoch', p => p.protocol_epoch);
  check('metrics_file/metrics_regex', p => [p.metrics_file, p.metrics_regex]);
  check('job_kind', p => p.job_kind);
  return diffs;
}

/**
 * Verify that all runs in a group have resolvable, identical treatment identities.
 */
export function checkTreatmentGroupConsistency<
  T extends Pick<RunRecord, 'id' | 'spec' | 'provenance' | 'protocol_epoch'>,
>(runs: readonly T[], context?: TreatmentIdentityContext): TreatmentGroupCheckResult {
  if (runs.length === 0) {
    return {
      consistent: true,
      resolvable: true,
      treatment_key: null,
      distinct_treatment_keys: [],
      unresolvable_run_ids: [],
      reasons: [],
    };
  }

  const identities = runs.map(run => ({ run, identity: computeTreatmentIdentity(run, context) }));
  const unresolvable = identities.filter(x => !x.identity.resolvable);
  const distinctIds = [...new Set(identities.map(x => x.identity.treatment_key).filter((id): id is string => id !== null))];
  const reasons: string[] = [];

  if (unresolvable.length > 0) {
    const details = unresolvable
      .map(x => `${x.run.id} (${x.identity.unresolved_reasons.join(', ')})`)
      .join('; ');
    reasons.push(`Unresolvable treatment identity for run(s): ${details}`);
  }

  if (distinctIds.length > 1) {
    const diffFields = summarizePayloadDifferences(identities.map(x => x.identity));
    const suffix = diffFields.length > 0 ? ` (differing fields: ${diffFields.join(', ')})` : '';
    reasons.push(
      `Runs belong to ${distinctIds.length} distinct treatments${suffix}; multi-seed confirmation requires one consistent treatment`,
    );
  }

  const resolvable = unresolvable.length === 0;
  const consistent = resolvable && distinctIds.length === 1;
  return {
    consistent,
    resolvable,
    treatment_key: consistent ? distinctIds[0]! : null,
    distinct_treatment_keys: distinctIds,
    unresolvable_run_ids: unresolvable.map(x => x.run.id),
    reasons,
  };
}

/**
 * Partition runs into deterministic groups by versioned `treatment_key`,
 * separating unresolvable runs explicitly instead of dropping them silently.
 */
export function groupRunsByTreatment<
  T extends Pick<RunRecord, 'id' | 'spec' | 'provenance' | 'protocol_epoch'>,
>(runs: readonly T[], context?: TreatmentIdentityContext): TreatmentGroupingResult<T> {
  const byId = new Map<string, TreatmentGroup<T>>();
  const unresolvable: Array<{ run: T; reasons: string[] }> = [];

  for (const run of runs) {
    const identity = computeTreatmentIdentity(run, context);
    if (!identity.resolvable || !identity.treatment_key || !identity.payload.source_digest) {
      unresolvable.push({ run, reasons: identity.unresolved_reasons });
      continue;
    }
    const existing = byId.get(identity.treatment_key);
    if (existing) {
      existing.runs.push(run);
    } else {
      byId.set(identity.treatment_key, {
        treatment_key: identity.treatment_key,
        source_digest: identity.payload.source_digest,
        runs: [run],
      });
    }
  }

  return {
    groups: [...byId.values()],
    unresolvable,
  };
}

/**
 * Apply a predeclared, deterministic replicate rule for duplicate completed seeds
 * within a single treatment group. Never selects by metric value.
 */
export function resolveSeedReplicates<
  T extends Pick<RunRecord, 'id' | 'created_at' | 'spec'>,
>(runs: readonly T[], policy: TreatmentRetryPolicy = 'reject'): SeedReplicateResolution<T> {
  const bySeed = new Map<number, T[]>();
  const unseeded: T[] = [];

  for (const run of runs) {
    if (typeof run.spec.seed === 'number' && Number.isInteger(run.spec.seed)) {
      const bucket = bySeed.get(run.spec.seed) ?? [];
      bucket.push(run);
      bySeed.set(run.spec.seed, bucket);
    } else {
      unseeded.push(run);
    }
  }

  const duplicateSeeds: number[] = [];
  const selected: T[] = [];
  const droppedRetries: T[] = [];
  const reasons: string[] = [];

  const sortedSeeds = [...bySeed.keys()].sort((a, b) => a - b);
  for (const seed of sortedSeeds) {
    const bucket = bySeed.get(seed)!;
    if (bucket.length === 1) {
      selected.push(bucket[0]!);
      continue;
    }
    duplicateSeeds.push(seed);
    const ordered = [...bucket].sort((a, b) => {
      const timeCmp = (a.created_at ?? '').localeCompare(b.created_at ?? '');
      return timeCmp !== 0 ? timeCmp : a.id.localeCompare(b.id);
    });
    if (policy === 'first_completed') {
      selected.push(ordered[0]!);
      droppedRetries.push(...ordered.slice(1));
    } else if (policy === 'latest_completed') {
      selected.push(ordered.at(-1)!);
      droppedRetries.push(...ordered.slice(0, -1));
    } else {
      // 'reject': keep all entries visible, mark resolution failed.
      selected.push(...ordered);
    }
  }

  selected.push(...unseeded);

  if (runs.some(r => r.spec.purpose === 'confirmation') && runs.some(r => r.spec.purpose !== 'confirmation')) {
    reasons.push('Non-confirmation or unlabelled runs cannot supply confirmation seeds');
  }
  if (duplicateSeeds.length > 0 && policy === 'reject') {
    reasons.push(
      `Duplicate seed(s) [${duplicateSeeds.join(', ')}] in treatment group; confirmation requires exactly one observation per seed`,
    );
  }

  return {
    ok: reasons.length === 0,
    selected,
    duplicate_seeds: duplicateSeeds,
    dropped_retries: droppedRetries,
    unseeded_runs: unseeded,
    policy,
    reasons,
  };
}

/**
 * Separate explicit `purpose === 'confirmation'` runs from non-confirmation runs
 * within a treatment bucket so disjoint exploration/confirmation cohorts are not
 * silently mixed during automatic discovery.
 */
export function splitConfirmationCohort<T extends Pick<RunRecord, 'spec'>>(
  runs: readonly T[],
): { confirmation: T[]; nonConfirmation: T[] } {
  const confirmation: T[] = [];
  const nonConfirmation: T[] = [];
  for (const run of runs) {
    if (run.spec.purpose === 'confirmation') confirmation.push(run);
    else nonConfirmation.push(run);
  }
  return { confirmation, nonConfirmation };
}
