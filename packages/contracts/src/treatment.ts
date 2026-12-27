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
  /** Versioned digest key (`trt_v1:<64-hex>`) when resolvable, or `null` when unresolvable. */
  treatment_id: string | null;
  /** True when all required identity components are present and well-formed. */
  resolvable: boolean;
  /** Human-readable reasons when `resolvable === false`. */
  unresolved_reasons: string[];
  /** Canonical structured payload hashed to produce `treatment_id`. */
  payload: TreatmentIdentityPayload;
}

export type TreatmentRunInput = Pick<RunRecord, 'spec' | 'provenance' | 'protocol_epoch'>;

export interface TreatmentGroupCheckResult {
  consistent: boolean;
  resolvable: boolean;
  treatment_id: string | null;
  distinct_treatment_ids: string[];
  unresolvable_run_ids: string[];
  reasons: string[];
}

export interface TreatmentGroup<T> {
  treatment_id: string;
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

// ---------------------------------------------------------------------------
// Pure-TS UTF-8 + FIPS 180-4 SHA-256 (zero runtime deps, zero node:* imports)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Bytes(input: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let cp = input.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

function sha256Hex(input: string): string {
  const msg = utf8Bytes(input);
  const bitLen = msg.length * 8;
  const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const view = new DataView(buf.buffer);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hi, false);
  view.setUint32(paddedLen - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => v.toString(16).padStart(8, '0')).join('');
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
  const treatment_id = resolvable ? `trt_v${TREATMENT_IDENTITY_VERSION}:${sha256Hex(canonicalJson(payload))}` : null;

  return {
    version: TREATMENT_IDENTITY_VERSION,
    treatment_id,
    resolvable,
    unresolved_reasons: unresolved,
    payload,
  };
}

/**
 * Convenience helper returning the versioned `treatment_id` key (or `null` when unresolvable).
 * Intended for retention pinning, grouping, and lookup tables.
 */
export function treatmentKeyForRun(
  run: TreatmentRunInput,
  context?: TreatmentIdentityContext,
): string | null {
  return computeTreatmentIdentity(run, context).treatment_id;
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
      treatment_id: null,
      distinct_treatment_ids: [],
      unresolvable_run_ids: [],
      reasons: [],
    };
  }

  const identities = runs.map(run => ({ run, identity: computeTreatmentIdentity(run, context) }));
  const unresolvable = identities.filter(x => !x.identity.resolvable);
  const distinctIds = [...new Set(identities.map(x => x.identity.treatment_id).filter((id): id is string => id !== null))];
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
    treatment_id: consistent ? distinctIds[0]! : null,
    distinct_treatment_ids: distinctIds,
    unresolvable_run_ids: unresolvable.map(x => x.run.id),
    reasons,
  };
}

/**
 * Partition runs into deterministic groups by versioned `treatment_id`,
 * separating unresolvable runs explicitly instead of dropping them silently.
 */
export function groupRunsByTreatment<
  T extends Pick<RunRecord, 'id' | 'spec' | 'provenance' | 'protocol_epoch'>,
>(runs: readonly T[], context?: TreatmentIdentityContext): TreatmentGroupingResult<T> {
  const byId = new Map<string, TreatmentGroup<T>>();
  const unresolvable: Array<{ run: T; reasons: string[] }> = [];

  for (const run of runs) {
    const identity = computeTreatmentIdentity(run, context);
    if (!identity.resolvable || !identity.treatment_id || !identity.payload.source_digest) {
      unresolvable.push({ run, reasons: identity.unresolved_reasons });
      continue;
    }
    const existing = byId.get(identity.treatment_id);
    if (existing) {
      existing.runs.push(run);
    } else {
      byId.set(identity.treatment_id, {
        treatment_id: identity.treatment_id,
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

  if (runs.some(r => r.spec.purpose === 'confirmation') && runs.some(r => r.spec.purpose === 'exploration')) {
    reasons.push('Exploration cannot supply missing confirmation seeds');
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
