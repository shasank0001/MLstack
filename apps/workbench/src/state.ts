import type {
  AgentTurnEvent,
  ChatMessage,
  ChatSsePayload,
  LedgerEvent,
  LiveAutoModeStatus,
  StudyReadinessReport,
  StudySummary,
} from './types.js';

export const ONBOARDING_SCOPE = '__onboarding__';

export function studyScopeKey(studyId: string | null | undefined): string {
  return studyId && studyId.trim() ? studyId.trim() : ONBOARDING_SCOPE;
}

/**
 * Monotonic request-epoch guard to discard stale asynchronous results after navigation.
 */
export class AsyncEpochGuard {
  private readonly tokens = new Map<string, number>();

  begin(channel: string): { token: number; isCurrent: () => boolean } {
    const next = (this.tokens.get(channel) ?? 0) + 1;
    this.tokens.set(channel, next);
    return {
      token: next,
      isCurrent: () => this.tokens.get(channel) === next,
    };
  }

  invalidate(channel: string): number {
    const next = (this.tokens.get(channel) ?? 0) + 1;
    this.tokens.set(channel, next);
    return next;
  }

  current(channel: string): number {
    return this.tokens.get(channel) ?? 0;
  }
}

export interface ScopedChatState {
  messagesByScope: Record<string, ChatMessage[]>;
  draftByScope: Record<string, string>;
  liveEventsByScope: Record<string, AgentTurnEvent[]>;
  activeTurnByScope: Record<string, string | null>;
}

export function createScopedChatState(): ScopedChatState {
  return {
    messagesByScope: {},
    draftByScope: {},
    liveEventsByScope: {},
    activeTurnByScope: {},
  };
}

export function setScopedChatDraft(
  state: ScopedChatState,
  scope: string,
  draft: string,
): ScopedChatState {
  return {
    ...state,
    draftByScope: { ...state.draftByScope, [scope]: draft },
  };
}

export function beginScopedChatTurn(
  state: ScopedChatState,
  scope: string,
  turnId: string,
  userMessage: ChatMessage,
): ScopedChatState {
  const existing = state.messagesByScope[scope] ?? [];
  return {
    ...state,
    messagesByScope: {
      ...state.messagesByScope,
      [scope]: [...existing, userMessage],
    },
    liveEventsByScope: {
      ...state.liveEventsByScope,
      [scope]: [],
    },
    activeTurnByScope: {
      ...state.activeTurnByScope,
      [scope]: turnId,
    },
  };
}

export function finishScopedChatTurn(
  state: ScopedChatState,
  scope: string,
  turnId: string,
  assistantMessage?: ChatMessage,
): ScopedChatState {
  const existing = state.messagesByScope[scope] ?? [];
  const nextMessages = assistantMessage ? [...existing, assistantMessage] : existing;
  const isActiveTurn = state.activeTurnByScope[scope] === turnId;
  return {
    ...state,
    messagesByScope: {
      ...state.messagesByScope,
      [scope]: nextMessages,
    },
    liveEventsByScope: isActiveTurn
      ? { ...state.liveEventsByScope, [scope]: [] }
      : state.liveEventsByScope,
    activeTurnByScope: isActiveTurn
      ? { ...state.activeTurnByScope, [scope]: null }
      : state.activeTurnByScope,
  };
}

/**
 * Accept a live interactive chat SSE event ONLY when it matches this tab's `client_id`,
 * has `source === 'chat'`, and matches the active turn for its originating study scope.
 * Never lets Auto Mode turn events or another tab's/study's turn events bleed into chat.
 */
export function acceptScopedChatSseEvent(
  state: ScopedChatState,
  payload: ChatSsePayload,
  tabClientId: string,
): ScopedChatState {
  if (!payload || payload.source !== 'chat' || !payload.event) return state;
  if (payload.client_id !== tabClientId) return state;
  const scope = studyScopeKey(payload.study_id ?? null);
  const activeTurn = state.activeTurnByScope[scope];
  if (!activeTurn || !payload.turn_id || payload.turn_id !== activeTurn) return state;
  const prev = state.liveEventsByScope[scope] ?? [];
  return {
    ...state,
    liveEventsByScope: {
      ...state.liveEventsByScope,
      [scope]: [...prev.slice(-15), payload.event],
    },
  };
}

export interface ScopedSteeringState {
  draftByStudy: Record<string, string>;
}

export function createScopedSteeringState(): ScopedSteeringState {
  return { draftByStudy: {} };
}

export function setScopedSteeringDraft(
  state: ScopedSteeringState,
  studyId: string,
  note: string,
): ScopedSteeringState {
  return {
    draftByStudy: { ...state.draftByStudy, [studyId]: note },
  };
}

/**
 * Clear a study's steering draft ONLY when submission succeeded AND the draft has not been edited since submission.
 * On submission failure, the exact unsent steering note is retained in place.
 */
export function commitScopedSteeringResult(
  state: ScopedSteeringState,
  studyId: string,
  submittedNote: string,
  succeeded: boolean,
): ScopedSteeringState {
  if (!succeeded) return state;
  const current = state.draftByStudy[studyId] ?? '';
  if (current.trim() !== submittedNote.trim()) return state;
  return {
    draftByStudy: { ...state.draftByStudy, [studyId]: '' },
  };
}

export function shouldAcceptPreparedApproval(
  currentStudyId: string | null,
  originStudyId: string,
  requestToken: number,
  currentToken: number,
): boolean {
  return currentStudyId === originStudyId && requestToken === currentToken;
}

export function filterStudyLedgerEvent(
  ev: LedgerEvent,
  selectedStudyId: string | null,
  studyRunIds: ReadonlySet<string>,
  studyJobIds: ReadonlySet<string>,
): boolean {
  if (!selectedStudyId) return false;
  return (
    ev.aggregate_id === selectedStudyId ||
    studyRunIds.has(ev.aggregate_id) ||
    studyJobIds.has(ev.aggregate_id)
  );
}

export interface AutoModeDisplayState {
  label: string;
  badgeClass: 'badge-ok' | 'badge-warn' | 'badge-accent';
  isRunning: boolean;
  isPaused: boolean;
  isStopping: boolean;
  isLoopActive: boolean;
  canStart: boolean;
}

export function resolveAutoModeDisplay(
  study: StudySummary | null,
  readiness: StudyReadinessReport | null,
  autoMode: LiveAutoModeStatus | null,
): AutoModeDisplayState {
  const isStopping = Boolean(autoMode?.stopping || autoMode?.state === 'stopping');
  const isLoopActive = Boolean(autoMode?.loop_active || autoMode?.running || isStopping);
  const isAwaitingUnlock = study?.status === 'paused_awaiting_approval';
  const isStudyPaused = study?.status === 'paused';
  const isPaused = !isStopping && (isStudyPaused || isAwaitingUnlock || Boolean(autoMode?.paused || autoMode?.state === 'paused'));
  const isRunning = !isStopping && !isPaused && Boolean(autoMode?.running && autoMode?.state === 'running');
  const canStart = Boolean(study && readiness?.can_start_auto_mode && !isLoopActive && !isPaused);

  if (isStopping) {
    return {
      label: 'Auto Mode Stopping',
      badgeClass: 'badge-warn',
      isRunning: false,
      isPaused: false,
      isStopping: true,
      isLoopActive: true,
      canStart: false,
    };
  }
  if (isAwaitingUnlock) {
    return {
      label: isLoopActive ? 'Auto Mode Paused (Unlock)' : 'Awaiting Unlock Approval',
      badgeClass: 'badge-warn',
      isRunning: false,
      isPaused: true,
      isStopping: false,
      isLoopActive,
      canStart: false,
    };
  }
  if (isPaused) {
    return {
      label: isLoopActive ? 'Auto Mode Paused' : 'Study: paused',
      badgeClass: 'badge-warn',
      isRunning: false,
      isPaused: true,
      isStopping: false,
      isLoopActive,
      canStart: false,
    };
  }
  if (isRunning) {
    return {
      label: 'Auto Mode Running',
      badgeClass: 'badge-ok',
      isRunning: true,
      isPaused: false,
      isStopping: false,
      isLoopActive: true,
      canStart: false,
    };
  }
  return {
    label: study ? `Study: ${study.status}` : 'Idle',
    badgeClass: 'badge-accent',
    isRunning: false,
    isPaused: false,
    isStopping: false,
    isLoopActive,
    canStart,
  };
}
