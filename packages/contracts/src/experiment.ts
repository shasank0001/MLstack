import type { RunDiagnostics } from './diagnostics.js';
import type { ArtifactCapture, CheckpointRef, DiffStats, EvidenceRef, Provenance } from './evidence.js';
import { validateMetrics, type MetricPoint, type RunSummaryMetrics } from './metrics.js';
import { validateProtocol, type OptimizationDirection, type Protocol, type RunSpec, type SplitRole, type StartupCheckReport } from './protocol.js';
import type {
  EvidenceProvenance,
  IngestionStatus,
  RunKind,
  RunStatus,
  StudyExecutionAuthorityMode,
  StudyMode,
  StudyStatus,
  StudyTransitionReasonCode,
  StudyWorkflowMode,
} from './status.js';

export interface Project {
  id: string;
  name: string;
  root_at_creation: string;
  created_at: string;
}

export type SteeringNoteSource = 'human' | 'agent_advisory';

export interface SteeringNote {
  id: string;
  note: string;
  author: string;
  created_at: string;
  consumed_at?: string | null;
  source?: SteeringNoteSource;
  protocol_epoch?: number;
  expires_at?: string | null;
  idempotency_key?: string | null;
}

export interface StudyTransitionStateSnapshot {
  workflow_mode: StudyWorkflowMode;
  study_mode: StudyMode;
  study_status: StudyStatus;
  authority_mode: StudyExecutionAuthorityMode;
  grant_status: string | null;
  controller_owner: string | null;
}

export interface StudyTransitionRecord {
  id: string;
  study_id: string;
  prior_state: StudyTransitionStateSnapshot;
  next_state: StudyTransitionStateSnapshot;
  actor: string;
  reason: string;
  reason_code: StudyTransitionReasonCode;
  protocol_epoch: number;
  approval_reference: string | null;
  reconciled_active_job_ids?: string[];
  reconciled_unreconciled_job_ids?: string[];
  created_at: string;
}

export interface StudyControllerLeaseSummary {
  study_id: string;
  controller_id: string;
  actor: string;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
  alive: boolean;
}

export interface StudyAllowedTransition {
  target: StudyWorkflowMode;
  allowed: boolean;
  reason_code: StudyTransitionReasonCode | null;
  reason: string | null;
}

export interface StudyHandoffStatus {
  study_id: string;
  workflow_mode: StudyWorkflowMode;
  study_mode: StudyMode;
  study_status: StudyStatus;
  authority_mode: StudyExecutionAuthorityMode;
  has_contract: boolean;
  contract_approved: boolean;
  grant_status: string | null;
  protocol_epoch: number;
  original_baseline_run_ids: string[];
  current_baseline_run_ids: string[];
  root_run_id: string | null;
  active_job_ids: string[];
  queued_job_ids: string[];
  unreconciled_job_ids: string[];
  controller_lease: StudyControllerLeaseSummary | null;
  last_transition: StudyTransitionRecord | null;
  transitions: StudyTransitionRecord[];
  allowed_transitions: StudyAllowedTransition[];
}

export interface StudyRecord {
  id: string;
  title: string;
  hypothesis: string;
  created_at: string;
  mode?: StudyMode;
  workflow_mode?: StudyWorkflowMode;
  status?: StudyStatus;
  paused_reason?: string | null;
  steering_notes?: SteeringNote[];
  protocol_epoch?: number;
  base_ref?: string | null;
  root_run_id?: string | null;
  adopted_baseline_run_id?: string | null;
  baseline_run_ids?: string[] | null;
  original_baseline_run_ids?: string[] | null;
  last_transition?: StudyTransitionRecord | null;
}

export interface ImportSource {
  uri: string;
  run_id: string;
  captured_at: string;
  previous_snapshot_id?: string;
  artifact_uri?: string;
}

export interface RunRecord {
  id: string;
  study_id: string;
  kind: RunKind;
  evidence_provenance?: EvidenceProvenance;
  spec: RunSpec;
  provenance: Provenance | null;
  status: RunStatus;
  ingestion: IngestionStatus;
  ingestion_error: string | null;
  created_at: string;
  parent_run_id?: string | null;
  protocol_epoch?: number;
  diff_stats?: DiffStats | null;
  summary_metrics?: RunSummaryMetrics | null;
  diagnostics?: RunDiagnostics | null;
  metrics_evidence?: EvidenceRef;
  checkpoints?: CheckpointRef[];
  capture?: ArtifactCapture;
  capture_error?: string | null;
  annotations?: Record<string, unknown> | null;
  startup_check_report?: StartupCheckReport | null;
  import_source?: ImportSource;
}

export interface ExternalExperimentSource {
  uri?: string;
  external_run_id?: string;
  captured_at?: string;
  notes?: string;
}

export interface ExternalExperimentImport {
  schema_version: 1;
  name: string;
  evidence_provenance: Exclude<EvidenceProvenance, 'managed'>;
  metric: string;
  direction: OptimizationDirection;
  protocol: Protocol;
  metrics: MetricPoint[];
  seed?: number;
  split_digest?: string;
  split_role?: SplitRole;
  parent_run_id?: string;
  protocol_epoch?: number;
  wall_time_sec?: number;
  source?: ExternalExperimentSource;
  source_digest?: string;
  checkpoint_sha256?: string;
}

const EXTERNAL_IMPORT_ALLOWED_FIELDS = new Set([
  'schema_version',
  'source_digest',
  'checkpoint_sha256',
  'name',
  'evidence_provenance',
  'metric',
  'direction',
  'protocol',
  'metrics',
  'seed',
  'split_digest',
  'split_role',
  'parent_run_id',
  'protocol_epoch',
  'wall_time_sec',
  'source',
]);

export function validateExternalExperimentImport(value: unknown): ExternalExperimentImport {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('External experiment import must be an object');
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!EXTERNAL_IMPORT_ALLOWED_FIELDS.has(key)) {
      throw new Error(`Unknown external experiment import field: ${key}`);
    }
  }
  if (obj.schema_version !== 1) {
    throw new Error('External experiment import requires schema_version: 1');
  }
  if (typeof obj.name !== 'string' || !obj.name.trim()) {
    throw new Error('External experiment import requires a nonempty name');
  }
  const prov = obj.evidence_provenance === undefined ? 'imported' : obj.evidence_provenance;
  if (prov !== 'reported' && prov !== 'imported' && prov !== 'reproduced') {
    throw new Error("External experiment import evidence_provenance must be 'reported', 'imported', or 'reproduced'");
  }
  if (typeof obj.metric !== 'string' || !obj.metric.trim()) {
    throw new Error('External experiment import requires a nonempty metric');
  }
  if (obj.direction !== 'maximize' && obj.direction !== 'minimize') {
    throw new Error('External experiment import direction must be maximize or minimize');
  }
  const protocol = validateProtocol(obj.protocol);
  const metricsDoc = validateMetrics({ schema_version: 1, metrics: obj.metrics });

  if (obj.seed !== undefined && (typeof obj.seed !== 'number' || !Number.isInteger(obj.seed))) {
    throw new Error('External experiment import seed must be an integer');
  }
  if (obj.split_digest !== undefined && (typeof obj.split_digest !== 'string' || !obj.split_digest.trim())) {
    throw new Error('External experiment import split_digest must be a nonempty string');
  }
  if (obj.split_role !== undefined && !['validation', 'holdout', 'test'].includes(obj.split_role as string)) {
    throw new Error('External experiment import split_role must be validation, holdout, or test');
  }
  if (obj.parent_run_id !== undefined && (typeof obj.parent_run_id !== 'string' || !obj.parent_run_id.trim())) {
    throw new Error('External experiment import parent_run_id must be a nonempty string');
  }
  if (obj.protocol_epoch !== undefined && (typeof obj.protocol_epoch !== 'number' || !Number.isInteger(obj.protocol_epoch) || obj.protocol_epoch < 1)) {
    throw new Error('External experiment import protocol_epoch must be a positive integer');
  }
  if (obj.wall_time_sec !== undefined && (typeof obj.wall_time_sec !== 'number' || !Number.isFinite(obj.wall_time_sec) || obj.wall_time_sec < 0)) {
    throw new Error('External experiment import wall_time_sec must be a finite nonnegative number');
  }

  for (const field of ['source_digest', 'checkpoint_sha256']) {
    const value = obj[field];
    if (value !== undefined && (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)))
      throw new Error(field + ' must be a lowercase SHA-256 digest');
  }
  let source: ExternalExperimentSource | undefined;
  if (obj.source !== undefined) {
    if (!obj.source || typeof obj.source !== 'object' || Array.isArray(obj.source)) {
      throw new Error('External experiment import source must be an object');
    }
    const src = obj.source as Record<string, unknown>;
    const allowedSrc = new Set(['uri', 'external_run_id', 'captured_at', 'notes']);
    for (const key of Object.keys(src)) {
      if (!allowedSrc.has(key)) throw new Error(`Unknown external experiment source field: ${key}`);
      if (src[key] !== undefined && typeof src[key] !== 'string') {
        throw new Error(`External experiment source.${key} must be a string`);
      }
    }
    source = {
      ...(typeof src.uri === 'string' && src.uri.trim() ? { uri: src.uri.trim() } : {}),
      ...(typeof src.external_run_id === 'string' && src.external_run_id.trim() ? { external_run_id: src.external_run_id.trim() } : {}),
      ...(typeof src.captured_at === 'string' && src.captured_at.trim() ? { captured_at: src.captured_at.trim() } : {}),
      ...(typeof src.notes === 'string' && src.notes.trim() ? { notes: src.notes.trim() } : {}),
    };
  }

  return {
    schema_version: 1,
    name: obj.name.trim(),
    ...(typeof obj.source_digest === 'string' ? { source_digest: obj.source_digest } : {}),
    ...(typeof obj.checkpoint_sha256 === 'string' ? { checkpoint_sha256: obj.checkpoint_sha256 } : {}),
    evidence_provenance: prov,
    metric: obj.metric.trim(),
    direction: obj.direction,
    protocol,
    metrics: metricsDoc.metrics,
    ...(obj.seed !== undefined ? { seed: obj.seed as number } : {}),
    ...(obj.split_digest ? { split_digest: (obj.split_digest as string).trim() } : {}),
    ...(obj.split_role ? { split_role: obj.split_role as SplitRole } : {}),
    ...(obj.parent_run_id ? { parent_run_id: (obj.parent_run_id as string).trim() } : {}),
    ...(obj.protocol_epoch !== undefined ? { protocol_epoch: obj.protocol_epoch as number } : {}),
    ...(obj.wall_time_sec !== undefined ? { wall_time_sec: obj.wall_time_sec as number } : {}),
    ...(source && Object.keys(source).length > 0 ? { source } : {}),
  };
}

export function externalImportToRunRecord(
  input: ExternalExperimentImport,
  options: { runId: string; studyId: string; createdAt?: string; defaultProtocolEpoch?: number },
): { run: RunRecord; metrics: MetricPoint[] } {
  const createdAt = options.createdAt ?? new Date().toISOString();
  const primaryPts = input.metrics.filter(p => p.name === input.metric).sort((a, b) => a.step - b.step);
  const primaryFinal = primaryPts.at(-1)?.value ?? null;
  const primaryBest = primaryPts.length > 0
    ? (input.direction === 'maximize'
      ? Math.max(...primaryPts.map(p => p.value))
      : Math.min(...primaryPts.map(p => p.value)))
    : null;
  const run: RunRecord = {
    id: options.runId,
    study_id: options.studyId,
    kind: 'imported',
    evidence_provenance: input.evidence_provenance,
    spec: {
      name: input.name,
      command: ['external-import', input.evidence_provenance],
      metric: input.metric,
      direction: input.direction,
      protocol: input.protocol,
      timeout_seconds: 1,
      ...(input.seed !== undefined ? { seed: input.seed } : {}),
      ...(input.split_digest ? { split_digest: input.split_digest } : {}),
      ...(input.split_role ? { split_role: input.split_role } : {}),
      ...(input.parent_run_id ? { parent_run_id: input.parent_run_id } : {}),
    },
    provenance: null,
    status: 'completed',
    ingestion: 'complete',
    ingestion_error: null,
    created_at: createdAt,
    parent_run_id: input.parent_run_id ?? null,
    protocol_epoch: input.protocol_epoch ?? options.defaultProtocolEpoch ?? 1,
    summary_metrics: {
      primary_final: primaryFinal,
      primary_best: primaryBest,
      wall_time_sec: input.wall_time_sec ?? null,
    },
    import_source: {
      uri: input.source?.uri ?? `external://${input.evidence_provenance}`,
      run_id: input.source?.external_run_id ?? options.runId,
      captured_at: input.source?.captured_at ?? createdAt,
    },
  };
  return { run, metrics: input.metrics };
}

export type ComparisonCompatibility = 'comparable' | 'not_directly_comparable' | 'insufficient_information';
export type ComparabilityTier =
  | 'strict_matched'
  | 'label_matched_budget_differs'
  | 'label_matched_unpaired'
  | 'unmatched';

export type PromotionKind = 'competitive_promotion' | 'baseline_establishment';
export type PromotionReadiness = 'strict_ready' | 'ready_with_warnings' | 'blocked_integrity_failure';
export type PromotionWarningCode =
  | 'baseline_establishment'
  | 'budget_mismatch'
  | 'unpaired_seeds'
  | 'low_n_no_ci'
  | 'low_n_exact_p_floor'
  | 'partial_split_digest'
  | 'split_role_mismatch'
  | 'mixed_provenance';

export interface ComparisonValue {
  run_id: string;
  metric: string;
  value: number | null;
  step: number | null;
}

export interface Comparison {
  id: string;
  created_at: string;
  run_ids: string[];
  metric: string;
  compatibility: ComparisonCompatibility;
  comparability_tier?: ComparabilityTier;
  warnings?: string[];
  reasons: string[];
  values: ComparisonValue[];
  delta: number | null;
  interpretation: string;
}

/** Use observed end-to-end elapsed time, never the requested timeout as measured compute. */
export function objectiveValue(run: RunRecord, quality: number | null, objective?: import('./protocol.js').StudyObjective) {
  if (quality == null || !Number.isFinite(quality)) return null;
  if (!objective) return quality;
  const seconds = run.summary_metrics?.wall_time_sec ?? run.diagnostics?.wall_time_sec;
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (objective.kind === 'quality_at_fixed_time') {
    const tol = objective.tolerance_sec ?? Math.min(5, Math.round(objective.seconds * 0.05 * 100) / 100);
    return run.spec.timeout_seconds >= objective.seconds && Math.abs(seconds - objective.seconds) <= tol ? quality : null;
  }
  const reached = run.spec.direction === 'maximize' ? quality >= objective.threshold : quality <= objective.threshold;
  return reached ? seconds : null;
}
