import { ActivityContext } from './workspace-tools.js';
import { AdaptiveNavigation, useAdaptiveNavigation } from './AdaptiveNavigation.js';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BellOff, GitBranch, Plus, RefreshCw, Save, X } from 'lucide-react';
import { VersionA } from './VersionA.js';
import { getResolvedApiBaseUrl, projectApi, request, RequestError } from './api.js';
import { OpenInIdeButton } from './components/OpenInIdeButton.js';
import { AutoActivity } from './components/AutoActivity.js';
import { AutoModeBar } from './components/AutoModeBar.js';
import type { RunEvidenceTab } from './components/RunEvidence.js';
import type { ExperimentInspectorProps } from './components/ExperimentInspector.js';
import { ReplicationPlan } from './components/ReplicationPlan.js';
import { ComparisonMetrics } from './components/ComparisonMetrics.js';
import { RunLaunch } from './components/RunLaunch.js';
import { ReadinessCard } from './components/ReadinessCard.js';
import { RecoveryBanner } from './components/RecoveryBanner.js';
import { ErrorBoundary } from './components/ui/ErrorBoundary.js';
import { ConnectionStatusDot } from './components/ui/ConnectionStatusDot.js';
import { NotificationToasts } from './components/ui/NotificationToasts.js';
import { LoadingState, PageEmptyState, PageEmptyTile, PageEmptyTiles } from './components/ui/PanelState.js';
import {
  buildSseStreamUrl,
  connectionReducer,
  createInitialConnectionState,
  type ConnectionState,
} from './connection.js';
import {
  providerMemoryKey,
  recallProviderPick,
  rememberProviderPick,
  type ProviderModelMemory,
} from './provider-models.js';
import {
  classifyAutoModeSseNotification,
  classifyLedgerSseNotification,
  dispatchBrowserNotification,
  getDesktopBridge,
  requestBrowserNotificationPermission,
  type WorkbenchNotification,
} from './notifications.js';
import {
  applyEditReviewOpen,
  applyEditReviewResolved,
  createEmptyEditReviewQueue,
  reconcileEditReviewSnapshot,
  removeEditReviewsForTurn,
  type EditReviewQueueState,
} from './edit-review-queue.js';
import {
  acceptScopedChatSseEvent,
  applyRunSelectionChange,
  AsyncEpochGuard,
  beginComparisonLoad,
  beginRunDetailLoad,
  beginRunEvidenceLoad,
  beginScopedChatTurn,
  beginScopedSteeringSubmit,
  clearRunEvidenceState,
  commitComparisonResult,
  commitRunDetailError,
  commitRunDetailResult,
  commitRunEvidenceResult,
  commitScopedSteeringResult,
  createEmptyComparisonState,
  createEmptyRunDetailState,
  createEmptyRunEvidenceState,
  createScopedChatState,
  createScopedSteeringState,
  finishScopedChatTurn,
  LIVE_RUN_POLL_INTERVAL_MS,
  resolveComparisonForSelection,
  resolveRunDetailForSelection,
  resolveRunEvidenceForSelection,
  setScopedChatDraft,
  setScopedSteeringDraft,
  shouldPollRunDetail,
  steeringScopeKey,
  studyScopeKey,
  type ComparisonOwner,
  type ScopedComparisonState,
  type ScopedRunDetailState,
  type ScopedRunEvidenceState,
  conversationKey,
} from './state.js';
import type {
  AgentMode,
  AgentSessionConfig,
  AggregationPoint,
  ChatAttachmentInput,
  ChatMessage,
  ChatEditReviewResolvedPayload,
  ChatPresetsResponse,
  ChatSsePayload,
  ChatTurnSendOptions,
  Conversation,
  PendingChatEditReview,
  DecisionReportResponse,
  DesktopEditorInfo,
  HealthResponse,
  LedgerEvent,
  PaletteWorkspaceAction,
  PreparedApplyApprovalResponse,
  PreparedStudyApprovalResponse,
  PreparedUnlockApprovalResponse,
  ProviderSummary,
  RunListItem,
  StatusResponse,
  SteeringSubmitStatus,
  StudyAgentConfig,
  StudyOverviewItem,
  StudyReadinessReport,
  StudyWorkspaceProps,
  Thread,
  WorkspacePaletteContribution,
} from './types.js';

function createTurnId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `turn-${crypto.randomUUID()}`;
  }
  return `turn-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

const ExperimentInspector = React.lazy(async () => ({
  default: (await import('./components/ExperimentInspector.js')).ExperimentInspector,
}));
const EvidenceAndDecision = React.lazy(async () => ({
  default: (await import('./components/EvidenceAndDecision.js')).EvidenceAndDecision,
}));
const StudyCharts = React.lazy(() => import('./components/ChartsAndTree.js'));
const AgentChat = React.lazy(() => import('./components/AgentChat.js'));

export function App() {
  return (
    <VersionA
      render={props => (
        <WorkspaceStage
          key={conversationKey(props.thread)}
          projectId={props.thread.project_id}
          projectRoot={props.projectRoot}
          editors={props.editors}
          studyId={props.thread.study_id}
          thread={props.thread}
          tab={props.tab}
          access={props.access}
          temporary={props.temporary}
          initialized={props.initialized}
          theme={props.dark ? 'dark' : 'light'}
          drafts={props.drafts}
          pending={props.pending}
          steeringDrafts={props.steeringDrafts}
          steeringStatus={props.steeringStatus}
          notificationsEnabled={props.notificationsEnabled}
          onToggleNotifications={props.onToggleNotifications}
          onOpenStudyDashboard={props.onOpenStudyDashboard}
          onOpenPalette={props.onOpenPalette}
          providerRevision={props.providerRevision}
          onOpenProviders={props.onOpenProviders}
          onRegisterPaletteActions={props.onRegisterPaletteActions}
          linkedThreads={props.linkedThreads}
          projectStudies={props.projectStudies}
          onCreateStudy={props.onCreateStudy}
          onSetupProject={props.onSetupProject}
          onSelectThread={props.onSelectThread}
          onNewStudyThread={props.onNewStudyThread}
        />
      )}
      renderStudy={(props: StudyWorkspaceProps) => (
        <WorkspaceStage
          remoteMonitor={props.remoteMonitor}
          key={`study-view:${Boolean(props.remoteMonitor)}:${props.projectId}:${props.studyId}`}
          projectId={props.projectId}
          projectRoot={props.projectRoot}
          editors={props.editors}
          studyId={props.studyId}
          studyOverview={props.studyOverview}
          thread={null}
          tab={props.tab}
          access={props.access}
          temporary={props.temporary}
          initialized={props.initialized}
          theme={props.dark ? 'dark' : 'light'}
          steeringDrafts={props.steeringDrafts}
          steeringStatus={props.steeringStatus}
          notificationsEnabled={props.notificationsEnabled}
          onToggleNotifications={props.onToggleNotifications}
          onOpenPalette={props.onOpenPalette}
          providerRevision={props.providerRevision}
          onOpenProviders={props.onOpenProviders}
          onRegisterPaletteActions={props.onRegisterPaletteActions}
          linkedThreads={props.linkedThreads}
          projectStudies={props.projectStudies}
          onCreateStudy={props.onCreateStudy}
          onSetupProject={props.onSetupProject}
          onSelectThread={props.onSelectThread}
          onNewStudyThread={props.onNewStudyThread}
        />
      )}
    />
  );
}

interface WorkspaceStageProps {
  remoteMonitor?: boolean;
  projectId: string;
  projectRoot?: string;
  editors?: DesktopEditorInfo[];
  studyId: string | null;
  studyOverview?: StudyOverviewItem;
  thread: Thread | null;
  tab: string;
  access: string;
  temporary: boolean;
  initialized?: boolean;
  theme?: 'dark' | 'light';
  drafts?: Conversation['drafts'];
  pending?: Conversation['pending'];
  steeringDrafts?: Map<string, string>;
  steeringStatus?: Map<string, SteeringSubmitStatus>;
  notificationsEnabled?: boolean;
  onToggleNotifications?: () => void;
  onOpenStudyDashboard?: (studyId: string) => void;
  onOpenPalette?: () => void;
  providerRevision?: number;
  onOpenProviders?: () => void;
  onRegisterPaletteActions?: (contribution: WorkspacePaletteContribution | null) => void;
  linkedThreads?: Array<{ id: string; title: string; archived: number; responding: boolean }>;
  projectStudies?: StudyOverviewItem[];
  onCreateStudy?: () => void;
  onSetupProject?: () => void;
  onSelectThread?: (threadId: string) => void;
  onNewStudyThread?: (studyId: string) => void;
}

function WorkspaceStage({
  remoteMonitor = false,
  projectId,
  projectRoot,
  editors = [],
  studyId,
  studyOverview,
  thread,
  tab,
  access,
  temporary,
  initialized = true,
  theme = 'dark',
  drafts,
  pending,
  steeringDrafts,
  steeringStatus,
  notificationsEnabled = true,
  onToggleNotifications,
  onOpenStudyDashboard,
  onOpenPalette,
  providerRevision,
  onOpenProviders,
  onRegisterPaletteActions,
  linkedThreads = [],
  projectStudies = [],
  onCreateStudy,
  onSetupProject,
  onSelectThread,
  onNewStudyThread,
}: WorkspaceStageProps) {
  const isStudyFirst = thread === null;
  const selectedStudyId = thread ? thread.study_id : studyId;
  const key = thread ? conversationKey(thread) : `study-only:${projectId}:${selectedStudyId ?? ''}`;
  const api = useMemo(
    () => projectApi(projectId, tab, thread?.id ?? null, selectedStudyId),
    [projectId, thread?.id, selectedStudyId, tab],
  );
  const {
    applyStudyRun,
    approveStudy,
    approveUnlock,
    cancelChatTurn,
    cancelRun,
    checkProvider,
    fetchCompare,
    fetchDecisionReport,
    fetchHealth,
    fetchReadiness,
    fetchRunDetail,
    fetchRunDiff,
    fetchRunLogs,
    fetchRuns,
    fetchStatus,
    fetchAgentOptions,
    fetchProviders,
    fetchStudyAgentConfig,
    saveStudyAgentConfig,
    studyDraft,
    handoffStudy,
    pauseStudy,
    prepareApplyStudyRun,
    prepareApproveStudy,
    prepareApproveUnlock,
    rejectUnlock,
    resumeStudy,
    sendChatTurn,
    fetchChatPresets,
    listChatEditReviews,
    decideChatEditReview,
    startAutoMode,
    steerStudy,
    stopAutoMode,
  } = api;

  const local = thread && drafts ? drafts.get(key) : undefined;
  const [unsaved, setUnsaved] = useState(Boolean(thread && (thread.unsaved || local)));
  const [remoteBusy, setRemoteBusy] = useState(
    Boolean(thread && ((pending?.has(key) ?? false) || thread.messages.some(m => m.status === 'running'))),
  );
  const [editReviewQueue, setEditReviewQueue] = useState<EditReviewQueueState>(() => createEmptyEditReviewQueue());
  const pendingEditReviews = editReviewQueue.reviews;
  const [chatPresets, setChatPresets] = useState<ChatPresetsResponse | null>(null);
  const scope = studyScopeKey(selectedStudyId);
  useEffect(() => {
    let active = true;
    void fetchChatPresets()
      .then(res => {
        if (active && res && Array.isArray(res.workflows) && Array.isArray(res.profiles)) {
          setChatPresets(res);
        }
      })
      .catch(() => {});
    return () => { active = false; };
  }, [fetchChatPresets]);
  useEffect(() => () => { if (!remoteMonitor) void api.invalidate().catch(() => {}); }, [api, remoteMonitor]);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [defaultProvider, setDefaultProvider] = useState<string>('');
  const [selectedProvider, setSelectedProvider] = useState<string>(() => local?.pick?.provider ?? thread?.provider ?? '');
  const [agentConfig, setAgentConfig] = useState<AgentSessionConfig | null>(null);
  const [agentConfigLoading, setAgentConfigLoading] = useState(false);
  const [agentOptionsRefreshNonce, setAgentOptionsRefreshNonce] = useState(0);
  const [selectedModel, setSelectedModel] = useState<string>(() => local?.pick?.model ?? thread?.model ?? '');
  const [selectedEffort, setSelectedEffort] = useState<string>(() => local?.pick?.effort ?? thread?.effort ?? '');
  const modelMemoryRef = useRef<ProviderModelMemory>(
    selectedModel || selectedEffort
      ? rememberProviderPick({}, selectedProvider, '', { model: selectedModel, effort: selectedEffort })
      : {},
  );
  const [studyAgentConfig, setStudyAgentConfig] = useState<StudyAgentConfig>({ provider: null, model: null, effort: null });
  const [configStatus, setConfigStatus] = useState<'loading' | 'saving' | 'ready' | 'failed'>('loading');
  const [configRetry, setConfigRetry] = useState(0);
  const [studyProviderSessionConfig, setStudyProviderSessionConfig] = useState<AgentSessionConfig | null>(null);
  const [studyProviderConfigLoading, setStudyProviderConfigLoading] = useState(false);
  const [studyOptionsRefreshNonce, setStudyOptionsRefreshNonce] = useState(0);
  const selectedProviderRef = useRef(selectedProvider);
  const defaultProviderRef = useRef(defaultProvider);
  selectedProviderRef.current = selectedProvider;
  defaultProviderRef.current = defaultProvider;
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [loadedStudyId, setLoadedStudyId] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<StudyReadinessReport | null>(null);
  const [readinessError, setReadinessError] = useState<string | null>(null);
  const [runs, setRuns] = useState<RunListItem[]>([]);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [decision, setDecision] = useState<DecisionReportResponse | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runEvidenceTab, setRunEvidenceTab] = useState<RunEvidenceTab>('metrics');
  const [runEvidence, setRunEvidence] = useState<ScopedRunEvidenceState>(createEmptyRunEvidenceState);
  const runEvidenceRef = useRef<ScopedRunEvidenceState>(runEvidence);
  runEvidenceRef.current = runEvidence;
  const [fullDiffRequestedRunId, setFullDiffRequestedRunId] = useState<string | null>(null);
  const [diffAgainst, setDiffAgainst] = useState<'parent' | 'base'>('parent');
  const diffAgainstRef = useRef<'parent' | 'base'>(diffAgainst);
  diffAgainstRef.current = diffAgainst;
  const [runDetailState, setRunDetailState] = useState<ScopedRunDetailState>(createEmptyRunDetailState);
  const [compareBaselineId, setCompareBaselineId] = useState('');
  const [compareCandidateId, setCompareCandidateId] = useState('');
  const [compareAggregation, setCompareAggregation] = useState<AggregationPoint>('final');
  const [comparisonState, setComparisonState] = useState<ScopedComparisonState>(createEmptyComparisonState);
  const [notifications, setNotifications] = useState<WorkbenchNotification[]>([]);
  const [pageVisible, setPageVisible] = useState(
    () => (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'),
  );


  const [connectionState, setConnectionState] = useState<ConnectionState>(createInitialConnectionState);
  const connectionStateRef = useRef<ConnectionState>(connectionState);
  connectionStateRef.current = connectionState;
  const manualReconnectRef = useRef<(() => void) | null>(null);
  const handleReconnectNow = useCallback(() => {
    manualReconnectRef.current?.();
  }, []);
  const [modes, setModes] = useState<Record<string, AgentMode>>(() => ({
    [scope]: local?.mode ?? thread?.mode ?? 'discuss',
  }));
  const chatMode = modes[studyScopeKey(selectedStudyId)] ?? 'discuss';
  const [chatState, setChatState] = useState(() => ({
    ...createScopedChatState(),
    messagesByScope: thread ? { [scope]: thread.messages } : {},
    draftByScope: thread ? { [scope]: local?.draft ?? thread.draft } : {},
  }));
  const currentSteeringScope = selectedStudyId ? steeringScopeKey(projectId, selectedStudyId) : null;
  const [steeringState, setSteeringState] = useState(() => {
    const base = createScopedSteeringState();
    if (currentSteeringScope) {
      const savedDraft = steeringDrafts?.get(currentSteeringScope);
      if (savedDraft !== undefined) base.draftByStudy[currentSteeringScope] = savedDraft;
      const savedStatus = steeringStatus?.get(currentSteeringScope);
      if (savedStatus !== undefined) base.statusByStudy[currentSteeringScope] = savedStatus;
    }
    return base;
  });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const hasStudy = Boolean(selectedStudyId);
  const activeAutoMode = selectedStudyId ? (status?.auto_mode[selectedStudyId] ?? null) : null;
  const navigation = useAdaptiveNavigation({
    auto: activeAutoMode,
    enabled: hasStudy, studyId: selectedStudyId, projectId, hasThread: Boolean(thread),
    snapshot: loadedStudyId === selectedStudyId && !runsError ? runs : null,
    occupied: Boolean(busy || remoteBusy || chatState.activeTurnByScope[scope] ||
      chatState.draftByScope[scope] || selectedRunId || compareCandidateId),
  });
  const { page, open } = navigation;
  const reviewRequested = useRef(false);
  useEffect(() => {
    // Switching study destinations unmounts the dialog. Discard its daemon binding too.
    if (reviewRequested.current) {
      reviewRequested.current = false;
      void api.invalidate().catch(() => {});
    }
  }, [hasStudy, page, api]);
  const inspectorVisible = hasStudy && page === 'Runs';
  const tabClientIdRef = useRef<string>(tab);
  const syncRef = useRef<() => Promise<void>>(async () => {});
  const scheduleRefreshRef = useRef<() => void>(() => {});
  const pushNotificationRef = useRef<(note: WorkbenchNotification | null) => void>(() => {});
  const triggerAutoRunDetailRefreshRef = useRef<(eventType?: string) => void>(() => {});
  const selectedStudyIdRef = useRef<string | null>(null);
  const selectedRunIdRef = useRef<string | null>(null);
  const inspectorVisibleRef = useRef(inspectorVisible);
  const runEvidenceTabRef = useRef(runEvidenceTab);
  const pageVisibleRef = useRef(pageVisible);
  const runDetailStateRef = useRef(runDetailState);
  const compareOwnerRef = useRef<ComparisonOwner | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailInFlightRef = useRef(false);
  const detailPollTimerRef = useRef<number | null>(null);
  const evidenceAbortRef = useRef<AbortController | null>(null);
  const compareAbortRef = useRef<AbortController | null>(null);
  const epochGuardRef = useRef(new AsyncEpochGuard());
  const refreshTimerRef = useRef<number | null>(null);
  const seenNotificationsRef = useRef(new Set<string>());
  const notificationsEnabledRef = useRef(notificationsEnabled);
  const studyTitleRef = useRef<string | null>(studyOverview?.title ?? null);

  selectedStudyIdRef.current = selectedStudyId;
  selectedRunIdRef.current = selectedRunId;
  inspectorVisibleRef.current = inspectorVisible;
  runEvidenceTabRef.current = runEvidenceTab;
  pageVisibleRef.current = pageVisible;
  runDetailStateRef.current = runDetailState;
  notificationsEnabledRef.current = notificationsEnabled;

  const recordActivity = React.useContext(ActivityContext);
  const pushNotification = useCallback((note: WorkbenchNotification | null) => {
    if (!note) return;
    if (seenNotificationsRef.current.has(note.dedupeKey)) return;
    seenNotificationsRef.current.add(note.dedupeKey);
    if (seenNotificationsRef.current.size > 100) {
      const first = seenNotificationsRef.current.values().next().value;
      if (first) seenNotificationsRef.current.delete(first);
    }
    recordActivity({ ...note, projectId });
    setNotifications(prev => [...prev.slice(-4), note]);
    dispatchBrowserNotification(note, notificationsEnabledRef.current);
  }, [recordActivity, projectId]);

  const cancelPendingRunDetail = useCallback(() => {
    if (detailPollTimerRef.current !== null) {
      window.clearTimeout(detailPollTimerRef.current);
      detailPollTimerRef.current = null;
    }
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    detailInFlightRef.current = false;
    epochGuardRef.current.invalidate('runDetail');
  }, []);

  const cancelPendingRunEvidence = useCallback(() => {
    evidenceAbortRef.current?.abort();
    evidenceAbortRef.current = null;
    epochGuardRef.current.invalidate('runDetails');
  }, []);

  const cancelPendingComparison = useCallback(() => {
    compareAbortRef.current?.abort();
    compareAbortRef.current = null;
    compareOwnerRef.current = null;
    epochGuardRef.current.invalidate('compare');
    setComparisonState(createEmptyComparisonState());
  }, []);

  const refreshStudyDetails = useCallback(async (targetStudyId: string) => {
    const req = epochGuardRef.current.begin('studyDetails');
    const [readinessResult, decisionResult, runListResult] = await Promise.all([
      fetchReadiness(targetStudyId).then(
        data => ({ ok: true as const, data }),
        err => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
      ),
      fetchDecisionReport(targetStudyId).then(
        data => ({ ok: true as const, data }),
        err => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
      ),
      fetchRuns(targetStudyId).then(
        res => ({ ok: true as const, runs: res.runs }),
        err => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
      ),
    ]);
    if (!req.isCurrent() || selectedStudyIdRef.current !== targetStudyId) return;
    if (readinessResult.ok) {
      setReadiness(readinessResult.data);
      setReadinessError(null);
    } else {
      setReadiness(prev => (prev && prev.study_id === targetStudyId ? prev : null));
      setReadinessError(readinessResult.error);
    }
    if (decisionResult.ok) {
      setDecision(decisionResult.data);
      setDecisionError(null);
    } else {
      setDecision(prev => (prev && prev.report?.study_id === targetStudyId ? prev : null));
      setDecisionError(decisionResult.error);
    }
    if (runListResult.ok) {
      setRuns(runListResult.runs);
      setRunsError(null);
    } else {
      setRunsError(runListResult.error);
    }
    setLoadedStudyId(targetStudyId);
  }, [fetchReadiness, fetchDecisionReport, fetchRuns]);

  const refreshAll = useCallback(async () => {
    const req = epochGuardRef.current.begin('status');
    try {
      const [h, st] = await Promise.all([
        fetchHealth(),
        !initialized && !selectedStudyId
          ? Promise.resolve(null)
          : fetchStatus(selectedStudyId ?? undefined).catch(error => {
              if (selectedStudyId) throw error;
              return null;
            }),
      ]);
      if (!req.isCurrent()) return;
      setHealth(h);
      setStatus(st);
      const activeId = selectedStudyId;
      if (activeId) {
        await refreshStudyDetails(activeId);
      } else {
        epochGuardRef.current.invalidate('studyDetails');
        setLoadedStudyId(null);
        setReadiness(null);
        setReadinessError(null);
        setRuns(prev => (prev.length === 0 ? prev : []));
        setRunsError(null);
        setDecision(null);
        setDecisionError(null);
      }
    } catch (error) {
      if (!req.isCurrent()) return;
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  }, [fetchHealth, fetchStatus, refreshStudyDetails, initialized, selectedStudyId]);

  const handleSelectRun = useCallback((nextRunId: string | null) => {
    const transition = applyRunSelectionChange({
      currentStudyId: selectedStudyIdRef.current,
      currentRunId: selectedRunIdRef.current,
      nextRunId,
      epochGuard: epochGuardRef.current,
    });
    if (!transition.changed) return;
    selectedRunIdRef.current = transition.selectedRunId;
    setSelectedRunId(transition.selectedRunId);
    setFullDiffRequestedRunId(null);
    setDiffAgainst('parent');
    setRunEvidence(transition.evidence);
    setRunEvidenceTab('metrics');
  }, []);

  const changeRunEvidenceTab = useCallback((nextTab: RunEvidenceTab) => {
    if (runEvidenceTabRef.current !== nextTab) setRunEvidence(clearRunEvidenceState());
    setRunEvidenceTab(nextTab);
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void refreshAll();
    }, 250);
  }, [refreshAll]);

  useEffect(() => {
    setReadinessError(null);
    setDecisionError(null);
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (remoteMonitor) return;
    let active = true;
    void fetchProviders()
      .then(res => {
        if (!active || !res || !Array.isArray(res.providers)) return;
        setProviders(res.providers);
        setDefaultProvider(typeof res.default_provider === 'string' ? res.default_provider : '');
      })
      .catch(() => {
        /* Multi-provider list is optional for older servers. */
      });
    return () => {
      active = false;
    };
  }, [fetchProviders, remoteMonitor, providerRevision]);

  useEffect(() => {
    if (!thread) return;
    const targetProvider = selectedProvider || undefined;
    const req = epochGuardRef.current.begin('agentOptions');
    // Immediately clear stale catalog from any previous provider so it never bleeds across switches.
    setAgentConfig(null);
    setAgentConfigLoading(true);
    void fetchAgentOptions(targetProvider)
      .then(res => {
        if (!req.isCurrent() || (selectedProviderRef.current || undefined) !== targetProvider) return;
        // A catalog refresh must never replace an explicit choice with a default.
        setAgentConfig(res?.config ?? null);
        setAgentConfigLoading(false);
      })
      .catch(() => {
        if (!req.isCurrent() || (selectedProviderRef.current || undefined) !== targetProvider) return;
        setAgentConfig(null);
        setAgentConfigLoading(false);
      });
    return () => {
      epochGuardRef.current.invalidate('agentOptions');
    };
  }, [fetchAgentOptions, selectedProvider, agentOptionsRefreshNonce, thread?.id, providerRevision]);

  useEffect(() => {
    if (!selectedStudyId || remoteMonitor) {
      setStudyAgentConfig({ provider: null, model: null, effort: null });
      setStudyProviderSessionConfig(null);
      setStudyProviderConfigLoading(false);
      return;
    }
    let active = true;
    setConfigStatus('loading');
    void fetchStudyAgentConfig(selectedStudyId)
      .then(res => {
        if (!active) return;
        if (res.study_id !== selectedStudyId || !res.config) {
          setConfigStatus('failed');
          return;
        }
        setStudyAgentConfig(res.config);
        setConfigStatus('ready');
      })
      .catch(() => { if (active) setConfigStatus('failed'); });
    return () => {
      active = false;
    };
  }, [fetchStudyAgentConfig, selectedStudyId, remoteMonitor, configRetry]);

  useEffect(() => {
    if (!selectedStudyId || remoteMonitor) return;
    const req = epochGuardRef.current.begin('studyAgentOptions');
    const effProvider = studyAgentConfig.provider || defaultProvider || undefined;
    // Immediately clear stale study provider catalog before probing or switching.
    setStudyProviderSessionConfig(null);
    const fromList =
      studyOptionsRefreshNonce === 0
        ? (providers.find(p => p.id === effProvider)?.sessionConfig ?? null)
        : null;
    if (fromList) {
      setStudyProviderSessionConfig(fromList);
      setStudyProviderConfigLoading(false);
      return;
    }
    setStudyProviderConfigLoading(true);
    void fetchAgentOptions(effProvider)
      .then(res => {
        if (!req.isCurrent() || selectedStudyIdRef.current !== selectedStudyId) return;
        setStudyProviderSessionConfig(res?.config ?? null);
        setStudyProviderConfigLoading(false);
      })
      .catch(() => {
        if (!req.isCurrent() || selectedStudyIdRef.current !== selectedStudyId) return;
        setStudyProviderSessionConfig(null);
        setStudyProviderConfigLoading(false);
      });
    return () => {
      epochGuardRef.current.invalidate('studyAgentOptions');
    };
  }, [fetchAgentOptions, selectedStudyId, studyAgentConfig.provider, defaultProvider, providers, studyOptionsRefreshNonce, remoteMonitor]);

  const rememberConversationPick = useCallback((provider: string, model: string, effort: string) => {
    if (!drafts || !thread) return;
    const current = drafts.get(key) ?? { draft: thread.draft, mode: thread.mode };
    drafts.set(key, { ...current, pick: { provider, model, effort } });
  }, [drafts, key, thread]);

  const handleProviderChange = useCallback(
    (nextProvider: string) => {
      // Save current provider's model/effort before switching.
      modelMemoryRef.current = rememberProviderPick(
        modelMemoryRef.current,
        selectedProviderRef.current,
        defaultProviderRef.current,
        { model: selectedModel, effort: selectedEffort },
      );
      const recalled = recallProviderPick(modelMemoryRef.current, nextProvider, defaultProviderRef.current);
      setAgentConfig(null);
      setAgentConfigLoading(true);
      rememberConversationPick(nextProvider, recalled.model, recalled.effort);
      setSelectedProvider(nextProvider);
      setSelectedModel(recalled.model);
      setSelectedEffort(recalled.effort);
      setUnsaved(true);
    },
    [selectedModel, selectedEffort, rememberConversationPick],
  );

  const handleRefreshAgentOptions = useCallback(() => {
    setAgentOptionsRefreshNonce(n => n + 1);
  }, []);

  const handleRefreshStudyAgentOptions = useCallback(() => {
    setStudyOptionsRefreshNonce(n => n + 1);
  }, []);

  const handleVerifyProvider = useCallback(
    async (providerId: string) => {
      try {
        const res = await checkProvider(providerId);
        const targetId = res.provider_id || providerId;
        const nextConfig = res.config ?? null;
        setProviders(prev =>
          prev.map(p => {
            if (p.id !== targetId) return p;
            if (res.provider) return res.provider;
            return {
              ...p,
              installed: res.installed ?? p.installed ?? p.available,
              signedIn: res.signed_in ?? p.signedIn,
              verified: res.verified ?? (res.ok && res.state === 'ready'),
              checkedAt: res.checked_at ?? new Date().toISOString(),
              signInCommand: res.sign_in_command ?? p.signInCommand ?? null,
              authState: res.state as ProviderSummary['authState'],
              detail: res.detail,
              action: res.action,
              sessionConfig: nextConfig ?? p.sessionConfig,
            };
          }),
        );
        const activeChatKey = providerMemoryKey(selectedProviderRef.current, defaultProviderRef.current);
        const incomingKey = providerMemoryKey(targetId, defaultProviderRef.current);
        if (incomingKey === activeChatKey) {
          setAgentConfig(nextConfig);
          setAgentConfigLoading(false);
        }
        const activeStudyKey = providerMemoryKey(studyAgentConfig.provider, defaultProviderRef.current);
        if (incomingKey === activeStudyKey) {
          setStudyProviderSessionConfig(nextConfig);
          setStudyProviderConfigLoading(false);
        }
        void fetchHealth().then(setHealth).catch(() => {});
        return {
          ok: res.ok,
          detail: res.detail,
          action: res.action,
          config: nextConfig,
          provider: res.provider ?? null,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setNotice({ kind: 'error', text: `Could not verify provider "${providerId}": ${message}` });
        return null;
      }
    },
    [checkProvider, fetchHealth, studyAgentConfig.provider],
  );

  const handleStudyAgentConfigChange = async (patch: Partial<StudyAgentConfig>) => {
    if (!selectedStudyId || configStatus !== 'ready' || remoteMonitor) return;
    setConfigStatus('saving');
    try {
      // Send one partial update per user action, outside React state updaters.
      const res = await saveStudyAgentConfig(selectedStudyId, patch);
      if (res.study_id !== selectedStudyId || !res.config) {
        setConfigStatus('failed');
        return;
      }
      if (res.config.provider !== studyAgentConfig.provider) setStudyProviderSessionConfig(null);
      setStudyAgentConfig(res.config);
      setConfigStatus('ready');
    } catch {
      // The write may have reached the daemon. Read the saved choice before starting.
      setConfigStatus('failed');
    }
  };

  const handleModelChange = useCallback(
    (nextModel: string) => {
      let nextEffort = selectedEffort;
      if (nextEffort && agentConfig) {
        const effModel = nextModel || agentConfig.currentModel || '';
        const allowed = effModel && Object.prototype.hasOwnProperty.call(agentConfig.effortsByModel, effModel)
          ? agentConfig.effortsByModel[effModel]
          : null;
        if (allowed && !allowed.includes(nextEffort)) {
          nextEffort = '';
        }
      }
      rememberConversationPick(selectedProviderRef.current, nextModel, nextEffort);
      setSelectedModel(nextModel);
      setSelectedEffort(nextEffort);
      modelMemoryRef.current = rememberProviderPick(
        modelMemoryRef.current,
        selectedProviderRef.current,
        defaultProviderRef.current,
        { model: nextModel, effort: nextEffort },
      );
      setUnsaved(true);
    },
    [agentConfig, selectedEffort, rememberConversationPick],
  );

  const handleEffortChange = useCallback(
    (nextEffort: string) => {
      rememberConversationPick(selectedProviderRef.current, selectedModel, nextEffort);
      setSelectedEffort(nextEffort);
      modelMemoryRef.current = rememberProviderPick(
        modelMemoryRef.current,
        selectedProviderRef.current,
        defaultProviderRef.current,
        { model: selectedModel, effort: nextEffort },
      );
      setUnsaved(true);
    },
    [selectedModel, rememberConversationPick],
  );

  const loadRunEvidence = useCallback(async (
    targetRunId: string,
    evidenceTab: 'diff' | 'logs',
    options?: { fullDiff?: boolean; against?: 'parent' | 'base' },
  ) => {
    evidenceAbortRef.current?.abort();
    const controller = new AbortController();
    evidenceAbortRef.current = controller;
    const signal = controller.signal;
    const originStudyId = selectedStudyIdRef.current;
    const against = options?.against ?? diffAgainstRef.current;
    const req = epochGuardRef.current.begin('runDetails');
    const prevSameRunDiff =
      evidenceTab === 'diff' &&
      options?.fullDiff &&
      runEvidenceRef.current.owner?.studyId === originStudyId &&
      runEvidenceRef.current.owner?.runId === targetRunId &&
      runEvidenceRef.current.diff?.run_id === targetRunId &&
      (runEvidenceRef.current.diff?.against ?? 'parent') === against
        ? runEvidenceRef.current.diff
        : null;
    if (evidenceTab === 'diff' && !options?.fullDiff) {
      setFullDiffRequestedRunId(null);
    }
    const previousLogs = evidenceTab === 'logs'
      ? resolveRunEvidenceForSelection(runEvidenceRef.current, originStudyId, targetRunId).logs
      : null;
    setRunEvidence({
      ...beginRunEvidenceLoad(originStudyId, targetRunId),
      diff: prevSameRunDiff,
      logs: previousLogs,
    });

    let diff = null;
    let logs = null;
    let error = null;
    try {
      if (evidenceTab === 'diff') diff = await fetchRunDiff(targetRunId, signal, { full: options?.fullDiff, against });
      else logs = await fetchRunLogs(targetRunId, signal);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    if (evidenceAbortRef.current === controller) evidenceAbortRef.current = null;
    if (signal.aborted || runEvidenceTabRef.current !== evidenceTab) return;
    if (evidenceTab === 'diff' && options?.fullDiff && !error && diff) {
      setFullDiffRequestedRunId(targetRunId);
    }
    const committed = commitRunEvidenceResult({
      currentStudyId: selectedStudyIdRef.current,
      currentRunId: selectedRunIdRef.current,
      originStudyId,
      targetRunId,
      requestToken: req.token,
      currentToken: epochGuardRef.current.current('runDetails'),
      diff: diff ?? (evidenceTab === 'diff' ? prevSameRunDiff : null),
      logs,
      diffError: evidenceTab === 'diff' ? error : null,
      logsError: evidenceTab === 'logs' ? error : null,
    });
    if (committed) setRunEvidence(committed);
  }, [fetchRunDiff, fetchRunLogs]);

  const loadRunDetail = useCallback(
    (targetRunId: string, options: { isBackgroundRefresh?: boolean; force?: boolean } = {}) => {
      const isBackgroundRefresh = options.isBackgroundRefresh ?? false;
      const force = options.force ?? false;
      if (!inspectorVisibleRef.current || !targetRunId) return;
      if (isBackgroundRefresh && detailInFlightRef.current) return;

      if (detailPollTimerRef.current !== null) {
        window.clearTimeout(detailPollTimerRef.current);
        detailPollTimerRef.current = null;
      }
      if (force || !isBackgroundRefresh) {
        detailAbortRef.current?.abort();
        detailAbortRef.current = null;
        detailInFlightRef.current = false;
      }

      const controller = new AbortController();
      detailAbortRef.current = controller;
      detailInFlightRef.current = true;
      const originProjectId = projectId;
      const originStudyId = selectedStudyIdRef.current;
      const req = epochGuardRef.current.begin('runDetail');

      const started = beginRunDetailLoad(
        runDetailStateRef.current,
        { projectId: originProjectId, studyId: originStudyId, runId: targetRunId },
        isBackgroundRefresh,
      );
      runDetailStateRef.current = started;
      setRunDetailState(started);

      void fetchRunDetail(targetRunId, controller.signal).then(
        detail => {
          if (detailAbortRef.current === controller) {
            detailAbortRef.current = null;
            detailInFlightRef.current = false;
          }
          const committed = commitRunDetailResult({
            currentProjectId: projectId,
            currentStudyId: selectedStudyIdRef.current,
            currentRunId: selectedRunIdRef.current,
            originProjectId,
            originStudyId,
            targetRunId,
            requestToken: req.token,
            currentToken: epochGuardRef.current.current('runDetail'),
            detail,
          });
          if (!committed) return;
          runDetailStateRef.current = committed;
          setRunDetailState(committed);

          if (!detail.live && isBackgroundRefresh) {
            const evidenceTab = runEvidenceTabRef.current;
            if (evidenceTab !== 'metrics') void loadRunEvidence(targetRunId, evidenceTab);
            scheduleRefresh();
          }
        },
        err => {
          if (detailAbortRef.current === controller) {
            detailAbortRef.current = null;
            detailInFlightRef.current = false;
          }
          if (controller.signal.aborted) return;
          const errMsg = err instanceof Error ? err.message : String(err);
          const committed = commitRunDetailError({
            prev: runDetailStateRef.current,
            currentProjectId: projectId,
            currentStudyId: selectedStudyIdRef.current,
            currentRunId: selectedRunIdRef.current,
            originProjectId,
            originStudyId,
            targetRunId,
            requestToken: req.token,
            currentToken: epochGuardRef.current.current('runDetail'),
            error: errMsg,
          });
          if (!committed) return;
          runDetailStateRef.current = committed;
          setRunDetailState(committed);
        },
      );
    },
    [fetchRunDetail, loadRunEvidence, scheduleRefresh, projectId],
  );

  const triggerAutoRunDetailRefresh = useCallback((eventType?: string) => {
    const activeRunId = selectedRunIdRef.current;
    const state = runDetailStateRef.current;
    if (!activeRunId || detailInFlightRef.current) return;
    if (!inspectorVisibleRef.current || !pageVisibleRef.current || state.pollingPaused) return;

    const isPostTerminalEvidenceEvent =
      typeof eventType === 'string' &&
      /^(?:metrics\.|artifacts\.|diagnostics\.|sink\.|mlflow\.|checkpoint_saved)/.test(eventType);

    if (state.detail && !state.detail.live) {
      if (!isPostTerminalEvidenceEvent) return;
      if (detailPollTimerRef.current !== null) return;
      detailPollTimerRef.current = window.setTimeout(() => {
        detailPollTimerRef.current = null;
        loadRunDetail(activeRunId, { isBackgroundRefresh: true });
      }, 250);
      return;
    }

    if (
      !shouldPollRunDetail({
        panelVisible: inspectorVisibleRef.current,
        pageVisible: pageVisibleRef.current,
        detail: state.detail,
        consecutiveErrors: state.consecutiveErrors,
      })
    ) {
      return;
    }
    if (detailPollTimerRef.current !== null) return;
    detailPollTimerRef.current = window.setTimeout(() => {
      detailPollTimerRef.current = null;
      loadRunDetail(activeRunId, { isBackgroundRefresh: true });
    }, LIVE_RUN_POLL_INTERVAL_MS);
  }, [loadRunDetail]);

  useEffect(() => {
    if (detailPollTimerRef.current !== null) {
      window.clearTimeout(detailPollTimerRef.current);
      detailPollTimerRef.current = null;
    }
    if (!selectedRunId || detailInFlightRef.current) return;
    if (
      !shouldPollRunDetail({
        panelVisible: inspectorVisible,
        pageVisible,
        detail: runDetailState.detail,
        consecutiveErrors: runDetailState.consecutiveErrors,
      })
    ) {
      return;
    }
    detailPollTimerRef.current = window.setTimeout(() => {
      detailPollTimerRef.current = null;
      loadRunDetail(selectedRunId, { isBackgroundRefresh: true });
    }, LIVE_RUN_POLL_INTERVAL_MS);
    return () => {
      if (detailPollTimerRef.current !== null) {
        window.clearTimeout(detailPollTimerRef.current);
        detailPollTimerRef.current = null;
      }
    };
  }, [
    selectedRunId,
    inspectorVisible,
    pageVisible,
    runDetailState.detail,
    runDetailState.consecutiveErrors,
    runDetailState.loading,
    runDetailState.refreshing,
    loadRunDetail,
  ]);

  useEffect(() => {
    if (!selectedRunId || !inspectorVisible || runEvidenceTab === 'metrics') return;
    void loadRunEvidence(selectedRunId, runEvidenceTab);
    return cancelPendingRunEvidence;
  }, [selectedRunId, selectedStudyId, inspectorVisible, runEvidenceTab, loadRunEvidence, cancelPendingRunEvidence]);

  useEffect(() => {
    if (!selectedRunId || !inspectorVisible) {
      cancelPendingRunDetail();
      if (!selectedRunId) {
        const empty = createEmptyRunDetailState();
        runDetailStateRef.current = empty;
        setRunDetailState(empty);
      }
      return;
    }
    loadRunDetail(selectedRunId, { isBackgroundRefresh: false, force: true });
    return () => {
      cancelPendingRunDetail();
    };
  }, [selectedRunId, selectedStudyId, inspectorVisible, loadRunDetail, cancelPendingRunDetail]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      const visible = document.visibilityState !== 'hidden';
      pageVisibleRef.current = visible;
      setPageVisible(visible);
      if (!visible) {
        if (detailPollTimerRef.current !== null) {
          window.clearTimeout(detailPollTimerRef.current);
          detailPollTimerRef.current = null;
        }
        return;
      }
      const activeRunId = selectedRunIdRef.current;
      const state = runDetailStateRef.current;
      if (
        activeRunId &&
        !detailInFlightRef.current &&
        shouldPollRunDetail({
          panelVisible: inspectorVisibleRef.current,
          pageVisible: true,
          detail: state.detail,
          consecutiveErrors: state.consecutiveErrors,
        })
      ) {
        loadRunDetail(activeRunId, { isBackgroundRefresh: true });
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [loadRunDetail]);

  useEffect(() => () => cancelPendingComparison(), [cancelPendingComparison]);

  const handleCompareBaselineChange = useCallback(
    (nextId: string) => {
      cancelPendingComparison();
      setCompareBaselineId(nextId);
    },
    [cancelPendingComparison],
  );

  const handleCompareCandidateChange = useCallback(
    (nextId: string) => {
      cancelPendingComparison();
      setCompareCandidateId(nextId);
    },
    [cancelPendingComparison],
  );

  const handleCompareAggregationChange = useCallback(
    (nextAgg: AggregationPoint) => {
      cancelPendingComparison();
      setCompareAggregation(nextAgg);
    },
    [cancelPendingComparison],
  );

  const handleRunCompare = useCallback(
    (baselineIds: string[], candidateIds: string[], aggregation: AggregationPoint) => {
      compareAbortRef.current?.abort();
      const controller = new AbortController();
      compareAbortRef.current = controller;
      const originOwner: ComparisonOwner = {
        projectId,
        studyId: selectedStudyIdRef.current,
        baselineIds,
        candidateIds,
        aggregation,
      };
      compareOwnerRef.current = originOwner;
      const req = epochGuardRef.current.begin('compare');
      setComparisonState(beginComparisonLoad(originOwner));

      void fetchCompare(baselineIds, candidateIds, {
        aggregation,
        studyId: originOwner.studyId ?? undefined,
        signal: controller.signal,
      }).then(
        result => {
          if (compareAbortRef.current === controller) compareAbortRef.current = null;
          const committed = commitComparisonResult({
            currentOwner: compareOwnerRef.current,
            originOwner,
            requestToken: req.token,
            currentToken: epochGuardRef.current.current('compare'),
            result,
            error: null,
          });
          if (committed) setComparisonState(committed);
        },
        err => {
          if (compareAbortRef.current === controller) compareAbortRef.current = null;
          if (controller.signal.aborted) return;
          const committed = commitComparisonResult({
            currentOwner: compareOwnerRef.current,
            originOwner,
            requestToken: req.token,
            currentToken: epochGuardRef.current.current('compare'),
            result: null,
            error: err instanceof Error ? err.message : String(err),
          });
          if (committed) setComparisonState(committed);
        },
      );
    },
    [fetchCompare, projectId],
  );

  const sync = useCallback(async () => {
    if (!thread || !drafts || !pending) return;
    if (pending.has(key) && !remoteBusy) return;
    const guard = epochGuardRef.current.begin('history');
    const view = await request<Thread>(api.prefix + '/threads/' + thread.id);
    if (!guard.isCurrent() || (pending.has(key) && !remoteBusy)) return;
    if (conversationKey(view) !== key) return;
    setRemoteBusy(pending.has(key) || view.messages.some(m => m.status === 'running'));
    setUnsaved(view.unsaved || drafts.has(key));
    setChatState(prev => ({ ...prev, messagesByScope: { [scope]: view.messages } }));
  }, [api, thread, scope, drafts, key, pending, remoteBusy]);

  useEffect(() => {
    if (!thread) return;
    const timer = window.setInterval(() => void sync().catch(() => {}), remoteBusy ? 750 : 5000);
    return () => clearInterval(timer);
  }, [sync, remoteBusy, thread]);

  syncRef.current = sync;
  scheduleRefreshRef.current = scheduleRefresh;
  pushNotificationRef.current = pushNotification;
  triggerAutoRunDetailRefreshRef.current = triggerAutoRunDetailRefresh;

  // Live SSE subscription scoped by this tab's client_id, active study, and optional thread_id.
  // Callbacks are read through refs so re-renders never tear down and reopen the EventSource.
  useEffect(() => {
    const tabClientId = tabClientIdRef.current;
    const threadId = thread?.id ?? null;
    let disposed = false;
    let activeEs: EventSource | null = null;
    let retryTimer: number | null = null;

    const dispatchConn = (action: Parameters<typeof connectionReducer>[1]): ConnectionState => {
      const next = connectionReducer(connectionStateRef.current, action);
      connectionStateRef.current = next;
      setConnectionState(next);
      return next;
    };

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const closeEs = () => {
      if (activeEs) {
        activeEs.close();
        activeEs = null;
      }
    };

    const openStream = (state: ConnectionState) => {
      if (disposed) return;
      clearRetryTimer();
      closeEs();

      const gen = state.generation;
      const url = buildSseStreamUrl({
        baseUrl: getResolvedApiBaseUrl(),
        apiPrefix: api.prefix,
        access,
        clientId: tabClientId,
        studyId: selectedStudyId,
        threadId,
        sinceSeq: state.lastSequence,
      });

      const es = new EventSource(url);
      activeEs = es;

      es.addEventListener('connected', () => {
        if (disposed || connectionStateRef.current.generation !== gen) return;
        dispatchConn({ type: 'connected', generation: gen, now: Date.now() });
        scheduleRefreshRef.current();
        if (threadId) {
          void syncRef.current().catch(() => {});
          if (getDesktopBridge()?.getBootstrap && !remoteMonitor) {
            void listChatEditReviews({ threadId, clientId: tabClientId })
              .then(res => {
                if (disposed || connectionStateRef.current.generation !== gen) return;
                const scoped = res.reviews.filter(r => r.project_id === projectId && r.thread_id === threadId);
                setEditReviewQueue(prev => reconcileEditReviewSnapshot(prev, scoped, res.snapshot_seq));
              })
              .catch(() => {});
          }
        }
        triggerAutoRunDetailRefreshRef.current();
      });

      es.addEventListener('mlstack', (ev: MessageEvent) => {
        if (disposed || connectionStateRef.current.generation !== gen) return;
        try {
          const parsed = JSON.parse(ev.data) as LedgerEvent;
          if (
            parsed.project_id !== projectId ||
            parsed.study_id !== selectedStudyIdRef.current ||
            parsed.seq <= connectionStateRef.current.lastSequence
          ) {
            return;
          }
          dispatchConn({ type: 'event_seq', generation: gen, seq: parsed.seq });
          pushNotificationRef.current(classifyLedgerSseNotification(parsed, studyTitleRef.current));
          const activeRunId = selectedRunIdRef.current;
          if (activeRunId && (parsed.run_id === activeRunId || parsed.aggregate_id === activeRunId)) {
            triggerAutoRunDetailRefreshRef.current(parsed.type);
          }
        } catch {
          /* ignore */
        }
        scheduleRefreshRef.current();
      });

      es.addEventListener('auto_mode_event', (ev: MessageEvent) => {
        if (disposed || connectionStateRef.current.generation !== gen) return;
        try {
          const parsed = JSON.parse(ev.data) as {
            study_id?: string;
            event?: { type?: string; reason?: string; timestamp?: string };
          };
          if (parsed.study_id && parsed.study_id !== selectedStudyIdRef.current) return;
          pushNotificationRef.current(classifyAutoModeSseNotification(parsed, studyTitleRef.current));
        } catch {
          /* ignore */
        }
        scheduleRefreshRef.current();
      });

      if (threadId) {
        es.addEventListener('chat_event', (ev: MessageEvent) => {
          if (disposed || connectionStateRef.current.generation !== gen) return;
          try {
            const parsed = JSON.parse(ev.data) as ChatSsePayload;
            if (parsed.project_id !== projectId || parsed.thread_id !== threadId) return;
            setChatState(prev => acceptScopedChatSseEvent(prev, parsed, tabClientId));
          } catch {
            /* ignore */
          }
        });
        es.addEventListener('chat_edit_review', (ev: MessageEvent) => {
          if (disposed || connectionStateRef.current.generation !== gen) return;
          try {
            const parsed = JSON.parse(ev.data) as PendingChatEditReview;
            if (
              parsed.project_id !== projectId ||
              parsed.thread_id !== threadId ||
              (parsed.client_id && parsed.client_id !== tabClientId)
            ) {
              return;
            }
            setEditReviewQueue(prev => applyEditReviewOpen(prev, parsed));
          } catch {
            /* ignore */
          }
        });
        es.addEventListener('chat_edit_review_resolved', (ev: MessageEvent) => {
          if (disposed || connectionStateRef.current.generation !== gen) return;
          try {
            const parsed = JSON.parse(ev.data) as ChatEditReviewResolvedPayload;
            if (parsed.project_id && parsed.project_id !== projectId) return;
            setEditReviewQueue(prev => applyEditReviewResolved(prev, parsed));
          } catch {
            /* ignore */
          }
        });
      }

      es.onerror = () => {
        if (disposed || connectionStateRef.current.generation !== gen) return;
        // Close immediately so the browser does not compete with our equal-jitter backoff & `since` resume.
        closeEs();
        const now = Date.now();
        const next = dispatchConn({ type: 'failed', generation: gen, now, error: 'Stream interrupted' });
        const delayMs = next.retryAt !== null ? Math.max(250, next.retryAt - now) : 1_000;
        clearRetryTimer();
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          if (disposed) return;
          const reconnectState = dispatchConn({ type: 'connect', now: Date.now() });
          openStream(reconnectState);
        }, delayMs);
      };
    };

    manualReconnectRef.current = () => {
      if (disposed) return;
      const next = dispatchConn({ type: 'manual_reconnect', now: Date.now() });
      openStream(next);
    };

    const initial = dispatchConn({ type: 'reset' });
    openStream(initial);

    return () => {
      disposed = true;
      manualReconnectRef.current = null;
      clearRetryTimer();
      closeEs();
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      setEditReviewQueue(createEmptyEditReviewQueue());
    };
  }, [api.prefix, access, projectId, selectedStudyId, thread?.id]);

  const runAction = async <T = void,>(
    label: string | ((result: T) => string),
    fn: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; error: string }> => {
    setBusy(true);
    setNotice(null);
    try {
      const value = await fn();
      setNotice({ kind: 'ok', text: typeof label === 'function' ? label(value) : label });
      await refreshAll();
      return { ok: true, value };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setNotice({ kind: 'error', text: message });
      return { ok: false, error: message };
    } finally {
      setBusy(false);
    }
  };

  const handlePrepare = async <T,>(fn: () => Promise<T>): Promise<T | null> => {
    reviewRequested.current = true;
    setNotice(null);
    try {
      return await fn();
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
      return null;
    }
  };

  const handleSendChat = async (
    prompt: string,
    attachments?: ChatAttachmentInput[],
    options?: ChatTurnSendOptions,
  ) => {
    if (!thread || !pending) return false;
    const originStudyId = selectedStudyIdRef.current;
    if (originStudyId !== selectedStudyId || pending.has(key)) return false;
    const originScope = studyScopeKey(originStudyId);
    epochGuardRef.current.invalidate('history');
    setUnsaved(true);
    const turnId = createTurnId();
    const controller = new AbortController();
    pending.set(key, { turnId, controller });

    const userMsg: ChatMessage = {
      id: `u-${turnId}`,
      role: 'user',
      mode: chatMode,
      text: prompt,
      ...(attachments && attachments.length > 0
        ? {
            attachments: attachments.map(a => ({
              name: a.name,
              mime_type: a.mime_type,
              kind: a.kind,
              size_bytes: a.size_bytes ?? a.content.length,
            })),
          }
        : {}),
      timestamp: new Date().toISOString(),
    };
    setChatState(prev => beginScopedChatTurn(prev, originScope, turnId, userMsg));
    try {
      const res = await sendChatTurn(prompt, chatMode, originStudyId, {
        clientId: tabClientIdRef.current,
        turnId,
        provider: selectedProvider || null,
        model: selectedModel || null,
        effort: selectedEffort || null,
        recall: options?.recall,
        workflow: options?.workflow ?? null,
        profile: options?.profile ?? null,
        reviewEdits: Boolean(getDesktopBridge()?.getBootstrap) && !remoteMonitor && chatMode !== 'discuss',
        attachments,
        signal: controller.signal,
      });
      const assistantMsg: ChatMessage = {
        id: `a-${turnId}`,
        status: res.result.status,
        role: 'assistant',
        mode: res.mode,
        text: res.result.summary,
        proposal: res.proposal,
        events: res.events,
        timestamp: new Date().toISOString(),
      };
      setChatState(prev => finishScopedChatTurn(prev, originScope, turnId, assistantMsg));
      return !['failed', 'timeout', 'cancelled', 'interrupted'].includes(res.result.status);
    } catch (error) {
      const aborted = controller.signal.aborted;
      const recallChanged = !aborted && options?.recall && error instanceof RequestError &&
        error.status === 409 && error.reasonCode === 'research_context_changed';
      const failure: ChatMessage = {
        id: `a-${turnId}`,
        role: 'assistant',
        mode: chatMode,
        status: aborted ? 'cancelled' : 'failed',
        text: aborted ? 'Generation stopped.' : recallChanged ? 'Research memory changed. Review the refreshed preview before sending.' : 'Turn interrupted. Check the workbench and ACP setup before resending.',
        timestamp: new Date().toISOString(),
      };
      setChatState(prev => finishScopedChatTurn(prev, originScope, turnId, failure));
      return recallChanged ? 'recall_changed' as const : false;
    } finally {
      const current = pending.get(key);
      if (current?.turnId === turnId) {
        pending.delete(key);
        void sync().catch(() => {});
      }
      setEditReviewQueue(prev => removeEditReviewsForTurn(prev, turnId));
    }
  };

  const handleDecideEditReview = async (review: PendingChatEditReview, decision: 'allow' | 'deny') => {
    try {
      await decideChatEditReview(review.review_id, {
        project_id: review.project_id,
        turn_id: review.turn_id,
        decision,
      });
      setEditReviewQueue(prev => applyEditReviewResolved(prev, { review_id: review.review_id }));
    } catch (error) {
      const msg = error instanceof Error ? error.message : '';
      if (/expired|already decided|scope mismatch|authority|path restrictions/i.test(msg)) {
        setEditReviewQueue(prev => applyEditReviewResolved(prev, { review_id: review.review_id }));
      }
      throw error;
    }
  };

  const handleCancelChat = async () => {
    if (!thread || !pending) return;
    if (selectedStudyIdRef.current !== selectedStudyId) return;
    const active = pending.get(key);
    if (!active) return;
    try {
      await cancelChatTurn({
        turnId: active.turnId,
        clientId: tabClientIdRef.current,
        studyId: selectedStudyIdRef.current,
      });
    } catch {
      /* Also abort locally below. */
    }
    active.controller.abort();
  };

  const currentScope = studyScopeKey(selectedStudyId);
  const currentChatMessages = chatState.messagesByScope[currentScope] ?? [];
  const currentChatDraft = chatState.draftByScope[currentScope] ?? '';
  function updateDraft(text: string) {
    drafts?.set(key, { ...drafts.get(key), draft: text, mode: chatMode });
    setUnsaved(true);
    setChatState(prev => setScopedChatDraft(prev, currentScope, text));
  }
  const currentLiveChatEvents = chatState.liveEventsByScope[currentScope] ?? [];
  const currentChatBusy = Boolean(chatState.activeTurnByScope[currentScope]);
  const currentSteeringDraft = currentSteeringScope ? (steeringState.draftByStudy[currentSteeringScope] ?? '') : '';
  const currentSteeringStatus = currentSteeringScope ? steeringState.statusByStudy[currentSteeringScope] : undefined;

  const selectedStudy = status?.studies.find(s => s.id === selectedStudyId) ?? null;
  studyTitleRef.current = selectedStudy?.title ?? studyOverview?.title ?? selectedStudyId ?? null;
  const visibleRunEvidence = resolveRunEvidenceForSelection(runEvidence, selectedStudyId, selectedRunId);
  const visibleRunDetail = resolveRunDetailForSelection(runDetailState, projectId, selectedStudyId, selectedRunId);
  const currentCompareOwner: ComparisonOwner | null =
    compareBaselineId && compareCandidateId
      ? {
          projectId,
          studyId: selectedStudyId,
          baselineIds: [compareBaselineId],
          candidateIds: [compareCandidateId],
          aggregation: compareAggregation,
        }
      : null;
  const visibleComparison = resolveComparisonForSelection(comparisonState, currentCompareOwner);
  const baselineRunId = decision?.report?.baseline_run?.id ?? selectedStudy?.root_run_id ?? null;
  const recommendedRunId = decision?.report?.recommended_run?.id ?? null;
  const interactive = hasStudy && !remoteMonitor && selectedStudy?.mode === 'interactive' && selectedStudy.status === 'active';
  const resolvedProjectRoot = health?.project ?? projectRoot ?? null;

  // Deliver navigation on mount even when the inspector bundle is still loading.
  const [inspectionRequest, setInspectionRequest] = useState<ExperimentInspectorProps['inspectionRequest']>(null);
  useEffect(() => {
    if (!inspectorVisible) setInspectionRequest(null);
  }, [inspectorVisible]);
  const reviewAnchor = useRef<HTMLDivElement>(null);
  const inspect = useCallback((id: string, evidenceTab?: RunEvidenceTab) => {
    handleSelectRun(id);
    if (evidenceTab) changeRunEvidenceTab(evidenceTab);
    open('Runs');
    setInspectionRequest({ target: 'run' });
  }, [handleSelectRun, changeRunEvidenceTab, open]);

  const showRunOverview = useCallback(() => {
    handleSelectRun(null);
    open('Runs');
    setInspectionRequest({ target: 'overview' });
  }, [handleSelectRun, open]);

  // Keep the palette action stable as project overviews refresh in the sidebar.
  const openChat = useRef<() => void>(() => {});
  openChat.current = () => {
    if (remoteMonitor || !selectedStudyId) return;
    if (thread) return open('Chat');
    const linked = linkedThreads.find(item => !item.archived);
    if (linked) onSelectThread?.(linked.id);
    else onNewStudyThread?.(selectedStudyId);
  };

  // Register safe read/navigation actions into the Cmd+K Command Palette (never approve/unlock/apply).
  useEffect(() => {
    if (!onRegisterPaletteActions) return;
    const actions: PaletteWorkspaceAction[] = [];
    if (selectedStudyId) {
      if (!remoteMonitor) actions.push({ id: 'ws:chat', category: 'Navigation', title: 'Open Chat',
        onSelect: () => openChat.current() });
      for (const [destination, title] of [
        ['Runs', 'Open Monitor'], ['Charts', 'Open Charts & lineage'],
        ['Review', 'Open Review'], ['Automation', 'Open Auto Mode'],
      ] as const) {
        actions.push({ id: 'ws:' + destination, category: 'Navigation', title, onSelect: () => open(destination) });
      }
      actions.push(
        {
          id: 'ws:run-overview',
          category: 'Navigation',
          title: 'Open run overview',
          keywords: ['status', 'failed', 'active', 'monitor'],
          onSelect: showRunOverview,
        },
        {
          id: 'ws:refresh',
          category: 'Navigation',
          title: 'Refresh study state',
          keywords: ['reload', 'sync'],
          onSelect: () => void refreshAll(),
        },
        {
          id: 'ws:tab-decision',
          category: 'Navigation',
          title: 'Open Morning Summary',
          keywords: ['report', 'decision', 'apply'],
          onSelect: () => {
            open('Review');
            requestAnimationFrame(() => reviewAnchor.current?.scrollIntoView?.({ block: 'start' }));
          },
        },
        {
          id: 'ws:tab-diff',
          category: 'Navigation',
          title: 'Open Run Diff',
          keywords: ['patch', 'git'],
          onSelect: () => {
            const runId = selectedRunIdRef.current ?? runs[0]?.id;
            if (runId) inspect(runId, 'diff');
            else open('Runs');
          },
        },
        {
          id: 'ws:tab-logs',
          category: 'Navigation',
          title: 'Open Run Logs',
          keywords: ['stdout', 'stderr'],
          onSelect: () => {
            const runId = selectedRunIdRef.current ?? runs[0]?.id;
            if (runId) inspect(runId, 'logs');
            else open('Runs');
          },
        },
      );
      for (const r of runs) {
        actions.push({
          id: `run:${r.id}`,
          category: 'Runs',
          title: r.name,
          subtitle: `${r.status}${r.seed == null ? '' : ` · seed ${r.seed}`} · ${r.metric} · epoch ${r.protocol_epoch} · ${r.id}`,
          runFilters: { seed: r.seed, protocol_epoch: r.protocol_epoch },
          keywords: [r.metric, r.id, r.split_role ?? '', r.job_kind ?? '',
            r.id === baselineRunId ? 'baseline' : '', r.id === recommendedRunId ? 'recommended' : ''],
          onSelect: () => inspect(r.id),
        });
      }
    }
    onRegisterPaletteActions({ actions });
    return () => onRegisterPaletteActions(null);
  }, [onRegisterPaletteActions, selectedStudyId, runs, baselineRunId, recommendedRunId, inspect, showRunOverview, refreshAll, open, remoteMonitor]);

  const shell = useRef<HTMLDivElement>(null);

  const handleToggleNotif = () => {
    if (!notificationsEnabled) {
      void requestBrowserNotificationPermission();
    }
    onToggleNotifications?.();
  };

  const handleCancelIndividualRun = async (targetRunId: string) => {
    const targetStudyId = selectedStudyIdRef.current;
    await runAction(
      res =>
        res.cancellation_state === 'terminated'
          ? `Run ${res.run_id} confirmed terminated.`
          : `Cancellation requested for run ${res.run_id} (waiting for supervisor confirmation).`,
      async () => cancelRun(targetRunId, { projectId, studyId: targetStudyId }),
    );
  };

  const handleApproveStudy = async (targetStudyId: string, prepared: PreparedStudyApprovalResponse) => {
    await runAction('Study approved for Auto Mode (approval alone launches nothing).', async () => {
      await approveStudy(targetStudyId, prepared);
    });
  };

  const handleApproveUnlock = async (targetStudyId: string, prepared: PreparedUnlockApprovalResponse) => {
    await runAction('Immutable-path unlock approved (protocol_epoch bumped).', async () => {
      await approveUnlock(targetStudyId, prepared);
    });
  };

  const handleRejectUnlock = async (targetStudyId: string, prepared: PreparedUnlockApprovalResponse, reason?: string) => {
    await runAction('Immutable-path unlock rejected.', async () => {
      await rejectUnlock(targetStudyId, prepared, reason);
    });
  };

  const handleSteerStudy = async (note: string): Promise<boolean> => {
    const targetStudyId = selectedStudyIdRef.current;
    if (!targetStudyId) return false;
    const scopeKey = steeringScopeKey(projectId, targetStudyId);
    steeringStatus?.set(scopeKey, { state: 'pending', message: 'Saving steering note…' });
    setSteeringState(prev => beginScopedSteeringSubmit(prev, scopeKey));
    const outcome = await runAction('Steering note saved.', async () => {
      await steerStudy(targetStudyId, note);
    });
    const currentDraft = steeringDrafts?.get(scopeKey);
    if (outcome.ok && currentDraft !== undefined && currentDraft.trim() === note.trim()) {
      steeringDrafts?.set(scopeKey, '');
    }
    steeringStatus?.set(
      scopeKey,
      outcome.ok
        ? { state: 'saved', message: 'Saved for next agent turn' }
        : { state: 'failed', message: outcome.error },
    );
    setSteeringState(prev =>
      commitScopedSteeringResult(
        prev,
        scopeKey,
        note,
        outcome.ok,
        outcome.ok ? 'Saved for next agent turn' : outcome.error,
      ),
    );
    return outcome.ok;
  };

  const studyDetailsLoading = Boolean(selectedStudyId) && loadedStudyId !== selectedStudyId;

  const desktopChat = page === 'Chat' && Boolean(getDesktopBridge()?.getBootstrap);
  const renderLaunch = (runId: string, inline = false) => {
    if (!interactive || runsError || studyDetailsLoading) return null;
    const run = runs.find(item => item.id === runId && item.study_id === selectedStudyId &&
      item.kind === 'managed' && item.status === 'proposed' && item.protocol_epoch === (selectedStudy.protocol_epoch ?? 1));
    if (!run) return null;
    return <RunLaunch
      key={JSON.stringify([projectId, selectedStudyId, run.id, run.protocol_epoch])}
      projectId={projectId} projectRoot={resolvedProjectRoot} run={run} inline={inline}
      busy={busy || currentChatBusy || remoteBusy}
      prepare={() => handlePrepare(() => api.prepareLaunch(run.id))}
      dismiss={async (prepared, outcome) => {
        const result = await runAction(res => res.outcome === 'refused'
          ? 'Launch declined. The same request is blocked for five minutes.'
          : 'Review closed. The run is still proposed.', () => api.recordLaunchOutcome(prepared, outcome));
        if (!result.ok) void api.invalidate().catch(() => {});
      }}
      launch={async prepared => {
        const result = await runAction(res => res.already_launched ? `Job ${res.job_id} already exists.` : `Started job ${res.job_id}.`, () => api.launchRun(prepared));
        if (result.ok && !inline) loadRunDetail(result.value.run_id, { isBackgroundRefresh: false, force: true });
      }}
    />;
  };

  // Keep only the text through tab changes. Reviews and approvals expire on unmount.
  const draftBuffers = useMemo(() => ({ current: { contract: '', proposal: '' } }), [projectId, selectedStudyId]);
  const revealChecks = useRef<(() => void) | null>(null);
  const automationPanels = selectedStudyId && (
    <>
      <ErrorBoundary title="Auto Mode & Slot Pool" resetKey={selectedStudyId}>
        <AutoModeBar
          onOpenProviders={onOpenProviders}
          onShowReadiness={readiness ? () => revealChecks.current?.() : () => void refreshStudyDetails(selectedStudyId)}
          projectId={projectId}
          projectRoot={resolvedProjectRoot}
          temporary={temporary}
          agentAvailable={health?.acp_available ?? false}
          study={selectedStudy}
          readiness={readiness}
          slotPool={status?.slot_pool ?? null}
          jobs={status?.jobs ?? []}
          autoMode={activeAutoMode}
          steeringDraft={currentSteeringDraft}
          steeringStatus={currentSteeringStatus}
          onSteeringDraftChange={note => {
            if (!currentSteeringScope) return;
            steeringDrafts?.set(currentSteeringScope, note);
            setSteeringState(prev => setScopedSteeringDraft(prev, currentSteeringScope, note));
          }}
          busy={busy}
          providers={providers}
          defaultProvider={defaultProvider}
          studyAgentConfig={studyAgentConfig}
          configStatus={remoteMonitor ? undefined : configStatus}
          onReloadConfig={() => setConfigRetry(n => n + 1)}
          studyProviderSessionConfig={studyProviderSessionConfig}
          studyProviderConfigLoading={studyProviderConfigLoading}
          onRefreshStudyModels={handleRefreshStudyAgentOptions}
          onStudyAgentConfigChange={handleStudyAgentConfigChange}
          research={!remoteMonitor && !temporary && getDesktopBridge()?.getBootstrap ? api.research : undefined}
          onStartAutoMode={remoteMonitor ? undefined : async (limits, recall) => {
            const targetId = selectedStudyIdRef.current;
            if (!targetId || targetId !== selectedStudyId || configStatus !== 'ready') return;
            const result = await runAction('Auto Mode request accepted.', async () => {
              await startAutoMode(targetId, {
                ...limits,
                recall,
                expectedPriorAttemptId: activeAutoMode?.recovery_summary?.attempt_id ?? null,
                provider: studyAgentConfig.provider || undefined,
                model: studyAgentConfig.model || undefined,
                effort: studyAgentConfig.effort || undefined,
              });
            });
            if (!result.ok) await refreshAll();
          }}
          onInspectRun={(id, logs) => inspect(id, logs ? 'logs' : 'metrics')}
          onReconcile={remoteMonitor || temporary || !getDesktopBridge()?.getBootstrap ? undefined : async ids => {
            if (selectedStudyIdRef.current !== selectedStudyId || busy) return;
            await runAction(({ jobs }) => {
              const completed = new Set(jobs.filter(job => job.finalization?.completed_at).map(job => job.run_id));
              const count = ids.filter(id => completed.has(id)).length;
              return `Project checked. Finalization recorded for ${count} of ${ids.length} listed runs. Inspect runs for individual outcomes.`;
            }, api.reconcileProject);
          }}
          onRecoverAutoMode={remoteMonitor || temporary || !getDesktopBridge()?.getBootstrap ? undefined : async (id, revision) => {
            if (selectedStudyIdRef.current !== selectedStudyId || activeAutoMode?.recovery_summary?.attempt_id !== id) return;
            const result = await runAction('Recovery request accepted.', () => api.recoverAutoMode(selectedStudyId, id, revision));
            if (!result.ok) await refreshAll();
          }}
          onStopAutoMode={async () => {
            const targetId = selectedStudyIdRef.current;
            if (!targetId) return;
            await runAction(result => result.auto_mode.loop_active
              ? 'Stop requested. Waiting for the coordinator to finish.'
              : result.stopped ? 'Auto Mode stopped. Detached jobs continue independently.'
              : 'No local coordinator was running.', () => stopAutoMode(targetId));
          }}
          onPause={async () => {
            const targetId = selectedStudyIdRef.current;
            if (!targetId) return;
            await runAction('Study paused (detached jobs continue independently).', async () => {
              await pauseStudy(targetId, 'Paused from Workbench UI');
            });
          }}
          onSteer={handleSteerStudy}
          onResume={async () => {
            const targetId = selectedStudyIdRef.current;
            if (!targetId) return;
            await runAction('Study resumed.', async () => {
              await resumeStudy(targetId, 'Resumed from Workbench UI');
            });
          }}
          onCancelRun={handleCancelIndividualRun}
        />
      </ErrorBoundary>
      {selectedStudy?.mode === 'autonomous' && <ErrorBoundary title="Coordinator activity" resetKey={selectedStudyId}>
        <AutoActivity key={selectedStudyId} studyId={selectedStudyId} autoMode={activeAutoMode}
          load={api.fetchStudyActivity} runs={runsError ? [] : runs} onInspect={inspect} />
      </ErrorBoundary>}
      <ErrorBoundary title="Study Readiness" resetKey={selectedStudyId}>
        <ReadinessCard
          revealChecks={revealChecks}
          draftBuffers={draftBuffers}
          remoteMonitor={remoteMonitor}
          projectRoot={resolvedProjectRoot}
          projectId={projectId}
          study={selectedStudy}
          readiness={readiness}
          readinessError={readinessError}
          onRetryReadiness={selectedStudyId ? () => void refreshStudyDetails(selectedStudyId) : undefined}
          busy={busy}
          theme={theme}
          onInspectDraft={id => inspect(id)}
          onDraft={async (action, input) => {
            if (!selectedStudyId || readiness?.handoff?.study_id !== selectedStudyId) throw new Error('Refresh study before editing.');
            const request = studyDraft(selectedStudyId, readiness.handoff.last_transition?.id ?? null);
            if (action === 'runs/preview' || action === 'contract-preview') return request(action, input);
            const result = await runAction('Draft saved. Execution still requires approval.', () => request(action, input));
            if (!result.ok) throw new Error(result.error);
            return result.value;
          }}
          onHandoff={(sid, target, transitionId) => runAction(`Workflow changed to ${target}.`, async () => {
            await handoffStudy(sid, target, transitionId);
          })}
          onPrepareApproveStudy={sid => handlePrepare(() => prepareApproveStudy(sid))}
          onApproveStudy={handleApproveStudy}
          onPrepareApproveUnlock={sid => handlePrepare(() => prepareApproveUnlock(sid))}
          onApproveUnlock={handleApproveUnlock}
          onRejectUnlock={handleRejectUnlock}
        />
      </ErrorBoundary>
    </>
  );

  const experimentPanels = selectedStudyId ? (
    studyDetailsLoading ? (
      <LoadingState label="Loading study details…" />
    ) : (
    <>
      {(page === 'Automation' || page === 'Review') && activeAutoMode?.state === 'stopped' &&
        !activeAutoMode.loop_active && activeAutoMode.study_id === selectedStudyId && (
        <section className="card auto-outcome" aria-label="Auto Mode outcome">
          <div>
            <strong>Auto Mode stopped · {activeAutoMode.progress?.turns_started ?? activeAutoMode.turns_executed} turns started</strong>
            <div className="muted">{activeAutoMode.last_error ||
              activeAutoMode.last_stopped_reason?.replaceAll('_', ' ') || 'No reason reported'}</div>
          </div>
          {page === 'Review' && <button onClick={() => open('Automation')}>Coordinator details</button>}
          <button onClick={() => open('Runs')}>Inspect runs</button>
          {page === 'Automation' && <button onClick={() => open('Review')}>Review evidence</button>}
        </section>
      )}
      {page === 'Automation' && automationPanels}

      {page === 'Runs' && (
      <ErrorBoundary title="Experiment Inspector" resetKey={selectedStudyId}>
        <React.Suspense fallback={<LoadingState label="Loading run inspector…" />}>
        <ExperimentInspector
          inspectionRequest={inspectionRequest}
          slotPool={status?.slot_pool}
          projectId={projectId}
          projectRoot={resolvedProjectRoot}
          studyId={selectedStudyId}
          runs={runs}
          jobs={status?.jobs ?? []}
          runsError={runsError}
          busy={busy}
          selectedRunId={selectedRunId}
          baselineRunId={baselineRunId}
          adoptedBaseline={selectedStudy?.baseline_run}
          recommendedRunId={recommendedRunId}
          runDetailState={visibleRunDetail}
          runEvidence={{
            tab: runEvidenceTab,
            liveSnapshot: !visibleRunDetail.pollingPaused ? visibleRunDetail.detail : null,
            logsSuspended: !pageVisible,
            evidence: visibleRunEvidence,
            theme,
            diffAgainst,
            onDiffAgainstChange: nextAgainst => {
              setDiffAgainst(nextAgainst);
              diffAgainstRef.current = nextAgainst;
              if (selectedRunId && runEvidenceTab === 'diff') {
                void loadRunEvidence(selectedRunId, 'diff', { against: nextAgainst });
              }
            },
            onTabChange: changeRunEvidenceTab,
            onLoadFullDiff: () => {
              if (selectedRunId && runEvidenceTab === 'diff') void loadRunEvidence(selectedRunId, 'diff', { fullDiff: true });
            },
            fullDiffRequested: Boolean(selectedRunId && fullDiffRequestedRunId === selectedRunId),
            onRefresh: () => {
              if (selectedRunId && runEvidenceTab !== 'metrics') void loadRunEvidence(selectedRunId, runEvidenceTab);
            },
          }}
          launchAction={selectedRunId && renderLaunch(selectedRunId)}
          comparisonState={visibleComparison}
          comparisonMetrics={visibleComparison.result && currentCompareOwner && (
            <ComparisonMetrics key={JSON.stringify([currentCompareOwner, selectedStudy?.baseline_run?.id])} load={fetchRunDetail}
              adoptedId={selectedStudy?.baseline_run?.id}
              studyId={selectedStudyId} baselineId={compareBaselineId} candidateId={compareCandidateId}/>
          )}
          compareBaselineId={compareBaselineId}
          compareCandidateId={compareCandidateId}
          compareAggregation={compareAggregation}
          onSelectRun={inspect}
          onShowOverview={showRunOverview}
          onRefreshRun={() => {
            if (selectedRunId) {
              loadRunDetail(selectedRunId, { isBackgroundRefresh: false, force: true });
            }
          }}
          onRetryRuns={() => {
            if (selectedStudyId) void refreshStudyDetails(selectedStudyId);
          }}
          onOpenNewThread={
            !remoteMonitor && selectedStudyId && onNewStudyThread
              ? () => onNewStudyThread(selectedStudyId)
              : undefined
          }
          onCancelRun={handleCancelIndividualRun}
          onCompareBaselineChange={handleCompareBaselineChange}
          onCompareCandidateChange={handleCompareCandidateChange}
          onCompareAggregationChange={handleCompareAggregationChange}
          onRunCompare={handleRunCompare}
        />
        </React.Suspense>
      </ErrorBoundary>
      )}

      {page === 'Charts' && (
      <ErrorBoundary title="Charts & Lineage Tree" resetKey={selectedStudyId}>
        <React.Suspense fallback={<LoadingState label="Loading study charts…" />}>
          <StudyCharts key={JSON.stringify([projectId, selectedStudyId])} api={api}
            studyId={selectedStudyId} runs={runs} selectedRunId={selectedRunId} onSelectRun={inspect} />
        </React.Suspense>
      </ErrorBoundary>
      )}

      {page === 'Review' && (
      <>
      <div ref={reviewAnchor} className="evidence-anchor" />
      <ErrorBoundary title="Evidence & Decision Report" resetKey={`${selectedStudyId}:${selectedRunId ?? ''}`}>
        <React.Suspense fallback={<LoadingState label="Loading evidence report…" />}>
        <EvidenceAndDecision
          replication={!remoteMonitor && !runsError && (
            <ReplicationPlan runs={runs} studyId={selectedStudyId} baselineId={baselineRunId}
              preferredId={recommendedRunId ?? selectedRunId}
              blocked={currentChatDraft ? 'Finish your current draft first.' :
                currentChatBusy || remoteBusy ? 'Wait for the current turn to finish.' : undefined}
              onDraft={thread && !thread.archived ? text => { updateDraft(text); open('Chat'); } : undefined}/>
          )}
          remoteMonitor={remoteMonitor}
          projectRoot={resolvedProjectRoot}
          projectId={projectId}
          studyId={selectedStudyId}
          selectedRunId={selectedRunId}
          decision={decision}
          decisionError={decisionError}
          busy={busy}
          theme={theme}
          onInspectRun={inspect}
          onRefreshDecision={
            selectedStudyId ? () => void refreshStudyDetails(selectedStudyId) : undefined
          }
          onCompareRuns={(baseId, candId) => {
            open('Runs');
            setInspectionRequest({ target: 'comparison' });
            setCompareBaselineId(baseId);
            setCompareCandidateId(candId);
            // Representative runs use the same aggregation as the Morning Summary.
            setCompareAggregation('final');
            handleRunCompare([baseId], [candId], 'final');
          }}
          onPrepareApplyRun={(sid, runId) => handlePrepare(() => prepareApplyStudyRun(sid, runId))}
          onFetchStudyReportHtml={(sid, signal) => api.fetchStudyReportHtml(sid, signal)}
          onSaveStudyReportSnapshot={
            !remoteMonitor ? (sid, name) => api.saveStudyReportSnapshot(sid, name) : undefined
          }
          onApplyRun={async (sid: string, prepared: PreparedApplyApprovalResponse) => {
            const outcome = await runAction(
              res =>
                res.result
                  ? `Applied run ${prepared.binding.run_id} to review branch ${res.result.branch} at commit ${res.result.commit.slice(0, 12)} (main untouched).`
                  : `Applied run ${prepared.binding.run_id} to review branch ${prepared.binding.branch} (main untouched).`,
              async () => applyStudyRun(sid, prepared),
            );
            return outcome.ok ? (outcome.value.result ?? null) : null;
          }}
        />
        </React.Suspense>
      </ErrorBoundary>
      </>
      )}
    </>
    )
  ) : (
    <PageEmptyState
      icon={<GitBranch size={18} />}
      title={initialized ? 'Select or create a study' : 'Set up this project first'}
      description={
        initialized
          ? 'A study pins your evaluation protocol, immutable files, mutable files, and budget so every run stays comparable and auditable.'
          : 'Initialize the local .mlstack directory and SQLite ledger before creating studies or tracking runs. No training will start.'
      }
      action={
        !initialized ? (
          onSetupProject ? (
            <button type="button" className="btn-primary" onClick={onSetupProject}>
              Set up project
            </button>
          ) : undefined
        ) : onCreateStudy ? (
          <button type="button" className="btn-primary" onClick={onCreateStudy}>
            <Plus size={14} aria-hidden="true" />
            Create a study
          </button>
        ) : undefined
      }
    >
      {initialized && projectStudies.length > 0 && (
        <PageEmptyTiles label="Studies in this project">
          {projectStudies.map(item => (
            <PageEmptyTile
              key={item.id}
              title={item.title}
              description={`${item.mode ?? 'study'} · ${item.baseline ? `baseline ${item.baseline}` : 'no baseline yet'}`}
              badge={
                item.review ? (
                  <span className="badge badge-warn">{item.review}</span>
                ) : item.active ? (
                  <span className="badge badge-ok">Running</span>
                ) : item.coordinator ? (
                  <span className="badge badge-accent">{item.coordinator}</span>
                ) : (
                  <span className="badge">{item.mode ?? 'study'}</span>
                )
              }
              actionLabel="Open study"
              onAction={() => onOpenStudyDashboard?.(item.id)}
            />
          ))}
        </PageEmptyTiles>
      )}
    </PageEmptyState>
  );

  const activeRuns = runs.filter(run => run.study_id === selectedStudyId && ['active', 'running', 'starting', 'queued'].includes(run.status));
  const workspaceNav = hasStudy && (
    <AdaptiveNavigation
      navigation={navigation}
      status={selectedStudy?.pending_unlock ? 'Unlock review needed' : activeRuns.length ? activeRuns.length + ' active or queued' :
        activeAutoMode?.loop_active ? 'Auto Mode · ' + activeAutoMode.state :
        activeAutoMode?.last_error ? 'Auto Mode error' :
        readiness && !readiness.approved && selectedStudy?.mode === 'autonomous' ? 'Contract needs approval' :
        studyDetailsLoading ? 'Loading study…' : runsError ? 'Runs unavailable' : page === 'Runs' ? '' : runs.length + (runs.length === 1 ? ' run' : ' runs')}
      onChat={remoteMonitor ? undefined : openChat.current}
    />
  );
  const studyContent = (
    <main key={page} className="main-grid study-main adaptive-content">
      <section aria-label="Experiments" className="column study-dashboard">
        {!status && !notice ? <LoadingState label="Loading study dashboard…" /> : experimentPanels}
      </section>
    </main>
  );

  if (isStudyFirst && selectedStudyId) {
    const studyTitle = selectedStudy?.title ?? studyOverview?.title ?? selectedStudyId;
    return (
      <div className="app-shell" ref={shell}>
        <div className="workspace-chrome">
          <header className="bar thread-bar study-header">
            <div className="header-identity">
              <span className="header-crumb" title={resolvedProjectRoot ?? undefined}>{resolvedProjectRoot?.split('/').at(-1) ?? ''} /</span>
              <b title={studyTitle}>{studyTitle}</b>
              {remoteMonitor && <small className="header-meta">Paired monitor</small>}
              <span className="header-meta">
                {selectedStudy?.mode ?? studyOverview?.mode ?? 'study'}
                {selectedStudy ? ` · ep ${selectedStudy.protocol_epoch ?? 1}` : ''}
              </span>
            </div>
            <div className="header-actions push">
              <ConnectionStatusDot
                state={connectionState}
                onReconnectNow={handleReconnectNow}
                connectedLabel="Live"
              />
              <OpenInIdeButton
                projectRoot={resolvedProjectRoot}
                editors={editors}
                onError={msg => setNotice({ kind: 'error', text: msg })}
              />
              {onOpenPalette && (
                <button type="button" onClick={onOpenPalette} title="Command palette (Ctrl+K / Cmd+K)">Ctrl K</button>
              )}
              {onToggleNotifications && (
                <button
                  type="button"
                  aria-label={notificationsEnabled ? 'Mute notifications' : 'Enable notifications'}
                  title={notificationsEnabled ? 'Browser notifications on' : 'Browser notifications muted'}
                  onClick={handleToggleNotif}
                >
                  {notificationsEnabled ? <Bell size={15} aria-hidden="true" /> : <BellOff size={15} aria-hidden="true" />}
                </button>
              )}
              <button type="button" className="header-btn" aria-label="Refresh study" title="Refresh study" onClick={() => void refreshAll()}>
                <RefreshCw size={13} aria-hidden="true" /><span className="header-btn-label"> Refresh</span>
              </button>
              {!remoteMonitor && onNewStudyThread && (
                <button type="button" className="header-btn" onClick={() => onNewStudyThread(selectedStudyId)}>
                  <Plus size={13} aria-hidden="true" /> New thread
                </button>
              )}
            </div>
          </header>
          {workspaceNav}
        </div>

        <RecoveryBanner
          connectionState={connectionState}
          onReconnectNow={handleReconnectNow}
        />

        {notice && (
          <div className={`banner banner-with-actions ${notice.kind === 'ok' ? 'banner-ok' : 'banner-error'}`}>
            <span>{notice.text}</span>
            <button
              type="button"
              className="btn-ghost btn-compact"
              aria-label="Dismiss notice"
              onClick={() => setNotice(null)}
            >
              <X size={13} aria-hidden="true" />
              Dismiss
            </button>
          </div>
        )}

        {studyContent}

        <NotificationToasts
          notifications={notifications}
          onDismiss={id => setNotifications(prev => prev.filter(n => n.id !== id))}
        />
      </div>
    );
  }

  const save = thread ? (
    <button className="save-conversation" aria-label="Save conversation" title="Save conversation"
      type="button"
      disabled={temporary || currentChatBusy || remoteBusy || busy}
      onClick={() => void runAction('Conversation saved.', async () => {
        const saving = drafts?.get(key);
        await request(api.prefix + '/threads/' + thread.id + '/save', {
          method: 'POST',
          body: JSON.stringify({
            draft: currentChatDraft,
            mode: chatMode,
            provider: selectedProvider || null,
            model: selectedModel || null,
            effort: selectedEffort || null,
          }),
        });
        if (drafts?.get(key) === saving) drafts?.delete(key);
        await sync();
      })}
    >
      <Save size={15} aria-hidden="true"/><span>Save conversation</span>
    </button>
  ) : null;

  const links = [...new Set(currentChatMessages.flatMap(m => m.evidence ?? []))];
  return (
    <div className="app-shell" ref={shell}>
      <div className="workspace-chrome">
        <header className="bar thread-bar">
          <div className="header-identity">
            <span className="header-crumb" title={health?.project}>{health?.project.split('/').at(-1)} /</span>
            {thread && selectedStudyId ? (
              <div className="conversation-switcher">
                <select aria-label="Study conversation" title={selectedStudy?.title ?? selectedStudyId}
                  value={thread.id} onChange={event => onSelectThread?.(event.target.value)}>
                  {linkedThreads.map(item => <option key={item.id} value={item.id}>
                    {item.title}{item.archived ? ' · Archived' : item.responding ? ' · Responding' : ''}
                  </option>)}
                </select>
                <button type="button" aria-label="New study conversation" title="New study conversation"
                  onClick={() => onNewStudyThread?.(selectedStudyId)}><Plus size={16}/></button>
              </div>
            ) : <b title={selectedStudy?.title ?? 'Onboarding'}>{thread?.title ?? 'Workspace'}</b>}
          </div>
          <div className="header-actions push">
            <span className="header-conn-group">
              <ConnectionStatusDot
                state={connectionState}
                onReconnectNow={handleReconnectNow}
              />
              <small className="save-state">{thread?.archived ? 'Archived' : temporary ? 'Temporary' : unsaved ? 'Unsaved' : 'Saved'}</small>
            </span>
            <OpenInIdeButton
              projectRoot={resolvedProjectRoot}
              editors={editors}
              onError={msg => setNotice({ kind: 'error', text: msg })}
            />
            {onToggleNotifications && (
              <button
                type="button"
                aria-label={notificationsEnabled ? 'Mute notifications' : 'Enable notifications'}
                title={notificationsEnabled ? 'Browser notifications on' : 'Browser notifications muted'}
                onClick={handleToggleNotif}
              >
                {notificationsEnabled ? <Bell size={15} aria-hidden="true" /> : <BellOff size={15} aria-hidden="true" />}
              </button>
            )}
            {save}
          </div>
        </header>
        {workspaceNav}
      </div>

      <RecoveryBanner
        connectionState={connectionState}
        onReconnectNow={handleReconnectNow}
      />

      {notice && (
        <div className={`banner banner-with-actions ${notice.kind === 'ok' ? 'banner-ok' : 'banner-error'}`}>
          <span>{notice.text}</span>
          <button
            type="button"
            className="btn-ghost btn-compact"
            aria-label="Dismiss notice"
            onClick={() => setNotice(null)}
          >
            <X size={13} aria-hidden="true" />
            Dismiss
          </button>
        </div>
      )}

      {hasStudy && page !== 'Chat' && studyContent}
      <main className="main-grid" hidden={hasStudy && page !== 'Chat'}>
        <section className="column">
          <ErrorBoundary title="Conversation" resetKey={currentScope}>
            <React.Suspense fallback={<LoadingState label="Loading conversation…" />}>
              <AgentChat
                key={currentScope}
                studyPreview={!runsError && selectedStudyId ? {
                  title: selectedStudy?.title ?? 'Study overview',
                  baseline: runs.find(run => run.id === baselineRunId),
                  recommended: runs.find(run => run.id === recommendedRunId && run.id !== baselineRunId),
                  inspect,
                } : undefined}
                onboarding={!selectedStudyId}
                workspace
                archived={Boolean(thread?.archived)}
                checkConnection={api.checkAgent}
                onVerifyProvider={handleVerifyProvider}
                providers={providers}
                defaultProvider={defaultProvider}
                provider={selectedProvider}
                onProviderChange={handleProviderChange}
                agentConfig={agentConfig}
                agentConfigLoading={agentConfigLoading}
                onRefreshModels={handleRefreshAgentOptions}
                model={selectedModel}
                effort={selectedEffort}
                onModelChange={handleModelChange}
                onEffortChange={handleEffortChange}
                onAgentConfigUpdate={(cfg, providerId) => {
                  const activeKey = providerMemoryKey(selectedProviderRef.current, defaultProviderRef.current);
                  const incomingKey = providerId
                    ? providerMemoryKey(providerId, defaultProviderRef.current)
                    : activeKey;
                  if (incomingKey === activeKey) {
                    setAgentConfig(cfg);
                    setAgentConfigLoading(false);
                  }
                  if (providerId) {
                    setProviders(prev =>
                      prev.map(p => (p.id === providerId ? { ...p, sessionConfig: cfg } : p)),
                    );
                  }
                }}
                available={!thread?.archived && (health?.acp_available ?? false)}
                turnId={chatState.activeTurnByScope[currentScope]}
                acpMode={health?.acp_mode ?? 'antigravity'}
                acpDetail={health?.acp_detail ?? 'Connecting...'}
                mode={chatMode}
                onModeChange={mode => {
                  drafts?.set(key, { ...drafts.get(key), draft: currentChatDraft, mode });
                  setUnsaved(true);
                  setModes(prev => ({ ...prev, [currentScope]: mode }));
                }}
                messages={currentChatMessages}
                liveEvents={currentLiveChatEvents}
                draft={currentChatDraft}
                onDraftChange={updateDraft}
                busy={currentChatBusy || remoteBusy}
                onSend={handleSendChat}
                research={getDesktopBridge()?.getBootstrap && initialized && !remoteMonitor && !temporary && thread && selectedStudyId ? api.research : undefined}
                researchStudyId={selectedStudyId ?? undefined}
                memory={desktopChat && initialized && !remoteMonitor && thread ? api.memory : undefined}
                presets={chatPresets}
                pendingEditReviews={desktopChat && !remoteMonitor ? pendingEditReviews : undefined}
                onDecideEditReview={desktopChat && !remoteMonitor ? handleDecideEditReview : undefined}
                editScope={page === 'Chat' && interactive ? {
                  projectRoot: resolvedProjectRoot, study: selectedStudy.title,
                  mutable: selectedStudy.config?.mutable_paths ?? [],
                  immutable: selectedStudy.config?.immutable_paths ?? [],
                } : undefined}
                renderLaunch={desktopChat ? id => renderLaunch(id, true) : undefined}
                onProposeRun={interactive && !busy ? async proposal => {
                  if (proposal.run_id) return inspect(proposal.run_id);
                  const result = await runAction('Run proposed. Review it in Desktop before launch.',
                    () => api.proposeChatRun(proposal.turn_id));
                  if (!result.ok) return;
                  const runId = result.value.run_id;
                  setChatState(prev => ({
                    ...prev,
                    messagesByScope: {
                      ...prev.messagesByScope,
                      [currentScope]: (prev.messagesByScope[currentScope] ?? []).map(message =>
                        message.proposal?.turn_id === proposal.turn_id
                          ? { ...message, proposal: { ...proposal, run_id: runId } } : message),
                    },
                  }));
                  if (!desktopChat) inspect(runId);
                } : undefined}
                onCancel={remoteBusy && !pending?.has(key) ? undefined : handleCancelChat}
              />
            </React.Suspense>
          </ErrorBoundary>

          {selectedStudyId && links.length > 0 && (
            <div className="run-links">
              {links.map(id => <button type="button" key={id} onClick={() => inspect(id)}>Inspect {id}</button>)}
            </div>
          )}
        </section>
      </main>

      <NotificationToasts
        notifications={notifications}
        onDismiss={id => setNotifications(prev => prev.filter(n => n.id !== id))}
      />
    </div>
  );
}
