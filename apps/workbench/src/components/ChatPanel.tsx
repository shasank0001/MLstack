import React from 'react';
import type { AgentMode, AgentSessionConfig, AgentTurnEvent, ChatMessage } from '../types.js';

export type { ChatMessage };

export interface ChatPanelProps {
  onboarding?: boolean;
  workspace?: boolean;
  checkConnection?: () => Promise<{ detail: string; config?: AgentSessionConfig | null }>;
  agentConfig?: AgentSessionConfig | null;
  model?: string;
  effort?: string;
  onModelChange?: (model: string) => void;
  onEffortChange?: (effort: string) => void;
  onAgentConfigUpdate?: (config: AgentSessionConfig | null) => void;
  acpMode: 'antigravity' | 'mock';
  acpDetail: string;
  available?: boolean;
  turnId?: string | null;
  mode: AgentMode;
  onModeChange: (mode: AgentMode) => void;
  messages: ChatMessage[];
  liveEvents: AgentTurnEvent[];
  draft: string;
  onDraftChange: (text: string) => void;
  busy: boolean;
  onSend: (prompt: string) => Promise<void>;
  onCancel?: () => Promise<void>;
}

const ONBOARDING_PROMPTS = [
  { label: 'Onboard Repo', prompt: 'Onboard this repository: inspect existing runs, baseline status, and Study Contract readiness.' },
  { label: 'Check Readiness', prompt: 'Review the current Study Contract readiness checks and explain what is needed to start Auto Mode.' },
  { label: 'Next Hypothesis', prompt: 'Analyze the current best run and propose the next experiment hypothesis.' },
];

export const ChatPanel: React.FC<ChatPanelProps> = ({
  acpMode,
  acpDetail,
  available = true,
  mode,
  onModeChange,
  messages,
  liveEvents,
  draft,
  onDraftChange,
  busy,
  onSend,
  onCancel,
}) => {
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    onDraftChange('');
    await onSend(text);
  };

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="card-header" style={{ marginBottom: 0 }}>
        <h2 className="card-title">Interactive Antigravity Chat</h2>
        <span className={`badge ${acpMode === 'antigravity' ? 'badge-ok' : 'badge-warn'}`}>
          {acpMode === 'antigravity' ? 'Antigravity ACP' : 'Offline Mock ACP'}
        </span>
      </div>

      <div className="muted" style={{ fontSize: 11.5 }}>
        {acpDetail}
      </div>

      <div className="row">
        <span className="muted">Mode:</span>
        {(['discuss', 'plan', 'act'] as AgentMode[]).map(m => (
          <button
            key={m}
            type="button"
            className={mode === m ? 'btn-primary' : ''}
            onClick={() => onModeChange(m)}
            disabled={busy || !available}
          >
            {m}
          </button>
        ))}
        <span className="muted" style={{ fontSize: 11.5 }}>
          {mode === 'discuss'
            ? 'read-only'
            : mode === 'plan'
              ? 'planning docs only'
              : 'edits allowed (runs stay gated)'}
        </span>
      </div>

      <div className="row">
        {ONBOARDING_PROMPTS.map(item => (
          <button
            key={item.label}
            type="button"
            disabled={busy || !available}
            onClick={() => void onSend(item.prompt)}
            style={{ fontSize: 12, padding: '4px 8px' }}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="chat-feed">
        {messages.length === 0 && (
          <div className="muted" style={{ padding: '12px 4px' }}>
            Start an interactive turn or click an Onboarding prompt above. Mode permissions are enforced by the host.
          </div>
        )}
        {messages.map(msg => (
          <div key={msg.id} className={`chat-bubble ${msg.role}`}>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
              <strong>{msg.role === 'user' ? 'You' : 'Antigravity'}</strong>
              <span className="badge">{msg.mode}</span>
            </div>
            <div>{msg.text}</div>
            {msg.events && msg.events.length > 0 && (
              <div style={{ marginTop: 6 }}>
                {msg.events
                  .filter(ev => ev.type !== 'message')
                  .map((ev, idx) => (
                    <div key={idx} className="event-chip">
                      {ev.type === 'tool_call' && (
                        <span className="mono">
                          tool: {ev.name} ({ev.status ?? 'called'})
                        </span>
                      )}
                      {ev.type === 'tool_result' && <span className="mono muted">result: {ev.name ?? 'tool'}</span>}
                      {ev.type === 'permission' && (
                        <span>
                          <span className={`badge ${ev.allowed ? 'badge-ok' : 'badge-danger'}`} style={{ marginRight: 6 }}>
                            {ev.allowed ? 'ALLOWED' : 'DENIED'}
                          </span>
                          {ev.action} — {ev.reason}
                        </span>
                      )}
                      {ev.type === 'status' && <span className="muted">status: {ev.state}</span>}
                    </div>
                  ))}
              </div>
            )}
          </div>
        ))}

        {busy && liveEvents.length > 0 && (
          <div className="chat-bubble">
            <strong>Streaming turn...</strong>
            {liveEvents.slice(-5).map((ev, idx) => (
              <div key={idx} className="event-chip">
                {ev.type}: {ev.text ?? ev.name ?? ev.action ?? ev.state ?? ''}
              </div>
            ))}
          </div>
        )}
      </div>

      <form onSubmit={e => void handleSubmit(e)} style={{ display: 'flex', gap: 8 }}>
        <input
          type="text"
          value={draft}
          onChange={e => onDraftChange(e.target.value)}
          placeholder={`Ask Antigravity in ${mode} mode...`}
          style={{ flex: 1 }}
          disabled={busy || !available}
        />
        {busy && onCancel ? (
          <button type="button" className="btn-danger" onClick={() => void onCancel()}>
            Cancel
          </button>
        ) : (
          <button type="submit" className="btn-primary" disabled={busy || !available || !draft.trim()}>
            {busy ? 'Sending...' : 'Send'}
          </button>
        )}
      </form>
    </div>
  );
};
