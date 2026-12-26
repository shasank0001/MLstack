export type RunStatus = 'proposed' | 'approved' | 'active' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export type JobStatus = 'queued' | 'starting' | 'running' | 'exited' | 'failed' | 'terminated' | 'unreconciled';
export type IngestionStatus = 'pending' | 'complete' | 'error' | 'not_available';
export type StudyMode = 'interactive' | 'autonomous';
export type StudyStatus = 'active' | 'paused' | 'paused_awaiting_approval' | 'completed' | 'stopped';

/**
 * Researcher's workflow selection ("who chooses the next experiment"):
 * - `interactive`: researcher proposes & approves every launch.
 * - `assisted`: agent proposes candidates, researcher selects & approves drafts (never implicit launch).
 * - `autonomous`: agent explores within an explicitly approved bounded study contract.
 * Selecting a workflow mode never grants execution authority on its own.
 */
export type StudyWorkflowMode = 'interactive' | 'assisted' | 'autonomous';

export const STUDY_WORKFLOW_MODES: readonly StudyWorkflowMode[] = [
  'interactive',
  'assisted',
  'autonomous',
] as const;

export function resolveStudyWorkflowMode(study: {
  mode?: StudyMode | null;
  workflow_mode?: StudyWorkflowMode | null;
}): StudyWorkflowMode {
  if (study.workflow_mode && STUDY_WORKFLOW_MODES.includes(study.workflow_mode)) {
    return study.workflow_mode;
  }
  return study.mode === 'autonomous' ? 'autonomous' : 'interactive';
}

/**
 * Stored execution authority — strictly separated from workflow mode selection.
 * Legacy interactive studies always resolve to `per_run` (never autonomous authority).
 */
export type StudyExecutionAuthorityMode = 'per_run' | 'bounded_study_grant';

/**
 * Canonical reason codes shared across Engine, CLI JSON, daemon REST/SSE, MCP, and Desktop.
 */
export type StudyTransitionReasonCode =
  | 'user_selected_interactive'
  | 'user_selected_assisted'
  | 'assisted_draft_created'
  | 'contract_attached'
  | 'autonomous_grant_approved'
  | 'handoff_to_autonomous'
  | 'paused_for_review'
  | 'steered_and_resumed'
  | 'returned_to_interactive'
  | 'returned_to_assisted'
  | 'grant_revoked'
  | 'study_stopped'
  | 'study_completed'
  | 'unlock_requested'
  | 'unlock_approved'
  | 'unlock_rejected'
  | 'controller_conflict'
  | 'unreconciled_jobs_present'
  | 'missing_approved_contract'
  | 'grant_inactive'
  | 'study_terminal';

export const STUDY_TRANSITION_REASON_CODES: readonly StudyTransitionReasonCode[] = [
  'user_selected_interactive',
  'user_selected_assisted',
  'assisted_draft_created',
  'contract_attached',
  'autonomous_grant_approved',
  'handoff_to_autonomous',
  'paused_for_review',
  'steered_and_resumed',
  'returned_to_interactive',
  'returned_to_assisted',
  'grant_revoked',
  'study_stopped',
  'study_completed',
  'unlock_requested',
  'unlock_approved',
  'unlock_rejected',
  'controller_conflict',
  'unreconciled_jobs_present',
  'missing_approved_contract',
  'grant_inactive',
  'study_terminal',
] as const;

/**
 * Current run storage kind (preserved for v2/v3 SQLite compatibility).
 */
export type RunKind = 'managed' | 'imported';

/**
 * Explicit evidence provenance classification keeping unverified claims distinct
 * from Engine-verified execution and reproduced runs.
 */
export type EvidenceProvenance = 'reported' | 'imported' | 'managed' | 'reproduced';

export const EVIDENCE_PROVENANCE_VALUES: readonly EvidenceProvenance[] = [
  'reported',
  'imported',
  'managed',
  'reproduced',
] as const;

export function resolveEvidenceProvenance(run: {
  kind: RunKind;
  evidence_provenance?: EvidenceProvenance | null;
}): EvidenceProvenance {
  if (run.evidence_provenance) return run.evidence_provenance;
  return run.kind === 'imported' ? 'imported' : 'managed';
}

/**
 * Standalone or combined training/evaluation job kind.
 */
export type JobKind = 'train' | 'eval' | 'train_eval';

/**
 * Distinct outcomes for human-in-the-loop approval reviews.
 * Only `'refused'` triggers the refusal cooldown; `'expired'`, `'cancelled'`, and `'display_failed'`
 * never accept a request and never masquerade as explicit human refusal.
 */
export type HumanApprovalOutcome =
  | 'approved'
  | 'refused'
  | 'expired'
  | 'cancelled'
  | 'display_failed';

export const HUMAN_APPROVAL_OUTCOMES: readonly HumanApprovalOutcome[] = [
  'approved',
  'refused',
  'expired',
  'cancelled',
  'display_failed',
] as const;

export interface HumanApprovalDecision {
  outcome: HumanApprovalOutcome;
  reason?: string;
  exit_code?: number | null;
}

export type HumanApprovalResult = boolean | HumanApprovalOutcome | HumanApprovalDecision;

export function normalizeHumanApprovalDecision(raw: HumanApprovalResult): HumanApprovalDecision {
  if (raw === true) return { outcome: 'approved' };
  if (raw === false) return { outcome: 'refused', reason: 'Human explicitly declined the approval request.' };
  if (typeof raw === 'string') {
    if (HUMAN_APPROVAL_OUTCOMES.includes(raw)) {
      return { outcome: raw };
    }
    return { outcome: 'display_failed', reason: `Unknown approval outcome: ${raw}` };
  }
  if (raw && typeof raw === 'object' && HUMAN_APPROVAL_OUTCOMES.includes(raw.outcome)) {
    return raw;
  }
  return { outcome: 'display_failed', reason: 'Invalid approval decision payload.' };
}
