import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import type { MetricPoint, TelemetrySummary } from '@mlstack/contracts';
import { now } from './store.js';
import { readProcessStat } from './process.js';

const execFileAsync = promisify(execFile);

export interface GpuSample {
  gpu_util_pct: number;
  vram_used_mib: number;
  vram_total_mib: number;
  /** When per-PID compute app query succeeds, indicates whether the managed process group owns a GPU context. */
  process_on_gpu?: boolean;
}

function parseVisibleDeviceIndices(envValue?: string): Set<number> | null {
  if (!envValue || !envValue.trim()) return null;
  const parts = envValue.split(',').map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const indices = new Set<number>();
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null; // UUIDs or MIG IDs: fall back to all GPUs.
    indices.add(Number(p));
  }
  return indices;
}

export function parseGpuCsv(out: string, visibleDevicesEnv?: string): GpuSample | null {
  const trimmed = out.trim();
  if (!trimmed) return null;
  const visible = parseVisibleDeviceIndices(visibleDevicesEnv);
  const lines = trimmed.split('\n').filter(Boolean);
  let maxUtil = 0;
  let totalUsed = 0;
  let totalCap = 0;
  let matched = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    if (visible && !visible.has(idx)) continue;
    const [u, used, cap] = lines[idx]!.split(',').map(s => Number(s.trim()));
    if (Number.isFinite(u)) maxUtil = Math.max(maxUtil, u!);
    if (Number.isFinite(used)) totalUsed += used!;
    if (Number.isFinite(cap)) totalCap += cap!;
    matched += 1;
  }
  if (matched === 0) return null;
  return { gpu_util_pct: maxUtil, vram_used_mib: totalUsed, vram_total_mib: totalCap };
}

/** Collect all live PIDs belonging to a root PID's process group or descendant tree (handles setsid/DDP launchers). */
export function collectProcessTreePids(rootPid: number): number[] {
  const result = new Set<number>([rootPid]);
  try {
    const entries: { pid: number; ppid: number; pgrp: number }[] = [];
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const pid = Number(name);
        const { state, parent: ppid, group: pgrp } = readProcessStat(pid);
        if (state === 'Z') continue;
        if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isInteger(pgrp)) {
          entries.push({ pid, ppid, pgrp });
        }
      } catch { /* Process exited during scan. */ }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const e of entries) {
        if (!result.has(e.pid) && (e.pgrp === rootPid || result.has(e.ppid))) {
          result.add(e.pid);
          changed = true;
        }
      }
    }
  } catch { /* Fall back to rootPid only. */ }
  return [...result];
}

/** Non-blocking GPU telemetry sampler with optional per-process-tree compute-app ownership check. */
export async function sampleGpuTelemetryAsync(
  timeoutMs = 800,
  groupPids?: number[],
  visibleDevicesEnv = process.env.CUDA_VISIBLE_DEVICES,
): Promise<GpuSample | null> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'],
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 },
    );
    const sample = parseGpuCsv(stdout, visibleDevicesEnv);
    if (!sample) return null;
    if (groupPids && groupPids.length > 0) {
      try {
        const pidSet = new Set<number>(groupPids);
        for (const root of groupPids) {
          for (const p of collectProcessTreePids(root)) pidSet.add(p);
        }
        const { stdout: appsOut } = await execFileAsync(
          'nvidia-smi',
          ['--query-compute-apps=pid', '--format=csv,noheader,nounits'],
          { encoding: 'utf8', timeout: Math.min(timeoutMs, 500), maxBuffer: 16 * 1024 },
        );
        const activePids = appsOut.trim().split('\n').map(s => Number(s.trim())).filter(Number.isInteger);
        sample.process_on_gpu = activePids.some(p => pidSet.has(p));
      } catch { /* Compute-apps query is optional across drivers. */ }
    }
    return sample;
  } catch {
    return null;
  }
}

/** Read process utime + stime + cutime + cstime ticks from /proc/<pid>/stat. */
export function readProcessCpuTicks(pid: number): number | null {
  try {
    const { userTicks, systemTicks, childUserTicks, childSystemTicks } = readProcessStat(pid);
    if (!Number.isFinite(userTicks) || !Number.isFinite(systemTicks)) return null;
    return userTicks + systemTicks +
      (Number.isFinite(childUserTicks) ? childUserTicks : 0) +
      (Number.isFinite(childSystemTicks) ? childSystemTicks : 0);
  } catch {
    return null;
  }
}

/** Aggregate utime + stime + reaped-child ticks across an entire managed process group and descendant tree (handles uv/torchrun/DDP). */
export function readProcessGroupCpuTicks(groupPid: number): number | null {
  try {
    const pids = collectProcessTreePids(groupPid);
    let total = 0;
    let found = 0;
    for (const pid of pids) {
      const ticks = readProcessCpuTicks(pid);
      if (ticks !== null) {
        total += ticks;
        found += 1;
      }
    }
    return found > 0 ? total : readProcessCpuTicks(groupPid);
  } catch {
    return readProcessCpuTicks(groupPid);
  }
}

export function readOutputBytes(paths: string[]): number {
  let total = 0;
  for (const p of paths) {
    try {
      if (existsSync(p)) total += statSync(p).size;
    } catch { /* Ignore transient file errors. */ }
  }
  return total;
}

/**
 * Compute step throughput from a single coherent metric series so mixed epoch-indexed (e.g. val_loss)
 * and step-indexed (e.g. train_loss) metrics never corrupt `steps_per_sec`.
 */
export function computeStepsPerSec(
  points: MetricPoint[],
  fallbackWallSec: number | null,
  preferredMetric?: string,
): number | null {
  if (points.length < 2) return null;
  const byName = new Map<string, MetricPoint[]>();
  for (const p of points) {
    const arr = byName.get(p.name) ?? [];
    arr.push(p);
    byName.set(p.name, arr);
  }

  // Pick the metric series with the largest step span (preferring train_* or preferredMetric on ties).
  let bestSeries: MetricPoint[] | null = null;
  let bestSpan = 0;
  let bestPriority = -1;
  for (const [name, series] of byName.entries()) {
    if (series.length < 2) continue;
    const sorted = [...series].sort((a, b) => a.step - b.step);
    const span = sorted.at(-1)!.step - sorted[0]!.step;
    if (span <= 0) continue;
    const priority = name.startsWith('train_') ? 2 : name === preferredMetric ? 1 : 0;
    if (span > bestSpan || (span === bestSpan && priority > bestPriority)) {
      bestSpan = span;
      bestPriority = priority;
      bestSeries = sorted;
    }
  }
  if (!bestSeries || bestSpan <= 0) return null;

  const first = bestSeries[0]!;
  const last = bestSeries.at(-1)!;
  if (first.timestamp !== undefined && last.timestamp !== undefined && last.timestamp > first.timestamp) {
    const sec = (last.timestamp - first.timestamp) / 1000;
    return sec > 0 ? Math.round((bestSpan / sec) * 1000) / 1000 : null;
  }
  if (fallbackWallSec && fallbackWallSec > 0) {
    return Math.round((bestSpan / fallbackWallSec) * 1000) / 1000;
  }
  return null;
}

export class TelemetryCollector {
  private samples = 0;
  private utilSum = 0;
  private peakVram: number | null = null;
  private totalVram: number | null = null;
  private lastUtil: number | null = null;

  record(sample: GpuSample | null): void {
    if (!sample) return;
    this.samples += 1;
    this.utilSum += sample.gpu_util_pct;
    this.lastUtil = sample.gpu_util_pct;
    this.peakVram = this.peakVram === null ? sample.vram_used_mib : Math.max(this.peakVram, sample.vram_used_mib);
    this.totalVram = sample.vram_total_mib;
  }

  summary(points: MetricPoint[], wallTimeSec: number): TelemetrySummary {
    return {
      samples: this.samples,
      peak_vram_mib: this.peakVram,
      total_vram_mib: this.totalVram,
      mean_gpu_util_pct: this.samples > 0 ? Math.round((this.utilSum / this.samples) * 10) / 10 : null,
      last_gpu_util_pct: this.lastUtil,
      steps_per_sec: computeStepsPerSec(points, wallTimeSec),
      wall_time_sec: Math.round(wallTimeSec * 100) / 100,
      captured_at: now(),
    };
  }
}
