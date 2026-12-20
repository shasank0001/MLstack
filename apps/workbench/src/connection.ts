/**
 * Managed SSE connection state machine & equal-jitter backoff helpers.
 * Adapted from MIT-licensed pingdotgg/t3code connection supervisor patterns
 * (generation guard, equal-jitter retry delay, 20s disconnect hold-down).
 */

export type ConnectionPhase = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export type UiConnectionStatus = 'disconnected' | 'synchronizing' | 'ready';

export const BASE_RETRY_DELAY_MS = 1_000;
export const MAX_RETRY_DELAY_MS = 300_000;
export const DISCONNECT_HOLD_DOWN_MS = 20_000;

export interface ConnectionState {
  phase: ConnectionPhase;
  generation: number;
  attempt: number;
  retryAt: number | null;
  lastConnectedAt: number | null;
  disconnectedSince: number | null;
  lastSequence: number;
  lastError: string | null;
}

export type ConnectionAction =
  | { type: 'reset' }
  | { type: 'connect'; now: number }
  | { type: 'connected'; generation: number; now: number }
  | { type: 'event_seq'; generation: number; seq: number }
  | { type: 'failed'; generation: number; now: number; error?: string; random?: () => number }
  | { type: 'manual_reconnect'; now: number };

export function createInitialConnectionState(): ConnectionState {
  return {
    phase: 'idle',
    generation: 0,
    attempt: 0,
    retryAt: null,
    lastConnectedAt: null,
    disconnectedSince: null,
    lastSequence: 0,
    lastError: null,
  };
}

/**
 * Equal-jitter exponential backoff from 1s up to 300s.
 * Delay is uniformly distributed in [cap / 2, cap].
 */
export function computeRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const exp = Math.min(safeAttempt, 10);
  const cap = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * 2 ** exp);
  const half = cap / 2;
  const r = Math.min(1, Math.max(0, random()));
  return Math.round(half + r * half);
}

export function connectionReducer(state: ConnectionState, action: ConnectionAction): ConnectionState {
  switch (action.type) {
    case 'reset':
      return {
        phase: 'connecting',
        generation: state.generation + 1,
        attempt: 0,
        retryAt: null,
        lastConnectedAt: null,
        disconnectedSince: null,
        lastSequence: 0,
        lastError: null,
      };

    case 'connect':
      return {
        ...state,
        phase: state.lastConnectedAt !== null ? 'reconnecting' : 'connecting',
        generation: state.generation + 1,
        retryAt: null,
      };

    case 'connected':
      if (action.generation !== state.generation) return state;
      return {
        ...state,
        phase: 'connected',
        attempt: 0,
        retryAt: null,
        lastConnectedAt: action.now,
        disconnectedSince: null,
        lastError: null,
      };

    case 'event_seq':
      if (action.generation !== state.generation) return state;
      if (action.seq <= state.lastSequence) return state;
      return {
        ...state,
        lastSequence: action.seq,
      };

    case 'failed': {
      if (action.generation !== state.generation) return state;
      const delayMs = computeRetryDelayMs(state.attempt, action.random);
      const disconnectedSince = state.disconnectedSince ?? action.now;
      const elapsedDisconnected = action.now - disconnectedSince;
      const phase: ConnectionPhase =
        elapsedDisconnected >= DISCONNECT_HOLD_DOWN_MS ? 'error' : 'reconnecting';
      return {
        ...state,
        phase,
        attempt: state.attempt + 1,
        retryAt: action.now + delayMs,
        disconnectedSince,
        lastError: action.error ?? 'Connection lost',
      };
    }

    case 'manual_reconnect':
      return {
        ...state,
        phase: 'reconnecting',
        generation: state.generation + 1,
        attempt: 0,
        retryAt: null,
        lastError: null,
      };
  }
}

/**
 * Resolves the display phase accounting for the 20s anti-flicker hold-down:
 * transient drops stay in 'reconnecting' (amber) for 20s before escalating to 'error' (red).
 */
export function resolveDisplayPhase(state: ConnectionState, now: number): ConnectionPhase {
  if (state.phase === 'connected' || state.phase === 'idle') return state.phase;
  if (state.phase === 'error') return 'error';
  if (state.disconnectedSince !== null && now - state.disconnectedSince >= DISCONNECT_HOLD_DOWN_MS) {
    return 'error';
  }
  return state.phase;
}

/**
 * 3-value UI projection: 'ready' | 'synchronizing' | 'disconnected'.
 */
export function projectUiConnectionStatus(state: ConnectionState, now: number): UiConnectionStatus {
  const displayPhase = resolveDisplayPhase(state, now);
  if (displayPhase === 'connected') return 'ready';
  if (displayPhase === 'error') return 'disconnected';
  return 'synchronizing';
}

export function buildSseStreamUrl(params: {
  baseUrl: string;
  apiPrefix: string;
  access: string;
  clientId: string;
  studyId: string | null;
  threadId: string | null;
  sinceSeq?: number;
}): string {
  const studyQuery = params.studyId ?? '__none__';
  const query = new URLSearchParams({
    access: params.access,
    client_id: params.clientId,
    study: studyQuery,
  });
  if (params.threadId) {
    query.set('thread_id', params.threadId);
  }
  if (typeof params.sinceSeq === 'number' && Number.isInteger(params.sinceSeq) && params.sinceSeq > 0) {
    query.set('since', String(params.sinceSeq));
  }
  return `${params.baseUrl}${params.apiPrefix}/events/stream?${query.toString()}`;
}
