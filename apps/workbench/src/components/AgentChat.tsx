import { checkAgent } from '../api.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AssistantRuntimeProvider, ThreadPrimitive, useAuiState, useExternalStoreRuntime,
  type ThreadMessageLike,
} from '@assistant-ui/react';
import type { ChatPanelProps } from './ChatPanel.js';
import type { AgentMode, ChatMessage } from '../types.js';
import { Copy, RichText } from './RichText.js';

export function toThreadMessage(message: ChatMessage): ThreadMessageLike {
  const { id, role, timestamp, status, mode, text } = message;
  const base = { id, role, createdAt: new Date(timestamp) };
  if (role === 'user') return { ...base, content: text, metadata: { custom: { mode } } };
  const calls = new Map<string, { type: 'tool-call'; toolCallId: string; toolName: string; result?: string }>();
  const decisions: string[] = [];
  for (const event of message.events ?? []) {
    if (event.type === 'permission') {
      decisions.push(`${event.allowed ? 'Allowed' : 'Denied'} · ${event.action}`);
    } else if (event.type === 'tool_call' || event.type === 'tool_result') {
      const key = event.callId ?? `anonymous-${calls.size}`;
      const call = calls.get(key) ?? { type: 'tool-call', toolCallId: key, toolName: event.name ?? 'Tool' };
      if (event.type === 'tool_result') call.result = 'Result received';
      else if (event.status === 'failed' || event.status === 'completed') call.result = event.status;
      calls.set(key, call);
    }
  }
  return {
    ...base,
    content: [...calls.values(), { type: 'text', text }],
    metadata: { custom: { mode, decisions, status } },
    status: status === 'running' ? { type: 'running' }
      : status === 'cancelled' ? { type: 'incomplete', reason: 'cancelled' }
      : status === 'failed' || status === 'timeout' ? { type: 'incomplete', reason: 'error', error: text }
      : status === 'paused' ? { type: 'incomplete', reason: 'other' }
      : { type: 'complete', reason: 'stop' },
  };
}

function Message() {
  const message = useAuiState(s => s.message);
  const custom = message.metadata.custom;
  const user = message.role === 'user';
  const text = message.content.map(part => part.type === 'text' ? part.text : '').join('');
  const activity = message.content.flatMap(part => part.type === 'tool-call'
    ? [`${part.toolName} · ${part.result ?? (custom.status === 'running' ? 'Working…' : 'No result')}`] : []);
  activity.push(...(custom.decisions as string[] ?? []));
  if (user) {
    return <article className="question" data-mode={String(custom.mode)} title={`Mode: ${String(custom.mode)}`}>
      <div className="question-text">{text}</div>
    </article>;
  }
  return <article className="answer">
    {activity.length > 0 && <details className="activity-disclosure">
      <summary>Tool activity ({activity.length})</summary>
      <div className="activity-list">
        {activity.map((item, index) => <div key={index} className="activity-item">{item}</div>)}
      </div>
    </details>}
    <div className="answer-body">
      <RichText text={text} />
    </div>
    <div className="answer-meta">
      <span className="mode-tag">{String(custom.mode)}</span>
      {custom.status === 'running' && <span role="status" className="turn-state">Generating…</span>}
      {custom.status === 'paused' && <span role="status" className="turn-state">Response paused</span>}
      {custom.status !== 'running' && <Copy text={text} />}
    </div>
  </article>;
}

const components = { Message };
export default function AgentChat(props: ChatPanelProps) {
  const { messages, busy, turnId, liveEvents, mode, onSend, draft, onDraftChange, available, acpMode } = props;
  const [checking, setChecking] = useState(false);
  const [diagnostic, setDiagnostic] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [draft]);
  const last = messages.at(-1);
  const thread = useMemo<ChatMessage[]>(() => {
    if (!turnId || !last) return messages;
    return [...messages, {
      id: `a-${turnId}`, role: 'assistant', mode: last.mode, timestamp: last.timestamp,
      events: liveEvents, status: 'running',
      text: liveEvents.map(e => e.type === 'message' ? e.text : '').join(''),
    }];
  }, [messages, turnId, last, liveEvents]);
  const runtime = useExternalStoreRuntime({
    messages: thread, convertMessage: toThreadMessage, isRunning: busy,
    onNew: async message => {
      const part = message.content[0];
      if (part?.type === 'text' && available && !busy) await onSend(part.text);
    },
    onCancel: props.onCancel,
  });
  const send = () => {
    if (!draft.trim() || busy || !available) return;
    runtime.thread.append(draft.trim());
    onDraftChange('');
  };
  const previous = messages.at(-2);
  const connected = liveEvents.some(event => event.type === 'status' && event.state === 'session_started');
  return <AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Root className="card conversation">
      <div className="byline conversation-header">
        <strong>{props.workspace ? props.onboarding ? 'Onboarding' : 'Study conversation' : 'Conversation'}</strong>
        <span
          role="status"
          className={`agent-pill ${acpMode === 'mock' ? 'mock' : !available ? 'offline' : connected ? 'active' : 'idle'}`}
          title={props.acpDetail}
        >
          {acpMode === 'mock' ? 'Offline mock' : !available ? 'ACP offline'
            : connected ? 'ACP session active' : busy ? 'Connecting…' : 'Antigravity · idle'}
        </span>
      </div>
      {(!props.workspace || acpMode !== 'mock') && <small className="acp-detail">{props.acpDetail} {available && acpMode === 'antigravity' &&
        <button disabled={busy || checking} onClick={async () => {
          setChecking(true);
          try {
            const res = await (props.checkConnection ?? checkAgent)();
            setDiagnostic(res.detail);
            if (res.config !== undefined) props.onAgentConfigUpdate?.(res.config ?? null);
          } catch {
            setDiagnostic('Could not check ACP. Verify the workbench connection.');
          } finally {
            setChecking(false);
          }
        }}>{checking ? 'Checking…' : 'Check connection'}</button>}
      </small>}
      {diagnostic && <small role="status" className="acp-detail">{diagnostic}</small>}
      <ThreadPrimitive.Viewport className="conversation-feed">
        {!messages.length && <div className="intro">
          {props.workspace && props.onboarding ? <>
            <strong>Explore this repository</strong>
            <button disabled={!!draft} onClick={() => onDraftChange('Inspect this repository and explain its entry points, datasets and evaluation protocol. Keep everything read-only.')}>Map the project</button>
            <button disabled={!!draft} onClick={() => onDraftChange('Identify existing experiment results and explain what evidence is missing for a reproducible baseline.')}>Find a baseline</button>
          </> : <>
          <strong>Where should we start?</strong>
          <button disabled={!!draft} onClick={() => onDraftChange('Review the study contract and explain what is missing before Auto Mode.')}>Check readiness</button>
          <button disabled={!!draft} onClick={() => onDraftChange('Review the baseline and propose the next hypothesis.')}>Explore the baseline</button></>}
        </div>}
        <ThreadPrimitive.Messages components={components} />
      </ThreadPrimitive.Viewport>
      <div className="compose-dock">
        <ThreadPrimitive.ScrollToBottom className="scroll-to-end" aria-label="Scroll to end">
          ⌄ Scroll to end
        </ThreadPrimitive.ScrollToBottom>
        {previous?.role === 'user' && last?.role === 'assistant' &&
          (last.status === 'failed' || last.status === 'timeout' || last.status === 'cancelled') &&
          <div role="alert" className="chat-alert">{last.events?.some(event => event.state === 'auth_required') ? 'Sign in with agy and check the connection. '
              : last.status === 'timeout' ? 'Check the connection or try a shorter prompt. '
              : last.status === 'failed' ? 'Check the agent connection before resending. ' : 'Generation stopped. '}{last.mode !== 'discuss' && 'Check for partial changes.'}
            <button disabled={!!draft} onClick={() => onDraftChange(previous.text)}>Restore prompt</button>
            {last.mode === 'discuss' && mode === 'discuss' && last.status !== 'cancelled' &&
              <button disabled={!available} onClick={() => runtime.thread.append(previous.text)}>Retry</button>}
          </div>}
        <div className="compose">
          <textarea ref={textareaRef} rows={2} aria-label="Message" placeholder={props.onboarding ? "Ask about this repository…" : "Ask about this study…"} value={draft}
            onChange={event => onDraftChange(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (!event.repeat) send();
              }
            }} />
          <div className="byline compose-bar">
            <select aria-label="Permission mode" className="mode-select" disabled={busy} value={mode}
              onChange={event => props.onModeChange(event.target.value as AgentMode)}>
              <option value="discuss">Discuss · read only</option>
              <option value="plan">Plan · planning files</option>
              <option value="act">Act · runs need approval</option>
            </select>

            {props.agentConfig && props.agentConfig.models.length > 0 && props.onModelChange && (
              <select
                aria-label="Model"
                className="mode-select"
                disabled={busy}
                value={props.model ?? ''}
                onChange={event => props.onModelChange?.(event.target.value)}
              >
                <option value="">
                  Model · default{props.agentConfig.currentModel ? ` (${props.agentConfig.models.find(m => m.value === props.agentConfig?.currentModel)?.name ?? props.agentConfig.currentModel})` : ''}
                </option>
                {props.agentConfig.models.map(opt => (
                  <option key={opt.value} value={opt.value}>{opt.name}</option>
                ))}
              </select>
            )}

            {(() => {
              const cfg = props.agentConfig;
              if (!cfg || !cfg.efforts.length || !props.onEffortChange) return null;
              const effectiveModel = props.model || cfg.currentModel || '';
              const allowedForModel = effectiveModel && Object.prototype.hasOwnProperty.call(cfg.effortsByModel, effectiveModel)
                ? cfg.effortsByModel[effectiveModel]
                : null;
              const visibleEfforts = allowedForModel
                ? cfg.efforts.filter(e => allowedForModel.includes(e.value))
                : cfg.efforts;
              if (!visibleEfforts.length) return null;
              return (
                <select
                  aria-label="Effort level"
                  className="mode-select"
                  disabled={busy}
                  value={props.effort ?? ''}
                  onChange={event => props.onEffortChange?.(event.target.value)}
                >
                  <option value="">
                    Effort · default{cfg.currentEffort ? ` (${cfg.efforts.find(e => e.value === cfg.currentEffort)?.name ?? cfg.currentEffort})` : ''}
                  </option>
                  {visibleEfforts.map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.name}</option>
                  ))}
                </select>
              );
            })()}

            {busy ? props.onCancel ? <button type="button" className="stop-btn push" onClick={() => runtime.thread.cancelRun()}>Stop</button> : <span className="responding-pill push">Responding…</span>
              : <button type="button" className="send-btn push" aria-label="Send ↑" title="Send message (Enter)" disabled={!available || !draft.trim()} onClick={send}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 19V5M5 12l7-7 7 7" />
                  </svg>
                </button>}
          </div>
        </div>
      </div>
    </ThreadPrimitive.Root>
  </AssistantRuntimeProvider>;
}
