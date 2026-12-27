import { randomBytes } from 'node:crypto';
import type { AgentEditRequest } from '@mlstack/autonomy';

export interface PendingChatEditReview {
  review_id: string;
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
  publicView: PendingChatEditReview;
  sessionTokenId: string;
  expiresAtMs: number;
  settle: (allowed: boolean, outcome: ChatEditReviewOutcome) => void;
}

export interface RequestEditReviewParams {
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
  onOpen?: (review: PendingChatEditReview) => void;
  onClose?: (review: PendingChatEditReview, outcome: ChatEditReviewOutcome) => void;
}

export type DecideEditReviewResult =
  | { ok: true; review: PendingChatEditReview; decision: 'allow' | 'deny' }
  | { ok: false; statusCode: number; error: string };

const DEFAULT_EDIT_REVIEW_TTL_MS = 60_000;
const MIN_EDIT_REVIEW_TTL_MS = 1_000;
const MAX_EDIT_REVIEW_TTL_MS = 300_000;

/**
 * Single-use, session-bound interactive file-edit review broker for Desktop chat turns.
 * Never persists decisions or grants persistent ("allow always") authority.
 */
export class ChatEditReviewBroker {
  private readonly pending = new Map<string, StoredEditReview>();

  request(params: RequestEditReviewParams): Promise<boolean> {
    if (params.signal?.aborted) return Promise.resolve(false);
    const reviewId = `edrev-${randomBytes(18).toString('hex')}`;
    const ttlMs = Math.max(
      MIN_EDIT_REVIEW_TTL_MS,
      Math.min(MAX_EDIT_REVIEW_TTL_MS, Math.floor(params.ttlMs ?? DEFAULT_EDIT_REVIEW_TTL_MS)),
    );
    const expiresAtMs = Date.now() + ttlMs;
    const publicView: PendingChatEditReview = {
      review_id: reviewId,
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

    return new Promise<boolean>(resolve => {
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
        try {
          params.onClose?.(publicView, outcome);
        } catch {
          /* ignore listener failures */
        }
        resolve(allowed);
      };
      const onAbort = () => settle(false, 'cancelled');
      const timer = setTimeout(() => settle(false, 'expired'), ttlMs);
      timer.unref?.();
      params.signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(reviewId, {
        publicView,
        sessionTokenId: params.sessionTokenId,
        expiresAtMs,
        settle,
      });

      try {
        params.onOpen?.(publicView);
      } catch {
        settle(false, 'cancelled');
      }
    });
  }

  listForSession(
    sessionTokenId: string,
    filter?: { threadId?: string | null; clientId?: string | null; turnId?: string | null },
  ): PendingChatEditReview[] {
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
    return out;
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
    const review = { ...entry.publicView, paths: [...entry.publicView.paths] };
    entry.settle(params.decision === 'allow', params.decision === 'allow' ? 'allowed' : 'denied');
    return { ok: true, review, decision: params.decision };
  }

  cancelTurn(turnId: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.publicView.turn_id === turnId) {
        entry.settle(false, 'cancelled');
      }
    }
  }

  cancelAll(): void {
    for (const entry of [...this.pending.values()]) {
      entry.settle(false, 'cancelled');
    }
  }
}
