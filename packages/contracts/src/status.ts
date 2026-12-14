export type RunStatus = 'proposed' | 'approved' | 'active' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export type JobStatus = 'queued' | 'starting' | 'running' | 'exited' | 'failed' | 'terminated' | 'unreconciled';
export type IngestionStatus = 'pending' | 'complete' | 'error' | 'not_available';
export type StudyMode = 'interactive' | 'autonomous';
export type StudyStatus = 'active' | 'paused_awaiting_approval' | 'completed' | 'stopped';

/**
 * Current v1.2 run provenance kind.
 * Extension point for Phase 2 provenance tiers (e.g. 'reported', 'reproduced').
 */
export type RunKind = 'managed' | 'imported';

/**
 * Extension point for Phase 2 standalone checkpoint evaluation jobs.
 */
export type JobKind = 'train' | 'eval' | 'train_eval';
