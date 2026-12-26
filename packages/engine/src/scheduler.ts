import { execFileSync } from 'node:child_process';
import { alive } from './process.js';
import type { Store } from './store.js';
import type { AutonomousStudyConfig, Job, Run, Study } from './types.js';

export const DEFAULT_SLOT_LEASE_TTL_MS = 60_000;

export interface StudyConcurrencyInfo {
  configured_max_concurrent_runs: number;
  effective_max_concurrent_runs: number;
  mode: 'gpu' | 'cpu';
  available_device_ids: string[];
  note: string | null;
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

export interface SlotAllocationResult {
  device_ids: string[];
  lease: { owner: string; expires_at: string };
}

function parseDeviceList(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const lower = trimmed.toLowerCase();
  if (lower === 'none' || lower === '-1') return [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const part of trimmed.split(',')) {
    const clean = part.trim();
    if (!clean || clean === '-1' || clean.toLowerCase() === 'none') continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      unique.push(clean);
    }
  }
  return unique;
}

/**
 * Detect locally available GPU device IDs with deterministic test override support:
 * 1. `MLSTACK_GPU_IDS` (explicit override; empty string or "none" forces CPU-only mode)
 * 2. `CUDA_VISIBLE_DEVICES` (when non-empty and not "none"/"-1")
 * 3. `nvidia-smi --query-gpu=index --format=csv,noheader` probe
 * 4. Empty array `[]` for CPU-only hosts.
 */
export function detectAvailableGpuIds(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.MLSTACK_GPU_IDS !== undefined) {
    return parseDeviceList(env.MLSTACK_GPU_IDS);
  }
  if (env.CUDA_VISIBLE_DEVICES !== undefined) {
    const parsed = parseDeviceList(env.CUDA_VISIBLE_DEVICES);
    if (parsed.length > 0) return parsed;
    const lower = env.CUDA_VISIBLE_DEVICES.trim().toLowerCase();
    if (lower === 'none' || lower === '-1') return [];
  }
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=index', '--format=csv,noheader'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const ids = out
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);
    return [...new Set(ids)];
  } catch {
    return [];
  }
}

/**
 * Resolve effective slot concurrency for a study based on `max_concurrent_runs`
 * and detected local GPU/CPU capacity.
 * - On GPU hosts: effective capacity is `min(configured, available_gpus.length)`.
 * - On CPU-only hosts: allows up to `configured` CPU slots (`device_ids: []`).
 */
export function resolveStudyConcurrency(
  config: AutonomousStudyConfig | null | undefined,
  options: { availableGpuIds?: string[]; env?: NodeJS.ProcessEnv } = {},
): StudyConcurrencyInfo {
  const configured =
    typeof config?.max_concurrent_runs === 'number' &&
    Number.isInteger(config.max_concurrent_runs) &&
    config.max_concurrent_runs >= 1
      ? config.max_concurrent_runs
      : 1;
  const detectedGpus = options.availableGpuIds ?? detectAvailableGpuIds(options.env);
  const allowedFilter =
    Array.isArray(config?.allowed_device_ids) && config.allowed_device_ids.length > 0
      ? new Set(config.allowed_device_ids)
      : null;
  const availableGpus = allowedFilter
    ? detectedGpus.filter(dev => allowedFilter.has(dev))
    : detectedGpus;
  if (allowedFilter && availableGpus.length === 0) {
    return {
      configured_max_concurrent_runs: configured,
      effective_max_concurrent_runs: 0,
      mode: 'gpu',
      available_device_ids: [],
      note:
        detectedGpus.length === 0
          ? `Configured allowed_device_ids=[${[...allowedFilter].join(', ')}], but no GPUs were detected on this host.`
          : `Configured allowed_device_ids=[${[...allowedFilter].join(', ')}] matched none of the detected GPU(s) ([${detectedGpus.join(', ')}]).`,
    };
  }
  if (availableGpus.length > 0) {
    const effective = Math.min(configured, availableGpus.length);
    const note =
      configured > availableGpus.length
        ? `Configured max_concurrent_runs=${configured} exceeds ${availableGpus.length} available GPU(s); effective_max_concurrent_runs=${effective}.`
        : null;
    return {
      configured_max_concurrent_runs: configured,
      effective_max_concurrent_runs: effective,
      mode: 'gpu',
      available_device_ids: [...availableGpus],
      note,
    };
  }
  return {
    configured_max_concurrent_runs: configured,
    effective_max_concurrent_runs: configured,
    mode: 'cpu',
    available_device_ids: [],
    note: null,
  };
}

/** Returns true if a job is currently occupying an execution slot. */
export function isJobHoldingLease(job: Job, nowMs = Date.now()): boolean {
  if (!['queued', 'starting', 'running'].includes(job.status)) return false;
  // If a worker identity has already been recorded and is verified dead, release slot immediately.
  if (job.worker && !alive(job.worker)) return false;
  if (job.lease?.expires_at) {
    const expMs = Date.parse(job.lease.expires_at);
    if (Number.isFinite(expMs) && expMs > nowMs) return true;
    // Lease expired: still treat as holding slot only if the worker process is verified alive.
    return Boolean(job.worker && alive(job.worker));
  }
  // Legacy job without explicit lease: newly queued or verified live worker.
  if (job.status === 'queued') {
    const createdMs = Date.parse(job.created_at);
    if (Number.isFinite(createdMs) && nowMs - createdMs < 15_000) return true;
  }
  return Boolean(job.worker && alive(job.worker));
}

/**
 * Inspect live execution slot occupancy across the project (global GPU leases)
 * and for a specific study (effective concurrency cap).
 */
export function getSlotPoolStatus(
  store: Store,
  studyId?: string,
  options: { availableGpuIds?: string[]; env?: NodeJS.ProcessEnv; nowMs?: number } = {},
): SlotPoolStatus {
  const nowMs = options.nowMs ?? Date.now();
  const study = studyId ? store.study(studyId) : null;
  const concurrency = resolveStudyConcurrency(study?.config ?? null, options);

  const allJobs = store.list<Job>('jobs');
  const activeJobs = allJobs.filter(job => isJobHoldingLease(job, nowMs));

  const leasedSet = new Set<string>();
  for (const job of activeJobs) {
    for (const dev of job.device_ids ?? []) {
      leasedSet.add(dev);
    }
  }

  let scopedActiveJobs = activeJobs;
  if (studyId) {
    const runStudyMap = new Map<string, string>();
    for (const run of store.list<Run>('runs')) {
      runStudyMap.set(run.id, run.study_id);
    }
    scopedActiveJobs = activeJobs.filter(job => runStudyMap.get(job.run_id) === studyId);
  }

  const leasedDeviceIds = [...leasedSet];
  const freeDeviceIds = concurrency.available_device_ids.filter(id => !leasedSet.has(id));
  const studyCapRemaining = Math.max(0, concurrency.effective_max_concurrent_runs - scopedActiveJobs.length);
  const freeSlots =
    concurrency.mode === 'gpu'
      ? Math.min(freeDeviceIds.length, studyCapRemaining)
      : studyCapRemaining;

  return {
    mode: concurrency.mode,
    configured_max_concurrent_runs: concurrency.configured_max_concurrent_runs,
    effective_max_concurrent_runs: concurrency.effective_max_concurrent_runs,
    available_device_ids: concurrency.available_device_ids,
    leased_device_ids: leasedDeviceIds,
    free_device_ids: freeDeviceIds,
    active_job_ids: scopedActiveJobs.map(j => j.id),
    active_run_ids: scopedActiveJobs.map(j => j.run_id),
    free_slots: freeSlots,
  };
}

/**
 * Atomically allocate a free GPU or CPU slot and lease for a run.
 * Caller should invoke inside `store.transaction(...)` (SQLite `BEGIN IMMEDIATE`).
 */
export function allocateSlotForRun(
  store: Store,
  study: Study,
  options: {
    requestedDeviceIds?: string[];
    leaseOwner?: string;
    leaseTtlMs?: number;
    availableGpuIds?: string[];
    env?: NodeJS.ProcessEnv;
    nowMs?: number;
  } = {},
): SlotAllocationResult {
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = Math.max(5_000, options.leaseTtlMs ?? DEFAULT_SLOT_LEASE_TTL_MS);
  const owner = options.leaseOwner ?? `pid:${process.pid}`;
  const expiresAt = new Date(nowMs + ttlMs).toISOString();
  const pool = getSlotPoolStatus(store, study.id, options);

  if (options.requestedDeviceIds !== undefined) {
    const requested = [...new Set(options.requestedDeviceIds.map(d => d.trim()).filter(Boolean))];
    if (
      Array.isArray(study.config?.allowed_device_ids) &&
      study.config.allowed_device_ids.length > 0 &&
      requested.length > 0
    ) {
      const allowedSet = new Set(study.config.allowed_device_ids);
      const disallowed = requested.find(dev => !allowedSet.has(dev));
      if (disallowed !== undefined) {
        throw new Error(
          `Requested GPU device ${disallowed} is outside approved study allowed_device_ids ([${study.config.allowed_device_ids.join(',')}])`,
        );
      }
    }
    if (study.mode === 'autonomous' && pool.free_slots <= 0) {
      throw new Error(
        `No free execution slot available for study ${study.id} ` +
        `(active=${pool.active_job_ids.length}/${pool.effective_max_concurrent_runs}, mode=${pool.mode})`,
      );
    }
    if (pool.mode === 'gpu' && requested.length > 0) {
      const availableSet = new Set(pool.available_device_ids);
      const unknown = requested.find(id => !availableSet.has(id));
      if (unknown !== undefined) {
        throw new Error(`Requested GPU device ${unknown} is not in available_device_ids ([${pool.available_device_ids.join(',')}])`);
      }
      const leased = new Set(pool.leased_device_ids);
      const conflict = requested.find(id => leased.has(id));
      if (conflict !== undefined) {
        throw new Error(`Requested GPU device ${conflict} is already leased by an active job`);
      }
    }
    return { device_ids: requested, lease: { owner, expires_at: expiresAt } };
  }

  if (study.mode === 'autonomous') {
    if (pool.free_slots <= 0) {
      throw new Error(
        `No free execution slot available for study ${study.id} ` +
        `(active=${pool.active_job_ids.length}/${pool.effective_max_concurrent_runs}, mode=${pool.mode})`,
      );
    }
    if (pool.mode === 'gpu') {
      const chosen = pool.free_device_ids[0];
      if (!chosen) {
        throw new Error(`No free GPU device available for study ${study.id} (leased=[${pool.leased_device_ids.join(',')}])`);
      }
      return { device_ids: [chosen], lease: { owner, expires_at: expiresAt } };
    }
    return { device_ids: [], lease: { owner, expires_at: expiresAt } };
  }

  // Interactive mode: opportunistically assign a free GPU when present without blocking parallel interactive runs.
  if (pool.mode === 'gpu') {
    const chosen = pool.free_device_ids[0];
    if (chosen) {
      return { device_ids: [chosen], lease: { owner, expires_at: expiresAt } };
    }
    return { device_ids: pool.available_device_ids, lease: { owner, expires_at: expiresAt } };
  }
  return { device_ids: [], lease: { owner, expires_at: expiresAt } };
}

/** Compute a renewed lease record for an active worker heartbeat. */
export function createRenewedLease(
  existing: Job['lease'] | null | undefined,
  ownerFallback: string,
  leaseTtlMs = DEFAULT_SLOT_LEASE_TTL_MS,
  nowMs = Date.now(),
): { owner: string; expires_at: string } {
  return {
    owner: existing?.owner ?? ownerFallback,
    expires_at: new Date(nowMs + Math.max(5_000, leaseTtlMs)).toISOString(),
  };
}
