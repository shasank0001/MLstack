import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  applyStudyRun,
  approveStudy,
  approveUnlock,
  cancelChatTurn,
  fetchDecisionReport,
  fetchHealth,
  fetchReadiness,
  fetchReportData,
  fetchRunDiff,
  fetchRunLogs,
  fetchRunTree,
  fetchStatus,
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
} from './api';
import { AutoModeBar } from './components/AutoModeBar';
import { ChartsAndTree } from './components/ChartsAndTree';
import { ChatPanel, type ChatMessage } from './components/ChatPanel';
import { EvidenceAndDecision } from './components/EvidenceAndDecision';
import { ReadinessCard } from './components/ReadinessCard';
import {
  acceptScopedChatSseEvent,
  applyRunSelectionChange,
  AsyncEpochGuard,
  beginRunEvidenceLoad,
  beginScopedChatTurn,
  clearRunEvidenceState,
  commitRunEvidenceResult,
  commitScopedSteeringResult,
  createEmptyRunEvidenceState,
  createScopedChatState,
  createScopedSteeringState,
  finishScopedChatTurn,
  resolveRunEvidenceForSelection,
  setScopedChatDraft,
  setScopedSteeringDraft,
  studyScopeKey,
  type ScopedRunEvidenceState,
} from './state';
import type {
  AgentMode,
  ChatSsePayload,
  DecisionReportResponse,
  HealthResponse,
  LedgerEvent,
  PreparedApplyApprovalResponse,
  PreparedStudyApprovalResponse,
  PreparedUnlockApprovalResponse,
  ReportDataResponse,
  RunTreeNode,
  StatusResponse,
  StudyReadinessReport,
} from './types';

function createTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `tab-${crypto.randomUUID()}`;
  }
  return `tab-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function createTurnId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `turn-${crypto.randomUUID()}`;
  }
  return `turn-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

const AgentChat = React.lazy(() => import('./components/AgentChat'));
const useAgentChat = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('chat') === 'assistant';
const Chat = useAgentChat ? AgentChat : ChatPanel;

export const App: React.FC = () => {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [selectedStudyId, setSelectedStudyId] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<StudyReadinessReport | null>(null);
  const [tree, setTree] = useState<RunTreeNode[]>([]);
  const [reportData, setReportData] = useState<ReportDataResponse | null>(null);
  const [decision, setDecision] = useState<DecisionReportResponse | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runEvidence, setRunEvidence] = useState<ScopedRunEvidenceState>(createEmptyRunEvidenceState);

  const [sseConnected, setSseConnected] = useState(false);
  const [recentEvents, setRecentEvents] = useState<LedgerEvent[]>([]);
  const [modes, setModes] = useState<Record<string, AgentMode>>({});
  const chatMode = modes[studyScopeKey(selectedStudyId)] ?? 'discuss';
  const [chatState, setChatState] = useState(createScopedChatState);
  const [steeringState, setSteeringState] = useState(createScopedSteeringState);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const tabClientIdRef = useRef<string>(createTabId());
  const selectedStudyIdRef = useRef<string | null>(null);
  const selectedRunIdRef = useRef<string | null>(null);
  const epochGuardRef = useRef(new AsyncEpochGuard());
  const refreshTimerRef = useRef<number | null>(null);
  const chatAbortByScopeRef = useRef(new Map<string, { turnId: string; controller: AbortController }>());

  selectedStudyIdRef.current = selectedStudyId;
  selectedRunIdRef.current = selectedRunId;

  const refreshStudyDetails = useCallback(async (studyId: string) => {
    const req = epochGuardRef.current.begin('studyDetails');
    const [r, t, rep, dec] = await Promise.all([
      fetchReadiness(studyId).catch(() => null),
      fetchRunTree(studyId).catch(() => ({ study_id: studyId, tree: [] })),
      fetchReportData(studyId).catch(() => null),
      fetchDecisionReport(studyId).catch(() => null),
    ]);
    if (!req.isCurrent() || selectedStudyIdRef.current !== studyId) return;
    setReadiness(r);
    setTree(t.tree);
    setReportData(rep);
    setDecision(dec);
  }, []);

  const refreshAll = useCallback(async () => {
    const req = epochGuardRef.current.begin('status');
    try {
      const [h, st] = await Promise.all([fetchHealth(), fetchStatus()]);
      if (!req.isCurrent()) return;
      setHealth(h);
      setStatus(st);
      const currentSelected = selectedStudyIdRef.current;
      const activeId =
        currentSelected && st.studies.some(s => s.id === currentSelected)
          ? currentSelected
          : (st.studies.at(-1)?.id ?? null);
      if (activeId !== currentSelected) {
        epochGuardRef.current.invalidate('runDetails');
        selectedStudyIdRef.current = activeId;
        selectedRunIdRef.current = null;
        setSelectedStudyId(activeId);
        setSelectedRunId(null);
        setRunEvidence(clearRunEvidenceState());
      }
      if (activeId) {
        await refreshStudyDetails(activeId);
      } else {
        epochGuardRef.current.invalidate('studyDetails');
        setReadiness(null);
        setTree([]);
        setReportData(null);
        setDecision(null);
      }
    } catch (error) {
      if (!req.isCurrent()) return;
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  }, [refreshStudyDetails]);

  const handleSelectStudy = useCallback(
    (nextStudyId: string | null) => {
      if (nextStudyId === selectedStudyIdRef.current) return;
      // Invalidate any in-flight study/run fetches so stale responses never overwrite the new study.
      epochGuardRef.current.invalidate('studyDetails');
      epochGuardRef.current.invalidate('runDetails');
      selectedStudyIdRef.current = nextStudyId;
      selectedRunIdRef.current = null;
      setSelectedStudyId(nextStudyId);
      setSelectedRunId(null);
      setReadiness(null);
      setTree([]);
      setReportData(null);
      setDecision(null);
      setRunEvidence(clearRunEvidenceState());
      setRecentEvents([]);
      if (nextStudyId) {
        void refreshStudyDetails(nextStudyId);
      }
    },
    [refreshStudyDetails],
  );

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
    if (!selectedRunId) {
      epochGuardRef.current.invalidate('runDetails');
      setRunEvidence(clearRunEvidenceState());
      return;
    }
    const targetRunId = selectedRunId;
    const originStudyId = selectedStudyId;
    const req = epochGuardRef.current.begin('runDetails');
    setRunEvidence(beginRunEvidenceLoad(originStudyId, targetRunId));

    const diffPromise = fetchRunDiff(targetRunId).then(
      diff => ({ diff, error: null as string | null }),
      err => ({ diff: null, error: err instanceof Error ? err.message : String(err) }),
    );
    const logsPromise = fetchRunLogs(targetRunId).then(
      logs => ({ logs, error: null as string | null }),
      err => ({ logs: null, error: err instanceof Error ? err.message : String(err) }),
    );

    void Promise.all([diffPromise, logsPromise]).then(([diffRes, logsRes]) => {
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
  }, [selectedRunId, selectedStudyId]);

  // Live SSE subscription scoped by this tab's client_id and active study.
  useEffect(() => {
    const tabClientId = tabClientIdRef.current;
    const studyQuery = selectedStudyId ?? '__none__';
    const url = `/api/events/stream?client_id=${encodeURIComponent(tabClientId)}&study=${encodeURIComponent(studyQuery)}`;
    setSseConnected(false);
    const es = new EventSource(url);
    es.addEventListener('connected', () => setSseConnected(true));
    es.addEventListener('mlstack', (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data) as LedgerEvent;
        setRecentEvents(prev => {
          if (prev.some(item => item.seq === parsed.seq)) return prev;
          return [...prev.slice(-24), parsed];
        });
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

  const runAction = async (label: string, fn: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
      setNotice({ kind: 'ok', text: label });
      await refreshAll();
      return true;
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
      return false;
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
    if (originStudyId !== selectedStudyId || chatAbortByScopeRef.current.has(studyScopeKey(originStudyId))) return;
    const originScope = studyScopeKey(originStudyId);
    const turnId = createTurnId();
    const controller = new AbortController();
    chatAbortByScopeRef.current.set(originScope, { turnId, controller });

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
      const current = chatAbortByScopeRef.current.get(originScope);
      if (current?.turnId === turnId) {
        chatAbortByScopeRef.current.delete(originScope);
      }
    }
  };

  const handleCancelChat = async () => {
    if (selectedStudyIdRef.current !== selectedStudyId) return;
    const scope = studyScopeKey(selectedStudyId);
    const active = chatAbortByScopeRef.current.get(scope);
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
  const currentSteeringDraft = selectedStudyId ? (steeringState.draftByStudy[selectedStudyId] ?? '') : '';

  const selectedStudy = status?.studies.find(s => s.id === selectedStudyId) ?? null;
  const activeAutoMode = selectedStudyId ? (status?.auto_mode[selectedStudyId] ?? null) : null;
  const visibleRunEvidence = resolveRunEvidenceForSelection(runEvidence, selectedStudyId, selectedRunId);

  return (
    <div className="app-shell">
      <header className="topbar">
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
          <label className="muted" htmlFor="study-select">
            Study:
          </label>
          <select
            id="study-select"
            value={selectedStudyId ?? ''}
            onChange={e => handleSelectStudy(e.target.value || null)}
          >
            {status?.studies.length ? (
              status.studies.map(st => (
                <option key={st.id} value={st.id}>
                  {st.title} ({st.id}) [{st.status}]
                </option>
              ))
            ) : (
              <option value="">(No studies yet)</option>
            )}
          </select>

          <span className={`badge ${sseConnected ? 'badge-ok' : 'badge-warn'}`}>
            {sseConnected ? 'Live SSE' : 'Connecting...'}
          </span>
          <button type="button" onClick={() => void refreshAll()} disabled={busy}>
            Refresh
          </button>
        </div>
      </header>

      {health?.acp_mode === 'mock' && (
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
          <React.Suspense fallback={<div role="status">Loading conversation…</div>}>
            <Chat
              key={currentScope}
              available={health?.acp_available ?? false}
              turnId={chatState.activeTurnByScope[currentScope]}
              acpMode={health?.acp_mode ?? 'antigravity'}
              acpDetail={health?.acp_detail ?? 'Connecting...'}
              mode={chatMode}
              onModeChange={mode => setModes(prev => ({ ...prev, [currentScope]: mode }))}
              messages={currentChatMessages}
              liveEvents={currentLiveChatEvents}
              draft={currentChatDraft}
              onDraftChange={text => setChatState(prev => setScopedChatDraft(prev, currentScope, text))}
              busy={currentChatBusy}
              onSend={handleSendChat}
              onCancel={handleCancelChat}
            />
          </React.Suspense>

          <div className="card">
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
          </div>
        </section>

        <section className="column">
          <AutoModeBar
            agentAvailable={health?.acp_available ?? false}
            study={selectedStudy}
            readiness={readiness}
            slotPool={status?.slot_pool ?? null}
            autoMode={activeAutoMode}
            steeringDraft={currentSteeringDraft}
            onSteeringDraftChange={note => {
              if (!selectedStudyId) return;
              setSteeringState(prev => setScopedSteeringDraft(prev, selectedStudyId, note));
            }}
            busy={busy}
            onStartAutoMode={async () => {
              const targetId = selectedStudyIdRef.current;
              if (!targetId) return;
              await runAction('Auto Mode started.', async () => {
                await startAutoMode(targetId);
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
            onSteer={async note => {
              const targetId = selectedStudyIdRef.current;
              if (!targetId) return false;
              const ok = await runAction('Steering note saved.', async () => {
                await steerStudy(targetId, note);
              });
              setSteeringState(prev => commitScopedSteeringResult(prev, targetId, note, ok));
              return ok;
            }}
            onResume={async () => {
              const targetId = selectedStudyIdRef.current;
              if (!targetId) return;
              await runAction('Study resumed.', async () => {
                await resumeStudy(targetId, 'Resumed from Workbench UI');
              });
            }}
          />

          <ReadinessCard
            study={selectedStudy}
            readiness={readiness}
            busy={busy}
            onPrepareApproveStudy={studyId => handlePrepare(() => prepareApproveStudy(studyId))}
            onApproveStudy={async (studyId: string, prepared: PreparedStudyApprovalResponse) => {
              await runAction('Study approved for Auto Mode.', async () => {
                await approveStudy(studyId, prepared);
              });
            }}
            onPrepareApproveUnlock={studyId => handlePrepare(() => prepareApproveUnlock(studyId))}
            onApproveUnlock={async (studyId: string, prepared: PreparedUnlockApprovalResponse) => {
              await runAction('Immutable-path unlock approved (protocol_epoch bumped).', async () => {
                await approveUnlock(studyId, prepared);
              });
            }}
            onRejectUnlock={async (studyId: string) => {
              await runAction('Immutable-path unlock rejected.', async () => {
                await rejectUnlock(studyId, 'Rejected from Workbench UI');
              });
            }}
          />

          <ChartsAndTree
            reportData={reportData}
            tree={tree}
            selectedRunId={selectedRunId}
            onSelectRun={handleSelectRun}
          />

          <EvidenceAndDecision
            studyId={selectedStudyId}
            selectedRunId={selectedRunId}
            runDiff={visibleRunEvidence.diff}
            runLogs={visibleRunEvidence.logs}
            runEvidenceLoading={visibleRunEvidence.loading}
            runDiffError={visibleRunEvidence.diffError}
            runLogsError={visibleRunEvidence.logsError}
            decision={decision}
            busy={busy}
            onPrepareApplyRun={(studyId, runId) => handlePrepare(() => prepareApplyStudyRun(studyId, runId))}
            onApplyRun={async (studyId: string, prepared: PreparedApplyApprovalResponse) => {
              await runAction(
                `Applied run ${prepared.binding.run_id} to review branch ${prepared.binding.branch} (main untouched).`,
                async () => {
                  await applyStudyRun(studyId, prepared);
                },
              );
            }}
          />
        </section>
      </main>
    </div>
  );
};
