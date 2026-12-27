import type {
  ComparabilityTier,
  ComparisonCompatibility,
  DiffStats,
  ErrorSlicesSummary,
  MetricPoint,
  PromotionKind,
  PromotionReadiness,
  PromotionWarningCode,
  RunDiagnostics,
  RunRecord,
  RunStatus,
  StudyRecord,
  TelemetrySummary,
  WatchdogTrigger,
} from '@mlstack/contracts';

export type AggregationPoint = 'final' | 'best' | 'mean';

export interface TieBreakerDiff {
  run_id: string;
  parent_run_id: string | null;
  lines_added: number;
  lines_removed: number;
  files_changed: number;
  mutable_paths_only: boolean;
}

/**
 * Portable evidence unit consumed by `@mlstack/evaluate` without requiring
 * a SQLite `Store`, Git checkout, or `@mlstack/engine`.
 */
export interface ExperimentResult {
  run: RunRecord;
  metrics?: MetricPoint[];
  metrics_error?: string | null;
  tie_breaker_diff?: TieBreakerDiff | null;
  worktree_branch?: string | null;
}

export interface ComparisonRunValue {
  run_id: string;
  seed: number | null;
  value: number;
}

export interface BootstrapCI {
  lower: number;
  upper: number;
  level: number;
  resamples: number;
}

export interface StatisticalComparison {
  compatibility: ComparisonCompatibility;
  comparability_tier: ComparabilityTier;
  warnings: string[];
  reasons: string[];
  metric: string;
  direction: 'maximize' | 'minimize';
  protocol_epoch: number;
  aggregation_point: AggregationPoint;
  paired: boolean;
  n_baseline: number;
  n_candidate: number;
  n: number;
  rng_seed: number;
  baseline_values: ComparisonRunValue[];
  candidate_values: ComparisonRunValue[];
  baseline_mean: number | null;
  candidate_mean: number | null;
  delta: number | null;
  probability_of_improvement: number | null;
  paired_permutation_p_value: number | null;
  min_achievable_permutation_p_value: number | null;
  bootstrap_ci: BootstrapCI | null;
  ci_omitted_reason: string | null;
  tie_breaker_diff: TieBreakerDiff | null;
}

export interface RunTreeNode {
  id: string;
  name: string;
  study_id: string;
  parent_run_id: string | null;
  status: RunStatus;
  protocol_epoch: number;
  metric: string;
  final_value: number | null;
  delta_vs_parent: number | null;
  worktree_branch: string | null;
  diff_stats: DiffStats | null | undefined;
  diagnostics_summary: {
    flags: string[];
    wall_time_sec: number | null;
    peak_vram_mib: number | null;
    steps_per_sec: number | null;
    loss_slope_overall: number | null;
    train_val_gap: number | null;
  } | null;
  children: RunTreeNode[];
}

export interface DiagnosticsInput {
  run: Pick<RunRecord, 'id' | 'status' | 'spec'>;
  points: MetricPoint[];
  telemetry?: TelemetrySummary | null;
  final_wall_time_sec?: number | null;
  wall_time_sec?: number | null;
  watchdog_trigger?: WatchdogTrigger | null;
  raw_error_slices?: unknown;
  error_slices?: ErrorSlicesSummary | null;
  error_slices_source_path?: string;
  generated_at?: string;
}

export interface PromotionComparisonSummary {
  compatibility: ComparisonCompatibility;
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

export interface PromotionStudyPolicy {
  objective?: import('@mlstack/contracts').StudyObjective;
  id: string;
  protocol_epoch?: number;
  root_run_id?: string | null;
  baseline_run_ids?: string[] | null;
  promote_after_seeds?: number;
  promote_require_ci?: boolean;
  allow_budget_mismatch?: boolean;
  startup_check_enabled?: boolean;
  metric?: string;
  direction?: 'maximize' | 'minimize';
}

export interface PromotionEligibilityInput {
  study: PromotionStudyPolicy;
  candidates: ExperimentResult[];
  baseline?: ExperimentResult[];
  comparison?: PromotionComparisonSummary | null;
  compareOptions?: { aggregation?: AggregationPoint; rngSeed?: number };
  /**
   * Explicitly permit establishing an initial current-epoch baseline when no baseline exists yet.
   * Defaults to false so competitive promotion never silently succeeds with `delta: null`.
   */
  allow_baseline_establishment?: boolean;
  /**
   * When true (unattended `auto_promote`), also block budget-mismatched promotions unless
   * `study.allow_budget_mismatch` is explicitly enabled.
   */
  strict_auto?: boolean;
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

export interface PromotableCandidateGroup {
  source_digest: string;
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

export interface ReportTrajectoryPoint {
  idx: number;
  runId: string;
  name: string;
  protocol_epoch: number;
  value: number;
  wallSec: number | null;
}

export interface ReportParetoPoint {
  runId: string;
  name: string;
  protocol_epoch: number;
  value: number;
  wallSec: number;
  isPareto: boolean;
  isRoot: boolean;
}

export interface ReportEpochSeries {
  protocol_epoch: number;
  trajectory_points: ReportTrajectoryPoint[];
  pareto_points: ReportParetoPoint[];
}

export interface ReportRunRow {
  id: string;
  name: string;
  seed?: number | null;
  parent_run_id: string | null;
  protocol_epoch: number;
  status: RunStatus;
  value: number | null;
  delta_vs_parent: number | null;
  wall_time_sec: number | null;
  peak_vram_mib: number | null;
  source_digest?: string | null;
  evidence_provenance?: string | null;
  diff_stats: DiffStats | null;
  flags: string[];
  is_root: boolean;
  is_pareto: boolean;
}

export interface ReportEvalPeek {
  dataset_version: string;
  split_role: string;
  peek_count: number;
}

export interface ReportPromotionRecord {
  promoted_run_id: string | null;
  observed_distinct_seeds: number | null;
  required_seeds: number | null;
  delta: number | null;
  created_at: string;
}

export interface ReportInput {
  study: StudyRecord & {
    config?: {
      metric?: string;
      direction?: 'maximize' | 'minimize';
    } | null;
  };
  results: ExperimentResult[];
  total_wall_time_sec?: number | null;
  best_run?: { metric: string; value: number } | null;
  pareto_run_ids?: string[];
  stagnation_count?: number;
  eval_peeks?: ReportEvalPeek[];
  eval_peeks_warning?: string | null;
  promotions?: ReportPromotionRecord[];
}

export interface ReportData {
  study: {
    id: string;
    title: string;
    hypothesis: string;
    mode: string;
    status: string;
    protocol_epoch: number;
    root_run_id: string | null;
  };
  metric: string;
  direction: 'maximize' | 'minimize';
  best_value: number | null;
  runs_count: number;
  total_wall_time_sec: number;
  promotions_count: number;
  stagnation_count: number;
  trajectory_points: ReportTrajectoryPoint[];
  pareto_points: ReportParetoPoint[];
  epochs: ReportEpochSeries[];
  rows: ReportRunRow[];
  eval_peeks: ReportEvalPeek[];
  eval_peeks_warning: string | null;
  promotions: ReportPromotionRecord[];
}

export type { RunDiagnostics };
