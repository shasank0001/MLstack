import { evaluationRole } from '@mlstack/contracts';
import { execFileSync } from 'node:child_process';
import {
  resolveStudyWorkflowMode,
  type StudyAllowedTransition,
  type StudyHandoffStatus,
  type StudyTransitionReasonCode,
  type StudyTransitionRecord,
  type StudyWorkflowMode,
} from '@mlstack/contracts';
import { resolveHostMachineId } from './backend.js';
import {
  assertNoConflictingControllerLease,
  getStudyControllerLease,
  listStudyTransitions,
  recordStudyTransition,
  retirePausedController,
  resolveStudyExecutionAuthority,
  snapshotStudyTransitionState,
  StudyTransitionError,
} from './controller-lease.js';
import { buildProposedRun } from './core.js';
import { previewExperimentProposal, type ExperimentProposalPreview } from './proposal-preview.js';
import { verifyWorkerIsolation, type SandboxCapabilities, type WorkerIsolationCheckResult } from './sandbox.js';
import { isJobHoldingLease, resolveStudyConcurrency, type StudyConcurrencyInfo } from './scheduler.js';
import { Store } from './store.js';
import {
  computeImmutableDigestFromRef,
  hasPendingStudyUnlock,
  studyBudgetUsage,
  validateAutonomousStudyConfig,
  type CreateAutonomousStudyInput,
} from './study.js';
import { studyApprovalDigest, verifyStudyGrantAuthority } from './study-grants.js';
import { localPosixBackend, reconcile } from './supervisor.js';
import type { AutonomousStudyConfig, Job, Run, Study } from './types.js';
import { createStudyBaseRef, gitRefExists, studyBaseRefName } from './worktree.js';

export type StudyContractInput = Omit<CreateAutonomousStudyInput, 'title' | 'hypothesis'>;

export interface StudyContractPreview {
  study_id: string;
  study_title: string;
  current_workflow_mode: StudyWorkflowMode;
  protocol_epoch: number;
  host_id: string;
  project_root: string;
  resolved_root_run_id: string | null;
  resolved_original_baseline_run_ids: string[];
  base_ref: string | null;
  base_commit_sha: string;
  immutable_digest: string;
  proposed_approval_digest: string;
  config: AutonomousStudyConfig;
  budget_usage: ReturnType<typeof studyBudgetUsage>;
  concurrency: StudyConcurrencyInfo;
  isolation: WorkerIsolationCheckResult;
  active_job_ids: string[];
  queued_job_ids: string[];
  unreconciled_job_ids: string[];
  review_prompt: string;
  warnings: string[];
}

export interface StudyHandoffOptions {
  nowMs?: number;
  grantStoreDir?: string;
  sandboxCapabilities?: SandboxCapabilities;
  transitionLimit?: number;
}

function collectStudyJobs(store: Store, studyId: string, nowMs = Date.now()): {
  active_job_ids: string[];
  queued_job_ids: string[];
  unreconciled_job_ids: string[];
} {
  const runs = store.runsForStudy(studyId);
  const active_job_ids: string[] = [];
  const queued_job_ids: string[] = [];
  const unreconciled_job_ids: string[] = [];
  for (const run of runs) {
    const job: Job | undefined = store.jobFor(run.id);
    if (!job) continue;
    if (job.status === 'unreconciled') {
      unreconciled_job_ids.push(job.id);
    } else if (job.status === 'queued') {
      queued_job_ids.push(job.id);
      if (isJobHoldingLease(job, nowMs)) active_job_ids.push(job.id);
    } else if (['starting', 'running'].includes(job.status) && isJobHoldingLease(job, nowMs)) {
      active_job_ids.push(job.id);
    }
  }
  return { active_job_ids, queued_job_ids, unreconciled_job_ids };
}

function resolveOriginalBaselineIds(study: Study): string[] {
  if (Array.isArray(study.original_baseline_run_ids) && study.original_baseline_run_ids.length > 0) {
    return [...study.original_baseline_run_ids];
  }
  if (study.adopted_baseline_run_id) return [study.adopted_baseline_run_id];
  if (Array.isArray(study.baseline_run_ids) && study.baseline_run_ids.length > 0) {
    return [...study.baseline_run_ids];
  }
  if (study.root_run_id) return [study.root_run_id];
  return [];
}

function resolveCurrentBaselineIds(study: Study): string[] {
  if (Array.isArray(study.baseline_run_ids) && study.baseline_run_ids.length > 0) {
    return [...study.baseline_run_ids];
  }
  if (study.root_run_id) return [study.root_run_id];
  if (study.adopted_baseline_run_id) return [study.adopted_baseline_run_id];
  return [];
}

function evaluateTargetTransition(
  store: Store,
  study: Study,
  target: StudyWorkflowMode,
  jobs: { unreconciled_job_ids: string[] },
  controllerLease: ReturnType<typeof getStudyControllerLease>,
  options: { nowMs?: number; grantStoreDir?: string; sandboxCapabilities?: SandboxCapabilities } = {},
): StudyAllowedTransition {
  const status = study.status ?? 'active';
  if (status === 'stopped' || status === 'completed') {
    return {
      target,
      allowed: false,
      reason_code: 'study_terminal',
      reason: `Study ${study.id} is terminal (status: ${status}).`,
    };
  }
  if (controllerLease && !(study.status === 'paused' && target !== 'autonomous')) {
    return {
      target,
      allowed: false,
      reason_code: 'controller_conflict',
      reason: `Controller "${controllerLease.controller_id}" (${controllerLease.actor}) currently holds the study lease.`,
    };
  }
  if (target === 'autonomous') {
    if (hasPendingStudyUnlock(study)) {
      return {
        target,
        allowed: false,
        reason_code: 'unlock_requested',
        reason: 'Pending immutable-path unlock must be approved or rejected before autonomous handoff.',
      };
    }
    if (jobs.unreconciled_job_ids.length > 0) {
      return {
        target,
        allowed: false,
        reason_code: 'unreconciled_jobs_present',
        reason: `Resolve unreconciled job(s) [${jobs.unreconciled_job_ids.join(', ')}] before handing off to autonomous control.`,
      };
    }
    if (!study.config || !study.config.approved_at || !study.config.approval_digest) {
      return {
        target,
        allowed: false,
        reason_code: 'missing_approved_contract',
        reason: 'Attach and explicitly approve a bounded Study Contract before handing off to autonomous mode.',
      };
    }
    const grant = verifyStudyGrantAuthority(store.root, study, {
      expectedApprovalDigest: studyApprovalDigest(study),
      nowMs: options.nowMs,
      overrideDir: options.grantStoreDir,
    });
    if (!grant.ok || grant.status !== 'active') {
      return {
        target,
        allowed: false,
        reason_code: grant.status === 'revoked' ? 'grant_revoked' : 'grant_inactive',
        reason: grant.reason ?? `Autonomous study grant is not active (${grant.status}).`,
      };
    }
    const isolation = verifyWorkerIsolation(study, {
      capabilities: options.sandboxCapabilities,
      forceProbe: study.config.sandbox?.mode === 'required' && !options.sandboxCapabilities,
    });
    if (!isolation.ok) {
      return {
        target,
        allowed: false,
        reason_code: 'grant_inactive',
        reason: `Required worker isolation is unavailable (${isolation.fallback_reason ?? 'bwrap unavailable'}).`,
      };
    }
  }
  return { target, allowed: true, reason_code: null, reason: null };
}

/**
 * Canonical read-only handoff & authority status shared by CLI JSON, daemon REST/SSE, MCP, and Desktop.
 */
export function getStudyHandoffStatus(
  store: Store,
  studyId: string,
  options: StudyHandoffOptions = {},
): StudyHandoffStatus {
  const study = store.study(studyId);
  const nowMs = options.nowMs ?? Date.now();
  const workflowMode = resolveStudyWorkflowMode(study);
  const { authority_mode, grant_status } = resolveStudyExecutionAuthority(store, study, {
    nowMs,
    grantStoreDir: options.grantStoreDir,
  });
  const jobs = collectStudyJobs(store, studyId, nowMs);
  const lease = getStudyControllerLease(store, studyId, nowMs);
  const transitions = listStudyTransitions(store, studyId, options.transitionLimit ?? 50);
  const lastTransition = study.last_transition ?? transitions.at(-1) ?? null;

  const allowed_transitions: StudyAllowedTransition[] = (['interactive', 'assisted', 'autonomous'] as const).map(
    target => evaluateTargetTransition(store, study, target, jobs, lease, options),
  );

  return {
    study_id: study.id,
    workflow_mode: workflowMode,
    study_mode: study.mode ?? 'interactive',
    study_status: study.status ?? 'active',
    authority_mode,
    has_contract: Boolean(study.config),
    contract_approved: Boolean(study.config?.approved_at && study.config?.approval_digest && grant_status === 'active'),
    grant_status,
    protocol_epoch: study.protocol_epoch ?? 1,
    original_baseline_run_ids: resolveOriginalBaselineIds(study),
    current_baseline_run_ids: resolveCurrentBaselineIds(study),
    root_run_id: study.root_run_id ?? null,
    active_job_ids: jobs.active_job_ids,
    queued_job_ids: jobs.queued_job_ids,
    unreconciled_job_ids: jobs.unreconciled_job_ids,
    controller_lease: lease,
    last_transition: lastTransition,
    transitions,
    allowed_transitions,
  };
}

function resolveContractBaseCommit(
  store: Store,
  study: Study,
  requestedRootRunId?: string | null,
): {
  rootRunId: string | null;
  originalBaselineIds: string[];
  commitRef: string;
  commitSha: string;
} {
  const studyEpoch = study.protocol_epoch ?? 1;
  const candidateRootId = requestedRootRunId ?? study.root_run_id ?? study.adopted_baseline_run_id ?? null;
  if (study.root_run_id && study.root_run_id !== candidateRootId) throw new Error('Cannot replace the study root during handoff');
  let commitRef = study.base_ref && gitRefExists(store.root, study.base_ref) ? study.base_ref : 'HEAD';

  if (candidateRootId) {
    const baseRun = store.run(candidateRootId);
    if (baseRun.status !== 'completed') {
      throw new Error(`Contract root_run_id ${candidateRootId} must be a completed run (got ${baseRun.status})`);
    }
    if (evaluationRole(baseRun.spec) !== 'validation') throw new Error('Protected results cannot anchor search');
    if ((baseRun.protocol_epoch ?? 1) !== studyEpoch) {
      throw new Error(
        `Contract root_run_id ${candidateRootId} protocol_epoch (${baseRun.protocol_epoch ?? 1}) must match study protocol_epoch (${studyEpoch})`,
      );
    }
    if (!study.base_ref && baseRun.provenance?.git_commit) {
      commitRef = baseRun.provenance.git_commit;
    }
  }

  let commitSha: string;
  try {
    commitSha = execFileSync('git', ['rev-parse', '--verify', `${commitRef}^{commit}`], {
      cwd: store.root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw new Error(`Unable to resolve git commit for contract base ref "${commitRef}"`);
  }

  const existingOriginal = resolveOriginalBaselineIds(study);
  const originalBaselineIds =
    existingOriginal.length > 0 ? existingOriginal : candidateRootId ? [candidateRootId] : [];

  return {
    rootRunId: candidateRootId,
    originalBaselineIds,
    commitRef,
    commitSha,
  };
}

/**
 * Side-effect-free contract preview on an existing study.
 * Validates the contract, computes digests against the resolved baseline/HEAD commit,
 * checks isolation/devices/budget, and returns a human-readable review without mutating SQLite or Git.
 */
export function previewStudyContract(
  store: Store,
  studyId: string,
  contractInput: StudyContractInput,
  options: { sandboxCapabilities?: SandboxCapabilities; nowMs?: number } = {},
): StudyContractPreview {
  const study = store.study(studyId);
  const validated = validateAutonomousStudyConfig(contractInput);
  const resolved = resolveContractBaseCommit(store, study, contractInput.root_run_id);
  const immutableDigest = computeImmutableDigestFromRef(store.root, resolved.commitSha, validated.immutable_paths);

  const previewConfig: AutonomousStudyConfig = {
    ...validated,
    immutable_digest: immutableDigest,
    approved_at: null,
    approval_digest: null,
  };

  const previewStudy: Study = {
    ...study,
    root_run_id: resolved.rootRunId,
    base_ref: study.base_ref ?? studyBaseRefName(studyId),
    config: previewConfig,
  };
  const proposedApprovalDigest = studyApprovalDigest(previewStudy);
  const isolation = verifyWorkerIsolation(previewStudy, {
    capabilities: options.sandboxCapabilities,
    forceProbe: previewConfig.sandbox?.mode === 'required' && !options.sandboxCapabilities,
  });
  const concurrency = resolveStudyConcurrency(previewConfig);
  const usage = studyBudgetUsage(store, studyId, study.config ? undefined : resolved.rootRunId);
  const jobs = collectStudyJobs(store, studyId, options.nowMs ?? Date.now());
  const hostId = resolveHostMachineId();

  const warnings: string[] = [];
  if (!resolved.rootRunId) {
    warnings.push('No completed baseline run is linked yet; establish or adopt a baseline before approving autonomous search.');
  }
  if (isolation.degraded && isolation.fallback_reason) {
    warnings.push(`Worker isolation degraded (${isolation.requested_mode} -> ${isolation.effective_mode}): ${isolation.fallback_reason}`);
  }
  if (!isolation.ok) {
    warnings.push(`Required worker isolation is unavailable: ${isolation.fallback_reason ?? 'bwrap unavailable'}.`);
  }
  if (concurrency.note) {
    warnings.push(concurrency.note);
  }
  if (usage.runs_used >= previewConfig.max_runs) {
    warnings.push(`Study already has ${usage.runs_used} charged run(s), meeting or exceeding max_runs=${previewConfig.max_runs}.`);
  }
  if (jobs.unreconciled_job_ids.length > 0) {
    warnings.push(`Study has ${jobs.unreconciled_job_ids.length} unreconciled job(s): ${jobs.unreconciled_job_ids.join(', ')}.`);
  }

  const expiryLine = previewConfig.expires_at
    ? previewConfig.expires_at
    : previewConfig.grant_ttl_sec
      ? `${previewConfig.grant_ttl_sec}s from approval`
      : 'No wall-clock grant expiry (capped by run/wall-time budget)';
  const devicesLine =
    previewConfig.allowed_device_ids && previewConfig.allowed_device_ids.length > 0
      ? `GPU [${previewConfig.allowed_device_ids.join(', ')}] (effective slots: ${concurrency.effective_max_concurrent_runs})`
      : `${concurrency.mode.toUpperCase()} (${concurrency.available_device_ids.length > 0 ? `GPUs [${concurrency.available_device_ids.join(', ')}]` : 'CPU'}, effective slots: ${concurrency.effective_max_concurrent_runs})`;
  const toolsLine =
    previewConfig.allowed_tools && previewConfig.allowed_tools.length > 0
      ? previewConfig.allowed_tools.join(', ')
      : 'None (external provider tools disabled)';
  const splitMetaParts = [
    ...(previewConfig.split_role ? [`split_role=${previewConfig.split_role}`] : []),
    ...(previewConfig.split_digest ? [`split_digest=${previewConfig.split_digest}`] : []),
  ];
  const splitMetaSuffix = splitMetaParts.length > 0 ? `, ${splitMetaParts.join(', ')}` : '';
  const dataEvalLine = previewConfig.protocol
    ? `dataset=${previewConfig.protocol.dataset ?? 'unset'}, split=${previewConfig.protocol.split ?? 'unset'}, eval=${previewConfig.protocol.evaluation ?? 'unset'}${splitMetaSuffix}`
    : splitMetaParts.length > 0
      ? splitMetaParts.join(', ')
      : 'Unspecified';

  const reviewPrompt = [
    `Contract preview for existing study "${study.title}" (${study.id}) [DRAFT — NOT APPROVED]`,
    `Host / Project: ${hostId} :: ${store.root}`,
    `Current workflow: ${resolveStudyWorkflowMode(study)} | Protocol epoch: ${study.protocol_epoch ?? 1}`,
    `Baseline root: ${resolved.rootRunId ?? 'none'} | Original baseline group: [${resolved.originalBaselineIds.join(', ') || 'none'}]`,
    `Base commit: ${resolved.commitSha}`,
    `Command template: ${JSON.stringify(previewConfig.command_template)}`,
    ...(previewConfig.eval_command_template
      ? [`Eval template: ${JSON.stringify(previewConfig.eval_command_template)}`]
      : []),
    `Data & Eval: ${dataEvalLine} | Metric: ${previewConfig.metric ?? 'unset'} (${previewConfig.direction ?? 'unset'})`,
    `Mutable paths: ${previewConfig.mutable_paths.join(', ') || '(none)'}`,
    `Locked paths: ${previewConfig.immutable_paths.join(', ')} (digest ${immutableDigest.slice(0, 12)})`,
    `Allowed tools: ${toolsLine}`,
    `Network: ${previewConfig.sandbox?.allow_network ? 'ALLOWED' : 'isolated (--unshare-net)'} | Isolation: requested=${isolation.requested_mode}, effective=${isolation.effective_mode}${isolation.degraded ? ' (DEGRADED)' : ''}`,
    `Devices: ${devicesLine}`,
    `Grant expiry: ${expiryLine}`,
    `Budget: max_runs=${previewConfig.max_runs} (used=${usage.runs_used}, reserved_confirmations=${previewConfig.reserved_confirmations ?? 0}), max_wall_time_sec=${previewConfig.max_wall_time_sec}, max_total_wall_time_sec=${previewConfig.max_total_wall_time_sec} (used=${usage.total_wall_time_sec}s)`,
    `Out-of-scope boundary: Unlocking locked paths, applying branches to main, broader host access, installs, uploads, and cloud submissions remain outside this grant.`,
  ].join('\n');

  return {
    study_id: study.id,
    study_title: study.title,
    current_workflow_mode: resolveStudyWorkflowMode(study),
    protocol_epoch: study.protocol_epoch ?? 1,
    host_id: hostId,
    project_root: store.root,
    resolved_root_run_id: resolved.rootRunId,
    resolved_original_baseline_run_ids: resolved.originalBaselineIds,
    base_ref: previewStudy.base_ref ?? null,
    base_commit_sha: resolved.commitSha,
    immutable_digest: immutableDigest,
    proposed_approval_digest: proposedApprovalDigest,
    config: previewConfig,
    budget_usage: usage,
    concurrency,
    isolation,
    active_job_ids: jobs.active_job_ids,
    queued_job_ids: jobs.queued_job_ids,
    unreconciled_job_ids: jobs.unreconciled_job_ids,
    review_prompt: reviewPrompt,
    warnings,
  };
}

export interface AttachStudyContractOptions {
  expectedTransitionId?: string | null;
  actor?: string;
  reason?: string;
  nowMs?: number;
  grantStoreDir?: string;
}

/**
 * Attach an unapproved autonomous Study Contract draft to an EXISTING interactive/assisted study
 * without creating a second study or granting autonomous execution authority.
 * Preserves study.id, baseline groups, promoted parent, run IDs, history, queued work, and budget charges.
 */
export function attachStudyContract(
  store: Store,
  studyId: string,
  contractInput: StudyContractInput,
  options: AttachStudyContractOptions = {},
): { study: Study; transition: StudyTransitionRecord; handoff: StudyHandoffStatus } {
  // Reconcile active jobs before modifying contract/control metadata.
  reconcile(store, localPosixBackend);

  const nowMs = options.nowMs ?? Date.now();
  const validated = validateAutonomousStudyConfig(contractInput);
  const initialStudy = store.study(studyId);
  if (options.expectedTransitionId !== undefined && (initialStudy.last_transition?.id ?? null) !== options.expectedTransitionId) {
    throw new StudyTransitionError('controller_conflict', 'Study workflow changed. Refresh before saving a draft.');
  }
  const status = initialStudy.status ?? 'active';
  if (status === 'stopped' || status === 'completed') {
    throw new StudyTransitionError('study_terminal', `Cannot attach contract to terminal study ${studyId} (status: ${status}).`);
  }
  if (hasPendingStudyUnlock(initialStudy)) {
    throw new StudyTransitionError('unlock_requested', `Cannot attach contract while study ${studyId} has a pending unlock approval.`);
  }
  assertNoConflictingControllerLease(store, studyId, undefined, nowMs);

  const resolved = resolveContractBaseCommit(store, initialStudy, contractInput.root_run_id);
  const hadBaseRef = Boolean(initialStudy.base_ref && gitRefExists(store.root, initialStudy.base_ref));
  const baseRef = hadBaseRef ? initialStudy.base_ref! : createStudyBaseRef(store.root, studyId, resolved.commitSha);

  try {
    const immutableDigest = computeImmutableDigestFromRef(store.root, baseRef, validated.immutable_paths);
    const draftConfig: AutonomousStudyConfig = {
      ...validated,
      immutable_digest: immutableDigest,
      approved_at: null,
      approval_digest: null,
      grant_id: null,
      grant_expires_at: null,
      grant_revoked_at: null,
      grant_revoked_reason: null,
    };

    const result = store.transaction(() => {
      const study = store.study(studyId);
      if (JSON.stringify(study) !== JSON.stringify(initialStudy)) throw new Error('Study changed during contract attachment');
      const curStatus = study.status ?? 'active';
      if (curStatus === 'stopped' || curStatus === 'completed') {
        throw new StudyTransitionError('study_terminal', `Cannot attach contract to terminal study ${studyId} (status: ${curStatus}).`);
      }
      if (hasPendingStudyUnlock(study)) {
        throw new StudyTransitionError('unlock_requested', `Cannot attach contract while study ${studyId} has a pending unlock approval.`);
      }
      assertNoConflictingControllerLease(store, studyId, undefined, nowMs);

      const jobs = collectStudyJobs(store, studyId, nowMs);
      if (study.config && (jobs.active_job_ids.length || jobs.queued_job_ids.length || jobs.unreconciled_job_ids.length)) {
        throw new StudyTransitionError('unreconciled_jobs_present', 'Wait for existing jobs before replacing their contract.');
      }
      const priorState = snapshotStudyTransitionState(store, study, {
        nowMs,
        grantStoreDir: options.grantStoreDir,
      });

      const currentWorkflow = resolveStudyWorkflowMode(study);
      // Never silently switch to autonomous or grant autonomous authority when attaching a draft contract.
      study.workflow_mode = currentWorkflow === 'autonomous' ? 'assisted' : currentWorkflow;
      study.mode = 'interactive';
      study.base_ref = baseRef;
      if (study.budget_exempt_baseline_id === undefined) {
        study.budget_exempt_baseline_id = study.adopted_baseline_run_id ?? (study.config ? null : resolved.rootRunId);
      }
      study.config = draftConfig;
      if (resolved.rootRunId && !study.root_run_id) {
        study.root_run_id = resolved.rootRunId;
      }
      if (resolved.rootRunId && !initialStudy.config && !study.adopted_baseline_run_id) {
        study.adopted_baseline_run_id = resolved.rootRunId;
      }
      if ((!study.baseline_run_ids || study.baseline_run_ids.length === 0) && resolved.rootRunId) {
        study.baseline_run_ids = [resolved.rootRunId];
      }
      if ((!study.original_baseline_run_ids || study.original_baseline_run_ids.length === 0) && resolved.originalBaselineIds.length > 0) {
        study.original_baseline_run_ids = [...resolved.originalBaselineIds];
      }

      const transition = recordStudyTransition(store, study, {
        priorState,
        actor: options.actor ?? 'user',
        reason: options.reason ?? 'Attached unapproved autonomous Study Contract draft to existing study.',
        reasonCode: 'contract_attached',
        approvalReference: null,
        reconciledActiveJobIds: jobs.active_job_ids,
        reconciledUnreconciledJobIds: jobs.unreconciled_job_ids,
        nowMs,
        grantStoreDir: options.grantStoreDir,
      });
      store.event('study.contract_attached', study.id, {
        base_ref: baseRef,
        immutable_digest: immutableDigest,
        root_run_id: study.root_run_id ?? null,
        original_baseline_run_ids: study.original_baseline_run_ids ?? [],
        protocol_epoch: study.protocol_epoch ?? 1,
        transition_id: transition.id,
      });
      return { study, transition };
    });

    return {
      ...result,
      handoff: getStudyHandoffStatus(store, studyId, { nowMs, grantStoreDir: options.grantStoreDir }),
    };
  } catch (error) {
    if (!hadBaseRef) {
      try {
        execFileSync('git', ['branch', '-D', baseRef], { cwd: store.root, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        /* Best-effort cleanup of newly created branch on failed attach. */
      }
    }
    throw error;
  }
}

export interface SelectAssistedCandidateOptions {
  expectedTransitionId?: string | null;
  actor?: string;
  reason?: string;
  nowMs?: number;
  grantStoreDir?: string;
}

/**
 * Assisted selection: validates a candidate proposal through R1's preview/validator pipeline and
 * saves an unapproved reviewed draft (`status: 'proposed'`, zero execution, zero job).
 * Transitions the study workflow to `'assisted'` if currently `'interactive'` without granting
 * autonomous authority or implicitly launching any job.
 */
export function selectAssistedCandidate(
  store: Store,
  studyId: string,
  proposalInput: unknown,
  options: SelectAssistedCandidateOptions = {},
): {
  study: Study;
  run: Run;
  preview: ExperimentProposalPreview;
  transition: StudyTransitionRecord;
  handoff: StudyHandoffStatus;
} {
  reconcile(store, localPosixBackend);
  const nowMs = options.nowMs ?? Date.now();
  const initialStudy = store.study(studyId);
  if (options.expectedTransitionId !== undefined && (initialStudy.last_transition?.id ?? null) !== options.expectedTransitionId) {
    throw new StudyTransitionError('controller_conflict', 'Study workflow changed. Refresh before saving a draft.');
  }
  const status = initialStudy.status ?? 'active';
  if (status === 'stopped' || status === 'completed') {
    throw new StudyTransitionError('study_terminal', `Cannot create assisted draft on terminal study ${studyId} (status: ${status}).`);
  }
  if (hasPendingStudyUnlock(initialStudy)) {
    throw new StudyTransitionError('unlock_requested', `Cannot create assisted draft while study ${studyId} has a pending unlock approval.`);
  }
  assertNoConflictingControllerLease(store, studyId, undefined, nowMs);

  const preview = previewExperimentProposal(store, studyId, proposalInput);
  if (!preview.eligible || !preview.proposal || preview.effective_command.length === 0) {
    const details = preview.errors.map(e => e.field ? `${e.field}: ${e.message}` : e.message).join('; ');
    throw new Error(`Assisted candidate proposal validation failed: ${details || 'invalid proposal'}`);
  }
  const proposal = preview.proposal;
  const metric = preview.evaluator.metric;
  const direction = preview.evaluator.direction;
  if (!metric || !direction) {
    throw new Error('Assisted candidate proposal requires a metric and optimization direction');
  }
  const timeoutSeconds = preview.limits.timeout_seconds ?? 600;
  const rawInput = proposalInput && typeof proposalInput === 'object' && !Array.isArray(proposalInput)
    ? (proposalInput as Record<string, unknown>)
    : {};

  const actor = options.actor?.trim() || 'user';
  const reason = options.reason?.trim() || `Selected assisted candidate draft "${proposal.name}" for review`;
  const existingAnnotations =
    preview.annotations && typeof preview.annotations === 'object'
      ? preview.annotations
      : {};

  const priorState = snapshotStudyTransitionState(store, initialStudy, {
    nowMs,
    grantStoreDir: options.grantStoreDir,
  });

  const explicitSplitDigest = proposal.split_digest ?? initialStudy.config?.split_digest;
  const explicitSplitRole = proposal.split_role ?? initialStudy.config?.split_role;

  const draftSpec: Record<string, unknown> = {
    name: proposal.name,
    command: preview.effective_command,
    metric,
    direction,
    protocol: {
      dataset: preview.dataset_version.dataset,
      split: preview.dataset_version.split,
      evaluation: preview.evaluator.evaluation,
    },
    timeout_seconds: timeoutSeconds,
    purpose: proposal.purpose,
    ...(preview.resolved_parent.run_id ? { parent_run_id: preview.resolved_parent.run_id } : {}),
    ...(proposal.seed !== undefined ? { seed: proposal.seed } : {}),
    ...(preview.effective_eval_command ? { eval_command: preview.effective_eval_command } : {}),
    ...(proposal.job_kind ? { job_kind: proposal.job_kind } : {}),
    ...(proposal.parameters ? { parameters: proposal.parameters } : {}),
    ...(proposal.repeat_reason ? { repeat_reason: proposal.repeat_reason } : {}),
    ...(proposal.startup_check ? { startup_check: proposal.startup_check } : {}),
    ...(explicitSplitDigest !== undefined ? { split_digest: explicitSplitDigest } : {}),
    ...(explicitSplitRole !== undefined ? { split_role: explicitSplitRole } : {}),
    ...(Array.isArray(rawInput.source_files) ? { source_files: rawInput.source_files } : {}),
    ...(Array.isArray(rawInput.artifacts) ? { artifacts: rawInput.artifacts } : {}),
    ...(typeof rawInput.metrics_file === 'string' ? { metrics_file: rawInput.metrics_file } : {}),
    ...(rawInput.metrics_regex ? { metrics_regex: rawInput.metrics_regex } : {}),
  };

  const run = buildProposedRun(store, studyId, draftSpec, {
    annotations: {
      ...existingAnnotations,
      assisted_selection: {
        selected_by: actor,
        reason,
        selected_at: new Date(nowMs).toISOString(),
        parent_run_id: preview.resolved_parent.run_id,
        requires_human_approval: true,
      },
    },
  });

  const { study, transition } = store.transaction(() => {
    const fresh = store.study(studyId);
    assertNoConflictingControllerLease(store, studyId, undefined, nowMs);
    if (JSON.stringify(fresh) !== JSON.stringify(initialStudy) || fresh.mode === 'autonomous') {
      throw new Error('Select assisted or interactive control and review the candidate again.');
    }
    store.put('runs', run);
    store.event('run.proposed', run.id, run);
    const curWorkflow = resolveStudyWorkflowMode(fresh);
    if (curWorkflow === 'interactive') {
      fresh.workflow_mode = 'assisted';
      fresh.mode = 'interactive';
    }
    const jobs = collectStudyJobs(store, studyId, nowMs);
    const trans = recordStudyTransition(store, fresh, {
      priorState,
      actor,
      reason,
      reasonCode: 'assisted_draft_created',
      approvalReference: run.id,
      reconciledActiveJobIds: jobs.active_job_ids,
      reconciledUnreconciledJobIds: jobs.unreconciled_job_ids,
      nowMs,
      grantStoreDir: options.grantStoreDir,
    });
    return { study: fresh, transition: trans };
  });

  return {
    study,
    run,
    preview,
    transition,
    handoff: getStudyHandoffStatus(store, studyId, { nowMs, grantStoreDir: options.grantStoreDir }),
  };
}

export interface TransitionStudyWorkflowOptions {
  expectedTransitionId?: string | null;
  actor?: string;
  reason?: string;
  nowMs?: number;
  grantStoreDir?: string;
  sandboxCapabilities?: SandboxCapabilities;
}

/**
 * Reconcile active jobs and transition a single study between `interactive`, `assisted`, and `autonomous`
 * workflow modes while keeping one study ID, original baseline group, promoted parent, run IDs,
 * history, queued work, and budget charges intact.
 *
 * Invariants:
 * - Selecting a mode NEVER approves execution or creates a host grant.
 * - Legacy interactive studies without an approved contract & active external host grant cannot enter `autonomous`.
 * - Concurrent live controllers holding the study lease block conflicting transitions (`controller_conflict`).
 */
export function transitionStudyWorkflow(
  store: Store,
  studyId: string,
  targetMode: StudyWorkflowMode,
  options: TransitionStudyWorkflowOptions = {},
): {
  study: Study;
  transition: StudyTransitionRecord;
  handoff: StudyHandoffStatus;
} {
  // Step 1: Reconcile active jobs BEFORE switching control.
  reconcile(store, localPosixBackend);

  const nowMs = options.nowMs ?? Date.now();
  const actor = options.actor?.trim() || 'user';

  const result = store.transaction(() => {
    const study = store.study(studyId);
    const jobs = collectStudyJobs(store, studyId, nowMs);
    if (options.expectedTransitionId !== undefined && (study.last_transition?.id ?? null) !== options.expectedTransitionId) {
      throw new StudyTransitionError('controller_conflict', 'Study workflow changed. Refresh before handing off.');
    }
    const lease = getStudyControllerLease(store, studyId, nowMs);
    const check = evaluateTargetTransition(store, study, targetMode, jobs, lease, {
      nowMs,
      grantStoreDir: options.grantStoreDir,
      sandboxCapabilities: options.sandboxCapabilities,
    });
    if (!check.allowed) {
      if (check.reason_code === 'controller_conflict' && lease) {
        assertNoConflictingControllerLease(store, studyId, undefined, nowMs);
      }
      throw new StudyTransitionError(
        check.reason_code ?? 'grant_inactive',
        check.reason ?? `Cannot transition study ${studyId} to ${targetMode}.`,
        409,
      );
    }

    const priorState = snapshotStudyTransitionState(store, study, {
      nowMs,
      grantStoreDir: options.grantStoreDir,
    });
    const priorWorkflow = priorState.workflow_mode;
    if (lease && study.status === 'paused' && targetMode !== 'autonomous') {
      retirePausedController(store, studyId);
    }

    if (targetMode === 'autonomous') {
      study.workflow_mode = 'autonomous';
      study.mode = 'autonomous';
    } else {
      study.workflow_mode = targetMode;
      // Preserve study.config, base_ref, baselines, runs, queued work, and budget charges,
      // while switching legacy study.mode to 'interactive' so per-run interactive review works seamlessly
      // and old clients never observe autonomous authority while in interactive/assisted review.
      study.mode = 'interactive';
    }

    let reasonCode: StudyTransitionReasonCode;
    if (targetMode === 'autonomous') {
      reasonCode = 'handoff_to_autonomous';
    } else if (priorWorkflow === 'autonomous') {
      reasonCode = targetMode === 'assisted' ? 'returned_to_assisted' : 'returned_to_interactive';
    } else {
      reasonCode = targetMode === 'assisted' ? 'user_selected_assisted' : 'user_selected_interactive';
    }

    const defaultReason =
      targetMode === 'autonomous'
        ? `Handed off study ${studyId} from ${priorWorkflow} to autonomous search under approved grant.`
        : priorWorkflow === 'autonomous'
          ? `Returned study ${studyId} from autonomous search to ${targetMode} review.`
          : `Switched study ${studyId} workflow to ${targetMode}.`;

    const approvalRef =
      targetMode === 'autonomous'
        ? (study.config?.grant_id ?? study.config?.approval_digest ?? null)
        : null;

    const transition = recordStudyTransition(store, study, {
      priorState,
      actor,
      reason: options.reason?.trim() || defaultReason,
      reasonCode,
      approvalReference: approvalRef,
      reconciledActiveJobIds: jobs.active_job_ids,
      reconciledUnreconciledJobIds: jobs.unreconciled_job_ids,
      nowMs,
      grantStoreDir: options.grantStoreDir,
    });
    return { study, transition };
  });

  return {
    ...result,
    handoff: getStudyHandoffStatus(store, studyId, {
      nowMs,
      grantStoreDir: options.grantStoreDir,
      sandboxCapabilities: options.sandboxCapabilities,
    }),
  };
}
