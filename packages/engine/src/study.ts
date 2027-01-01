import { evaluationRole, validateStudyObjective, type StudyObjective } from '@mlstack/contracts';
import { needsWorkerReview } from './backend.js';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep, isAbsolute } from 'node:path';
import {
  TREATMENT_IDENTITY_VERSION,
  checkTreatmentGroupConsistency,
  computeEffectiveCommand,
  groupRunsByTreatment,
  inferSplitRole,
  resolveEvidenceProvenance,
  resolveJobKind,
  resolveSeedReplicates,
  resolveStudyWorkflowMode,
  splitConfirmationCohort,
  treatmentKeyForRun,
  validateExperimentProposal,
  validateProtocol,
  validateSha256SplitDigest,
  validateStartupCheckSpec,
  validateStudyParameterSchema,
  validateValidationSplitRole,
  type CheckpointRef,
  type ComparabilityTier,
  type PromotionKind,
  type PromotionReadiness,
  type PromotionWarningCode,
  type Protocol,
  type RunSpec,
  type StartupCheckSpec,
  type SteeringNote,
  type StudyParameterSchema,
  type StudyStatus,
  type TreatmentIdentityContext,
  type TreatmentRetryPolicy,
} from '@mlstack/contracts';
import { Store, id, now } from './store.js';
import { reconcileLocalJob } from './backend.js';
import { StudyTransitionError, assertDispatchLease, recordStudyTransition, snapshotStudyTransitionState } from './controller-lease.js';
import { resolveHostMachineId } from './backend.js';
import { comparisonFacts, finalPrimaryMetric, metricPoints } from './core.js';
import { verifyCheckpointRef } from './evidence.js';
import { assertNoSecretPathSegments, assertSafeProjectPath } from './path-safety.js';
import { provenance, executionDigest, projectPath, validateSpec } from './provenance.js';
import { verifyWorkerIsolation, type SandboxCapabilities, type WorkerIsolationCheckResult } from './sandbox.js';
import { resolveStudyConcurrency, getSlotPoolStatus, resolveJobDeviceOwnership } from './scheduler.js';
export { resolveStudyConcurrency, type StudyConcurrencyInfo } from './scheduler.js';
import {
  externalGrantFilePath,
  generateGrantId,
  readExternalStudyGrant,
  revokeExternalStudyGrant,
  studyApprovalDigest,
  verifyStudyGrantAuthority,
  writeExternalStudyGrant,
  type ExternalStudyGrantRecord,
  type GrantApproverChannel,
  type StudyGrantVerification,
} from './study-grants.js';
export { studyApprovalDigest } from './study-grants.js';
import {
  createRunWorktree,
  createStudyBaseRef,
  gitIgnoredEntries,
  gitRefExists,
  gitStatusEntries,
  parseNumstat,
  removeRunWorktree,
  resolveSymlinkCacheSource,
  studyBaseRefName,
  validateRelativeWorktreePath,
} from './worktree.js';
import type { AutonomousStudyConfig, Job, Run, SandboxConfig, Study, UnlockProposal, WatchdogConfig } from './types.js';

export interface PromotionComparisonInput {
  compatibility: 'comparable' | 'not_directly_comparable' | 'insufficient_information';
  comparability_tier?: ComparabilityTier;
  paired?: boolean;
  warnings?: string[];
  reasons: string[];
  direction: 'maximize' | 'minimize';
  baseline_mean: number | null;
  candidate_mean: number | null;
  delta: number | null;
  n: number;
  paired_permutation_p_value?: number | null;
  min_achievable_permutation_p_value?: number | null;
  bootstrap_ci?: { lower: number; upper: number } | null;
}

export interface PromotionGateOptions {
  allowBaselineEstablishment?: boolean;
  strictAuto?: boolean;
  retryPolicy?: TreatmentRetryPolicy;
  treatmentContext?: TreatmentIdentityContext;
}

function treatmentId(key: string): string {
  return `trt_v${TREATMENT_IDENTITY_VERSION}:${createHash('sha256').update(key).digest('hex')}`;
}

export function studyTreatmentContext(study: Study, override?: TreatmentIdentityContext): TreatmentIdentityContext {
  return {
    command_template: study.config?.command_template ?? null,
    eval_command_template: study.config?.eval_command_template ?? null,
    parameter_schema: study.config?.parameter_schema ?? null,
    ...override,
  };
}

export type PromotionComparator = (
  store: Store,
  baselineRunIds: string[],
  candidateRunIds: string[],
) => PromotionComparisonInput;

let registeredPromotionComparator: PromotionComparator | null = null;

/** Register an external statistical comparator (e.g. from `@mlstack/evaluate`) for promotion gates. */
export function registerPromotionComparator(comparator: PromotionComparator | null): void {
  registeredPromotionComparator = comparator;
}

export function defaultPromotionComparison(
  store: Store,
  baselineRunIds: string[],
  candidateRunIds: string[],
): PromotionComparisonInput {
  if (!baselineRunIds.length || !candidateRunIds.length) {
    throw new Error('Both baseline and candidate run IDs are required');
  }
  const uniqueBase = new Set(baselineRunIds);
  const uniqueCand = new Set(candidateRunIds);
  if (uniqueBase.size !== baselineRunIds.length || uniqueCand.size !== candidateRunIds.length) {
    throw new Error('Duplicate run IDs are not allowed within baseline or candidate groups');
  }
  for (const runId of uniqueBase) {
    if (uniqueCand.has(runId)) throw new Error(`Run ${runId} cannot appear in both baseline and candidate groups`);
  }

  const baselineRuns = baselineRunIds.map(runId => store.run(runId));
  const candidateRuns = candidateRunIds.map(runId => store.run(runId));
  const allRuns = [...baselineRuns, ...candidateRuns];

  // Hard refusal on cross-epoch comparisons.
  const epochs = [...new Set(allRuns.map(r => r.protocol_epoch ?? 1))];
  if (epochs.length > 1) {
    throw new Error(`Refusing cross-epoch comparison: runs span protocol_epoch values [${epochs.join(', ')}]`);
  }

  const firstBase = baselineRuns[0]!;
  const reasons: string[] = [];
  let mismatch = false;
  let missing = false;

  for (const field of ['dataset', 'split', 'evaluation'] as const) {
    const nonNull = new Set(allRuns.map(r => r.spec.protocol[field]).filter((v): v is string => !!v));
    if (nonNull.size > 1) {
      mismatch = true;
      reasons.push(`Different ${field}: ${[...nonNull].join(' / ')}`);
    }
    if (allRuns.some(r => !r.spec.protocol[field])) {
      missing = true;
      reasons.push(`Unknown ${field} identity`);
    }
  }
  const metricsSet = new Set(allRuns.map(r => `${r.spec.metric}::${r.spec.direction}`));
  if (metricsSet.size > 1) {
    mismatch = true;
    reasons.push('Different primary metric or optimization direction');
  }
  for (const run of allRuns.slice(1)) {
    const facts = comparisonFacts(store, firstBase.id, run.id);
    if (facts.compatibility === 'not_directly_comparable') {
      mismatch = true;
      reasons.push(...facts.reasons);
    } else if (facts.compatibility === 'insufficient_information') {
      missing = true;
      reasons.push(...facts.reasons);
    }
  }

  const warnings: string[] = [];
  const reportedIds = allRuns.filter(r => resolveEvidenceProvenance(r) === 'reported').map(r => r.id);
  const importedIds = allRuns.filter(r => resolveEvidenceProvenance(r) === 'imported').map(r => r.id);
  if (reportedIds.length > 0) {
    warnings.push(`Unverified reported evidence included (${reportedIds.join(', ')}); claims are not Engine-verified`);
  }
  if (importedIds.length > 0) {
    warnings.push(`External imported evidence included (${importedIds.join(', ')}); verify provenance before promotion`);
  }
  const provSet = new Set(allRuns.map(r => resolveEvidenceProvenance(r)));
  if (provSet.size > 1) {
    warnings.push(`Mixed evidence provenance: ${[...provSet].join(' / ')}`);
  }
  const splitDigests = new Set(allRuns.map(r => r.spec.split_digest).filter((v): v is string => !!v));
  if (splitDigests.size > 1) {
    mismatch = true;
    reasons.push(`Different split_digest: ${[...splitDigests].join(' / ')}`);
  } else if (splitDigests.size === 1 && allRuns.some(r => !r.spec.split_digest)) {
    warnings.push('Partial split_digest coverage: some runs omit split_digest');
  }
  const splitRoles = new Set(allRuns.map(r => inferSplitRole(r.spec.protocol.split, r.spec.split_role)));
  if (splitRoles.size > 1) {
    warnings.push(`Holdout/split_role mismatch: ${[...splitRoles].join(' / ')}`);
  }

  const observedSteps = new Set<number>();
  const extractGroup = (runs: Run[]) => {
    const out: { seed: number | null; value: number }[] = [];
    for (const run of runs) {
      let val: number | null = null;
      if (run.ingestion === 'complete') {
        try {
          const primarySeries = metricPoints(store, run)
            .filter(p => p.name === run.spec.metric && Number.isFinite(p.value))
            .sort((a, b) => a.step - b.step);
          const finalPoint = primarySeries.at(-1) ?? null;
          if (finalPoint !== null) {
            observedSteps.add(finalPoint.step);
            val = finalPoint.value;
          }
        } catch (error) {
          missing = true;
          reasons.push(
            `Metrics evidence unreadable for ${run.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (val === null) {
        missing = true;
        reasons.push(`Primary metric unavailable for ${run.id}`);
      } else {
        out.push({ seed: run.spec.seed ?? null, value: val });
      }
      if (run.status !== 'completed') {
        missing = true;
        reasons.push(`${run.id} status is ${run.status}`);
      }
    }
    return out;
  };

  const validBase = extractGroup(baselineRuns);
  const validCand = extractGroup(candidateRuns);
  const baseVals = validBase.map(x => x.value);
  const candVals = validCand.map(x => x.value);
  const budgetDiffers = observedSteps.size > 1;
  if (budgetDiffers) {
    warnings.push(`Different evaluation step/budget across runs: ${[...observedSteps].sort((a, b) => a - b).join(' vs ')}`);
  }

  let paired = false;
  if (
    validBase.length === validCand.length &&
    validBase.length > 0 &&
    validBase.every(x => x.seed !== null) &&
    validCand.every(x => x.seed !== null)
  ) {
    const baseSeeds = validBase.map(x => x.seed!).sort((a, b) => a - b);
    const candSeeds = validCand.map(x => x.seed!).sort((a, b) => a - b);
    if (baseSeeds.every((s, i) => s === candSeeds[i]) && new Set(baseSeeds).size === baseSeeds.length) {
      paired = true;
    }
  }
  if (!paired && validBase.length > 0 && validCand.length > 0) {
    const anyMissingSeed = validBase.some(x => x.seed === null) || validCand.some(x => x.seed === null);
    warnings.push(
      anyMissingSeed
        ? 'Unpaired comparison: one or more runs omit seed declarations'
        : 'Unpaired comparison: baseline and candidate seed sets do not match',
    );
  }

  const compatibility = mismatch
    ? 'not_directly_comparable'
    : missing
      ? 'insufficient_information'
      : 'comparable';
  const anyDeclaredSeed = validBase.some(x => x.seed !== null) || validCand.some(x => x.seed !== null);
  const unpairedWithSeedsOrMulti = !paired && (validBase.length > 1 || validCand.length > 1 || anyDeclaredSeed);
  const comparability_tier: ComparabilityTier = compatibility !== 'comparable'
    ? 'unmatched'
    : budgetDiffers
      ? 'label_matched_budget_differs'
      : unpairedWithSeedsOrMulti
        ? 'label_matched_unpaired'
        : 'strict_matched';
  const n = Math.min(baseVals.length, candVals.length);
  const minAchievablePermP = compatibility !== 'not_directly_comparable' && paired && n >= 2
    ? (n <= 12 ? Math.round((2 / (1 << n)) * 1e6) / 1e6 : Math.round((1 / 2001) * 1e6) / 1e6)
    : null;
  if (minAchievablePermP !== null && minAchievablePermP >= 0.05) {
    warnings.push(
      `Exact two-sided paired permutation test at n=${n} has minimum achievable p=${minAchievablePermP} (>= 0.05); n >= 6 is required for exact p < 0.05`,
    );
  }
  const baseline_mean = baseVals.length > 0 ? baseVals.reduce((a, b) => a + b, 0) / baseVals.length : null;
  const candidate_mean = candVals.length > 0 ? candVals.reduce((a, b) => a + b, 0) / candVals.length : null;
  const delta = baseline_mean !== null && candidate_mean !== null && compatibility !== 'not_directly_comparable'
    ? candidate_mean - baseline_mean
    : null;
  return {
    compatibility,
    comparability_tier,
    paired,
    warnings: [...new Set(warnings)],
    reasons: [...new Set(reasons)],
    direction: firstBase.spec.direction,
    baseline_mean,
    candidate_mean,
    delta,
    n,
    paired_permutation_p_value: null,
    min_achievable_permutation_p_value: minAchievablePermP,
    bootstrap_ci: null,
  };
}

export const MAX_IMMUTABLE_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB — lock small eval/split scripts & manifests, never multi-GB datasets.

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

function resolveGitCommitSha(repoRoot: string, ref: string): string {
  try {
    return execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw new Error(`Git ref is missing or unreadable: ${ref}`);
  }
}

function resolveCanonicalStudyBranch(repoRoot: string, study: Study): {
  branchName: string;
  fullRef: string;
  commitSha: string;
} {
  const canonicalBranch = studyBaseRefName(study.id);
  const canonicalFullRef = `refs/heads/${canonicalBranch}`;
  if (!study.base_ref || study.base_ref !== canonicalBranch) {
    throw new Error(
      `Refusing unlock: study.base_ref (${String(study.base_ref ?? 'null')}) must be the canonical study branch "${canonicalBranch}"`,
    );
  }
  // Reject symbolic refs masquerading as the canonical study branch (e.g. pointing to refs/heads/main).
  let isSymref = false;
  let symTarget = '';
  try {
    symTarget = execFileSync('git', ['symbolic-ref', '--quiet', canonicalFullRef], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    isSymref = true;
  } catch (err) {
    const status = (err as { status?: number } | null)?.status;
    if (status !== 1) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Refusing unlock: failed to inspect canonical study branch "${canonicalFullRef}" (${msg})`);
    }
  }
  if (isSymref) {
    throw new Error(
      `Refusing unlock: canonical study branch "${canonicalFullRef}" must be a direct branch ref, not a symbolic ref (${symTarget || 'unknown target'})`,
    );
  }
  let exactRefHash: string;
  try {
    exactRefHash = execFileSync('git', ['show-ref', '--verify', '--hash', canonicalFullRef], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw new Error(`Refusing unlock: canonical study branch "${canonicalFullRef}" does not exist`);
  }
  const commitSha = resolveGitCommitSha(repoRoot, canonicalFullRef);
  if (!exactRefHash || exactRefHash !== commitSha) {
    throw new Error(
      `Refusing unlock: canonical study branch "${canonicalFullRef}" must point directly to a commit object`,
    );
  }
  return { branchName: canonicalBranch, fullRef: canonicalFullRef, commitSha };
}

/**
 * Inspect all Git worktrees (main and linked) and fail closed if `fullBranchRef` is checked out anywhere
 * or if Git worktree/HEAD inspection fails.
 */
export function assertBranchNotCheckedOutInAnyWorktree(repoRoot: string, fullBranchRef: string): void {
  if (!fullBranchRef.startsWith('refs/heads/')) {
    throw new Error(`Refusing unlock: target ref "${fullBranchRef}" is not a canonical local branch under refs/heads/`);
  }
  let raw: string;
  try {
    raw = execFileSync('git', ['worktree', 'list', '--porcelain', '-z'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Refusing unlock: failed to inspect Git worktrees before modifying ${fullBranchRef} (${msg})`);
  }
  const tokens = raw.split('\0');
  let sawWorktree = false;
  let currentWorktree: string | null = null;
  for (const token of tokens) {
    if (token === '') {
      currentWorktree = null;
      continue;
    }
    if (token.startsWith('worktree ')) {
      sawWorktree = true;
      currentWorktree = token.slice('worktree '.length);
      continue;
    }
    if (token.startsWith('branch ')) {
      const checkedOutRef = token.slice('branch '.length);
      if (checkedOutRef === fullBranchRef) {
        const where = currentWorktree ?? repoRoot;
        throw new Error(
          `Refusing unlock: canonical study branch "${fullBranchRef}" is currently checked out in Git worktree "${where}". Check out another branch before approving unlock.`,
        );
      }
    }
  }
  if (!sawWorktree) {
    throw new Error(`Refusing unlock: Git worktree inspection returned no worktrees for ${repoRoot}`);
  }
  // Defense-in-depth: also inspect repoRoot HEAD directly so a checked-out main worktree or broken repo fails closed.
  try {
    const headRef = execFileSync('git', ['symbolic-ref', '--quiet', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (headRef === fullBranchRef) {
      throw new Error(
        `Refusing unlock: canonical study branch "${fullBranchRef}" is currently checked out in Git worktree "${repoRoot}". Check out another branch before approving unlock.`,
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Refusing unlock:')) throw error;
    try {
      execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], {
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (revErr) {
      const msg = revErr instanceof Error ? revErr.message : String(revErr);
      throw new Error(`Refusing unlock: failed to inspect repository HEAD (${msg})`);
    }
  }
}

function resolveRootRunSourceDigest(store: Store, rootRunId: string | null | undefined): string | null {
  if (!rootRunId) return null;
  try {
    return store.run(rootRunId).provenance?.source_digest ?? null;
  } catch {
    return null;
  }
}

export interface CreateAutonomousStudyInput {
  title: string;
  hypothesis: string;
  command_template: string[];
  eval_command_template?: string[];
  metric?: string;
  direction?: 'maximize' | 'minimize';
  protocol?: Protocol;
  split_digest?: string;
  split_role?: 'validation';
  immutable_paths: string[];
  mutable_paths: string[];
  allowed_output_paths?: string[];
  symlink_caches?: Record<string, string>;
  max_runs: number;
  max_wall_time_sec: number;
  max_total_wall_time_sec: number;
  max_elapsed_sec?: number;
  confirmation_seeds?: number[];
  promote_after_seeds?: number;
  promote_require_ci?: boolean;
  allow_budget_mismatch?: boolean;
  keep_top_k?: number;
  auto_prune?: boolean;
  auto_promote?: boolean;
  warn_eval_peeks?: number;
  max_concurrent_runs?: number;
  sandbox?: SandboxConfig;
  sinks?: string[];
  watchdogs?: WatchdogConfig;
  parameter_schema?: StudyParameterSchema;
  startup_check_command_template?: string[];
  startup_check?: StartupCheckSpec;
  proposal_enforcement?: 'observe' | 'enforce';
  grant_ttl_sec?: number;
  expires_at?: string | null;
  objective?: StudyObjective;
  reserved_confirmations?: number;
  allowed_tools?: string[];
  allowed_device_ids?: string[];
  root_run_id?: string;
}

function validatePathList(paths: unknown, label: string): string[] {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error(`${label} must be a nonempty array of relative paths`);
  }
  const normalized: string[] = [];
  for (const item of paths) {
    if (typeof item !== 'string' || !item.trim() || item !== item.trim()) {
      throw new Error(`${label} contains an invalid path entry`);
    }
    normalized.push(validateRelativeWorktreePath(item));
  }
  if (new Set(normalized).size !== normalized.length) {
    throw new Error(`${label} must not contain duplicate paths`);
  }
  return normalized.sort();
}

export interface ValidatedAutonomousStudyConfig {
  command_template: string[];
  eval_command_template?: string[];
  metric?: string;
  direction?: 'maximize' | 'minimize';
  protocol?: Protocol;
  split_digest?: string;
  split_role?: 'validation';
  immutable_paths: string[];
  mutable_paths: string[];
  allowed_output_paths?: string[];
  symlink_caches?: Record<string, string>;
  max_runs: number;
  max_wall_time_sec: number;
  max_total_wall_time_sec: number;
  max_elapsed_sec?: number;
  confirmation_seeds?: number[];
  promote_after_seeds?: number;
  promote_require_ci?: boolean;
  allow_budget_mismatch?: boolean;
  keep_top_k?: number;
  auto_prune?: boolean;
  auto_promote?: boolean;
  warn_eval_peeks?: number;
  max_concurrent_runs?: number;
  sandbox?: SandboxConfig;
  sinks?: string[];
  watchdogs?: WatchdogConfig;
  parameter_schema?: StudyParameterSchema;
  startup_check_command_template?: string[];
  startup_check?: StartupCheckSpec;
  proposal_enforcement?: 'observe' | 'enforce';
  grant_ttl_sec?: number;
  expires_at?: string | null;
  objective?: StudyObjective;
  reserved_confirmations?: number;
  allowed_tools?: string[];
  allowed_device_ids?: string[];
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

const SANDBOX_CONFIG_KEYS = new Set([
  'mode',
  'allow_network',
  'memory_max',
  'cpu_quota',
  'tasks_max',
]);

const WATCHDOG_CONFIG_KEYS = new Set([
  'heartbeat_interval_ms',
  'startup_grace_sec',
  'idle_window_sec',
  'nan_inf_enabled',
  'oom_enabled',
  'divergence_enabled',
  'flatline_steps',
  'enable_baseline_pruning',
  'prune_after_fraction',
  'prune_margin_fraction',
  'baseline_prune_align',
  'asha_rungs',
]);

const PERSISTED_ONLY_STUDY_CONFIG_KEYS = [
  'immutable_digest',
  'approved_at',
  'approval_digest',
  'grant_id',
  'grant_expires_at',
  'grant_revoked_at',
  'grant_revoked_reason',
] as const;

export function validateSandboxConfig(raw: unknown): SandboxConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('sandbox must be a non-null object when specified');
  }
  const sb = raw as Record<string, unknown>;
  for (const key of Object.keys(sb)) {
    if (!SANDBOX_CONFIG_KEYS.has(key)) {
      throw new Error(`Unknown sandbox field: ${key}`);
    }
  }
  const out: SandboxConfig = {};
  if (sb.mode !== undefined) {
    if (sb.mode !== 'auto' && sb.mode !== 'required' && sb.mode !== 'off') {
      throw new Error('sandbox.mode must be auto, required, or off');
    }
    out.mode = sb.mode;
  }
  if (sb.allow_network !== undefined) {
    if (typeof sb.allow_network !== 'boolean') {
      throw new Error('sandbox.allow_network must be a boolean');
    }
    out.allow_network = sb.allow_network;
  }
  if (sb.memory_max !== undefined) {
    if (typeof sb.memory_max !== 'string' || !sb.memory_max.trim() || /[\0\r\n]/.test(sb.memory_max)) {
      throw new Error('sandbox.memory_max must be a nonempty single-line string');
    }
    out.memory_max = sb.memory_max.trim();
  }
  if (sb.cpu_quota !== undefined) {
    if (typeof sb.cpu_quota !== 'string' || !sb.cpu_quota.trim() || /[\0\r\n]/.test(sb.cpu_quota)) {
      throw new Error('sandbox.cpu_quota must be a nonempty single-line string');
    }
    out.cpu_quota = sb.cpu_quota.trim();
  }
  if (sb.tasks_max !== undefined) {
    if (typeof sb.tasks_max !== 'number' || !Number.isSafeInteger(sb.tasks_max) || sb.tasks_max < 1) {
      throw new Error('sandbox.tasks_max must be a positive integer');
    }
    out.tasks_max = sb.tasks_max;
  }
  return out;
}

export function validateWatchdogConfig(raw: unknown): WatchdogConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('watchdogs must be a non-null object when specified');
  }
  const wd = raw as Record<string, unknown>;
  for (const key of Object.keys(wd)) {
    if (!WATCHDOG_CONFIG_KEYS.has(key)) {
      throw new Error(`Unknown watchdogs field: ${key}`);
    }
  }
  const out: WatchdogConfig = {};
  if (wd.heartbeat_interval_ms !== undefined) {
    if (
      typeof wd.heartbeat_interval_ms !== 'number' ||
      !Number.isInteger(wd.heartbeat_interval_ms) ||
      wd.heartbeat_interval_ms < 2000 ||
      wd.heartbeat_interval_ms > 5000
    ) {
      throw new Error('watchdogs.heartbeat_interval_ms must be an integer between 2000 and 5000');
    }
    out.heartbeat_interval_ms = wd.heartbeat_interval_ms;
  }
  if (wd.startup_grace_sec !== undefined) {
    if (
      typeof wd.startup_grace_sec !== 'number' ||
      !Number.isFinite(wd.startup_grace_sec) ||
      wd.startup_grace_sec < 0 ||
      wd.startup_grace_sec > 604800
    ) {
      throw new Error('watchdogs.startup_grace_sec must be a finite number between 0 and 604800');
    }
    out.startup_grace_sec = wd.startup_grace_sec;
  }
  if (wd.idle_window_sec !== undefined) {
    if (
      typeof wd.idle_window_sec !== 'number' ||
      !Number.isFinite(wd.idle_window_sec) ||
      wd.idle_window_sec <= 0 ||
      wd.idle_window_sec > 604800
    ) {
      throw new Error('watchdogs.idle_window_sec must be a finite number > 0 and <= 604800');
    }
    out.idle_window_sec = wd.idle_window_sec;
  }
  if (wd.nan_inf_enabled !== undefined) {
    if (typeof wd.nan_inf_enabled !== 'boolean') {
      throw new Error('watchdogs.nan_inf_enabled must be a boolean');
    }
    out.nan_inf_enabled = wd.nan_inf_enabled;
  }
  if (wd.oom_enabled !== undefined) {
    if (typeof wd.oom_enabled !== 'boolean') {
      throw new Error('watchdogs.oom_enabled must be a boolean');
    }
    out.oom_enabled = wd.oom_enabled;
  }
  if (wd.divergence_enabled !== undefined) {
    if (typeof wd.divergence_enabled !== 'boolean') {
      throw new Error('watchdogs.divergence_enabled must be a boolean');
    }
    out.divergence_enabled = wd.divergence_enabled;
  }
  if (wd.flatline_steps !== undefined) {
    if (
      typeof wd.flatline_steps !== 'number' ||
      !Number.isSafeInteger(wd.flatline_steps) ||
      (wd.flatline_steps !== 0 && wd.flatline_steps < 4)
    ) {
      throw new Error('watchdogs.flatline_steps must be 0 (disabled) or an integer >= 4');
    }
    out.flatline_steps = wd.flatline_steps;
  }
  if (wd.enable_baseline_pruning !== undefined) {
    if (typeof wd.enable_baseline_pruning !== 'boolean') {
      throw new Error('watchdogs.enable_baseline_pruning must be a boolean');
    }
    out.enable_baseline_pruning = wd.enable_baseline_pruning;
  }
  if (wd.prune_after_fraction !== undefined) {
    if (
      typeof wd.prune_after_fraction !== 'number' ||
      !Number.isFinite(wd.prune_after_fraction) ||
      wd.prune_after_fraction <= 0 ||
      wd.prune_after_fraction > 1
    ) {
      throw new Error('watchdogs.prune_after_fraction must be a finite number > 0 and <= 1');
    }
    out.prune_after_fraction = wd.prune_after_fraction;
  }
  if (wd.prune_margin_fraction !== undefined) {
    if (
      typeof wd.prune_margin_fraction !== 'number' ||
      !Number.isFinite(wd.prune_margin_fraction) ||
      wd.prune_margin_fraction < 0
    ) {
      throw new Error('watchdogs.prune_margin_fraction must be a finite number >= 0');
    }
    out.prune_margin_fraction = wd.prune_margin_fraction;
  }
  if (wd.baseline_prune_align !== undefined) {
    if (wd.baseline_prune_align !== 'step' && wd.baseline_prune_align !== 'wall_time') {
      throw new Error("watchdogs.baseline_prune_align must be 'step' or 'wall_time'");
    }
    out.baseline_prune_align = wd.baseline_prune_align;
  }
  if (wd.asha_rungs !== undefined) {
    if (!Array.isArray(wd.asha_rungs)) {
      throw new Error('watchdogs.asha_rungs must be an array of finite budget fractions strictly between 0 and 1');
    }
    const rungs: number[] = [];
    for (const rung of wd.asha_rungs) {
      if (typeof rung !== 'number' || !Number.isFinite(rung) || rung <= 0 || rung >= 1) {
        throw new Error('watchdogs.asha_rungs entries must be finite numbers strictly between 0 and 1');
      }
      rungs.push(rung);
    }
    out.asha_rungs = rungs;
  }
  return out;
}

function validateCommonAutonomousStudyConfig(raw: unknown): ValidatedAutonomousStudyConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Autonomous study configuration must be a non-null object');
  }
  const cfg = raw as Record<string, unknown>;

  if (
    !Array.isArray(cfg.command_template) ||
    cfg.command_template.length === 0 ||
    cfg.command_template.some(x => typeof x !== 'string' || !x || x.includes('\0')) ||
    !(cfg.command_template[0] as string).trim()
  ) {
    throw new Error('command_template must be a nonempty array of strings');
  }
  const command_template = [...(cfg.command_template as string[])];

  let eval_command_template: string[] | undefined;
  if (cfg.eval_command_template !== undefined) {
    if (
      !Array.isArray(cfg.eval_command_template) ||
      cfg.eval_command_template.length === 0 ||
      cfg.eval_command_template.some(x => typeof x !== 'string' || !x || x.includes('\0')) ||
      !(cfg.eval_command_template[0] as string).trim()
    ) {
      throw new Error('eval_command_template must be a nonempty array of strings');
    }
    eval_command_template = [...(cfg.eval_command_template as string[])];
  }

  const immutable_paths = validatePathList(cfg.immutable_paths, 'immutable_paths');
  const mutable_paths = validatePathList(cfg.mutable_paths, 'mutable_paths');
  for (const imm of immutable_paths) {
    if (pathMatchesTier(imm, mutable_paths)) {
      throw new Error(`Path cannot be in both immutable_paths and mutable_paths: ${imm}`);
    }
  }
  for (const mut of mutable_paths) {
    if (pathMatchesTier(mut, immutable_paths)) {
      throw new Error(`Path cannot be in both immutable_paths and mutable_paths: ${mut}`);
    }
  }

  let allowed_output_paths: string[] | undefined;
  if (cfg.allowed_output_paths !== undefined) {
    if (!Array.isArray(cfg.allowed_output_paths)) {
      throw new Error('allowed_output_paths must be an array of relative paths');
    }
    allowed_output_paths = [];
    for (const item of cfg.allowed_output_paths) {
      if (typeof item !== 'string' || !item.trim() || item !== item.trim()) {
        throw new Error('allowed_output_paths contains an invalid path entry');
      }
      allowed_output_paths.push(validateRelativeWorktreePath(item));
    }
  }

  let symlink_caches: Record<string, string> | undefined;
  if (cfg.symlink_caches !== undefined) {
    if (!cfg.symlink_caches || typeof cfg.symlink_caches !== 'object' || Array.isArray(cfg.symlink_caches)) {
      throw new Error('symlink_caches must be a plain object mapping relative targets to host paths');
    }
    symlink_caches = {};
    for (const [relTarget, hostSource] of Object.entries(cfg.symlink_caches as Record<string, unknown>)) {
      if (!relTarget.trim() || relTarget !== relTarget.trim()) {
        throw new Error(`symlink_caches contains an invalid relative target: ${relTarget}`);
      }
      const clean = validateRelativeWorktreePath(relTarget);
      if (
        pathMatchesTier(clean, immutable_paths) ||
        pathMatchesTier(clean, mutable_paths) ||
        immutable_paths.some(p => pathMatchesTier(p, [clean])) ||
        mutable_paths.some(p => pathMatchesTier(p, [clean]))
      ) {
        throw new Error(`symlink_caches target cannot overlap immutable_paths or mutable_paths: ${clean}`);
      }
      if (typeof hostSource !== 'string' || !hostSource.trim() || hostSource.includes('\0')) {
        throw new Error(`symlink_caches host source for "${clean}" must be a nonempty string`);
      }
      symlink_caches[clean] = hostSource;
    }
  }

  let metric: string | undefined;
  if (cfg.metric !== undefined) {
    if (typeof cfg.metric !== 'string' || !cfg.metric.trim() || cfg.metric.includes('\0')) {
      throw new Error('metric must be a nonempty string when specified');
    }
    metric = cfg.metric.trim();
  }

  let direction: 'maximize' | 'minimize' | undefined;
  if (cfg.direction !== undefined) {
    if (cfg.direction !== 'maximize' && cfg.direction !== 'minimize') {
      throw new Error('direction must be maximize or minimize when specified');
    }
    direction = cfg.direction;
  }

  let protocol: Protocol | undefined;
  if (cfg.protocol !== undefined) {
    protocol = validateProtocol(cfg.protocol);
  }

  let split_digest: string | undefined;
  if (cfg.split_digest !== undefined) {
    split_digest = validateSha256SplitDigest(cfg.split_digest, 'split_digest');
  }

  let split_role: 'validation' | undefined;
  if (cfg.split_role !== undefined) {
    split_role = validateValidationSplitRole(cfg.split_role, protocol, 'split_role');
  }

  if (split_digest !== undefined && protocol && evaluationRole({ protocol, split_role }) !== 'validation') {
    throw new Error(
      `Autonomous study split_digest cannot be bound to protected protocol.split "${protocol.split}"`,
    );
  }

  if (typeof cfg.max_runs !== 'number' || !Number.isInteger(cfg.max_runs) || cfg.max_runs < 1 || cfg.max_runs > 10000) {
    throw new Error('max_runs must be an integer between 1 and 10000');
  }
  if (
    typeof cfg.max_wall_time_sec !== 'number' ||
    !Number.isInteger(cfg.max_wall_time_sec) ||
    cfg.max_wall_time_sec < 1 ||
    cfg.max_wall_time_sec > 604800
  ) {
    throw new Error('max_wall_time_sec must be an integer between 1 and 604800');
  }
  if (
    typeof cfg.max_total_wall_time_sec !== 'number' ||
    !Number.isSafeInteger(cfg.max_total_wall_time_sec) ||
    cfg.max_total_wall_time_sec < cfg.max_wall_time_sec
  ) {
    throw new Error('max_total_wall_time_sec must be an integer >= max_wall_time_sec');
  }
  let max_elapsed_sec: number | undefined;
  if (cfg.max_elapsed_sec !== undefined) {
    if (
      typeof cfg.max_elapsed_sec !== 'number' ||
      !Number.isSafeInteger(cfg.max_elapsed_sec) ||
      cfg.max_elapsed_sec < cfg.max_wall_time_sec
    ) {
      throw new Error('max_elapsed_sec must be an integer >= max_wall_time_sec');
    }
    max_elapsed_sec = cfg.max_elapsed_sec;
  }
  if (
    cfg.keep_top_k !== undefined &&
    (typeof cfg.keep_top_k !== 'number' || !Number.isSafeInteger(cfg.keep_top_k) || cfg.keep_top_k < 1)
  ) {
    throw new Error(`keep_top_k must be a positive integer (got ${String(cfg.keep_top_k)})`);
  }
  if (
    cfg.promote_after_seeds !== undefined &&
    (typeof cfg.promote_after_seeds !== 'number' || !Number.isSafeInteger(cfg.promote_after_seeds) || cfg.promote_after_seeds < 1)
  ) {
    throw new Error(`promote_after_seeds must be a positive integer (got ${String(cfg.promote_after_seeds)})`);
  }
  if (
    cfg.max_concurrent_runs !== undefined &&
    (typeof cfg.max_concurrent_runs !== 'number' || !Number.isSafeInteger(cfg.max_concurrent_runs) || cfg.max_concurrent_runs < 1)
  ) {
    throw new Error(`max_concurrent_runs must be an integer >= 1 (got ${String(cfg.max_concurrent_runs)})`);
  }
  if (
    cfg.warn_eval_peeks !== undefined &&
    (typeof cfg.warn_eval_peeks !== 'number' || !Number.isSafeInteger(cfg.warn_eval_peeks) || cfg.warn_eval_peeks < 1)
  ) {
    throw new Error(`warn_eval_peeks must be a positive integer (got ${String(cfg.warn_eval_peeks)})`);
  }
  if (cfg.promote_require_ci !== undefined && typeof cfg.promote_require_ci !== 'boolean') {
    throw new Error('promote_require_ci must be a boolean when specified');
  }
  if (cfg.allow_budget_mismatch !== undefined && typeof cfg.allow_budget_mismatch !== 'boolean') {
    throw new Error('allow_budget_mismatch must be a boolean when specified');
  }
  if (cfg.auto_prune !== undefined && typeof cfg.auto_prune !== 'boolean') {
    throw new Error('auto_prune must be a boolean when specified');
  }
  if (cfg.auto_promote !== undefined && typeof cfg.auto_promote !== 'boolean') {
    throw new Error('auto_promote must be a boolean when specified');
  }

  let sandbox: SandboxConfig | undefined;
  if (cfg.sandbox !== undefined) {
    sandbox = validateSandboxConfig(cfg.sandbox);
  }

  let sinks: string[] | undefined;
  if (cfg.sinks !== undefined) {
    if (!Array.isArray(cfg.sinks) || cfg.sinks.some(s => typeof s !== 'string' || !s.trim() || s.includes('\0'))) {
      throw new Error('sinks must be an array of nonempty strings when specified');
    }
    sinks = [...new Set((cfg.sinks as string[]).map(s => s.trim()))];
  }

  let watchdogs: WatchdogConfig | undefined;
  if (cfg.watchdogs !== undefined) {
    watchdogs = validateWatchdogConfig(cfg.watchdogs);
  }

  let parameter_schema: StudyParameterSchema | undefined;
  if (cfg.parameter_schema !== undefined) {
    parameter_schema = validateStudyParameterSchema(cfg.parameter_schema);
    for (const [paramName, paramSpec] of Object.entries(parameter_schema)) {
      if (!paramSpec.flag && !(paramSpec.config_file && paramSpec.config_key)) {
        throw new Error(
          `parameter_schema["${paramName}"] must declare a CLI "flag" or both "config_file" and "config_key" so the parameter affects execution`,
        );
      }
      if (paramSpec.config_file) {
        if (!pathMatchesTier(paramSpec.config_file, mutable_paths)) {
          throw new Error(`parameter_schema["${paramName}"].config_file must be inside mutable_paths: ${paramSpec.config_file}`);
        }
        if (!paramSpec.config_file.toLowerCase().endsWith('.json')) {
          throw new Error(`parameter_schema["${paramName}"].config_file must be a .json file: ${paramSpec.config_file}`);
        }
      }
    }
  }

  let startup_check_command_template: string[] | undefined;
  if (cfg.startup_check_command_template !== undefined) {
    if (
      !Array.isArray(cfg.startup_check_command_template) ||
      cfg.startup_check_command_template.length === 0 ||
      cfg.startup_check_command_template.some(x => typeof x !== 'string' || !x || x.includes('\0')) ||
      !(cfg.startup_check_command_template[0] as string).trim()
    ) {
      throw new Error('startup_check_command_template must be a nonempty array of strings');
    }
    startup_check_command_template = [...(cfg.startup_check_command_template as string[])];
  }

  let startup_check: StartupCheckSpec | undefined;
  if (cfg.startup_check !== undefined) {
    startup_check = validateStartupCheckSpec(cfg.startup_check);
    if (startup_check.command) {
      const allowedStartupCmd = startup_check_command_template ?? command_template;
      if (!arraysEqual(startup_check.command, allowedStartupCmd)) {
        throw new Error('startup_check.command must match startup_check_command_template or command_template');
      }
    }
  }

  let proposal_enforcement: 'observe' | 'enforce' | undefined;
  if (cfg.proposal_enforcement !== undefined) {
    if (cfg.proposal_enforcement !== 'observe' && cfg.proposal_enforcement !== 'enforce') {
      throw new Error('proposal_enforcement must be observe or enforce when specified');
    }
    proposal_enforcement = cfg.proposal_enforcement;
  }

  let grant_ttl_sec: number | undefined;
  if (cfg.grant_ttl_sec !== undefined) {
    if (
      typeof cfg.grant_ttl_sec !== 'number' ||
      !Number.isInteger(cfg.grant_ttl_sec) ||
      cfg.grant_ttl_sec < 60 ||
      cfg.grant_ttl_sec > 604800
    ) {
      throw new Error('grant_ttl_sec must be an integer between 60 and 604800 seconds');
    }
    grant_ttl_sec = cfg.grant_ttl_sec;
  }

  let expires_at: string | null | undefined;
  if (cfg.expires_at !== undefined) {
    if (cfg.expires_at !== null && !isValidIsoTimestamp(cfg.expires_at)) {
      throw new Error('expires_at must be a valid ISO-8601 timestamp string or null');
    }
    expires_at = cfg.expires_at;
  }

  const objective = cfg.objective === undefined ? undefined : validateStudyObjective(cfg.objective);
  if (objective?.kind === 'quality_at_fixed_time' && cfg.max_wall_time_sec < objective.seconds)
    throw new Error('Fixed time objective requires max_wall_time_sec >= objective.seconds');
  if (objective && (!cfg.metric || !cfg.direction)) throw new Error('Objectives require a metric and direction');
  let reserved_confirmations: number | undefined;
  if (cfg.reserved_confirmations !== undefined) {
    if (
      typeof cfg.reserved_confirmations !== 'number' ||
      !Number.isInteger(cfg.reserved_confirmations) ||
      cfg.reserved_confirmations < 0 ||
      cfg.reserved_confirmations >= cfg.max_runs
    ) {
      throw new Error(
        `reserved_confirmations must be an integer between 0 and max_runs - 1 (got ${String(cfg.reserved_confirmations)} for max_runs=${cfg.max_runs})`,
      );
    }
    reserved_confirmations = cfg.reserved_confirmations;
  }

  let confirmation_seeds: number[] | undefined;
  if (cfg.confirmation_seeds !== undefined) {
    if (
      !Array.isArray(cfg.confirmation_seeds) ||
      cfg.confirmation_seeds.length === 0 ||
      cfg.confirmation_seeds.some(s => typeof s !== 'number' || !Number.isSafeInteger(s))
    ) {
      throw new Error('confirmation_seeds must be a nonempty array of integers');
    }
    if (new Set(cfg.confirmation_seeds).size !== cfg.confirmation_seeds.length) {
      throw new Error('confirmation_seeds must not contain duplicate seeds');
    }
    if (cfg.confirmation_seeds.length > cfg.max_runs) {
      throw new Error(
        `confirmation_seeds length (${cfg.confirmation_seeds.length}) exceeds max_runs (${cfg.max_runs})`,
      );
    }
    if (reserved_confirmations !== undefined && reserved_confirmations > 0 && cfg.confirmation_seeds.length !== reserved_confirmations) {
      throw new Error(
        `confirmation_seeds length (${cfg.confirmation_seeds.length}) must equal reserved_confirmations (${reserved_confirmations})`,
      );
    }
    confirmation_seeds = [...(cfg.confirmation_seeds as number[])];
  }

  let allowed_tools: string[] | undefined;
  if (cfg.allowed_tools !== undefined) {
    if (
      !Array.isArray(cfg.allowed_tools) ||
      cfg.allowed_tools.some(t => typeof t !== 'string' || !t.trim() || t !== t.trim() || /[\0\r\n]/.test(t))
    ) {
      throw new Error('allowed_tools must be an array of nonempty single-line tool names');
    }
    allowed_tools = [...new Set(cfg.allowed_tools as string[])].sort();
  }

  let allowed_device_ids: string[] | undefined;
  if (cfg.allowed_device_ids !== undefined) {
    if (
      !Array.isArray(cfg.allowed_device_ids) ||
      cfg.allowed_device_ids.length === 0 ||
      cfg.allowed_device_ids.some(d => typeof d !== 'string' || !d.trim() || d !== d.trim() || /[\0\r\n,]/.test(d))
    ) {
      throw new Error('allowed_device_ids must be a nonempty array of device ID strings');
    }
    allowed_device_ids = [...new Set(cfg.allowed_device_ids as string[])];
  }

  return {
    command_template,
    ...(eval_command_template ? { eval_command_template } : {}),
    ...(metric ? { metric } : {}),
    ...(direction ? { direction } : {}),
    ...(protocol ? { protocol } : {}),
    ...(split_digest !== undefined ? { split_digest } : {}),
    ...(split_role !== undefined ? { split_role } : {}),
    immutable_paths,
    mutable_paths,
    ...(allowed_output_paths ? { allowed_output_paths } : {}),
    ...(symlink_caches ? { symlink_caches } : {}),
    max_runs: cfg.max_runs,
    max_wall_time_sec: cfg.max_wall_time_sec,
    max_total_wall_time_sec: cfg.max_total_wall_time_sec,
    ...(max_elapsed_sec !== undefined ? { max_elapsed_sec } : {}),
    ...(confirmation_seeds !== undefined ? { confirmation_seeds } : {}),
    ...(cfg.promote_after_seeds !== undefined ? { promote_after_seeds: cfg.promote_after_seeds as number } : {}),
    ...(cfg.promote_require_ci !== undefined ? { promote_require_ci: cfg.promote_require_ci as boolean } : {}),
    ...(cfg.allow_budget_mismatch !== undefined ? { allow_budget_mismatch: cfg.allow_budget_mismatch as boolean } : {}),
    ...(cfg.keep_top_k !== undefined ? { keep_top_k: cfg.keep_top_k as number } : {}),
    ...(cfg.auto_prune !== undefined ? { auto_prune: cfg.auto_prune as boolean } : {}),
    ...(cfg.auto_promote !== undefined ? { auto_promote: cfg.auto_promote as boolean } : {}),
    ...(cfg.warn_eval_peeks !== undefined ? { warn_eval_peeks: cfg.warn_eval_peeks as number } : {}),
    ...(cfg.max_concurrent_runs !== undefined ? { max_concurrent_runs: cfg.max_concurrent_runs as number } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(sinks ? { sinks } : {}),
    ...(watchdogs ? { watchdogs } : {}),
    ...(parameter_schema ? { parameter_schema } : {}),
    ...(startup_check_command_template ? { startup_check_command_template } : {}),
    ...(startup_check ? { startup_check } : {}),
    ...(proposal_enforcement ? { proposal_enforcement } : {}),
    ...(grant_ttl_sec !== undefined ? { grant_ttl_sec } : {}),
    ...(expires_at !== undefined ? { expires_at } : {}),
    ...(objective ? { objective } : {}),
    ...(reserved_confirmations !== undefined ? { reserved_confirmations } : {}),
    ...(allowed_tools !== undefined ? { allowed_tools } : {}),
    ...(allowed_device_ids !== undefined ? { allowed_device_ids } : {}),
  };
}

/**
 * Pure validator for autonomous study creation inputs (`createAutonomousStudy`).
 * Rejects Engine-managed persisted digest/approval fields so creation inputs are never confused with persisted configs.
 */
export function validateAutonomousStudyConfig(raw: unknown): ValidatedAutonomousStudyConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Autonomous study configuration must be a non-null object');
  }
  const cfg = raw as Record<string, unknown>;
  for (const field of PERSISTED_ONLY_STUDY_CONFIG_KEYS) {
    if (cfg[field] !== undefined) {
      throw new Error(
        `Creation input must not specify persisted field "${field}" (use validatePersistedAutonomousStudyConfig for persisted study configs)`,
      );
    }
  }
  const validated = validateCommonAutonomousStudyConfig(raw);
  if (validated.protocol && evaluationRole({ protocol: validated.protocol, split_role: validated.split_role }) !== 'validation') {
    throw new Error(
      `Autonomous study protocol.split "${validated.protocol.split}" targets a protected split and cannot be bound to autonomous search`,
    );
  }
  return validated;
}

/**
 * Pure validator for persisted `AutonomousStudyConfig` records loaded from SQLite.
 * Reuses common execution config validation and strictly validates persisted `immutable_digest`,
 * `approved_at`, and `approval_digest` fields.
 */
export function validatePersistedAutonomousStudyConfig(raw: unknown): AutonomousStudyConfig {
  const common = validateCommonAutonomousStudyConfig(raw);
  const cfg = raw as Record<string, unknown>;

  if (!Object.prototype.hasOwnProperty.call(cfg, 'immutable_digest') || cfg.immutable_digest === undefined) {
    throw new Error('Persisted autonomous study configuration requires immutable_digest (64-character lowercase hex SHA-256)');
  }
  if (!isValidSha256Hex(cfg.immutable_digest)) {
    throw new Error('Persisted autonomous study configuration immutable_digest must be a 64-character lowercase hex SHA-256 digest');
  }

  if (!Object.prototype.hasOwnProperty.call(cfg, 'approved_at') || cfg.approved_at === undefined) {
    throw new Error('Persisted autonomous study configuration requires approved_at (ISO-8601 timestamp string or null)');
  }
  if (cfg.approved_at !== null && !isValidIsoTimestamp(cfg.approved_at)) {
    throw new Error('Persisted autonomous study configuration approved_at must be a valid ISO-8601 timestamp string or null');
  }

  if (!Object.prototype.hasOwnProperty.call(cfg, 'approval_digest') || cfg.approval_digest === undefined) {
    throw new Error('Persisted autonomous study configuration requires approval_digest (64-character lowercase hex SHA-256 digest or null)');
  }
  if (cfg.approval_digest !== null && !isValidSha256Hex(cfg.approval_digest)) {
    throw new Error('Persisted autonomous study configuration approval_digest must be a 64-character lowercase hex SHA-256 digest or null');
  }

  if ((cfg.approved_at === null) !== (cfg.approval_digest === null)) {
    throw new Error(
      'Persisted autonomous study configuration approved_at and approval_digest must both be null (draft) or both be non-null (approved)',
    );
  }

  if (cfg.grant_id !== undefined && cfg.grant_id !== null && (typeof cfg.grant_id !== 'string' || !cfg.grant_id.trim())) {
    throw new Error('Persisted autonomous study configuration grant_id must be a nonempty string or null');
  }
  if (cfg.grant_expires_at !== undefined && cfg.grant_expires_at !== null && !isValidIsoTimestamp(cfg.grant_expires_at)) {
    throw new Error('Persisted autonomous study configuration grant_expires_at must be a valid ISO-8601 timestamp string or null');
  }
  if (cfg.grant_revoked_at !== undefined && cfg.grant_revoked_at !== null && !isValidIsoTimestamp(cfg.grant_revoked_at)) {
    throw new Error('Persisted autonomous study configuration grant_revoked_at must be a valid ISO-8601 timestamp string or null');
  }
  if (cfg.grant_revoked_reason !== undefined && cfg.grant_revoked_reason !== null && typeof cfg.grant_revoked_reason !== 'string') {
    throw new Error('Persisted autonomous study configuration grant_revoked_reason must be a string or null');
  }

  return {
    ...common,
    immutable_digest: cfg.immutable_digest,
    approved_at: cfg.approved_at,
    approval_digest: cfg.approval_digest,
    ...(cfg.grant_id !== undefined ? { grant_id: cfg.grant_id as string | null } : {}),
    ...(cfg.grant_expires_at !== undefined ? { grant_expires_at: cfg.grant_expires_at as string | null } : {}),
    ...(cfg.grant_revoked_at !== undefined ? { grant_revoked_at: cfg.grant_revoked_at as string | null } : {}),
    ...(cfg.grant_revoked_reason !== undefined ? { grant_revoked_reason: cfg.grant_revoked_reason as string | null } : {}),
  };
}

function pathMatchesTier(filePath: string, patterns: string[]): boolean {
  for (const pattern of patterns) {
    const clean = pattern.endsWith('/') ? pattern.slice(0, -1) : pattern;
    if (filePath === clean || filePath.startsWith(`${clean}/`)) return true;
  }
  return false;
}

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function assertNoSymlinkInRelativePath(baseDir: string, rel: string): void {
  let cur = baseDir;
  for (const part of rel.split('/')) {
    cur = join(cur, part);
    if (existsSync(cur) || lstatSafe(cur) !== null) {
      if (lstatSync(cur).isSymbolicLink()) {
        throw new Error(`Symlink is forbidden at worktree path: ${rel}`);
      }
    }
  }
}

function lstatSafe(path: string) {
  try { return lstatSync(path); } catch { return null; }
}

/** Compute deterministic SHA-256 digest over all immutable_paths files in a root/worktree directory. */
export function computeImmutableDigest(baseDir: string, immutablePaths: string[]): string {
  const realBase = realpathSync(baseDir);
  const sorted = [...immutablePaths].sort();
  const hash = createHash('sha256');
  for (const rel of sorted) {
    validateRelativeWorktreePath(rel);
    const full = resolve(realBase, rel);
    const check = relative(realBase, full);
    if (check.startsWith(`..${sep}`) || isAbsolute(check)) {
      throw new Error(`Immutable path escapes workspace: ${rel}`);
    }
    assertNoSymlinkInRelativePath(realBase, rel);
    if (!existsSync(full)) {
      throw new Error(`Immutable path does not exist: ${rel}`);
    }
    const stat = lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Immutable path must be a regular file (not symlink/directory): ${rel}`);
    }
    if (realpathSync(full) !== full) {
      throw new Error(`Immutable path resolves through a symlink: ${rel}`);
    }
    if (stat.size > MAX_IMMUTABLE_FILE_BYTES) {
      throw new Error(`Immutable path exceeds 4 MiB limit (lock scripts/manifests, not datasets): ${rel}`);
    }
    const content = readFileSync(full);
    hash.update(rel).update('\0').update(content).update('\0');
  }
  return hash.digest('hex');
}

/** Compute deterministic SHA-256 over immutable_paths directly from a git ref, verifying regular file blobs. */
export function computeImmutableDigestFromRef(repoRoot: string, ref: string, immutablePaths: string[]): string {
  const sorted = [...immutablePaths].sort();
  const hash = createHash('sha256');
  for (const rel of sorted) {
    validateRelativeWorktreePath(rel);
    const lsTree = execFileSync('git', ['ls-tree', ref, '--', rel], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const mode = lsTree.split(/\s+/)[0];
    if (mode !== '100644' && mode !== '100755') {
      throw new Error(`Immutable path in ${ref} must be a regular tracked file blob (got mode ${mode ?? 'missing'}): ${rel}`);
    }
    const content = execFileSync('git', ['show', `${ref}:${rel}`], {
      cwd: repoRoot,
      maxBuffer: MAX_IMMUTABLE_FILE_BYTES + 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (content.byteLength > MAX_IMMUTABLE_FILE_BYTES) {
      throw new Error(`Immutable path exceeds 4 MiB limit: ${rel}`);
    }
    hash.update(rel).update('\0').update(content).update('\0');
  }
  return hash.digest('hex');
}

export function createAutonomousStudy(store: Store, input: CreateAutonomousStudyInput): Study {
  if (!input.title?.trim() || !input.hypothesis?.trim()) {
    throw new Error('Study title and hypothesis are required');
  }
  const validated = validateAutonomousStudyConfig(input);
  const { immutable_paths, mutable_paths } = validated;

  let adoptedCommit: string | null = null;
  if (input.root_run_id) {
    const baseline = store.run(input.root_run_id);
    if (evaluationRole(baseline.spec) !== 'validation') throw new Error('Protected results cannot anchor search');
    if (baseline.status !== 'completed') {
      throw new Error(`Adopted root_run_id must be a completed run (got ${baseline.status})`);
    }
    if ((baseline.protocol_epoch ?? 1) !== 1) {
      throw new Error(`Adopted root_run_id protocol_epoch (${baseline.protocol_epoch ?? 1}) must match initial study protocol_epoch (1)`);
    }
    adoptedCommit = baseline.provenance?.git_commit ?? null;
  }

  const studyId = id('study');
  const baseRef = createStudyBaseRef(store.root, studyId, adoptedCommit);
  try {
    const immutable_digest = computeImmutableDigestFromRef(store.root, baseRef, immutable_paths);

    const config: AutonomousStudyConfig = {
      ...validated,
      immutable_paths,
      mutable_paths,
      immutable_digest,
      approved_at: null,
      approval_digest: null,
    };

    const study: Study = {
      id: studyId,
      title: input.title,
      hypothesis: input.hypothesis,
      created_at: now(),
      mode: 'autonomous',
      workflow_mode: 'autonomous',
      status: 'active',
      protocol_epoch: 1,
      base_ref: baseRef,
      root_run_id: input.root_run_id ?? null,
      adopted_baseline_run_id: input.root_run_id ?? null,
      budget_exempt_baseline_id: input.root_run_id ?? null,
      baseline_run_ids: input.root_run_id ? [input.root_run_id] : null,
      original_baseline_run_ids: input.root_run_id ? [input.root_run_id] : null,
      last_transition: null,
      config,
      pending_unlock: null,
    };

    store.transaction(() => {
      store.put('studies', study);
      store.event('study.created', study.id, study);
    });
    return study;
  } catch (error) {
    try { execFileSync('git', ['branch', '-D', baseRef], { cwd: store.root, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { /* Best-effort cleanup. */ }
    throw error;
  }
}

export function hasPendingStudyUnlock(study: Study): boolean {
  return study.status === 'paused_awaiting_approval' || Boolean(study.pending_unlock);
}

export function setStudyStatus(
  store: Store,
  studyId: string,
  nextStatus: Extract<StudyStatus, 'active' | 'paused' | 'completed' | 'stopped'>,
  reason?: string,
): Study {
  return store.transaction(() => {
    const study = store.study(studyId);
    if (study.finalists && nextStatus !== 'completed') throw new Error('Frozen finalist selection closes search');
    if (hasPendingStudyUnlock(study) && nextStatus !== 'stopped') {
      throw new Error(
        nextStatus === 'active'
          ? 'Study is paused awaiting unlock approval; run approve-unlock or reject-unlock instead'
          : `Study is paused awaiting unlock approval and cannot transition to ${nextStatus}; run approve-unlock, reject-unlock, or stop instead`,
      );
    }
    const priorState = snapshotStudyTransitionState(store, study);
    const previous = study.status ?? 'active';
    study.status = nextStatus;
    study.paused_reason = nextStatus === 'paused' ? (reason?.trim() || 'Paused by user') : null;
    const reasonCode =
      nextStatus === 'paused'
        ? 'paused_for_review'
        : nextStatus === 'active'
          ? 'steered_and_resumed'
          : nextStatus === 'completed'
            ? 'study_completed'
            : 'study_stopped';
    recordStudyTransition(store, study, {
      priorState,
      actor: 'user',
      reason: reason?.trim() || `Study status changed from ${previous} to ${nextStatus}`,
      reasonCode,
      approvalReference: null,
    });
    store.event('study.status_changed', study.id, { previous, status: nextStatus, reason: reason ?? null });
    return study;
  });
}

export const pauseStudy = (store: Store, studyId: string, reason = 'Paused by user'): Study =>
  setStudyStatus(store, studyId, 'paused', reason);
export const stopStudy = (store: Store, studyId: string, reason = 'Stopped by user'): Study =>
  setStudyStatus(store, studyId, 'stopped', reason);
export const completeStudy = (store: Store, studyId: string, reason = 'Completed by user'): Study =>
  setStudyStatus(store, studyId, 'completed', reason);
export const resumeStudy = (store: Store, studyId: string, reason = 'Resumed by user'): Study =>
  setStudyStatus(store, studyId, 'active', reason);

export interface SteerStudyOptions {
  source?: SteeringNote['source'];
  expectedProtocolEpoch?: number;
  expiresAt?: string;
  idempotencyKey?: string;
}

/** Attach durable steering or agent-advisory guidance to a study for injection into the next fresh-turn state packet. */
export function steerStudy(
  store: Store,
  studyId: string,
  note: string,
  author = 'user',
  options: SteerStudyOptions = {},
): { study: Study; steering_note: SteeringNote; deduplicated?: boolean } {
  const trimmed = note?.trim();
  if (!trimmed) throw new Error('Steering note must be a non-empty string');
  const source: NonNullable<SteeringNote['source']> =
    options.source === 'agent_advisory' ? 'agent_advisory' : 'human';
  const idempotencyKey = options.idempotencyKey?.trim() || undefined;
  let expiresAt: string | undefined;
  if (options.expiresAt !== undefined) {
    const parsed = Date.parse(options.expiresAt);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid expiresAt timestamp: ${options.expiresAt}`);
    }
    expiresAt = new Date(parsed).toISOString();
  }
  return store.transaction(() => {
    const study = store.study(studyId);
    const status = study.status ?? 'active';
    if (status === 'stopped' || status === 'completed') {
      throw new Error(`Cannot steer terminal study ${study.id} (status: ${status})`);
    }
    const currentEpoch = study.protocol_epoch ?? 1;
    if (
      options.expectedProtocolEpoch !== undefined &&
      options.expectedProtocolEpoch !== currentEpoch
    ) {
      throw new Error(
        `Stale protocol epoch for study ${study.id}: expected epoch ${options.expectedProtocolEpoch}, active epoch is ${currentEpoch}`,
      );
    }
    if (idempotencyKey) {
      const existing = (study.steering_notes ?? []).find(
        n => n.idempotency_key === idempotencyKey && (n.source ?? 'human') === source,
      );
      if (existing) {
        return { study, steering_note: existing, deduplicated: true };
      }
    }
    const steering_note: SteeringNote = {
      id: id('steer'),
      note: trimmed,
      author: author.trim() || (source === 'agent_advisory' ? 'mcp' : 'user'),
      created_at: now(),
      consumed_at: null,
      source,
      protocol_epoch: currentEpoch,
      ...(expiresAt ? { expires_at: expiresAt } : {}),
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
    };
    study.steering_notes = [...(study.steering_notes ?? []), steering_note];
    store.put('studies', study);
    store.event('study.steered', study.id, steering_note);
    return { study, steering_note };
  });
}

/** Mark delivered steering notes as consumed so they are not repeatedly injected on later turns. */
export function consumeSteeringNotes(
  store: Store, studyId: string, noteIds?: string[], expectedTransitionId?: string | null,
): SteeringNote[] {
  return store.transaction(() => {
    const study = store.study(studyId);
    if (expectedTransitionId !== undefined && (study.last_transition?.id ?? null) !== expectedTransitionId) return [];
    // Never consume steering notes on a paused, awaiting-unlock, stopped, or completed study.
    if ((study.status ?? 'active') !== 'active' || hasPendingStudyUnlock(study)) {
      return [];
    }
    const notes = study.steering_notes ?? [];
    const targetIds = noteIds ? new Set(noteIds) : null;
    const consumed: SteeringNote[] = [];
    const stamp = now();
    let changed = false;
    for (const n of notes) {
      if (n.consumed_at) continue;
      if (targetIds && !targetIds.has(n.id)) continue;
      n.consumed_at = stamp;
      consumed.push({ ...n });
      changed = true;
    }
    if (changed) {
      study.steering_notes = notes;
      store.put('studies', study);
      store.event('study.steering_consumed', study.id, { note_ids: consumed.map(c => c.id), consumed_at: stamp });
    }
    return consumed;
  });
}

/** Adopt an existing completed interactive baseline run as the study's root parent_run_id. */
export function adoptBaselineRun(store: Store, studyId: string, runId: string): Study {
  return store.transaction(() => {
    const study = store.study(studyId);
    if (hasPendingStudyUnlock(study)) {
      throw new Error('Cannot adopt baseline while study is paused awaiting unlock approval');
    }
    const run = store.run(runId);
    if (study.finalists || evaluationRole(run.spec) !== 'validation') throw new Error('Cannot change baseline after freeze or adopt protected results');
    if (run.status !== 'completed') {
      throw new Error(`Only completed runs can be adopted as study baseline (got ${run.status})`);
    }
    if ((run.protocol_epoch ?? 1) !== (study.protocol_epoch ?? 1)) {
      throw new Error(`Baseline run protocol_epoch (${run.protocol_epoch ?? 1}) does not match study protocol_epoch (${study.protocol_epoch ?? 1})`);
    }
    if (study.config && study.budget_exempt_baseline_id === undefined) {
      study.budget_exempt_baseline_id = study.adopted_baseline_run_id ?? null;
    }
    study.root_run_id = run.id;
    study.adopted_baseline_run_id = run.id;
    study.baseline_run_ids = [run.id];
    if (!study.original_baseline_run_ids || study.original_baseline_run_ids.length === 0) {
      study.original_baseline_run_ids = [run.id];
    }
    store.put('studies', study);
    store.event('study.baseline_adopted', study.id, { root_run_id: run.id });
    return study;
  });
}

export interface StudyApprovalBinding {
  expectedImmutableDigest?: string;
  expectedApprovalDigest?: string;
  expectedBaseRef?: string;
  expectedBaseRefSha?: string;
  expectedProtocolEpoch?: number;
  expectedStudyStatus?: string;
  expectedTransitionId?: string | null;
  expectedRootRunId?: string | null;
  expectedRootRunSourceDigest?: string | null;
  expectedPriorApprovedAt?: string | null;
  expectedPriorApprovalDigest?: string | null;
}

/** Pre-compute immutable & approval digests before prompting a human for study approval (TOCTOU binding). */
export function prepareStudyApproval(
  store: Store,
  studyId: string,
  options: { sandboxCapabilities?: SandboxCapabilities } = {},
): {
  study: Study;
  baseRefSha: string;
  immutableDigest: string;
  approvalDigest: string;
  isolation: WorkerIsolationCheckResult;
  prompt: string;
} {
  const study = store.study(studyId);
  if (!study.config || !study.base_ref) {
    throw new Error('Only studies with an attached autonomous contract support study-level approval');
  }
  if (hasPendingStudyUnlock(study)) {
    throw new Error('Study is paused awaiting unlock approval; resolve unlock first');
  }
  if (!gitRefExists(store.root, study.base_ref)) {
    throw new Error(`Study base ref is missing: ${study.base_ref}`);
  }
  const baseRefSha = resolveGitCommitSha(store.root, study.base_ref);
  const immutableDigest = computeImmutableDigestFromRef(store.root, baseRefSha, study.config.immutable_paths);
  const approvalDigest = studyApprovalDigest({ ...study, config: { ...study.config, immutable_digest: immutableDigest } });
  const cfg = study.config;
  const hostId = resolveHostMachineId();
  const realRoot = realpathSync(store.root);
  const isolation = verifyWorkerIsolation(study, {
    capabilities: options.sandboxCapabilities,
    forceProbe: !options.sandboxCapabilities,
  });
  const concurrency = resolveStudyConcurrency(cfg);
  const proto = cfg.protocol;
  const splitMetaParts = [
    ...(cfg.split_role ? [`split_role=${cfg.split_role}`] : []),
    ...(cfg.split_digest ? [`split_digest=${cfg.split_digest}`] : []),
  ];
  const splitMetaSuffix = splitMetaParts.length > 0 ? `, ${splitMetaParts.join(', ')}` : '';
  const dataEvalDesc = proto
    ? `dataset=${proto.dataset ?? '(unset)'}, split=${proto.split ?? '(unset)'}, evaluation=${proto.evaluation ?? '(unset)'}${splitMetaSuffix}`
    : splitMetaParts.length > 0
      ? `(inherit from run/baseline; ${splitMetaParts.join(', ')})`
      : '(inherit from run/baseline)';
  const metricDesc = `${cfg.metric ?? '(unset)'} (${cfg.direction ?? 'unset'})`;
  const allowedToolsDesc =
    cfg.allowed_tools && cfg.allowed_tools.length > 0
      ? cfg.allowed_tools.join(', ')
      : 'none (external tools disabled; mutable-file edits + scoped read/diff/validation only)';
  const networkDesc = cfg.sandbox?.allow_network ? 'allowed (sandbox.allow_network=true)' : 'isolated (--unshare-net)';
  const isolationDesc = isolation.degraded
    ? `${isolation.requested_mode} -> DEGRADED (${isolation.effective_mode}: ${isolation.fallback_reason ?? 'bwrap unavailable'})`
    : !isolation.ok
      ? `${isolation.requested_mode} -> BLOCKED (${isolation.fallback_reason ?? 'isolation unavailable'})`
      : `${isolation.requested_mode} (effective: ${isolation.effective_mode})`;
  const devicesDesc =
    cfg.allowed_device_ids && cfg.allowed_device_ids.length > 0
      ? `allowed=[${cfg.allowed_device_ids.join(', ')}] (detected=${concurrency.mode === 'gpu' ? `[${concurrency.available_device_ids.join(', ')}]` : 'cpu'}, max_concurrent=${concurrency.effective_max_concurrent_runs})`
      : concurrency.mode === 'gpu'
        ? `detected GPU(s)=[${concurrency.available_device_ids.join(', ')}] (max_concurrent=${concurrency.effective_max_concurrent_runs})`
        : `cpu (max_concurrent=${concurrency.effective_max_concurrent_runs})`;
  const expiryDesc =
    cfg.expires_at && cfg.grant_ttl_sec
      ? `earlier of ${cfg.expires_at} or +${cfg.grant_ttl_sec}s from approval`
      : cfg.expires_at
        ? cfg.expires_at
        : cfg.grant_ttl_sec
          ? `+${cfg.grant_ttl_sec}s (${Math.round((cfg.grant_ttl_sec / 3600) * 100) / 100}h) from approval`
          : 'none (bounded by run & wall-time caps; revocable anytime)';
  const reservedConf = cfg.reserved_confirmations ?? 0;
  const explorationCap = Math.max(0, cfg.max_runs - reservedConf);
  const evalLine = cfg.eval_command_template
    ? `\nEval command: ${JSON.stringify(cfg.eval_command_template)}`
    : '';
  const startupCmdLine = cfg.startup_check_command_template
    ? `\nStartup check command: ${JSON.stringify(cfg.startup_check_command_template)}`
    : '';
  const startupCfgLine = cfg.startup_check
    ? `\nStartup check: ${JSON.stringify(cfg.startup_check)}`
    : '';
  const paramSchemaLine = cfg.parameter_schema
    ? `\nParameter schema: ${JSON.stringify(cfg.parameter_schema)}`
    : '';
  const enforcementLine = cfg.proposal_enforcement
    ? `\nProposal enforcement: ${cfg.proposal_enforcement}`
    : '';
  const promoLine = (cfg.objective ? '\nObjective ' + JSON.stringify(cfg.objective) : '') + `\nPromotion: promote_after_seeds=${cfg.promote_after_seeds ?? 1}, promote_require_ci=${String(Boolean(cfg.promote_require_ci))}, auto_promote=${String(Boolean(cfg.auto_promote))}, allow_budget_mismatch=${String(Boolean(cfg.allow_budget_mismatch))}`;
  const prompt = [
    `Approve autonomous study ${studyId} (${study.title})?`,
    `Host: ${hostId}`,
    `Project: ${realRoot}`,
    `Protocol epoch: ${study.protocol_epoch ?? 1} | Base ref: ${study.base_ref} (${baseRefSha.slice(0, 12)})`,
    `Data & evaluator: ${dataEvalDesc} | Metric: ${metricDesc}`,
    `Command: ${JSON.stringify(cfg.command_template)}${evalLine}${startupCmdLine}${startupCfgLine}${paramSchemaLine}${enforcementLine}`,
    `Immutable (locked): ${JSON.stringify(cfg.immutable_paths)} (sha256: ${immutableDigest})`,
    `Mutable: ${JSON.stringify(cfg.mutable_paths)}`,
    `Allowed tools: ${allowedToolsDesc}`,
    `Network: ${networkDesc}`,
    `Isolation: ${isolationDesc}`,
    `Devices: ${devicesDesc}`,
    `Expiry: ${expiryDesc}`,
    `Caps: max_runs=${cfg.max_runs} (${explorationCap} exploration + ${reservedConf} reserved confirmations${cfg.confirmation_seeds ? `, confirmation_seeds=[${cfg.confirmation_seeds.join(', ')}]` : ''}), max_wall=${cfg.max_wall_time_sec}s, max_total=${cfg.max_total_wall_time_sec}s${cfg.max_elapsed_sec !== undefined ? `, max_elapsed=${cfg.max_elapsed_sec}s` : ''}${promoLine}`,
    `Out of scope (always require separate approval): immutable unlocks, branch apply, broader host access, package installs, uploads, and cloud submissions.`,
  ].join('\n');
  return { study, baseRefSha, immutableDigest, approvalDigest, isolation, prompt };
}

function computeEffectiveGrantExpiry(
  approvedAtMs: number,
  config: AutonomousStudyConfig,
): string | null {
  const candidates: number[] = [];
  if (config.grant_ttl_sec !== undefined) {
    candidates.push(approvedAtMs + config.grant_ttl_sec * 1000);
  }
  if (config.expires_at) {
    const parsed = Date.parse(config.expires_at);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid study expires_at timestamp: ${config.expires_at}`);
    }
    if (parsed <= approvedAtMs) {
      throw new Error(`Study expires_at (${config.expires_at}) is already in the past; update expiry before approving.`);
    }
    candidates.push(parsed);
  }
  if (candidates.length === 0) return null;
  return new Date(Math.min(...candidates)).toISOString();
}

/** Study-level approval for autonomous study mode (binds template, locks, caps, base_ref, epoch, and external grant). */
export function approveAutonomousStudy(
  store: Store,
  studyId: string,
  expected?: StudyApprovalBinding,
  options?: {
    onBeforeCommit?: () => void;
    approverChannel?: GrantApproverChannel;
    grantStoreDir?: string;
    nowMs?: number;
  },
): Study {
  // Persist reconciliation even if the subsequent grant is refused.
  store.transaction(() => {
    for (const run of store.runsForStudy(studyId)) {
      const job = store.jobFor(run.id);
      if (job) reconcileLocalJob(store, job);
    }
  });
  return store.transaction(() => {
    const study = store.study(studyId);
    if (!study.config || !study.base_ref) {
      throw new Error('Only studies with an attached autonomous contract support study-level approval');
    }
    const priorState = snapshotStudyTransitionState(store, study, {
      nowMs: options?.nowMs,
      grantStoreDir: options?.grantStoreDir,
    });
    if (hasPendingStudyUnlock(study)) {
      throw new Error('Study is paused awaiting unlock approval; resolve unlock first');
    }
    assertDispatchLease(store, studyId, undefined, options?.nowMs);
    if (store.runsForStudy(studyId).some(run => needsWorkerReview(store.jobFor(run.id)))) {
      throw new StudyTransitionError('unreconciled_jobs_present', 'Resolve stalled or unreconciled jobs before approving autonomous control.');
    }
    if (study.status === 'completed' || study.status === 'stopped') throw new Error('Cannot approve a terminal study');
    if (expected && (study.last_transition?.id ?? null) !== (expected.expectedTransitionId ?? null)) {
      throw new Error('Study workflow changed while approval was pending. Review and approve again.');
    }
    if (expected?.expectedStudyStatus !== undefined && (study.status ?? 'active') !== expected.expectedStudyStatus) {
      throw new Error('Study status changed while approval was pending. Review and approve again.');
    }
    if (expected?.expectedProtocolEpoch !== undefined && (study.protocol_epoch ?? 1) !== expected.expectedProtocolEpoch) {
      throw new Error('Study protocol_epoch changed while approval was pending. Review and approve again.');
    }
    if (expected?.expectedBaseRef !== undefined && study.base_ref !== expected.expectedBaseRef) {
      throw new Error('Study base_ref changed while approval was pending. Review and approve again.');
    }
    if (!gitRefExists(store.root, study.base_ref)) {
      throw new Error(`Study base ref is missing: ${study.base_ref}`);
    }
    const actualBaseRefSha = resolveGitCommitSha(store.root, study.base_ref);
    if (expected?.expectedBaseRefSha !== undefined && actualBaseRefSha !== expected.expectedBaseRefSha) {
      throw new Error('Study base_ref commit changed while approval was pending. Review and approve again.');
    }
    if (expected?.expectedRootRunId !== undefined && (study.root_run_id ?? null) !== expected.expectedRootRunId) {
      throw new Error('Study baseline root_run_id changed while approval was pending. Review and approve again.');
    }
    if (expected?.expectedRootRunSourceDigest !== undefined) {
      const actualRootSourceDigest = resolveRootRunSourceDigest(store, study.root_run_id);
      if (actualRootSourceDigest !== expected.expectedRootRunSourceDigest) {
        throw new Error('Baseline source_digest changed while approval was pending. Review and approve again.');
      }
    }
    if (expected?.expectedPriorApprovedAt !== undefined && (study.config.approved_at ?? null) !== expected.expectedPriorApprovedAt) {
      throw new Error('Study approval state changed while approval was pending. Refresh and review again.');
    }
    if (expected?.expectedPriorApprovalDigest !== undefined && (study.config.approval_digest ?? null) !== expected.expectedPriorApprovalDigest) {
      throw new Error('Study approval digest changed while approval was pending. Refresh and review again.');
    }
    const actualImmutableDigest = computeImmutableDigestFromRef(store.root, actualBaseRefSha, study.config.immutable_paths);
    if (expected?.expectedImmutableDigest && actualImmutableDigest !== expected.expectedImmutableDigest) {
      throw new Error('Immutable files changed while study approval was pending. Review and approve again.');
    }
    study.config.immutable_digest = actualImmutableDigest;
    const actualApprovalDigest = studyApprovalDigest(study);
    if (expected?.expectedApprovalDigest && actualApprovalDigest !== expected.expectedApprovalDigest) {
      throw new Error('Study configuration changed while approval was pending. Review and approve again.');
    }
    const approvedMs = options?.nowMs ?? Date.now();
    const approvedAtIso = new Date(approvedMs).toISOString();
    const effectiveExpiresAt = computeEffectiveGrantExpiry(approvedMs, study.config);
    const grantId = generateGrantId();
    const hostId = resolveHostMachineId();
    const realRoot = realpathSync(store.root);
    const externalRecord: ExternalStudyGrantRecord = {
      version: 1,
      grant_id: grantId,
      host_id: hostId,
      project_root: realRoot,
      study_id: study.id,
      protocol_epoch: study.protocol_epoch ?? 1,
      approval_digest: actualApprovalDigest,
      immutable_digest: actualImmutableDigest,
      base_ref: study.base_ref,
      base_ref_sha: actualBaseRefSha,
      approved_at: approvedAtIso,
      expires_at: effectiveExpiresAt,
      revoked_at: null,
      revoked_reason: null,
      revoked_by: null,
      max_runs: study.config.max_runs,
      reserved_confirmations: study.config.reserved_confirmations ?? 0,
      max_wall_time_sec: study.config.max_wall_time_sec,
      max_total_wall_time_sec: study.config.max_total_wall_time_sec,
      allowed_tools: [...(study.config.allowed_tools ?? [])],
      allowed_device_ids: study.config.allowed_device_ids ? [...study.config.allowed_device_ids] : null,
      network_isolated: !(study.config.sandbox?.allow_network ?? false),
      isolation_mode: study.config.sandbox?.mode ?? 'auto',
      approver_channel: options?.approverChannel ?? 'in_process',
    };

    const existingGrant = readExternalStudyGrant(store.root, study.id, options?.grantStoreDir);
    let externalGrantWritten = false;
    options?.onBeforeCommit?.();
    try {
      writeExternalStudyGrant(store.root, externalRecord, options?.grantStoreDir);
      externalGrantWritten = true;

      study.mode = 'autonomous';
      study.workflow_mode = 'autonomous';
      study.config.approved_at = approvedAtIso;
      study.config.approval_digest = actualApprovalDigest;
      study.config.grant_id = grantId;
      study.config.grant_expires_at = effectiveExpiresAt;
      study.config.grant_revoked_at = null;
      study.config.grant_revoked_reason = null;
      recordStudyTransition(store, study, {
        priorState,
        actor: options?.approverChannel ?? 'in_process',
        reason: `Approved bounded autonomous Study Contract (grant ${grantId})`,
        reasonCode: 'autonomous_grant_approved',
        approvalReference: grantId,
        nowMs: approvedMs,
        grantStoreDir: options?.grantStoreDir,
      });
      store.event('study.approved', study.id, {
        grant_id: grantId,
        approval_digest: study.config.approval_digest,
        immutable_digest: study.config.immutable_digest,
        protocol_epoch: study.protocol_epoch ?? 1,
        expires_at: effectiveExpiresAt,
      });
      return study;
    } catch (error) {
      if (externalGrantWritten) {
        try {
          if (existingGrant.record) {
            writeExternalStudyGrant(store.root, existingGrant.record, options?.grantStoreDir);
          } else {
            rmSync(externalGrantFilePath(store.root, study.id, options?.grantStoreDir), { force: true });
          }
        } catch {
          /* Best-effort external grant rollback; verifyStudyGrantAuthority still fails closed as ledger_uncommitted. */
        }
      }
      throw error;
    }
  });
}

export interface RevokeStudyGrantResult {
  study: Study;
  grant: ExternalStudyGrantRecord;
  active_job_ids: string[];
  active_run_ids: string[];
  prepared_run_ids?: string[];
  effect: 'future_dispatch_revoked_active_jobs_continue';
}

/**
 * Explicitly revoke future autonomous dispatch for a study without killing or cancelling
 * already-running detached active jobs and without marking the study terminal (`stopped`).
 * Persists revocation outside project-controlled files first so ledger edits cannot bypass it.
 */
export function revokeStudyGrant(
  store: Store,
  studyId: string,
  options: { reason?: string; by?: string; grantStoreDir?: string; nowMs?: number } = {},
): RevokeStudyGrantResult {
  const revokedAt = new Date(options.nowMs ?? Date.now()).toISOString();
  const reason = options.reason?.trim() || 'Revoked by user';
  const by = options.by?.trim() || 'user';
  return store.transaction(() => {
    const study = store.study(studyId);
    if (!study.config) {
      throw new Error('Only studies with an autonomous contract have a study grant to revoke');
    }
    const priorState = snapshotStudyTransitionState(store, study, {
      nowMs: options.nowMs,
      grantStoreDir: options.grantStoreDir,
    });
    const { record } = revokeExternalStudyGrant(store.root, study, {
      reason,
      by,
      revokedAt,
      overrideDir: options.grantStoreDir,
    });
    study.config.grant_revoked_at = revokedAt;
    study.config.grant_revoked_reason = reason;
    recordStudyTransition(store, study, {
      priorState,
      actor: by,
      reason,
      reasonCode: 'grant_revoked',
      approvalReference: record.grant_id,
      nowMs: options.nowMs,
      grantStoreDir: options.grantStoreDir,
    });

    const pool = getSlotPoolStatus(store, study.id);
    const preparedRunIds = store
      .runsForStudy(study.id)
      .filter(r => r.kind === 'managed' && r.status === 'approved' && !store.jobFor(r.id))
      .map(r => r.id);
    store.event('study.grant_revoked', study.id, {
      grant_id: record.grant_id,
      revoked_at: revokedAt,
      reason,
      by,
      active_job_ids: pool.active_job_ids,
      active_run_ids: pool.active_run_ids,
      prepared_run_ids: preparedRunIds,
      effect: 'future_dispatch_revoked_active_jobs_continue',
    });
    return {
      study,
      grant: record,
      active_job_ids: pool.active_job_ids,
      active_run_ids: pool.active_run_ids,
      prepared_run_ids: preparedRunIds,
      effect: 'future_dispatch_revoked_active_jobs_continue',
    };
  });
}

/**
 * Cancel an unlaunched managed run (approved or proposed without a job) so it can never be
 * launched or revived automatically after cancellation, grant loss, revocation, or restart.
 * Budget usage continues to account for the cancelled run.
 */
export function cancelPreparedRun(
  store: Store,
  runId: string,
  reason = 'Cancelled before launch',
): Run {
  return store.transaction(() => {
    const run = store.run(runId);
    if (run.kind !== 'managed') {
      throw new Error('Only managed runs can be cancelled');
    }
    if (store.jobFor(run.id)) {
      throw new Error('Run already has a managed job; use requestCancellation or stopManagedRun');
    }
    if (run.status === 'cancelled') {
      throw new Error(`Run ${run.id} is already cancelled`);
    }
    if (run.status !== 'approved' && run.status !== 'proposed') {
      throw new Error(`Only unlaunched proposed or approved runs can be cancelled before launch (got ${run.status})`);
    }
    const cleanReason = reason.trim() || 'Cancelled before launch';
    run.status = 'cancelled';
    run.ingestion = 'not_available';
    run.ingestion_error = null;
    store.put('runs', run);
    store.event('run.cancelled', run.id, {
      reason: cleanReason,
      had_job: false,
    });
    return run;
  });
}

// Concurrency resolution is owned by `./scheduler.js` and re-exported at top of file.

export function studyBudgetUsage(store: Store, studyId: string, previewBaselineId?: string | null): {
  runs_used: number;
  confirmations_used: number;
  exploration_runs_used: number;
  total_wall_time_sec: number;
} {
  const study = store.study(studyId);
  // Promotion changes lineage only. It must never refund a charged candidate.
  const baselineId = study.budget_exempt_baseline_id !== undefined
    ? study.budget_exempt_baseline_id
    : study.adopted_baseline_run_id ?? previewBaselineId;
  const runs = store.runsForStudy(studyId).filter(r => r.kind === 'managed' && (r.id !== baselineId || r.worktree_branch || r.worktree_path) &&
    !(r.status === 'proposed' && r.annotations?.assisted_selection));
  let totalWallSec = 0;
  let confirmationsUsed = 0;
  for (const run of runs) {
    if (run.spec.purpose === 'confirmation') {
      confirmationsUsed += 1;
    }
    const job: Job | undefined = store.jobFor(run.id);
    if (!job?.started_at) continue;
    const startMs = Date.parse(job.started_at);
    const endMs = job.finished_at ? Date.parse(job.finished_at) : Date.now();
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      totalWallSec += (endMs - startMs) / 1000;
    }
  }
  return {
    runs_used: runs.length,
    confirmations_used: confirmationsUsed,
    exploration_runs_used: runs.length - confirmationsUsed,
    total_wall_time_sec: Math.round(totalWallSec * 100) / 100,
  };
}

export interface StudyElapsedStatus {
  max_elapsed_sec: number | null;
  elapsed_started_at: string | null;
  elapsed_deadline_at: string | null;
  elapsed_sec: number | null;
  elapsed_remaining_sec: number | null;
  elapsed_expired: boolean;
}

/**
 * Compute durable elapsed wall-clock deadline status for a study.
 * Once `elapsed_started_at` is persisted on the study, it is never reset across restarts.
 */
export function studyElapsedStatus(study: Study, nowMs = Date.now()): StudyElapsedStatus {
  const maxElapsed = study.config?.max_elapsed_sec ?? null;
  const startedAt = study.elapsed_started_at ?? null;
  if (maxElapsed === null) {
    return {
      max_elapsed_sec: null,
      elapsed_started_at: startedAt,
      elapsed_deadline_at: study.elapsed_deadline_at ?? null,
      elapsed_sec: null,
      elapsed_remaining_sec: null,
      elapsed_expired: false,
    };
  }
  if (!startedAt) {
    return {
      max_elapsed_sec: maxElapsed,
      elapsed_started_at: null,
      elapsed_deadline_at: null,
      elapsed_sec: 0,
      elapsed_remaining_sec: maxElapsed,
      elapsed_expired: false,
    };
  }
  const startMs = Date.parse(startedAt);
  const deadlineAt = study.elapsed_deadline_at ?? new Date(startMs + maxElapsed * 1000).toISOString();
  const deadlineMs = Date.parse(deadlineAt);
  const elapsedSec = Math.max(0, Math.round(((nowMs - startMs) / 1000) * 100) / 100);
  const remainingSec = Math.max(0, Math.round(((deadlineMs - nowMs) / 1000) * 100) / 100);
  return {
    max_elapsed_sec: maxElapsed,
    elapsed_started_at: startedAt,
    elapsed_deadline_at: deadlineAt,
    elapsed_sec: elapsedSec,
    elapsed_remaining_sec: remainingSec,
    elapsed_expired: nowMs >= deadlineMs,
  };
}

/**
 * Durably start the study's elapsed wall-clock timer if `max_elapsed_sec` is configured and
 * the clock has not yet been started. Never resets an already-started deadline across restarts.
 */
export function ensureStudyElapsedClockStarted(
  store: Store,
  studyId: string,
  nowMs = Date.now(),
): { elapsed_started_at: string | null; elapsed_deadline_at: string | null } {
  return store.transaction(() => {
    const study = store.study(studyId);
    const maxElapsed = study.config?.max_elapsed_sec;
    if (maxElapsed === undefined) {
      return {
        elapsed_started_at: study.elapsed_started_at ?? null,
        elapsed_deadline_at: study.elapsed_deadline_at ?? null,
      };
    }
    if (study.elapsed_started_at) {
      return {
        elapsed_started_at: study.elapsed_started_at,
        elapsed_deadline_at:
          study.elapsed_deadline_at ?? new Date(Date.parse(study.elapsed_started_at) + maxElapsed * 1000).toISOString(),
      };
    }
    const startedAt = new Date(nowMs).toISOString();
    const deadlineAt = new Date(nowMs + maxElapsed * 1000).toISOString();
    study.elapsed_started_at = startedAt;
    study.elapsed_deadline_at = deadlineAt;
    store.put('studies', study);
    store.event('study.elapsed_clock_started', study.id, {
      elapsed_started_at: startedAt,
      elapsed_deadline_at: deadlineAt,
      max_elapsed_sec: maxElapsed,
      protocol_epoch: study.protocol_epoch ?? 1,
    });
    return { elapsed_started_at: startedAt, elapsed_deadline_at: deadlineAt };
  });
}

export interface StudyConfirmationSeedProgress {
  confirmation_seeds: number[] | null;
  completed_confirmation_seeds: number[];
  active_confirmation_seeds: number[];
  missing_confirmation_seeds: number[];
}

/**
 * Inspect progress against configured `confirmation_seeds` across restarts.
 * Counts verified/completed and in-flight/approved confirmation runs in the current protocol epoch.
 */
export function studyConfirmationSeedProgress(store: Store, study: Study): StudyConfirmationSeedProgress {
  const configured = study.config?.confirmation_seeds ?? null;
  if (!configured || configured.length === 0) {
    return {
      confirmation_seeds: null,
      completed_confirmation_seeds: [],
      active_confirmation_seeds: [],
      missing_confirmation_seeds: [],
    };
  }
  const epoch = study.protocol_epoch ?? 1;
  const requiresConfirmationPurpose = (study.config?.reserved_confirmations ?? 0) > 0;
  const seedSet = new Set(configured);
  const completed = new Set<number>();
  const active = new Set<number>();
  for (const run of store.runsForStudy(study.id)) {
    if (run.kind !== 'managed' || resolveJobKind(run.spec) === 'eval') continue;
    if ((run.protocol_epoch ?? 1) !== epoch) continue;
    if (evaluationRole(run.spec) !== 'validation') continue;
    if (requiresConfirmationPurpose && run.spec.purpose !== 'confirmation') continue;
    const seed = run.spec.seed;
    if (typeof seed !== 'number' || !seedSet.has(seed)) continue;
    if (run.status === 'completed' && run.ingestion === 'complete') {
      completed.add(seed);
    } else if (run.status === 'active' || run.status === 'approved') {
      active.add(seed);
    }
  }
  return {
    confirmation_seeds: [...configured],
    completed_confirmation_seeds: configured.filter(s => completed.has(s)),
    active_confirmation_seeds: configured.filter(s => !completed.has(s) && active.has(s)),
    missing_confirmation_seeds: configured.filter(s => !completed.has(s)),
  };
}

const SEED_ENV_SCRIPT_EXTS = new Set(['.py', '.mjs', '.cjs', '.js', '.ts', '.sh']);
const SEED_ENV_REQUIRED_RE =
  /\bos\.environ\s*\[\s*['"]MLSTACK_SEED['"]\s*\]|\bprocess\.env\.MLSTACK_SEED\b|\$\{MLSTACK_SEED:\?/;

/**
 * Inspect local script files referenced by `command` / `evalCommand` to detect unconditional
 * `MLSTACK_SEED` reads before launching a run with an unset seed. Read-only and bounded.
 */
export function scriptRequiresSeedEnv(
  root: string,
  command: readonly string[],
  evalCommand?: readonly string[] | null,
): string | null {
  const tokens = [...command, ...(evalCommand ?? [])];
  for (const token of tokens) {
    if (!token || token.startsWith('-') || isAbsolute(token)) continue;
    const dot = token.lastIndexOf('.');
    if (dot < 0 || !SEED_ENV_SCRIPT_EXTS.has(token.slice(dot).toLowerCase())) continue;
    try {
      const { abs: fullPath } = assertSafeProjectPath(root, token, { label: 'Script', requireExisting: true });
      const st = lstatSync(fullPath);
      if (!st.isFile() || st.size > 512 * 1024) continue;
      const text = readFileSync(fullPath, 'utf8');
      if (SEED_ENV_REQUIRED_RE.test(text)) {
        return token;
      }
    } catch {
      /* Ignore unreadable or non-local tokens; normal path validation handles them. */
    }
  }
  return null;
}

export interface StudyAuthoritySummary {
  study_id: string;
  mode: string;
  study_status: string;
  protocol_epoch: number;
  grant_status: StudyGrantVerification['status'];
  grant_id: string | null;
  host_id: string;
  project_root: string;
  approved_at: string | null;
  expires_at: string | null;
  time_remaining_sec: number | null;
  revoked_at: string | null;
  revoked_reason: string | null;
  external_grant_verified: boolean;
  max_runs: number;
  runs_used: number;
  runs_remaining: number;
  reserved_confirmations: number;
  confirmations_used: number;
  confirmations_remaining: number;
  exploration_runs_used: number;
  exploration_runs_remaining: number;
  max_wall_time_sec: number;
  max_total_wall_time_sec: number;
  wall_time_used_sec: number;
  wall_time_remaining_sec: number;
  max_elapsed_sec: number | null;
  elapsed_started_at: string | null;
  elapsed_deadline_at: string | null;
  elapsed_sec: number | null;
  elapsed_remaining_sec: number | null;
  confirmation_seeds: number[] | null;
  completed_confirmation_seeds: number[];
  missing_confirmation_seeds: number[];
  allowed_tools: string[];
  allowed_device_ids: string[] | null;
  network_isolated: boolean;
  isolation: WorkerIsolationCheckResult;
  active_job_ids: string[];
  active_run_ids: string[];
  prepared_run_ids?: string[];
  can_dispatch_exploration: boolean;
  can_dispatch_confirmation: boolean;
  blocking_reasons: string[];
}

/**
 * Inspect remaining authority for an autonomous study: grant validity (from external host store),
 * expiry, revocation, run & confirmation-reserve caps, wall-time remaining, isolation, and active jobs.
 */
export function getStudyAuthorityStatus(
  store: Store,
  studyId: string,
  options: { nowMs?: number; grantStoreDir?: string; sandboxCapabilities?: SandboxCapabilities } = {},
): StudyAuthoritySummary | null {
  const study = store.study(studyId);
  if (!study.config) return null;
  const cfg = study.config;
  const workflowMode = resolveStudyWorkflowMode(study);
  const expectedDigest = studyApprovalDigest(study);
  const grant = verifyStudyGrantAuthority(store.root, study, {
    expectedApprovalDigest: expectedDigest,
    nowMs: options.nowMs,
    overrideDir: options.grantStoreDir,
  });
  const usage = studyBudgetUsage(store, study.id);
  const pool = getSlotPoolStatus(store, study.id);
  const preparedRunIds = store
    .runsForStudy(study.id)
    .filter(r => r.kind === 'managed' && r.status === 'approved' && !store.jobFor(r.id))
    .map(r => r.id);
  const isolation = verifyWorkerIsolation(study, {
    capabilities: options.sandboxCapabilities,
  });
  const reserved = cfg.reserved_confirmations ?? 0;
  const runsRemaining = Math.max(0, cfg.max_runs - usage.runs_used);
  const confirmationsRemaining = Math.max(0, reserved - usage.confirmations_used);
  const explorationRunsRemaining = Math.max(0, runsRemaining - confirmationsRemaining);
  const wallRemaining = Math.max(0, Math.round((cfg.max_total_wall_time_sec - usage.total_wall_time_sec) * 100) / 100);
  const elapsed = studyElapsedStatus(study, options.nowMs ?? Date.now());
  const seedProgress = studyConfirmationSeedProgress(store, study);

  const blockingReasons: string[] = [];
  if (workflowMode !== 'autonomous' || study.mode !== 'autonomous') {
    blockingReasons.push(`Study workflow is in ${workflowMode} mode; hand off to autonomous mode before unattended dispatch.`);
  }
  if (hasPendingStudyUnlock(study)) {
    blockingReasons.push('Study is paused awaiting immutable-path unlock approval.');
  } else if ((study.status ?? 'active') !== 'active') {
    blockingReasons.push(`Study status is ${study.status}.`);
  }
  if (!grant.ok && grant.reason) {
    blockingReasons.push(grant.reason);
  }
  if (!isolation.ok) {
    blockingReasons.push(
      `Required worker isolation unavailable (${isolation.fallback_reason ?? 'bwrap unavailable'}). ${isolation.remedy ?? ''}`.trim(),
    );
  }
  if (wallRemaining <= 0) {
    blockingReasons.push(`Wall-time budget exhausted (${usage.total_wall_time_sec}s/${cfg.max_total_wall_time_sec}s).`);
  }
  if (elapsed.elapsed_expired) {
    blockingReasons.push(
      `Elapsed wall-clock deadline reached (${elapsed.elapsed_sec}s/${elapsed.max_elapsed_sec}s; deadline ${elapsed.elapsed_deadline_at}).`,
    );
  }
  if (runsRemaining <= 0) {
    blockingReasons.push(`Run budget exhausted (${usage.runs_used}/${cfg.max_runs}).`);
  }

  const baseExecutable = blockingReasons.length === 0;
  return {
    study_id: study.id,
    mode: study.mode ?? 'interactive',
    study_status: study.status ?? 'active',
    protocol_epoch: study.protocol_epoch ?? 1,
    grant_status: grant.status,
    grant_id: grant.grant_id,
    host_id: grant.host_id,
    project_root: grant.project_root,
    approved_at: grant.approved_at,
    expires_at: grant.expires_at,
    time_remaining_sec: grant.time_remaining_sec,
    revoked_at: grant.revoked_at,
    revoked_reason: grant.revoked_reason,
    external_grant_verified: grant.external_grant_verified,
    max_runs: cfg.max_runs,
    runs_used: usage.runs_used,
    runs_remaining: runsRemaining,
    reserved_confirmations: reserved,
    confirmations_used: usage.confirmations_used,
    confirmations_remaining: confirmationsRemaining,
    exploration_runs_used: usage.exploration_runs_used,
    exploration_runs_remaining: explorationRunsRemaining,
    max_wall_time_sec: cfg.max_wall_time_sec,
    max_total_wall_time_sec: cfg.max_total_wall_time_sec,
    wall_time_used_sec: usage.total_wall_time_sec,
    wall_time_remaining_sec: wallRemaining,
    max_elapsed_sec: elapsed.max_elapsed_sec,
    elapsed_started_at: elapsed.elapsed_started_at,
    elapsed_deadline_at: elapsed.elapsed_deadline_at,
    elapsed_sec: elapsed.elapsed_sec,
    elapsed_remaining_sec: elapsed.elapsed_remaining_sec,
    confirmation_seeds: seedProgress.confirmation_seeds,
    completed_confirmation_seeds: seedProgress.completed_confirmation_seeds,
    missing_confirmation_seeds: seedProgress.missing_confirmation_seeds,
    allowed_tools: [...(cfg.allowed_tools ?? [])],
    allowed_device_ids: cfg.allowed_device_ids ? [...cfg.allowed_device_ids] : null,
    network_isolated: !(cfg.sandbox?.allow_network ?? false),
    isolation,
    active_job_ids: pool.active_job_ids,
    active_run_ids: pool.active_run_ids,
    prepared_run_ids: preparedRunIds,
    can_dispatch_exploration: baseExecutable && explorationRunsRemaining > 0,
    can_dispatch_confirmation: baseExecutable && runsRemaining > 0,
    blocking_reasons: blockingReasons,
  };
}

export function checkpointKey(checkpoint: CheckpointRef): string {
  return `${checkpoint.run_id}:${checkpoint.step}:${checkpoint.sha256}`;
}

/** Reconcile the durable checkpoint queue with eval allocations that survived a restart. */
export function getCheckpointEvalRecovery(
  store: Store,
  study: Study,
  runs: Run[],
  persistedDispatchedKeys: string[] = [],
): { dispatchedKeys: Set<string>; preparedEvalRunsByKey: Map<string, Run> } {
  const dispatchedKeys = new Set(persistedDispatchedKeys);
  const preparedEvalRunsByKey = new Map<string, Run>();
  const epoch = study.protocol_epoch ?? 1;
  const currentTransitionId = study.last_transition?.id ?? null;
  const studyActive = (study.status ?? 'active') === 'active';
  for (const run of runs) {
    if (resolveJobKind(run.spec) !== 'eval' || !run.spec.checkpoint_ref) continue;
    const key = checkpointKey(run.spec.checkpoint_ref);
    if (store.jobFor(run.id) || run.status !== 'approved') {
      dispatchedKeys.add(key);
      preparedEvalRunsByKey.delete(key);
    } else if (
      run.kind === 'managed' &&
      run.approval_transition_id !== undefined &&
      (run.approval_transition_id ?? null) !== currentTransitionId
    ) {
      // Never revive an eval run prepared before a study stop, revocation, or workflow transition.
      dispatchedKeys.add(key);
      preparedEvalRunsByKey.delete(key);
    } else if (
      run.kind === 'managed' &&
      (run.protocol_epoch ?? 1) === epoch &&
      studyActive &&
      !dispatchedKeys.has(key)
    ) {
      preparedEvalRunsByKey.set(key, run);
    }
  }
  return { dispatchedKeys, preparedEvalRunsByKey };
}

export function assertAutonomousStudyReady(
  store: Store,
  study: Study,
  options: {
    checkNewRunCap?: boolean;
    runPurpose?: string | null;
    nowMs?: number;
    grantStoreDir?: string;
    checkIsolation?: boolean;
    forceIsolationProbe?: boolean;
    sandboxCapabilities?: SandboxCapabilities;
    /** True ONLY for already-queued worktree jobs in worker.ts when study returned to interactive review. */
    allowReturnedInteractiveQueuedWork?: boolean;
  } = {},
): void {
  if (!study.config) {
    throw new Error('Study does not have an autonomous contract');
  }
  if (!options.allowReturnedInteractiveQueuedWork && store.runsForStudy(study.id).some(r => needsWorkerReview(store.jobFor(r.id)))) {
    throw new StudyTransitionError('unreconciled_jobs_present', 'Stalled or unreconciled jobs require inspection before further dispatch.');
  }
  const workflowMode = resolveStudyWorkflowMode(study);
  if (!options.allowReturnedInteractiveQueuedWork && (study.mode !== 'autonomous' || workflowMode !== 'autonomous')) {
    throw new Error(`Study is not in autonomous mode (workflow_mode=${workflowMode}, mode=${study.mode ?? 'interactive'})`);
  }
  if (hasPendingStudyUnlock(study)) {
    throw new Error('Study is paused awaiting unlock approval. Use Desktop or run mlctl study approve-unlock or reject-unlock with --dialog.');
  }
  if (study.status !== 'active') {
    throw new Error(`Study is not active (status: ${study.status})`);
  }
  const grant = verifyStudyGrantAuthority(store.root, study, {
    expectedApprovalDigest: studyApprovalDigest(study),
    nowMs: options.nowMs,
    overrideDir: options.grantStoreDir,
  });
  if (!grant.ok) {
    throw new Error(grant.reason || 'Autonomous study grant is not valid for dispatch');
  }
  if (options.checkIsolation !== false) {
    const isolation = verifyWorkerIsolation(study, {
      capabilities: options.sandboxCapabilities,
      forceProbe: Boolean(options.forceIsolationProbe),
    });
    if (!isolation.ok) {
      throw new Error(
        `Autonomous study requires Linux sandbox (sandbox.mode="required"), but ${isolation.fallback_reason ?? 'isolation is unavailable'}. ${isolation.remedy ?? ''}`.trim(),
      );
    }
  }
  const usage = studyBudgetUsage(store, study.id);
  if (usage.runs_used > study.config.max_runs || (options.checkNewRunCap && usage.runs_used === study.config.max_runs)) {
    throw new Error(`Autonomous study reached max_runs cap (${usage.runs_used}/${study.config.max_runs})`);
  }
  if (options.checkNewRunCap && (study.config.reserved_confirmations ?? 0) > 0 && options.runPurpose !== 'confirmation') {
    const reserved = study.config.reserved_confirmations ?? 0;
    const confirmationsRemaining = Math.max(0, reserved - usage.confirmations_used);
    const runsRemaining = Math.max(0, study.config.max_runs - usage.runs_used);
    if (runsRemaining - confirmationsRemaining <= 0) {
      throw new Error(
        `Autonomous study reserves ${confirmationsRemaining} remaining launch(es) for confirmation runs (purpose="confirmation"); exploration budget exhausted (${usage.runs_used}/${study.config.max_runs}).`,
      );
    }
  }
  if (usage.total_wall_time_sec >= study.config.max_total_wall_time_sec) {
    throw new Error(`Autonomous study reached max_total_wall_time_sec cap (${usage.total_wall_time_sec}s/${study.config.max_total_wall_time_sec}s)`);
  }
  const elapsed = studyElapsedStatus(study, options.nowMs ?? Date.now());
  if (elapsed.elapsed_expired) {
    throw new Error(
      `Autonomous study reached max_elapsed_sec deadline (${elapsed.elapsed_sec}s/${elapsed.max_elapsed_sec}s; deadline ${elapsed.elapsed_deadline_at})`,
    );
  }
}

function mergeExpectedField(
  field: string,
  studyVal: string | Record<string, string | number | boolean> | undefined,
  runVal: string | Record<string, string | number | boolean> | undefined,
): string | Record<string, string | number | boolean> | undefined {
  if (studyVal === undefined) return runVal;
  if (runVal === undefined) return studyVal;
  if (typeof studyVal === 'string' || typeof runVal === 'string') {
    if (studyVal !== runVal) {
      throw new Error(`Autonomous run startup_check.expected.${field} conflicts with approved study startup_check`);
    }
    return studyVal;
  }
  const merged: Record<string, string | number | boolean> = { ...runVal };
  for (const [k, v] of Object.entries(studyVal)) {
    if (Object.prototype.hasOwnProperty.call(runVal, k) && !Object.is(runVal[k], v)) {
      throw new Error(`Autonomous run startup_check.expected.${field}.${k} conflicts with approved study startup_check`);
    }
    merged[k] = v;
  }
  return merged;
}

function mergeStudyStartupCheck(
  studyCheck: StartupCheckSpec | undefined,
  proposalCheck: StartupCheckSpec | undefined,
  expectedStartupCmd: string[] | undefined,
): StartupCheckSpec | undefined {
  if (!studyCheck?.enabled) {
    if (!proposalCheck) return undefined;
    return {
      ...proposalCheck,
      ...(proposalCheck.command ? {} : expectedStartupCmd ? { command: expectedStartupCmd } : {}),
    };
  }
  if (proposalCheck && proposalCheck.enabled === false) {
    throw new Error('Autonomous run cannot disable approved study startup_check');
  }
  if (studyCheck.stop_on_mismatch !== false && proposalCheck?.stop_on_mismatch === false) {
    throw new Error('Autonomous run cannot weaken approved study startup_check.stop_on_mismatch');
  }
  const mergedTimeout =
    studyCheck.timeout_seconds !== undefined && proposalCheck?.timeout_seconds !== undefined
      ? Math.min(studyCheck.timeout_seconds, proposalCheck.timeout_seconds)
      : (proposalCheck?.timeout_seconds ?? studyCheck.timeout_seconds);
  const studyExp = studyCheck.expected;
  const propExp = proposalCheck?.expected;
  const mergedExpected =
    studyExp || propExp
      ? {
          ...(mergeExpectedField('model', studyExp?.model, propExp?.model) !== undefined
            ? { model: mergeExpectedField('model', studyExp?.model, propExp?.model) }
            : {}),
          ...(mergeExpectedField('optimizer', studyExp?.optimizer, propExp?.optimizer) !== undefined
            ? { optimizer: mergeExpectedField('optimizer', studyExp?.optimizer, propExp?.optimizer) }
            : {}),
          ...(mergeExpectedField('scheduler', studyExp?.scheduler, propExp?.scheduler) !== undefined
            ? { scheduler: mergeExpectedField('scheduler', studyExp?.scheduler, propExp?.scheduler) }
            : {}),
          ...(studyExp?.parameters || propExp?.parameters
            ? {
                parameters: mergeExpectedField(
                  'parameters',
                  studyExp?.parameters,
                  propExp?.parameters,
                ) as Record<string, string | number | boolean>,
              }
            : {}),
        }
      : undefined;
  const cmd = proposalCheck?.command ?? expectedStartupCmd ?? studyCheck.command;
  return {
    enabled: true,
    ...(cmd ? { command: cmd } : {}),
    ...(mergedTimeout !== undefined ? { timeout_seconds: mergedTimeout } : {}),
    ...(mergedExpected && Object.keys(mergedExpected).length > 0 ? { expected: mergedExpected } : {}),
    ...(studyCheck.stop_on_mismatch !== undefined || proposalCheck?.stop_on_mismatch !== undefined
      ? { stop_on_mismatch: studyCheck.stop_on_mismatch !== false ? true : Boolean(proposalCheck?.stop_on_mismatch) }
      : {}),
  };
}

function assertStartupCheckMatchesStudy(
  studyCheck: StartupCheckSpec | undefined,
  runCheck: StartupCheckSpec | undefined,
  allowedStartupCmd: string[],
): void {
  if (studyCheck?.enabled) {
    if (!runCheck?.enabled) {
      throw new Error('Autonomous run must keep approved study startup_check enabled');
    }
    if (studyCheck.stop_on_mismatch !== false && runCheck.stop_on_mismatch === false) {
      throw new Error('Autonomous run cannot weaken approved study startup_check.stop_on_mismatch');
    }
    if (
      studyCheck.timeout_seconds !== undefined &&
      runCheck.timeout_seconds !== undefined &&
      runCheck.timeout_seconds > studyCheck.timeout_seconds
    ) {
      throw new Error(
        `Autonomous run startup_check.timeout_seconds (${runCheck.timeout_seconds}s) exceeds study startup_check.timeout_seconds (${studyCheck.timeout_seconds}s)`,
      );
    }
    if (studyCheck.expected) {
      for (const section of ['model', 'optimizer', 'scheduler'] as const) {
        const sVal = studyCheck.expected[section];
        if (sVal === undefined) continue;
        const rVal = runCheck.expected?.[section];
        if (rVal === undefined) {
          throw new Error(`Autonomous run startup_check.expected.${section} cannot omit approved study expectation`);
        }
        mergeExpectedField(section, sVal, rVal);
      }
      if (studyCheck.expected.parameters) {
        if (!runCheck.expected?.parameters) {
          throw new Error('Autonomous run startup_check.expected.parameters cannot omit approved study expectations');
        }
        for (const [k, v] of Object.entries(studyCheck.expected.parameters)) {
          if (!Object.prototype.hasOwnProperty.call(runCheck.expected.parameters, k) || !Object.is(runCheck.expected.parameters[k], v)) {
            throw new Error(`Autonomous run startup_check.expected.parameters.${k} must match approved study expectation`);
          }
        }
      }
    }
  }
  if (runCheck?.command && !arraysEqual(runCheck.command, allowedStartupCmd)) {
    throw new Error('Autonomous run startup_check.command does not match the approved study startup_check_command_template/command_template');
  }
}

function applyDeclaredConfigParameters(
  worktreePath: string,
  parameterSchema: StudyParameterSchema | undefined,
  parameters: Record<string, string | number | boolean> | undefined,
): void {
  if (!parameterSchema || !parameters) return;
  const updatesByFile = new Map<string, Array<{ key: string; value: string | number | boolean }>>();
  for (const key of Object.keys(parameters).sort()) {
    const spec = parameterSchema[key];
    if (!spec?.config_file || !spec.config_key) continue;
    const list = updatesByFile.get(spec.config_file) ?? [];
    list.push({ key: spec.config_key, value: parameters[key]! });
    updatesByFile.set(spec.config_file, list);
  }
  for (const [relFile, updates] of updatesByFile.entries()) {
    const { abs } = assertSafeProjectPath(worktreePath, relFile, { label: 'Parameter config file', requireExisting: true });
    const parsed = JSON.parse(readFileSync(abs, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Parameter config file ${relFile} must contain a JSON object`);
    }
    const obj = parsed as Record<string, unknown>;
    for (const u of updates) {
      obj[u.key] = u.value;
    }
    writeFileSync(abs, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  }
}

/** Verify that an autonomous run's command, eval_command, timeout, and protocol_epoch match the approved study. */
export function assertAutonomousRunMatchesStudy(study: Study, run: Run): void {
  const config = study.config;
  if (!config) throw new Error('Study has no autonomous configuration');
  const jobKind = resolveJobKind(run.spec);
  if (run.spec.purpose === 'eval' && jobKind !== 'eval') {
    throw new Error(`Autonomous run with purpose="eval" must have job_kind="eval" (got "${jobKind}")`);
  }
  if (jobKind === 'eval') {
    const allowedEvalCmd = config.eval_command_template ?? config.command_template;
    if (!arraysEqual(run.spec.command, allowedEvalCmd)) {
      throw new Error('Autonomous standalone eval run command does not match the approved study eval_command_template/command_template');
    }
    if (run.spec.eval_command !== undefined) {
      throw new Error('Standalone eval run must not specify a nested eval_command');
    }
    if (!run.spec.checkpoint_ref) {
      throw new Error('Autonomous standalone eval run requires an immutable checkpoint_ref');
    }
  } else {
    if (run.spec.parameters && Object.keys(run.spec.parameters).length > 0) {
      if (!config.parameter_schema) {
        throw new Error('Autonomous run specifies parameters, but study does not declare parameter_schema');
      }
      const paramCheck = validateExperimentProposal(
        { name: run.spec.name, parameters: run.spec.parameters },
        { parameterSchema: config.parameter_schema },
      );
      if (!paramCheck.ok) {
        throw new Error(paramCheck.errors.map(e => e.message).join('; '));
      }
    }
    const expectedCmd = computeEffectiveCommand(config.command_template, config.parameter_schema, run.spec.parameters);
    if (!arraysEqual(run.spec.command, expectedCmd)) {
      throw new Error('Autonomous run command does not match the approved study command_template');
    }
    if (config.eval_command_template) {
      if (!run.spec.eval_command || !arraysEqual(run.spec.eval_command, config.eval_command_template)) {
        throw new Error('Autonomous run eval_command does not match the approved study eval_command_template');
      }
    } else if (run.spec.eval_command !== undefined) {
      throw new Error('Autonomous study does not approve an eval_command');
    }
    const allowedStartupCmd = computeEffectiveCommand(
      config.startup_check_command_template ?? config.command_template,
      config.parameter_schema,
      run.spec.parameters,
    );
    assertStartupCheckMatchesStudy(config.startup_check, run.spec.startup_check, allowedStartupCmd);
  }
  if (run.spec.timeout_seconds > config.max_wall_time_sec) {
    throw new Error(`Run timeout_seconds (${run.spec.timeout_seconds}s) exceeds study max_wall_time_sec (${config.max_wall_time_sec}s)`);
  }
  if ((run.protocol_epoch ?? 1) !== (study.protocol_epoch ?? 1)) {
    throw new Error(`Run protocol_epoch (${run.protocol_epoch ?? 1}) does not match current study protocol_epoch (${study.protocol_epoch ?? 1})`);
  }
  if (config.metric && run.spec.metric !== config.metric) {
    throw new Error(`Autonomous run metric (${run.spec.metric}) does not match approved study metric (${config.metric})`);
  }
  if (config.direction && run.spec.direction !== config.direction) {
    throw new Error(`Autonomous run direction (${run.spec.direction}) does not match approved study direction (${config.direction})`);
  }
  if (config.protocol) {
    for (const field of ['dataset', 'split', 'evaluation'] as const) {
      if (run.spec.protocol[field] !== config.protocol[field]) {
        throw new Error(`Autonomous run protocol.${field} (${run.spec.protocol[field]}) does not match approved study protocol.${field} (${config.protocol[field]})`);
      }
    }
  }
  if (config.split_role && run.spec.split_role !== config.split_role) {
    throw new Error(
      `Autonomous run split_role (${run.spec.split_role ?? '(unset)'}) does not match approved study split_role (${config.split_role})`,
    );
  }
  if (config.split_digest && run.spec.split_digest !== config.split_digest) {
    throw new Error(
      `Autonomous run split_digest (${run.spec.split_digest ?? '(unset)'}) does not match approved study split_digest (${config.split_digest})`,
    );
  }
  if (run.spec.metrics_file) {
    const cleanMf = validateRelativeWorktreePath(run.spec.metrics_file);
    assertNoSecretPathSegments(cleanMf, 'Metrics file');
    if (pathMatchesTier(cleanMf, config.mutable_paths) || pathMatchesTier(cleanMf, config.immutable_paths)) {
      throw new Error(`Autonomous run metrics_file cannot reside inside mutable_paths or immutable_paths: ${cleanMf}`);
    }
  }
  for (const file of run.spec.artifacts ?? []) {
    const cleanArt = validateRelativeWorktreePath(file);
    assertNoSecretPathSegments(cleanArt, 'Artifact');
  }
}

/**
 * Pre-launch verifier for autonomous worktrees:
 * - Verifies SHA-256 of every immutable_paths entry matches study.config.immutable_digest (no symlink ancestors).
 * - Verifies every declared symlink_caches target is still a symlink pointing to realpathSync(hostSource).
 * - Verifies `git status --porcelain=v1 -z -uall` has no untracked files outside allowed_output_paths/mutable_paths,
 *   no edits/renames outside mutable_paths (checking both old and new paths), and no symlinks in mutable/output paths.
 */
export function verifyWorktreeLocks(study: Study, worktreePath: string, projectRoot?: string): {
  ok: true;
  immutable_digest: string;
  modified_mutable_files: string[];
} {
  if (!study.config) throw new Error('Study has no autonomous lock configuration');
  const realWt = realpathSync(worktreePath);
  const actualDigest = computeImmutableDigest(realWt, study.config.immutable_paths);
  if (actualDigest !== study.config.immutable_digest) {
    throw new Error(
      `Immutable file integrity check failed (expected ${study.config.immutable_digest.slice(0, 12)}, got ${actualDigest.slice(0, 12)}). ` +
      'Use `mlctl study propose-unlock --patch ... --reason ...` to request a protocol_epoch unlock.'
    );
  }

  // Verify every symlink cache entry is still a symlink to the exact approved host source.
  const symlinkCaches = study.config.symlink_caches ?? {};
  const symlinkTargets = Object.keys(symlinkCaches);
  for (const [relTarget, hostSource] of Object.entries(symlinkCaches)) {
    const cleanRel = validateRelativeWorktreePath(relTarget);
    const dest = resolve(realWt, cleanRel);
    const stat = lstatSafe(dest);
    if (!stat || !stat.isSymbolicLink()) {
      throw new Error(`Symlink cache was removed or replaced by non-symlink: ${cleanRel}`);
    }
    const resolvedSource = projectRoot ? resolveSymlinkCacheSource(projectRoot, hostSource) : hostSource;
    if (!existsSync(resolvedSource) || realpathSync(dest) !== realpathSync(resolvedSource)) {
      throw new Error(`Symlink cache target no longer points to approved source: ${cleanRel}`);
    }
  }

  const allowedOutputs = study.config.allowed_output_paths ?? [];
  const entries = gitStatusEntries(realWt, true);
  const modifiedMutable = new Set<string>();

  for (const entry of entries) {
    const pathsToCheck = entry.oldPath ? [entry.path, entry.oldPath] : [entry.path];
    for (const file of pathsToCheck) {
      if (symlinkTargets.includes(file)) continue;
      if (pathMatchesTier(file, symlinkTargets)) {
        throw new Error(`Unexpected file under symlink cache path: ${file}`);
      }
      if (pathMatchesTier(file, study.config.immutable_paths)) {
        throw new Error(`Modification to immutable path is forbidden: ${file}`);
      }
      if (entry.status === '??') {
        if (pathMatchesTier(file, allowedOutputs)) {
          assertNoSymlinkInRelativePath(realWt, file);
          continue;
        }
        if (pathMatchesTier(file, study.config.mutable_paths)) {
          assertNoSymlinkInRelativePath(realWt, file);
          modifiedMutable.add(file);
          continue;
        }
        throw new Error(`Untracked file outside allowed outputs and mutable_paths is forbidden: ${file}`);
      }
      if (!pathMatchesTier(file, study.config.mutable_paths)) {
        throw new Error(`Modification outside mutable_paths is forbidden: ${file}`);
      }
      assertNoSymlinkInRelativePath(realWt, file);
      modifiedMutable.add(file);
    }
  }

  // Also reject `.gitignore`-matched files (e.g. planted `__pycache__/*.pyc` or `.env`)
  // outside declared symlink_caches and allowed_output_paths.
  const ignoredFiles = gitIgnoredEntries(realWt, true);
  for (const file of ignoredFiles) {
    if (symlinkTargets.includes(file)) continue;
    if (pathMatchesTier(file, symlinkTargets)) {
      throw new Error(`Unexpected ignored file under symlink cache path: ${file}`);
    }
    if (pathMatchesTier(file, allowedOutputs)) {
      assertNoSymlinkInRelativePath(realWt, file);
      continue;
    }
    throw new Error(`Ignored file outside allowed_output_paths is forbidden in autonomous worktree: ${file}`);
  }

  return { ok: true, immutable_digest: actualDigest, modified_mutable_files: [...modifiedMutable] };
}

/**
 * Create an autonomous run with isolated git worktree, enforced command template,
 * hard caps, and study-level approval binding.
 */
export function prepareAutonomousRun(
  store: Store,
  studyId: string,
  input: Partial<RunSpec> & {
    name: string;
    metric?: string;
    direction?: 'maximize' | 'minimize';
    protocol?: RunSpec['protocol'];
    annotations?: Record<string, unknown>;
  },
  options: {
    patch?: string | null;
    attemptId?: string;
    dispatchId?: string;
    controllerLeaseToken?: string;
    expectedTransitionId?: string | null;
    nowMs?: number;
    grantStoreDir?: string;
    sandboxCapabilities?: SandboxCapabilities;
  } = {},
): Run {
  const study = store.study(studyId);
  assertDispatchLease(store, studyId, options.controllerLeaseToken, options.nowMs);
  if (options.expectedTransitionId !== undefined && (study.last_transition?.id ?? null) !== options.expectedTransitionId) {
    throw new Error('Study workflow changed during provider turn');
  }
  assertAutonomousStudyReady(store, study, {
    checkNewRunCap: true,
    runPurpose: input.purpose ?? null,
    nowMs: options.nowMs,
    grantStoreDir: options.grantStoreDir,
    forceIsolationProbe: !options.sandboxCapabilities && study.config?.sandbox?.mode === 'required',
    sandboxCapabilities: options.sandboxCapabilities,
  });
  const config = study.config!;

  const protocol = input.protocol ?? config.protocol;
  const splitRole = input.split_role ?? config.split_role;
  const splitDigest = input.split_digest ?? config.split_digest;
  if (study.finalists || (protocol && evaluationRole({ protocol, split_role: splitRole }) !== 'validation'))
    throw new Error('Protected evaluation is external and cannot be dispatched by Auto Mode');
  const isStandaloneEval = input.job_kind === 'eval' || input.purpose === 'eval';
  if (isStandaloneEval && !input.checkpoint_ref) throw new Error('Standalone eval run requires checkpoint_ref');
  if (input.checkpoint_ref) {
    const ckptState = verifyCheckpointRef(store, input.checkpoint_ref);
    if (ckptState !== 'verified') {
      throw new Error(`Checkpoint integrity check failed (${ckptState}): ${input.checkpoint_ref.path}`);
    }
  }
  const command =
    input.command ??
    (isStandaloneEval
      ? (config.eval_command_template ?? config.command_template)
      : computeEffectiveCommand(config.command_template, config.parameter_schema, input.parameters));
  const evalCommand = isStandaloneEval ? undefined : (input.eval_command ?? config.eval_command_template);
  const expectedStartupCmd =
    !isStandaloneEval && (config.startup_check_command_template || input.parameters)
      ? computeEffectiveCommand(
          config.startup_check_command_template ?? config.command_template,
          config.parameter_schema,
          input.parameters,
        )
      : undefined;
  const startupCheck = isStandaloneEval
    ? undefined
    : mergeStudyStartupCheck(config.startup_check, input.startup_check, expectedStartupCmd);
  const timeoutSec = input.timeout_seconds ?? config.max_wall_time_sec;
  const metric = input.metric ?? config.metric;
  const direction = input.direction ?? config.direction;
  if (config.objective?.kind === 'quality_at_fixed_time' && timeoutSec < config.objective.seconds)
    throw new Error('Run timeout must be at least the fixed time objective seconds');

  const currentEpoch = study.protocol_epoch ?? 1;
  const parentId = input.parent_run_id ?? input.baseline_run_id ?? study.root_run_id ?? null;
  let baseRef = study.base_ref!;
  let parentRun: Run | null = null;
  if (parentId) {
    parentRun = store.run(parentId);
    if (evaluationRole(parentRun.spec) !== 'validation') throw new Error('Protected results cannot be training parents');
    // Only branch from parent's worktree if it belongs to the same protocol_epoch;
    // after an unlock bump, branch from the updated study.base_ref so immutable_paths match!
    if ((parentRun.protocol_epoch ?? 1) === currentEpoch && parentRun.worktree_branch && gitRefExists(store.root, parentRun.worktree_branch)) {
      baseRef = parentRun.worktree_branch;
    }
  }

  // Prevent agents from spoofing purpose="confirmation" with new code/parameter mutations
  // to spend confirmation-reserved launches on ordinary exploration.
  if (!isStandaloneEval && (config.reserved_confirmations ?? 0) > 0 && input.purpose === 'confirmation') {
    if (!parentRun) {
      throw new Error(
        'Confirmation runs in a study with reserved_confirmations must reference an existing parent_run_id.',
      );
    }
    if (options.patch && options.patch.trim()) {
      throw new Error(
        'Confirmation runs cannot introduce new mutable-file edits when reserved_confirmations is configured; use purpose="exploration" instead.',
      );
    }
    const parentParams = parentRun.spec.parameters ?? {};
    const nextParams = input.parameters ?? {};
    const keys = new Set([...Object.keys(parentParams), ...Object.keys(nextParams)]);
    for (const key of keys) {
      if (!Object.is(parentParams[key], nextParams[key])) {
        throw new Error(
          `Confirmation runs cannot mutate parameter "${key}" relative to parent ${parentRun.id} when reserved_confirmations is configured; use purpose="exploration" instead.`,
        );
      }
    }
    if (
      command.length !== parentRun.spec.command.length ||
      command.some((tok, idx) => tok !== parentRun.spec.command[idx])
    ) {
      throw new Error(
        `Confirmation runs cannot mutate command arguments relative to parent ${parentRun.id} when reserved_confirmations is configured; use purpose="exploration" instead.`,
      );
    }
    const parentCkpt = parentRun.spec.checkpoint_ref ?? null;
    const nextCkpt = input.checkpoint_ref ?? null;
    if (
      (parentCkpt === null) !== (nextCkpt === null) ||
      (parentCkpt &&
        nextCkpt &&
        (parentCkpt.run_id !== nextCkpt.run_id ||
          parentCkpt.step !== nextCkpt.step ||
          parentCkpt.path !== nextCkpt.path ||
          parentCkpt.sha256.toLowerCase() !== nextCkpt.sha256.toLowerCase()))
    ) {
      throw new Error(
        `Confirmation runs cannot mutate checkpoint_ref relative to parent ${parentRun.id} when reserved_confirmations is configured; use purpose="exploration" instead.`,
      );
    }
    if (config.confirmation_seeds && config.confirmation_seeds.length > 0) {
      if (typeof input.seed !== 'number' || !Number.isSafeInteger(input.seed) || !config.confirmation_seeds.includes(input.seed)) {
        throw new Error(
          `Confirmation run seed must be one of the configured confirmation_seeds [${config.confirmation_seeds.join(', ')}] (got ${String(input.seed ?? 'unset')}).`,
        );
      }
    }
  } else if (
    !isStandaloneEval &&
    (config.reserved_confirmations ?? 0) === 0 &&
    config.confirmation_seeds &&
    config.confirmation_seeds.length > 0
  ) {
    if (typeof input.seed !== 'number' || !Number.isSafeInteger(input.seed) || !config.confirmation_seeds.includes(input.seed)) {
      throw new Error(
        `Run seed must be one of the configured confirmation_seeds [${config.confirmation_seeds.join(', ')}] (got ${String(input.seed ?? 'unset')}).`,
      );
    }
  }

  if (!isStandaloneEval && input.seed === undefined) {
    if (input.purpose === 'confirmation' && ((config.reserved_confirmations ?? 0) > 0 || (config.promote_after_seeds ?? 1) > 1)) {
      throw new Error(
        'Missing required experiment seed for confirmation run. Pass an integer seed so MLSTACK_SEED is set before launch.',
      );
    }
    const seedScript = scriptRequiresSeedEnv(store.root, command, evalCommand);
    if (seedScript) {
      throw new Error(
        `Missing required experiment seed: "${seedScript}" reads MLSTACK_SEED unconditionally, but run seed is unset. Pass an integer seed before launch.`,
      );
    }
  }

  const spec = validateSpec({
    ...input,
    ...(isStandaloneEval ? { job_kind: 'eval' as const } : {}),
    metric,
    direction,
    protocol,
    ...(splitDigest !== undefined ? { split_digest: splitDigest } : {}),
    ...(splitRole !== undefined ? { split_role: splitRole } : {}),
    command,
    ...(evalCommand ? { eval_command: evalCommand } : {}),
    ...(startupCheck ? { startup_check: startupCheck } : {}),
    timeout_seconds: timeoutSec,
    ...(parentId ? { parent_run_id: parentId } : {}),
  });

  const annotations =
    input.annotations && typeof input.annotations === 'object' && !Array.isArray(input.annotations) && Object.keys(input.annotations).length > 0
      ? { ...input.annotations }
      : null;

  const runId = id('run');
  const draftRun: Run = {
    ...(options.attemptId ? { attempt_id: options.attemptId, dispatch_id: options.dispatchId ?? runId } : {}),
    id: runId,
    study_id: studyId,
    kind: 'managed',
    spec,
    provenance: null,
    status: 'approved',
    ingestion: 'pending',
    ingestion_error: null,
    approval_digest: null,
    approved_at: now(),
    created_at: now(),
    parent_run_id: parentId,
    worktree_branch: null,
    worktree_path: null,
    protocol_epoch: currentEpoch,
    diff_stats: null,
    ...(annotations ? { annotations } : {}),
    mlflow: null,
    mlflow_error: null,
  };
  assertAutonomousRunMatchesStudy(study, draftRun);

  const wt = createRunWorktree(store, draftRun, {
    baseRef,
    symlinkCaches: config.symlink_caches,
  });

  try {
    // Apply verified turn patch & declared JSON config parameters BEFORE lock verification and SQLite commit
    // so a patch conflict on a diverged non-root parent never leaves an orphaned approved run or burns max_runs.
    if (options.patch && options.patch.trim()) {
      const tmpPatch = join(store.state, 'worktrees', `.apply-${runId}.patch`);
      writeFileSync(tmpPatch, options.patch, { mode: 0o600 });
      try {
        execFileSync('git', ['apply', tmpPatch], { cwd: wt.worktreePath, stdio: ['ignore', 'pipe', 'pipe'] });
      } finally {
        rmSync(tmpPatch, { force: true });
      }
    }
    if (!isStandaloneEval) {
      applyDeclaredConfigParameters(wt.worktreePath, config.parameter_schema, spec.parameters);
    }
    // Verify worktree locks and immutable digest match current epoch after applying edits.
    verifyWorktreeLocks(study, wt.worktreePath, store.root);
    draftRun.worktree_branch = wt.branch;
    draftRun.worktree_path = relative(store.root, wt.worktreePath);
    for (const file of spec.artifacts ?? []) {
      assertSafeProjectPath(wt.worktreePath, file, { label: 'Artifact', requireExisting: false });
    }
    if (spec.metrics_file) {
      assertSafeProjectPath(wt.worktreePath, spec.metrics_file, { label: 'Metrics file', requireExisting: false });
    }
    draftRun.provenance = provenance(wt.worktreePath, spec);
    draftRun.approval_digest = executionDigest(spec, draftRun.provenance);

    store.transaction(() => {
      // Re-check grant, isolation, reserved confirmations, caps, and study state atomically under BEGIN IMMEDIATE
      // to prevent concurrent dispatch races.
      const freshStudy = store.study(studyId);
      assertDispatchLease(store, studyId, options.controllerLeaseToken, options.nowMs);
      if (freshStudy.last_transition?.id !== study.last_transition?.id) throw new Error('Study workflow changed during preparation');
      if (draftRun.dispatch_id && store.runsForStudy(studyId).some(r => r.dispatch_id === draftRun.dispatch_id)) {
        throw new Error('Dispatch already allocated. Reconnect to the existing run.');
      }
      draftRun.approval_transition_id = freshStudy.last_transition?.id ?? null;
      if (freshStudy.config?.max_elapsed_sec !== undefined && !freshStudy.elapsed_started_at) {
        const startMs = options.nowMs ?? Date.now();
        freshStudy.elapsed_started_at = new Date(startMs).toISOString();
        freshStudy.elapsed_deadline_at = new Date(startMs + freshStudy.config.max_elapsed_sec * 1000).toISOString();
        store.put('studies', freshStudy);
        store.event('study.elapsed_clock_started', freshStudy.id, {
          elapsed_started_at: freshStudy.elapsed_started_at,
          elapsed_deadline_at: freshStudy.elapsed_deadline_at,
          max_elapsed_sec: freshStudy.config.max_elapsed_sec,
          protocol_epoch: freshStudy.protocol_epoch ?? 1,
        });
      }
      assertAutonomousStudyReady(store, freshStudy, {
        checkNewRunCap: true,
        runPurpose: draftRun.spec.purpose ?? null,
        nowMs: options.nowMs,
        grantStoreDir: options.grantStoreDir,
        sandboxCapabilities: options.sandboxCapabilities,
      });
      // Prevent duplicate confirmation seeds across restarts on the same candidate / baseline.
      if (!isStandaloneEval && freshStudy.config?.confirmation_seeds?.length) {
        const enforcesConfirmation =
          (freshStudy.config.reserved_confirmations ?? 0) > 0
            ? draftRun.spec.purpose === 'confirmation'
            : true;
        if (enforcesConfirmation && typeof draftRun.spec.seed === 'number') {
          const dup = store.runsForStudy(studyId).find(r =>
            r.kind === 'managed' &&
            resolveJobKind(r.spec) !== 'eval' &&
            (r.protocol_epoch ?? 1) === (freshStudy.protocol_epoch ?? 1) &&
            r.status !== 'failed' &&
            r.status !== 'cancelled' &&
            ((freshStudy.config!.reserved_confirmations ?? 0) === 0 || r.spec.purpose === 'confirmation') &&
            r.spec.seed === draftRun.spec.seed &&
            (r.provenance?.source_digest ?? null) === (draftRun.provenance?.source_digest ?? null),
          );
          if (dup) {
            throw new Error(
              `Confirmation seed ${draftRun.spec.seed} is already ${dup.status} in run ${dup.id}; refusing duplicate confirmation launch.`,
            );
          }
        }
      }
      assertAutonomousRunMatchesStudy(freshStudy, draftRun);
      store.put('runs', draftRun);
      store.event('run.proposed', draftRun.id, draftRun);
      store.event('run.approved', draftRun.id, {
        digest: draftRun.approval_digest,
        author: 'autonomous_study',
        study_approval_digest: freshStudy.config!.approval_digest,
      });
    });

    return draftRun;
  } catch (error) {
    removeRunWorktree(store.root, wt.worktreePath, wt.branch);
    throw error;
  }
}

function assertNoActiveOrUnresolvedStudyJobs(store: Store, studyId: string, actionLabel: string): void {
  const runs = store.runsForStudy(studyId);
  const unreconciled: string[] = [];
  const active: string[] = [];
  const nowMs = Date.now();
  for (const run of runs) {
    const job = store.jobFor(run.id);
    if (!job) continue;
    if (needsWorkerReview(job)) {
      unreconciled.push(job.id);
      continue;
    }
    const ownership = resolveJobDeviceOwnership(job, nowMs);
    if (ownership === 'active_lease') {
      active.push(job.id);
    } else if (ownership === 'quarantined_live_child' || ownership === 'quarantined_unresolved_child') {
      unreconciled.push(job.id);
    }
  }
  if (unreconciled.length > 0) {
    throw new StudyTransitionError(
      'unreconciled_jobs_present',
      `Resolve stalled, orphaned, or unreconciled job(s) [${unreconciled.join(', ')}] before ${actionLabel}.`,
    );
  }
  if (active.length > 0) {
    throw new StudyTransitionError(
      'unreconciled_jobs_present',
      `Wait for or stop active job(s) [${active.join(', ')}] before ${actionLabel}.`,
    );
  }
}

export interface ProposeStudyUnlockOptions {
  expectedProtocolEpoch?: number;
  expectedTransitionId?: string | null;
}

/**
 * Escape hatch step 1: propose an unlock patch for immutable_paths.
 * Transitions study to `paused_awaiting_approval`.
 */
export function proposeStudyUnlock(
  store: Store,
  studyId: string,
  patchPath: string,
  reason: string,
  proposedBy = 'agent',
  options?: ProposeStudyUnlockOptions,
): Study {
  if (!reason?.trim()) throw new Error('Unlock proposal requires a non-empty --reason');
  const resolvedPatch = projectPath(store.root, patchPath);
  const st = lstatSafe(resolvedPatch);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Patch file must be a regular project-local file: ${patchPath}`);
  }
  const bytes = readFileSync(resolvedPatch);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMMUTABLE_FILE_BYTES) {
    throw new Error('Patch file must be nonempty and at most 4 MiB');
  }
  const patchSha = sha256(bytes);

  return store.transaction(() => {
    const study = store.study(studyId);
    if (!study.config) {
      throw new Error('Unlock proposals apply only to studies with an autonomous contract');
    }
    if (study.finalists) {
      throw new Error('Frozen finalist selection closes protocol unlocks');
    }
    if (study.status === 'completed' || study.status === 'stopped') {
      throw new Error(`Cannot propose a protocol unlock while study is ${study.status}`);
    }
    if (hasPendingStudyUnlock(study)) {
      throw new Error('Study already has a pending unlock proposal');
    }
    const currentEpoch = study.protocol_epoch ?? 1;
    if (options?.expectedProtocolEpoch !== undefined && currentEpoch !== options.expectedProtocolEpoch) {
      throw new Error(
        `Study protocol_epoch changed before unlock proposal (expected ${options.expectedProtocolEpoch}, found ${currentEpoch})`,
      );
    }
    if (
      options?.expectedTransitionId !== undefined &&
      (study.last_transition?.id ?? null) !== options.expectedTransitionId
    ) {
      throw new Error('Study workflow transition changed before unlock proposal; refresh and retry.');
    }
    const priorState = snapshotStudyTransitionState(store, study);
    const unlockId = id('unlock');
    const studyDir = join(store.state, 'studies', study.id);
    mkdirSync(studyDir, { recursive: true, mode: 0o700 });
    const storedPatch = join(studyDir, `${unlockId}.patch`);
    writeFileSync(storedPatch, bytes, { mode: 0o600 });

    const proposal: UnlockProposal = {
      id: unlockId,
      patch_path: relative(store.root, storedPatch),
      patch_sha256: patchSha,
      reason: reason.trim(),
      proposed_at: now(),
      proposed_by: proposedBy,
    };
    study.status = 'paused_awaiting_approval';
    study.pending_unlock = proposal;
    recordStudyTransition(store, study, {
      priorState,
      actor: proposedBy,
      reason: proposal.reason,
      reasonCode: 'unlock_requested',
      approvalReference: proposal.id,
    });
    store.event('study.unlock_proposed', study.id, proposal);
    return study;
  });
}

export interface UnlockApprovalBinding {
  expectedUnlockId?: string;
  expectedPatchSha256?: string;
  expectedProtocolEpoch?: number;
  expectedBaseRef?: string;
  expectedBaseRefSha?: string;
  expectedImmutableDigest?: string;
  expectedPreUnlockApprovalDigest?: string;
  expectedPriorApprovedAt?: string | null;
  expectedPriorApprovalDigest?: string | null;
  expectedPriorGrantRevokedAt?: string | null;
  expectedTransitionId?: string | null;
  expectedRootRunId?: string | null;
  expectedRootRunSourceDigest?: string | null;
}

export interface PreparedStudyUnlockApproval {
  study: Study;
  proposal: UnlockProposal;
  baseRefSha: string;
  immutableDigest: string;
  preUnlockApprovalDigest: string;
  priorApprovedAt: string | null;
  priorApprovalDigest: string | null;
  priorGrantRevokedAt: string | null;
  transitionId: string | null;
  rootRunId: string | null;
  rootRunSourceDigest: string | null;
  patchBytes: Buffer;
}

/**
 * Read-only preparation of a pending immutable-path unlock proposal with full pre-unlock config,
 * prior approval state, pinned base_ref commit SHA, and verified patch bytes.
 */
export function prepareStudyUnlockApproval(store: Store, studyId: string): PreparedStudyUnlockApproval {
  const study = store.study(studyId);
  if (study.mode !== 'autonomous' || !study.config || !study.base_ref) {
    throw new Error('Study is not an autonomous study');
  }
  if (study.finalists) {
    throw new Error('Frozen finalist selection closes protocol unlocks');
  }
  if (study.status === 'completed') {
    throw new Error('Cannot approve protocol unlock on a completed study');
  }
  if (!study.pending_unlock) {
    throw new Error('Study has no pending unlock proposal to approve');
  }
  const proposal = study.pending_unlock;
  const storedPatch = resolve(store.root, proposal.patch_path);
  if (!storedPatch.startsWith(store.root + sep)) {
    throw new Error('Stored unlock patch file escapes repository root');
  }
  const st = lstatSafe(storedPatch);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1 || realpathSync(storedPatch) !== storedPatch) {
    throw new Error('Stored unlock patch file is missing or is not a regular file');
  }
  if (st.size === 0 || st.size > MAX_IMMUTABLE_FILE_BYTES) {
    throw new Error(`Stored unlock patch file must be nonempty and at most ${MAX_IMMUTABLE_FILE_BYTES} bytes`);
  }
  const patchBytes = readFileSync(storedPatch);
  if (patchBytes.byteLength === 0 || patchBytes.byteLength > MAX_IMMUTABLE_FILE_BYTES) {
    throw new Error(`Stored unlock patch file must be nonempty and at most ${MAX_IMMUTABLE_FILE_BYTES} bytes`);
  }
  if (sha256(patchBytes) !== proposal.patch_sha256) {
    throw new Error('Unlock patch integrity check failed');
  }
  const canonical = resolveCanonicalStudyBranch(store.root, study);
  assertBranchNotCheckedOutInAnyWorktree(store.root, canonical.fullRef);
  const baseRefSha = canonical.commitSha;
  const actualBaseImmutableDigest = computeImmutableDigestFromRef(store.root, baseRefSha, study.config.immutable_paths);
  if (actualBaseImmutableDigest !== study.config.immutable_digest) {
    throw new Error('Study base_ref immutable_paths changed outside unlock flow. Review and re-approve.');
  }
  const preUnlockApprovalDigest = studyApprovalDigest(study);
  const rootRunId = study.root_run_id ?? null;
  const rootRunSourceDigest = resolveRootRunSourceDigest(store, rootRunId);
  return {
    study,
    proposal,
    baseRefSha,
    immutableDigest: study.config.immutable_digest,
    preUnlockApprovalDigest,
    priorApprovedAt: study.config.approved_at ?? null,
    priorApprovalDigest: study.config.approval_digest ?? null,
    priorGrantRevokedAt: study.config.grant_revoked_at ?? null,
    transitionId: study.last_transition?.id ?? null,
    rootRunId,
    rootRunSourceDigest,
    patchBytes,
  };
}

function assertUnlockApprovalBinding(
  study: Study,
  actualBaseSha: string,
  actualRootSourceDigest: string | null,
  expected?: UnlockApprovalBinding,
): void {
  if (study.mode !== 'autonomous' || !study.config || !study.base_ref) {
    throw new Error('Study is not an autonomous study');
  }
  if (study.finalists) {
    throw new Error('Frozen finalist selection closes protocol unlocks');
  }
  if (study.status === 'completed') {
    throw new Error('Cannot approve protocol unlock on a completed study');
  }
  if (!study.pending_unlock) {
    throw new Error('Study has no pending unlock proposal to approve');
  }
  const proposal = study.pending_unlock;
  if (expected?.expectedUnlockId !== undefined && proposal.id !== expected.expectedUnlockId) {
    throw new Error('Pending unlock proposal changed while approval was pending. Review and approve again.');
  }
  if (expected?.expectedPatchSha256 !== undefined && proposal.patch_sha256 !== expected.expectedPatchSha256) {
    throw new Error('Pending unlock patch changed while approval was pending. Review and approve again.');
  }
  if (expected?.expectedProtocolEpoch !== undefined && (study.protocol_epoch ?? 1) !== expected.expectedProtocolEpoch) {
    throw new Error('Study protocol_epoch changed while unlock approval was pending. Review and approve again.');
  }
  if (expected?.expectedBaseRef !== undefined && study.base_ref !== expected.expectedBaseRef) {
    throw new Error('Study base_ref changed while unlock approval was pending. Review and approve again.');
  }
  if (expected?.expectedBaseRefSha !== undefined && actualBaseSha !== expected.expectedBaseRefSha) {
    throw new Error('Study base_ref commit changed while unlock approval was pending. Review and approve again.');
  }
  if (expected?.expectedImmutableDigest !== undefined && study.config.immutable_digest !== expected.expectedImmutableDigest) {
    throw new Error('Study immutable_digest changed while unlock approval was pending. Review and approve again.');
  }
  if (expected?.expectedPreUnlockApprovalDigest !== undefined && studyApprovalDigest(study) !== expected.expectedPreUnlockApprovalDigest) {
    throw new Error('Study configuration changed while unlock approval was pending. Review and approve again.');
  }
  if (expected?.expectedPriorApprovedAt !== undefined && (study.config.approved_at ?? null) !== expected.expectedPriorApprovedAt) {
    throw new Error('Prior study approval state changed while unlock approval was pending. Review and approve again.');
  }
  if (expected?.expectedPriorApprovalDigest !== undefined && (study.config.approval_digest ?? null) !== expected.expectedPriorApprovalDigest) {
    throw new Error('Prior study approval digest changed while unlock approval was pending. Review and approve again.');
  }
  if (expected?.expectedPriorGrantRevokedAt !== undefined && (study.config.grant_revoked_at ?? null) !== expected.expectedPriorGrantRevokedAt) {
    throw new Error('Study grant revocation state changed while unlock approval was pending. Review and approve again.');
  }
  if (expected?.expectedTransitionId !== undefined && (study.last_transition?.id ?? null) !== expected.expectedTransitionId) {
    throw new Error('Study workflow transition changed while unlock approval was pending. Review and approve again.');
  }
  if (expected?.expectedRootRunId !== undefined && (study.root_run_id ?? null) !== expected.expectedRootRunId) {
    throw new Error('Study baseline root_run_id changed while unlock approval was pending. Review and approve again.');
  }
  if (expected?.expectedRootRunSourceDigest !== undefined && actualRootSourceDigest !== expected.expectedRootRunSourceDigest) {
    throw new Error('Baseline source_digest changed while unlock approval was pending. Review and approve again.');
  }
}

// Reserve a private parent before Git creates the worktree. Two approvals of
// the same proposal must never remove each other's checkout, even on failure.
function withReviewWorktree(store: Store, kind: 'unlock' | 'apply', base: string, prepare: (cwd: string) => string): string {
  const root = join(store.state, 'worktrees');
  assertNoSymlinkInRelativePath(store.root, relative(store.root, root));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const owner = mkdtempSync(join(root, kind + '-'));
  const cwd = join(owner, 'checkout');
  const git = (args: string[]) => execFileSync('git', args, { cwd: store.root, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git(['worktree', 'add', '--detach', cwd, base]);
    return prepare(cwd);
  } finally {
    if (existsSync(cwd)) {
      try { git(['worktree', 'remove', '--force', cwd]); }
      catch { /* Remove only this attempt's private directory below. */ }
    }
    rmSync(owner, { recursive: true, force: true });
  }
}

/**
 * Escape hatch step 2: human approves the pending unlock patch.
 * Applies verified patch bytes onto pinned study.base_ref commit (with CAS ref update & rollback on error),
 * re-verifies full pre-unlock config and prior approval inside the SQLite transaction,
 * bumps protocol_epoch & immutable_digest, and marks pre-fix vs post-fix runs not_directly_comparable.
 * Never resets eval_peeks!
 */
export function approveStudyUnlock(
  store: Store,
  studyId: string,
  expected?: UnlockApprovalBinding,
  options?: { onBeforeCommit?: () => void; approverChannel?: GrantApproverChannel; grantStoreDir?: string },
): {
  study: Study;
  old_epoch: number;
  new_epoch: number;
  old_immutable_digest: string;
  new_immutable_digest: string;
} {
  // Reconcile dead local workers first so stale/orphaned jobs cannot slip past the unlock gate.
  store.transaction(() => {
    for (const run of store.runsForStudy(studyId)) {
      const job = store.jobFor(run.id);
      if (job) reconcileLocalJob(store, job);
    }
  });
  assertNoActiveOrUnresolvedStudyJobs(store, studyId, 'approving protocol unlock');

  const prepared = prepareStudyUnlockApproval(store, studyId);
  const { study, proposal, baseRefSha: oldBaseSha, patchBytes } = prepared;
  assertUnlockApprovalBinding(study, oldBaseSha, prepared.rootRunSourceDigest, expected);
  const initialExternalRevokedAt = readExternalStudyGrant(store.root, study.id, options?.grantStoreDir).record?.revoked_at ?? null;

  const oldEpoch = study.protocol_epoch ?? 1;
  const newEpoch = oldEpoch + 1;
  const oldBaseRef = study.base_ref!;
  const oldDigest = prepared.immutableDigest;
  const canonical = resolveCanonicalStudyBranch(store.root, study);
  const fullBaseRef = canonical.fullRef;

  // Apply verified patch bytes cleanly onto pinned oldBaseSha using a detached temporary worktree
  // so user's main checkout is untouched and neither mutable patch files nor moving refs can race.
  const newBaseSha = withReviewWorktree(store, 'unlock', oldBaseSha, tempWt => {
    execFileSync('git', ['apply', '--index', '-'], { cwd: tempWt, input: patchBytes, stdio: ['pipe', 'pipe', 'pipe'] });
    // Validate staged diff: unlock patches may ONLY modify regular file blobs inside immutable_paths.
    const rawDiff = execFileSync('git', ['diff', '--cached', '--raw', '-z'], {
      cwd: tempWt, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tokens = rawDiff.split('\0').filter(Boolean);
    if (tokens.length === 0) {
      throw new Error('Unlock patch produced no staged changes');
    }
    const immutableSet = new Set(study.config!.immutable_paths);
    for (let i = 0; i < tokens.length; i++) {
      const meta = tokens[i]!;
      const parts = meta.replace(/^:/, '').split(' ');
      const newMode = parts[1];
      const status = parts[4] ?? '';
      const firstPath = tokens[++i];
      const secondPath = (status.startsWith('R') || status.startsWith('C')) ? tokens[++i] : undefined;
      if (newMode !== '100644' && newMode !== '100755') {
        throw new Error(`Unlock patch may only produce regular files (got mode ${newMode ?? 'unknown'} for ${firstPath ?? 'unknown'})`);
      }
      for (const touched of [firstPath, secondPath].filter((p): p is string => !!p)) {
        if (!immutableSet.has(touched)) {
          throw new Error(`Unlock patch touches path outside immutable_paths: ${touched}`);
        }
      }
    }
    execFileSync('git', [
      '-c', 'user.name=MLStack',
      '-c', 'user.email=mlstack@local',
      'commit', '--no-verify', '-m', `mlstack: unlock protocol_epoch ${newEpoch} (${proposal.reason})`,
    ], { cwd: tempWt, stdio: ['ignore', 'pipe', 'pipe'] });
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: tempWt, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  });

  let refUpdated = false;
  let externalGrantWritten = false;
  let priorExternalRecord: ExternalStudyGrantRecord | null = null;
  try {
    const newDigest = computeImmutableDigestFromRef(store.root, newBaseSha, study.config!.immutable_paths);

    const updated = store.transaction(() => {
      for (const run of store.runsForStudy(studyId)) {
        const job = store.jobFor(run.id);
        if (job) reconcileLocalJob(store, job);
      }
      assertNoActiveOrUnresolvedStudyJobs(store, studyId, 'approving protocol unlock');

      const current = store.study(studyId);
      if (!current.base_ref) {
        throw new Error('Study base_ref is missing before unlock approval commit');
      }
      const liveCanonical = resolveCanonicalStudyBranch(store.root, current);
      const liveBaseSha = liveCanonical.commitSha;
      const liveRootSourceDigest = resolveRootRunSourceDigest(store, current.root_run_id);
      assertUnlockApprovalBinding(current, liveBaseSha, liveRootSourceDigest, {
        expectedUnlockId: expected?.expectedUnlockId ?? proposal.id,
        expectedPatchSha256: expected?.expectedPatchSha256 ?? proposal.patch_sha256,
        expectedProtocolEpoch: expected?.expectedProtocolEpoch ?? oldEpoch,
        expectedBaseRef: expected?.expectedBaseRef ?? oldBaseRef,
        expectedBaseRefSha: expected?.expectedBaseRefSha ?? oldBaseSha,
        expectedImmutableDigest: expected?.expectedImmutableDigest ?? oldDigest,
        expectedPreUnlockApprovalDigest: expected?.expectedPreUnlockApprovalDigest ?? prepared.preUnlockApprovalDigest,
        expectedPriorApprovedAt: expected?.expectedPriorApprovedAt !== undefined ? expected.expectedPriorApprovedAt : prepared.priorApprovedAt,
        expectedPriorApprovalDigest: expected?.expectedPriorApprovalDigest !== undefined ? expected.expectedPriorApprovalDigest : prepared.priorApprovalDigest,
        expectedPriorGrantRevokedAt: expected?.expectedPriorGrantRevokedAt !== undefined ? expected.expectedPriorGrantRevokedAt : prepared.priorGrantRevokedAt,
        expectedTransitionId: expected?.expectedTransitionId !== undefined ? expected.expectedTransitionId : prepared.transitionId,
        expectedRootRunId: expected?.expectedRootRunId !== undefined ? expected.expectedRootRunId : prepared.rootRunId,
        expectedRootRunSourceDigest: expected?.expectedRootRunSourceDigest !== undefined ? expected.expectedRootRunSourceDigest : prepared.rootRunSourceDigest,
      });
      if (current.finalists) {
        throw new Error('Frozen finalist selection closes protocol unlocks');
      }
      if (
        liveCanonical.fullRef !== fullBaseRef ||
        liveBaseSha !== oldBaseSha ||
        current.pending_unlock?.id !== proposal.id ||
        current.pending_unlock?.patch_sha256 !== proposal.patch_sha256
      ) {
        throw new Error('Pending unlock state changed concurrently before approval commit');
      }

      // Re-verify immediately before ref change that the canonical study branch is not checked out in any worktree.
      assertBranchNotCheckedOutInAnyWorktree(store.root, liveCanonical.fullRef);

      // Run transactional pre-commit checks (e.g. atomic remote challenge consumption) before mutating Git refs.
      options?.onBeforeCommit?.();

      const priorExternal = readExternalStudyGrant(store.root, current.id, options?.grantStoreDir);
      priorExternalRecord = priorExternal.record;
      if ((priorExternal.record?.revoked_at ?? null) !== initialExternalRevokedAt) {
        throw new Error('Study grant revocation state changed while unlock approval was pending. Review and approve again.');
      }

      const unlockNowMs = Date.now();
      const unlockApprovedAt = new Date(unlockNowMs).toISOString();
      // Verify FULL prior authority (grant_id, host_id, project_root, study_id, epoch, base_ref/base_ref_sha,
      // approved scope, digest, expiry, and revocation) BEFORE mutating the Git ref.
      const priorAuthority = verifyStudyGrantAuthority(store.root, current, {
        expectedApprovalDigest: prepared.preUnlockApprovalDigest,
        nowMs: unlockNowMs,
        overrideDir: options?.grantStoreDir,
      });
      const priorActiveApproved = priorAuthority.ok && priorAuthority.status === 'active';
      const effectivePriorExpiry = priorAuthority.expires_at;
      const priorState = snapshotStudyTransitionState(store, current, {
        grantStoreDir: options?.grantStoreDir,
      });

      // Atomically compare-and-swap canonical study branch from pinned oldBaseSha to newBaseSha.
      try {
        execFileSync('git', ['update-ref', '--no-deref', liveCanonical.fullRef, newBaseSha, oldBaseSha], {
          cwd: store.root,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        throw new Error('Study base_ref moved concurrently while unlock approval was committing. Review and approve again.');
      }
      refUpdated = true;

      const previousRootRunId = current.root_run_id ?? null;
      const previousBaselineRunIds = current.baseline_run_ids ?? null;
      current.protocol_epoch = newEpoch;
      current.root_run_id = null;
      current.adopted_baseline_run_id = null;
      current.baseline_run_ids = null;
      current.original_baseline_run_ids = null;
      current.config!.immutable_digest = newDigest;

      if (priorActiveApproved) {
        current.config!.approved_at = unlockApprovedAt;
        const updatedDigest = studyApprovalDigest(current);
        current.config!.approval_digest = updatedDigest;
        const refreshedGrantId = generateGrantId();
        const grantRecord: ExternalStudyGrantRecord = {
          version: 1,
          grant_id: refreshedGrantId,
          host_id: resolveHostMachineId(),
          project_root: realpathSync(store.root),
          study_id: current.id,
          protocol_epoch: newEpoch,
          approval_digest: updatedDigest,
          immutable_digest: newDigest,
          base_ref: current.base_ref!,
          base_ref_sha: newBaseSha,
          approved_at: unlockApprovedAt,
          expires_at: effectivePriorExpiry,
          revoked_at: null,
          revoked_reason: null,
          revoked_by: null,
          max_runs: current.config!.max_runs,
          reserved_confirmations: current.config!.reserved_confirmations ?? 0,
          max_wall_time_sec: current.config!.max_wall_time_sec,
          max_total_wall_time_sec: current.config!.max_total_wall_time_sec,
          allowed_tools: [...(current.config!.allowed_tools ?? [])],
          allowed_device_ids: current.config!.allowed_device_ids ? [...current.config!.allowed_device_ids] : null,
          network_isolated: !(current.config!.sandbox?.allow_network ?? false),
          isolation_mode: current.config!.sandbox?.mode ?? 'auto',
          approver_channel: options?.approverChannel ?? 'in_process',
        };
        writeExternalStudyGrant(store.root, grantRecord, options?.grantStoreDir);
        externalGrantWritten = true;
        current.config!.grant_id = refreshedGrantId;
        current.config!.grant_expires_at = effectivePriorExpiry;
        current.config!.grant_revoked_at = null;
        current.config!.grant_revoked_reason = null;
      } else {
        // Never silently resurrect or launder an invalid, mismatched, revoked, expired, or unapproved study grant on protocol unlock.
        current.config!.approved_at = null;
        current.config!.approval_digest = null;
        current.config!.grant_id = null;
        if (priorExternal.record?.revoked_at && !current.config!.grant_revoked_at) {
          current.config!.grant_revoked_at = priorExternal.record.revoked_at;
          current.config!.grant_revoked_reason = priorExternal.record.revoked_reason;
        }
      }
      current.pending_unlock = null;
      if (current.status === 'paused_awaiting_approval') {
        current.status = 'active';
      }
      recordStudyTransition(store, current, {
        priorState,
        actor: options?.approverChannel ?? 'in_process',
        reason: `Approved unlock ${proposal.id} (epoch ${oldEpoch} -> ${newEpoch}): ${proposal.reason}`,
        reasonCode: 'unlock_approved',
        approvalReference: proposal.id,
        nowMs: unlockNowMs,
        grantStoreDir: options?.grantStoreDir,
      });
      store.event('study.unlock_approved', current.id, {
        unlock_id: proposal.id,
        reason: proposal.reason,
        old_epoch: oldEpoch,
        new_epoch: newEpoch,
        old_immutable_digest: oldDigest,
        new_immutable_digest: newDigest,
        previous_root_run_id: previousRootRunId,
        previous_baseline_run_ids: previousBaselineRunIds,
      });
      return current;
    });

    return {
      study: updated,
      old_epoch: oldEpoch,
      new_epoch: newEpoch,
      old_immutable_digest: oldDigest,
      new_immutable_digest: newDigest,
    };
  } catch (error) {
    if (externalGrantWritten) {
      try {
        if (priorExternalRecord) {
          writeExternalStudyGrant(store.root, priorExternalRecord, options?.grantStoreDir);
        } else {
          rmSync(externalGrantFilePath(store.root, study.id, options?.grantStoreDir), { force: true });
        }
      } catch {
        /* Best-effort external grant rollback; verifyStudyGrantAuthority fails closed on mismatch. */
      }
    }
    // Rollback study.base_ref via CAS only; never force-overwrite a concurrent update.
    if (refUpdated) {
      try {
        execFileSync('git', ['update-ref', '--no-deref', fullBaseRef, oldBaseSha, newBaseSha], {
          cwd: store.root,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (rollbackError) {
        let observedSha = 'unreadable';
        try {
          observedSha = resolveGitCommitSha(store.root, fullBaseRef);
        } catch {
          /* Keep 'unreadable'. */
        }
        const originalMsg = error instanceof Error ? error.message : String(error);
        const rollbackMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new Error(
          `Unlock commit failed (${originalMsg}) and rollback CAS of ${fullBaseRef} from ${newBaseSha.slice(0, 12)} back to ${oldBaseSha.slice(0, 12)} failed (current ref: ${observedSha}; rollback error: ${rollbackMsg}). Preserved current ref without force-overwriting; manual reconciliation of Git ref and ledger.db is required.`,
          { cause: error },
        );
      }
    }
    throw error;
  }
}

export interface RejectStudyUnlockOptions {
  expectedUnlockId?: string;
  expectedPatchSha256?: string;
  expectedProtocolEpoch?: number;
  expectedTransitionId?: string | null;
}

export function rejectStudyUnlock(
  store: Store,
  studyId: string,
  reason = 'Rejected by user',
  options: RejectStudyUnlockOptions = {},
): Study {
  return store.transaction(() => {
    const study = store.study(studyId);
    if (study.finalists) {
      throw new Error('Frozen finalist selection closes protocol unlocks');
    }
    if (study.status === 'completed') {
      throw new Error('Cannot reject protocol unlock on a completed study');
    }
    if (!study.pending_unlock) {
      throw new Error('Study has no pending unlock proposal to reject');
    }
    const proposal = study.pending_unlock;
    if (options.expectedUnlockId !== undefined && proposal.id !== options.expectedUnlockId) {
      throw new Error(
        `Pending unlock proposal changed before rejection (expected ${options.expectedUnlockId}, found ${proposal.id}); review the current proposal before deciding`,
      );
    }
    if (options.expectedPatchSha256 !== undefined && proposal.patch_sha256 !== options.expectedPatchSha256) {
      throw new Error(
        `Pending unlock patch digest changed before rejection (expected ${options.expectedPatchSha256.slice(0, 12)}, found ${proposal.patch_sha256.slice(0, 12)})`,
      );
    }
    const epoch = study.protocol_epoch ?? 1;
    if (options.expectedProtocolEpoch !== undefined && epoch !== options.expectedProtocolEpoch) {
      throw new Error(
        `Study protocol_epoch changed before unlock rejection (expected ${options.expectedProtocolEpoch}, found ${epoch})`,
      );
    }
    if (
      options.expectedTransitionId !== undefined &&
      (study.last_transition?.id ?? null) !== options.expectedTransitionId
    ) {
      throw new Error('Study workflow transition changed before unlock rejection; refresh and review again');
    }
    const priorState = snapshotStudyTransitionState(store, study);
    study.pending_unlock = null;
    if (study.status === 'paused_awaiting_approval') {
      study.status = 'active';
    }
    recordStudyTransition(store, study, {
      priorState,
      actor: 'user',
      reason,
      reasonCode: 'unlock_rejected',
      approvalReference: proposal.id,
    });
    store.event('study.unlock_rejected', study.id, { unlock_id: proposal.id, reason });
    return study;
  });
}

export interface PromotionGateResult {
  eligible: boolean;
  promotion_kind: PromotionKind;
  readiness: PromotionReadiness;
  reasons: string[];
  warnings: string[];
  warning_codes: PromotionWarningCode[];
  required_seeds: number;
  observed_distinct_seeds: number;
  candidate_run_ids: string[];
  baseline_run_ids: string[];
  promoted_run_id: string | null;
  delta: number | null;
}

export type PromotionEvaluator = (
  store: Store,
  studyId: string,
  candidateRunIds: string[],
  baselineRunIds?: string[],
  options?: PromotionGateOptions,
) => PromotionGateResult;

let registeredPromotionEvaluator: PromotionEvaluator | null = null;

/**
 * Register a canonical scientific promotion evaluator (such as `@mlstack/evaluate`'s
 * `evaluatePromotionEligibility`) so Engine delegates scientific eligibility decisions
 * to Evaluate while preserving standalone Engine fallback and zero Engine → Evaluate coupling.
 */
export function registerPromotionEvaluator(evaluator: PromotionEvaluator | null): void {
  registeredPromotionEvaluator = evaluator;
}

export function getRegisteredPromotionEvaluator(): PromotionEvaluator | null {
  return registeredPromotionEvaluator;
}

function addPromotionWarning(
  warnings: string[],
  warningCodes: PromotionWarningCode[],
  code: PromotionWarningCode,
  message: string,
): void {
  if (!warningCodes.includes(code)) warningCodes.push(code);
  if (!warnings.includes(message)) warnings.push(message);
}

/**
 * Resolve valid current-epoch baseline run IDs for a study, distinguishing confirmed
 * previous-epoch baselines (safely excluded) from missing/unreadable baseline records (fail closed).
 */
export function resolveCurrentEpochBaselineIds(
  store: Store,
  study: Study,
): { baselineIds: string[]; missingIds: string[]; priorEpochIds: string[] } {
  const currentEpoch = study.protocol_epoch ?? 1;
  const implicitBaseIds = study.baseline_run_ids?.length
    ? [...new Set(study.baseline_run_ids)]
    : (study.root_run_id ? [study.root_run_id] : []);
  const baselineIds: string[] = [];
  const missingIds: string[] = [];
  const priorEpochIds: string[] = [];
  for (const baseId of implicitBaseIds) {
    try {
      const r = store.run(baseId);
      if ((r.protocol_epoch ?? 1) === currentEpoch) {
        baselineIds.push(baseId);
      } else {
        priorEpochIds.push(baseId);
      }
    } catch {
      missingIds.push(baseId);
    }
  }
  return { baselineIds, missingIds, priorEpochIds };
}

/**
 * Evaluate optional multi-seed confirmation gate (`promote_after_seeds`) before promoting
 * a candidate to the new parent baseline (`study.root_run_id`).
 */
export function evaluatePromotionGate(
  store: Store,
  studyId: string,
  candidateRunIds: string[],
  baselineRunIds?: string[],
  comparator?: PromotionComparator,
  options?: PromotionGateOptions,
): PromotionGateResult {
  if (!comparator && registeredPromotionEvaluator) {
    return registeredPromotionEvaluator(store, studyId, candidateRunIds, baselineRunIds, options);
  }
  const study = store.study(studyId);
  const currentEpoch = study.protocol_epoch ?? 1;
  const requiredSeeds = Math.max(1, study.config?.promote_after_seeds ?? 1);
  const uniqueCandIds = [...new Set(candidateRunIds)];
  const reasons: string[] = [];
  const warnings: string[] = [];
  const warningCodes: PromotionWarningCode[] = [];

  if (uniqueCandIds.length === 0) {
    throw new Error('At least one candidate run ID is required for promotion');
  }

  const candidates = uniqueCandIds.map(id => store.run(id));
  if (study.config?.objective) reasons.push('Declared objectives require the scientific evaluator');
  const requiresStartupCheck = (run: Run): boolean =>
    Boolean(run.spec.startup_check?.enabled || run.startup_check_report || study.config?.startup_check?.enabled);
  for (const run of candidates) {
    if (requiresStartupCheck(run) && run.startup_check_report?.status !== 'verified')
      reasons.push('Unverified implementation: ' + run.id);
    if (evaluationRole(run.spec) !== 'validation' || run.kind === 'imported') reasons.push('Protected or external results cannot be promoted');
    if (run.study_id !== studyId) reasons.push(`Run ${run.id} does not belong to study ${studyId}`);
    if (run.status !== 'completed') reasons.push(`Run ${run.id} is not completed (${run.status})`);
    if (run.ingestion !== 'complete') reasons.push(`Run ${run.id} metrics are not ingested (${run.ingestion})`);
    if ((run.protocol_epoch ?? 1) !== currentEpoch) {
      reasons.push(`Run ${run.id} protocol_epoch (${run.protocol_epoch ?? 1}) does not match current study epoch (${currentEpoch})`);
    }
    const prov = resolveEvidenceProvenance(run);
    if (prov === 'reported' || prov === 'imported') {
      reasons.push(
        `Run ${run.id} has evidence_provenance=${prov} and cannot be promoted without Engine-verified execution or reproduction`,
      );
    }
    if (resolveJobKind(run.spec) === 'eval') {
      reasons.push(`Run ${run.id} is a standalone eval job (job_kind=eval) and cannot be promoted as a training candidate`);
    }
  }

  const treatmentCtx = studyTreatmentContext(study, options?.treatmentContext);

  if (candidates.length > 1 || requiredSeeds > 1) {
    const treatmentCheck = checkTreatmentGroupConsistency(candidates, treatmentCtx);
    if (!treatmentCheck.consistent) {
      reasons.push(...treatmentCheck.reasons);
    }
  }

  const candSeedResolution = resolveSeedReplicates(candidates, 'reject');
  if (!candSeedResolution.ok) {
    reasons.push(...candSeedResolution.reasons);
  }
  if (requiredSeeds > 1 && candSeedResolution.unseeded_runs.length > 0) {
    reasons.push(
      `Multi-seed confirmation requires declared seeds on all candidate runs (missing seed on ${candSeedResolution.unseeded_runs.map(r => r.id).join(', ')})`,
    );
  }

  const seeds = candidates.map(r => r.spec.seed).filter((s): s is number => typeof s === 'number');
  const distinctSeeds = new Set(seeds);
  if (requiredSeeds > 1 && distinctSeeds.size < requiredSeeds) {
    reasons.push(`Multi-seed confirmation requires ${requiredSeeds} distinct seeds (observed ${distinctSeeds.size})`);
  }
  const configuredConfirmationSeeds = study.config?.confirmation_seeds;
  if (configuredConfirmationSeeds && configuredConfirmationSeeds.length > 0) {
    const missingSeeds = configuredConfirmationSeeds.filter(s => !distinctSeeds.has(s));
    if (missingSeeds.length > 0) {
      reasons.push(
        `Confirmation requires all configured paired seeds [${configuredConfirmationSeeds.join(', ')}] (missing: ${missingSeeds.join(', ')})`,
      );
    }
  }

  const resolvedBase = resolveCurrentEpochBaselineIds(store, study);
  if (baselineRunIds === undefined && resolvedBase.missingIds.length > 0) {
    reasons.push(
      `Configured study baseline record(s) are missing or unreadable: ${resolvedBase.missingIds.join(', ')}`,
    );
  }
  const baseIds = baselineRunIds !== undefined
    ? [...new Set(baselineRunIds)]
    : resolvedBase.baselineIds;
  const isBaselineEstablishment =
    baseIds.length === 0 &&
    resolvedBase.missingIds.length === 0 &&
    Boolean(options?.allowBaselineEstablishment) &&
    resolvedBase.baselineIds.length === 0;
  const promotionKind: PromotionKind = isBaselineEstablishment
    ? 'baseline_establishment'
    : 'competitive_promotion';

  let delta: number | null = null;
  if (isBaselineEstablishment) {
    for (const cand of candidates) {
      if (cand.ingestion !== 'complete') continue;
      let points: ReturnType<typeof metricPoints>;
      try {
        points = metricPoints(store, cand);
      } catch (error) {
        reasons.push(
          `Candidate ${cand.id} metrics evidence is unreadable (${error instanceof Error ? error.message : String(error)}); cannot establish baseline from cached summary alone`,
        );
        continue;
      }
      const primaryPts = points
        .filter(p => p.name === cand.spec.metric && Number.isFinite(p.value))
        .sort((a, b) => a.step - b.step);
      const finalVal = primaryPts.at(-1)?.value;
      if (finalVal === undefined || !Number.isFinite(finalVal)) {
        reasons.push(
          `Candidate ${cand.id} has no readable finite primary metric "${cand.spec.metric}" in metrics evidence; cannot establish baseline`,
        );
      }
    }
    addPromotionWarning(
      warnings,
      warningCodes,
      'baseline_establishment',
      'Initial baseline establishment: no prior current-epoch baseline existed, so no competitive delta or statistical CI was computed',
    );
  } else if (baseIds.length === 0) {
    if (resolvedBase.missingIds.length === 0) {
      reasons.push(
        'Competitive promotion requires at least one current-epoch baseline run (establish or adopt a baseline first)',
      );
    }
  } else {
    // R4: Validate baseline run provenance & integrity.
    const loadedBaselineRuns: Run[] = [];
    for (const bId of baseIds) {
      let bRun: Run;
      try {
        bRun = store.run(bId);
      } catch {
        reasons.push(`Baseline run ${bId} is missing or unreadable`);
        continue;
      }
      loadedBaselineRuns.push(bRun);
      if (requiresStartupCheck(bRun) && bRun.startup_check_report?.status !== 'verified') {
        reasons.push('Unverified implementation: ' + bRun.id);
      }
      if (evaluationRole(bRun.spec) !== 'validation') reasons.push('Protected results cannot anchor promotion');
      const bProv = bRun.kind === 'imported' && resolveEvidenceProvenance(bRun) === 'reproduced' ? 'imported' : resolveEvidenceProvenance(bRun);
      if (bProv === 'reported' || bProv === 'imported') {
        if (options?.strictAuto || study.config?.promote_require_ci || bProv === 'reported') {
          reasons.push(
            `Baseline run ${bRun.id} has unverified evidence_provenance=${bProv} and cannot anchor promotion without Engine-verified execution or reproduction`,
          );
        } else {
          addPromotionWarning(
            warnings,
            warningCodes,
            'mixed_provenance',
            `Baseline run ${bRun.id} has external evidence_provenance=${bProv}; reproduce under Engine for strict verification`,
          );
        }
      }
    }
    if (loadedBaselineRuns.length > 1) {
      const baseSeedResolution = resolveSeedReplicates(loadedBaselineRuns, 'reject');
      if (!baseSeedResolution.ok) {
        reasons.push(...baseSeedResolution.reasons.map(r => `Baseline: ${r}`));
      }
      const managedBaseline = loadedBaselineRuns.filter(b => b.kind !== 'imported');
      if (managedBaseline.length > 0) {
        const baseTreatment = checkTreatmentGroupConsistency(managedBaseline, treatmentCtx);
        if (!baseTreatment.consistent) {
          reasons.push(...baseTreatment.reasons.map(r => `Baseline: ${r}`));
        }
      }
    }
  }

  if (options?.strictAuto && !study.config?.allow_budget_mismatch && !reasons.length &&
      new Set([...baseIds, ...uniqueCandIds].map(id => store.run(id).spec.timeout_seconds)).size > 1)
    reasons.push('Unattended promotion requires matched timeout budgets');
  if (!isBaselineEstablishment && baseIds.length > 0 && reasons.length === 0) {
    try {
      const compareFn = comparator ?? registeredPromotionComparator ?? defaultPromotionComparison;
      const cmp = compareFn(store, baseIds, uniqueCandIds);
      const maxObservableN = Math.min(baseIds.length, uniqueCandIds.length);
      if (cmp.compatibility !== 'comparable') {
        reasons.push(`Not directly comparable to baseline: ${cmp.reasons.join('; ')}`);
      } else if (cmp.delta === null) {
        reasons.push('Unable to compute metric delta against baseline');
      } else if (cmp.n > maxObservableN) {
        reasons.push(
          `Supplied comparison n=${cmp.n} exceeds supplied evidence count (min(baseline=${baseIds.length}, candidate=${uniqueCandIds.length})=${maxObservableN})`,
        );
      } else {
        delta = cmp.delta;
        const improved = cmp.direction === 'maximize' ? cmp.delta > 0 : cmp.delta < 0;
        if (!improved) {
          reasons.push(`Candidate mean (${cmp.candidate_mean}) did not improve over baseline mean (${cmp.baseline_mean})`);
        } else {
          if (cmp.comparability_tier === 'label_matched_budget_differs') {
            const budgetWarn =
              cmp.warnings?.find(w => /step\/budget/i.test(w)) ??
              'Evaluation step/budget differs between baseline and candidate (label_matched_budget_differs)';
            if (options?.strictAuto && !study.config?.allow_budget_mismatch) {
              reasons.push(
                `${budgetWarn}; unattended auto_promote requires matched compute budgets unless allow_budget_mismatch=true`,
              );
            } else {
              addPromotionWarning(warnings, warningCodes, 'budget_mismatch', budgetWarn);
            }
          } else if (options?.strictAuto && !study.config?.allow_budget_mismatch && cmp.comparability_tier !== 'strict_matched') {
            reasons.push(
              `Unattended auto_promote requires confirmed strict_matched comparability (observed comparability_tier=${String(cmp.comparability_tier ?? 'unknown')})`,
            );
          }

          if (study.config?.promote_require_ci) {
            if (cmp.n < 5) {
              reasons.push(`Bootstrap 95% CI requires n >= 5 (observed n=${cmp.n}) while promote_require_ci=true`);
            } else if (!cmp.bootstrap_ci) {
              reasons.push('Bootstrap 95% CI unavailable (no statistical comparator registered) while promote_require_ci=true');
            } else {
              const ciExcludesZero = cmp.direction === 'maximize'
                ? cmp.bootstrap_ci.lower > 0
                : cmp.bootstrap_ci.upper < 0;
              if (!ciExcludesZero) {
                reasons.push(`Bootstrap 95% CI [${cmp.bootstrap_ci.lower}, ${cmp.bootstrap_ci.upper}] includes 0 (promote_require_ci=true)`);
              }
            }
            if (cmp.paired !== true) {
              reasons.push(
                `Paired baseline and candidate seeds are required when promote_require_ci=true (observed paired=${String(cmp.paired ?? 'unknown')})`,
              );
            }
          } else {
            if (cmp.paired === false) {
              addPromotionWarning(
                warnings,
                warningCodes,
                'unpaired_seeds',
                'Baseline and candidate seeds are unpaired; confirm with matched seeds for stronger inference',
              );
            }
            if (cmp.n < 5) {
              addPromotionWarning(
                warnings,
                warningCodes,
                'low_n_no_ci',
                `Comparison has n=${cmp.n} replicate(s) (< 5); bootstrap 95% CI is unavailable`,
              );
            }
          }

          if (
            cmp.min_achievable_permutation_p_value !== null &&
            cmp.min_achievable_permutation_p_value !== undefined &&
            cmp.min_achievable_permutation_p_value >= 0.05
          ) {
            addPromotionWarning(
              warnings,
              warningCodes,
              'low_n_exact_p_floor',
              `Exact two-sided paired permutation test at n=${cmp.n} has minimum achievable p=${cmp.min_achievable_permutation_p_value} (>= 0.05); n >= 6 is needed for exact p < 0.05`,
            );
          }
          for (const w of cmp.warnings ?? []) {
            if (/Partial split_digest/i.test(w)) addPromotionWarning(warnings, warningCodes, 'partial_split_digest', w);
            else if (/Holdout\/split_role mismatch/i.test(w)) addPromotionWarning(warnings, warningCodes, 'split_role_mismatch', w);
            else if (/Mixed evidence provenance/i.test(w)) addPromotionWarning(warnings, warningCodes, 'mixed_provenance', w);
          }
        }
      }
    } catch (error) {
      reasons.push(error instanceof Error ? error.message : String(error));
    }
  }

  const eligible = reasons.length === 0;
  const readiness: PromotionReadiness = !eligible
    ? 'blocked_integrity_failure'
    : warningCodes.length > 0
      ? 'ready_with_warnings'
      : 'strict_ready';
  return {
    eligible,
    promotion_kind: promotionKind,
    readiness,
    reasons,
    warnings,
    warning_codes: warningCodes,
    required_seeds: requiredSeeds,
    observed_distinct_seeds: distinctSeeds.size,
    candidate_run_ids: uniqueCandIds,
    baseline_run_ids: baseIds,
    promoted_run_id: eligible ? uniqueCandIds[0]! : null,
    delta,
  };
}

export function promoteCandidate(
  store: Store,
  studyId: string,
  candidateRunIds: string[],
  baselineRunIds?: string[],
  comparator?: PromotionComparator,
  options?: PromotionGateOptions,
): { study: Study; gate: PromotionGateResult } {
  // C1 & R1: Evaluate promotion eligibility atomically INSIDE the SQLite write transaction so
  // concurrent workers or protocol unlocks cannot interleave between eligibility check and write,
  // and require explicit `allowBaselineEstablishment` intent (never silently diverging from dry-run).
  const result = store.transaction(() => {
    const current = store.study(studyId);
    if (current.finalists) throw new Error('Frozen finalist selection closes promotion');
    const gate = evaluatePromotionGate(store, studyId, candidateRunIds, baselineRunIds, comparator, options);
    const treatmentCtx = studyTreatmentContext(current, options?.treatmentContext);
    let candidateTreatmentId: string | null = null;
    try {
      const candRuns = gate.candidate_run_ids.map(rid => store.run(rid));
      const key = checkTreatmentGroupConsistency(candRuns, treatmentCtx).treatment_key;
      if (key) candidateTreatmentId = treatmentId(key);
    } catch { /* Preserve legacy/unreadable decision recording. */ }
    store.event('study.comparison_decided', studyId, {
      version: 1, protocol_epoch: current.protocol_epoch ?? 1, gate,
      ...(candidateTreatmentId ? { treatment_id: candidateTreatmentId } : {}),
    });
    if (!gate.eligible || !gate.promoted_run_id) return { study: current, gate };
    const previousRoot = current.root_run_id ?? null;
    const previousBaselineRunIds =
      gate.baseline_run_ids.length > 0
        ? gate.baseline_run_ids
        : (current.baseline_run_ids ?? (previousRoot ? [previousRoot] : null));
    // Preserve the original baseline group for this protocol epoch even across promotions & handoffs.
    if (!current.original_baseline_run_ids || current.original_baseline_run_ids.length === 0) {
      if (previousBaselineRunIds && previousBaselineRunIds.length > 0) {
        current.original_baseline_run_ids = [...previousBaselineRunIds];
      } else if (gate.promotion_kind === 'baseline_establishment') {
        current.original_baseline_run_ids = [...gate.candidate_run_ids];
      }
    }
    current.root_run_id = gate.promoted_run_id;
    current.baseline_run_ids = gate.candidate_run_ids;
    store.put('studies', current);
    store.event('study.candidate_promoted', current.id, {
      protocol_epoch: current.protocol_epoch ?? 1,
      promotion_kind: gate.promotion_kind,
      readiness: gate.readiness,
      warning_codes: gate.warning_codes,
      previous_root_run_id: previousRoot,
      previous_baseline_run_ids: previousBaselineRunIds,
      promoted_run_id: gate.promoted_run_id,
      candidate_run_ids: gate.candidate_run_ids,
      ...(candidateTreatmentId ? { treatment_id: candidateTreatmentId } : {}),
      observed_distinct_seeds: gate.observed_distinct_seeds,
      required_seeds: gate.required_seeds,
      delta: gate.delta,
    });
    return { study: current, gate };
  });
  if (!result.gate.eligible || !result.gate.promoted_run_id)
    throw new Error(`Promotion gate failed: ${result.gate.reasons.join('; ')}`);
  return result;
}

export interface StudyBaselineAndPromotedGroups {
  epoch: number;
  baselineRunIds: string[];
  promotedRunIds: string[];
  promotedRepresentativeRunId: string | null;
}

/**
 * Resolve the current-epoch baseline group and (if any candidate group beat a prior baseline
 * during the current epoch) the pre-promotion baseline group vs latest promoted candidate group.
 * Strictly filters to `study.protocol_epoch` and excludes standalone `job_kind === 'eval'` runs.
 */
export function resolveStudyBaselineAndPromotedGroups(
  store: Store,
  studyId: string,
): StudyBaselineAndPromotedGroups {
  const study = store.study(studyId);
  const epoch = study.protocol_epoch ?? 1;

  const isValidEpochRun = (runId: string, allowCrossStudyBaseline = false): boolean => {
    try {
      const r = store.run(runId);
      if (!allowCrossStudyBaseline && r.study_id !== studyId && runId !== study.adopted_baseline_run_id) {
        return false;
      }
      if ((r.protocol_epoch ?? 1) !== epoch) return false;
      if (resolveJobKind(r.spec) === 'eval' || evaluationRole(r.spec) !== 'validation') return false;
      return true;
    } catch {
      return false;
    }
  };

  const uniqueValid = (
    ids: readonly string[] | null | undefined,
    allowCrossStudyBaseline = false,
  ): string[] => {
    if (!ids || ids.length === 0) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const runId of ids) {
      if (typeof runId !== 'string' || !runId || seen.has(runId)) continue;
      if (!isValidEpochRun(runId, allowCrossStudyBaseline)) continue;
      seen.add(runId);
      out.push(runId);
    }
    return out;
  };

  const original = uniqueValid(study.original_baseline_run_ids, true);
  const promoEvents = store
    .events({ aggregate_id: studyId, type: 'study.candidate_promoted', limit: 500 })
    .map(ev => (ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : null))
    .filter((p): p is Record<string, unknown> => {
      if (!p) return false;
      if (typeof p.protocol_epoch === 'number') return p.protocol_epoch === epoch;
      const candIds = Array.isArray(p.candidate_run_ids)
        ? (p.candidate_run_ids as unknown[]).filter((x): x is string => typeof x === 'string')
        : typeof p.promoted_run_id === 'string'
          ? [p.promoted_run_id]
          : [];
      return uniqueValid(candIds).length > 0;
    });

  const promoOverBaseline = promoEvents.filter(p => {
    const hasPrevGroup = Array.isArray(p.previous_baseline_run_ids) && p.previous_baseline_run_ids.length > 0;
    const hasPrevRoot = typeof p.previous_root_run_id === 'string' && p.previous_root_run_id.length > 0;
    return hasPrevGroup || hasPrevRoot;
  });

  if (promoOverBaseline.length > 0) {
    const earliest = promoOverBaseline[0]!;
    const latest = promoOverBaseline.at(-1)!;

    let baselineRunIds = uniqueValid(
      Array.isArray(earliest.previous_baseline_run_ids)
        ? (earliest.previous_baseline_run_ids as string[])
        : null,
      true,
    );
    if (baselineRunIds.length === 0 && typeof earliest.previous_root_run_id === 'string') {
      const prevId = earliest.previous_root_run_id;
      if (isValidEpochRun(prevId, true)) {
        const prevRun = store.run(prevId);
        const treatmentCtx = studyTreatmentContext(study);
        const prevTreatmentId = treatmentKeyForRun(prevRun, treatmentCtx);
        if (prevTreatmentId) {
          const siblings = store
            .runsForStudy(studyId)
            .filter(
              r =>
                r.status === 'completed' &&
                r.ingestion === 'complete' &&
                resolveJobKind(r.spec) !== 'eval' &&
                (r.protocol_epoch ?? 1) === epoch &&
                treatmentKeyForRun(r, treatmentCtx) === prevTreatmentId,
            )
            .map(r => r.id);
          baselineRunIds = uniqueValid([prevId, ...siblings]);
        } else {
          baselineRunIds = [prevId];
        }
      }
    }

    if (original.length) baselineRunIds = original;
    const latestCandIds = uniqueValid(
      Array.isArray(latest.candidate_run_ids)
        ? (latest.candidate_run_ids as string[])
        : typeof latest.promoted_run_id === 'string'
          ? [latest.promoted_run_id]
          : null,
    );
    const currentBaseIds = uniqueValid(study.baseline_run_ids);
    const promotedRunIds = currentBaseIds.length > 0 ? currentBaseIds : latestCandIds;
    const promotedRepresentativeRunId =
      study.root_run_id && promotedRunIds.includes(study.root_run_id)
        ? study.root_run_id
        : (promotedRunIds[0] ?? null);

    // Only treat as promoted-vs-baseline when the groups are distinct.
    if (
      baselineRunIds.length > 0 &&
      promotedRunIds.length > 0 &&
      baselineRunIds.every(id => !promotedRunIds.includes(id))
    ) {
      return { epoch, baselineRunIds, promotedRunIds, promotedRepresentativeRunId };
    }
  }

  let baselineRunIds = original.length ? original : uniqueValid(study.baseline_run_ids, true);
  if (baselineRunIds.length === 0) {
    const singleBase = study.root_run_id ?? study.adopted_baseline_run_id ?? null;
    if (singleBase && isValidEpochRun(singleBase, true)) {
      baselineRunIds = [singleBase];
    }
  }
  return {
    epoch,
    baselineRunIds,
    promotedRunIds: [],
    promotedRepresentativeRunId: null,
  };
}

export interface PromotableCandidate {
  source_digest: string;
  treatment_id?: string;
  run_ids: string[];
  representative_run_id: string;
  representative_name: string;
  metric: string;
  direction: 'maximize' | 'minimize';
  mean_value: number;
  delta: number | null;
  observed_distinct_seeds: number;
  required_seeds: number;
  promotion_kind: PromotionKind;
  readiness: PromotionReadiness;
  warnings: string[];
  warning_codes: PromotionWarningCode[];
}

/**
 * Find current-epoch, unpromoted treatment groups that satisfy `evaluatePromotionGate`
 * (meeting `promote_after_seeds` distinct seeds and beating the current baseline), sorted best-first.
 */
export function findPromotableCandidates(
  store: Store,
  studyId: string,
  comparator?: PromotionComparator,
  options?: PromotionGateOptions,
): PromotableCandidate[] {
  const study = store.study(studyId);
  const currentEpoch = study.protocol_epoch ?? 1;
  const resolvedBase = resolveCurrentEpochBaselineIds(store, study);
  if (resolvedBase.missingIds.length > 0) {
    // R3: Missing configured baseline records block promotable discovery rather than appearing baseline-free.
    return [];
  }
  const baselineSet = new Set(resolvedBase.baselineIds);
  const treatmentCtx = studyTreatmentContext(study, options?.treatmentContext);
  const baselineRuns = resolvedBase.baselineIds
    .map(bId => {
      try {
        return store.run(bId);
      } catch {
        return null;
      }
    })
    .filter((r): r is Run => r !== null);
  const baselineTreatmentIds = new Set(
    baselineRuns
      .map(b => treatmentKeyForRun(b, treatmentCtx))
      .filter((k): k is string => k !== null),
  );
  const retryPolicy = options?.retryPolicy ?? 'reject';
  const effectiveOptions: PromotionGateOptions = {
    ...options,
    allowBaselineEstablishment: Boolean(options?.allowBaselineEstablishment),
  };

  const studyEpochRuns = store.list<Run>('runs').filter(
    r => r.study_id === studyId && (r.protocol_epoch ?? 1) === currentEpoch,
  );
  const runs = studyEpochRuns.filter(r => {
    const prov = resolveEvidenceProvenance(r);
    return (
      evaluationRole(r.spec) === 'validation' && r.kind === 'managed' &&
      r.status === 'completed' &&
      r.ingestion === 'complete' &&
      prov !== 'reported' &&
      prov !== 'imported' &&
      resolveJobKind(r.spec) !== 'eval' &&
      !!r.provenance?.source_digest &&
      (!study.config?.metric || r.spec.metric === study.config.metric) &&
      (!study.config?.direction || r.spec.direction === study.config.direction)
    );
  });

  const scoredByRunId = new Map<string, { run: Run; val: number }>();
  const compute = study.config?.objective?.kind === 'compute_at_quality';
  for (const run of runs) {
    const val = compute ? run.summary_metrics?.wall_time_sec ?? run.diagnostics?.wall_time_sec : finalPrimaryMetric(store, run);
    if (val == null || !Number.isFinite(val) || (compute && val <= 0)) continue;
    scoredByRunId.set(run.id, { run, val });
  }

  const grouped = groupRunsByTreatment(studyEpochRuns, treatmentCtx);
  const candidates: PromotableCandidate[] = [];
  for (const group of grouped.groups) {
    if (group.runs.some(r => baselineSet.has(r.id)) || baselineTreatmentIds.has(group.treatment_key)) {
      continue;
    }
    const { confirmation, nonConfirmation } = splitConfirmationCohort(group.runs);
    const cohortRuns = confirmation.length > 0 ? confirmation : nonConfirmation;
    const eligibleCohortRuns = cohortRuns.filter(r => scoredByRunId.has(r.id));
    if (eligibleCohortRuns.length === 0) continue;
    const resolved = resolveSeedReplicates(eligibleCohortRuns, retryPolicy);
    if (!resolved.ok || resolved.selected.length === 0) continue;
    const entries = resolved.selected
      .map(r => scoredByRunId.get(r.id))
      .filter((e): e is { run: Run; val: number } => e !== undefined);
    if (entries.length === 0) continue;
    const direction = compute ? 'minimize' : entries[0]!.run.spec.direction;
    const metric = compute ? 'wall_time_sec' : entries[0]!.run.spec.metric;
    // Place the best individual seed first so promoted_run_id points to the strongest replicate.
    const sorted = [...entries].sort((a, b) => (direction === 'maximize' ? b.val - a.val : a.val - b.val));
    const runIds = sorted.map(e => e.run.id);
    const gate = evaluatePromotionGate(store, studyId, runIds, undefined, comparator, effectiveOptions);
    if (!gate.eligible || !gate.promoted_run_id) continue;
    const meanValue = sorted.reduce((acc, e) => acc + e.val, 0) / sorted.length;
    candidates.push({
      source_digest: group.source_digest,
      treatment_id: treatmentId(group.treatment_key),
      run_ids: runIds,
      representative_run_id: sorted[0]!.run.id,
      representative_name: sorted[0]!.run.spec.name,
      metric,
      direction,
      mean_value: Math.round(meanValue * 1e6) / 1e6,
      delta: gate.delta,
      observed_distinct_seeds: gate.observed_distinct_seeds,
      required_seeds: gate.required_seeds,
      promotion_kind: gate.promotion_kind,
      readiness: gate.readiness,
      warnings: gate.warnings,
      warning_codes: gate.warning_codes,
    });
  }

  candidates.sort((a, b) => (a.direction === 'maximize' ? b.mean_value - a.mean_value : a.mean_value - b.mean_value));
  return candidates;
}

export interface PreparedStudyRunApply {
  study: Study;
  run: Run;
  branch: string;
  base_ref: string;
  base_ref_sha: string;
  run_branch_sha: string;
  patch: string;
  patch_sha256: string;
  files_changed: number;
  lines_added: number;
  lines_removed: number;
  modified_files: string[];
  prompt: string;
}

export interface ApplyStudyRunResult {
  study_id: string;
  run_id: string;
  branch: string;
  base_ref: string;
  commit: string;
  files_changed: number;
  lines_added: number;
  lines_removed: number;
  modified_files: string[];
  patch_path: string;
  main_untouched: true;
}

function validateApplyBranchName(repoRoot: string, branch: string): string {
  const clean = branch.trim();
  if (!clean || clean.includes('\0') || clean.includes('..') || clean.startsWith('-') || /\s/.test(clean)) {
    throw new Error(`Invalid target branch name: ${branch}`);
  }
  if (clean === 'main' || clean === 'master' || clean === 'HEAD') {
    throw new Error(`Refusing to apply directly onto protected branch "${clean}"; use a new branch such as mlstack/apply-<run_id>`);
  }
  try {
    execFileSync('git', ['check-ref-format', '--branch', clean], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    throw new Error(`Invalid Git branch name: ${clean}`);
  }
  try {
    const currentHead = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (currentHead && clean === currentHead) {
      throw new Error(`Refusing to apply directly onto currently checked-out branch "${clean}"; use a new branch such as mlstack/apply-<run_id>`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Refusing to apply')) throw err;
    /* Detached HEAD has no symbolic branch name. */
  }
  return clean;
}

/**
 * Validate a winning run's mutable diff against `study.base_ref` and prepare a reviewable
 * confirmation prompt + TOCTOU patch digest before creating a new Git branch.
 */
export function prepareStudyRunApply(
  store: Store,
  studyId: string,
  runId: string,
  options: { branchName?: string } = {},
): PreparedStudyRunApply {
  const study = store.study(studyId);
  if (study.mode !== 'autonomous' || !study.config || !study.base_ref) {
    throw new Error('Only autonomous studies with a Git base_ref support `study apply`');
  }
  if (!gitRefExists(store.root, study.base_ref)) {
    throw new Error(`Study base ref is missing: ${study.base_ref}`);
  }
  const run = store.run(runId);
  if (run.study_id !== studyId) {
    throw new Error(`Run ${runId} does not belong to study ${studyId}`);
  }
  if (run.status !== 'completed') {
    throw new Error(`Only completed runs can be applied (got status=${run.status})`);
  }
  if (evaluationRole(run.spec) !== 'validation' || resolveEvidenceProvenance(run) === 'reported') {
    throw new Error(`Run ${runId} has evidence_provenance=${resolveEvidenceProvenance(run)} or protected data and cannot be applied`);
  }
  if ((run.protocol_epoch ?? 1) !== (study.protocol_epoch ?? 1)) {
    throw new Error(
      `Run ${runId} protocol_epoch (${run.protocol_epoch ?? 1}) does not match current study epoch (${study.protocol_epoch ?? 1})`,
    );
  }
  if (!run.worktree_branch || !gitRefExists(store.root, run.worktree_branch)) {
    throw new Error(`Run ${runId} has no available Git worktree branch to apply`);
  }

  const branch = validateApplyBranchName(store.root, options.branchName ?? `mlstack/apply-${run.id}`);
  if (gitRefExists(store.root, branch)) {
    throw new Error(`Target apply branch already exists: ${branch}`);
  }

  // Pin resolved commit SHAs once so moving refs cannot race between diff validation and patch extraction.
  const baseRefSha = resolveGitCommitSha(store.root, study.base_ref);
  const runBranchSha = resolveGitCommitSha(store.root, run.worktree_branch);

  // Verify diff between pinned baseRefSha and runBranchSha touches ONLY regular files in mutable_paths.
  const rawDiff = new TextDecoder('utf-8', { fatal: true }).decode(
    execFileSync('git', ['diff', '--raw', '-z', '--no-ext-diff', '--no-textconv', baseRefSha, runBranchSha], {
      cwd: store.root, stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
  const tokens = rawDiff.split('\0').filter(Boolean);
  if (tokens.length === 0) {
    throw new Error(`Run ${runId} has no code changes relative to ${study.base_ref}`);
  }
  const modifiedFiles = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const meta = tokens[i]!;
    const parts = meta.replace(/^:/, '').split(' ');
    const newMode = parts[1];
    const status = parts[4] ?? '';
    const firstPath = tokens[++i];
    const secondPath = (status.startsWith('R') || status.startsWith('C')) ? tokens[++i] : undefined;
    if (status !== 'D' && newMode !== '100644' && newMode !== '100755') {
      throw new Error(`Apply diff may only contain regular files (got mode ${newMode ?? 'unknown'} for ${firstPath ?? 'unknown'})`);
    }
    for (const touched of [firstPath, secondPath].filter((p): p is string => !!p)) {
      if (pathMatchesTier(touched, study.config.immutable_paths)) {
        throw new Error(`Refusing to apply diff touching immutable_paths: ${touched}`);
      }
      if (!pathMatchesTier(touched, study.config.mutable_paths)) {
        throw new Error(`Refusing to apply diff touching path outside mutable_paths: ${touched}`);
      }
      modifiedFiles.add(touched);
    }
  }

  const patchBytes = execFileSync('git', ['diff', '--binary', '--no-ext-diff', '--no-textconv', baseRefSha, runBranchSha], {
    cwd: store.root,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const patch = patchBytes.toString('utf8');
  if (!Buffer.from(patch, 'utf8').equals(patchBytes)) {
    throw new Error('Apply patch contains invalid UTF-8 and cannot be reviewed losslessly');
  }
  if (!patch.trim()) {
    throw new Error(`Run ${runId} produced an empty patch relative to ${study.base_ref}`);
  }
  const numstat = execFileSync('git', ['diff', '--numstat', '--no-ext-diff', '--no-textconv', baseRefSha, runBranchSha], {
    cwd: store.root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stats = parseNumstat(numstat);
  const patchSha = sha256(patchBytes);
  const fileList = [...modifiedFiles].sort();
  const isExternal = run.kind === 'imported' || resolveEvidenceProvenance(run) === 'imported';
  const prompt =
    (isExternal
      ? `External evidence (evidence_provenance=${resolveEvidenceProvenance(run)}). Review this patch independently; its performance is unverified by MLStack.\n` +
        `Apply external mutable diff from run ${run.id} (${run.spec.name}) onto NEW Git branch "${branch}" (from ${study.base_ref})?\n`
      : `Apply verified mutable diff from run ${run.id} (${run.spec.name}) onto NEW Git branch "${branch}" (from ${study.base_ref})?\n`) +
    `Your current branch (e.g. main) will remain untouched.\n` +
    `Files (${fileList.length}): ${fileList.join(', ')}\n` +
    `Diff: +${stats.lines_added}/-${stats.lines_removed} lines | sha256: ${patchSha.slice(0, 16)}`;

  return {
    study,
    run,
    branch,
    base_ref: study.base_ref,
    base_ref_sha: baseRefSha,
    run_branch_sha: runBranchSha,
    patch,
    patch_sha256: patchSha,
    files_changed: stats.files_changed,
    lines_added: stats.lines_added,
    lines_removed: stats.lines_removed,
    modified_files: fileList,
    prompt,
  };
}

/**
 * Apply a winning run's verified mutable diff onto a new Git branch (`mlstack/apply-<run_id>`)
 * using a temporary worktree pinned to the resolved base commit and verified in-memory patch bytes
 * so `main` and the user's working directory stay completely untouched and moving-ref/patch races cannot occur.
 */
export function applyStudyRunToBranch(
  store: Store,
  studyId: string,
  runId: string,
  options: {
    branchName?: string;
    expectedPatchSha256?: string;
    expectedBaseRef?: string;
    expectedBaseRefSha?: string;
    expectedRunBranch?: string;
    expectedRunBranchSha?: string;
    expectedProtocolEpoch?: number;
    expectedRunSourceDigest?: string | null;
  } = {},
): ApplyStudyRunResult {
  const prepared = prepareStudyRunApply(store, studyId, runId, { branchName: options.branchName });
  if (options.expectedBaseRef !== undefined && prepared.base_ref !== options.expectedBaseRef) {
    throw new Error('Study base_ref changed while apply confirmation was pending. Review and apply again.');
  }
  if (options.expectedBaseRefSha !== undefined && prepared.base_ref_sha !== options.expectedBaseRefSha) {
    throw new Error('Study base_ref commit changed while apply confirmation was pending. Review and apply again.');
  }
  if (options.expectedRunBranch !== undefined && prepared.run.worktree_branch !== options.expectedRunBranch) {
    throw new Error('Candidate run worktree_branch changed while apply confirmation was pending. Review and apply again.');
  }
  if (options.expectedRunBranchSha !== undefined && prepared.run_branch_sha !== options.expectedRunBranchSha) {
    throw new Error('Candidate run branch commit changed while apply confirmation was pending. Review and apply again.');
  }
  if (options.expectedProtocolEpoch !== undefined && (prepared.study.protocol_epoch ?? 1) !== options.expectedProtocolEpoch) {
    throw new Error('Study protocol_epoch changed while apply confirmation was pending. Review and apply again.');
  }
  if (options.expectedRunSourceDigest !== undefined && (prepared.run.provenance?.source_digest ?? null) !== options.expectedRunSourceDigest) {
    throw new Error('Candidate run source_digest changed while apply confirmation was pending. Review and apply again.');
  }
  if (options.expectedPatchSha256 && prepared.patch_sha256 !== options.expectedPatchSha256) {
    throw new Error('Run diff changed while apply confirmation was pending. Review and apply again.');
  }

  const patchBytes = Buffer.from(prepared.patch, 'utf8');
  const commitSha = withReviewWorktree(store, 'apply', prepared.base_ref_sha, tempWt => {
    execFileSync('git', ['apply', '--index', '-'], {
      cwd: tempWt,
      input: patchBytes,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    execFileSync(
      'git',
      [
        '-c', 'user.name=MLStack',
        '-c', 'user.email=mlstack@local',
        'commit', '--no-verify', '-m', `mlstack: apply ${prepared.run.id} (${prepared.run.spec.name})`,
      ],
      { cwd: tempWt, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const [commit, tree, parent, extraParent] = execFileSync('git', ['show', '-s', '--format=%H %T %P', 'HEAD'], {
      cwd: tempWt, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim().split(' ');
    const expectedTree = execFileSync('git', ['rev-parse', prepared.run_branch_sha + '^{tree}'], {
      cwd: store.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!commit || extraParent || tree !== expectedTree || parent !== prepared.base_ref_sha) {
      throw new Error('Applied commit does not reproduce the reviewed Git tree and base');
    }
    return commit;
  });

  // Create only if absent. A concurrent writer owns any existing target, even
  // when they appeared after the initial review. No branch deletion on failure.
  if (studyId.includes('/') || runId.includes('/')) throw new Error('Invalid Apply identifier');
  validateRelativeWorktreePath(studyId);
  validateRelativeWorktreePath(runId);
  const studyDir = join(store.state, 'studies', studyId);
  assertNoSymlinkInRelativePath(store.root, relative(store.root, studyDir));
  mkdirSync(studyDir, { recursive: true, mode: 0o700 });
  const patchAbs = join(studyDir, `${id('apply')}-${runId}.patch`);
  writeFileSync(patchAbs, patchBytes, { mode: 0o600, flag: 'wx' });
  const target = `refs/heads/${prepared.branch}`;
  execFileSync('git', ['update-ref', '--no-deref', target, commitSha, ''], {
    cwd: store.root, stdio: ['ignore', 'pipe', 'pipe'],
  });

  const result: ApplyStudyRunResult = {
    study_id: studyId,
    run_id: runId,
    branch: prepared.branch,
    base_ref: prepared.base_ref,
    commit: commitSha,
    files_changed: prepared.files_changed,
    lines_added: prepared.lines_added,
    lines_removed: prepared.lines_removed,
    modified_files: prepared.modified_files,
    patch_path: relative(store.root, patchAbs),
    main_untouched: true,
  };
  store.event('study.run_applied', studyId, result);
  return result;
}
