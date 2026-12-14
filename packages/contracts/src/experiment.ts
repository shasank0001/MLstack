import type { RunDiagnostics } from './diagnostics.js';
import type { ArtifactCapture, DiffStats, EvidenceRef, Provenance } from './evidence.js';
import type { RunSummaryMetrics } from './metrics.js';
import type { RunSpec } from './protocol.js';
import type { IngestionStatus, RunKind, RunStatus, StudyMode, StudyStatus } from './status.js';

export interface Project {
  id: string;
  name: string;
  root_at_creation: string;
  created_at: string;
}

export interface StudyRecord {
  id: string;
  title: string;
  hypothesis: string;
  created_at: string;
  mode?: StudyMode;
  status?: StudyStatus;
  protocol_epoch?: number;
  base_ref?: string | null;
  root_run_id?: string | null;
  adopted_baseline_run_id?: string | null;
  baseline_run_ids?: string[] | null;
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
  capture?: ArtifactCapture;
  capture_error?: string | null;
  import_source?: ImportSource;
}

export type ComparisonCompatibility = 'comparable' | 'not_directly_comparable' | 'insufficient_information';
export type ComparabilityTier = 'strict_matched' | 'label_matched_budget_differs' | 'unmatched';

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
