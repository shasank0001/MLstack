import type { EvidenceCandidate, ResearchCard, ResearchInput, RecallBinding, RecallPreview, RecallScope } from '@mlstack/contracts';
export type { EvidenceCandidate, ResearchCard, ResearchInput, RecallBinding, RecallPreview, RecallScope };

export interface ResearchAccess {
  library(studyId: string): Promise<{ cards: ResearchCard[]; candidates: EvidenceCandidate[] }>;
  save(studyId: string, input: ResearchInput): Promise<void>;
  forget(studyId: string, card: ResearchCard): Promise<void>;
  preview(studyId: string, scope: RecallScope, query: string): Promise<RecallPreview>;
}

export type AgentMode = 'discuss' | 'plan' | 'act';

export interface AgentSelectOption {
  value: string;
  name: string;
}

export interface AgentSessionConfig {
  currentModel: string | null;
  models: AgentSelectOption[];
  currentEffort: string | null;
  effortConfigId: string;
  efforts: AgentSelectOption[];
  effortsByModel: Record<string, string[]>;
}

export type ProviderAuthState =
  | 'ready'
  | 'unverified'
  | 'auth_required'
  | 'not_configured'
  | 'protocol_error'
  | 'timeout'
  | 'failed';

export type ProviderSignedInState = 'yes' | 'no' | 'unknown';

export interface ProviderEnforcementStatus {
  provider_id: string;
  provider_label?: string;
  provider_version?: string | null;
  callback_mediation: 'verified' | 'unverified' | 'bypass_observed';
  callback_observed?: boolean;
  supports_unattended_enforcement: boolean;
  warnings: string[];
  remedy: string | null;
  checked_at?: string;
}

export interface ProviderSummary {
  id: string;
  label: string;
  kind: 'acp' | 'codex' | 'claude' | 'mock';
  available: boolean;
  installed?: boolean;
  signedIn?: ProviderSignedInState;
  verified?: boolean;
  checkedAt?: string | null;
  signInCommand?: string | null;
  providerVersion?: string | null;
  authState: ProviderAuthState;
  detail: string;
  action: string | null;
  sessionConfig: AgentSessionConfig | null;
  enforcement?: ProviderEnforcementStatus;
}

export interface ProvidersResponse {
  default_provider: string;
  acp_mode: 'antigravity' | 'mock';
  providers: ProviderSummary[];
}

export interface StudyAgentConfig {
  limits?: AutoModeLimits | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
}

export type AutoModeState = 'idle' | 'running' | 'paused' | 'stopping' | 'stopped';

export type StorageStatusReason = 'database_locked' | 'permissions' | 'schema';

export interface StorageStatus {
  mode: 'persistent' | 'temporary';
  reason: StorageStatusReason | null;
  file_path: string | null;
  detail: string | null;
  lock_holder_pid?: number | null;
}

export interface HealthResponse {
  ok: boolean;
  project: string;
  acp_mode: 'antigravity' | 'mock';
  acp_detail: string;
  acp_available: boolean;
  storage_status?: StorageStatus;
  version: string;
}

export interface SlotPoolStatus {
  mode: 'gpu' | 'cpu';
  configured_max_concurrent_runs: number;
  effective_max_concurrent_runs: number;
  available_device_ids: string[];
  leased_device_ids: string[];
  free_device_ids: string[];
  active_job_ids: string[];
  active_run_ids: string[];
  free_slots: number;
}

export interface SearchGuidanceSummary {
  stagnation_count: number;
  pareto_frontier: Array<{
    run_id: string;
    name: string;
    metric: string;
    value: number;
    wall_time_sec: number | null;
    diff_lines: number | null;
  }>;
  dead_branches: Array<{ parent_run_id: string; failed_or_regressed_children: number }>;
  eval_peeks_warning: string | null;
  duplicate_digest_warning: string | null;
}

export interface AutoModeLimits {
  maxTurns: number;
  maxTransientRetries: number;
  turnTimeoutSec: number;
  waitOnPause: boolean;
  searchStrategy?: 'default' | 'none';
  maxStagnation?: number | null;
}

export interface RecoverySummary {
  state: 'attached' | 'external' | 'none' | 'stopped' | 'interrupted' | 'invalid' | 'unverified' | 'superseded';
  attempt_id?: string;
  updated_at?: string;
  new_attempt_blocked: boolean;
  issues: Array<{ run_id: string; kind: 'stalled' | 'unresolved' | 'prepared' | 'finalization' }>;
  issue_count: number;
  review?: {
    revision: string;
    provider: string;
    model: string | null;
    effort: string | null;
    turn_timeout_sec: number;
    wait_on_pause: boolean;
    search_strategy?: 'default' | 'none';
    max_stagnation?: number | null;
    pending_count: number;
    pending_run_ids: string[];
  };
}

export interface LiveAutoModeStatus {
  recovery_summary?: RecoverySummary;
  search_guidance?: SearchGuidanceSummary | null;
  search_guidance_unavailable?: boolean;
  stagnation_count?: number;
  search_strategy?: string;
  max_stagnation?: number | null;
  turn_timeout_sec?: number;
  wait_on_pause?: boolean;
  progress?: {
    phase: 'waiting' | 'model' | 'dispatch' | 'backoff' | 'stopped';
    turns_started: number;
    turn_limit: number;
    retry_count: number;
    retry_limit: number;
  };
  queue_reason?: string;
  study_id: string;
  state: AutoModeState;
  running: boolean;
  paused: boolean;
  stopping: boolean;
  loop_active: boolean;
  adapter_name: string | null;
  started_at: string | null;
  finished_at: string | null;
  last_stopped_reason: string | null;
  last_error: string | null;
  turns_executed: number;
}

export interface StudySummary {
  id: string;
  title: string;
  hypothesis: string;
  mode: 'interactive' | 'autonomous';
  status: string;
  protocol_epoch?: number;
  root_run_id?: string | null;
  base_ref?: string | null;
  pending_unlock?: {
    id: string;
    patch_path: string;
    patch_sha256: string;
    reason: string;
    proposed_at: string;
    proposed_by: string;
  } | null;
  config?: {
    command_template?: string[];
    eval_command_template?: string[] | null;
    metric?: string;
    direction?: 'maximize' | 'minimize';
    protocol?: StudyProtocolSummary | null;
    immutable_paths: string[];
    mutable_paths: string[];
    allowed_output_paths?: string[];
    symlink_caches?: Record<string, string>;
    max_runs: number;
    max_wall_time_sec: number;
    max_total_wall_time_sec: number;
    max_concurrent_runs?: number;
    promote_after_seeds?: number;
    promote_require_ci?: boolean;
    allow_budget_mismatch?: boolean;
    keep_top_k?: number | null;
    auto_prune?: boolean;
    auto_promote?: boolean;
    warn_eval_peeks?: number | null;
    sandbox?: StudySandboxSummary | null;
    sinks?: string[];
    watchdogs?: Record<string, unknown> | null;
    approved_at: string | null;
  } | null;
  baseline_run?: {
    id: string;
    name: string;
    status: string;
    provenance: string;
    protocol_epoch: number;
    metric: string;
    direction: 'maximize' | 'minimize';
    value: number | null;
  } | null;
  budget_usage?: {
    runs_used: number;
    max_runs: number | null;
    total_wall_time_sec: number;
    max_total_wall_time_sec: number | null;
  };
}

export interface JobSummary {
  id: string;
  run_id: string;
  job_kind?: string;
  status: string;
  cancel_requested?: boolean;
  device_ids?: string[];
  lease?: { owner: string; expires_at: string } | null;
  telemetry?: {
    samples?: number;
    gpu_util_pct?: number | null;
    mean_gpu_util_pct?: number | null;
    last_gpu_util_pct?: number | null;
    gpu_mem_mb?: number | null;
    gpu_mem_total_mb?: number | null;
    peak_vram_mib?: number | null;
    total_vram_mib?: number | null;
    cpu_pct?: number | null;
    rss_mb?: number | null;
    elapsed_sec?: number | null;
    wall_time_sec?: number | null;
    steps_per_sec?: number | null;
    captured_at?: string;
  } | null;
  watchdog_trigger?: {
    tier?: 1 | 2;
    code?: string;
    rule?: string;
    reason: string;
    triggered_at: string;
  } | null;
}

export interface StatusResponse {
  project: string;
  read_only_wal: boolean;
  studies: StudySummary[];
  runs_count: number;
  active_runs: string[];
  slot_pool: SlotPoolStatus;
  jobs: JobSummary[];
  auto_mode: Record<string, LiveAutoModeStatus>;
}

export interface StudyReadinessCheck {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  message: string;
  remediation?: string;
}

export interface StudyReadinessReport {
  handoff?: import('@mlstack/contracts').StudyHandoffStatus;
  study_id: string;
  title: string;
  mode: 'interactive' | 'autonomous';
  study_status: string;
  readiness: 'ready' | 'partially_ready' | 'blocked';
  ready_for_auto_mode: boolean;
  approved: boolean;
  can_start_auto_mode: boolean;
  summary: { pass: number; warn: number; fail: number };
  configured_max_concurrent_runs: number;
  effective_max_concurrent_runs: number;
  concurrency_note?: string;
  checks: StudyReadinessCheck[];
  next_steps: string[];
}

export interface RunTreeNode {
  id: string;
  name: string;
  status: string;
  protocol_epoch: number;
  metric: string;
  direction?: 'maximize' | 'minimize';
  final_value?: number | null;
  value?: number | null;
  delta_vs_parent?: number | null;
  parent_run_id: string | null;
  worktree_branch?: string | null;
  diagnostics_flags?: string[];
  diagnostics_summary?: {
    flags?: string[];
    wall_time_sec?: number | null;
    peak_vram_mib?: number | null;
    steps_per_sec?: number | null;
    loss_slope_overall?: number | null;
    train_val_gap?: number | null;
  } | null;
  children: RunTreeNode[];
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

export interface ReportDataResponse {
  report: {
    study: { id: string; protocol_epoch: number };
    metric: string;
    direction: 'maximize' | 'minimize';
    epochs: ReportEpochSeries[];
    rows: Array<{
      id: string;
      name: string;
      status: string;
      protocol_epoch: number;
      value: number | null;
      wall_time_sec: number | null;
      flags: string[];
    }>;
  };
  jobs: JobSummary[];
}

export interface SavedStudyReportItem {
  study_id: string;
  file_name: string;
  relative_path: string;
  bytes: number;
  generated_at: string | null;
  evidence_digest: string | null;
}

export interface StudyReportHtmlResponse {
  study_id: string;
  html: string;
  evidence_digest: string;
  generated_at: string;
  saved_reports: SavedStudyReportItem[];
}

export interface SaveStudyReportResponse {
  study_id: string;
  bytes: number;
  runs_included: number;
  generated_at: string;
  evidence_digest: string;
  name?: string;
  saved_reports: SavedStudyReportItem[];
}

export interface TieBreakerDiffSummary {
  run_id: string;
  parent_run_id: string | null;
  files_changed: number;
  lines_added: number;
  lines_removed: number;
  mutable_paths_only: boolean;
}

export interface RunDiffResponse {
  run_id: string;
  parent_run_id: string | null;
  worktree_branch: string | null;
  against?: 'parent' | 'base';
  base_ref?: string | null;
  can_diff_base?: boolean;
  diff_stats: { files_changed: number; lines_added: number; lines_removed: number } | null;
  mutable_diff: TieBreakerDiffSummary | null;
  patch: string | null;
  patch_truncated?: boolean;
  patch_bytes?: number;
  patch_returned_bytes?: number;
  diff_error?: string | null;
}

export interface DecisionReportRunSummary {
  id: string;
  name: string;
  metric: string;
  direction: string;
  value: number;
  provenance: string;
  protocol_epoch?: number;
  worktree_branch?: string | null;
  run_ids?: string[];
  replicate_count?: number;
  representative_value?: number;
}

export type BootstrapCiSummary =
  | { lower: number; upper: number; level?: number; resamples?: number }
  | [number, number];

export interface DecisionReportResponse {
  report: {
    study_id: string;
    title: string;
    hypothesis?: string;
    generated_at?: string;
    status: string;
    protocol_epoch: number;
    runs_total: number;
    runs_completed: number;
    runs_failed: number;
    runs_cancelled: number;
    budget_used?: {
      runs_used: number;
      max_runs: number | null;
      total_wall_time_sec: number;
      max_total_wall_time_sec: number | null;
    };
    baseline_run: DecisionReportRunSummary | null;
    recommended_run: (DecisionReportRunSummary & { delta_vs_baseline: number | null }) | null;
    comparison: {
      compatibility: string;
      comparability_tier?: string;
      n?: number;
      paired?: boolean;
      baseline_mean?: number | null;
      candidate_mean?: number | null;
      delta: number | null;
      bootstrap_ci?: BootstrapCiSummary | null;
      probability_of_improvement?: number | null;
      paired_permutation_p_value?: number | null;
      warnings?: string[];
    } | null;
    promotable_candidates?: Array<{
      representative_run_id: string;
      run_ids: string[];
      distinct_seeds: number;
      delta: number | null;
    }>;
    review_patch_path: string | null;
    diff_stats: { files_changed: number; lines_added: number; lines_removed: number } | null;
    caveats: string[];
    apply_command: string | null;
    markdown: string;
  };
  patch: string | null;
}

export interface CancelRunResponse {
  cancelled: boolean;
  cancellation_state: 'requested' | 'terminated' | 'not_requested';
  run_id: string;
  study_id: string | null;
  project_id: string;
  job?: JobSummary;
}

export interface MetricPointSummary {
  name: string;
  step: number;
  value: number;
  timestamp?: string;
}

export interface RunListItem {
  id: string;
  study_id: string;
  parent_run_id: string | null;
  name: string;
  status: string;
  protocol_epoch: number;
  metric: string;
  direction?: 'maximize' | 'minimize';
  protocol?: { dataset: string | null; split: string | null; evaluation: string | null };
  split_digest?: string;
  split_role?: 'validation' | 'holdout' | 'test';
  kind?: 'managed' | 'imported';
  evidence_provenance?: 'reported' | 'imported' | 'managed' | 'reproduced';
  job_kind?: 'train' | 'eval' | 'train_eval';
  seed?: number | null;
  created_at?: string;
  final_metric: MetricPointSummary | null;
  final_value?: number | null;
  final_step?: number | null;
  worktree_branch: string | null;
  diff_stats: { files_changed: number; lines_added: number; lines_removed: number; patch_path?: string } | null;
  ingestion: 'pending' | 'complete' | 'error' | 'not_available';
  ingestion_error?: string | null;
  wall_time_sec?: number | null;
}

export interface RunListResponse {
  total: number;
  runs: RunListItem[];
}

export interface RunWatchdogEvent {
  seq: number;
  type: string;
  aggregate_id: string;
  created_at: string;
  code?: string;
  tier?: number;
  reason?: string;
  triggered_at?: string;
  step?: number;
  sha256?: string;
}

export interface CapturedFileRef {
  path: string;
  role: string;
  size_bytes: number;
  sha256: string;
}

export interface CheckpointRefSummary {
  run_id: string;
  step: number;
  path: string;
  sha256: string;
}

export interface RunDetailRecord {
  id: string;
  study_id: string;
  kind: 'managed' | 'imported';
  evidence_provenance?: 'reported' | 'imported' | 'managed' | 'reproduced';
  spec: {
    name: string;
    command?: string[];
    eval_command?: string[];
    job_kind?: 'train' | 'eval' | 'train_eval';
    metric: string;
    direction: 'maximize' | 'minimize';
    protocol: { dataset: string; split: string; evaluation: string };
    seed?: number;
    split_digest?: string;
    split_role?: 'validation' | 'holdout' | 'test';
    parent_run_id?: string;
  };
  provenance: {
    source_digest: string;
    files: string[];
    git_commit: string | null;
    git_dirty: boolean | null;
    platform: string;
    captured_at: string;
  } | null;
  status: string;
  ingestion: 'pending' | 'complete' | 'error' | 'not_available';
  ingestion_error: string | null;
  created_at: string;
  parent_run_id?: string | null;
  protocol_epoch?: number;
  worktree_branch?: string | null;
  diff_stats?: { files_changed: number; lines_added: number; lines_removed: number; patch_path?: string } | null;
  summary_metrics?: { primary_final: number | null; primary_best: number | null; wall_time_sec: number | null } | null;
  diagnostics?: {
    total_steps: number;
    steps_per_sec: number | null;
    wall_time_sec: number | null;
    peak_vram_mib: number | null;
    mean_gpu_util_pct: number | null;
    train_val_gap: number | null;
    loss_slope_overall: number | null;
    watchdog_trigger: { tier: 1 | 2; code: string; reason: string; triggered_at: string } | null;
    error_slices?: {
      schema_version: 1;
      source_path: string;
      slices: Array<{ slice: string; metric: string; value: number; count: number; worst_examples?: string[] }>;
      worst_slices: Array<{ slice: string; metric: string; value: number; count: number; worst_examples?: string[] }>;
    } | null;
    flags: string[];
  } | null;
  metrics_evidence?: { run_id: string; kind: string; artifact: string; sha256: string; captured_at: string };
  checkpoints?: CheckpointRefSummary[];
  capture?: { manifest?: string; sha256: string; captured_at: string; status: 'complete' | 'error'; errors: string[] };
  capture_error?: string | null;
  import_source?: { uri: string; run_id: string; captured_at: string; previous_snapshot_id?: string; artifact_uri?: string };
  mlflow?: { uri: string; run_id: string } | null;
  mlflow_error?: string | null;
  sink_status?: Record<string, { status: 'pending' | 'synced' | 'error'; updated_at: string; error?: string | null }>;
}

export interface RunDetailJob {
  id: string;
  run_id: string;
  job_kind?: 'train' | 'eval' | 'train_eval';
  checkpoint_ref?: CheckpointRefSummary | null;
  status: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  heartbeat_at: string | null;
  exit_code: number | null;
  signal: string | null;
  reason: string | null;
  cancel_requested: boolean;
  device_ids?: string[] | null;
  backend?: string;
  node_id?: string | null;
  lease?: { owner: string; expires_at: string } | null;
  sandbox?: {
    requested_mode: string;
    effective_mode: string;
    network_isolated: boolean;
    cgroups_applied: boolean;
    fallback_reason?: string | null;
  } | null;
  telemetry?: {
    samples: number;
    peak_vram_mib: number | null;
    total_vram_mib: number | null;
    mean_gpu_util_pct: number | null;
    last_gpu_util_pct: number | null;
    steps_per_sec: number | null;
    wall_time_sec: number | null;
    captured_at: string;
  } | null;
  watchdog_trigger?: { tier: 1 | 2; code: string; reason: string; triggered_at: string } | null;
}

export interface RunDetailResponse {
  run: RunDetailRecord;
  job: RunDetailJob | null;
  metrics: MetricPointSummary[];
  metric_error?: string;
  live: boolean;
  step_provenance?: 'training_step' | 'observation_order';
  captured_files?: CapturedFileRef[];
  capture_manifest_error?: string;
  watchdog_events?: RunWatchdogEvent[];
}

export type AggregationPoint = 'final' | 'best' | 'mean';

export interface ComparisonResponse {
  compatibility: 'comparable' | 'not_directly_comparable' | 'insufficient_information';
  comparability_tier: 'strict_matched' | 'label_matched_budget_differs' | 'label_matched_unpaired' | 'unmatched';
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
  baseline_values: Array<{ run_id: string; seed: number | null; value: number }>;
  candidate_values: Array<{ run_id: string; seed: number | null; value: number }>;
  baseline_mean: number | null;
  candidate_mean: number | null;
  delta: number | null;
  probability_of_improvement: number | null;
  paired_permutation_p_value: number | null;
  min_achievable_permutation_p_value?: number | null;
  bootstrap_ci: { lower: number; upper: number; level: number; resamples: number } | null;
  ci_omitted_reason: string | null;
  tie_breaker_diff: {
    run_id: string;
    parent_run_id: string | null;
    lines_added: number;
    lines_removed: number;
    files_changed: number;
    mutable_paths_only: boolean;
  } | null;
}

export interface RunLogStream {
  text: string;
  truncated?: boolean;
  bytes?: number;
  size_bytes?: number;
  error?: string;
}

export interface RunLogsResponse {
  run_id: string;
  status?: string;
  stdout: RunLogStream;
  stderr: RunLogStream;
  supervisor?: RunLogStream;
}

export interface StudySandboxSummary {
  mode?: 'auto' | 'required' | 'off';
  allow_network?: boolean;
  memory_max?: string;
  cpu_quota?: string;
  tasks_max?: number;
}

export interface StudyProtocolSummary {
  dataset: string | null;
  split: string | null;
  evaluation: string | null;
}

export interface PreparedStudyApprovalResponse {
  approval_id: string;
  created_at: string;
  expires_at: string;
  binding: {
    kind: 'approve_study';
    project_id: string;
    project_root: string;
    study_id: string;
    study_title: string;
    study_status: string;
    protocol_epoch: number;
    base_ref: string;
    base_ref_sha: string;
    root_run_id: string | null;
    root_run_source_digest: string | null;
    command_template: string[];
    eval_command_template: string[] | null;
    metric?: string | null;
    direction?: 'maximize' | 'minimize' | null;
    protocol?: StudyProtocolSummary | null;
    immutable_paths: string[];
    mutable_paths: string[];
    allowed_output_paths?: string[];
    symlink_caches?: Record<string, string>;
    max_runs: number;
    max_wall_time_sec: number;
    max_total_wall_time_sec: number;
    max_concurrent_runs?: number;
    promote_after_seeds?: number;
    promote_require_ci?: boolean;
    allow_budget_mismatch?: boolean;
    keep_top_k?: number | null;
    auto_prune?: boolean;
    auto_promote?: boolean;
    warn_eval_peeks?: number | null;
    sandbox?: StudySandboxSummary | null;
    sinks?: string[];
    watchdogs?: Record<string, unknown> | null;
    immutable_digest: string;
    approval_digest: string;
    prior_approved_at?: string | null;
    prior_approval_digest?: string | null;
  };
  prompt: string;
}

export interface PreparedUnlockApprovalResponse {
  approval_id: string;
  created_at: string;
  expires_at: string;
  binding: {
    kind: 'approve_unlock';
    project_id: string;
    project_root: string;
    study_id: string;
    study_title: string;
    protocol_epoch: number;
    next_protocol_epoch: number;
    base_ref: string;
    base_ref_sha: string;
    root_run_id?: string | null;
    root_run_source_digest?: string | null;
    command_template?: string[];
    eval_command_template?: string[] | null;
    metric?: string | null;
    direction?: 'maximize' | 'minimize' | null;
    protocol?: StudyProtocolSummary | null;
    immutable_paths?: string[];
    mutable_paths?: string[];
    allowed_output_paths?: string[];
    symlink_caches?: Record<string, string>;
    max_runs?: number;
    max_wall_time_sec?: number;
    max_total_wall_time_sec?: number;
    max_concurrent_runs?: number;
    promote_after_seeds?: number;
    promote_require_ci?: boolean;
    allow_budget_mismatch?: boolean;
    keep_top_k?: number | null;
    auto_prune?: boolean;
    auto_promote?: boolean;
    warn_eval_peeks?: number | null;
    sandbox?: StudySandboxSummary | null;
    sinks?: string[];
    watchdogs?: Record<string, unknown> | null;
    immutable_digest: string;
    pre_unlock_approval_digest?: string;
    prior_approved_at?: string | null;
    prior_approval_digest?: string | null;
    unlock_id: string;
    patch_path: string;
    patch_sha256: string;
    patch_bytes?: number;
    affected_paths?: string[];
    reason: string;
    proposed_at: string;
    proposed_by: string;
  };
  patch_preview: string;
  patch_bytes?: number;
  patch_truncated?: boolean;
  prompt: string;
}

export interface PreparedApplyApprovalResponse {
  approval_id: string;
  created_at: string;
  expires_at: string;
  binding: {
    kind: 'apply_run';
    project_id: string;
    project_root: string;
    study_id: string;
    study_title: string;
    run_id: string;
    run_name: string;
    run_source_digest: string | null;
    protocol_epoch: number;
    base_ref: string;
    base_ref_sha: string;
    worktree_branch: string;
    run_branch_sha: string;
    branch: string;
    patch_sha256: string;
    files_changed: number;
    lines_added: number;
    lines_removed: number;
    modified_files: string[];
  };
  patch: string;
  prompt: string;
}

export interface AgentTurnEvent {
  textOffset?: number;
  type: 'message' | 'tool_call' | 'tool_result' | 'permission' | 'status';
  callId?: string;
  requestId?: string | number;
  text?: string;
  name?: string;
  status?: string;
  action?: string;
  allowed?: boolean;
  reason?: string;
  state?: string;
  timestamp: string;
}

export type ChatStatus = 'interrupted' | 'completed' | 'proposed' | 'idle' | 'paused' | 'failed' | 'timeout' | 'cancelled';

export interface ChatAttachmentMeta {
  name: string;
  mime_type: string;
  kind: 'image' | 'text';
  size_bytes: number;
  sha256?: string;
}

export interface ChatAttachmentInput {
  name: string;
  mime_type: string;
  kind: 'image' | 'text';
  /** UTF-8 text for `kind: 'text'`, strict base64 (no `data:` prefix) for `kind: 'image'`. */
  content: string;
  size_bytes?: number;
}

export interface ChatProposal {
  turn_id: string;
  name: string;
  run_id?: string;
  command?: string[];
  metric?: string;
  direction?: 'maximize' | 'minimize';
  timeout_seconds?: number;
  source_files?: string[];
}

export interface PreparedLaunch {
  approval_id: string;
  expires_at: string;
  binding: {
    kind: 'launch_run';
    project_id: string;
    project_root: string;
    study_id: string;
    study_title: string;
    protocol_epoch: number;
    run_id: string;
    spec: { name: string; command: string[]; timeout_seconds: number; [key: string]: unknown };
    source_digest: string;
    source_files: string[];
    approval_digest: string;
  };
}

export interface ChatMessage {
  proposal?: ChatProposal;
  evidence?: string[];
  attachments?: ChatAttachmentMeta[];
  status?: ChatStatus | 'running';
  id: string;
  role: 'user' | 'assistant';
  mode: AgentMode;
  text: string;
  events?: AgentTurnEvent[];
  timestamp: string;
}

export interface ChatSsePayload {
  project_id?: string;
  thread_id?: string;
  sequence?: number;
  study_id?: string | null;
  source?: string;
  client_id?: string | null;
  turn_id?: string;
  mode?: AgentMode;
  event?: AgentTurnEvent;
}

export interface ChatTurnResponse {
  proposal?: ChatProposal;
  adapter: string;
  acp_mode: 'antigravity' | 'mock';
  mode: AgentMode;
  study_id: string | null;
  client_id?: string | null;
  turn_id?: string;
  attachments?: ChatAttachmentMeta[];
  result: {
    summary: string;
    status: ChatStatus;
    events?: AgentTurnEvent[];
  };
  events: AgentTurnEvent[];
}

export interface LedgerEvent {
  project_id?: string;
  study_id?: string | null;
  run_id?: string | null;
  seq: number;
  type: string;
  aggregate_id: string;
  timestamp?: string;
  created_at?: string;
  payload: unknown;
}

export interface SteeringSubmitStatus {
  state: 'idle' | 'pending' | 'saved' | 'failed';
  message?: string;
}

export interface Registry {
  acp_mode?: 'antigravity' | 'mock';
  session_role?: 'desktop-admin' | 'browser-local' | 'remote-monitor' | 'coordinator';
  launch: string | null;
  access: string;
  warning?: string;
  storage_status?: StorageStatus;
  projects: { id: string; root: string; online: boolean }[];
}

export interface Thread {
  temporary?: boolean;
  id: string;
  study_id: string | null;
  project_id: string;
  title: string;
  archived: number;
  draft: string;
  mode: AgentMode;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  messages: ChatMessage[];
  unsaved: boolean;
}

export interface FolderPickerResponse {
  cancelled: boolean;
  path: string | null;
  unavailable?: boolean;
  error?: string;
}

export interface DesktopBootstrap {
  apiBaseUrl: string;
  token: string;
  role: 'desktop-admin';
  version: string;
}

export interface DesktopEditorInfo {
  id: 'vscode' | 'cursor' | 'antigravity' | 'zed';
  label: string;
  executable: string;
  available: boolean;
}

export interface MlstackDesktopBridge {
  openProviderLogin?: (id: string) => Promise<void>;
  getBootstrap?: () => Promise<DesktopBootstrap>;
  pickFolder?: (options?: { title?: string; initialPath?: string }) => Promise<FolderPickerResponse>;
  probeEditors?: () => Promise<DesktopEditorInfo[]>;
  openInEditor?: (options: { editorId: DesktopEditorInfo['id']; path: string }) => Promise<{ ok: boolean; error?: string }>;
  notify?: (payload: { title: string; body: string }) => Promise<void> | void;
}

export interface StudyOverviewItem {
  protocol_epoch?: number;
  baseline_blocked?: 'unlock' | 'frozen' | null;
  id: string;
  title: string;
  mode?: 'interactive' | 'autonomous';
  active: boolean;
  coordinator: string | null;
  review: string | null;
  baseline: string | null;
}

export interface PaletteWorkspaceAction {
  runFilters?: Pick<RunListItem, 'seed' | 'protocol_epoch'>;
  id: string;
  category: 'Runs' | 'Navigation' | 'Appearance';
  title: string;
  subtitle?: string;
  keywords?: string[];
  onSelect: () => void;
}

export interface WorkspacePaletteContribution {
  actions: PaletteWorkspaceAction[];
}

export type ConversationDraft = {
  temporary?: boolean;
  draft: string;
  mode: AgentMode;
  pick?: { provider: string; model: string; effort: string };
};

export interface Conversation {
  tab: string;
  access: string;
  thread: Thread;
  temporary: boolean;
  initialized?: boolean;
  pending: Map<string, { turnId: string; controller: AbortController }>;
  drafts: Map<string, ConversationDraft>;
  steeringDrafts?: Map<string, string>;
  steeringStatus?: Map<string, SteeringSubmitStatus>;
  dark?: boolean;
  notificationsEnabled?: boolean;
  onToggleNotifications?: () => void;
  onOpenStudyDashboard?: (studyId: string) => void;
  onOpenPalette?: () => void;
  providerRevision?: number;
  onOpenProviders?: (providerId?: string) => void;
  onRegisterPaletteActions?: (contribution: WorkspacePaletteContribution | null) => void;
  linkedThreads?: Array<{ id: string; title: string; archived: number; responding: boolean }>;
  projectStudies?: StudyOverviewItem[];
  onCreateStudy?: () => void;
  onSetupProject?: () => void;
  onSelectThread?: (threadId: string) => void;
  onNewStudyThread?: (studyId: string) => void;
  projectRoot?: string;
  editors?: DesktopEditorInfo[];
}

export interface StudyWorkspaceProps {
  remoteMonitor?: boolean;
  projectId: string;
  projectRoot: string;
  editors?: DesktopEditorInfo[];
  studyId: string;
  studyOverview?: StudyOverviewItem;
  tab: string;
  access: string;
  temporary: boolean;
  initialized?: boolean;
  steeringDrafts?: Map<string, string>;
  steeringStatus?: Map<string, SteeringSubmitStatus>;
  dark?: boolean;
  notificationsEnabled?: boolean;
  onToggleNotifications?: () => void;
  onOpenPalette?: () => void;
  providerRevision?: number;
  onOpenProviders?: (providerId?: string) => void;
  onRegisterPaletteActions?: (contribution: WorkspacePaletteContribution | null) => void;
  linkedThreads: Array<{ id: string; title: string; archived: number; responding: boolean }>;
  projectStudies?: StudyOverviewItem[];
  onCreateStudy?: () => void;
  onSetupProject?: () => void;
  onSelectThread: (threadId: string) => void;
  onNewStudyThread: (studyId: string) => void;
}

export type PreferenceScope = 'project' | 'user';
export interface PreferenceRecord {
  id: string;
  scope: PreferenceScope;
  key: string;
  text: string;
  source?: string;
  updated_at: string;
  revision: string;
}
export interface PreferenceAccess {
  list(scope: PreferenceScope, query: string, offset: number): Promise<{ records: PreferenceRecord[]; total: number }>;
  save(input: { scope: PreferenceScope; key: string; text: string; revision: string | null }): Promise<void>;
  forget(record: PreferenceRecord): Promise<void>;
}

export interface PendingChatEditReview {
  review_id: string;
  event_seq?: number;
  project_id: string;
  thread_id: string | null;
  study_id: string | null;
  client_id: string | null;
  turn_id: string;
  mode: 'plan' | 'act';
  operation: 'edit' | 'write' | 'move' | 'rename' | 'delete';
  paths: string[];
  expires_at: string;
}

export interface ChatEditReviewResolvedPayload {
  review_id: string;
  event_seq?: number;
  project_id?: string;
  thread_id?: string | null;
  study_id?: string | null;
  client_id?: string | null;
  turn_id?: string;
  outcome: 'allowed' | 'denied' | 'cancelled' | 'expired';
}

export interface ChatWorkflowPresetItem {
  id: 'define' | 'onboard' | 'experiment' | 'review' | 'resume';
  label: string;
  description: string;
  recommended_mode: 'discuss' | 'plan';
}

export interface ChatProfilePresetItem {
  id: 'researcher' | 'perf-optimizer' | 'data-curator';
  label: string;
  description: string;
}

export interface ChatPresetsResponse {
  workflows: ChatWorkflowPresetItem[];
  profiles: ChatProfilePresetItem[];
}

export interface ChatTurnSendOptions {
  recall?: RecallBinding;
}

export interface ChatPanelProps {
  temporaryChat?: boolean;
  memory?: PreferenceAccess;
  research?: ResearchAccess;
  researchStudyId?: string;
  onOpenProviders?: (providerId?: string) => void;
  pendingEditReviews?: PendingChatEditReview[];
  onDecideEditReview?: (review: PendingChatEditReview, decision: 'allow' | 'deny') => Promise<void>;
  editScope?: { projectRoot: string | null; study: string; mutable: string[]; immutable: string[] };
  renderLaunch?: (runId: string) => import('react').ReactNode;
  onProposeRun?: (proposal: ChatProposal) => Promise<void>;
  studyPreview?: {
    title: string;
    baseline?: RunListItem;
    recommended?: RunListItem;
    inspect: (id: string) => void;
  };
  onboarding?: boolean;
  workspace?: boolean;
  archived?: boolean;
  checkConnection?: (provider?: string) => Promise<{
    ok?: boolean;
    state?: string;
    detail: string;
    action?: string | null;
    sign_in_command?: string | null;
    config?: AgentSessionConfig | null;
    provider?: ProviderSummary | null;
  }>;
  onVerifyProvider?: (providerId: string) => Promise<{
    ok: boolean;
    detail: string;
    action?: string | null;
    config?: AgentSessionConfig | null;
    provider?: ProviderSummary | null;
  } | null>;
  providers?: ProviderSummary[];
  defaultProvider?: string;
  provider?: string;
  onProviderChange?: (provider: string) => void;
  agentConfig?: AgentSessionConfig | null;
  agentConfigLoading?: boolean;
  onRefreshModels?: () => void;
  model?: string;
  effort?: string;
  onModelChange?: (model: string) => void;
  onEffortChange?: (effort: string) => void;
  onAgentConfigUpdate?: (config: AgentSessionConfig | null, providerId?: string) => void;
  acpMode: 'antigravity' | 'mock';
  acpDetail: string;
  available?: boolean;
  turnId?: string | null;
  mode: AgentMode;
  onModeChange: (mode: AgentMode) => void;
  messages: ChatMessage[];
  liveEvents: AgentTurnEvent[];
  draft: string;
  onDraftChange: (text: string) => void;
  busy: boolean;
  onSend: (prompt: string, attachments?: ChatAttachmentInput[], options?: ChatTurnSendOptions) => Promise<void | boolean | 'recall_changed'>;
  onCancel?: () => Promise<void>;
}
