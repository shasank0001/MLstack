import { randomBytes } from 'node:crypto';
import type { AgentEditRequest } from '@mlstack/autonomy';

export interface PendingChatEditReview {
  review_id: string;
  event_seq: number;
  project_id: string;
  thread_id: string | null;
  study_id: string | null;
  client_id: string | null;
  turn_id: string;
  mode: 'plan' | 'act';
  operation: AgentEditRequest['operation'];
  paths: string[];
  expires_at: string;
}

export type ChatEditReviewOutcome = 'allowed' | 'denied' | 'cancelled' | 'expired';

interface StoredEditReview {
  ownerId: string;
  editKey: string;
  publicView: PendingChatEditReview;
  sessionTokenId: string;
  expiresAtMs: number;
  verifyBeforeAllow?: () => boolean;
  settle: (allowed: boolean, outcome: ChatEditReviewOutcome) => void;
}

export interface RequestEditReviewParams {
  ownerId: string;
  projectId: string;
  threadId: string | null;
  studyId: string | null;
  clientId: string | null;
  turnId: string;
  mode: 'plan' | 'act';
  sessionTokenId: string;
  edit: AgentEditRequest;
  ttlMs?: number;
  signal?: AbortSignal;
  verifyBeforeAllow?: () => boolean;
  onOpen?: (review: PendingChatEditReview) => void;
  onClose?: (review: PendingChatEditReview, outcome: ChatEditReviewOutcome, eventSeq: number) => void;
}

export type DecideEditReviewResult =
  | { ok: true; review: PendingChatEditReview; decision: 'allow' | 'deny' }
  | { ok: false; statusCode: number; error: string };

const DEFAULT_EDIT_REVIEW_TTL_MS = 60_000;
const MIN_EDIT_REVIEW_TTL_MS = 1_000;
const MAX_EDIT_REVIEW_TTL_MS = 300_000;

function canonicalEditKey(edit: AgentEditRequest): string {
  return JSON.stringify([edit.operation, [...new Set(edit.paths)].sort()]);
}

/**
 * Single-use, session-bound interactive file-edit review broker for Desktop chat turns.
 * - Never persists decisions across turns or grants persistent ("allow always") authority.
 * - Remembers explicit refusals for the originating turn (no repeat prompts for the same edit).
 * - Refuses concurrent duplicates so one decision only authorizes one tool call.
 * - Uses unique internal turn ownership so concurrent turns sharing a caller turn_id never cancel each other.
 * - Re-verifies live study authority before returning an affirmative decision.
 */
export class ChatEditReviewBroker {
  private readonly pending = new Map<string, StoredEditReview>();
  private readonly refusedByOwner = new Map<string, Set<string>>();
  private eventSeq = 0;

  currentSeq(): number {
    return this.eventSeq;
  }

  request(params: RequestEditReviewParams): Promise<boolean> {
    if (params.signal?.aborted) return Promise.resolve(false);
    const key = canonicalEditKey(params.edit);

    // Refused requests are never re-prompted in the same user turn.
    if (this.refusedByOwner.get(params.ownerId)?.has(key)) {
      return Promise.resolve(false);
    }

    // Paths identify repeated prompts, not identical edits. Never share an affirmative decision.
    for (const existing of this.pending.values()) {
      if (existing.ownerId === params.ownerId && existing.editKey === key && existing.expiresAtMs > Date.now()) {
        return Promise.resolve(false);
      }
    }

    const reviewId = `edrev-${randomBytes(18).toString('hex')}`;
    const ttlMs = Math.max(
      MIN_EDIT_REVIEW_TTL_MS,
      Math.min(MAX_EDIT_REVIEW_TTL_MS, Math.floor(params.ttlMs ?? DEFAULT_EDIT_REVIEW_TTL_MS)),
    );
    const expiresAtMs = Date.now() + ttlMs;
    const openSeq = ++this.eventSeq;
    const publicView: PendingChatEditReview = {
      review_id: reviewId,
      event_seq: openSeq,
      project_id: params.projectId,
      thread_id: params.threadId,
      study_id: params.studyId,
      client_id: params.clientId,
      turn_id: params.turnId,
      mode: params.mode,
      operation: params.edit.operation,
      paths: [...params.edit.paths],
      expires_at: new Date(expiresAtMs).toISOString(),
    };

    let settleRef!: (allowed: boolean, outcome: ChatEditReviewOutcome) => void;
    const promise = new Promise<boolean>(resolve => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        params.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(reviewId);
      };
      const settle = (allowed: boolean, outcome: ChatEditReviewOutcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (outcome === 'denied') {
          let refused = this.refusedByOwner.get(params.ownerId);
          if (!refused) {
            refused = new Set<string>();
            this.refusedByOwner.set(params.ownerId, refused);
          }
          refused.add(key);
        }
        const closeSeq = ++this.eventSeq;
        try {
          params.onClose?.(publicView, outcome, closeSeq);
        } catch {
          /* ignore listener failures */
        }
        resolve(allowed);
      };
      settleRef = settle;
      const onAbort = () => settle(false, 'cancelled');
      const timer = setTimeout(() => settle(false, 'expired'), ttlMs);
      timer.unref?.();
      params.signal?.addEventListener('abort', onAbort, { once: true });
    });

    this.pending.set(reviewId, {
      ownerId: params.ownerId,
      editKey: key,
      publicView,
      sessionTokenId: params.sessionTokenId,
      expiresAtMs,
      verifyBeforeAllow: params.verifyBeforeAllow,
      settle: settleRef,
    });

    try {
      params.onOpen?.(publicView);
    } catch {
      settleRef(false, 'cancelled');
    }

    return promise;
  }

  listForSession(
    sessionTokenId: string,
    filter?: { threadId?: string | null; clientId?: string | null; turnId?: string | null },
  ): { reviews: PendingChatEditReview[]; snapshot_seq: number } {
    const now = Date.now();
    const out: PendingChatEditReview[] = [];
    for (const entry of [...this.pending.values()]) {
      if (entry.expiresAtMs <= now) {
        entry.settle(false, 'expired');
        continue;
      }
      if (entry.sessionTokenId !== sessionTokenId) continue;
      if (filter?.threadId !== undefined && entry.publicView.thread_id !== filter.threadId) continue;
      if (filter?.clientId !== undefined && entry.publicView.client_id !== filter.clientId) continue;
      if (filter?.turnId !== undefined && entry.publicView.turn_id !== filter.turnId) continue;
      out.push({ ...entry.publicView, paths: [...entry.publicView.paths] });
    }
    return { reviews: out, snapshot_seq: this.eventSeq };
  }

  decide(params: {
    reviewId: string;
    projectId: string;
    turnId: string;
    sessionTokenId: string;
    decision: 'allow' | 'deny';
  }): DecideEditReviewResult {
    const entry = this.pending.get(params.reviewId);
    if (!entry) {
      return { ok: false, statusCode: 409, error: 'Permission review expired or already decided.' };
    }
    if (entry.expiresAtMs <= Date.now()) {
      entry.settle(false, 'expired');
      return { ok: false, statusCode: 409, error: 'Permission review expired.' };
    }
    if (entry.sessionTokenId !== params.sessionTokenId) {
      return { ok: false, statusCode: 403, error: 'Permission review belongs to another Desktop session.' };
    }
    if (entry.publicView.project_id !== params.projectId || entry.publicView.turn_id !== params.turnId) {
      return { ok: false, statusCode: 409, error: 'Permission review scope mismatch.' };
    }
    if (params.decision === 'allow' && entry.verifyBeforeAllow) {
      let valid = false;
      try {
        valid = entry.verifyBeforeAllow() === true;
      } catch {
        valid = false;
      }
      if (!valid) {
        entry.settle(false, 'denied');
        return {
          ok: false,
          statusCode: 409,
          error: 'Study authority or path restrictions changed during permission review.',
        };
      }
    }
    const review = { ...entry.publicView, paths: [...entry.publicView.paths] };
    entry.settle(params.decision === 'allow', params.decision === 'allow' ? 'allowed' : 'denied');
    return { ok: true, review, decision: params.decision };
  }

  cancelOwner(ownerId: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.ownerId === ownerId) {
        entry.settle(false, 'cancelled');
      }
    }
    this.refusedByOwner.delete(ownerId);
  }

  cancelAll(): void {
    for (const entry of [...this.pending.values()]) {
      entry.settle(false, 'cancelled');
    }
    this.refusedByOwner.clear();
  }
}
