export {
  artifactLimits,
  type ArtifactCapture,
  type CapturedFile,
  type CaptureManifest,
  type CheckpointRef,
  type Comparison,
  type ComparisonCompatibility,
  type ComparisonValue,
  type DiffStats,
  type ErrorSliceEntry,
  type ErrorSlicesSummary,
  type EvalPeek,
  type EvidenceRef,
  type ImportSource,
  type IngestionStatus,
  type JobKind,
  type JobStatus,
  type MetricPoint,
  type MetricsDocument,
  type OptimizationDirection,
  type Project,
  type Protocol,
  type Provenance,
  type RunDiagnostics,
  type RunKind,
  type RunRecord,
  type RunSpec,
  type RunStatus,
  type RunSummaryMetrics,
  type SplitRole,
  type StudyMode,
  type StudyRecord,
  type StudyStatus,
  type TelemetrySummary,
  type WatchdogTrigger,
  type WatchdogTriggerCode,
} from '@mlstack/contracts';

import type {
  EvidenceRef,
  JobStatus,
  Protocol,
  RunRecord,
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
  command_template: string[];
  eval_command_template?: string[];
  metric?: string;
  direction?: 'maximize' | 'minimize';
  protocol?: Protocol;
  immutable_paths: string[];
  mutable_paths: string[];
  immutable_digest: string;
  allowed_output_paths?: string[];
  symlink_caches?: Record<string, string>;
  max_runs: number;
  max_wall_time_sec: number;
  max_total_wall_time_sec: number;
  promote_after_seeds?: number;
  promote_require_ci?: boolean;
  keep_top_k?: number;
  auto_prune?: boolean;
  auto_promote?: boolean;
  warn_eval_peeks?: number;
  max_concurrent_runs?: number;
  sandbox?: SandboxConfig;
  sinks?: string[];
  watchdogs?: WatchdogConfig;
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
  config?: AutonomousStudyConfig | null;
  pending_unlock?: UnlockProposal | null;
}

export interface Run extends RunRecord {
  approval_digest: string | null;
  approved_at: string | null;
  worktree_branch?: string | null;
  worktree_path?: string | null;
  mlflow: { uri: string; run_id: string } | null;
  mlflow_error: string | null;
  sink_status?: Record<string, { status: 'pending' | 'synced' | 'error'; updated_at: string; error?: string | null }>;
}

export interface ProcessIdentity {
  pid: number;
  start: string;
  boot: string;
}

export interface Job {
  id: string;
  run_id: string;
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
