export type AgentMode = 'discuss' | 'plan' | 'act';

export type AutoModeState = 'idle' | 'running' | 'paused' | 'stopping' | 'stopped';

export interface HealthResponse {
  ok: boolean;
  project: string;
  acp_mode: 'antigravity' | 'mock';
  acp_detail: string;
  acp_available: boolean;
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

export interface LiveAutoModeStatus {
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
    metric?: string;
    direction?: 'maximize' | 'minimize';
    immutable_paths: string[];
    mutable_paths: string[];
    max_runs: number;
    max_wall_time_sec: number;
    max_total_wall_time_sec: number;
    max_concurrent_runs?: number;
    approved_at: string | null;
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
  device_ids?: string[];
  lease?: { owner: string; expires_at: string } | null;
  telemetry?: {
    gpu_util_pct?: number | null;
    gpu_mem_mb?: number | null;
    gpu_mem_total_mb?: number | null;
    cpu_pct?: number | null;
    rss_mb?: number | null;
    elapsed_sec?: number | null;
  } | null;
  watchdog_trigger?: {
    rule: string;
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
  direction: 'maximize' | 'minimize';
  value: number | null;
  parent_run_id: string | null;
  worktree_branch?: string | null;
  diagnostics_flags?: string[];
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
    study_id: string;
    metric: string;
    direction: 'maximize' | 'minimize';
    current_epoch: number;
    epochs: ReportEpochSeries[];
    runs: Array<{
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

export interface RunDiffResponse {
  run_id: string;
  parent_run_id: string | null;
  worktree_branch: string | null;
  diff_stats: { files_changed: number; lines_added: number; lines_removed: number } | null;
  mutable_diff: string | null;
  patch: string | null;
}

export interface DecisionReportResponse {
  report: {
    study_id: string;
    title: string;
    status: string;
    protocol_epoch: number;
    runs_total: number;
    runs_completed: number;
    runs_failed: number;
    runs_cancelled: number;
    baseline_run: { id: string; name: string; metric: string; direction: string; value: number; provenance: string } | null;
    recommended_run: {
      id: string;
      name: string;
      metric: string;
      direction: string;
      value: number;
      provenance: string;
      delta_vs_baseline: number | null;
    } | null;
    comparison: {
      compatibility: string;
      delta: number | null;
      probability_of_improvement?: number | null;
      paired_permutation_p_value?: number | null;
    } | null;
    review_patch_path: string | null;
    diff_stats: { files_changed: number; lines_added: number; lines_removed: number } | null;
    caveats: string[];
    apply_command: string | null;
    markdown: string;
  };
  patch: string | null;
}

export interface RunLogsResponse {
  run_id: string;
  status?: string;
  stdout: { text: string };
  stderr: { text: string };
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

export interface ChatMessage {
  evidence?: string[];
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
  adapter: string;
  acp_mode: 'antigravity' | 'mock';
  mode: AgentMode;
  study_id: string | null;
  client_id?: string | null;
  turn_id?: string;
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
