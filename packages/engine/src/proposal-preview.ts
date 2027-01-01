import { evaluationRole, objectiveValue } from '@mlstack/contracts';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import {
  computeEffectiveCommand,
  REPEAT_PERMITTED_PURPOSES,
  treatmentKeyForRun,
  resolveJobKind,
  validateExperimentProposal,
  validateSpec,
  type ExperimentProposal,
  type OptimizationDirection,
  type ProposalIssue,
  type ProposalPrimitive,
  type RunSpec,
  type SplitRole,
  type StudyParameterSchema,
} from '@mlstack/contracts';
import { finalPrimaryMetric } from './core.js';
import { assertSafeProjectPath } from './path-safety.js';
import { provenance } from './provenance.js';
import { getSlotPoolStatus } from './scheduler.js';
import { Store } from './store.js';
import { verifiedSearchRun } from './finalists.js';
import { evidenceState } from './evidence.js';
import { scriptRequiresSeedEnv, studyBudgetUsage, studyTreatmentContext } from './study.js';
import type { Run, Study } from './types.js';
import { gitRefExists, gitStatusEntries } from './worktree.js';

const CONFIG_EXTENSIONS = new Set(['.json', '.yaml', '.yml', '.toml', '.cfg', '.ini']);

export type ProposalPreviewClassification =
  | 'valid_change'
  | 'valid_config_change'
  | 'intentional_repeat'
  | 'standalone_eval'
  | 'broken_execution'
  | 'partial_implementation';

export interface ResolvedParentInfo {
  run_id: string | null;
  run_name: string | null;
  git_ref: string | null;
  source_digest: string | null;
  resolved_from: 'exact_id' | 'alias' | 'run_name' | 'study_root' | 'none';
  raw_ref: string | null;
}

export interface DuplicateRunMatch {
  run_id: string;
  run_name: string;
  status: Run['status'];
  bucket: 'queued_or_active' | 'completed';
  same_seed: boolean;
  same_source: boolean;
  same_command: boolean;
}

export interface ExperimentProposalPreview {
  schema_version: 1;
  eligible: boolean;
  classification: ProposalPreviewClassification;
  study_id: string;
  protocol_epoch: number;
  proposal: ExperimentProposal | null;
  resolved_parent: ResolvedParentInfo;
  effective_command: string[];
  effective_eval_command: string[] | null;
  effective_parameters: Record<string, ProposalPrimitive>;
  source_changes: {
    workspace_dir: string;
    source_digest: string | null;
    same_source_as_parent: boolean;
    changed_files: string[];
    changed_code_files: string[];
    changed_config_files: string[];
    lines_added: number;
    lines_removed: number;
  };
  evaluator: {
    evaluation: string | null;
    metric: string | null;
    direction: OptimizationDirection | null;
    immutable_paths: string[];
    immutable_digest: string | null;
    eval_command: string[] | null;
  };
  dataset_version: {
    dataset: string | null;
    split: string | null;
    split_role: SplitRole;
    split_digest: string | null;
  };
  device_request: {
    mode: 'gpu' | 'cpu';
    requested_device_ids: string[] | null;
    available_device_ids: string[];
    free_device_ids: string[];
  };
  limits: {
    timeout_seconds: number | null;
    max_wall_time_sec: number | null;
    runs_used: number;
    max_runs: number | null;
    runs_remaining: number | null;
    wall_time_used_sec: number;
    max_total_wall_time_sec: number | null;
    wall_time_remaining_sec: number | null;
  };
  available_slots: {
    free_slots: number;
    effective_max_concurrent_runs: number;
    active_run_ids: string[];
  };
  duplicate_matches: DuplicateRunMatch[];
  annotations: Record<string, unknown> | null;
  errors: ProposalIssue[];
  warnings: ProposalIssue[];
  corrections: string[];
}

export interface PreviewProposalOptions {
  /** Workspace directory containing candidate edits (defaults to `store.root`). Read-only; never mutated or executed. */
  workspaceDir?: string;
  /**
   * Optional git ref that `workspaceDir` was checked out from (e.g. a scratch turn worktree base).
   * When set and distinct from `resolved_parent.git_ref`, workspace changes are measured against
   * `baseDiffRef` so unchanged scratch checkouts are not misclassified as edits to a different parent.
   */
  baseDiffRef?: string | null;
  /** Optional explicit device IDs requested for this preview. */
  requestedDeviceIds?: string[];
  /** Optional explicit GPU list for deterministic offline tests. */
  availableGpuIds?: string[];
  /** Optional explicit env override for deterministic slot/GPU probing. */
  env?: NodeJS.ProcessEnv;
}

function arraysEqual(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

export { computeEffectiveCommand };

/**
 * Resolve a parent reference (`parent_run_id`, `parent` alias such as `best`, `best_verified`,
 * `root`, `baseline`, `latest`, or a unique current-epoch run name) into an immutable run ID
 * without mutating any state.
 */
export function resolveParentReference(
  store: Store,
  study: Study,
  rawRef: string | null | undefined,
): { resolved: ResolvedParentInfo; run: Run | null; error?: ProposalIssue } {
  const currentEpoch = study.protocol_epoch ?? 1;
  const epochRuns = store
    .runsForStudy(study.id)
    .filter(r => (r.protocol_epoch ?? 1) === currentEpoch && evaluationRole(r.spec) === 'validation');

  const pickGitRef = (run: Run | null): string | null => {
    if (run && (run.protocol_epoch ?? 1) === currentEpoch && run.worktree_branch && gitRefExists(store.root, run.worktree_branch)) {
      return run.worktree_branch;
    }
    if (run && (run.protocol_epoch ?? 1) === currentEpoch && run.provenance?.git_commit && gitRefExists(store.root, run.provenance.git_commit)) {
      return run.provenance.git_commit;
    }
    if (study.base_ref && gitRefExists(store.root, study.base_ref)) {
      return study.base_ref;
    }
    return null;
  };

  const makeInfo = (
    run: Run | null,
    resolved_from: ResolvedParentInfo['resolved_from'],
    refStr: string | null,
  ): ResolvedParentInfo => ({
    run_id: run?.id ?? null,
    run_name: run?.spec.name ?? null,
    git_ref: pickGitRef(run),
    source_digest: run?.provenance?.source_digest ?? null,
    resolved_from,
    raw_ref: refStr,
  });

  if (!rawRef || !rawRef.trim()) {
    if (study.root_run_id) {
      try {
        const rootRun = store.run(study.root_run_id);
        if ((rootRun.protocol_epoch ?? 1) === currentEpoch) {
          return { resolved: makeInfo(rootRun, 'study_root', null), run: rootRun };
        }
      } catch {
        /* Root run missing; fall through to study base_ref. */
      }
    }
    return { resolved: makeInfo(null, 'none', null), run: null };
  }

  const clean = rawRef.trim();

  // 1. Exact run ID match in this study & epoch.
  const exact = epochRuns.find(r => r.id === clean);
  if (exact) {
    return { resolved: makeInfo(exact, 'exact_id', clean), run: exact };
  }
  // Allow adopted baseline run even if originally created in another study.
  if (study.root_run_id === clean || study.adopted_baseline_run_id === clean) {
    try {
      const adopted = store.run(clean);
      if ((adopted.protocol_epoch ?? 1) === currentEpoch) {
        return { resolved: makeInfo(adopted, 'exact_id', clean), run: adopted };
      }
    } catch {
      /* Missing run handled below. */
    }
  }

  // 2. Built-in aliases: root, baseline, best, best_verified, latest.
  const lower = clean.toLowerCase();
  if (lower === 'root' || lower === 'baseline') {
    const baseId = study.root_run_id ?? study.baseline_run_ids?.[0] ?? null;
    if (baseId) {
      try {
        const baseRun = store.run(baseId);
        if ((baseRun.protocol_epoch ?? 1) === currentEpoch) {
          return { resolved: makeInfo(baseRun, 'alias', clean), run: baseRun };
        }
      } catch {
        /* Fall through to first baseline run in epoch. */
      }
    }
    const firstCompleted = epochRuns.find(
      r => verifiedSearchRun(r) && resolveJobKind(r.spec) !== 'eval' && !!r.metrics_evidence && evidenceState(store, r.metrics_evidence) === 'verified',
    );
    if (firstCompleted) {
      return { resolved: makeInfo(firstCompleted, 'alias', clean), run: firstCompleted };
    }
    return {
      resolved: makeInfo(null, 'none', clean),
      run: null,
      error: {
        code: 'unresolved_parent',
        field: 'parent_run_id',
        severity: 'error',
        message: `Parent alias "${clean}" could not be resolved because this study has no baseline run in epoch ${currentEpoch}.`,
        correction: 'Omit parent_run_id for the initial baseline run, or specify an existing run ID.',
      },
    };
  }

  if (lower === 'best' || lower === 'best_verified') {
    const eligible = epochRuns.filter(r => verifiedSearchRun(r) && resolveJobKind(r.spec) !== 'eval' &&
      r.metrics_evidence && evidenceState(store, r.metrics_evidence) === 'verified');
    let rootSpec = epochRuns.find(r => r.id === study.root_run_id)?.spec;
    if (!rootSpec && study.root_run_id) {
      try {
        const adoptedRoot = store.run(study.root_run_id);
        if ((adoptedRoot.protocol_epoch ?? 1) === currentEpoch) rootSpec = adoptedRoot.spec;
      } catch {
        /* Missing adopted root falls back to eligible runs. */
      }
    }
    const configMatching = study.config
      ? eligible.find(r =>
          (!study.config?.metric || r.spec.metric === study.config.metric) &&
          (!study.config?.direction || r.spec.direction === study.config.direction) &&
          (!study.config?.protocol || (
            r.spec.protocol.dataset === study.config.protocol.dataset &&
            r.spec.protocol.split === study.config.protocol.split &&
            r.spec.protocol.evaluation === study.config.protocol.evaluation
          )) &&
          (!study.config?.eval_command_template || arraysEqual(r.spec.eval_command ?? null, study.config.eval_command_template)),
        )?.spec
      : undefined;
    const reference = rootSpec ?? configMatching ?? eligible[0]?.spec;
    const metric = study.config?.metric ?? reference?.metric;
    const metricDirection = study.config?.direction ?? reference?.direction;
    const direction = study.config?.objective?.kind === 'compute_at_quality' ? 'minimize' : metricDirection;
    const protocol = study.config?.protocol ?? reference?.protocol;
    const evaluator = study.config?.eval_command_template ?? reference?.eval_command;
    let bestRun: Run | null = null;
    let bestVal: number | null = null;
    for (const r of eligible) {
      const spec = r.spec;
      if (spec.metric !== metric || spec.direction !== metricDirection ||
          spec.protocol.dataset !== protocol?.dataset || spec.protocol.evaluation !== protocol?.evaluation ||
          spec.protocol.split !== protocol?.split || spec.split_digest !== reference?.split_digest ||
          !arraysEqual(spec.eval_command ?? null, evaluator ?? null)) continue;
      const val = objectiveValue(r, finalPrimaryMetric(store, r), study.config?.objective);
      if (val === null || !Number.isFinite(val)) continue;
      if (bestVal === null || (direction === 'maximize' ? val > bestVal : val < bestVal)) {
        bestVal = val;
        bestRun = r;
      }
    }
    if (bestRun) {
      return { resolved: makeInfo(bestRun, 'alias', clean), run: bestRun };
    }
    return {
      resolved: makeInfo(null, 'none', clean),
      run: null,
      error: {
        code: 'unresolved_parent',
        field: 'parent_run_id',
        severity: 'error',
        message: `Parent alias "${clean}" could not be resolved: no eligible completed run found in epoch ${currentEpoch}.`,
        correction: 'Omit parent_run_id for the initial baseline or specify an explicit completed run ID.',
      },
    };
  }

  if (lower === 'latest') {
    const latest = epochRuns.at(-1) ?? null;
    if (latest) {
      return { resolved: makeInfo(latest, 'alias', clean), run: latest };
    }
    return {
      resolved: makeInfo(null, 'none', clean),
      run: null,
      error: {
        code: 'unresolved_parent',
        field: 'parent_run_id',
        severity: 'error',
        message: `Parent alias "latest" could not be resolved: no runs exist in epoch ${currentEpoch}.`,
        correction: 'Omit parent_run_id for the initial baseline run.',
      },
    };
  }

  // 3. Unique current-epoch run name resolution (e.g. parent: "wide2x-s1").
  const byName = epochRuns.filter(r => r.spec.name === clean);
  if (byName.length === 1) {
    return { resolved: makeInfo(byName[0]!, 'run_name', clean), run: byName[0]! };
  }
  if (byName.length > 1) {
    return {
      resolved: makeInfo(null, 'none', clean),
      run: null,
      error: {
        code: 'unresolved_parent',
        field: 'parent_run_id',
        severity: 'error',
        message: `Parent name "${clean}" is ambiguous (${byName.length} runs match in epoch ${currentEpoch}).`,
        correction: `Specify an exact immutable parent_run_id from: ${byName.map(r => r.id).join(', ')}.`,
      },
    };
  }

  // Check if run exists in another study or prior protocol epoch for an actionable error.
  try {
    const foreign = store.run(clean);
    if (foreign.study_id !== study.id) {
      return {
        resolved: makeInfo(null, 'none', clean),
        run: null,
        error: {
          code: 'unresolved_parent',
          field: 'parent_run_id',
          severity: 'error',
          message: `Parent run "${clean}" belongs to study "${foreign.study_id}", not "${study.id}".`,
          correction: 'Choose a parent_run_id from the current study.',
        },
      };
    }
    if ((foreign.protocol_epoch ?? 1) !== currentEpoch) {
      return {
        resolved: makeInfo(null, 'none', clean),
        run: null,
        error: {
          code: 'unresolved_parent',
          field: 'parent_run_id',
          severity: 'error',
          message: `Parent run "${clean}" belongs to protocol_epoch ${foreign.protocol_epoch ?? 1}, which does not match current epoch ${currentEpoch}.`,
          correction: `Choose a parent_run_id from epoch ${currentEpoch} or omit parent_run_id to branch from the updated study base_ref.`,
        },
      };
    }
  } catch {
    /* Not a known run ID at all. */
  }

  return {
    resolved: makeInfo(null, 'none', clean),
    run: null,
    error: {
      code: 'unresolved_parent',
      field: 'parent_run_id',
      severity: 'error',
      message: `Unknown parent reference "${clean}" in study "${study.id}" (epoch ${currentEpoch}).`,
      correction: epochRuns.length > 0
        ? `Specify an immutable parent_run_id (e.g. ${epochRuns.slice(-3).map(r => r.id).join(', ')}) or alias ("best", "root", "latest").`
        : 'Omit parent_run_id for the initial run in this study.',
    },
  };
}

function pathMatchesPrefix(file: string, prefixes: readonly string[]): boolean {
  return prefixes.some(raw => {
    const clean = raw.replace(/\/+$/, '');
    return file === clean || file.startsWith(`${clean}/`);
  });
}

function parseNulNumstat(raw: string): { files: string[]; lines_added: number; lines_removed: number } {
  const tokens = raw.split('\0');
  const files: string[] = [];
  let linesAdded = 0;
  let linesRemoved = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    const parts = entry.split('\t');
    if (parts.length < 3) continue;
    const add = Number.parseInt(parts[0]!, 10);
    const del = Number.parseInt(parts[1]!, 10);
    if (Number.isFinite(add)) linesAdded += add;
    if (Number.isFinite(del)) linesRemoved += del;
    // In `git diff --numstat -z`, renames emit `add\tdel\t` followed by two NUL-separated paths (old, new).
    if (parts[2] === '') {
      const oldPath = tokens[++i];
      const newPath = tokens[++i];
      if (oldPath) files.push(oldPath);
      if (newPath) files.push(newPath);
    } else {
      files.push(parts[2]!);
    }
  }
  return { files, lines_added: linesAdded, lines_removed: linesRemoved };
}

function inspectWorkspaceDiff(
  repoRoot: string,
  workspaceDir: string,
  parentGitRef: string | null,
  allowedPaths?: readonly string[],
): {
  changed_files: string[];
  changed_code_files: string[];
  changed_config_files: string[];
  lines_added: number;
  lines_removed: number;
} {
  const changedSet = new Set<string>();
  let linesAdded = 0;
  let linesRemoved = 0;

  if (existsSync(workspaceDir)) {
    try {
      // Read-only NUL-delimited git diff against parentGitRef (or HEAD if parentGitRef unavailable).
      const diffTarget = parentGitRef && gitRefExists(repoRoot, parentGitRef) ? parentGitRef : 'HEAD';
      const numstat = execFileSync('git', ['diff', '--numstat', '-z', '--no-ext-diff', diffTarget, '--'], {
        cwd: workspaceDir,
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const parsed = parseNulNumstat(numstat);
      linesAdded += parsed.lines_added;
      linesRemoved += parsed.lines_removed;
      for (const f of parsed.files) changedSet.add(f);

      // Also include untracked files inside mutable_paths (read-only status check).
      const statusEntries = gitStatusEntries(workspaceDir, true);
      for (const entry of statusEntries) {
        if (entry.status === '??') {
          if (!allowedPaths || allowedPaths.length === 0 || pathMatchesPrefix(entry.path, allowedPaths)) {
            changedSet.add(entry.path);
          }
        }
      }
    } catch {
      /* Non-git workspaces fall back to source_digest comparison against parent. */
    }
  }

  const changed_files = [...changedSet].sort();
  const changed_config_files = changed_files.filter(f => CONFIG_EXTENSIONS.has(extname(f).toLowerCase()));
  const changed_code_files = changed_files.filter(f => !CONFIG_EXTENSIONS.has(extname(f).toLowerCase()));
  return {
    changed_files,
    changed_code_files,
    changed_config_files,
    lines_added: linesAdded,
    lines_removed: linesRemoved,
  };
}

function detectDeclaredConfigParamChanges(
  repoRoot: string,
  workspaceDir: string,
  parentGitRef: string | null,
  parameterSchema: StudyParameterSchema | null | undefined,
  parameters: Record<string, ProposalPrimitive>,
): string[] {
  if (!parameterSchema || Object.keys(parameters).length === 0) return [];
  const changedConfigFiles = new Set<string>();
  for (const key of Object.keys(parameters).sort()) {
    const spec = parameterSchema[key];
    if (!spec?.config_file || !spec.config_key) continue;
    const targetVal = parameters[key];
    let baselineVal: unknown = undefined;
    try {
      let rawText: string | null = null;
      if (parentGitRef && gitRefExists(repoRoot, parentGitRef)) {
        rawText = execFileSync('git', ['show', `${parentGitRef}:${spec.config_file}`], {
          cwd: repoRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } else {
        const { abs } = assertSafeProjectPath(workspaceDir, spec.config_file, { label: 'Parameter config file', requireExisting: true });
        rawText = readFileSync(abs, 'utf8');
      }
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        baselineVal = parsed[spec.config_key];
      }
    } catch {
      baselineVal = undefined;
    }
    if (!Object.is(baselineVal, targetVal)) {
      changedConfigFiles.add(spec.config_file);
    }
  }
  return [...changedConfigFiles].sort();
}

/**
 * Side-effect-free experiment proposal preview.
 * - Never writes to SQLite, never creates Git worktrees, and never executes project code.
 * - Resolves parent aliases to immutable IDs before review.
 * - Computes effective command arrays, source/config diff vs resolved parent, evaluator,
 *   dataset version, device request, limits, available slots, and queued+completed duplicates.
 * - Returns field-specific corrections for unsupported execution inputs and unchanged repeats.
 */
export function previewExperimentProposal(
  store: Store,
  studyId: string,
  rawProposal: unknown,
  options: PreviewProposalOptions = {},
): ExperimentProposalPreview {
  const study = store.study(studyId);
  const currentEpoch = study.protocol_epoch ?? 1;
  const config = study.config ?? null;
  const workspaceDir = resolve(options.workspaceDir ?? store.root);

  const validation = validateExperimentProposal(rawProposal, {
    parameterSchema: config?.parameter_schema ?? null,
    mutablePaths: config?.mutable_paths,
  });

  const errors: ProposalIssue[] = [...validation.errors];
  const warnings: ProposalIssue[] = [...validation.warnings];
  const proposal = validation.proposal;

  // Resolve parent alias -> immutable run ID before review.
  const rawParentRef = proposal?.parent_run_id ?? proposal?.parent_ref ?? proposal?.baseline_run_id ?? null;
  const parentLookup = resolveParentReference(store, study, rawParentRef);
  if (parentLookup.error) {
    errors.push(parentLookup.error);
  }
  const resolvedParent = parentLookup.resolved;
  const parentRun = parentLookup.run;

  const isStandaloneEval = proposal?.job_kind === 'eval' || proposal?.purpose === 'eval';
  const effectiveParameters: Record<string, ProposalPrimitive> = { ...(proposal?.parameters ?? {}) };

  // P1 #7: Reject parameters on studies without a declared parameter_schema so they can never be silently ignored.
  if (Object.keys(effectiveParameters).length > 0 && !config?.parameter_schema) {
    for (const paramKey of Object.keys(effectiveParameters).sort()) {
      errors.push({
        code: 'undeclared_parameter',
        field: `parameters.${paramKey}`,
        severity: 'error',
        message: `Parameter "${paramKey}" cannot be applied because this study declares no parameter_schema.`,
        correction: 'Edit config or code files directly (inside mutable_paths for autonomous studies) or declare parameter_schema on the study.',
      });
    }
  }

  // Resolve effective command arrays.
  let effectiveCommand: string[] = [];
  let effectiveEvalCommand: string[] | null = null;
  if (study.mode === 'autonomous' && config) {
    const baseTemplate = isStandaloneEval
      ? (config.eval_command_template ?? config.command_template)
      : config.command_template;
    const expectedCmd = isStandaloneEval
      ? [...baseTemplate]
      : computeEffectiveCommand(baseTemplate, config.parameter_schema, effectiveParameters);
    if (proposal?.command && !arraysEqual(proposal.command, expectedCmd)) {
      errors.push({
        code: 'command_template_mismatch',
        field: 'command',
        severity: 'error',
        message: `Proposal command ${JSON.stringify(proposal.command)} does not match approved study command ${JSON.stringify(expectedCmd)}.`,
        correction: 'Omit "command" to inherit the approved study command_template, or use declared "parameters" / mutable_paths edits.',
      });
    }
    effectiveCommand = proposal?.command ?? expectedCmd;
    if (!isStandaloneEval) {
      effectiveEvalCommand = proposal?.eval_command ?? config.eval_command_template ?? null;
      if (config.eval_command_template && proposal?.eval_command && !arraysEqual(proposal.eval_command, config.eval_command_template)) {
        errors.push({
          code: 'command_template_mismatch',
          field: 'eval_command',
          severity: 'error',
          message: 'Proposal eval_command does not match approved study eval_command_template.',
          correction: 'Omit "eval_command" to inherit the approved study eval_command_template.',
        });
      } else if (!config.eval_command_template && proposal?.eval_command) {
        errors.push({
          code: 'command_template_mismatch',
          field: 'eval_command',
          severity: 'error',
          message: 'Autonomous study does not approve an eval_command.',
          correction: 'Remove "eval_command" from the proposal.',
        });
      }
    }
  } else {
    effectiveCommand = proposal?.command ?? [];
    effectiveEvalCommand = proposal?.eval_command ?? null;
  }

  // Compute read-only source snapshot & diff against resolved parent.
  const metric = proposal?.metric ?? config?.metric ?? parentRun?.spec.metric ?? null;
  const direction = proposal?.direction ?? config?.direction ?? parentRun?.spec.direction ?? null;
  const protocol = proposal?.protocol ?? config?.protocol ?? parentRun?.spec.protocol ?? {
    dataset: null,
    split: null,
    evaluation: null,
  };
  const timeoutSeconds = proposal?.timeout_seconds ?? config?.max_wall_time_sec ?? parentRun?.spec.timeout_seconds ?? null;

  const effectiveSplitRoleInput = proposal?.split_role ?? config?.split_role;
  const effectiveSplitDigestInput = proposal?.split_digest ?? config?.split_digest;

  if (config?.split_role && proposal?.split_role !== undefined && proposal.split_role !== config.split_role) {
    errors.push({
      code: 'invalid_field_type',
      field: 'split_role',
      severity: 'error',
      message: `Proposal split_role (${proposal.split_role}) does not match study split_role (${config.split_role}).`,
      correction: `Omit "split_role" to inherit "${config.split_role}" from the Study Contract, or set split_role="${config.split_role}".`,
    });
  }
  if (config?.split_digest && proposal?.split_digest !== undefined && proposal.split_digest !== config.split_digest) {
    errors.push({
      code: 'invalid_field_type',
      field: 'split_digest',
      severity: 'error',
      message: `Proposal split_digest (${proposal.split_digest}) does not match study split_digest (${config.split_digest}).`,
      correction: `Omit "split_digest" to inherit "${config.split_digest}" from the Study Contract, or provide the exact bound split_digest.`,
    });
  }

  const effectiveSplitRole = evaluationRole({ protocol, split_role: effectiveSplitRoleInput });
  if (effectiveSplitRole !== 'validation') {
    errors.push({
      code: 'invalid_field_type',
      field: 'split_role',
      severity: 'error',
      message: `Protected split (${protocol.split ?? effectiveSplitRole}) is disallowed for managed training or research proposals.`,
      correction: 'Target a validation split for managed runs; evaluate frozen finalists on protected test/holdout splits externally.',
    });
  }

  let previewSpec: RunSpec | undefined;
  let snapshot: ReturnType<typeof provenance> | undefined;
  if (effectiveCommand.length > 0 && metric && direction && timeoutSeconds) {
    try {
      const tempSpec: RunSpec = validateSpec({
        name: proposal?.name ?? 'preview',
        command: effectiveCommand,
        ...(effectiveEvalCommand ? { eval_command: effectiveEvalCommand } : {}),
        metric,
        direction,
        protocol,
        timeout_seconds: timeoutSeconds,
        ...(proposal?.source_files ? { source_files: proposal.source_files } : {}),
        ...(proposal?.artifacts ? { artifacts: proposal.artifacts } : {}),
        ...(proposal?.metrics_file ? { metrics_file: proposal.metrics_file } : {}),
        ...(proposal?.metrics_regex ? { metrics_regex: proposal.metrics_regex } : {}),
        ...(effectiveSplitDigestInput !== undefined ? { split_digest: effectiveSplitDigestInput } : {}),
        ...(effectiveSplitRoleInput !== undefined ? { split_role: effectiveSplitRoleInput } : {}),
        ...(proposal?.job_kind ? { job_kind: proposal.job_kind } : {}),
        ...(proposal?.checkpoint_ref ? { checkpoint_ref: proposal.checkpoint_ref } : {}),
        ...(proposal?.purpose ? { purpose: proposal.purpose } : {}),
        ...(Object.keys(effectiveParameters).length > 0 ? { parameters: effectiveParameters } : {}),
        ...(proposal?.repeat_reason ? { repeat_reason: proposal.repeat_reason } : {}),
        ...(proposal?.startup_check ? { startup_check: proposal.startup_check } : {}),
        ...(proposal?.seed !== undefined ? { seed: proposal.seed } : {}),
      });
      for (const art of tempSpec.artifacts ?? []) {
        assertSafeProjectPath(workspaceDir, art, { label: 'Artifact', requireExisting: false });
      }
      if (tempSpec.metrics_file) {
        assertSafeProjectPath(workspaceDir, tempSpec.metrics_file, { label: 'Metrics file', requireExisting: false });
      }
      snapshot = provenance(workspaceDir, tempSpec);
      previewSpec = tempSpec;
    } catch (err) {
      errors.push({
        code: 'invalid_field_type',
        severity: 'error',
        message: err instanceof Error ? err.message : String(err),
        correction: 'Fix invalid paths, secret references, regexes, or spec fields before proposing.',
      });
    }
  }

  const diffRef = options.baseDiffRef ?? resolvedParent.git_ref;
  const diffInfo = inspectWorkspaceDiff(store.root, workspaceDir, diffRef, config?.mutable_paths);
  const declaredConfigChangedFiles = detectDeclaredConfigParamChanges(
    store.root,
    workspaceDir,
    resolvedParent.git_ref,
    config?.parameter_schema,
    effectiveParameters,
  );
  const mergedChangedFiles = [...new Set([...diffInfo.changed_files, ...declaredConfigChangedFiles])].sort();
  const mergedChangedConfigFiles = [...new Set([...diffInfo.changed_config_files, ...declaredConfigChangedFiles])].sort();
  const mergedChangedCodeFiles = diffInfo.changed_code_files;

  // Reject edits touching immutable_paths or outside mutable_paths in autonomous studies.
  if (study.mode === 'autonomous' && config) {
    for (const file of diffInfo.changed_files) {
      if (pathMatchesPrefix(file, config.immutable_paths)) {
        errors.push({
          code: 'invalid_mutable_edit_path',
          field: 'mutable_edits',
          severity: 'error',
          message: `Workspace modifies immutable path "${file}".`,
          correction: 'Revert edits to immutable_paths or submit an unlock proposal via mlctl study propose-unlock.',
        });
      } else if (!pathMatchesPrefix(file, config.mutable_paths)) {
        errors.push({
          code: 'invalid_mutable_edit_path',
          field: 'mutable_edits',
          severity: 'error',
          message: `Workspace modifies "${file}", which is outside study mutable_paths ([${config.mutable_paths.join(', ')}]).`,
          correction: `Restrict edits strictly to mutable_paths: ${config.mutable_paths.join(', ')}.`,
        });
      }
    }
  }

  const parentSourceDigest = resolvedParent.source_digest;
  const usingAlternateBaseCheckout = Boolean(
    options.baseDiffRef && resolvedParent.git_ref && options.baseDiffRef !== resolvedParent.git_ref,
  );
  // When workspaceDir is checked out from an alternate base with non-empty edits, do not misattribute
  // the baseline+patch digest to resolvedParent+patch (avoids false duplicate matches across branches).
  const effectiveSourceDigest =
    usingAlternateBaseCheckout
      ? diffInfo.changed_files.length === 0 && declaredConfigChangedFiles.length === 0
        ? parentSourceDigest
        : null
      : snapshot?.source_digest ?? null;
  const sameSourceAsParent = usingAlternateBaseCheckout
    ? mergedChangedFiles.length === 0
    : parentSourceDigest !== null && effectiveSourceDigest !== null
      ? effectiveSourceDigest === parentSourceDigest && mergedChangedFiles.length === 0
      : mergedChangedFiles.length === 0;

  // Check declared mutable_edits against actual workspace changes.
  if (proposal?.mutable_edits && proposal.mutable_edits.length > 0) {
    const missingEdits = proposal.mutable_edits.filter(f => !mergedChangedFiles.includes(f));
    if (missingEdits.length > 0) {
      errors.push({
        code: 'mutable_edit_mismatch',
        field: 'mutable_edits',
        severity: 'error',
        message: `Declared mutable_edits not modified in workspace: ${missingEdits.join(', ')}.`,
        correction: 'Edit the declared files in the workspace before proposing, or update mutable_edits to match actual edits.',
      });
    }
  }

  // Check BOTH queued/active AND completed runs in the current epoch for duplicates.
  const epochRuns = store
    .runsForStudy(study.id)
    .filter(r => (r.protocol_epoch ?? 1) === currentEpoch && resolveJobKind(r.spec) !== 'eval');
  const duplicateMatches: DuplicateRunMatch[] = [];
  const treatmentContext = studyTreatmentContext(study);
  const previewKey = previewSpec && snapshot && effectiveSourceDigest
    ? treatmentKeyForRun({ spec: previewSpec, protocol_epoch: currentEpoch,
        provenance: { ...snapshot, source_digest: effectiveSourceDigest } }, treatmentContext)
    : null;
  if (!isStandaloneEval) {
    for (const run of epochRuns) {
      const bucket: DuplicateRunMatch['bucket'] | null =
        run.status === 'proposed' || run.status === 'approved' || run.status === 'active'
          ? 'queued_or_active'
          : run.status === 'completed'
            ? 'completed'
            : null;
      if (!bucket) continue;
      if (previewKey && treatmentKeyForRun(run, treatmentContext) === previewKey) {
        duplicateMatches.push({
          run_id: run.id,
          run_name: run.spec.name,
          status: run.status,
          bucket,
          same_seed: proposal?.seed === run.spec.seed,
          same_source: true,
          same_command: true,
        });
      }
    }
  }

  // Determine whether effective inputs (source/config OR actual effective command arrays) changed vs resolved parent.
  const sameCommandAsParent = parentRun
    ? arraysEqual(effectiveCommand, parentRun.spec.command) &&
      arraysEqual(effectiveEvalCommand, parentRun.spec.eval_command ?? null)
    : true;
  const checkpointChanged = parentRun && JSON.stringify(parentRun.spec.checkpoint_ref) !== JSON.stringify(previewSpec?.checkpoint_ref);
  const hasEffectiveChange = !sameSourceAsParent || !sameCommandAsParent || !!checkpointChanged;
  const isInitialStudyRun = epochRuns.length === 0 && !parentRun;
  const purpose = proposal?.purpose;
  const hasRepeatPermission = Boolean(
    (purpose && REPEAT_PERMITTED_PURPOSES.has(purpose)) || proposal?.repeat_reason,
  );

  // Enforce duplicate and unchanged-input checks.
  if (!isStandaloneEval) {
    const queuedExactDup = duplicateMatches.find(d => d.bucket === 'queued_or_active' && d.same_seed);
    if (queuedExactDup) {
      errors.push({
        code: 'duplicate_of_queued_run',
        field: 'seed',
        severity: 'error',
        message: `Exact duplicate of queued/active run ${queuedExactDup.run_id} (${queuedExactDup.run_name}, status=${queuedExactDup.status}) with identical source, command, and seed.`,
        correction: 'Wait for the active/queued run to settle, choose a distinct seed, or modify mutable_paths/parameters.',
      });
    }

    const completedExactDup = duplicateMatches.find(d => d.bucket === 'completed' && d.same_seed);
    if (completedExactDup && !proposal?.repeat_reason) {
      errors.push({
        code: 'duplicate_of_completed_run',
        field: 'seed',
        severity: 'error',
        message: `Exact duplicate of completed run ${completedExactDup.run_id} (${completedExactDup.run_name}) with identical source, command, and seed.`,
        correction: 'Use a new seed, modify mutable_paths/parameters, or provide an explicit "repeat_reason" with purpose="replication" to intentionally re-run.',
      });
    }

    // Detect missing experiment seed before launch when confirmation, multi-seed promotion, or script env requires it.
    if (proposal?.seed === undefined) {
      const seedScript = scriptRequiresSeedEnv(workspaceDir, effectiveCommand, effectiveEvalCommand);
      const requiresConfirmationSeed =
        purpose === 'confirmation' ||
        (Boolean(config?.confirmation_seeds?.length) && (config?.reserved_confirmations ?? 0) === 0);
      if (seedScript) {
        errors.push({
          code: 'missing_seed',
          field: 'seed',
          severity: 'error',
          message: `Script "${seedScript}" reads MLSTACK_SEED unconditionally, but proposal omits "seed".`,
          correction: 'Provide an integer "seed" on the proposal so MLSTACK_SEED is set before launch.',
        });
      } else if (requiresConfirmationSeed) {
        errors.push({
          code: 'missing_seed',
          field: 'seed',
          severity: 'error',
          message: `Proposal for purpose="${purpose ?? 'baseline'}" requires an explicit integer "seed".`,
          correction: config?.confirmation_seeds?.length
            ? `Provide one of the configured confirmation_seeds [${config.confirmation_seeds.join(', ')}].`
            : 'Provide an integer "seed" on the proposal before launch.',
        });
      } else if ((config?.promote_after_seeds ?? 1) > 1) {
        warnings.push({
          code: 'missing_seed',
          field: 'seed',
          severity: 'warning',
          message: `Study requires promote_after_seeds=${config!.promote_after_seeds}, but proposal omits "seed".`,
          correction: 'Provide an integer "seed" so replicates can be matched and promoted.',
        });
      }
    }

    if (!isInitialStudyRun && !hasEffectiveChange && !hasRepeatPermission) {
      const parentDesc = resolvedParent.run_id
        ? `${resolvedParent.run_id} (${resolvedParent.run_name ?? 'parent'})`
        : 'study baseline';
      errors.push({
        code: 'unchanged_from_parent',
        severity: 'error',
        message: `No code, config, command, or declared parameter changes detected relative to ${parentDesc}.`,
        correction:
          'Edit files in mutable_paths directly, pass declared "parameters", or set purpose="confirmation" / "replication" with a "repeat_reason" to intentionally repeat unchanged inputs.',
      });
    } else if (!isInitialStudyRun && !hasEffectiveChange && hasRepeatPermission && !proposal?.repeat_reason && purpose !== 'baseline') {
      warnings.push({
        code: 'missing_repeat_reason',
        field: 'repeat_reason',
        severity: 'warning',
        message: `Repeating unchanged inputs under purpose="${purpose}" without an explicit repeat_reason.`,
        correction: 'Include a brief "repeat_reason" explaining why this replication/confirmation seed is needed.',
      });
    }
  }

  // Budget, limits, and execution slots (read-only).
  const usage = studyBudgetUsage(store, studyId);
  const slotPool = getSlotPoolStatus(store, studyId, {
    availableGpuIds: options.availableGpuIds,
    env: options.env,
  });
  const maxRuns = config?.max_runs ?? null;
  const runsRemaining = maxRuns !== null ? Math.max(0, maxRuns - usage.runs_used) : null;
  const maxTotalWall = config?.max_total_wall_time_sec ?? null;
  const wallRemaining =
    maxTotalWall !== null ? Math.max(0, Math.round((maxTotalWall - usage.total_wall_time_sec) * 100) / 100) : null;

  // Check hard budget limits and explicit GPU device requests.
  if (runsRemaining !== null && runsRemaining <= 0) {
    errors.push({
      code: 'budget_or_slot_unavailable',
      severity: 'error',
      message: `Study max_runs budget exhausted (${usage.runs_used}/${maxRuns}).`,
      correction: 'Increase budget via a new reviewed study contract or inspect completed results.',
    });
  }
  if (wallRemaining !== null && wallRemaining <= 0) {
    errors.push({
      code: 'budget_or_slot_unavailable',
      severity: 'error',
      message: `Study max_total_wall_time_sec budget exhausted (${usage.total_wall_time_sec}s/${maxTotalWall}s).`,
      correction: 'Review completed runs or create a new study with additional wall-time budget.',
    });
  }
  if (options.requestedDeviceIds && options.requestedDeviceIds.length > 0) {
    if (slotPool.mode === 'cpu') {
      errors.push({
        code: 'budget_or_slot_unavailable',
        severity: 'error',
        message: `Requested GPU device(s) [${options.requestedDeviceIds.join(', ')}], but no GPUs are available on this host (mode=cpu).`,
        correction: 'Verify GPU availability with mlctl doctor or run in CPU mode.',
      });
    } else {
      const availSet = new Set(slotPool.available_device_ids);
      const missingDevs = options.requestedDeviceIds.filter(d => !availSet.has(d));
      if (missingDevs.length > 0) {
        errors.push({
          code: 'budget_or_slot_unavailable',
          severity: 'error',
          message: `Requested GPU device(s) [${missingDevs.join(', ')}] not in available_device_ids ([${slotPool.available_device_ids.join(', ')}]).`,
          correction: `Select from available GPU IDs: ${slotPool.available_device_ids.join(', ')}.`,
        });
      }
    }
  }

  const eligible = errors.length === 0;
  let classification: ProposalPreviewClassification;
  if (isStandaloneEval && eligible) {
    classification = 'standalone_eval';
  } else if (!eligible) {
    classification =
      mergedChangedFiles.length > 0 && validation.unsupported_execution_fields.length > 0
        ? 'partial_implementation'
        : 'broken_execution';
  } else if (!hasEffectiveChange) {
    classification = 'intentional_repeat';
  } else if (mergedChangedCodeFiles.length === 0 && mergedChangedConfigFiles.length > 0) {
    classification = 'valid_config_change';
  } else {
    classification = 'valid_change';
  }

  const corrections = [
    ...new Set(
      [...errors, ...warnings]
        .map(issue => issue.correction)
        .filter((c): c is string => Boolean(c && c.trim())),
    ),
  ];

  return {
    schema_version: 1,
    eligible,
    classification,
    study_id: study.id,
    protocol_epoch: currentEpoch,
    proposal: proposal
      ? {
          ...proposal,
          ...(resolvedParent.run_id ? { parent_run_id: resolvedParent.run_id } : {}),
        }
      : null,
    resolved_parent: resolvedParent,
    effective_command: effectiveCommand,
    effective_eval_command: effectiveEvalCommand,
    effective_parameters: effectiveParameters,
    source_changes: {
      workspace_dir: workspaceDir,
      source_digest: effectiveSourceDigest,
      same_source_as_parent: sameSourceAsParent,
      changed_files: mergedChangedFiles,
      changed_code_files: mergedChangedCodeFiles,
      changed_config_files: mergedChangedConfigFiles,
      lines_added: diffInfo.lines_added,
      lines_removed: diffInfo.lines_removed,
    },
    evaluator: {
      evaluation: protocol.evaluation,
      metric,
      direction,
      immutable_paths: config?.immutable_paths ?? [],
      immutable_digest: config?.immutable_digest ?? null,
      eval_command: effectiveEvalCommand,
    },
    dataset_version: {
      dataset: protocol.dataset,
      split: protocol.split,
      split_role: effectiveSplitRole,
      split_digest: effectiveSplitDigestInput ?? parentRun?.spec.split_digest ?? null,
    },
    device_request: {
      mode: slotPool.mode,
      requested_device_ids: options.requestedDeviceIds ?? null,
      available_device_ids: slotPool.available_device_ids,
      free_device_ids: slotPool.free_device_ids,
    },
    limits: {
      timeout_seconds: timeoutSeconds,
      max_wall_time_sec: config?.max_wall_time_sec ?? null,
      runs_used: usage.runs_used,
      max_runs: maxRuns,
      runs_remaining: runsRemaining,
      wall_time_used_sec: usage.total_wall_time_sec,
      max_total_wall_time_sec: maxTotalWall,
      wall_time_remaining_sec: wallRemaining,
    },
    available_slots: {
      free_slots: slotPool.free_slots,
      effective_max_concurrent_runs: slotPool.effective_max_concurrent_runs,
      active_run_ids: slotPool.active_run_ids,
    },
    duplicate_matches: duplicateMatches,
    annotations: proposal?.annotations ?? null,
    errors,
    warnings,
    corrections,
  };
}
