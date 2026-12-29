import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Library } from 'lucide-react';
import { suggestMemories } from '../memory-suggestions.js';
import type { ChatMessage, RecallBinding, RecallPreview, RecallScope, ResearchAccess } from '../types.js';
import { ConfirmModal } from './ConfirmModal.js';
const ResearchLibrary = lazy(() => import('./ResearchLibrary.js').then(m => ({ default: m.ResearchLibrary })));

interface ChatContext {
  history: ChatMessage[];
  attachments: { name: string; kind: 'text' | 'image'; size_bytes: number; content: string }[];
  messages: number;
  provider: string;
}

type Selection = { owner: string; scope: RecallScope; generation: number };
type Result = { selection: Selection; query: string; preview?: RecallPreview; error?: string };

export function useResearchRecall(access: ResearchAccess | undefined, studyId: string | undefined,
  owner: string, draft: string, disabled: boolean, chat?: ChatContext) {
  const [library, setLibrary] = useState(false);
  const history = chat?.history;
  const suggestions = useMemo(() => {
    if (!library || !history) return [];
    const recent: string[] = [];
    for (let i = history.length - 1; i >= 0 && recent.length < 50; i--) {
      const message = history[i]!;
      if (message.role === 'user') recent.push(message.text);
    }
    return suggestMemories(recent.reverse());
  }, [library, history]);
  const [inspect, setInspect] = useState(false);
  const [selected, setSelected] = useState<Selection>();
  const [result, setResult] = useState<Result>();
  const selection = access && selected?.owner === owner ? selected : undefined;
  const query = selection?.scope === 'relevant' ? draft.trim().slice(0, 4000) : '';
  const current = result && result.selection === selection && result.query === query ? result : undefined;
  const preview = current?.preview;
  const binding: RecallBinding | undefined = preview && { scope: preview.scope, digest: preview.digest };
  const blocked = Boolean(selection && !preview);
  useEffect(() => {
    if (!access || !selected || selected.owner !== owner) {
      setSelected(undefined);
      setInspect(false);
    }
  }, [access, owner, selected]);
  useEffect(() => { setLibrary(false); }, [access, studyId]);
  useEffect(() => {
    if (!access || !studyId || !selection) { setResult(undefined); return; }
    let active = true;
    const timer = setTimeout(() => {
      access.preview(studyId, selection.scope, query).then(
        preview => { if (active) setResult({ selection, query, preview }); },
        () => { if (active) setResult({ selection, query, error: 'Preview unavailable' }); },
      );
    }, query ? 160 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [access, studyId, selection, query]);
  function refresh() {
    setSelected(prev => prev && { ...prev, generation: prev.generation + 1 });
  }
  const controls = access && studyId ? <div className="research-recall">
    <button className="btn-ghost btn-compact" type="button" disabled={disabled} onClick={() => setLibrary(true)}>
      <Library size={14} aria-hidden="true" /> Research memory
    </button>
    <select aria-label="Share research memory" disabled={disabled} value={selection?.scope ?? 'off'}
      title={chat ? 'Share with this chat provider' : 'Share on each turn of the next fresh attempt'}
      onChange={event => {
        const scope = event.target.value;
        setSelected(scope === 'pinned' || scope === 'relevant' ? { owner, scope, generation: 0 } : undefined);
      }}>
      <option value="off">Sharing off</option>
      <option value="pinned">Share pinned</option>
      <option value="relevant">Pinned + relevant</option>
    </select>
    {selection && <>
      <button type="button" className="btn-compact" disabled={!preview} onClick={() => setInspect(true)}>
        {preview ? `Preview · ${preview.included.length} shared` : current?.error ?? 'Checking memory…'}
      </button>
      <button type="button" className="btn-compact btn-ghost" disabled={disabled} onClick={refresh}>Refresh memory</button>
      <small>{chat ? 'Applies to messages in this chat.' : 'Fresh attempt only. Recovery resumes without memory.'}</small>
    </>}
    {library && <Suspense fallback={<small role="status">Opening library…</small>}>
      <ResearchLibrary access={access} studyId={studyId} suggestions={suggestions}
        onClose={() => setLibrary(false)} onChange={refresh} />
    </Suspense>}
    {inspect && preview && <ConfirmModal open title="Research context" cancelLabel="Close" onCancel={() => setInspect(false)}
      description="The preview shows the exact research block. Token counts are rough estimates and exclude provider instructions and study context.">
      <div className="research-preview">
        {chat && <>
          <strong>Message to {chat.provider}</strong>
          <p>About {Math.ceil((draft.trim().length + chat.attachments.reduce((chars, file) =>
            chars + (file.kind === 'text' ? file.content.length : 0), 0)) / 4)} tokens of text before research memory.
            Images are counted separately by the provider.</p>
          {chat.attachments.length ? <ul>{chat.attachments.map((file, i) =>
            <li key={i}>{file.name} · {file.kind} · {file.size_bytes.toLocaleString()} bytes</li>)}</ul>
            : <p>No files attached.</p>}
          <p>Up to {Math.min(8, chat.messages)} recent messages available for context.
            {chat.messages > 8 && ` At least ${chat.messages - 8} older messages excluded.`}</p>
        </>}
        <strong>{preview.block.length} / {preview.budget} characters · about {Math.ceil(preview.block.length / 4)} tokens</strong>
        {preview.included.map((item, i) => <p key={i}>{item.title} · {item.reason}</p>)}
        <pre>{preview.block || 'No research memories match.'}</pre>
        {!!preview.omitted.length && <details><summary>Excluded ({preview.omitted.length})</summary>
          {preview.omitted.map((item, i) => <p key={i}>{item.title} · {item.reason}</p>)}
        </details>}
      </div>
    </ConfirmModal>}
  </div> : null;
  return { controls, binding, blocked, refresh, enabled: Boolean(selection) };
}
