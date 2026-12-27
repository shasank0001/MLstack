import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { alive, readProcessStat } from './process.js';
import type { Store } from './store.js';
import type { AutonomousStudyConfig, Job, ProcessIdentity, Run, Study } from './types.js';

export const DEFAULT_SLOT_LEASE_TTL_MS = 60_000;

export interface StudyConcurrencyInfo {
  configured_max_concurrent_runs: number;
  effective_max_concurrent_runs: number;
  mode: 'gpu' | 'cpu';
  available_device_ids: string[];
  note: string | null;
}

export type DeviceOwnershipResolution =
  | 'released_terminal'
  | 'active_lease'
  | 'quarantined_live_child'
  | 'quarantined_unresolved_child'
  | 'released_child_exited';

export interface DeviceQuarantineEntry {
  job_id: string;
  run_id: string;
  device_ids: string[];
  reason: 'live_child' | 'unresolved_child';
  resolution: 'quarantined_live_child' | 'quarantined_unresolved_child';
}

export interface SlotPoolStatus {
  mode: 'gpu' | 'cpu';
  configured_max_concurrent_runs: number;
  effective_max_concurrent_runs: number;
  available_device_ids: string[];
  leased_device_ids: string[];
  quarantined_device_ids?: string[];
  quarantined_jobs?: DeviceQuarantineEntry[];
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

function currentBootId(): string | null {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export interface ProcInspectionDeps {
  readBootId?: () => string | null;
  listProcEntries?: () => string[];
  readStat?: (pid: number) => ReturnType<typeof readProcessStat>;
}

/**
 * Inspect whether any live non-zombie process still belongs to the detached session
 * created for `child` after the leader exited, guarding against PID reuse and reboots.
 * Fails closed (`'unresolved'`) if `/proc` inspection fails instead of claiming confirmed exit.
 */
function inspectSurvivingChildSession(
  child: ProcessIdentity,
  proc?: ProcInspectionDeps,
): 'live' | 'exited' | 'unresolved' {
  if (!child.boot || child.boot === 'unresolved') {
    return 'unresolved';
  }
  const boot = proc?.readBootId ? proc.readBootId() : currentBootId();
  if (!boot) return 'unresolved';
  if (boot !== child.boot) return 'exited';
  if (!child.start || child.start === 'unresolved') {
    return 'unresolved';
  }
  let childStartTicks: bigint;
  try {
    childStartTicks = BigInt(child.start);
  } catch {
    return 'unresolved';
  }
  const readStat = proc?.readStat ?? readProcessStat;
  // If another process now occupies child.pid with a different start time, the PID was reused
  // (Linux reserves struct pid while any task remains in the session).
  try {
    const stat = readStat(child.pid);
    if (stat.state !== 'Z' && stat.start) {
      if (stat.start === child.start) {
        return 'live';
      }
      return 'exited';
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && code !== 'ESRCH') {
      return 'unresolved';
    }
    // Leader PID no longer exists in /proc — safe to scan for surviving session members.
  }
  let entries: string[];
  try {
    entries = proc?.listProcEntries ? proc.listProcEntries() : readdirSync('/proc');
  } catch {
    return 'unresolved';
  }
  let sawUnresolved = false;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === child.pid) continue;
    try {
      const stat = readStat(pid);
      if (stat.state === 'Z' || !stat.start) continue;
      if (stat.session === child.pid && BigInt(stat.start) >= childStartTicks) {
        return 'live';
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ESRCH') {
        /* Process exited during /proc scan. */
        continue;
      }
      // EACCES, EPERM, or any other /proc inspection error is inconclusive: fail closed.
      sawUnresolved = true;
    }
  }
  return sawUnresolved ? 'unresolved' : 'exited';
}

/**
 * Determine whether a job's assigned devices are released, actively leased,
 * or quarantined due to a verified live orphan or unresolved child ownership.
 */
export function resolveJobDeviceOwnership(
  job: Job,
  nowMs = Date.now(),
  proc?: ProcInspectionDeps,
): DeviceOwnershipResolution {
  if (job.status === 'exited' || job.status === 'failed' || job.status === 'terminated') {
    if ((job.device_ids?.length ?? 0) > 0) {
      if (job.child) {
        if (alive(job.child)) {
          return 'quarantined_live_child';
        }
        const sessionState = inspectSurvivingChildSession(job.child, proc);
        if (sessionState === 'live') {
          return 'quarantined_live_child';
        }
        if (sessionState === 'unresolved') {
          return 'quarantined_unresolved_child';
        }
      } else if (job.started_at) {
        return 'quarantined_unresolved_child';
      }
    }
    return 'released_terminal';
  }
  if (isJobHoldingLease(job, nowMs)) {
    return 'active_lease';
  }
  // Job is 'unreconciled' OR non-terminal ('queued'/'starting'/'running') with a dead/missing worker
  // or expired lease. Only release its devices if a recorded child identity is confirmed dead with
  // no surviving processes in its managed session.
  if (job.child) {
    if (alive(job.child)) {
      return 'quarantined_live_child';
    }
    const sessionState = inspectSurvivingChildSession(job.child, proc);
    if (sessionState === 'live') {
      return 'quarantined_live_child';
    }
    if (sessionState === 'unresolved') {
      return 'quarantined_unresolved_child';
    }
    return 'released_child_exited';
  }
  return 'quarantined_unresolved_child';
}

/** Returns true when a job's devices must be quarantined across all studies. */
export function isJobQuarantiningDevices(job: Job, nowMs = Date.now()): boolean {
  const ownership = resolveJobDeviceOwnership(job, nowMs);
  return ownership === 'quarantined_live_child' || ownership === 'quarantined_unresolved_child';
}

/**
 * Inspect live execution slot occupancy across the project (global GPU leases & quarantines)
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
  const activeJobs: Job[] = [];
  const quarantinedJobs: DeviceQuarantineEntry[] = [];
  const leasedSet = new Set<string>();
  const quarantinedSet = new Set<string>();

  for (const job of allJobs) {
    const ownership = resolveJobDeviceOwnership(job, nowMs);
    if (ownership === 'active_lease') {
      activeJobs.push(job);
      for (const dev of job.device_ids ?? []) {
        leasedSet.add(dev);
      }
    } else if (ownership === 'quarantined_live_child' || ownership === 'quarantined_unresolved_child') {
      const devs = [...(job.device_ids ?? [])];
      for (const dev of devs) {
        quarantinedSet.add(dev);
      }
      quarantinedJobs.push({
        job_id: job.id,
        run_id: job.run_id,
        device_ids: devs,
        reason: ownership === 'quarantined_live_child' ? 'live_child' : 'unresolved_child',
        resolution: ownership,
      });
    }
  }

  let scopedActiveJobs = activeJobs;
  let scopedQuarantinedCount = quarantinedJobs.length;
  if (studyId) {
    const runStudyMap = new Map<string, string>();
    for (const run of store.list<Run>('runs')) {
      runStudyMap.set(run.id, run.study_id);
    }
    scopedActiveJobs = activeJobs.filter(job => runStudyMap.get(job.run_id) === studyId);
    scopedQuarantinedCount = quarantinedJobs.filter(entry => runStudyMap.get(entry.run_id) === studyId).length;
  }

  const leasedDeviceIds = [...leasedSet];
  const quarantinedDeviceIds = [...quarantinedSet];
  const occupiedSet = new Set<string>([...leasedSet, ...quarantinedSet]);
  const freeDeviceIds = concurrency.available_device_ids.filter(id => !occupiedSet.has(id));
  const studyCapRemaining = Math.max(
    0,
    concurrency.effective_max_concurrent_runs - scopedActiveJobs.length - scopedQuarantinedCount,
  );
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
    quarantined_device_ids: quarantinedDeviceIds,
    quarantined_jobs: quarantinedJobs,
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
    if (requested.length > 0) {
      const quarantined = new Set(pool.quarantined_device_ids ?? []);
      const quarantinedConflict = requested.find(id => quarantined.has(id));
      if (quarantinedConflict !== undefined) {
        throw new Error(
          `Requested GPU device ${quarantinedConflict} is quarantined by an unresolved or orphaned job`,
        );
      }
      const leased = new Set(pool.leased_device_ids);
      const conflict = requested.find(id => leased.has(id));
      if (conflict !== undefined) {
        throw new Error(`Requested GPU device ${conflict} is already leased by an active job`);
      }
      if (pool.available_device_ids.length === 0) {
        throw new Error(
          `Requested GPU device ${requested[0]} cannot be allocated because no verified GPU devices are available (mode=${pool.mode})`,
        );
      }
      const availableSet = new Set(pool.available_device_ids);
      const unknown = requested.find(id => !availableSet.has(id));
      if (unknown !== undefined) {
        throw new Error(
          `Requested GPU device ${unknown} is not in available_device_ids ([${pool.available_device_ids.join(',')}])`,
        );
      }
    }
    if (study.mode === 'autonomous' && pool.free_slots <= 0) {
      throw new Error(
        `No free execution slot available for study ${study.id} ` +
        `(active=${pool.active_job_ids.length}/${pool.effective_max_concurrent_runs}, mode=${pool.mode})`,
      );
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
        throw new Error(
          `No free GPU device available for study ${study.id} ` +
          `(leased=[${pool.leased_device_ids.join(',')}], quarantined=[${(pool.quarantined_device_ids ?? []).join(',')}])`,
        );
      }
      return { device_ids: [chosen], lease: { owner, expires_at: expiresAt } };
    }
    return { device_ids: [], lease: { owner, expires_at: expiresAt } };
  }

  // Interactive mode: opportunistically assign a free GPU when present without blocking parallel interactive runs,
  // while still refusing quarantined GPUs whose child ownership is live or unresolved.
  if (pool.mode === 'gpu') {
    const chosen = pool.free_device_ids[0];
    if (chosen) {
      return { device_ids: [chosen], lease: { owner, expires_at: expiresAt } };
    }
    const quarantined = new Set(pool.quarantined_device_ids ?? []);
    const nonQuarantined = pool.available_device_ids.filter(id => !quarantined.has(id));
    if (nonQuarantined.length > 0) {
      return { device_ids: nonQuarantined, lease: { owner, expires_at: expiresAt } };
    }
    throw new Error(
      `All available GPU device(s) are quarantined by unresolved or orphaned jobs ([${(pool.quarantined_device_ids ?? []).join(',')}])`,
    );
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
