export type RunStatus = 'proposed' | 'approved' | 'active' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export type JobStatus = 'queued' | 'starting' | 'running' | 'exited' | 'failed' | 'terminated' | 'unreconciled';
export type IngestionStatus = 'pending' | 'complete' | 'error' | 'not_available';
export type StudyMode = 'interactive' | 'autonomous';
export type StudyStatus = 'active' | 'paused' | 'paused_awaiting_approval' | 'completed' | 'stopped';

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
