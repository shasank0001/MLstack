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
