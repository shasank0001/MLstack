import { primaryValue } from '../run-groups.js';
import { checkAgent } from '../api.js';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  AssistantRuntimeProvider, ThreadPrimitive, useAuiState, useExternalStoreRuntime,
  type ThreadMessageLike,
} from '@assistant-ui/react';
import { BookMarked, ChevronDown, FileText, Paperclip, ShieldAlert, ShieldCheck, Wrench, X } from 'lucide-react';
import type {
  ChatAttachmentInput,
  ChatAttachmentMeta,
  ChatMessage,
  ChatProposal,
  ChatPanelProps,
} from '../types.js';
import { reviewText } from '../approval-review.js';
import { ConversationFind } from './ConversationFind.js';
import { ConfirmModal } from './ConfirmModal.js';
import { EditPermissionPrompt } from './EditPermissionPrompt.js';
import { useResearchRecall } from './ResearchRecall.js';
import { MemoryPicker } from './MemoryPicker.js';
import { Copy } from './ui/Copy.js';
import { RichText } from './RichText.js';
import { Disclosure } from './ui/Disclosure.js';
import { EffortGlyph, resolveEffortGlyph } from './ui/EffortGlyph.js';
import { useStopPhase } from './ui/useStopPhase.js';
import { ProviderSetupPanel } from './ProviderSetupPanel.js';
import { getChatSendBlockReason, providerModelKey, unavailableChoice } from '../provider-models.js';

export const MAX_CHAT_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_BYTES = 256 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 512 * 1024;

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const ALLOWED_TEXT_MIMES = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/x-python',
  'application/json',
  'application/x-yaml',
  'text/yaml',
  'text/x-diff',
  'text/x-patch',
]);

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  py: 'text/x-python',
  json: 'application/json',
  yaml: 'application/x-yaml',
  yml: 'application/x-yaml',
  diff: 'text/x-diff',
  patch: 'text/x-patch',
};

interface PendingAttachment extends ChatAttachmentInput {
  id: string;
  size_bytes: number;
  preferenceKey?: string;
  previewUrl?: string;
}

export function resolveAttachmentMime(file: Pick<File, 'name' | 'type'>): { mimeType: string; kind: 'image' | 'text' } | null {
  const declared = (file.type || '').trim().toLowerCase();
  if (ALLOWED_IMAGE_MIMES.has(declared)) return { mimeType: declared, kind: 'image' };
  if (ALLOWED_TEXT_MIMES.has(declared)) return { mimeType: declared, kind: 'text' };
  if (declared && declared !== 'application/octet-stream') return null;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const inferred = EXT_TO_MIME[ext];
  if (!inferred) return null;
  return {
    mimeType: inferred,
    kind: ALLOWED_IMAGE_MIMES.has(inferred) ? 'image' : 'text',
  };
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function AttachmentStrip({ files, busy, remove }: {
  files: PendingAttachment[];
  busy: boolean;
  remove: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [previewId, setPreviewId] = useState('');
  const selected = files.find(file => file.id === previewId);
  const total = files.reduce((sum, file) => sum + file.size_bytes, 0);
  useEffect(() => {
    const el = dialog.current;
    if (!el || !selected) return;
    el.showModal();
    return () => el.close();
  }, [selected]);
  const close = () => {
    // Close before unmount so the browser returns focus to the preview button.
    dialog.current?.close();
    setPreviewId('');
  };

  return <>
    <div className="attachment-strip" role="group" aria-label="Pending attachments">
      <small>{files.length}/{MAX_CHAT_ATTACHMENTS} files · {fmtBytes(total)} of {fmtBytes(MAX_TOTAL_ATTACHMENT_BYTES)} · Reattach after switching conversations or reloading.</small>
      {files.map(file => {
        const label = file.preferenceKey ?? file.name;
        return <div key={file.id} className="attachment-chip">
          <button type="button" className="attachment-preview" title={`Preview ${label}`}
            aria-label={`Preview ${label}`} aria-haspopup="dialog" onClick={() => setPreviewId(file.id)}>
            {file.previewUrl ? <img src={file.previewUrl} alt="" className="attachment-thumb"/> : <FileText size={14} aria-hidden="true"/>}
            <span className="attachment-name">{label}</span>
            <small>{fmtBytes(file.size_bytes)}</small>
          </button>
          <button type="button" className="attachment-remove" aria-label={`Remove ${label}`}
            disabled={busy} onClick={() => remove(file.id)}><X size={12} aria-hidden="true"/></button>
        </div>;
      })}
    </div>
    {selected && <dialog className="attachment-dialog" ref={dialog} aria-labelledby="preview-filename"
      onCancel={event => { event.preventDefault(); close(); }}
      onPaste={event => event.stopPropagation()} onDrop={event => { event.preventDefault(); event.stopPropagation(); }}>
      <header>
        <div>
          <h2 id="preview-filename">{selected.preferenceKey ?? selected.name}</h2>
          <small>{selected.mime_type} · {fmtBytes(selected.size_bytes)} · Pending attachment</small>
        </div>
        <button type="button" aria-label="Close preview" onClick={close}><X size={16}/></button>
      </header>
      {selected.previewUrl ? <img src={selected.previewUrl} alt={selected.name}/> : <pre tabIndex={0} role="region" aria-label="Attachment preview content">{selected.content}</pre>}
      <footer>
        <button type="button" disabled={busy} onClick={() => { close(); remove(selected.id); }}>Remove attachment</button>
        <button type="button" className="primary" onClick={close}>Done</button>
      </footer>
    </dialog>}
  </>;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export function toThreadMessage(message: ChatMessage): ThreadMessageLike {
  const { id, role, timestamp, status, mode, text, attachments } = message;
  const base = { id, role, createdAt: new Date(timestamp) };
  if (role === 'user') return { ...base, content: text, metadata: { custom: { mode, attachments: attachments ?? [] } } };
  const calls = new Map<string, { type: 'tool-call'; toolCallId: string; toolName: string; result?: string }>();
  const decisions: Array<{ allowed: boolean; label: string }> = [];
  for (const event of message.events ?? []) {
    if (event.type === 'permission') {
      decisions.push({
        allowed: Boolean(event.allowed),
        label: `${event.allowed ? 'Allowed' : 'Denied'} · ${event.action}`,
      });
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
    metadata: { custom: { mode, decisions, status, proposal: message.proposal } },
    status: status === 'running' ? { type: 'running' }
      : status === 'cancelled' ? { type: 'incomplete', reason: 'cancelled' }
      : status === 'failed' || status === 'timeout' ? { type: 'incomplete', reason: 'error', error: text }
      : status === 'paused' ? { type: 'incomplete', reason: 'other' }
      : { type: 'complete', reason: 'stop' },
  };
}

function formatHoverTimestamp(date: Date | undefined): string | null {
  if (!date || Number.isNaN(date.getTime())) return null;
  try {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return date.toISOString().slice(11, 19);
  }
}

export const ActivityShimmerOverlay: React.FC<{ active: boolean; children: React.ReactNode }> = ({
  active,
  children,
}) => (
  <span className={active ? 'activity-shimmer' : undefined} data-shimmer={active ? 'true' : 'false'}>
    {children}
  </span>
);

const AppendPrompt = createContext<((text: string) => void) | null>(null);

function PromptActions({ text }: { text: string }) {
  const append = useContext(AppendPrompt);
  return <>
    <Copy text={text}/>
    {append && <button type="button" aria-label="Append prompt to draft"
      title="Add text to the current draft without attachments" onClick={() => append(text)}>
      Reuse text
    </button>}
  </>;
}

const LaunchAction = createContext<ChatPanelProps['renderLaunch']>(undefined);
const ProposalAction = createContext<ChatPanelProps['onProposeRun']>(undefined);

function extractProposalPreview(
  text: string,
  proposal: ChatProposal,
): {
  command?: string[];
  metric?: string;
  direction?: 'maximize' | 'minimize';
  timeout_seconds?: number;
  source_files?: string[];
} {
  if (proposal.command?.length || proposal.metric || proposal.timeout_seconds || proposal.source_files?.length) {
    return {
      command: proposal.command,
      metric: proposal.metric,
      direction: proposal.direction,
      timeout_seconds: proposal.timeout_seconds,
      source_files: proposal.source_files,
    };
  }
  const matches = [...text.matchAll(/^```mlstack-proposal[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gim)];
  const match = matches.length === 1 ? matches[0] : matches[matches.length - 1];
  if (!match?.[1]) return {};
  try {
    const parsed = JSON.parse(match[1]) as Record<string, unknown>;
    const command = Array.isArray(parsed.command) && parsed.command.every(c => typeof c === 'string')
      ? (parsed.command as string[])
      : undefined;
    const metric = typeof parsed.metric === 'string' ? parsed.metric : undefined;
    const direction = parsed.direction === 'maximize' || parsed.direction === 'minimize' ? parsed.direction : undefined;
    const timeout_seconds = typeof parsed.timeout_seconds === 'number' && Number.isFinite(parsed.timeout_seconds)
      ? parsed.timeout_seconds
      : undefined;
    const source_files = Array.isArray(parsed.source_files) && parsed.source_files.every(s => typeof s === 'string')
      ? (parsed.source_files as string[])
      : undefined;
    return { command, metric, direction, timeout_seconds, source_files };
  } catch {
    return {};
  }
}

function ProposalCard({ proposal, text }: { proposal: ChatProposal; text: string }) {
  const onPropose = useContext(ProposalAction);
  const renderLaunch = useContext(LaunchAction);
  if (!onPropose) return null;
  const proposalPreview = extractProposalPreview(text, proposal);
  return (
    <div className="run-action" data-testid="chat-proposal-card">
      <div className="run-action-head">
        <div className="run-action-title">
          <strong>{proposal.name}</strong>
          <small>{proposal.run_id ? `Run · ${proposal.run_id}` : 'Save for review. Training requires Desktop approval.'}</small>
        </div>
        <div className="row">
          <button type="button" className={proposal.run_id ? 'btn-ghost' : 'btn-primary'} onClick={() => void onPropose(proposal)}>
            {proposal.run_id ? 'View run' : 'Propose run'}
          </button>
          {proposal.run_id && renderLaunch?.(proposal.run_id)}
        </div>
      </div>
      {(proposalPreview.command?.length || proposalPreview.metric || proposalPreview.timeout_seconds || proposalPreview.source_files?.length) && (
        <div className="run-action-spec">
          {proposalPreview.command && proposalPreview.command.length > 0 && (
            <code className="run-action-cmd">$ {proposalPreview.command.join(' ')}</code>
          )}
          <div className="run-action-meta">
            {proposalPreview.metric && (
              <span>
                Metric: <strong className="mono">{proposalPreview.metric}</strong>
                {proposalPreview.direction ? ` (${proposalPreview.direction})` : ''}
              </span>
            )}
            {typeof proposalPreview.timeout_seconds === 'number' && (
              <span>Timeout: <strong className="mono">{proposalPreview.timeout_seconds}s</strong></span>
            )}
            {proposalPreview.source_files && proposalPreview.source_files.length > 0 && (
              <span>
                Sources: <strong className="mono">{proposalPreview.source_files.slice(0, 3).join(', ')}{proposalPreview.source_files.length > 3 ? ` +${proposalPreview.source_files.length - 3}` : ''}</strong>
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Message() {
  const message = useAuiState(s => s.message);
  const custom = message.metadata.custom;
  const proposal = custom.proposal as ChatProposal | undefined;
  const user = message.role === 'user';
  const text = message.content.map(part => part.type === 'text' ? part.text : '').join('');
  const toolRows = message.content.flatMap(part => part.type === 'tool-call'
    ? [{ kind: 'tool' as const, running: !part.result && custom.status === 'running', label: `${part.toolName} · ${part.result ?? (custom.status === 'running' ? 'Working…' : 'No result')}` }] : []);
  const decisionRows = ((custom.decisions as Array<{ allowed: boolean; label: string } | string> | undefined) ?? []).map(item =>
    typeof item === 'string'
      ? { kind: 'permission' as const, running: false, allowed: !item.startsWith('Denied'), label: item }
      : { kind: 'permission' as const, running: false, allowed: item.allowed, label: item.label },
  );
  const activity = [...toolRows, ...decisionRows];
  const attachments = (custom.attachments as ChatAttachmentMeta[] | undefined) ?? [];
  const createdAt = message.createdAt instanceof Date ? message.createdAt : undefined;
  const hoverTime = formatHoverTimestamp(createdAt);
  const isRunning = custom.status === 'running';
  if (user) {
    return <article className="question" data-mode={String(custom.mode)} title={`Mode: ${String(custom.mode)}`}>
      {attachments.length > 0 && (
        <div className="message-attachments">
          {attachments.map((att, idx) => (
            <span key={`${att.name}-${idx}`} className="badge">
              <FileText size={11} aria-hidden="true" />
              {att.name} ({fmtBytes(att.size_bytes)})
            </span>
          ))}
        </div>
      )}
      <div className="question-text">{text}</div>
      <div className="prompt-meta">
        {hoverTime && <time className="msg-timestamp" dateTime={createdAt?.toISOString()}>
          {hoverTime}
        </time>}
        {text && <PromptActions text={text}/>}
      </div>
    </article>;
  }
  return <article className="answer">
    {activity.length > 0 && (
      <Disclosure
        label={
          <ActivityShimmerOverlay active={isRunning}>
            {`Tool activity (${activity.length})`}
          </ActivityShimmerOverlay>
        }
      >
        <div className="activity-list">
          {activity.map((item, index) => (
            <div key={index} className="activity-item">
              {item.kind === 'tool' ? (
                <Wrench size={12} aria-hidden="true" />
              ) : item.allowed ? (
                <ShieldCheck size={12} aria-hidden="true" />
              ) : (
                <ShieldAlert size={12} aria-hidden="true" />
              )}
              <ActivityShimmerOverlay active={item.running}>
                <span>{item.label}</span>
              </ActivityShimmerOverlay>
            </div>
          ))}
        </div>
      </Disclosure>
    )}
    <div className="answer-body">
      <RichText text={text} />
    </div>
    {proposal && custom.mode === 'act' && <ProposalCard proposal={proposal} text={text}/>}
    <div className="answer-meta">
      <span className="mode-tag">{String(custom.mode)}</span>
      {isRunning && (
        <span role="status" className="turn-state">
          <ActivityShimmerOverlay active>Generating…</ActivityShimmerOverlay>
        </span>
      )}
      {custom.status === 'paused' && <span role="status" className="turn-state">Response paused</span>}
      {hoverTime && (
        <time className="msg-timestamp" dateTime={createdAt?.toISOString()}>
          {hoverTime}
        </time>
      )}
      {!isRunning && <Copy text={text} />}
    </div>
  </article>;
}

const components = { Message };
function StudyPreview({ title, baseline, recommended, inspect }: NonNullable<ChatPanelProps['studyPreview']>) {
  return <>
    <strong>{title}</strong>
    {[baseline, recommended].map((run, index) => {
      if (!run) return null;
      const value = primaryValue(run);
      return (
        <button key={run.id} type="button" className="study-preview-run" onClick={() => inspect(run.id)}>
          <small>{index === 0 ? 'Baseline' : 'Recommended'}</small>
          <span>{run.name}</span>
          <b>{value == null ? run.status : (run.final_metric?.name ?? run.metric) + ' ' + value}</b>
        </button>
      );
    })}
  </>;
}

function ActModeButton({ scope, mode, onModeChange, busy }: {
  scope: NonNullable<ChatPanelProps['editScope']>;
} & Pick<ChatPanelProps, 'mode' | 'onModeChange' | 'busy'>) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="mode-seg-btn" data-mode-opt="act" aria-pressed={mode === 'act'}
      aria-haspopup="dialog" title="Review Act permissions" disabled={busy} onClick={() => setOpen(true)}>Act</button>
    <ConfirmModal open={open} title="Act permissions"
      description="In Act, the agent can edit project files and propose runs. Launching a job requires separate approval."
      onCancel={() => setOpen(false)} cancelLabel={mode === 'act' ? 'Close' : 'Cancel'}
      confirmLabel={mode === 'act' ? undefined : 'Switch to Act'} confirmDisabled={busy} variant="warn"
      onConfirm={() => { setOpen(false); onModeChange('act'); }}>
      <div className="launch-details">
        <dl>
          <dt>Project</dt><dd>{scope.projectRoot ? reviewText(scope.projectRoot) : 'Current project'}</dd>
          <dt>Study</dt><dd>{reviewText(scope.study)}</dd>
          <dt>Editable</dt><dd>{scope.mutable.length ? reviewText(scope.mutable) : 'Project files outside protected paths'}</dd>
          <dt>Protected</dt><dd>{reviewText(['.git/', '.mlstack/', ...scope.immutable])}</dd>
        </dl>
        <p>Act messages are saved to local history. Switching modes leaves your draft unsent.</p>
      </div>
    </ConfirmModal>
  </>;
}

export default function AgentChat(props: ChatPanelProps) {
  const { messages, busy, turnId, liveEvents, mode, onSend, draft, onDraftChange, available, acpMode } = props;
  const [checking, setChecking] = useState(false);
  const [diagnostic, setDiagnostic] = useState('');
  const [showProviderSetup, setShowProviderSetup] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [selectedWorkflow, setSelectedWorkflow] = useState('');
  const [selectedProfile, setSelectedProfile] = useState('');
  const workflowRef = useRef(selectedWorkflow);
  workflowRef.current = selectedWorkflow;
  const profileRef = useRef(selectedProfile);
  profileRef.current = selectedProfile;
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [attachErrors, setAttachErrors] = useState<string[]>([]);
  const [interrupted, setInterrupted] = useState<{ prompt: string; files: PendingAttachment[]; recallChanged?: boolean } | null>(null);
  const [reading, setReading] = useState(false);
  const readingRef = useRef(false);
  const attachmentsRef = useRef<PendingAttachment[]>([]);
  attachmentsRef.current = attachments;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const appendPrompt = useCallback((text: string) => {
    const input = textareaRef.current;
    if (!input) return;
    onDraftChange(input.value ? input.value + '\n\n' + text : text);
    input.focus();
  }, [onDraftChange]);
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [draft]);

  useEffect(() => { if (!props.memory) setMemoryOpen(false); }, [props.memory]);

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (busy || props.archived || readingRef.current || !fileList?.length) return;
    readingRef.current = true;
    setReading(true);
    try {
      await readFiles(fileList);
    } finally {
      readingRef.current = false;
      setReading(false);
    }
  };
  const readFiles = async (fileList: FileList) => {
    if (!fileList || fileList.length === 0) return;
    setAttachErrors([]);
    const current = [...attachmentsRef.current];
    let totalBytes = current.reduce((sum, a) => sum + a.size_bytes, 0);
    const additions: PendingAttachment[] = [];
    const errors: string[] = [];

    for (const file of Array.from(fileList)) {
      if (current.length + additions.length >= MAX_CHAT_ATTACHMENTS) {
        errors.push(`Maximum ${MAX_CHAT_ATTACHMENTS} attachments per message.`);
        break;
      }
      const name = file.name.trim();
      if (!name || name.length > 120 || name.includes('/') || name.includes('\\') || name.includes('..')) {
        errors.push(`Invalid filename: "${file.name}".`);
        continue;
      }
      const resolved = resolveAttachmentMime(file);
      if (!resolved) {
        errors.push(`"${name}" · Unsupported file type. Choose PNG, JPEG, WebP, GIF or text/code.`);
        continue;
      }
      if (file.size === 0) {
        errors.push(`"${name}" is empty.`);
        continue;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        errors.push(`"${name}" exceeds the ${fmtBytes(MAX_ATTACHMENT_BYTES)} per-file limit.`);
        continue;
      }
      if (totalBytes + file.size > MAX_TOTAL_ATTACHMENT_BYTES) {
        errors.push(`"${name}" would exceed the total ${fmtBytes(MAX_TOTAL_ATTACHMENT_BYTES)} limit.`);
        continue;
      }
      try {
        if (resolved.kind === 'image') {
          const buf = new Uint8Array(await file.arrayBuffer());
          const b64 = bytesToBase64(buf);
          additions.push({
            id: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
            name,
            mime_type: resolved.mimeType,
            kind: 'image',
            content: b64,
            size_bytes: buf.byteLength,
            previewUrl: `data:${resolved.mimeType};base64,${b64}`,
          });
          totalBytes += buf.byteLength;
        } else {
          const text = await file.text();
          if (text.includes('\0')) {
            errors.push(`"${name}" contains binary NUL bytes and cannot be attached as text.`);
            continue;
          }
          const sizeBytes = new TextEncoder().encode(text).byteLength;
          if (sizeBytes > MAX_ATTACHMENT_BYTES || totalBytes + sizeBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
            errors.push(`"${name}" exceeds the attachment size limit.`);
            continue;
          }
          additions.push({
            id: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
            name,
            mime_type: resolved.mimeType,
            kind: 'text',
            content: text,
            size_bytes: sizeBytes,
          });
          totalBytes += sizeBytes;
        }
      } catch {
        errors.push(`Could not read "${name}".`);
      }
    }

    setAttachErrors(errors);
    if (additions.length > 0) {
      setAttachments(prev => [...prev, ...additions].slice(0, MAX_CHAT_ATTACHMENTS));
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const last = messages.at(-1);
  const placeholder = props.onboarding ? 'Ask about this repository…'
    : props.onProposeRun && mode === 'act' ? (acpMode === 'mock'
      ? 'Paste a run specification as JSON to draft a proposal…'
      : 'Ask for a single run proposal or a project edit…')
    : 'Ask about this study…';
  const thread = useMemo<ChatMessage[]>(() => {
    if (!turnId || !last) return messages;
    return [...messages, {
      id: `a-${turnId}`, role: 'assistant', mode: last.mode, timestamp: last.timestamp,
      events: liveEvents, status: 'running',
      text: liveEvents.map(e => e.type === 'message' ? e.text : '').join(''),
    }];
  }, [messages, turnId, last, liveEvents]);
  const activeProviderId = props.provider || props.defaultProvider || '';
  const activeProvider = props.providers?.find(p => p.id === activeProviderId) ?? null;
  const effectiveAvailable = activeProvider ? Boolean(activeProvider.available && available) : Boolean(available);
  const effectiveDetail = activeProvider ? activeProvider.detail : props.acpDetail;
  const providerLabel = activeProvider?.label || activeProviderId || 'Antigravity';
  const missing = unavailableChoice(props, props.providers, props.agentConfig);
  const blockedFor = (text: string) => missing?.message ??
    (props.agentConfigLoading && (props.model || props.effort) ? 'Checking model availability…' : null) ??
    getChatSendBlockReason({ archived: props.archived, available: effectiveAvailable,
      activeProvider, providerLabel, draft: text, busy });
  const recall = useResearchRecall(props.research, props.researchStudyId,
    JSON.stringify([props.researchStudyId, activeProviderId, props.model]), draft, busy || !!props.archived,
    { history: messages, attachments, messages: messages.length, provider: providerLabel });
  const sendBlockReason = blockedFor(draft) ?? (recall.blocked ? 'Refresh or disable research memory before sending.' : null);
  const runtime = useExternalStoreRuntime({
    messages: thread, convertMessage: toThreadMessage, isRunning: busy,
    onNew: async message => {
      const part = message.content[0];
      if (part?.type === 'text' && !blockedFor(part.text)) {
        setInterrupted(null);
        const queued = attachmentsRef.current;
        const sendOpts = workflowRef.current || profileRef.current || recall.binding
          ? { workflow: workflowRef.current || null, profile: profileRef.current || null, ...(recall.binding && { recall: recall.binding }) }
          : undefined;
        let payload: ChatAttachmentInput[] | undefined;
        if (queued.length > 0) {
          payload = queued.map(({ name, mime_type, kind, content, size_bytes }) => ({
            name,
            mime_type,
            kind,
            content,
            size_bytes,
          }));
          setAttachments([]);
          attachmentsRef.current = [];
          setAttachErrors([]);
        }
        const result = await onSend(part.text, payload, sendOpts);
        if (result === 'recall_changed') recall.refresh();
        if (result === false || result === 'recall_changed') {
          setInterrupted({ prompt: part.text, files: queued, recallChanged: result === 'recall_changed' });
        }
      }
    },
    onCancel: props.onCancel,
  });
  const {
    isStopPending,
    isLandedGuarded,
    requestStop,
  } = useStopPhase({
    runKey: turnId ?? (busy ? 'busy' : null),
    canInterrupt: Boolean(busy && props.onCancel),
    canOperate: !props.archived,
    onInterrupt: () => runtime.thread.cancelRun(),
  });
  const send = () => {
    if (readingRef.current || sendBlockReason || isLandedGuarded) return;
    runtime.thread.append(draft.trim());
    onDraftChange('');
  };
  const previous = messages.at(-2);
  const connected = liveEvents.some(event => event.type === 'status' && event.state === 'session_started');
  const idleStatusSuffix = (() => {
    if (!activeProvider) return 'idle';
    if (activeProvider.authState === 'auth_required') return 'sign in required';
    if (activeProvider.authState === 'unverified' || activeProvider.verified === false) return 'not verified';
    if (
      activeProvider.authState === 'failed' ||
      activeProvider.authState === 'timeout' ||
      activeProvider.authState === 'protocol_error'
    ) {
      return 'check failed';
    }
    return activeProvider.verified === true ? 'verified' : 'idle';
  })();
  const authRequiredAlertText = (() => {
    if (activeProvider?.signInCommand) {
      return `Sign in to ${providerLabel} with \`${activeProvider.signInCommand}\` in your terminal, then verify the connection. `;
    }
    if (activeProvider?.action) {
      return `${activeProvider.action} `;
    }
    return `Sign in to ${providerLabel} in your terminal and verify the connection. `;
  })();
  const runVerifyConnection = async (targetProviderId?: string) => {
    const target = targetProviderId ?? (activeProviderId || undefined);
    setChecking(true);
    try {
      if (target && props.onVerifyProvider) {
        const res = await props.onVerifyProvider(target);
        if (res) {
          setDiagnostic(res.action ? `${res.detail} ${res.action}` : res.detail);
        }
        return;
      }
      const res = await (props.checkConnection ?? checkAgent)(target);
      setDiagnostic(res.action ? `${res.detail} ${res.action}` : res.detail);
      if (res.config !== undefined) props.onAgentConfigUpdate?.(res.config ?? null, target);
    } catch {
      setDiagnostic('Could not check provider connection. Verify the workbench connection.');
    } finally {
      setChecking(false);
    }
  };
  return <AssistantRuntimeProvider runtime={runtime}>
    <ThreadPrimitive.Root className="card conversation">
      <div className="byline conversation-header">
        <strong>{props.workspace ? props.onboarding ? 'Onboarding' : 'Study conversation' : 'Conversation'}</strong>
        <span
          role="status"
          className={`agent-pill ${acpMode === 'mock' ? 'mock' : !effectiveAvailable ? 'offline' : connected ? 'active' : 'idle'}`}
          title={effectiveDetail}
        >
          {acpMode === 'mock' ? 'Offline mock' : !effectiveAvailable ? `${providerLabel} · ${activeProvider?.authState === 'auth_required' ? 'sign in required' : 'offline'}`
            : connected ? `${providerLabel} · active` : busy ? 'Connecting…' : `${providerLabel} · ${idleStatusSuffix}`}
        </span>
        {messages.length > 0 && <ConversationFind viewport={feedRef}/>}
      </div>
      {(!props.workspace || acpMode !== 'mock') && <small className="acp-detail">{effectiveDetail} {acpMode !== 'mock' && <>
        <button type="button" disabled={busy || checking} onClick={() => void runVerifyConnection()}>
          {checking ? 'Verifying…' : activeProvider?.verified ? 'Re-verify' : 'Verify connection'}
        </button>
        {props.providers && props.providers.length > 0 && (
          <button
            type="button"
            aria-expanded={showProviderSetup}
            onClick={() => setShowProviderSetup(prev => !prev)}
          >
            {showProviderSetup ? 'Hide setup' : 'Provider setup'}
          </button>
        )}
      </>}
      </small>}
      {diagnostic && <small role="status" className="acp-detail">{diagnostic}</small>}
      {showProviderSetup && props.providers && props.providers.length > 0 && (
        <ProviderSetupPanel
          compact
          providers={props.providers}
          defaultProvider={props.defaultProvider}
          selectedProviderId={activeProviderId || null}
          acpMode={acpMode}
          onSelectProvider={props.onProviderChange ? id => {
            setDiagnostic('');
            props.onProviderChange?.(id);
          } : undefined}
          onVerifyProvider={async id => {
            await runVerifyConnection(id);
          }}
        />
      )}
      <ThreadPrimitive.Viewport ref={feedRef} className="conversation-feed" aria-live="polite" aria-relevant="additions text">
        {!messages.length && <div className="intro">
          {props.workspace && props.onboarding ? <>
            <strong>Explore this repository</strong>
            <button disabled={!!draft} onClick={() => onDraftChange('Inspect this repository and explain its entry points, datasets and evaluation protocol. Keep everything read-only.')}>Map the project</button>
            <button disabled={!!draft} onClick={() => onDraftChange('Identify existing experiment results and explain what evidence is missing for a reproducible baseline.')}>Find a baseline</button>
          </> : <>
          {props.studyPreview ? <StudyPreview {...props.studyPreview} /> : <strong>Where should we start?</strong>}
          <button disabled={!!draft} onClick={() => onDraftChange('Review the study contract and explain what is missing before Auto Mode.')}>Check readiness</button>
          <button disabled={!!draft} onClick={() => onDraftChange('Review the baseline and propose the next hypothesis.')}>Explore the baseline</button></>}
        </div>}
        <ProposalAction.Provider value={busy ? undefined : props.onProposeRun}>
          <LaunchAction.Provider value={props.renderLaunch}>
            <AppendPrompt.Provider value={props.archived ? null : appendPrompt}>
              <ThreadPrimitive.Messages components={components} />
            </AppendPrompt.Provider>
          </LaunchAction.Provider>
        </ProposalAction.Provider>
      </ThreadPrimitive.Viewport>
      <div className="compose-dock">
        <ThreadPrimitive.ScrollToBottom className="scroll-to-end" aria-label="Scroll to end">
          <ChevronDown size={13} aria-hidden="true" /> Scroll to end
        </ThreadPrimitive.ScrollToBottom>
        {missing && <div className="chat-alert" role="alert">{missing.message}</div>}
        {interrupted && <div className="chat-alert" role="alert">
          {interrupted.recallChanged ? 'Research memory changed. Restore your message and check the new preview before sending.'
            : 'Send interrupted. Check for partial changes before resending.'}
          <button disabled={!!draft || !!attachments.length || busy || reading} onClick={() => {
            onDraftChange(interrupted.prompt);
            setAttachments(interrupted.files);
            setInterrupted(null);
          }}>Restore message{interrupted.files.length ? ' and files' : ''}</button>
          <button onClick={() => setInterrupted(null)}>Dismiss</button>
        </div>}
        {!interrupted && previous?.role === 'user' && last?.role === 'assistant' &&
          (last.status === 'failed' || last.status === 'timeout' || last.status === 'cancelled') &&
          <div role="alert" className="chat-alert">{last.events?.some(event => event.state === 'auth_required') ? authRequiredAlertText
              : last.status === 'timeout' ? 'Check the connection or try a shorter prompt. '
              : last.status === 'failed' ? 'Check the agent connection before resending. ' : 'Generation stopped. '}{last.mode !== 'discuss' && 'Check for partial changes.'}
            {last.events?.some(event => event.state === 'auth_required') && acpMode !== 'mock' && (
              <button type="button" disabled={busy || checking} onClick={() => void runVerifyConnection()}>
                {checking ? 'Verifying…' : 'Verify connection'}
              </button>
            )}
            <button disabled={!!draft} onClick={() => onDraftChange(previous.text)}>Restore prompt</button>
            {!recall.enabled && !previous.attachments?.length && !attachments.length && !reading && last.mode === 'discuss' && mode === 'discuss' && last.status !== 'cancelled' &&
              <button disabled={Boolean(blockedFor(previous.text))} onClick={() => runtime.thread.append(previous.text)}>Retry</button>}
          </div>}
        {acpMode === 'mock' && <small className="mock-note">Simulated responses · --mock-acp</small>}
        {props.pendingEditReviews && props.pendingEditReviews.length > 0 && props.onDecideEditReview && (
          <EditPermissionPrompt reviews={props.pendingEditReviews} onDecide={props.onDecideEditReview} />
        )}
        {recall.controls}
        <div className="compose"
          onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
          onDrop={event => {
            if (!event.dataTransfer.files.length) return;
            event.preventDefault();
            void handleFilesSelected(event.dataTransfer.files);
          }}
          onPaste={event => {
            if (!event.clipboardData.files.length) return;
            if (!event.clipboardData.getData('text/plain')) event.preventDefault();
            void handleFilesSelected(event.clipboardData.files);
          }}>
          {reading && <small role="status">Reading files…</small>}
          {attachErrors.length > 0 && (
            <div role="alert" className="attach-alert">
              <button type="button" aria-label="Dismiss attachment errors" onClick={() => setAttachErrors([])}><X size={14}/></button>
              {attachErrors.map((error, index) => <div key={index}>{error}</div>)}
            </div>
          )}
          {(selectedWorkflow || selectedProfile) && props.presets && Array.isArray(props.presets.workflows) && Array.isArray(props.presets.profiles) && (
            <div className="preset-strip" aria-label="Active guidance presets">
              {selectedWorkflow && (() => {
                const wf = props.presets.workflows.find(w => w.id === selectedWorkflow);
                if (!wf) return null;
                return (
                  <span className="preset-chip" title={wf.description}>
                    Workflow: {wf.label}
                    <button
                      type="button"
                      className="attachment-remove"
                      aria-label="Clear workflow"
                      disabled={busy}
                      onClick={() => setSelectedWorkflow('')}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                );
              })()}
              {selectedProfile && (() => {
                const prof = props.presets.profiles.find(p => p.id === selectedProfile);
                if (!prof) return null;
                return (
                  <span className="preset-chip" title={prof.description}>
                    Profile: {prof.label}
                    <button
                      type="button"
                      className="attachment-remove"
                      aria-label="Clear profile"
                      disabled={busy}
                      onClick={() => setSelectedProfile('')}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                );
              })()}
            </div>
          )}
          {attachments.length > 0 && <AttachmentStrip files={attachments} busy={busy || reading}
            remove={id => {
              setAttachErrors([]);
              setAttachments(prev => prev.filter(item => item.id !== id));
              textareaRef.current?.focus();
            }}/>}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            aria-label="Attachment file input"
            accept="image/png,image/jpeg,image/webp,image/gif,.txt,.md,.csv,.json,.yaml,.yml,.py,.log,.diff,.patch"
            onChange={event => void handleFilesSelected(event.target.files)}
          />
          <textarea ref={textareaRef} rows={2} aria-label="Message" placeholder={placeholder} value={draft}
            onChange={event => onDraftChange(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (!event.repeat) send();
              }
            }} />
          <div className="byline compose-bar">
            <button
              type="button"
              className="attach-btn"
              aria-label="Attach files"
              title="Attach up to 4 images or text/code files (max 256 KiB each)"
              disabled={busy || reading || props.archived || attachments.length >= MAX_CHAT_ATTACHMENTS}
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip size={14} aria-hidden="true" />
            </button>
            {props.memory && <button type="button" className="attach-btn" title="Saved preferences"
              aria-label="Saved preferences" disabled={busy || reading || props.archived} onClick={() => setMemoryOpen(true)}>
              <BookMarked size={15} aria-hidden="true" />
            </button>}
            {props.temporaryChat ? <span className="muted" title="Temporary chats are read-only and expire when the server stops">Temporary · Discuss</span> :
            <div className="mode-segment" role="group" aria-label="Permission mode" data-mode={mode}>
              {([
                { id: 'discuss', label: 'Discuss', title: 'Discuss · read only' },
                { id: 'plan', label: 'Plan', title: 'Plan · planning files' },
                { id: 'act', label: 'Act', title: 'Act · runs need approval' },
              ] as const).map(opt => opt.id === 'act' && props.editScope
                ? <ActModeButton key={JSON.stringify([props.editScope, mode])} scope={props.editScope} mode={mode}
                    busy={busy || Boolean(props.archived)} onModeChange={props.onModeChange} />
                : (
                <button
                  key={opt.id}
                  type="button"
                  className="mode-seg-btn"
                  data-mode-opt={opt.id}
                  aria-pressed={mode === opt.id}
                  title={opt.title}
                  disabled={busy}
                  onClick={() => props.onModeChange(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>}

            {Array.isArray(props.presets?.workflows) && props.presets.workflows.length > 0 && (
              <select
                aria-label="Workflow"
                className="mode-select"
                disabled={busy || props.archived}
                value={selectedWorkflow}
                title="Attach structured ML workflow guidance without changing host permissions"
                onChange={event => setSelectedWorkflow(event.target.value)}
              >
                <option value="">Workflow · none</option>
                {props.presets.workflows.map(w => (
                  <option key={w.id} value={w.id}>{w.label}</option>
                ))}
              </select>
            )}

            {Array.isArray(props.presets?.profiles) && props.presets.profiles.length > 0 && (
              <select
                aria-label="Profile"
                className="mode-select"
                disabled={busy || props.archived}
                value={selectedProfile}
                title="Adopt a specialist ML profile perspective without changing host permissions"
                onChange={event => setSelectedProfile(event.target.value)}
              >
                <option value="">Profile · default</option>
                {props.presets.profiles.map(p => (
                  <option key={p.id} value={p.id}>{p.label}</option>
                ))}
              </select>
            )}

            {props.providers && props.providers.length > 0 && props.onProviderChange && (
              <select
                aria-label="Provider"
                className="mode-select"
                disabled={busy}
                value={props.provider ?? ''}
                onChange={event => {
                  setDiagnostic('');
                  props.onProviderChange?.(event.target.value);
                }}
              >
                <option value="">
                  Provider · {props.defaultProvider ? props.providers.find(p => p.id === props.defaultProvider)?.label ?? props.defaultProvider : 'default'}
                </option>
                {missing?.field === 'provider' && <option disabled value={props.provider}>{props.provider} (unavailable)</option>}
                {props.providers.map(p => (
                  <option key={p.id} value={p.id}>
                    {p.label}{!p.available ? ' (unavailable)' : p.authState === 'auth_required' ? ' (sign in)' : ''}
                  </option>
                ))}
              </select>
            )}

            {props.onModelChange && (
              props.agentConfigLoading ? (
                <span className="muted model-status" role="status">Loading models…</span>
              ) : props.agentConfig && props.agentConfig.models.length > 0 ? (
                <select
                  aria-label="Model"
                  className="mode-select"
                  disabled={busy}
                  value={props.model ?? ''}
                  onChange={event => props.onModelChange?.(event.target.value)}
                >
                  <option value="">
                    Model · {props.agentConfig.currentModel ? props.agentConfig.models.find(m => m.value === props.agentConfig?.currentModel)?.name ?? props.agentConfig.currentModel : 'default'}
                  </option>
                  {missing?.field === 'model' && <option disabled value={props.model}>{props.model} (unavailable)</option>}
                  {props.agentConfig.models.map(opt => (
                    <option key={providerModelKey(activeProviderId, opt.value)} value={opt.value}>{opt.name}</option>
                  ))}
                </select>
              ) : acpMode !== 'mock' && props.onRefreshModels ? (
                <span className="muted model-status">
                  No model list reported by {providerLabel} ({props.model || 'using provider default'})
                  {' · '}
                  <button
                    type="button"
                    className="btn-ghost btn-compact"
                    disabled={busy}
                    onClick={() => props.onRefreshModels?.()}
                  >
                    Refresh
                  </button>
                </span>
              ) : null
            )}

            {(() => {
              const cfg = props.agentConfig;
              if (props.agentConfigLoading || !cfg || !props.onEffortChange) return null;
              const effectiveModel = props.model || cfg.currentModel || '';
              const allowedForModel = effectiveModel && Object.prototype.hasOwnProperty.call(cfg.effortsByModel, effectiveModel)
                ? cfg.effortsByModel[effectiveModel]
                : null;
              const visibleEfforts = allowedForModel
                ? cfg.efforts.filter(e => allowedForModel.includes(e.value))
                : cfg.efforts;
              if (!visibleEfforts.length && missing?.field !== 'effort') return null;
              const currentEffortVal = props.effort || cfg.currentEffort || '';
              const glyph = resolveEffortGlyph(visibleEfforts, currentEffortVal);
              return (
                <span className="composer-pill composer-effort-pill">
                  {glyph && <EffortGlyph count={glyph.count} filled={glyph.filled} size="xs" />}
                  <select
                    aria-label="Effort level"
                    className="mode-select"
                    disabled={busy}
                    value={props.effort ?? ''}
                    onChange={event => props.onEffortChange?.(event.target.value)}
                  >
                    <option value="">
                      Effort · {cfg.currentEffort ? cfg.efforts.find(e => e.value === cfg.currentEffort)?.name ?? cfg.currentEffort : 'default'}
                    </option>
                    {missing?.field === 'effort' && <option disabled value={props.effort}>{props.effort} (unavailable)</option>}
                    {visibleEfforts.map(opt => (
                      <option key={providerModelKey(activeProviderId, `effort:${opt.value}`)} value={opt.value}>{opt.name}</option>
                    ))}
                  </select>
                </span>
              );
            })()}

            {busy ? props.onCancel ? (
              <button
                type="button"
                className="stop-btn push"
                disabled={isStopPending}
                onClick={() => requestStop(true)}
              >
                {isStopPending ? 'Stopping…' : 'Stop'}
              </button>
            ) : <span className="responding-pill push">Responding…</span>
              : <button
                  type="button"
                  className="send-btn push"
                  aria-label="Send ↑"
                  title={isLandedGuarded ? 'Stopped — wait a moment before sending again.' : (sendBlockReason ?? 'Send message (Enter)')}
                  disabled={reading || Boolean(sendBlockReason) || isLandedGuarded}
                  onClick={send}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 19V5M5 12l7-7 7 7" />
                  </svg>
                </button>}
          </div>
        </div>
      </div>
      {memoryOpen && props.memory && <MemoryPicker memory={props.memory} onClose={() => setMemoryOpen(false)}
        onInsert={record => {
          if (busy || readingRef.current || props.archived) return 'Wait until the composer is available.';
          const next = draft.trim() ? `${draft.trimEnd()}\n\n${record.text}` : record.text;
          onDraftChange(next);
          window.setTimeout(() => textareaRef.current?.focus(), 0);
          return null;
        }}
        onChange={id => {
          const keep = (file: PendingAttachment) => file.id !== 'preference-' + id;
          setAttachments(files => files.filter(keep));
          setInterrupted(prev => prev && { ...prev, files: prev.files.filter(keep) });
        }}
        onAttach={record => {
          if (busy || readingRef.current || props.archived) return 'Wait until the composer is available.';
          const id = 'preference-' + record.id;
          const files = attachmentsRef.current.filter(file => file.id !== id);
          if (files.length >= MAX_CHAT_ATTACHMENTS) return 'Remove an attachment first. Each message can include four.';
          const content = JSON.stringify({ scope: record.scope, key: record.key, text: record.text, source: record.source });
          const size_bytes = new TextEncoder().encode(content).length;
          if (content.length > 16000 || files.reduce((sum, f) => sum + f.size_bytes, size_bytes) > MAX_TOTAL_ATTACHMENT_BYTES) {
            return 'This preference exceeds the remaining attachment budget.';
          }
          setAttachments([...files, {
            id, name: 'preference.json', preferenceKey: record.scope + ' / ' + record.key,
            mime_type: 'application/json', kind: 'text', content, size_bytes,
          }]);
          setAttachErrors([]);
          return null;
        }} />}
    </ThreadPrimitive.Root>
  </AssistantRuntimeProvider>;
}
