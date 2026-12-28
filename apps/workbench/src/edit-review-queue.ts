import type { ChatEditReviewResolvedPayload, PendingChatEditReview } from './types.js';

export interface EditReviewQueueState {
  reviews: PendingChatEditReview[];
  resolvedSeq: Record<string, number>;
}

export function createEmptyEditReviewQueue(): EditReviewQueueState {
  return { reviews: [], resolvedSeq: {} };
}

export function isEditReviewExpired(review: Pick<PendingChatEditReview, 'expires_at'>, nowMs: number): boolean {
  const exp = Date.parse(review.expires_at);
  return Number.isFinite(exp) && exp <= nowMs;
}

export function applyEditReviewOpen(
  state: EditReviewQueueState,
  review: PendingChatEditReview,
  nowMs = Date.now(),
): EditReviewQueueState {
  if (isEditReviewExpired(review, nowMs)) return state;
  const openSeq = review.event_seq ?? 0;
  const alreadyResolvedAt = state.resolvedSeq[review.review_id];
  if (alreadyResolvedAt !== undefined && alreadyResolvedAt >= openSeq) {
    return state;
  }
  const existingIdx = state.reviews.findIndex(r => r.review_id === review.review_id);
  if (existingIdx !== -1) {
    const next = [...state.reviews];
    next[existingIdx] = review;
    return { ...state, reviews: next };
  }
  return { ...state, reviews: [...state.reviews, review] };
}

export function applyEditReviewResolved(
  state: EditReviewQueueState,
  payload: Pick<ChatEditReviewResolvedPayload, 'review_id' | 'event_seq'>,
): EditReviewQueueState {
  const prevSeq = state.resolvedSeq[payload.review_id] ?? -1;
  const nextSeq = Math.max(prevSeq, payload.event_seq ?? Number.MAX_SAFE_INTEGER);
  const nextReviews = state.reviews.filter(r => r.review_id !== payload.review_id);
  return {
    reviews: nextReviews,
    resolvedSeq: { ...state.resolvedSeq, [payload.review_id]: nextSeq },
  };
}

/**
 * Reconcile an HTTP snapshot taken at `snapshotSeq` against live SSE events without
 * erasing newer opens (`event_seq > snapshotSeq`) or resurrecting already-resolved reviews.
 */
export function reconcileEditReviewSnapshot(
  state: EditReviewQueueState,
  snapshotReviews: readonly PendingChatEditReview[],
  snapshotSeq: number | undefined,
  nowMs = Date.now(),
): EditReviewQueueState {
  const seq = snapshotSeq ?? 0;
  const byId = new Map<string, PendingChatEditReview>();
  for (const item of snapshotReviews) {
    if (isEditReviewExpired(item, nowMs)) continue;
    const resolvedAt = state.resolvedSeq[item.review_id];
    const itemSeq = item.event_seq ?? seq;
    if (resolvedAt !== undefined && resolvedAt >= Math.max(seq, itemSeq)) continue;
    byId.set(item.review_id, item);
  }
  // Preserve any newer SSE-opened review that arrived after the snapshot watermark.
  for (const existing of state.reviews) {
    if (isEditReviewExpired(existing, nowMs)) continue;
    const existingSeq = existing.event_seq ?? 0;
    if (existingSeq > seq && !byId.has(existing.review_id)) {
      const resolvedAt = state.resolvedSeq[existing.review_id];
      if (resolvedAt === undefined || resolvedAt < existingSeq) {
        byId.set(existing.review_id, existing);
      }
    }
  }
  const merged = [...byId.values()].sort((a, b) => (a.event_seq ?? 0) - (b.event_seq ?? 0));
  return { ...state, reviews: merged };
}

export function removeEditReviewsForTurn(state: EditReviewQueueState, turnId: string): EditReviewQueueState {
  const nextReviews = state.reviews.filter(r => r.turn_id !== turnId);
  return nextReviews.length === state.reviews.length ? state : { ...state, reviews: nextReviews };
}
