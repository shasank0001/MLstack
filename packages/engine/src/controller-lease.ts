import { randomBytes } from 'node:crypto';
import {
  resolveStudyWorkflowMode,
  type StudyControllerLeaseSummary,
  type StudyExecutionAuthorityMode,
  type StudyTransitionReasonCode,
  type StudyTransitionRecord,
  type StudyTransitionStateSnapshot,
} from '@mlstack/contracts';
import { alive, identity } from './process.js';
import { Store, id, now } from './store.js';
import { studyApprovalDigest, verifyStudyGrantAuthority } from './study-grants.js';
import type { ProcessIdentity, Study } from './types.js';

export const DEFAULT_CONTROLLER_LEASE_TTL_MS = 30_000;
const CONTROLLER_LEASE_META_PREFIX = 'study_controller_lease:';

export interface PersistedStudyControllerLease {
  study_id: string;
  controller_id: string;
  lease_token: string;
  actor: string;
  process: ProcessIdentity | null;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
}

export class StudyControllerConflictError extends Error {
  readonly statusCode = 409;
  readonly reason_code: StudyTransitionReasonCode = 'controller_conflict';
  readonly holder: StudyControllerLeaseSummary;

  constructor(studyId: string, holder: StudyControllerLeaseSummary) {
    super(
      `Study ${studyId} is currently controlled by "${holder.controller_id}" (${holder.actor}, lease expires ${holder.expires_at}). Stop or release that controller before taking control.`,
    );
    this.name = 'StudyControllerConflictError';
    this.holder = holder;
  }
}

export class StudyTransitionError extends Error {
  readonly statusCode: number;
  readonly reason_code: StudyTransitionReasonCode;

  constructor(reasonCode: StudyTransitionReasonCode, message: string, statusCode = 409) {
    super(message);
    this.name = 'StudyTransitionError';
    this.reason_code = reasonCode;
    this.statusCode = statusCode;
  }
}

function leaseKey(studyId: string): string {
  return `${CONTROLLER_LEASE_META_PREFIX}${studyId}`;
}

function parsePersistedLease(raw: string | null): PersistedStudyControllerLease | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedStudyControllerLease>;
    if (
      typeof parsed.study_id !== 'string' ||
      typeof parsed.controller_id !== 'string' ||
      typeof parsed.lease_token !== 'string' ||
      typeof parsed.actor !== 'string' ||
      typeof parsed.acquired_at !== 'string' ||
      typeof parsed.heartbeat_at !== 'string' ||
      typeof parsed.expires_at !== 'string'
    ) {
      return null;
    }
    return {
      study_id: parsed.study_id,
      controller_id: parsed.controller_id,
      lease_token: parsed.lease_token,
      actor: parsed.actor,
      process: parsed.process ?? null,
      acquired_at: parsed.acquired_at,
      heartbeat_at: parsed.heartbeat_at,
      expires_at: parsed.expires_at,
    };
  } catch {
    return null;
  }
}

function isPersistedLeaseLive(lease: PersistedStudyControllerLease, nowMs = Date.now()): boolean {
  const expMs = Date.parse(lease.expires_at);
  if (!Number.isFinite(expMs) || expMs <= nowMs) return false;
  if (lease.process && !alive(lease.process)) return false;
  return true;
}

function toLeaseSummary(lease: PersistedStudyControllerLease, nowMs = Date.now()): StudyControllerLeaseSummary {
  return {
    study_id: lease.study_id,
    controller_id: lease.controller_id,
    actor: lease.actor,
    acquired_at: lease.acquired_at,
    heartbeat_at: lease.heartbeat_at,
    expires_at: lease.expires_at,
    alive: isPersistedLeaseLive(lease, nowMs),
  };
}

/** Read-only inspection of the active controller lease for a study (returns null if none, expired, or dead). */
export function getStudyControllerLease(
  store: Store,
  studyId: string,
  nowMs = Date.now(),
): StudyControllerLeaseSummary | null {
  const parsed = parsePersistedLease(store.getMeta(leaseKey(studyId)));
  if (!parsed) return null;
  if (!isPersistedLeaseLive(parsed, nowMs)) return null;
  return toLeaseSummary(parsed, nowMs);
}

export interface AcquireStudyControllerLeaseOptions {
  controllerId: string;
  actor?: string;
  ttlMs?: number;
  nowMs?: number;
  processIdentity?: ProcessIdentity | null;
}

/**
 * Atomically acquire the exclusive controller lease
 * for a study inside SQLite `BEGIN IMMEDIATE`. Prevents concurrent daemons / CLI loops from
 * competing for the same study or spending the same slot.
 */
export function acquireStudyControllerLease(
  store: Store,
  studyId: string,
  options: AcquireStudyControllerLeaseOptions,
): { lease: StudyControllerLeaseSummary; lease_token: string } {
  const controllerId = options.controllerId.trim();
  if (!controllerId) {
    throw new Error('controllerId is required to acquire a study controller lease');
  }
  const actor = options.actor?.trim() || 'controller';
  const ttlMs =
    typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 1000
      ? Math.round(options.ttlMs)
      : DEFAULT_CONTROLLER_LEASE_TTL_MS;
  const nowMs = options.nowMs ?? Date.now();
  const proc = options.processIdentity === undefined ? identity(process.pid) : options.processIdentity;

  return store.transaction(() => {
    store.study(studyId); // Verify study exists.
    const existing = parsePersistedLease(store.getMeta(leaseKey(studyId)));
    if (existing && isPersistedLeaseLive(existing, nowMs)) {
      throw new StudyControllerConflictError(studyId, toLeaseSummary(existing, nowMs));
    }
    const stamp = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const leaseToken = randomBytes(16).toString('hex');
    const next: PersistedStudyControllerLease = {
      study_id: studyId,
      controller_id: controllerId,
      lease_token: leaseToken,
      actor,
      process: proc,
      acquired_at: existing && existing.controller_id === controllerId ? existing.acquired_at : stamp,
      heartbeat_at: stamp,
      expires_at: expiresAt,
    };
    store.setMeta(leaseKey(studyId), JSON.stringify(next));
    store.event('study.controller_acquired', studyId, {
      controller_id: controllerId,
      actor,
      acquired_at: next.acquired_at,
      expires_at: next.expires_at,
    });
    return { lease: toLeaseSummary(next, nowMs), lease_token: leaseToken };
  });
}

export function renewStudyControllerLease(
  store: Store,
  studyId: string,
  controllerId: string,
  leaseToken: string,
  options: { ttlMs?: number; nowMs?: number } = {},
): StudyControllerLeaseSummary {
  const ttlMs =
    typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 1000
      ? Math.round(options.ttlMs)
      : DEFAULT_CONTROLLER_LEASE_TTL_MS;
  const nowMs = options.nowMs ?? Date.now();

  return store.transaction(() => {
    const existing = parsePersistedLease(store.getMeta(leaseKey(studyId)));
    if (!existing || !isPersistedLeaseLive(existing, nowMs)) {
      throw new StudyTransitionError(
        'controller_conflict',
        `Controller lease for study ${studyId} expired or was released.`,
        409,
      );
    }
    if (existing.controller_id !== controllerId || existing.lease_token !== leaseToken) {
      throw new StudyControllerConflictError(studyId, toLeaseSummary(existing, nowMs));
    }
    const next: PersistedStudyControllerLease = {
      ...existing,
      heartbeat_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + ttlMs).toISOString(),
    };
    store.setMeta(leaseKey(studyId), JSON.stringify(next));
    return toLeaseSummary(next, nowMs);
  });
}

export function releaseStudyControllerLease(
  store: Store,
  studyId: string,
  controllerId: string,
  leaseToken?: string,
  nowMs = Date.now(),
): boolean {
  return store.transaction(() => {
    const existing = parsePersistedLease(store.getMeta(leaseKey(studyId)));
    if (!existing) return false;
    const live = isPersistedLeaseLive(existing, nowMs);
    if (live) {
      if (existing.controller_id !== controllerId) return false;
      if (existing.lease_token !== leaseToken) return false;
    }
    store.deleteMeta(leaseKey(studyId));
    store.event('study.controller_released', studyId, {
      controller_id: existing.controller_id,
      actor: existing.actor,
      released_at: new Date(nowMs).toISOString(),
    });
    return true;
  });
}

/** Called under the handoff write transaction. A paused controller can no longer dispatch. */
export function retirePausedController(store: Store, studyId: string): void {
  if (store.study(studyId).status !== 'paused') throw new Error('Controller must be paused before handoff');
  store.deleteMeta(leaseKey(studyId));
  store.event('study.controller_released', studyId, { reason: 'Paused study returned to manual review' });
}

export function assertDispatchLease(store: Store, studyId: string, token?: string, nowMs = Date.now()): void {
  const lease = parsePersistedLease(store.getMeta(leaseKey(studyId)));
  if (lease && isPersistedLeaseLive(lease, nowMs)) {
    if (token !== lease.lease_token) throw new StudyControllerConflictError(studyId, toLeaseSummary(lease, nowMs));
  } else if (token) {
    throw new StudyTransitionError('controller_conflict', 'Controller lease expired before dispatch.');
  }
}

export function assertNoConflictingControllerLease(
  store: Store,
  studyId: string,
  allowedControllerId?: string | null,
  nowMs = Date.now(),
): void {
  const existing = parsePersistedLease(store.getMeta(leaseKey(studyId)));
  if (!existing || !isPersistedLeaseLive(existing, nowMs)) return;
  if (allowedControllerId && existing.controller_id === allowedControllerId) return;
  throw new StudyControllerConflictError(studyId, toLeaseSummary(existing, nowMs));
}

export interface AuthorityResolutionOptions {
  nowMs?: number;
  grantStoreDir?: string;
}

/**
 * Derive stored execution authority strictly separated from workflow choice.
 * Legacy interactive studies (without an approved contract + active external host grant)
 * ALWAYS resolve to `'per_run'` — never autonomous authority.
 */
export function resolveStudyExecutionAuthority(
  store: Store,
  study: Study,
  options: AuthorityResolutionOptions = {},
): {
  authority_mode: StudyExecutionAuthorityMode;
  grant_status: string | null;
} {
  if (!study.config) {
    return { authority_mode: 'per_run', grant_status: null };
  }
  const grant = verifyStudyGrantAuthority(store.root, study, {
    expectedApprovalDigest: studyApprovalDigest(study),
    nowMs: options.nowMs,
    overrideDir: options.grantStoreDir,
  });
  const workflowMode = resolveStudyWorkflowMode(study);
  const authorityMode: StudyExecutionAuthorityMode =
    workflowMode === 'autonomous' && study.mode === 'autonomous' && grant.ok && grant.status === 'active'
      ? 'bounded_study_grant'
      : 'per_run';
  return {
    authority_mode: authorityMode,
    grant_status: grant.status,
  };
}

export function snapshotStudyTransitionState(
  store: Store,
  study: Study,
  options: AuthorityResolutionOptions = {},
): StudyTransitionStateSnapshot {
  const { authority_mode, grant_status } = resolveStudyExecutionAuthority(store, study, options);
  const lease = getStudyControllerLease(store, study.id, options.nowMs);
  return {
    workflow_mode: resolveStudyWorkflowMode(study),
    study_mode: study.mode ?? 'interactive',
    study_status: study.status ?? 'active',
    authority_mode,
    grant_status,
    controller_owner: lease?.controller_id ?? null,
  };
}

/**
 * Persist a durable transition record on the study AND emit a `study.transition` ledger event.
 * Must be called inside a writable SQLite transaction after mutating `study`.
 */
export function recordStudyTransition(
  store: Store,
  study: Study,
  params: {
    priorState: StudyTransitionStateSnapshot;
    actor: string;
    reason: string;
    reasonCode: StudyTransitionReasonCode;
    approvalReference?: string | null;
    reconciledActiveJobIds?: string[];
    reconciledUnreconciledJobIds?: string[];
    nowMs?: number;
    grantStoreDir?: string;
  },
): StudyTransitionRecord {
  const nextState = snapshotStudyTransitionState(store, study, {
    nowMs: params.nowMs,
    grantStoreDir: params.grantStoreDir,
  });
  const record: StudyTransitionRecord = {
    id: id('trans'),
    study_id: study.id,
    prior_state: params.priorState,
    next_state: nextState,
    actor: params.actor.trim() || 'system',
    reason: params.reason.trim() || params.reasonCode,
    reason_code: params.reasonCode,
    protocol_epoch: study.protocol_epoch ?? 1,
    approval_reference: params.approvalReference ?? null,
    ...(params.reconciledActiveJobIds ? { reconciled_active_job_ids: params.reconciledActiveJobIds } : {}),
    ...(params.reconciledUnreconciledJobIds
      ? { reconciled_unreconciled_job_ids: params.reconciledUnreconciledJobIds }
      : {}),
    created_at: params.nowMs !== undefined ? new Date(params.nowMs).toISOString() : now(),
  };
  study.last_transition = record;
  store.put('studies', study);
  store.event('study.transition', study.id, record);
  return record;
}

/** List durable study transition records in chronological order (oldest -> newest). */
export function listStudyTransitions(store: Store, studyId: string, limit = 50): StudyTransitionRecord[] {
  const bounded = Math.max(1, Math.min(200, Math.floor(limit)));
  const rows = store.events({ aggregate_id: studyId, type: 'study.transition', limit: bounded });
  const out: StudyTransitionRecord[] = [];
  for (const ev of rows) {
    if (!ev.payload || typeof ev.payload !== 'object' || Array.isArray(ev.payload)) continue;
    const p = ev.payload as Partial<StudyTransitionRecord>;
    if (typeof p.id === 'string' && typeof p.study_id === 'string' && typeof p.reason_code === 'string') {
      out.push(p as StudyTransitionRecord);
    }
  }
  return out;
}
