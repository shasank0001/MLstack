import type {
  AgentTurnEvent,
  AggregationPoint,
  ChatMessage,
  ChatSsePayload,
  ComparisonResponse,
  LedgerEvent,
  LiveAutoModeStatus,
  RunDetailResponse,
  RunDiffResponse,
  RunLogsResponse,
  StudyReadinessReport,
  StudySummary,
} from './types.js';

export const ONBOARDING_SCOPE = '__onboarding__';

export function studyScopeKey(studyId: string | null | undefined): string {
  return studyId && studyId.trim() ? `study:${studyId.trim()}` : ONBOARDING_SCOPE;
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
  if (state.activeTurnByScope[scope] !== turnId) return state;
  const nextMessages = assistantMessage ? [...existing, assistantMessage] : existing;

  return {
    ...state,
    messagesByScope: {
      ...state.messagesByScope,
      [scope]: nextMessages,
    },
    liveEventsByScope: { ...state.liveEventsByScope, [scope]: [] },
    activeTurnByScope: { ...state.activeTurnByScope, [scope]: null },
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
  // EventSource preserves order. After a gap keep the contiguous prefix until
  // the canonical HTTP result arrives, never splice unrelated text together.
  if (payload.sequence !== undefined && payload.sequence !== prev.length + 1) return state;
  return {
    ...state,
    liveEventsByScope: {
      ...state.liveEventsByScope,
      [scope]: [...prev, payload.event],
    },
  };
}

export interface SteeringSubmitStatus {
  state: 'idle' | 'pending' | 'saved' | 'failed';
  message?: string;
}

export interface ScopedSteeringState {
  draftByStudy: Record<string, string>;
  statusByStudy: Record<string, SteeringSubmitStatus>;
}

export function steeringScopeKey(projectId: string, studyId: string): string {
  return JSON.stringify([projectId, studyId]);
}

export function createScopedSteeringState(): ScopedSteeringState {
  return { draftByStudy: {}, statusByStudy: {} };
}

export function setScopedSteeringDraft(
  state: ScopedSteeringState,
  studyScope: string,
  note: string,
): ScopedSteeringState {
  const prevStatus = state.statusByStudy[studyScope];
  return {
    draftByStudy: { ...state.draftByStudy, [studyScope]: note },
    statusByStudy:
      prevStatus && prevStatus.state !== 'pending'
        ? { ...state.statusByStudy, [studyScope]: { state: 'idle' } }
        : state.statusByStudy,
  };
}

export function beginScopedSteeringSubmit(
  state: ScopedSteeringState,
  studyScope: string,
): ScopedSteeringState {
  return {
    ...state,
    statusByStudy: {
      ...state.statusByStudy,
      [studyScope]: { state: 'pending', message: 'Saving steering note…' },
    },
  };
}

/**
 * Clear a study's steering draft ONLY when submission succeeded AND the draft has not been edited since submission.
 * On submission failure, the exact unsent steering note is retained in place.
 */
export function commitScopedSteeringResult(
  state: ScopedSteeringState,
  studyScope: string,
  submittedNote: string,
  succeeded: boolean,
  message?: string,
): ScopedSteeringState {
  const nextStatus: SteeringSubmitStatus = succeeded
    ? { state: 'saved', message: message ?? 'Saved for next agent turn' }
    : { state: 'failed', message: message ?? 'Failed to save steering note' };
  if (!succeeded) {
    return {
      ...state,
      statusByStudy: { ...state.statusByStudy, [studyScope]: nextStatus },
    };
  }
  const current = state.draftByStudy[studyScope] ?? '';
  const shouldClear = current.trim() === submittedNote.trim();
  return {
    draftByStudy: shouldClear ? { ...state.draftByStudy, [studyScope]: '' } : state.draftByStudy,
    statusByStudy: { ...state.statusByStudy, [studyScope]: nextStatus },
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

export interface RunEvidenceOwner {
  studyId: string | null;
  runId: string;
}

export interface ScopedRunEvidenceState {
  owner: RunEvidenceOwner | null;
  loading: boolean;
  diff: RunDiffResponse | null;
  logs: RunLogsResponse | null;
  diffError: string | null;
  logsError: string | null;
}

export interface ResolvedRunEvidenceView {
  loading: boolean;
  diff: RunDiffResponse | null;
  logs: RunLogsResponse | null;
  diffError: string | null;
  logsError: string | null;
}

export function createEmptyRunEvidenceState(): ScopedRunEvidenceState {
  return {
    owner: null,
    loading: false,
    diff: null,
    logs: null,
    diffError: null,
    logsError: null,
  };
}

export function clearRunEvidenceState(): ScopedRunEvidenceState {
  return createEmptyRunEvidenceState();
}

export function beginRunEvidenceLoad(
  studyId: string | null,
  runId: string,
): ScopedRunEvidenceState {
  return {
    owner: { studyId, runId },
    loading: true,
    diff: null,
    logs: null,
    diffError: null,
    logsError: null,
  };
}

export type RunSelectionTransition =
  | {
      changed: false;
      selectedRunId: string | null;
      evidence: ScopedRunEvidenceState | null;
    }
  | {
      changed: true;
      selectedRunId: string | null;
      evidence: ScopedRunEvidenceState;
    };

/**
 * Apply a lineage-node run selection transition idempotently.
 * Re-selecting the currently selected run (whether its evidence load is in-flight or already resolved)
 * is a strict no-op: it preserves the active epoch token and current evidence state.
 */
export function applyRunSelectionChange(params: {
  currentStudyId: string | null;
  currentRunId: string | null;
  nextRunId: string | null;
  currentEvidence?: ScopedRunEvidenceState;
  epochGuard: AsyncEpochGuard;
}): RunSelectionTransition {
  if (params.nextRunId === params.currentRunId) {
    return {
      changed: false,
      selectedRunId: params.currentRunId,
      evidence: params.currentEvidence ?? null,
    };
  }
  params.epochGuard.invalidate('runDetails');
  return {
    changed: true,
    selectedRunId: params.nextRunId,
    evidence: params.nextRunId
      ? beginRunEvidenceLoad(params.currentStudyId, params.nextRunId)
      : clearRunEvidenceState(),
  };
}

export function commitRunEvidenceResult(params: {
  currentStudyId: string | null;
  currentRunId: string | null;
  originStudyId: string | null;
  targetRunId: string;
  requestToken: number;
  currentToken: number;
  diff: RunDiffResponse | null;
  logs: RunLogsResponse | null;
  diffError?: string | null;
  logsError?: string | null;
}): ScopedRunEvidenceState | null {
  if (
    params.requestToken !== params.currentToken ||
    params.currentStudyId !== params.originStudyId ||
    params.currentRunId !== params.targetRunId
  ) {
    return null;
  }
  const diffMatches = params.diff && params.diff.run_id === params.targetRunId ? params.diff : null;
  const logsMatches = params.logs && params.logs.run_id === params.targetRunId ? params.logs : null;
  const diffError =
    params.diffError ??
    (params.diff && params.diff.run_id !== params.targetRunId
      ? `Run diff owner mismatch (expected ${params.targetRunId})`
      : null);
  const logsError =
    params.logsError ??
    (params.logs && params.logs.run_id !== params.targetRunId
      ? `Run logs owner mismatch (expected ${params.targetRunId})`
      : null);
  return {
    owner: { studyId: params.originStudyId, runId: params.targetRunId },
    loading: false,
    diff: diffMatches,
    logs: logsMatches,
    diffError,
    logsError,
  };
}

/**
 * Resolve run diff & logs strictly for the current (selectedStudyId, selectedRunId) selection.
 * Never exposes a previously selected run's evidence under a newly selected run while loading or on race/error.
 */
export function resolveRunEvidenceForSelection(
  state: ScopedRunEvidenceState,
  selectedStudyId: string | null,
  selectedRunId: string | null,
): ResolvedRunEvidenceView {
  if (!selectedRunId) {
    return { loading: false, diff: null, logs: null, diffError: null, logsError: null };
  }
  if (
    !state.owner ||
    state.owner.studyId !== selectedStudyId ||
    state.owner.runId !== selectedRunId
  ) {
    return { loading: true, diff: null, logs: null, diffError: null, logsError: null };
  }
  const diff = state.diff && state.diff.run_id === selectedRunId ? state.diff : null;
  const logs = state.logs && state.logs.run_id === selectedRunId ? state.logs : null;
  return {
    loading: state.loading,
    diff,
    logs,
    diffError: state.diffError,
    logsError: state.logsError,
  };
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
  if (autoMode?.queue_reason && !isPaused) {
    return { label: 'Auto Mode Queued', badgeClass: 'badge-warn', isRunning: false,
      isPaused: false, isStopping: false, isLoopActive: true, canStart: false };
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

export function conversationKey(t: { project_id: string; study_id: string | null; id: string }) {
  return JSON.stringify([t.project_id, t.study_id, t.id]);
}

/** Documented bounded live-refresh constants for active runs in the Experiment Inspector. */
export const LIVE_RUN_POLL_INTERVAL_MS = 2000;
export const LIVE_RUN_MAX_CONSECUTIVE_ERRORS = 3;

export interface RunDetailOwner {
  projectId: string;
  studyId: string | null;
  runId: string;
}

export interface ScopedRunDetailState {
  owner: RunDetailOwner | null;
  loading: boolean;
  refreshing: boolean;
  detail: RunDetailResponse | null;
  error: string | null;
  consecutiveErrors: number;
  pollingPaused: boolean;
}

export function createEmptyRunDetailState(): ScopedRunDetailState {
  return {
    owner: null,
    loading: false,
    refreshing: false,
    detail: null,
    error: null,
    consecutiveErrors: 0,
    pollingPaused: false,
  };
}

export function beginRunDetailLoad(
  prev: ScopedRunDetailState,
  owner: RunDetailOwner,
  isBackgroundRefresh = false,
): ScopedRunDetailState {
  const sameOwner =
    prev.owner !== null &&
    prev.owner.projectId === owner.projectId &&
    prev.owner.studyId === owner.studyId &&
    prev.owner.runId === owner.runId;
  if (isBackgroundRefresh && sameOwner && prev.detail) {
    return {
      ...prev,
      refreshing: true,
    };
  }
  return {
    owner,
    loading: true,
    refreshing: false,
    detail: null,
    error: null,
    consecutiveErrors: 0,
    pollingPaused: false,
  };
}

export function commitRunDetailResult(params: {
  currentProjectId: string;
  currentStudyId: string | null;
  currentRunId: string | null;
  originProjectId: string;
  originStudyId: string | null;
  targetRunId: string;
  requestToken: number;
  currentToken: number;
  detail: RunDetailResponse;
}): ScopedRunDetailState | null {
  if (
    params.requestToken !== params.currentToken ||
    params.currentProjectId !== params.originProjectId ||
    params.currentStudyId !== params.originStudyId ||
    params.currentRunId !== params.targetRunId
  ) {
    return null;
  }
  if (params.detail.run.id !== params.targetRunId) {
    return {
      owner: { projectId: params.originProjectId, studyId: params.originStudyId, runId: params.targetRunId },
      loading: false,
      refreshing: false,
      detail: null,
      error: `Run detail owner mismatch (expected ${params.targetRunId})`,
      consecutiveErrors: LIVE_RUN_MAX_CONSECUTIVE_ERRORS,
      pollingPaused: true,
    };
  }
  if (params.originStudyId !== null && params.detail.run.study_id !== params.originStudyId) {
    return {
      owner: { projectId: params.originProjectId, studyId: params.originStudyId, runId: params.targetRunId },
      loading: false,
      refreshing: false,
      detail: null,
      error: `Run ${params.targetRunId} does not belong to study ${params.originStudyId}`,
      consecutiveErrors: LIVE_RUN_MAX_CONSECUTIVE_ERRORS,
      pollingPaused: true,
    };
  }
  return {
    owner: { projectId: params.originProjectId, studyId: params.originStudyId, runId: params.targetRunId },
    loading: false,
    refreshing: false,
    detail: params.detail,
    error: null,
    consecutiveErrors: 0,
    pollingPaused: false,
  };
}

export function commitRunDetailError(params: {
  prev: ScopedRunDetailState;
  currentProjectId: string;
  currentStudyId: string | null;
  currentRunId: string | null;
  originProjectId: string;
  originStudyId: string | null;
  targetRunId: string;
  requestToken: number;
  currentToken: number;
  error: string;
  maxErrors?: number;
}): ScopedRunDetailState | null {
  if (
    params.requestToken !== params.currentToken ||
    params.currentProjectId !== params.originProjectId ||
    params.currentStudyId !== params.originStudyId ||
    params.currentRunId !== params.targetRunId
  ) {
    return null;
  }
  const sameOwner =
    params.prev.owner !== null &&
    params.prev.owner.projectId === params.originProjectId &&
    params.prev.owner.studyId === params.originStudyId &&
    params.prev.owner.runId === params.targetRunId;
  const maxErrors = params.maxErrors ?? LIVE_RUN_MAX_CONSECUTIVE_ERRORS;
  const consecutiveErrors = (sameOwner ? params.prev.consecutiveErrors : 0) + 1;
  return {
    owner: { projectId: params.originProjectId, studyId: params.originStudyId, runId: params.targetRunId },
    loading: false,
    refreshing: false,
    detail: sameOwner ? params.prev.detail : null,
    error: params.error,
    consecutiveErrors,
    pollingPaused: consecutiveErrors >= maxErrors,
  };
}

export function resolveRunDetailForSelection(
  state: ScopedRunDetailState,
  projectId: string,
  studyId: string | null,
  runId: string | null,
): ScopedRunDetailState {
  if (!runId) return createEmptyRunDetailState();
  if (
    !state.owner ||
    state.owner.projectId !== projectId ||
    state.owner.studyId !== studyId ||
    state.owner.runId !== runId
  ) {
    return {
      owner: { projectId, studyId, runId },
      loading: true,
      refreshing: false,
      detail: null,
      error: null,
      consecutiveErrors: 0,
      pollingPaused: false,
    };
  }
  if (state.detail && (state.detail.run.id !== runId || (studyId !== null && state.detail.run.study_id !== studyId))) {
    return {
      ...state,
      detail: null,
      error: `Run detail owner mismatch (expected ${runId})`,
    };
  }
  return state;
}

export function shouldPollRunDetail(params: {
  panelVisible: boolean;
  pageVisible: boolean;
  detail: RunDetailResponse | null;
  consecutiveErrors: number;
  maxErrors?: number;
}): boolean {
  if (!params.panelVisible || !params.pageVisible) return false;
  if (!params.detail || !params.detail.live) return false;
  return params.consecutiveErrors < (params.maxErrors ?? LIVE_RUN_MAX_CONSECUTIVE_ERRORS);
}

export interface ComparisonOwner {
  projectId: string;
  studyId: string | null;
  baselineIds: string[];
  candidateIds: string[];
  aggregation: AggregationPoint;
}

export interface ScopedComparisonState {
  owner: ComparisonOwner | null;
  loading: boolean;
  result: ComparisonResponse | null;
  error: string | null;
}

export function createEmptyComparisonState(): ScopedComparisonState {
  return { owner: null, loading: false, result: null, error: null };
}

function sameComparisonKey(a: ComparisonOwner | null, b: ComparisonOwner | null): boolean {
  if (!a || !b) return false;
  return (
    a.projectId === b.projectId &&
    a.studyId === b.studyId &&
    a.aggregation === b.aggregation &&
    a.baselineIds.length === b.baselineIds.length &&
    a.candidateIds.length === b.candidateIds.length &&
    a.baselineIds.every((id, idx) => id === b.baselineIds[idx]) &&
    a.candidateIds.every((id, idx) => id === b.candidateIds[idx])
  );
}

export function beginComparisonLoad(owner: ComparisonOwner): ScopedComparisonState {
  return { owner, loading: true, result: null, error: null };
}

export function commitComparisonResult(params: {
  currentOwner: ComparisonOwner | null;
  originOwner: ComparisonOwner;
  requestToken: number;
  currentToken: number;
  result: ComparisonResponse | null;
  error: string | null;
}): ScopedComparisonState | null {
  if (params.requestToken !== params.currentToken || !sameComparisonKey(params.currentOwner, params.originOwner)) {
    return null;
  }
  return {
    owner: params.originOwner,
    loading: false,
    result: params.result,
    error: params.error,
  };
}

export function resolveComparisonForSelection(
  state: ScopedComparisonState,
  currentOwner: ComparisonOwner | null,
): ScopedComparisonState {
  if (!currentOwner) return createEmptyComparisonState();
  if (!sameComparisonKey(state.owner, currentOwner)) {
    return { owner: currentOwner, loading: false, result: null, error: null };
  }
  return state;
}
