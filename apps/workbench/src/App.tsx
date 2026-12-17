import React, { useCallback, useEffect, useRef, useState } from 'react';
import { VersionA, Icon } from './VersionA.js';
import { projectApi, request } from './api.js';
import { ProjectPicker, type Conversation } from './ProjectPicker.js';
import { AutoModeBar } from './components/AutoModeBar.js';
import { ChartsAndTree } from './components/ChartsAndTree.js';
import { ChatPanel, type ChatMessage } from './components/ChatPanel.js';
import { EvidenceAndDecision } from './components/EvidenceAndDecision.js';
import { ExperimentInspector } from './components/ExperimentInspector.js';
import { ReadinessCard } from './components/ReadinessCard.js';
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
  ChatSsePayload,
  DecisionReportResponse,
  HealthResponse,
  LedgerEvent,
  PreparedApplyApprovalResponse,
  PreparedStudyApprovalResponse,
  PreparedUnlockApprovalResponse,
  ReportDataResponse,
  RunListItem,
  RunTreeNode,
  StatusResponse,
  StudyReadinessReport,
} from './types.js';

function createTurnId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `turn-${crypto.randomUUID()}`;
  }
  return `turn-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

const AgentChat = React.lazy(() => import('./components/AgentChat.js'));

export function resolveWorkbenchUi(search?: string): { modern: boolean; useAgentChat: boolean } {
  const raw = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const params = new URLSearchParams(raw);
  const modern = params.get('ui') !== 'classic';
  const useAgentChat = modern || params.get('chat') === 'assistant';
  return { modern, useAgentChat };
}

export const App = () => {
  const { modern, useAgentChat } = resolveWorkbenchUi();
  const Picker = modern ? VersionA : ProjectPicker;
  return (
    <Picker
      render={props => (
        <Workspace key={conversationKey(props.thread)} {...props} modern={modern} useAgentChat={useAgentChat} />
      )}
    />
  );
};

function Workspace({
  thread,
  tab,
  access,
  drafts,
  pending,
  steeringDrafts,
  steeringStatus,
  temporary,
  initialized = true,
  modern,
  useAgentChat,
}: Conversation & { modern: boolean; useAgentChat: boolean }) {
  const Chat = useAgentChat ? AgentChat : ChatPanel;
  const selectedStudyId = thread.study_id;
  const key = conversationKey(thread);
  const api = React.useMemo(() => projectApi(thread.project_id, tab, thread.id, selectedStudyId),
    [thread.project_id, thread.id, selectedStudyId, tab]);
  const {
    applyStudyRun,
    approveStudy,
    approveUnlock,
    cancelChatTurn,
    cancelRun,
    fetchCompare,
    fetchDecisionReport,
    fetchHealth,
    fetchReadiness,
    fetchReportData,
    fetchRunDetail,
    fetchRunDiff,
    fetchRunLogs,
    fetchRuns,
    fetchRunTree,
    fetchStatus,
    fetchAgentOptions,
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
  const local = drafts.get(key);
  const [unsaved, setUnsaved] = useState(thread.unsaved || !!local);
  const [remoteBusy, setRemoteBusy] = useState(pending.has(key) || thread.messages.some(m => m.status === 'running'));
  const scope = studyScopeKey(selectedStudyId);
  useEffect(() => () => { void api.invalidate().catch(() => {}); }, [api]);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [agentConfig, setAgentConfig] = useState<AgentSessionConfig | null>(null);
  const [selectedModel, setSelectedModel] = useState<string>('');
  const [selectedEffort, setSelectedEffort] = useState<string>('');
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [readiness, setReadiness] = useState<StudyReadinessReport | null>(null);
  const [tree, setTree] = useState<RunTreeNode[]>([]);
  const [runs, setRuns] = useState<RunListItem[]>([]);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [reportData, setReportData] = useState<ReportDataResponse | null>(null);
  const [decision, setDecision] = useState<DecisionReportResponse | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runEvidence, setRunEvidence] = useState<ScopedRunEvidenceState>(createEmptyRunEvidenceState);
  const [runDetailState, setRunDetailState] = useState<ScopedRunDetailState>(createEmptyRunDetailState);
  const [compareBaselineId, setCompareBaselineId] = useState('');
  const [compareCandidateId, setCompareCandidateId] = useState('');
  const [compareAggregation, setCompareAggregation] = useState<AggregationPoint>('final');
  const [comparisonState, setComparisonState] = useState<ScopedComparisonState>(createEmptyComparisonState);
  const [panel, setPanel] = useState(false);
  const [full, setFull] = useState(false);
  const [width, setWidth] = useState(460);
  const [pageVisible, setPageVisible] = useState(
    () => (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'),
  );
  const inspectorVisible = !modern || panel;

  const [sseConnected, setSseConnected] = useState(false);
  const [recentEvents, setRecentEvents] = useState<LedgerEvent[]>([]);
  const [modes, setModes] = useState<Record<string, AgentMode>>({ [scope]: local?.mode ?? thread.mode });
  const chatMode = modes[studyScopeKey(selectedStudyId)] ?? 'discuss';
  const [chatState, setChatState] = useState(() => ({
    ...createScopedChatState(), messagesByScope: { [scope]: thread.messages },
    draftByScope: { [scope]: local?.draft ?? thread.draft },
  }));
  const currentSteeringScope = selectedStudyId ? steeringScopeKey(thread.project_id, selectedStudyId) : null;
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

  const tabClientIdRef = useRef<string>(tab);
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

  selectedStudyIdRef.current = selectedStudyId;
  selectedRunIdRef.current = selectedRunId;
  inspectorVisibleRef.current = inspectorVisible;
  pageVisibleRef.current = pageVisible;
  runDetailStateRef.current = runDetailState;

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

  const refreshStudyDetails = useCallback(async (studyId: string) => {
    const req = epochGuardRef.current.begin('studyDetails');
    const [r, t, rep, dec, runListResult] = await Promise.all([
      fetchReadiness(studyId).catch(() => null),
      fetchRunTree(studyId).catch(() => ({ study_id: studyId, tree: [] })),
      fetchReportData(studyId).catch(() => null),
      fetchDecisionReport(studyId).catch(() => null),
      fetchRuns(studyId).then(
        res => ({ ok: true as const, runs: res.runs }),
        err => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
      ),
    ]);
    if (!req.isCurrent() || selectedStudyIdRef.current !== studyId) return;
    setReadiness(r);
    setTree(t.tree);
    setReportData(rep);
    setDecision(dec);
    if (runListResult.ok) {
      setRuns(runListResult.runs);
      setRunsError(null);
    } else {
      setRunsError(runListResult.error);
    }
  }, []);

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
        setReadiness(null);
        setTree([]);
        setRuns([]);
        setRunsError(null);
        setReportData(null);
        setDecision(null);
      }
    } catch (error) {
      if (!req.isCurrent()) return;
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  }, [refreshStudyDetails, initialized, selectedStudyId]);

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
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void refreshAll();
    }, 250);
  }, [refreshAll]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    let active = true;
    void fetchAgentOptions()
      .then(res => {
        if (active && res.config) setAgentConfig(res.config);
      })
      .catch(() => {
        /* Model/effort options are optional; fall back to ACP defaults cleanly. */
      });
    return () => {
      active = false;
    };
  }, [fetchAgentOptions]);

  const handleModelChange = useCallback(
    (nextModel: string) => {
      setSelectedModel(nextModel);
      if (selectedEffort && agentConfig) {
        const effModel = nextModel || agentConfig.currentModel || '';
        const allowed = effModel && Object.prototype.hasOwnProperty.call(agentConfig.effortsByModel, effModel)
          ? agentConfig.effortsByModel[effModel]
          : null;
        if (allowed && !allowed.includes(selectedEffort)) {
          setSelectedEffort('');
        }
      }
    },
    [agentConfig, selectedEffort],
  );

  const loadRunEvidence = useCallback((targetRunId: string) => {
    evidenceAbortRef.current?.abort();
    const controller = new AbortController();
    evidenceAbortRef.current = controller;
    const signal = controller.signal;
    const originStudyId = selectedStudyIdRef.current;
    const req = epochGuardRef.current.begin('runDetails');
    setRunEvidence(beginRunEvidenceLoad(originStudyId, targetRunId));

    const diffPromise = fetchRunDiff(targetRunId, signal).then(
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
  }, []);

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
      const originProjectId = thread.project_id;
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
            currentProjectId: thread.project_id,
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
            // Terminal transition: one-shot evidence/study reconciliation, no further polling.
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
            currentProjectId: thread.project_id,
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
    [loadRunEvidence, scheduleRefresh, thread.project_id],
  );

  // Single rate-limited scheduler for all automatic live-refresh triggers (SSE reconnect, ledger events, visibility return).
  // For terminal runs, periodic polling remains stopped; only relevant post-terminal evidence events
  // (ingestion, diagnostics, capture, sink publication, checkpoints) trigger a coalesced one-shot reconciliation.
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

  // Schedule next bounded poll purely from committed state (immune to deferred React updaters).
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
        projectId: thread.project_id,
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
    [thread.project_id],
  );

  const sync = useCallback(async () => {
    if (pending.has(key) && !remoteBusy) return;
    const guard = epochGuardRef.current.begin('history');
    const view = await request<typeof thread>(api.prefix + '/threads/' + thread.id);
    if (!guard.isCurrent() || (pending.has(key) && !remoteBusy)) return;
    if (conversationKey(view) !== key) return;
    setRemoteBusy(pending.has(key) || view.messages.some(m => m.status === 'running'));
    setUnsaved(view.unsaved || drafts.has(key));
    setChatState(prev => ({ ...prev, messagesByScope: { [scope]: view.messages } }));
  }, [api, thread.id, scope, drafts, key, pending, remoteBusy]);
  useEffect(() => {
    const timer = window.setInterval(() => void sync().catch(() => {}), remoteBusy ? 750 : 5000);
    return () => clearInterval(timer);
  }, [sync, remoteBusy]);

  // Live SSE subscription scoped by this tab's client_id and active study.
  useEffect(() => {
    const tabClientId = tabClientIdRef.current;
    const studyQuery = selectedStudyId ?? '__none__';
    const url = `${api.prefix}/events/stream?access=${access}&thread_id=${thread.id}&client_id=${encodeURIComponent(tabClientId)}&study=${encodeURIComponent(studyQuery)}`;
    setSseConnected(false);
    const es = new EventSource(url);
    es.addEventListener('connected', () => {
      setSseConnected(true);
      scheduleRefresh();
      void sync().catch(() => {});
      triggerAutoRunDetailRefresh();
    });
    let lastSequence = 0;
    es.addEventListener('mlstack', (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data) as LedgerEvent;
        if (parsed.project_id !== thread.project_id || parsed.study_id !== selectedStudyId || parsed.seq <= lastSequence) return;
        lastSequence = parsed.seq;
        setRecentEvents(prev => {
          if (prev.some(item => item.seq === parsed.seq)) return prev;
          return [...prev.slice(-24), parsed];
        });
        const activeRunId = selectedRunIdRef.current;
        if (activeRunId && (parsed.run_id === activeRunId || parsed.aggregate_id === activeRunId)) {
          triggerAutoRunDetailRefresh(parsed.type);
        }
      } catch {
        /* ignore */
      }
      scheduleRefresh();
    });
    es.addEventListener('auto_mode_event', (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data) as { study_id?: string };
        if (parsed.study_id && parsed.study_id !== selectedStudyIdRef.current) return;
      } catch {
        /* ignore */
      }
      scheduleRefresh();
    });
    es.addEventListener('chat_event', (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data) as ChatSsePayload;
        if (parsed.project_id !== thread.project_id || parsed.thread_id !== thread.id) return;
        setChatState(prev => acceptScopedChatSseEvent(prev, parsed, tabClientId));
      } catch {
        /* ignore */
      }
    });
    es.onerror = () => setSseConnected(false);
    return () => {
      es.close();
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [selectedStudyId, scheduleRefresh]);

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
    setNotice(null);
    try {
      return await fn();
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
      return null;
    }
  };

  const handleSendChat = async (prompt: string) => {
    const originStudyId = selectedStudyIdRef.current;
    if (originStudyId !== selectedStudyId || pending.has(key)) return;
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
      timestamp: new Date().toISOString(),
    };
    setChatState(prev => beginScopedChatTurn(prev, originScope, turnId, userMsg));
    try {
      const res = await sendChatTurn(prompt, chatMode, originStudyId, {
        clientId: tabClientIdRef.current,
        turnId,
        model: selectedModel || undefined,
        effort: selectedEffort || undefined,
        signal: controller.signal,
      });
      const assistantMsg: ChatMessage = {
        id: `a-${turnId}`,
        status: res.result.status,
        role: 'assistant',
        mode: res.mode,
        text: res.result.summary,
        events: res.events,
        timestamp: new Date().toISOString(),
      };
      setChatState(prev => finishScopedChatTurn(prev, originScope, turnId, assistantMsg));
    } catch {
      const aborted = controller.signal.aborted;
      const failure: ChatMessage = {
        id: `a-${turnId}`, role: 'assistant', mode: chatMode,
        status: aborted ? 'cancelled' : 'failed',
        text: aborted ? 'Generation stopped.' : 'Turn interrupted. Check the workbench and ACP setup before resending.',
        timestamp: new Date().toISOString(),
      };
      setChatState(prev => finishScopedChatTurn(prev, originScope, turnId, failure));
    } finally {
      const current = pending.get(key);
      if (current?.turnId === turnId) {
        pending.delete(key);
        void sync().catch(() => {});
      }
    }
  };

  const handleCancelChat = async () => {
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
  const currentLiveChatEvents = chatState.liveEventsByScope[currentScope] ?? [];
  const currentChatBusy = Boolean(chatState.activeTurnByScope[currentScope]);
  const currentSteeringDraft = currentSteeringScope ? (steeringState.draftByStudy[currentSteeringScope] ?? '') : '';
  const currentSteeringStatus = currentSteeringScope ? steeringState.statusByStudy[currentSteeringScope] : undefined;

  const selectedStudy = status?.studies.find(s => s.id === selectedStudyId) ?? null;
  const activeAutoMode = selectedStudyId ? (status?.auto_mode[selectedStudyId] ?? null) : null;
  const visibleRunEvidence = resolveRunEvidenceForSelection(runEvidence, selectedStudyId, selectedRunId);
  const visibleRunDetail = resolveRunDetailForSelection(runDetailState, thread.project_id, selectedStudyId, selectedRunId);
  const currentCompareOwner: ComparisonOwner | null =
    compareBaselineId && compareCandidateId
      ? {
          projectId: thread.project_id,
          studyId: selectedStudyId,
          baselineIds: [compareBaselineId],
          candidateIds: [compareCandidateId],
          aggregation: compareAggregation,
        }
      : null;
  const visibleComparison = resolveComparisonForSelection(comparisonState, currentCompareOwner);
  const baselineRunId = decision?.report?.baseline_run?.id ?? selectedStudy?.root_run_id ?? null;
  const recommendedRunId = decision?.report?.recommended_run?.id ?? null;

  const evidenceAnchor = useRef<HTMLDivElement>(null);
  const inspect = (id: string) => {
    handleSelectRun(id);
    setPanel(true);
    requestAnimationFrame(() => evidenceAnchor.current?.scrollIntoView?.({ block: 'start' }));
  };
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
  const save = <button disabled={temporary || currentChatBusy || remoteBusy || busy}
            onClick={() => void runAction('Conversation saved.', async () => {
              await request(api.prefix + '/threads/' + thread.id + '/save', {
                method: 'POST', body: JSON.stringify({ draft: currentChatDraft, mode: chatMode }),
              });
              const latest = drafts.get(key);
              if (!latest || (latest.draft === currentChatDraft && latest.mode === chatMode)) drafts.delete(key);
              await sync();
            })}>Save conversation</button>;
  const handleCancelIndividualRun = async (targetRunId: string) => {
    const targetStudyId = selectedStudyIdRef.current;
    await runAction(
      res =>
        res.cancellation_state === 'terminated'
          ? `Run ${res.run_id} confirmed terminated.`
          : `Cancellation requested for run ${res.run_id} (waiting for supervisor confirmation).`,
      async () => cancelRun(targetRunId, { projectId: thread.project_id, studyId: targetStudyId }),
    );
  };

  const handleApproveStudy = async (studyId: string, prepared: PreparedStudyApprovalResponse) => {
    await runAction('Study approved for Auto Mode (approval alone launches nothing).', async () => {
      await approveStudy(studyId, prepared);
    });
  };

  const handleApproveUnlock = async (studyId: string, prepared: PreparedUnlockApprovalResponse) => {
    await runAction('Immutable-path unlock approved (protocol_epoch bumped).', async () => {
      await approveUnlock(studyId, prepared);
    });
  };

  const handleRejectUnlock = async (studyId: string, prepared: PreparedUnlockApprovalResponse, reason?: string) => {
    await runAction('Immutable-path unlock rejected.', async () => {
      await rejectUnlock(studyId, prepared, reason);
    });
  };

  const handleSteerStudy = async (note: string): Promise<boolean> => {
    const targetStudyId = selectedStudyIdRef.current;
    if (!targetStudyId) return false;
    const scopeKey = steeringScopeKey(thread.project_id, targetStudyId);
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

  const links = [...new Set(currentChatMessages.flatMap(m => m.evidence ?? []))];
  return (
    <div className="app-shell" ref={shell}>
      {modern ? <header className="bar thread-bar">
        <span title={health?.project}>{health?.project.split('/').at(-1)} /</span>
        <b title={selectedStudy?.title ?? 'Onboarding'}>{thread.title}</b>
        <small className="push">{!sseConnected ? 'Reconnecting…' : thread.archived ? 'Archived' : temporary ? 'Temporary' : unsaved ? 'Unsaved' : 'Saved'}</small>
        {save}
        <button aria-expanded={panel} onClick={() => panel ? closePanel() : setPanel(true)}><Icon kind="chart"/>Experiments</button>
      </header> : <header className="topbar">
        <div className="brand">
          <span className="brand-dot" />
          <span>MLStack Workbench</span>
          {health && (
            <span className="muted mono" style={{ fontSize: 12, fontWeight: 400 }}>
              {health.project}
            </span>
          )}
        </div>

        <div className="row">
          <span>{selectedStudy?.title ?? selectedStudyId ?? 'Onboarding'}</span>
          <span>{temporary ? 'Temporary' : unsaved ? 'Unsaved' : 'Saved'}</span>
          {save}
          <a href="./">Version A</a>

          <span className={`badge ${sseConnected ? 'badge-ok' : 'badge-warn'}`}>
            {sseConnected ? 'Live SSE' : 'Connecting...'}
          </span>
          <button type="button" onClick={() => void refreshAll()} disabled={busy}>
            Refresh
          </button>
        </div>
      </header>}

      {!modern && health?.acp_mode === 'mock' && (
        <div className="banner banner-warn">
          <strong>Offline Mock ACP Mode:</strong> {health.acp_detail}. Zero live provider calls will be made.
        </div>
      )}

      {notice && (
        <div className={`banner ${notice.kind === 'ok' ? 'banner-ok' : 'banner-error'}`}>
          {notice.text}
        </div>
      )}

      <main className="main-grid">
        <section className="column">
          {selectedStudy && readiness && (
            <ReadinessCard
              compact
              projectId={thread.project_id}
              study={selectedStudy}
              readiness={readiness}
              busy={busy}
              onOpenExperiments={modern ? () => setPanel(true) : undefined}
              onPrepareApproveStudy={studyId => handlePrepare(() => prepareApproveStudy(studyId))}
              onApproveStudy={handleApproveStudy}
              onPrepareApproveUnlock={studyId => handlePrepare(() => prepareApproveUnlock(studyId))}
              onApproveUnlock={handleApproveUnlock}
              onRejectUnlock={handleRejectUnlock}
            />
          )}

          <React.Suspense fallback={<div role="status">Loading conversation…</div>}>
            <Chat
              key={currentScope}
              onboarding={!selectedStudyId}
              workspace={modern}
              checkConnection={api.checkAgent}
              agentConfig={agentConfig}
              model={selectedModel}
              effort={selectedEffort}
              onModelChange={handleModelChange}
              onEffortChange={setSelectedEffort}
              onAgentConfigUpdate={setAgentConfig}
              available={!thread.archived && (health?.acp_available ?? false)}
              turnId={chatState.activeTurnByScope[currentScope]}
              acpMode={health?.acp_mode ?? 'antigravity'}
              acpDetail={health?.acp_detail ?? 'Connecting...'}
              mode={chatMode}
              onModeChange={mode => {
                drafts.set(key, { draft: currentChatDraft, mode });
                setUnsaved(true);
                setModes(prev => ({ ...prev, [currentScope]: mode }));
              }}
              messages={currentChatMessages}
              liveEvents={currentLiveChatEvents}
              draft={currentChatDraft}
              onDraftChange={text => {
                drafts.set(key, { draft: text, mode: chatMode });
                setUnsaved(true);
                setChatState(prev => setScopedChatDraft(prev, currentScope, text));
              }}
              busy={currentChatBusy || remoteBusy}
              onSend={handleSendChat}
              onCancel={remoteBusy && !pending.has(key) ? undefined : handleCancelChat}
            />
          </React.Suspense>

          {modern && selectedStudyId && links.length > 0 && <div className="run-links">{links.map(id =>
            <button key={id} onClick={() => inspect(id)}>Inspect {id}</button>)}</div>}
          {!modern && <div className="card">
            <div className="card-header">
              <h2 className="card-title">Live Event Stream (WAL)</h2>
              <span className="badge">{recentEvents.length}</span>
            </div>
            {recentEvents.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                Waiting for ledger events (auto_mode.*, job.*, checkpoint_saved, watchdog.triggered)...
              </p>
            ) : (
              <div className="check-list" style={{ maxHeight: 200, overflowY: 'auto' }}>
                {[...recentEvents].reverse().map(ev => (
                  <div key={ev.seq} className="check-item" style={{ padding: '4px 8px' }}>
                    <span className="mono muted">#{ev.seq}</span>
                    <span className="badge badge-accent">{ev.type}</span>
                    <span className="mono muted" style={{ fontSize: 11 }}>
                      {ev.aggregate_id}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>}
        </section>

        {(!modern || panel) && <section aria-label="Experiments" className={'column experiments' + (full ? ' full' : '')}
          style={modern ? { width } : undefined} onKeyDown={e => {
            if (modern && e.key === 'Escape' && !shell.current?.querySelector('[role="dialog"]')) closePanel();
          }}>
          {modern && <>
            <div className="grip" role="separator" aria-label="Resize experiments" aria-orientation="vertical"
              tabIndex={0} aria-valuenow={width} aria-valuemin={340} aria-valuemax={1000}
              onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
              onPointerMove={e => {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) setWidth(Math.min(1000, Math.max(340, window.innerWidth - e.clientX)));
              }}
              onKeyDown={e => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
                  setWidth(w => Math.min(1000, Math.max(340, w + (e.key === 'ArrowLeft' ? 32 : -32))));
              }}/>
            <div className="bar panel-bar"><b>Experiments</b>
              <button className="push" onClick={() => void refreshAll()}>Refresh</button>
              <button onClick={() => setFull(!full)}>{full ? 'Restore' : 'Expand'}</button>
              <button autoFocus aria-label="Close experiments" onClick={closePanel}>✕</button></div>
            {!selectedStudyId && <p>Open a study thread to inspect runs and evidence.</p>}
          </>}
          {(!modern || selectedStudyId) && <>
          <AutoModeBar
            projectId={thread.project_id}
            projectRoot={health?.project ?? null}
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
            onStartAutoMode={async () => {
              const targetId = selectedStudyIdRef.current;
              if (!targetId) return;
              await runAction('Auto Mode request accepted.', async () => {
                await startAutoMode(targetId, {
                  model: selectedModel || undefined,
                  effort: selectedEffort || undefined,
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

          <ReadinessCard
            projectId={thread.project_id}
            study={selectedStudy}
            readiness={readiness}
            busy={busy}
            onPrepareApproveStudy={studyId => handlePrepare(() => prepareApproveStudy(studyId))}
            onApproveStudy={handleApproveStudy}
            onPrepareApproveUnlock={studyId => handlePrepare(() => prepareApproveUnlock(studyId))}
            onApproveUnlock={handleApproveUnlock}
            onRejectUnlock={handleRejectUnlock}
          />

          <ChartsAndTree
            reportData={reportData}
            tree={tree}
            selectedRunId={selectedRunId}
            onSelectRun={modern ? inspect : handleSelectRun}
          />

          {modern && <div ref={evidenceAnchor} className="evidence-anchor"/>}
          <ExperimentInspector
            projectId={thread.project_id}
            projectRoot={health?.project ?? null}
            studyId={selectedStudyId}
            runs={runs}
            jobs={status?.jobs ?? []}
            runsError={runsError}
            busy={busy}
            selectedRunId={selectedRunId}
            baselineRunId={baselineRunId}
            recommendedRunId={recommendedRunId}
            runDetailState={visibleRunDetail}
            comparisonState={visibleComparison}
            compareBaselineId={compareBaselineId}
            compareCandidateId={compareCandidateId}
            compareAggregation={compareAggregation}
            onSelectRun={modern ? inspect : handleSelectRun}
            onRefreshRun={() => {
              if (selectedRunId) {
                loadRunDetail(selectedRunId, { isBackgroundRefresh: false, force: true });
                loadRunEvidence(selectedRunId);
              }
            }}
            onRetryRuns={() => {
              if (selectedStudyId) void refreshStudyDetails(selectedStudyId);
            }}
            onCancelRun={handleCancelIndividualRun}
            onCompareBaselineChange={handleCompareBaselineChange}
            onCompareCandidateChange={handleCompareCandidateChange}
            onCompareAggregationChange={handleCompareAggregationChange}
            onRunCompare={handleRunCompare}
          />

          <EvidenceAndDecision
            key={modern ? selectedRunId : undefined}
            projectId={thread.project_id}
            initialTab={modern && selectedRunId ? 'diff' : 'decision'}
            studyId={selectedStudyId}
            selectedRunId={selectedRunId}
            runDiff={visibleRunEvidence.diff}
            runLogs={visibleRunEvidence.logs}
            runEvidenceLoading={visibleRunEvidence.loading}
            runDiffError={visibleRunEvidence.diffError}
            runLogsError={visibleRunEvidence.logsError}
            decision={decision}
            busy={busy}
            onSelectRun={modern ? inspect : handleSelectRun}
            onCompareRuns={(baseId, candId) => {
              setCompareBaselineId(baseId);
              setCompareCandidateId(candId);
              handleRunCompare([baseId], [candId], compareAggregation);
            }}
            onPrepareApplyRun={(studyId, runId) => handlePrepare(() => prepareApplyStudyRun(studyId, runId))}
            onApplyRun={async (studyId: string, prepared: PreparedApplyApprovalResponse) => {
              const outcome = await runAction(
                res =>
                  res.result
                    ? `Applied run ${prepared.binding.run_id} to review branch ${res.result.branch} at commit ${res.result.commit.slice(0, 12)} (main untouched).`
                    : `Applied run ${prepared.binding.run_id} to review branch ${prepared.binding.branch} (main untouched).`,
                async () => applyStudyRun(studyId, prepared),
              );
              return outcome.ok ? (outcome.value.result ?? null) : null;
            }}
          />
          </>}
        </section>}
      </main>
    </div>
  );
};
