import { ActivityContext } from './workspace-tools.js';
import { AdaptiveNavigation, useAdaptiveNavigation } from './AdaptiveNavigation.js';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BellOff, GitBranch, LayoutDashboard, Plus, RefreshCw, X } from 'lucide-react';
import { VersionA, Icon } from './VersionA.js';
import { getResolvedApiBaseUrl, projectApi, request } from './api.js';
import { OpenInIdeButton } from './components/OpenInIdeButton.js';
import { AutoModeBar } from './components/AutoModeBar.js';
import { EvidenceAndDecision } from './components/EvidenceAndDecision.js';
import { ReplicationPlan } from './components/ReplicationPlan.js';
import { ComparisonMetrics } from './components/ComparisonMetrics.js';
import { RunLaunch } from './components/RunLaunch.js';
import { ExperimentInspector } from './components/ExperimentInspector.js';
import { StudyResultsSummary } from './components/StudyResultsSummary.js';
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
  requestBrowserNotificationPermission,
  type WorkbenchNotification,
} from './notifications.js';
import { clampExperimentsWidth, DEFAULT_EXPERIMENTS_WIDTH } from './preferences.js';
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
  ChatSsePayload,
  Conversation,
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

const StudyCharts = React.lazy(() => import('./components/ChartsAndTree.js'));
const AgentChat = React.lazy(() => import('./components/AgentChat.js'));

export function App() {
  return (
    <VersionA
      render={props => (
        <WorkspaceStage
          adaptiveLayout={props.adaptiveLayout}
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
          panelWidth={props.panelWidth}
          onPanelWidthChange={props.onPanelWidthChange}
          notificationsEnabled={props.notificationsEnabled}
          onToggleNotifications={props.onToggleNotifications}
          onOpenStudyDashboard={props.onOpenStudyDashboard}
          onOpenPalette={props.onOpenPalette}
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
          adaptiveLayout={props.adaptiveLayout}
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
  adaptiveLayout: boolean;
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
  panelWidth?: number;
  onPanelWidthChange?: (width: number) => void;
  notificationsEnabled?: boolean;
  onToggleNotifications?: () => void;
  onOpenStudyDashboard?: (studyId: string) => void;
  onOpenPalette?: () => void;
  onRegisterPaletteActions?: (contribution: WorkspacePaletteContribution | null) => void;
  linkedThreads?: Array<{ id: string; title: string; archived: number; responding: boolean }>;
  projectStudies?: StudyOverviewItem[];
  onCreateStudy?: () => void;
  onSetupProject?: () => void;
  onSelectThread?: (threadId: string) => void;
  onNewStudyThread?: (studyId: string) => void;
}

function WorkspaceStage({
  adaptiveLayout,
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
  panelWidth,
  onPanelWidthChange,
  notificationsEnabled = true,
  onToggleNotifications,
  onOpenStudyDashboard,
  onOpenPalette,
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
    pauseStudy,
    prepareApplyStudyRun,
    prepareApproveStudy,
    prepareApproveUnlock,
    rejectUnlock,
    resumeStudy,
    sendChatTurn,
    startAutoMode,
    steerStudy,
    stopAutoMode,
  } = api;

  const local = thread && drafts ? drafts.get(key) : undefined;
  const [unsaved, setUnsaved] = useState(Boolean(thread && (thread.unsaved || local)));
  const [remoteBusy, setRemoteBusy] = useState(
    Boolean(thread && ((pending?.has(key) ?? false) || thread.messages.some(m => m.status === 'running'))),
  );
  const scope = studyScopeKey(selectedStudyId);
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
  const [evidenceTab, setEvidenceTab] = useState<'decision' | 'diff' | 'logs'>('decision');
  const [runEvidence, setRunEvidence] = useState<ScopedRunEvidenceState>(createEmptyRunEvidenceState);
  const [runDetailState, setRunDetailState] = useState<ScopedRunDetailState>(createEmptyRunDetailState);
  const [compareBaselineId, setCompareBaselineId] = useState('');
  const [compareCandidateId, setCompareCandidateId] = useState('');
  const [compareAggregation, setCompareAggregation] = useState<AggregationPoint>('final');
  const [comparisonState, setComparisonState] = useState<ScopedComparisonState>(createEmptyComparisonState);
  const [panel, setPanel] = useState(isStudyFirst);
  const [full, setFull] = useState(false);
  const [width, setWidth] = useState(() => clampExperimentsWidth(panelWidth ?? DEFAULT_EXPERIMENTS_WIDTH));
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

  const adaptive = adaptiveLayout && Boolean(selectedStudyId);
  const activeAutoMode = selectedStudyId ? (status?.auto_mode[selectedStudyId] ?? null) : null;
  const navigation = useAdaptiveNavigation({
    auto: activeAutoMode,
    enabled: adaptive, studyId: selectedStudyId, projectId, hasThread: Boolean(thread),
    snapshot: loadedStudyId === selectedStudyId && !runsError ? runs : null,
    occupied: Boolean(busy || remoteBusy || chatState.activeTurnByScope[scope] ||
      chatState.draftByScope[scope] || selectedRunId || compareCandidateId),
  });
  const { page, open } = navigation;
  const reviewRequested = useRef(false);
  useEffect(() => {
    // Switching adaptive destinations unmounts the dialog. Discard its daemon binding too.
    if (reviewRequested.current) {
      reviewRequested.current = false;
      void api.invalidate().catch(() => {});
    }
  }, [adaptive, page, api]);
  const inspectorVisible = adaptive ? page === 'Runs' || page === 'Review' : isStudyFirst || panel;
  const tabClientIdRef = useRef<string>(tab);
  const syncRef = useRef<() => Promise<void>>(async () => {});
  const scheduleRefreshRef = useRef<() => void>(() => {});
  const pushNotificationRef = useRef<(note: WorkbenchNotification | null) => void>(() => {});
  const triggerAutoRunDetailRefreshRef = useRef<(eventType?: string) => void>(() => {});
  const selectedStudyIdRef = useRef<string | null>(null);
  const selectedRunIdRef = useRef<string | null>(null);
  const inspectorVisibleRef = useRef(inspectorVisible);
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
  pageVisibleRef.current = pageVisible;
  runDetailStateRef.current = runDetailState;
  notificationsEnabledRef.current = notificationsEnabled;

  useEffect(() => {
    if (panelWidth !== undefined) setWidth(clampExperimentsWidth(panelWidth));
  }, [panelWidth]);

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
          : fetchStatus().catch(error => {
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
    setRunEvidence(transition.evidence);
    if (transition.selectedRunId) setEvidenceTab('diff');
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
  }, [fetchProviders, remoteMonitor]);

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
  }, [fetchAgentOptions, selectedProvider, agentOptionsRefreshNonce, thread?.id]);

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

  const loadRunEvidence = useCallback((targetRunId: string, options?: { fullDiff?: boolean }) => {
    evidenceAbortRef.current?.abort();
    const controller = new AbortController();
    evidenceAbortRef.current = controller;
    const signal = controller.signal;
    const originStudyId = selectedStudyIdRef.current;
    const req = epochGuardRef.current.begin('runDetails');
    setRunEvidence(beginRunEvidenceLoad(originStudyId, targetRunId));

    const diffPromise = fetchRunDiff(targetRunId, signal, { full: options?.fullDiff }).then(
      diff => ({ diff, error: null as string | null }),
      err => ({ diff: null, error: signal.aborted ? null : err instanceof Error ? err.message : String(err) }),
    );
    const logsPromise = fetchRunLogs(targetRunId, signal).then(
      logs => ({ logs, error: null as string | null }),
      err => ({ logs: null, error: signal.aborted ? null : err instanceof Error ? err.message : String(err) }),
    );

    void Promise.all([diffPromise, logsPromise]).then(([diffRes, logsRes]) => {
      if (evidenceAbortRef.current === controller) evidenceAbortRef.current = null;
      if (signal.aborted) return;
      const committed = commitRunEvidenceResult({
        currentStudyId: selectedStudyIdRef.current,
        currentRunId: selectedRunIdRef.current,
        originStudyId,
        targetRunId,
        requestToken: req.token,
        currentToken: epochGuardRef.current.current('runDetails'),
        diff: diffRes.diff,
        logs: logsRes.logs,
        diffError: diffRes.error,
        logsError: logsRes.error,
      });
      if (committed) {
        setRunEvidence(committed);
      }
    });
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
            loadRunEvidence(targetRunId);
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
    if (!selectedRunId || !inspectorVisible) {
      cancelPendingRunEvidence();
      if (!selectedRunId) setRunEvidence(clearRunEvidenceState());
      return;
    }
    loadRunEvidence(selectedRunId);
    return () => {
      cancelPendingRunEvidence();
    };
  }, [selectedRunId, selectedStudyId, inspectorVisible, loadRunEvidence, cancelPendingRunEvidence]);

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
        if (threadId) void syncRef.current().catch(() => {});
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

  const handleSendChat = async (prompt: string, attachments?: ChatAttachmentInput[]) => {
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
    } catch {
      const aborted = controller.signal.aborted;
      const failure: ChatMessage = {
        id: `a-${turnId}`,
        role: 'assistant',
        mode: chatMode,
        status: aborted ? 'cancelled' : 'failed',
        text: aborted ? 'Generation stopped.' : 'Turn interrupted. Check the workbench and ACP setup before resending.',
        timestamp: new Date().toISOString(),
      };
      setChatState(prev => finishScopedChatTurn(prev, originScope, turnId, failure));
      return false;
    } finally {
      const current = pending.get(key);
      if (current?.turnId === turnId) {
        pending.delete(key);
        void sync().catch(() => {});
      }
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
  const interactive = adaptive && !remoteMonitor && selectedStudy?.mode === 'interactive' && selectedStudy.status === 'active';
  const proposed = interactive && !runsError && runs.find(run =>
    run.id === selectedRunId && run.study_id === selectedStudyId && run.kind === 'managed' &&
    run.status === 'proposed' && run.protocol_epoch === (selectedStudy.protocol_epoch ?? 1));
  const resolvedProjectRoot = health?.project ?? projectRoot ?? null;

  const evidenceAnchor = useRef<HTMLDivElement>(null);
  const inspect = useCallback((id: string) => {
    handleSelectRun(id);
    if (adaptive) open('Runs');
    else if (!isStudyFirst) setPanel(true);
    requestAnimationFrame(() => evidenceAnchor.current?.scrollIntoView?.({ block: 'start' }));
  }, [handleSelectRun, isStudyFirst, adaptive, open]);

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
      if (adaptive) {
        if (!remoteMonitor) actions.push({ id: 'ws:chat', category: 'Navigation', title: 'Open Chat',
          onSelect: () => openChat.current() });
        for (const [destination, title] of [
          ['Runs', 'Open Monitor'], ['Charts', 'Open Charts & lineage'],
          ['Review', 'Open Review'], ['Automation', 'Open Auto Mode'],
        ] as const) {
          actions.push({ id: 'ws:' + destination, category: 'Navigation', title, onSelect: () => open(destination) });
        }
      }
      actions.push(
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
            if (adaptive) open('Review');
            else if (!isStudyFirst) setPanel(true);
            setEvidenceTab('decision');
            requestAnimationFrame(() => evidenceAnchor.current?.scrollIntoView?.({ block: 'start' }));
          },
        },
        {
          id: 'ws:tab-diff',
          category: 'Navigation',
          title: 'Open Run Diff',
          keywords: ['patch', 'git'],
          onSelect: () => {
            if (adaptive) open('Review');
            else if (!isStudyFirst) setPanel(true);
            setEvidenceTab('diff');
            requestAnimationFrame(() => evidenceAnchor.current?.scrollIntoView?.({ block: 'start' }));
          },
        },
        {
          id: 'ws:tab-logs',
          category: 'Navigation',
          title: 'Open Run Logs',
          keywords: ['stdout', 'stderr'],
          onSelect: () => {
            if (adaptive) open('Review');
            else if (!isStudyFirst) setPanel(true);
            setEvidenceTab('logs');
            requestAnimationFrame(() => evidenceAnchor.current?.scrollIntoView?.({ block: 'start' }));
          },
        },
      );
      for (const r of runs.slice(0, 20)) {
        actions.push({
          id: `run:${r.id}`,
          category: 'Runs',
          title: `${r.name} (${r.id})`,
          subtitle: `${r.status} · epoch ${r.protocol_epoch}`,
          keywords: [r.metric, r.id],
          onSelect: () => inspect(r.id),
        });
      }
    }
    onRegisterPaletteActions({ actions });
    return () => onRegisterPaletteActions(null);
  }, [onRegisterPaletteActions, selectedStudyId, runs, isStudyFirst, inspect, refreshAll, adaptive, open, remoteMonitor]);

  const shell = useRef<HTMLDivElement>(null);
  function closePanel() {
    cancelPendingRunDetail();
    cancelPendingRunEvidence();
    cancelPendingComparison();
    void api.invalidate().catch(() => {});
    setPanel(false);
    setFull(false);
    shell.current?.querySelector('textarea')?.focus();
  }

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

  const automationPanels = selectedStudyId && (
    <>
      <ErrorBoundary title="Auto Mode & Slot Pool" resetKey={selectedStudyId}>
        <AutoModeBar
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
          onStartAutoMode={remoteMonitor ? undefined : async () => {
            const targetId = selectedStudyIdRef.current;
            if (!targetId || configStatus !== 'ready') return;
            await runAction('Auto Mode request accepted.', async () => {
              await startAutoMode(targetId, {
                provider: studyAgentConfig.provider || undefined,
                model: studyAgentConfig.model || undefined,
                effort: studyAgentConfig.effort || undefined,
              });
            });
          }}
          onStopAutoMode={async () => {
            const targetId = selectedStudyIdRef.current;
            if (!targetId) return;
            await runAction('Auto Mode stopped (detached jobs remain independent).', async () => {
              await stopAutoMode(targetId);
            });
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
      <ErrorBoundary title="Study Readiness" resetKey={selectedStudyId}>
        <ReadinessCard
          remoteMonitor={remoteMonitor}
          projectRoot={resolvedProjectRoot}
          projectId={projectId}
          study={selectedStudy}
          readiness={readiness}
          readinessError={readinessError}
          onRetryReadiness={selectedStudyId ? () => void refreshStudyDetails(selectedStudyId) : undefined}
          busy={busy}
          theme={theme}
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
      {adaptive && (page === 'Automation' || page === 'Review') && activeAutoMode?.state === 'stopped' &&
        !activeAutoMode.loop_active && activeAutoMode.study_id === selectedStudyId && (
        <section className="card auto-outcome" aria-label="Auto Mode outcome">
          <div>
            <strong>Auto Mode stopped · {activeAutoMode.turns_executed} turns</strong>
            <div className="muted">{activeAutoMode.last_error ||
              activeAutoMode.last_stopped_reason?.replaceAll('_', ' ') || 'No reason reported'}</div>
          </div>
          {page === 'Review' && <button onClick={() => open('Automation')}>Coordinator details</button>}
          <button onClick={() => open('Runs')}>Inspect runs</button>
          {page === 'Automation' && <button onClick={() => {
            setEvidenceTab('decision');
            open('Review');
          }}>Review evidence</button>}
        </section>
      )}
      {adaptive && page === 'Automation' && automationPanels}
      {!adaptive && (
        <StudyResultsSummary
          key={projectId}
          study={selectedStudy}
          runs={runs}
          runsError={runsError}
          baselineRunId={baselineRunId}
          fetchCompare={fetchCompare}
        />
      )}

      <div ref={evidenceAnchor} className="evidence-anchor" />

      {(!adaptive || page === 'Runs') && (
      <ErrorBoundary title="Experiment Inspector" resetKey={selectedStudyId}>
        <ExperimentInspector
          adaptive={adaptive}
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
          recommendedRunId={recommendedRunId}
          runDetailState={visibleRunDetail}
          launchAction={proposed && <RunLaunch
            key={JSON.stringify([projectId, selectedStudyId, proposed.id, proposed.protocol_epoch])}
            projectId={projectId} projectRoot={resolvedProjectRoot} run={proposed} busy={busy || currentChatBusy || remoteBusy}
            prepare={() => handlePrepare(() => api.prepareLaunch(proposed.id))}
            discard={() => { void api.invalidate().catch(() => {}); }}
            launch={async prepared => {
              const result = await runAction(res => res.already_launched ? `Job ${res.job_id} already exists.` : `Started job ${res.job_id}.`, () => api.launchRun(prepared));
              if (result.ok) loadRunDetail(result.value.run_id, { isBackgroundRefresh: false, force: true });
            }}
          />}
          comparisonState={visibleComparison}
          comparisonMetrics={adaptive && visibleComparison.result && currentCompareOwner && (
            <ComparisonMetrics key={JSON.stringify(currentCompareOwner)} load={fetchRunDetail}
              studyId={selectedStudyId} baselineId={compareBaselineId} candidateId={compareCandidateId}/>
          )}
          compareBaselineId={compareBaselineId}
          compareCandidateId={compareCandidateId}
          compareAggregation={compareAggregation}
          onSelectRun={inspect}
          onRefreshRun={() => {
            if (selectedRunId) {
              loadRunDetail(selectedRunId, { isBackgroundRefresh: false, force: true });
              loadRunEvidence(selectedRunId);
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
      </ErrorBoundary>
      )}

      {!adaptive && (selectedStudy?.mode === 'autonomous' || selectedStudy?.pending_unlock ? automationPanels : (
        <details key={selectedStudyId} className="card">
          <summary>Auto Mode &amp; study readiness</summary>
          <div className="column">{automationPanels}</div>
        </details>
      ))}

      {(!adaptive || page === 'Charts') && (
      <ErrorBoundary title="Charts & Lineage Tree" resetKey={selectedStudyId}>
        <React.Suspense fallback={<LoadingState label="Loading study charts…" />}>
          <StudyCharts key={JSON.stringify([projectId, selectedStudyId])} api={api}
            studyId={selectedStudyId} runs={runs} selectedRunId={selectedRunId} onSelectRun={inspect} />
        </React.Suspense>
      </ErrorBoundary>
      )}

      {(!adaptive || page === 'Review') && (
      <>
      {adaptive && !remoteMonitor && evidenceTab === 'decision' && !runsError && (
        <ReplicationPlan runs={runs} studyId={selectedStudyId} baselineId={baselineRunId}
          preferredId={selectedRunId ?? recommendedRunId}
          blocked={currentChatDraft ? 'Finish your current draft first.' :
            currentChatBusy || remoteBusy ? 'Wait for the current turn to finish.' : undefined}
          onDraft={thread && !thread.archived ? text => { updateDraft(text); open('Chat'); } : undefined}/>
      )}
      <ErrorBoundary title="Evidence & Decision Report" resetKey={`${selectedStudyId}:${selectedRunId ?? ''}`}>
        <EvidenceAndDecision
          remoteMonitor={remoteMonitor}
          projectRoot={resolvedProjectRoot}
          key={selectedRunId}
          projectId={projectId}
          initialTab={selectedRunId ? 'diff' : 'decision'}
          activeTab={evidenceTab}
          onTabChange={setEvidenceTab}
          studyId={selectedStudyId}
          selectedRunId={selectedRunId}
          availableRunCount={runs.length}
          runDiff={visibleRunEvidence.diff}
          runLogs={visibleRunEvidence.logs}
          runEvidenceLoading={visibleRunEvidence.loading}
          runDiffError={visibleRunEvidence.diffError}
          runLogsError={visibleRunEvidence.logsError}
          decision={decision}
          decisionError={decisionError}
          busy={busy}
          theme={theme}
          onSelectRun={adaptive ? handleSelectRun : inspect}
          onInspectLatestRun={
            runs.length > 0 ? () => (adaptive ? handleSelectRun : inspect)(runs[0]!.id) : undefined
          }
          onRefreshEvidence={
            selectedRunId ? () => loadRunEvidence(selectedRunId) : undefined
          }
          onLoadFullDiff={
            selectedRunId ? () => loadRunEvidence(selectedRunId, { fullDiff: true }) : undefined
          }
          onRefreshDecision={
            selectedStudyId ? () => void refreshStudyDetails(selectedStudyId) : undefined
          }
          onCompareRuns={(baseId, candId) => {
            if (adaptive) open('Runs');
            setCompareBaselineId(baseId);
            setCompareCandidateId(candId);
            handleRunCompare([baseId], [candId], compareAggregation);
          }}
          onPrepareApplyRun={(sid, runId) => handlePrepare(() => prepareApplyStudyRun(sid, runId))}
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
  const workspaceNav = adaptive && selectedStudyId && (
    <AdaptiveNavigation
      navigation={navigation}
      status={selectedStudy?.pending_unlock ? 'Unlock review needed' : activeRuns.length ? activeRuns.length + ' active or queued' :
        activeAutoMode?.loop_active ? 'Auto Mode · ' + activeAutoMode.state :
        activeAutoMode?.last_error ? 'Auto Mode error' :
        readiness && !readiness.approved && selectedStudy?.mode === 'autonomous' ? 'Contract needs approval' :
        studyDetailsLoading ? 'Loading study…' : runsError ? 'Runs unavailable' : runs.length + ' runs'}
      onChat={remoteMonitor ? undefined : openChat.current}
    />
  );
  const studyContent = (
    <main key={adaptive ? page : 'classic'} className={'main-grid study-main' + (adaptive ? ' adaptive-content' : '')}>
      <section aria-label="Experiments" className="column study-dashboard">
        {!status && !notice ? <LoadingState label="Loading study dashboard…" /> : experimentPanels}
      </section>
    </main>
  );

  if (isStudyFirst && selectedStudyId) {
    const studyTitle = selectedStudy?.title ?? studyOverview?.title ?? selectedStudyId;
    return (
      <div className="app-shell" ref={shell}>
        <header className="bar thread-bar study-header">
          <span title={resolvedProjectRoot ?? undefined}>{resolvedProjectRoot?.split('/').at(-1) ?? ''} /</span>
          <b>{studyTitle}</b>
          {remoteMonitor && <small>Paired monitor</small>}
          <span className="badge">{selectedStudy?.mode ?? studyOverview?.mode ?? 'study'}</span>
          {selectedStudy && <span className="badge">{selectedStudy.status} · ep {selectedStudy.protocol_epoch ?? 1}</span>}
          <span className="push">
            <ConnectionStatusDot
              state={connectionState}
              onReconnectNow={handleReconnectNow}
              connectedLabel="Live"
            />
          </span>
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
          <button type="button" onClick={() => void refreshAll()}>
            <RefreshCw size={14} aria-hidden="true" /> Refresh
          </button>
          {!remoteMonitor && onNewStudyThread && (
            <button type="button" className="primary" onClick={() => onNewStudyThread(selectedStudyId)}>
              <Plus size={14} aria-hidden="true" /> New thread
            </button>
          )}
        </header>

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

        {!adaptive && linkedThreads.length > 0 && onSelectThread && (
          <div className="study-threads-bar" aria-label="Linked study threads">
            <small className="muted">Study threads:</small>
            {linkedThreads.map(t => (
              <button key={t.id} type="button" className="study-thread-chip" onClick={() => onSelectThread(t.id)}>
                {t.title}
                {t.responding && <small> · Responding</small>}
              </button>
            ))}
          </div>
        )}

        {workspaceNav}
        {studyContent}

        <NotificationToasts
          notifications={notifications}
          onDismiss={id => setNotifications(prev => prev.filter(n => n.id !== id))}
        />
      </div>
    );
  }

  const save = thread ? (
    <button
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
      Save conversation
    </button>
  ) : null;

  const links = [...new Set(currentChatMessages.flatMap(m => m.evidence ?? []))];
  return (
    <div className="app-shell" ref={shell}>
      <header className="bar thread-bar">
        <span title={health?.project}>{health?.project.split('/').at(-1)} /</span>
        {adaptive && thread && selectedStudyId ? (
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
        <span className="push">
          <ConnectionStatusDot
            state={connectionState}
            onReconnectNow={handleReconnectNow}
            connectedLabel={thread?.archived ? 'Archived' : temporary ? 'Temporary' : unsaved ? 'Unsaved' : 'Saved'}
          />
        </span>
        <OpenInIdeButton
          projectRoot={resolvedProjectRoot}
          editors={editors}
          onError={msg => setNotice({ kind: 'error', text: msg })}
        />
        {!adaptive && selectedStudyId && onOpenStudyDashboard && (
          <button type="button" onClick={() => onOpenStudyDashboard(selectedStudyId)}>
            <LayoutDashboard size={15} aria-hidden="true" /> Study Dashboard
          </button>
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
        {save}
        {!adaptive && <button type="button" aria-expanded={panel} onClick={() => panel ? closePanel() : setPanel(true)}>
          <Icon kind="chart" />Experiments
        </button>}
      </header>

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

      {workspaceNav}
      {adaptive && page !== 'Chat' && studyContent}
      <main className="main-grid" hidden={adaptive && page !== 'Chat'}>
        <section className="column">
          {!adaptive && selectedStudy && (readiness || readinessError) && (
            <ErrorBoundary title="Study readiness" resetKey={selectedStudyId}>
              <ReadinessCard
                projectRoot={resolvedProjectRoot}
                compact
                projectId={projectId}
                study={selectedStudy}
                readiness={readiness}
                readinessError={readinessError}
                onRetryReadiness={selectedStudyId ? () => void refreshStudyDetails(selectedStudyId) : undefined}
                busy={busy}
                theme={theme}
                onOpenExperiments={() => setPanel(true)}
                onPrepareApproveStudy={sid => handlePrepare(() => prepareApproveStudy(sid))}
                onApproveStudy={handleApproveStudy}
                onPrepareApproveUnlock={sid => handlePrepare(() => prepareApproveUnlock(sid))}
                onApproveUnlock={handleApproveUnlock}
                onRejectUnlock={handleRejectUnlock}
              />
            </ErrorBoundary>
          )}

          <ErrorBoundary title="Conversation" resetKey={currentScope}>
            <React.Suspense fallback={<LoadingState label="Loading conversation…" />}>
              <AgentChat
                key={currentScope}
                studyPreview={adaptive && !runsError && selectedStudyId ? {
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
                  inspect(runId);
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

        {!adaptive && panel && (
          <section
            aria-label="Experiments"
            className={'column experiments' + (full ? ' full' : '')}
            style={{ width }}
            onKeyDown={e => {
              if (e.key === 'Escape' && !shell.current?.querySelector('[role="dialog"]')) closePanel();
            }}
          >
            <div
              className="grip"
              role="separator"
              aria-label="Resize experiments"
              aria-orientation="vertical"
              tabIndex={0}
              aria-valuenow={width}
              aria-valuemin={340}
              aria-valuemax={1000}
              onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
              onPointerMove={e => {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  const next = clampExperimentsWidth(window.innerWidth - e.clientX);
                  setWidth(next);
                  onPanelWidthChange?.(next);
                }
              }}
              onKeyDown={e => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                  setWidth(w => {
                    const next = clampExperimentsWidth(w + (e.key === 'ArrowLeft' ? 32 : -32));
                    onPanelWidthChange?.(next);
                    return next;
                  });
                }
              }}
            />
            <div className="bar panel-bar">
              <b>Experiments</b>
              <button type="button" className="push" onClick={() => void refreshAll()}>Refresh</button>
              <button type="button" onClick={() => setFull(!full)}>{full ? 'Restore' : 'Expand'}</button>
              <button type="button" autoFocus aria-label="Close experiments" onClick={closePanel}>✕</button>
            </div>
            {experimentPanels}
          </section>
        )}
      </main>

      <NotificationToasts
        notifications={notifications}
        onDismiss={id => setNotifications(prev => prev.filter(n => n.id !== id))}
      />
    </div>
  );
}
