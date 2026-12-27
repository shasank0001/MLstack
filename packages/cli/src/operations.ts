import { evaluationRole } from '@mlstack/contracts';
import { studyEvidence } from '@mlstack/autonomy';
import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  normalizeHumanApprovalDecision,
  validateExperimentProposal,
  type HumanApprovalDecision,
  type HumanApprovalOutcome,
  type HumanApprovalResult,
  type StudyWorkflowMode,
} from '@mlstack/contracts';
import {
  adoptBaselineRun,
  applyRetentionPolicy,
  applyStudyRunToBranch,
  approveAndLaunchInteractiveRun,
  approveAutonomousStudy,
  approveStudyUnlock,
  approveWithOutcome,
  attachStudyContract,
  cancelPreparedRun,
  completeStudy,
  createAutonomousStudy,
  createStudy,
  DEFAULT_APPROVAL_DECLINE_COOLDOWN_MS,
  evaluatePromotionGate,
  evaluateStudyReadiness,
  findPromotableCandidates,
  findRecentApprovalDecline,
  formatRunApprovalReview,
  getSlotPoolStatus,
  getStudyAuthorityStatus,
  getStudyHandoffStatus,
  importExternalRun,
  launch,
  listStudyTransitions,
  metricPoints,
  pauseStudy,
  prepareAutonomousRun,
  prepareInteractiveRunLaunch,
  prepareStudyApproval,
  prepareStudyRunApply,
  prepareStudyUnlockApproval,
  previewExperimentProposal,
  previewStudyContract,
  promoteCandidate,
  propose,
  proposeCalibrationRun,
  proposeStudyUnlock,
  publishToSinks,
  readHead,
  readLiveMetrics,
  readTail,
  reconcile,
  recordNonApprovedRunOutcome,
  rejectStudyUnlock,
  type RejectStudyUnlockOptions,
  requestCancellation,
  resolveConfiguredSinks,
  resolveParentReference,
  resolveStudyConcurrency,
  resumeStudy,
  revokeStudyGrant,
  runDirectory,
  runExperimentPreflight,
  type SteerStudyOptions,
  saveCheckpoint,
  selectAssistedCandidate,
  steerStudy,
  stopManagedRun,
  stopStudy,
  Store,
  studyBudgetUsage,
  transitionStudyWorkflow,
  type ApplyStudyRunResult,
  type AttachStudyContractOptions,
  type ExperimentPreflightReport,
  type ExperimentProposalPreview,
  type Job,
  type PreviewProposalOptions,
  type Run,
  type SelectAssistedCandidateOptions,
  type Study,
  type StudyContractInput,
  type StudyHandoffOptions,
  type TransitionStudyWorkflowOptions,
} from '@mlstack/engine';
import { isRunSettled } from '@mlstack/engine/worker-finalize';
import type { AggregationPoint } from '@mlstack/evaluate';
import {
  buildRunTree,
  buildStudyStatePacket,
  studyRecoveryStatus,
  compareRunsStatistical,
  runMutableDiffVsParent,
  writeDecisionReport,
} from '@mlstack/autonomy';
import {
  buildStudyReportArtifact,
  listSavedStudyReports,
  writeStudyReportHtml,
  type WriteStudyReportOptions,
} from './report.js';

export type OperationalConfirm = (message: string) => Promise<HumanApprovalResult>;

async function resolveOperationalConfirm(
  confirm: OperationalConfirm,
  message: string,
): Promise<HumanApprovalDecision> {
  const decision = normalizeHumanApprovalDecision(await confirm(message));
  if (decision.outcome === 'display_failed') {
    throw Object.assign(
      new Error(decision.reason || 'The approval dialog could not display and confirm the complete review.'),
      { outcome: 'display_failed' as const },
    );
  }
  return decision;
}

export function opInit(store: Store) {
  return { project: store.project, state_dir: store.state, ledger: store.dbPath };
}

export interface OpPreflightOptions {
  studyId?: string;
  proposeCalibration?: boolean;
  calibrationRunId?: string;
  datasetPaths?: string[];
  evaluatorPaths?: string[];
  calibrationTimeoutSec?: number;
  expectedFullRunMultiplier?: number;
  availableGpuIds?: string[];
  env?: NodeJS.ProcessEnv;
}

export type OpPreflightResult =
  | ExperimentPreflightReport
  | (Omit<ExperimentPreflightReport, 'read_only' | 'safety'> & {
      read_only: false;
      safety: Omit<ExperimentPreflightReport['safety'], 'ledger_mutated'> & { ledger_mutated: true };
      proposed_calibration: {
        run: Run;
        status: 'proposed';
        approved: false;
        launched: false;
        approval_required: true;
        approval_command: string;
      };
    });

export function opPreflight(
  projectRoot: string,
  options: OpPreflightOptions = {},
): OpPreflightResult {
  const root = resolve(projectRoot);
  const ledgerPath = join(root, '.mlstack', 'ledger.db');
  const hasLedger = existsSync(ledgerPath);
  if (options.proposeCalibration) {
    if (options.calibrationRunId !== undefined) {
      throw new Error('--propose-calibration and --calibration-run cannot be combined');
    }
    if (!options.studyId || !options.studyId.trim()) {
      throw new Error('--propose-calibration requires --study <study_id>');
    }
    if (!hasLedger) {
      throw new Error('MLStack ledger not found (.mlstack/ledger.db). Initialize the project and create a study first.');
    }
    const store = new Store(root);
    try {
      const result = proposeCalibrationRun(store, options.studyId.trim(), {
        calibrationRunId: options.calibrationRunId,
        datasetPaths: options.datasetPaths,
        evaluatorPaths: options.evaluatorPaths,
        calibrationTimeoutSec: options.calibrationTimeoutSec,
        expectedFullRunMultiplier: options.expectedFullRunMultiplier,
        availableGpuIds: options.availableGpuIds,
        env: options.env,
      });
      return {
        ...result.preflight,
        read_only: false,
        safety: { ...result.preflight.safety, ledger_mutated: true },
        proposed_calibration: {
          run: result.run,
          status: result.status,
          approved: result.approved,
          launched: result.launched,
          approval_required: result.approval_required,
          approval_command: result.approval_command,
        },
      };
    } finally {
      store.close();
    }
  }

  // Strictly read-only path: never create .mlstack/ or ledger.db if absent.
  if (!hasLedger && (options.studyId || options.calibrationRunId)) {
    throw new Error('MLStack ledger not found (.mlstack/ledger.db). Initialize the project and create a study first.');
  }

  if (hasLedger && (options.studyId || options.calibrationRunId)) {
    const store = new Store(root, { snapshot: true });
    try {
      return runExperimentPreflight(root, {
        store,
        studyId: options.studyId,
        calibrationRunId: options.calibrationRunId,
        datasetPaths: options.datasetPaths,
        evaluatorPaths: options.evaluatorPaths,
        calibrationTimeoutSec: options.calibrationTimeoutSec,
        expectedFullRunMultiplier: options.expectedFullRunMultiplier,
        availableGpuIds: options.availableGpuIds,
        env: options.env,
      });
    } finally {
      store.close();
    }
  }

  return runExperimentPreflight(root, {
    datasetPaths: options.datasetPaths,
    evaluatorPaths: options.evaluatorPaths,
    calibrationTimeoutSec: options.calibrationTimeoutSec,
    expectedFullRunMultiplier: options.expectedFullRunMultiplier,
    availableGpuIds: options.availableGpuIds,
    env: options.env,
  });
}

export function opReconcile(store: Store) {
  const jobs = reconcile(store);
  return { reconciled_at: new Date().toISOString(), jobs };
}

export interface RunStatusCounts {
  active: number;
  proposed: number;
  completed: number;
  failed: number;
  cancelled: number;
  unknown: number;
}

export function countRunStatuses(runs: ReadonlyArray<{ status: string }>): RunStatusCounts {
  const counts: RunStatusCounts = {
    active: 0,
    proposed: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    unknown: 0,
  };
  for (const run of runs) {
    if (run.status === 'active') counts.active += 1;
    else if (run.status === 'proposed') counts.proposed += 1;
    else if (run.status === 'completed') counts.completed += 1;
    else if (run.status === 'failed') counts.failed += 1;
    else if (run.status === 'cancelled') counts.cancelled += 1;
    else counts.unknown += 1;
  }
  return counts;
}

export function opStatus(store: Store, studyId?: string) {
  const studies = store
    .list<Study>('studies')
    .filter(s => !studyId || s.id === studyId)
    .map(s => ({ ...s, budget_usage: studyBudgetUsage(store, s.id) }));
  const runs = store.list<Run>('runs').filter(r => !studyId || r.study_id === studyId);
  const jobs = store.list<Job>('jobs').filter(j => runs.some(r => r.id === j.run_id));
  return {
    project: store.project,
    read_only_wal: true,
    studies,
    runs_count: runs.length,
    run_status_counts: countRunStatuses(runs),
    active_runs: runs.filter(r => r.status === 'active').map(r => r.id),
    slot_pool: getSlotPoolStatus(store, studyId),
    jobs,
    eval_peeks: store.listEvalPeeks(),
  };
}

export function opListStudies(store: Store, includeBudgetUsage = true) {
  const studies = store.list<Study>('studies');
  return includeBudgetUsage ? studies.map(s => ({ ...s, budget_usage: studyBudgetUsage(store, s.id) })) : studies;
}

export function opShowStudy(store: Store, studyId: string) {
  const study = store.study(studyId);
  const concurrency = study.config ? resolveStudyConcurrency(study.config) : null;
  const slotPool = study.config ? getSlotPoolStatus(store, studyId) : null;
  const authority = study.mode === 'autonomous' ? getStudyAuthorityStatus(store, studyId) : null;
  const handoff = getStudyHandoffStatus(store, studyId);
  return {
    study,
    handoff,
    evidence: studyEvidence(store, studyId),
    recovery: studyRecoveryStatus(store, studyId),
    budget_usage: studyBudgetUsage(store, studyId),
    ...(authority ? { authority } : {}),
    ...(concurrency ? {
      effective_max_concurrent_runs: concurrency.effective_max_concurrent_runs,
      ...(concurrency.note ? { concurrency_note: concurrency.note } : {}),
    } : {}),
    ...(slotPool ? { slot_pool: slotPool } : {}),
  };
}

export function opStudyHandoffStatus(
  store: Store,
  studyId: string,
  options?: StudyHandoffOptions,
) {
  return getStudyHandoffStatus(store, studyId, options);
}

export function opListStudyTransitions(store: Store, studyId: string, limit = 50) {
  return {
    study_id: studyId,
    transitions: listStudyTransitions(store, studyId, limit),
  };
}

export function opPreviewStudyContract(
  store: Store,
  studyId: string,
  contractInput: StudyContractInput,
) {
  return previewStudyContract(store, studyId, contractInput);
}

export function opAttachStudyContract(
  store: Store,
  studyId: string,
  contractInput: StudyContractInput,
  options?: AttachStudyContractOptions,
) {
  return attachStudyContract(store, studyId, contractInput, options);
}

export function opSelectAssistedCandidate(
  store: Store,
  studyId: string,
  proposalInput: unknown,
  options?: SelectAssistedCandidateOptions,
) {
  return selectAssistedCandidate(store, studyId, proposalInput, options);
}

export function opTransitionStudyWorkflow(
  store: Store,
  studyId: string,
  targetMode: StudyWorkflowMode,
  options?: TransitionStudyWorkflowOptions,
) {
  return transitionStudyWorkflow(store, studyId, targetMode, options);
}

export function opCreateStudy(
  store: Store,
  options: {
    title: string;
    hypothesis: string;
    mode?: 'interactive' | 'autonomous';
    config?: Record<string, unknown>;
    rootRunId?: string;
  },
): Study {
  const mode = options.mode ?? (options.config ? 'autonomous' : 'interactive');
  if (mode === 'autonomous') {
    if (!options.config) throw new Error('Missing required argument: --config');
    return createAutonomousStudy(store, {
      ...(options.config as unknown as Parameters<typeof createAutonomousStudy>[1]),
      title: options.title,
      hypothesis: options.hypothesis,
      ...(options.rootRunId ? { root_run_id: options.rootRunId } : {}),
    });
  }
  return createStudy(store, options.title, options.hypothesis);
}

export async function opApproveStudy(
  store: Store,
  studyId: string,
  confirm: OperationalConfirm,
): Promise<
  | { approved: true; outcome: 'approved'; study: Study }
  | { approved: false; outcome: Exclude<HumanApprovalOutcome, 'approved'>; reason?: string; study_id: string }
> {
  const prepared = prepareStudyApproval(store, studyId);
  const review = `${prepared.prompt}\nBase commit: ${prepared.baseRefSha}\nContract:\n${JSON.stringify(prepared.study.config, null, 2)}`;
  const decision = await resolveOperationalConfirm(confirm, review);
  if (decision.outcome !== 'approved') {
    return {
      approved: false,
      outcome: decision.outcome,
      ...(decision.reason ? { reason: decision.reason } : {}),
      study_id: studyId,
    };
  }
  const study = approveAutonomousStudy(
    store,
    studyId,
    {
      expectedImmutableDigest: prepared.immutableDigest,
      expectedApprovalDigest: prepared.approvalDigest,
      expectedTransitionId: prepared.study.last_transition?.id ?? null,
      expectedBaseRef: prepared.study.base_ref ?? undefined,
      expectedBaseRefSha: prepared.baseRefSha,
      expectedProtocolEpoch: prepared.study.protocol_epoch ?? 1,
      expectedStudyStatus: prepared.study.status ?? 'active',
      expectedRootRunId: prepared.study.root_run_id ?? null,
      expectedPriorApprovedAt: prepared.study.config?.approved_at ?? null,
      expectedPriorApprovalDigest: prepared.study.config?.approval_digest ?? null,
    },
    { approverChannel: 'cli_dialog' },
  );
  return { approved: true, outcome: 'approved', study };
}

export function opRevokeStudyGrant(
  store: Store,
  studyId: string,
  options: { reason?: string; by?: string } = {},
) {
  return revokeStudyGrant(store, studyId, options);
}

export function opAdoptBaseline(store: Store, studyId: string, runId: string): Study {
  return adoptBaselineRun(store, studyId, runId);
}

export function opPauseStudy(store: Store, studyId: string, reason?: string): Study {
  return pauseStudy(store, studyId, reason);
}

export function opSteerStudy(
  store: Store,
  studyId: string,
  note: string,
  author?: string,
  options?: SteerStudyOptions,
) {
  return steerStudy(store, studyId, note, author, options);
}

export function opStopStudy(store: Store, studyId: string, reason?: string): Study {
  return stopStudy(store, studyId, reason);
}

export function opCompleteStudy(store: Store, studyId: string, reason?: string): Study {
  return completeStudy(store, studyId, reason);
}

export function opResumeStudy(store: Store, studyId: string, reason?: string): Study {
  return resumeStudy(store, studyId, reason);
}

export async function opApplyStudyRun(
  store: Store,
  studyId: string,
  runId: string,
  confirm: OperationalConfirm,
  options: { branchName?: string } = {},
): Promise<
  | { applied: true; outcome: 'approved'; result: ApplyStudyRunResult }
  | { applied: false; outcome: Exclude<HumanApprovalOutcome, 'approved'>; reason?: string; study_id: string; run_id: string }
> {
  const prepared = prepareStudyRunApply(store, studyId, runId, { branchName: options.branchName });
  const review = `${prepared.prompt}\nBase commit: ${prepared.base_ref_sha}\nRun commit: ${prepared.run_branch_sha}\n\n${prepared.patch}`;
  const decision = await resolveOperationalConfirm(confirm, review);
  if (decision.outcome !== 'approved') {
    return {
      applied: false,
      outcome: decision.outcome,
      ...(decision.reason ? { reason: decision.reason } : {}),
      study_id: studyId,
      run_id: runId,
    };
  }
  const result = applyStudyRunToBranch(store, studyId, runId, {
    branchName: prepared.branch,
    expectedPatchSha256: prepared.patch_sha256,
    expectedBaseRef: prepared.base_ref,
    expectedBaseRefSha: prepared.base_ref_sha,
    expectedRunBranch: prepared.run.worktree_branch ?? undefined,
    expectedRunBranchSha: prepared.run_branch_sha,
    expectedProtocolEpoch: prepared.study.protocol_epoch ?? 1,
    expectedRunSourceDigest: prepared.run.provenance?.source_digest ?? null,
  });
  return { applied: true, outcome: 'approved', result };
}

export function opStudyDecisionReport(
  store: Store,
  studyId: string,
  options: { outPath?: string; runId?: string } = {},
) {
  return writeDecisionReport(store, studyId, {
    outPath: options.outPath ? resolve(options.outPath) : undefined,
    candidateRunId: options.runId,
  });
}

export function opFindPromotableCandidates(store: Store, studyId: string) {
  return { study_id: studyId, candidates: findPromotableCandidates(store, studyId) };
}

export function opProposeStudyUnlock(store: Store, studyId: string, patch: string, reason: string, by = 'cli'): Study {
  return proposeStudyUnlock(store, studyId, patch, reason, by);
}

export async function opApproveStudyUnlock(
  store: Store,
  studyId: string,
  confirm: OperationalConfirm,
  options: { detailedPrompt?: boolean } = {},
): Promise<
  | { approved: true; outcome: 'approved'; result: ReturnType<typeof approveStudyUnlock> }
  | { approved: false; outcome: Exclude<HumanApprovalOutcome, 'approved'>; reason?: string; study_id: string }
> {
  const target = store.study(studyId);
  if (!target.pending_unlock) {
    throw new Error(
      options.detailedPrompt
        ? 'Study has no pending unlock proposal to review'
        : 'Study has no pending unlock proposal to approve',
    );
  }
  const prepared = prepareStudyUnlockApproval(store, studyId);
  const proposal = prepared.proposal;
  const epoch = prepared.study.protocol_epoch ?? 1;
  const summary = `Approve unlock ${proposal.id} for study ${studyId} (epoch ${epoch} -> ${epoch + 1})?\nReason: ${proposal.reason}\nPatch: ${proposal.patch_path} (SHA-256: ${proposal.patch_sha256})`;
  const message = options.detailedPrompt
    ? `${summary}\nBase commit: ${prepared.baseRefSha}\n\n${new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(prepared.patchBytes)}`
    : summary;
  const decision = await resolveOperationalConfirm(confirm, message);
  if (decision.outcome !== 'approved') {
    return {
      approved: false,
      outcome: decision.outcome,
      ...(decision.reason ? { reason: decision.reason } : {}),
      study_id: studyId,
    };
  }
  const result = approveStudyUnlock(
    store,
    studyId,
    {
      expectedUnlockId: proposal.id,
      expectedPatchSha256: proposal.patch_sha256,
      expectedProtocolEpoch: prepared.study.protocol_epoch ?? 1,
      expectedBaseRef: prepared.study.base_ref ?? undefined,
      expectedBaseRefSha: prepared.baseRefSha,
      expectedImmutableDigest: prepared.immutableDigest,
      expectedPreUnlockApprovalDigest: prepared.preUnlockApprovalDigest,
      expectedPriorApprovedAt: prepared.priorApprovedAt,
      expectedPriorApprovalDigest: prepared.priorApprovalDigest,
      expectedPriorGrantRevokedAt: prepared.priorGrantRevokedAt,
      expectedTransitionId: prepared.transitionId,
      expectedRootRunId: prepared.rootRunId,
      expectedRootRunSourceDigest: prepared.rootRunSourceDigest,
    },
    { approverChannel: 'cli_dialog' },
  );
  return { approved: true, outcome: 'approved', result };
}

export function opRejectStudyUnlock(
  store: Store,
  studyId: string,
  reason?: string,
  options?: RejectStudyUnlockOptions,
): Study {
  return rejectStudyUnlock(store, studyId, reason, options);
}

export function opPromoteCandidate(
  store: Store,
  studyId: string,
  candidateIds: string[],
  baselineIds?: string[],
  dryRun = false,
  options?: { allowBaselineEstablishment?: boolean },
) {
  const gateOpts = {
    ...(options?.allowBaselineEstablishment ? { allowBaselineEstablishment: true } : {}),
  };
  if (dryRun) {
    return {
      dry_run: true,
      gate: evaluatePromotionGate(store, studyId, candidateIds, baselineIds, undefined, gateOpts),
    };
  }
  return promoteCandidate(store, studyId, candidateIds, baselineIds, undefined, gateOpts);
}

export function opPruneStudy(store: Store, studyId: string, options: { keepTopK?: number; dryRun?: boolean } = {}) {
  return applyRetentionPolicy(store, studyId, options);
}

export function opStudyStep(store: Store, studyId: string) {
  return buildStudyStatePacket(store, studyId);
}

export function opStudyReadiness(store: Store, studyId: string) {
  return { ...evaluateStudyReadiness(store, studyId), handoff: getStudyHandoffStatus(store, studyId) };
}

export function opStudyReport(
  store: Store,
  studyId: string,
  outPath?: string,
  options?: WriteStudyReportOptions,
) {
  return writeStudyReportHtml(store, studyId, outPath ? resolve(outPath) : undefined, options);
}

export function opListStudyReports(store: Store, studyId?: string) {
  return {
    study_id: studyId ?? null,
    reports: listSavedStudyReports(store, studyId),
  };
}

export function opBuildStudyReportArtifact(store: Store, studyId: string) {
  return buildStudyReportArtifact(store, studyId);
}

export function opImportRun(store: Store, studyId: string, input: unknown): Run {
  return importExternalRun(store, studyId, input);
}

export function opSaveCheckpoint(store: Store, runId: string, step: number, sourcePath: string) {
  return saveCheckpoint(store, runId, step, sourcePath);
}

export function opPreviewRun(
  store: Store,
  studyId: string,
  proposal: unknown,
  options: PreviewProposalOptions = {},
): ExperimentProposalPreview {
  return previewExperimentProposal(store, studyId, proposal, options);
}

export function opProposeRun(
  store: Store,
  studyId: string,
  specObj: Record<string, unknown>,
  options: { autonomousMode?: boolean } = {},
): Run {
  const study = store.study(studyId);
  const validated = validateExperimentProposal(specObj, {
    parameterSchema: study.config?.parameter_schema ?? null,
    mutablePaths: study.config?.mutable_paths,
    requireName: true,
  });
  if (!validated.ok || !validated.proposal) {
    const details = validated.errors
      .map(e => (e.correction ? `${e.message} (${e.correction})` : e.message))
      .join('; ');
    throw new Error(details || 'Invalid experiment proposal');
  }
  const normalized = { ...validated.proposal };
  const rawParentRef = normalized.parent_run_id ?? normalized.parent_ref ?? normalized.baseline_run_id ?? null;
  if (rawParentRef) {
    const parentLookup = resolveParentReference(store, study, rawParentRef);
    if (parentLookup.error) {
      throw new Error(
        parentLookup.error.correction
          ? `${parentLookup.error.message} (${parentLookup.error.correction})`
          : parentLookup.error.message,
      );
    }
    if (parentLookup.resolved.run_id) {
      normalized.parent_run_id = parentLookup.resolved.run_id;
    }
  }
  const useAutonomous = options.autonomousMode ?? true;
  if (useAutonomous && study.mode === 'autonomous') {
    if (study.config?.proposal_enforcement === 'enforce') {
      const preview = previewExperimentProposal(store, studyId, specObj);
      if (!preview.eligible) {
        const details = preview.errors
          .map(e => (e.correction ? `${e.message} (${e.correction})` : e.message))
          .join('; ');
        throw new Error(details || 'Proposal failed study preflight verification');
      }
    }
    return prepareAutonomousRun(store, studyId, normalized as Parameters<typeof prepareAutonomousRun>[2]);
  }
  return propose(store, studyId, normalized, { annotations: normalized.annotations ?? null });
}

export async function opApproveRun(
  store: Store,
  runId: string,
  confirm: OperationalConfirm,
  options: { declineCooldownMs?: number; nowMs?: number } = {},
): Promise<
  | { approved: true; outcome: 'approved'; run: Run }
  | { approved: false; outcome: Exclude<HumanApprovalOutcome, 'approved'>; reason?: string }
> {
  const res = await approveWithOutcome(store, runId, confirm, options);
  if (!res.approved || !res.run) {
    return {
      approved: false,
      outcome: res.outcome as Exclude<HumanApprovalOutcome, 'approved'>,
      ...(res.reason ? { reason: res.reason } : {}),
    };
  }
  return { approved: true, outcome: 'approved', run: res.run };
}

export function opLaunchRun(store: Store, runId: string): { job: Job; run: Run } {
  const job = launch(store, runId);
  return { job, run: store.run(runId) };
}

export async function opApproveAndLaunchRun(
  store: Store,
  runId: string,
  confirm: OperationalConfirm,
  options: { declineCooldownMs?: number; nowMs?: number } = {},
): Promise<
  | { launched: true; outcome: 'approved'; job: Job }
  | { launched: false; outcome: Exclude<HumanApprovalOutcome, 'approved'>; reason?: string }
> {
  const existing = store.jobFor(runId);
  if (existing) return { launched: true, outcome: 'approved', job: existing };

  const run = store.run(runId);
  const study = store.study(run.study_id);

  // For interactive proposed runs, run full launch preconditions BEFORE prompting the human
  // and commit approval + job queue atomically so a precondition failure never leaves an approved orphan.
  if (
    study.mode === 'interactive' &&
    run.kind === 'managed' &&
    run.status === 'proposed' &&
    !run.worktree_path &&
    !run.worktree_branch
  ) {
    const prep = prepareInteractiveRunLaunch(store, study.id, runId);
    const cooldownMs = options.declineCooldownMs ?? DEFAULT_APPROVAL_DECLINE_COOLDOWN_MS;
    const recentDecline = findRecentApprovalDecline(store, runId, prep.approvalDigest, cooldownMs, options.nowMs);
    if (recentDecline) {
      throw new Error(
        `Approval for run ${runId} with this exact specification and source was recently declined (${recentDecline.declined_at}). Revise the run specification or source before requesting approval again.`,
      );
    }
    const decision = normalizeHumanApprovalDecision(
      await confirm(formatRunApprovalReview(runId, store.root, run.spec, prep.sourceDigest)),
    );
    if (decision.outcome !== 'approved') {
      recordNonApprovedRunOutcome(store, runId, prep.approvalDigest, decision);
      if (decision.outcome === 'display_failed') {
        throw Object.assign(
          new Error(decision.reason || 'The approval dialog could not display and confirm the complete review.'),
          { outcome: 'display_failed' as const },
        );
      }
      return {
        launched: false,
        outcome: decision.outcome,
        ...(decision.reason ? { reason: decision.reason } : {}),
      };
    }
    const result = approveAndLaunchInteractiveRun(store, study.id, runId, {
      expectedStudyId: study.id,
      expectedProtocolEpoch: study.protocol_epoch ?? 1,
      expectedSourceDigest: prep.sourceDigest,
      expectedApprovalDigest: prep.approvalDigest,
      expectedTransitionId: prep.study.last_transition?.id ?? null,
      expectedSpecJson: JSON.stringify(run.spec),
    });
    return { launched: true, outcome: 'approved', job: result.job };
  }

  const approved = await opApproveRun(store, runId, confirm, options);
  if (!approved.approved) {
    return {
      launched: false,
      outcome: approved.outcome,
      ...(approved.reason ? { reason: approved.reason } : {}),
    };
  }
  return { launched: true, outcome: 'approved', job: launch(store, runId) };
}

export async function opWaitRun(store: Store, runId: string, timeoutSec = 120) {
  const clampedSec = Math.min(3600, timeoutSec);
  const startMs = Date.now();
  const deadline = startMs + clampedSec * 1000;
  let run = store.run(runId);
  let job = store.jobFor(runId) ?? null;
  while (Date.now() < deadline) {
    run = store.run(runId);
    job = store.jobFor(runId) ?? null;
    if (isRunSettled(run, job)) break;
    await new Promise(res => setTimeout(res, 200));
  }
  run = store.run(runId);
  job = store.jobFor(runId) ?? null;
  const settled = isRunSettled(run, job);
  return {
    code: settled ? 0 : 2,
    output: {
      run,
      job,
      settled,
      waited_sec: Math.round(((Date.now() - startMs) / 1000) * 100) / 100,
    },
  };
}

export function opShowRun(store: Store, runId: string) {
  const run = store.run(runId);
  const job = store.jobFor(runId) ?? null;
  let metrics: ReturnType<typeof metricPoints> = [];
  let metricError: string | null = null;
  try {
    metrics = run.ingestion === 'complete' ? metricPoints(store, run) : readLiveMetrics(store, run);
  } catch (error) {
    metricError = error instanceof Error ? error.message : String(error);
  }
  return { run, job, metrics, ...(metricError ? { metric_error: metricError } : {}), live: run.status === 'active' };
}

export function opListRuns(
  store: Store,
  options: { studyId?: string; status?: string; limit?: number; offset?: number } = {},
) {
  let runs = store.list<Run>('runs');
  if (options.studyId) runs = runs.filter(r => r.study_id === options.studyId);
  if (options.status) runs = runs.filter(r => r.status === options.status);
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const limit = options.limit ?? runs.length;
  const sliced = [...runs].reverse().slice(offset, offset + limit).map(run => {
    let pts: ReturnType<typeof metricPoints> = [];
    try {
      pts = run.ingestion === 'complete' ? metricPoints(store, run) : readLiveMetrics(store, run);
    } catch { pts = []; }
    const primary = pts.filter(p => p.name === run.spec.metric).sort((a, b) => a.step - b.step).at(-1) ?? null;
    return {
      id: run.id,
      study_id: run.study_id,
      parent_run_id: run.parent_run_id ?? null,
      name: run.spec.name,
      seed: run.spec.seed ?? null,
      status: run.status,
      protocol_epoch: run.protocol_epoch ?? 1,
      metric: run.spec.metric,
      final_metric: evaluationRole(run.spec) === 'validation' ? primary : null,
      worktree_branch: run.worktree_branch ?? null,
      diff_stats: run.diff_stats ?? null,
      ingestion: run.ingestion,
    };
  });
  return { total: runs.length, runs: sliced };
}

export function opRunTree(store: Store, studyId?: string) {
  const tree = buildRunTree(store, studyId);
  return { study_id: studyId ?? null, tree };
}

export interface OpRunDiffOptions {
  full?: boolean;
  maxBytes?: number;
}

const DEFAULT_DIFF_PREVIEW_BYTES = 256 * 1024;
const MAX_FULL_DIFF_BYTES = 16 * 1024 * 1024;

export function opRunDiff(store: Store, runId: string, options: OpRunDiffOptions = {}) {
  const run = store.run(runId);
  const runDir = runDirectory(store, runId);
  const patchFile = run.diff_stats?.patch_path
    ? resolve(store.root, run.diff_stats.patch_path)
    : join(runDir, 'diff.patch');
  if (!patchFile.startsWith(runDir + sep)) {
    throw new Error('Diff patch path escapes run directory');
  }
  const requestedBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes)
      ? Math.max(1024, Math.min(MAX_FULL_DIFF_BYTES, Math.floor(options.maxBytes)))
      : options.full
        ? MAX_FULL_DIFF_BYTES
        : DEFAULT_DIFF_PREVIEW_BYTES;
  let patch: string | null = null;
  let patchTruncated = false;
  let patchBytes = 0;
  let patchReturnedBytes = 0;
  if (existsSync(patchFile)) {
    const result = readHead(patchFile, requestedBytes, MAX_FULL_DIFF_BYTES);
    if (result.error) throw new Error('Cannot read run patch safely');
    patch = result.text;
    patchTruncated = result.truncated;
    patchBytes = result.bytes;
    patchReturnedBytes = result.returnedBytes;
  }
  const mutableDiff = runMutableDiffVsParent(store, run);
  return {
    run_id: run.id,
    parent_run_id: run.parent_run_id ?? null,
    worktree_branch: run.worktree_branch ?? null,
    diff_stats: run.diff_stats ?? null,
    mutable_diff: mutableDiff,
    patch,
    patch_truncated: patchTruncated,
    patch_bytes: patchBytes,
    patch_returned_bytes: patchReturnedBytes,
  };
}

export function opCompareRuns(
  store: Store,
  baselineIds: string[],
  candidateIds: string[],
  options: { aggregation?: AggregationPoint; rngSeed?: number } = {},
) {
  return compareRunsStatistical(store, baselineIds, candidateIds, options);
}

export function opRunLogs(store: Store, runId: string, tailBytes = 6000) {
  const run = store.run(runId);
  const dir = runDirectory(store, runId);
  return {
    run_id: runId,
    status: run.status,
    stdout: readTail(join(dir, 'stdout.log'), tailBytes),
    stderr: readTail(join(dir, 'stderr.log'), tailBytes),
    supervisor: readTail(join(dir, 'supervisor.log'), tailBytes),
    ...(run.status === 'active' ? { live_metrics: readLiveMetrics(store, run) } : {}),
  };
}

export async function opCancelRun(
  store: Store,
  runId: string,
  options: { orphan?: boolean; confirm?: OperationalConfirm; message?: string; reason?: string } = {},
): Promise<
  | { cancelled: true; job: Job | null; run?: Run }
  | { cancelled: false; outcome?: Exclude<HumanApprovalOutcome, 'approved'>; reason?: string }
> {
  if (options.orphan) {
    if (!options.confirm) {
      throw new Error('Orphan cancellation requires an explicit confirmation callback');
    }
    const msg =
      options.message ??
      `Stop orphaned managed process group for run ${runId}? Original exit code and termination signal will remain unknown.`;
    const decision = await resolveOperationalConfirm(options.confirm, msg);
    if (decision.outcome !== 'approved') {
      return {
        cancelled: false,
        outcome: decision.outcome,
        ...(decision.reason ? { reason: decision.reason } : {}),
      };
    }
    const job = await stopManagedRun(store, runId);
    return { cancelled: true, job };
  }
  const existingJob = store.jobFor(runId);
  if (!existingJob) {
    let run: Run | null = null;
    try {
      run = store.run(runId);
    } catch {
      run = null;
    }
    if (run && run.kind === 'managed' && run.status === 'approved') {
      try {
        const cancelledRun = cancelPreparedRun(store, runId, options.reason ?? 'Cancelled before launch');
        return { cancelled: true, job: null, run: cancelledRun };
      } catch (error) {
        // If a job was concurrently queued before cancelPreparedRun acquired BEGIN IMMEDIATE,
        // fall through to requestCancellation so the newly queued job is cancelled cleanly.
        if (!store.jobFor(runId)) throw error;
      }
    }
  }
  const job = requestCancellation(store, runId);
  return { cancelled: true, job };
}

export function opSinkList(store: Store) {
  const configured = resolveConfiguredSinks(store).map(s => s.name);
  return { configured_sinks: configured, supported_builtin_sinks: ['mlflow', 'trackio'] };
}

export function opSinkStatus(store: Store, runId?: string) {
  if (runId) {
    const run = store.run(runId);
    return { run_id: run.id, sink_status: run.sink_status ?? {}, mlflow: run.mlflow, mlflow_error: run.mlflow_error };
  }
  const runs = store.list<Run>('runs').slice(-25).reverse().map(r => ({
    run_id: r.id,
    status: r.status,
    sink_status: r.sink_status ?? {},
  }));
  return { runs };
}

export async function opSinkRetry(store: Store, runId: string, sinkName?: string) {
  const configured = resolveConfiguredSinks(store, runId);
  const filtered = sinkName ? configured.filter(s => s.name === sinkName) : configured;
  if (filtered.length === 0) throw new Error(`Sink not configured: ${sinkName ?? '(none)'}`);
  const results = await publishToSinks(store, runId, filtered);
  return {
    code: results.every(r => r.ok) ? 0 : 1,
    output: { run_id: runId, results, sink_status: store.run(runId).sink_status ?? {} },
  };
}

export function opListEvents(
  store: Store,
  options: { limit?: number; since_seq?: number; aggregate_id?: string; type?: string } = {},
) {
  const events = store.events({
    limit: options.limit ?? 100,
    since_seq: options.since_seq,
    aggregate_id: options.aggregate_id,
    type: options.type,
  });
  return { count: events.length, events };
}
