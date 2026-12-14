export interface ErrorSliceEntry {
  slice: string;
  metric: string;
  value: number;
  count: number;
  worst_examples?: string[];
}

export interface ErrorSlicesSummary {
  schema_version: 1;
  slices: ErrorSliceEntry[];
  worst_slices: ErrorSliceEntry[];
  source_path: string;
}

export type WatchdogTriggerCode =
  | 'nan_inf'
  | 'cuda_oom'
  | 'gpu_cpu_idle'
  | 'wall_time'
  | 'divergence'
  | 'flatline'
  | 'study_wall_time'
  | 'baseline_pruned';

export interface WatchdogTrigger {
  tier: 1 | 2;
  code: WatchdogTriggerCode;
  reason: string;
  triggered_at: string;
  evidence?: Record<string, unknown>;
}

export interface TelemetrySummary {
  samples: number;
  peak_vram_mib: number | null;
  total_vram_mib: number | null;
  mean_gpu_util_pct: number | null;
  last_gpu_util_pct: number | null;
  steps_per_sec: number | null;
  wall_time_sec: number | null;
  captured_at: string;
}

export interface RunDiagnostics {
  schema_version: 1;
  run_id: string;
  generated_at: string;
  loss_metric: string | null;
  loss_slope_overall: number | null;
  loss_slope_early: number | null;
  loss_slope_late: number | null;
  primary_metric?: string | null;
  primary_metric_slope_overall?: number | null;
  primary_metric_slope_early?: number | null;
  primary_metric_slope_late?: number | null;
  train_val_gap: number | null;
  train_val_relative_gap?: number | null;
  total_steps: number;
  steps_per_sec: number | null;
  wall_time_sec: number | null;
  peak_vram_mib: number | null;
  mean_gpu_util_pct: number | null;
  watchdog_trigger: WatchdogTrigger | null;
  error_slices?: ErrorSlicesSummary | null;
  flags: string[];
}
