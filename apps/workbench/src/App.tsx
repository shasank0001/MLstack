import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  applyStudyRun,
  approveStudy,
  approveUnlock,
  fetchDecisionReport,
  fetchHealth,
  fetchReadiness,
  fetchReportData,
  fetchRunDiff,
  fetchRunLogs,
  fetchRunTree,
  fetchStatus,
  pauseStudy,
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
import type {
  AgentMode,
  AgentTurnEvent,
  DecisionReportResponse,
  HealthResponse,
  LedgerEvent,
  ReportDataResponse,
  RunDiffResponse,
  RunTreeNode,
  StatusResponse,
  StudyReadinessReport,
} from './types';

export const App: React.FC = () => {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [selectedStudyId, setSelectedStudyId] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<StudyReadinessReport | null>(null);
  const [tree, setTree] = useState<RunTreeNode[]>([]);
  const [reportData, setReportData] = useState<ReportDataResponse | null>(null);
  const [decision, setDecision] = useState<DecisionReportResponse | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runDiff, setRunDiff] = useState<RunDiffResponse | null>(null);
  const [runLogs, setRunLogs] = useState<{ stdout: { text: string }; stderr: { text: string } } | null>(null);

  const [sseConnected, setSseConnected] = useState(false);
  const [recentEvents, setRecentEvents] = useState<LedgerEvent[]>([]);
  const [chatMode, setChatMode] = useState<AgentMode>('discuss');
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [liveChatEvents, setLiveChatEvents] = useState<AgentTurnEvent[]>([]);
  const [busy, setBusy] = useState(false);
  const [chatBusy, setChatBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const refreshTimerRef = useRef<number | null>(null);

  const refreshStudyDetails = useCallback(async (studyId: string) => {
    const [r, t, rep] = await Promise.all([
      fetchReadiness(studyId).catch(() => null),
      fetchRunTree(studyId).catch(() => ({ study_id: studyId, tree: [] })),
      fetchReportData(studyId).catch(() => null),
    ]);
    setReadiness(r);
    setTree(t.tree);
    setReportData(rep);
    try {
      const dec = await fetchDecisionReport(studyId);
      setDecision(dec);
    } catch {
      setDecision(null);
    }
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [h, st] = await Promise.all([fetchHealth(), fetchStatus()]);
      setHealth(h);
      setStatus(st);
      const activeId =
        selectedStudyId && st.studies.some(s => s.id === selectedStudyId)
          ? selectedStudyId
          : (st.studies.at(-1)?.id ?? null);
      if (activeId !== selectedStudyId) setSelectedStudyId(activeId);
      if (activeId) {
        await refreshStudyDetails(activeId);
      } else {
        setReadiness(null);
        setTree([]);
        setReportData(null);
        setDecision(null);
      }
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
    }
  }, [selectedStudyId, refreshStudyDetails]);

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
      setRunDiff(null);
      setRunLogs(null);
      return;
    }
    void Promise.all([
      fetchRunDiff(selectedRunId).catch(() => null),
      fetchRunLogs(selectedRunId).catch(() => null),
    ]).then(([diff, logs]) => {
      setRunDiff(diff);
      setRunLogs(logs);
    });
  }, [selectedRunId]);

  // Live SSE subscription tailing SQLite WAL `events.seq` + live chat/auto-mode events.
  useEffect(() => {
    const es = new EventSource('/api/events/stream');
    es.addEventListener('connected', () => setSseConnected(true));
    es.addEventListener('mlstack', (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data) as LedgerEvent;
        setRecentEvents(prev => [...prev.slice(-24), parsed]);
      } catch {
        /* ignore */
      }
      scheduleRefresh();
    });
    es.addEventListener('auto_mode_event', () => {
      scheduleRefresh();
    });
    es.addEventListener('chat_event', (ev: MessageEvent) => {
      try {
        const parsed = JSON.parse(ev.data) as { event?: AgentTurnEvent };
        if (parsed.event) {
          setLiveChatEvents(prev => [...prev.slice(-15), parsed.event!]);
        }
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
  }, [scheduleRefresh]);

  const runAction = async (label: string, fn: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
      setNotice({ kind: 'ok', text: label });
      await refreshAll();
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  const handleSendChat = async (prompt: string) => {
    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      mode: chatMode,
      text: prompt,
      timestamp: new Date().toISOString(),
    };
    setChatMessages(prev => [...prev, userMsg]);
    setLiveChatEvents([]);
    setChatBusy(true);
    try {
      const res = await sendChatTurn(prompt, chatMode, selectedStudyId);
      const assistantMsg: ChatMessage = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        mode: res.mode,
        text: res.result.summary,
        events: res.events,
        timestamp: new Date().toISOString(),
      };
      setChatMessages(prev => [...prev, assistantMsg]);
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) });
    } finally {
      setLiveChatEvents([]);
      setChatBusy(false);
    }
  };

  const selectedStudy = status?.studies.find(s => s.id === selectedStudyId) ?? null;
  const activeAutoMode = selectedStudyId ? (status?.auto_mode[selectedStudyId] ?? null) : null;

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
            onChange={e => {
              setSelectedStudyId(e.target.value || null);
              setSelectedRunId(null);
            }}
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
          <ChatPanel
            acpMode={health?.acp_mode ?? 'mock'}
            acpDetail={health?.acp_detail ?? 'Connecting...'}
            mode={chatMode}
            onModeChange={setChatMode}
            messages={chatMessages}
            liveEvents={liveChatEvents}
            busy={chatBusy}
            onSend={handleSendChat}
          />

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
            study={selectedStudy}
            readiness={readiness}
            slotPool={status?.slot_pool ?? null}
            autoMode={activeAutoMode}
            busy={busy}
            onStartAutoMode={() =>
              runAction('Auto Mode started.', async () => {
                if (!selectedStudyId) return;
                await startAutoMode(selectedStudyId);
              })
            }
            onStopAutoMode={() =>
              runAction('Auto Mode stop requested.', async () => {
                if (!selectedStudyId) return;
                await stopAutoMode(selectedStudyId);
              })
            }
            onPause={() =>
              runAction('Study paused.', async () => {
                if (!selectedStudyId) return;
                await pauseStudy(selectedStudyId, 'Paused from Workbench UI');
              })
            }
            onSteer={note =>
              runAction('Steering note saved.', async () => {
                if (!selectedStudyId) return;
                await steerStudy(selectedStudyId, note);
              })
            }
            onResume={() =>
              runAction('Study resumed.', async () => {
                if (!selectedStudyId) return;
                await resumeStudy(selectedStudyId, 'Resumed from Workbench UI');
              })
            }
          />

          <ReadinessCard
            study={selectedStudy}
            readiness={readiness}
            busy={busy}
            onApproveStudy={() =>
              runAction('Study approved for Auto Mode.', async () => {
                if (!selectedStudyId) return;
                await approveStudy(selectedStudyId);
              })
            }
            onApproveUnlock={() =>
              runAction('Immutable-path unlock approved (protocol_epoch bumped).', async () => {
                if (!selectedStudyId) return;
                await approveUnlock(selectedStudyId);
              })
            }
            onRejectUnlock={() =>
              runAction('Immutable-path unlock rejected.', async () => {
                if (!selectedStudyId) return;
                await rejectUnlock(selectedStudyId, 'Rejected from Workbench UI');
              })
            }
          />

          <ChartsAndTree
            reportData={reportData}
            tree={tree}
            selectedRunId={selectedRunId}
            onSelectRun={setSelectedRunId}
          />

          <EvidenceAndDecision
            studyId={selectedStudyId}
            selectedRunId={selectedRunId}
            runDiff={runDiff}
            runLogs={runLogs}
            decision={decision}
            busy={busy}
            onApplyRun={runId =>
              runAction(`Applied run ${runId} to review branch mlstack/apply-${runId} (main untouched).`, async () => {
                if (!selectedStudyId) return;
                await applyStudyRun(selectedStudyId, runId);
              })
            }
          />
        </section>
      </main>
    </div>
  );
};
