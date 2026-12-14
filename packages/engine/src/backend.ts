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

export function visibleDeviceIds(): string[] | null {
  const raw = process.env.CUDA_VISIBLE_DEVICES?.trim();
  if (!raw) return null;
  const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
  return parts.length > 0 ? parts : null;
}
