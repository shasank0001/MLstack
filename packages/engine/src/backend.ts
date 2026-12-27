import { alive } from './process.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import type { Store } from './store.js';
import type { Job } from './types.js';

/**
 * Execution backend seam for v1.1+ / v2.0.
 * v1 ships `LocalPosixBackend` (detached per-job worker + `/proc` identity verification);
 * v2 remote SSH/cloud runners plug into the exact same contract without changing `ledger.db` schemas.
 */
export interface ExecutionBackend {
  readonly name: 'local' | 'ssh';
  readonly nodeId: string;
  spawnWorker(store: Store, runId: string, job: Job): void;
  isJobAlive(job: Job): boolean;
  reconcileJob(store: Store, job: Job): Job | null;
}

export function localNodeId(): string {
  return process.env.MLSTACK_NODE_ID?.trim() || hostname();
}

/**
 * Resolve a deterministic host machine identity combining hostname with a SHA-256 prefix of
 * Linux `/etc/machine-id` when available, falling back cleanly to `hostname()`.
 */
export function resolveHostMachineId(): string {
  const host = hostname();
  try {
    if (existsSync('/etc/machine-id')) {
      const raw = readFileSync('/etc/machine-id', 'utf8').trim();
      if (raw.length >= 16) {
        const digest = createHash('sha256').update(raw).digest('hex');
        return `${host}:${digest.slice(0, 12)}`;
      }
    }
  } catch {
    /* Fall back cleanly to hostname when /etc/machine-id is unavailable. */
  }
  return host;
}

export function visibleDeviceIds(): string[] | null {
  const raw = process.env.CUDA_VISIBLE_DEVICES?.trim();
  if (!raw) return null;
  const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
  return parts.length > 0 ? parts : null;
}

export function stalledLocalWorker(job: Job | undefined, atMs = Date.now()): boolean {
  if (!job || (job.backend && job.backend !== 'local') || !['running', 'starting'].includes(job.status)) return false;
  const last = Date.parse(job.heartbeat_at ?? job.started_at ?? job.created_at);
  return (!Number.isFinite(last) || atMs - last >= 15_000) && alive(job.worker);
}

export function needsWorkerReview(job: Job | undefined): boolean {
  return job?.status === 'unreconciled' || stalledLocalWorker(job);
}

const TERMINAL_JOB_STATUSES = new Set<Job['status']>(['exited', 'failed', 'terminated']);

export function isTerminalJob(job: Job | undefined): boolean {
  return !!job && TERMINAL_JOB_STATUSES.has(job.status);
}

/**
 * Returns true when a terminal local job has an explicit, unfinished post-exit
 * finalization marker and neither its worker nor an active finalization owner is alive.
 * Legacy terminal jobs without `job.finalization` return false so missing markers
 * can never authorize post-exit effects.
 */
export function needsPostExitFinalizationRecovery(
  job: Job | undefined,
  isAlive: (job: Job) => boolean = j => alive(j.worker),
): boolean {
  if (!job || !TERMINAL_JOB_STATUSES.has(job.status)) return false;
  if (job.backend && job.backend !== 'local') return false;
  if (!job.finalization || job.finalization.completed_at) return false;
  if (isAlive(job)) return false;
  if (job.finalization.owner && alive(job.finalization.owner)) return false;
  return true;
}

export function reconcileLocalJob(store: Store, job: Job): Job | null {
  if (!['queued', 'starting', 'running'].includes(job.status)) return null;
  if (job.status === 'queued' && Date.now() - Date.parse(job.created_at) < 15000) return null;
  if (job.backend && job.backend !== 'local') return null;
  if (alive(job.worker)) return null;
  job.status = 'unreconciled';
  job.lease = null;
  job.reason = alive(job.child) ? 'Supervisor is missing but the recorded child is alive; manual inspection required.' : 'No live supervisor identity could be verified. Outcome is unknown; no automatic relaunch.';
  const run = store.run(job.run_id); run.status = 'unknown'; store.putJob(job); store.put('runs', run); store.event('job.unreconciled', job.id, { reason: job.reason });
  return job;
}
