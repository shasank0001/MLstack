import type {
  CheckpointRef,
  EvidenceRef,
  JobKind,
  JobStatus,
  Protocol,
  RunRecord,
  StartupCheckSpec,
  StudyParameterSchema,
  StudyRecord,
  TelemetrySummary,
  WatchdogTrigger,
} from '@mlstack/contracts';

export interface WatchdogConfig {
  heartbeat_interval_ms?: number;       // 2000-5000ms default 2500ms
  startup_grace_sec?: number;           // default 60s before GPU/CPU idle checks
  idle_window_sec?: number;             // default 180s (180-300s) sustained idle window
  nan_inf_enabled?: boolean;            // default true
  oom_enabled?: boolean;                // default true
  divergence_enabled?: boolean;         // default true
  flatline_steps?: number;              // default 12 consecutive flat steps
  enable_baseline_pruning?: boolean;    // opt-in 25% baseline pruning (default false)
  prune_after_fraction?: number;        // default 0.25
  prune_margin_fraction?: number;       // default 0.25
  baseline_prune_align?: 'step' | 'wall_time'; // default 'step'
  asha_rungs?: number[];                // opt-in wall-time budget fractions e.g. [0.25, 0.5]
}

export interface SandboxConfig {
  mode?: 'auto' | 'required' | 'off';   // default 'auto' for autonomous studies
  allow_network?: boolean;              // default false (--unshare-net)
  memory_max?: string;                  // e.g. '16G' (systemd-run cgroups v2)
  cpu_quota?: string;                   // e.g. '800%'
  tasks_max?: number;                   // default 512
}

export interface SandboxExecutionInfo {
  requested_mode: 'auto' | 'required' | 'off';
  effective_mode: 'bwrap+systemd' | 'bwrap' | 'systemd' | 'none';
  network_isolated: boolean;
  cgroups_applied: boolean;
  fallback_reason?: string | null;
}

export interface AutonomousStudyConfig {
  objective?: import('@mlstack/contracts').StudyObjective;
  command_template: string[];
  eval_command_template?: string[];
  metric?: string;
  direction?: 'maximize' | 'minimize';
  protocol?: Protocol;
  split_digest?: string;
  split_role?: 'validation';
  immutable_paths: string[];
  mutable_paths: string[];
  immutable_digest: string;
  allowed_output_paths?: string[];
  symlink_caches?: Record<string, string>;
  max_runs: number;
  max_wall_time_sec: number;
  max_total_wall_time_sec: number;
  /** Optional bounded wall-clock elapsed deadline in seconds from first autonomous start/launch (never reset across restarts). */
  max_elapsed_sec?: number;
  /** Optional explicit paired confirmation seed list (distinct integers, e.g. [201, 202, 203, 204, 205]). */
  confirmation_seeds?: number[];
  promote_after_seeds?: number;
  promote_require_ci?: boolean;
  allow_budget_mismatch?: boolean;
  keep_top_k?: number;
  auto_prune?: boolean;
  auto_promote?: boolean;
  warn_eval_peeks?: number;
  max_concurrent_runs?: number;
  sandbox?: SandboxConfig;
  sinks?: string[];
  watchdogs?: WatchdogConfig;
  parameter_schema?: StudyParameterSchema;
  startup_check_command_template?: string[];
  startup_check?: StartupCheckSpec;
  proposal_enforcement?: 'observe' | 'enforce';
  /** Optional bounded grant duration in seconds from approval time. */
  grant_ttl_sec?: number;
  /** Optional explicit ISO-8601 expiry timestamp declared in the contract. */
  expires_at?: string | null;
  /** Number of launches reserved exclusively for `purpose: "confirmation"` runs. */
  reserved_confirmations?: number;
  /** Explicit allowlist of external provider tools (empty/omitted = disabled). */
  allowed_tools?: string[];
  /** Explicit allowlist of GPU/device IDs permitted for this study (e.g. ["0"]). */
  allowed_device_ids?: string[];
  /** Persisted Engine-managed external grant identifier (never accepted on creation input). */
  grant_id?: string | null;
  /** Persisted effective ISO-8601 expiry timestamp computed at approval time. */
  grant_expires_at?: string | null;
  /** Persisted ISO-8601 revocation timestamp when future dispatch was explicitly revoked. */
  grant_revoked_at?: string | null;
  /** Persisted human-readable revocation reason. */
  grant_revoked_reason?: string | null;
  approved_at: string | null;
  approval_digest: string | null;
}

export interface UnlockProposal {
  id: string;
  patch_path: string;
  patch_sha256: string;
  reason: string;
  proposed_at: string;
  proposed_by: string;
}

export interface Study extends StudyRecord {
  finalists?: { version: 1; frozen_at: string; protocol_epoch: number; runs: Array<{
    run_id: string; source_digest: string; seed: number | null; parameters: unknown; checkpoints: import('@mlstack/contracts').CheckpointRef[];
  }> };
  /** Frozen when the contract is attached. Changing the parent cannot refund a run. */
  budget_exempt_baseline_id?: string | null;
  /** Durable ISO timestamp when the study's elapsed wall-clock timer started (never reset across restarts). */
  elapsed_started_at?: string | null;
  /** Durable ISO timestamp when the study's elapsed wall-clock deadline expires (never reset across restarts). */
  elapsed_deadline_at?: string | null;
  config?: AutonomousStudyConfig | null;
  pending_unlock?: UnlockProposal | null;
}

export interface Run extends RunRecord {
  final_evaluation?: { source_digest: string; checkpoint_sha256: string | null; frozen_at: string };
  attempt_id?: string;
  dispatch_id?: string;
  approval_transition_id?: string | null;
  approval_digest: string | null;
  approved_at: string | null;
  worktree_branch?: string | null;
  worktree_path?: string | null;
  mlflow: { uri: string; run_id: string } | null;
  mlflow_error: string | null;
  sink_status?: Record<string, {
    status: 'pending' | 'synced' | 'error';
    updated_at: string;
    error?: string | null;
    attempt_id?: string;
    deadline_at?: string;
    metrics_sha256?: string | null;
    capture_sha256?: string | null;
  }>;
}

export interface ProcessIdentity {
  pid: number;
  start: string;
  boot: string;
}

export type FinalizationPhaseStatus = 'pending' | 'in_progress' | 'completed' | 'skipped' | 'failed' | 'ambiguous';

export interface JobFinalizationState {
  skip_ingest: boolean;
  owner?: ProcessIdentity | null;
  completed_at?: string | null;
  recovered_at?: string | null;
  ingest?: FinalizationPhaseStatus;
  ingest_error?: string | null;
  diagnostics?: FinalizationPhaseStatus;
  diagnostics_error?: string | null;
  auto_promote?: FinalizationPhaseStatus;
  auto_promote_error?: string | null;
  auto_prune?: FinalizationPhaseStatus;
  auto_prune_error?: string | null;
  wakeup?: FinalizationPhaseStatus;
  wakeup_error?: string | null;
  sinks?: FinalizationPhaseStatus;
  sinks_error?: string | null;
}

export interface Job {
  queued_digest?: string;
  id: string;
  run_id: string;
  job_kind?: JobKind;
  checkpoint_ref?: CheckpointRef | null;
  status: JobStatus;
  worker: ProcessIdentity | null;
  child: ProcessIdentity | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  heartbeat_at: string | null;
  exit_code: number | null;
  signal: string | null;
  reason: string | null;
  cancel_requested: boolean;
  telemetry?: TelemetrySummary | null;
  telemetry_error?: string;
  final_wall_time_sec?: number;
  finalization?: JobFinalizationState | null;
  watchdog_trigger?: WatchdogTrigger | null;
  backend?: 'local' | 'ssh';
  node_id?: string | null;
  device_ids?: string[] | null;
  sandbox?: SandboxExecutionInfo | null;
  lease?: { owner: string; expires_at: string } | null;
}

export type MemoryKind = 'context' | 'observation' | 'hypothesis' | 'finding' | 'decision' | 'correction' | 'question';

/** Legacy v0.5 record shape retained solely for one-time state.sqlite -> research/legacy export. */
export interface Memory {
  id: string;
  kind: MemoryKind;
  claim: string;
  run_ids: string[];
  limitations: string;
  author: string;
  evidence?: EvidenceRef[];
  status: 'current' | 'tentative' | 'superseded';
  superseded_by: string | null;
  created_at: string;
}
