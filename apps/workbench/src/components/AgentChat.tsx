import { checkAgent } from '../api.js';
import { useMemo, useState } from 'react';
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
  return <article className={user ? 'question' : 'answer'}>
    <div className="byline">{user ? 'You' : 'Assistant'} · {String(custom.mode)}
      {!user && custom.status !== 'running' && <Copy text={text} />}
    </div>
    {activity.length > 0 && <details>
      <summary>Tool activity ({activity.length})</summary>
      {activity.map((item, index) => <div key={index}>{item}</div>)}
    </details>}
    {user ? <div style={{ whiteSpace: 'pre-wrap' }}>{text}</div> : <RichText text={text} />}
    {custom.status === 'running' && <span role="status">Generating…</span>}
    {custom.status === 'paused' && <span role="status">Response paused</span>}
  </article>;
}

const components = { Message };
export default function AgentChat(props: ChatPanelProps) {
  const { messages, busy, turnId, liveEvents, mode, onSend, draft, onDraftChange, available, acpMode } = props;
  const [checking, setChecking] = useState(false);
  const [diagnostic, setDiagnostic] = useState('');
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
      <div className="byline"><strong>{props.workspace ? props.onboarding ? 'Onboarding' : 'Study conversation' : 'Conversation'}</strong>
        <span role="status" title={props.acpDetail}>{acpMode === 'mock' ? 'Offline mock' : !available ? 'ACP offline'
          : connected ? 'ACP session active' : busy ? 'Connecting…' : 'Antigravity · idle'}</span>
      </div>
      {(!props.workspace || acpMode !== 'mock') && <small>{props.acpDetail} {available && acpMode === 'antigravity' &&
        <button disabled={busy || checking} onClick={async () => {
          setChecking(true);
          try {
            setDiagnostic((await (props.checkConnection ?? checkAgent)()).detail);
          } catch {
            setDiagnostic('Could not check ACP. Verify the workbench connection.');
          } finally {
            setChecking(false);
          }
        }}>{checking ? 'Checking…' : 'Check connection'}</button>}
      </small>}
      {diagnostic && <small role="status">{diagnostic}</small>}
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
      {previous?.role === 'user' && last?.role === 'assistant' &&
        (last.status === 'failed' || last.status === 'timeout' || last.status === 'cancelled') &&
        <div role="alert">{last.events?.some(event => event.state === 'auth_required') ? 'Sign in with agy and check the connection. '
            : last.status === 'timeout' ? 'Check the connection or try a shorter prompt. '
            : last.status === 'failed' ? 'Check the agent connection before resending. ' : 'Generation stopped. '}{last.mode !== 'discuss' && 'Check for partial changes.'}
          <button disabled={!!draft} onClick={() => onDraftChange(previous.text)}>Restore prompt</button>
          {last.mode === 'discuss' && mode === 'discuss' && last.status !== 'cancelled' &&
            <button disabled={!available} onClick={() => runtime.thread.append(previous.text)}>Retry</button>}
        </div>}
      <div className="compose">
        <textarea rows={3} aria-label="Message" placeholder={props.onboarding ? "Ask about this repository…" : "Ask about this study…"} value={draft}
          onChange={event => onDraftChange(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (!event.repeat) send();
            }
          }} />
        <div className="byline">
          <select aria-label="Permission mode" disabled={busy} value={mode}
            onChange={event => props.onModeChange(event.target.value as AgentMode)}>
            <option value="discuss">Discuss · read only</option>
            <option value="plan">Plan · planning files</option>
            <option value="act">Act · runs need approval</option>
          </select>

          {busy ? props.onCancel ? <button onClick={() => runtime.thread.cancelRun()}>Stop</button> : <span>Responding…</span>
            : <button disabled={!available || !draft.trim()} onClick={send}>Send ↑</button>}
        </div>
      </div>
    </ThreadPrimitive.Root>
  </AssistantRuntimeProvider>;
}
