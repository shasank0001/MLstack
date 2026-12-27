import { useEffect, useState } from 'react';
import type { PreferenceAccess, PreferenceRecord, PreferenceScope } from '../types.js';
import { ConfirmModal } from './ConfirmModal.js';

type Editor = { action: 'save'; record?: PreferenceRecord } | { action: 'forget'; record: PreferenceRecord };
interface Props {
  memory: PreferenceAccess;
  onClose: () => void;
  onAttach: (record: PreferenceRecord) => string | null;
  onInsert?: (record: PreferenceRecord) => string | null;
  onChange: (id: string) => void;
}

export function MemoryPicker({ memory, onClose, onAttach, onInsert, onChange }: Props) {
  const [scope, setScope] = useState<PreferenceScope>('project');
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Awaited<ReturnType<PreferenceAccess['list']>> | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [key, setKey] = useState('');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (editor) return;
    let active = true;
    const load = async () => {
      try {
        const result = await memory.list(scope, query, offset);
        if (active) setPage(result);
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : 'Could not load preferences.');
      }
    };
    const timer = query ? setTimeout(load, 180) : undefined;
    if (!timer) void load();
    return () => { active = false; clearTimeout(timer); };
  }, [memory, scope, query, offset, refresh, editor]);

  function browse(nextScope = scope, search = query, start = 0) {
    setScope(nextScope);
    setQuery(search);
    setOffset(start);
    setPage(null);
    setError('');
    setEditor(null);
    setRefresh(n => n + 1);
  }
  function edit(next: Editor) {
    setError('');
    setKey(next.record?.key ?? '');
    setText(next.record?.text ?? '');
    setEditor(next);
  }
  async function commit() {
    if (!editor || saving) return;
    setSaving(true);
    setError('');
    try {
      if (editor.action === 'forget') await memory.forget(editor.record);
      else await memory.save({ scope, key: key.trim(), text: text.trim(), revision: editor.record?.revision ?? null });
      if (editor.record) onChange(editor.record.id);
      browse(scope, '');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update preference.');
    } finally { setSaving(false); }
  }
  const shared = scope === 'user';
  const scopeLabel = shared ? 'All projects' : 'This project';
  const forgetting = editor?.action === 'forget';
  const end = offset + (page?.records.length ?? 0);
  return <ConfirmModal open title={editor ? scopeLabel + (forgetting ? ' · Forget preference' : editor.record ? ' · Edit preference' : ' · New preference') : 'Saved preferences'}
    description={forgetting
      ? 'This removes the saved value and its receipts. Earlier messages and external backups are unchanged.'
      : editor
        ? 'Save stable instructions or facts. Keep credentials and experiment results out of preferences.'
        : 'Attach a copy to your next message to share it with the selected provider. Saving alone keeps it local.'}
    busy={saving} cancelLabel={editor ? 'Back' : 'Close'}
    onCancel={() => editor ? browse(scope, query, offset) : onClose()}
    confirmLabel={editor ? (forgetting ? 'Forget preference' : 'Save preference') : undefined}
    confirmDisabled={!forgetting && (!key.trim() || !text.trim())}
    variant={forgetting ? 'danger' : 'primary'} onConfirm={() => void commit()}>
    <div className="preference-picker">
      {error && <div className="banner banner-error" role="alert">{error}
        {!editor && <button type="button" onClick={() => browse(scope, query, offset)}>Reload</button>}
      </div>}
      {editor ? forgetting ? <div><strong>{key}</strong><p>{text}</p></div> : <>
        <label>Key<input type="text" maxLength={120} disabled={saving || !!editor.record} value={key}
          onChange={e => setKey(e.target.value)} placeholder="training-environment" /></label>
        <label>Preference<textarea maxLength={4000} rows={6} disabled={saving} value={text}
          onChange={e => setText(e.target.value)} /></label>
        <small>{text.length} / 4,000 characters</small>
      </> : <>
        <div className="row">
          <select aria-label="Preference scope" value={scope}
            onChange={e => browse(e.target.value === 'user' ? 'user' : 'project', '')}>
            <option value="project">This project</option>
            <option value="user">All projects</option>
          </select>
          <button type="button" className="push" onClick={() => edit({ action: 'save' })}>New preference</button>
        </div>
        <input type="search" aria-label="Search preferences" placeholder="Search keys and text"
          maxLength={240} value={query} onChange={e => browse(scope, e.target.value)} />
        {!page && !error && <span role="status">Loading preferences…</span>}
        {page && !page.records.length && <p className="muted">{query ? 'No matching preferences.' : 'No preferences saved here yet.'}</p>}
        {page?.records.map(record => <article key={record.id}>
          <strong>{record.key}</strong>
          <small> · {record.source ?? 'Unknown source'} · {new Date(record.updated_at).toLocaleString()}</small>
          <p>{record.text}</p>
          <div className="row">
            <button type="button" className="btn-compact" onClick={() => {
              const issue = onAttach(record);
              if (issue) setError(issue);
              else onClose();
            }}>Attach</button>
            {onInsert && <button type="button" className="btn-compact btn-ghost" onClick={() => {
              const issue = onInsert(record);
              if (issue) setError(issue);
              else onClose();
            }}>Insert</button>}
            <button type="button" className="btn-compact btn-ghost" onClick={() => edit({ action: 'save', record })}>Edit</button>
            <button type="button" className="btn-compact btn-ghost" onClick={() => edit({ action: 'forget', record })}>Forget</button>
          </div>
        </article>)}
        {page && (offset > 0 || end < page.total) && <div className="row">
          <button type="button" disabled={!offset} onClick={() => browse(scope, query, Math.max(0, offset - 25))}>Previous</button>
          <small>{offset + 1}–{end} of {page.total}</small>
          <button type="button" disabled={end >= page.total} onClick={() => browse(scope, query, end)}>Next</button>
        </div>}
      </>}
    </div>
  </ConfirmModal>;
}
