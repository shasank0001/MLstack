import { useId, useRef, useState } from 'react';
import type { StudySummary } from '../types.js';

export type DraftBuffers = { current: { contract: string; proposal: string } };
export type DraftAction = 'runs/preview' | 'assisted-draft' | 'contract-preview' | 'contract-attach';
type Preview = {
  review_prompt?: string;
  warnings?: unknown[];
  eligible?: boolean;
  errors?: Array<{ message: string }>;
  effective_command?: string[];
  effective_eval_command?: string[];
  config?: Record<string, unknown>;
};
export type DraftRequest = (action: DraftAction, input: unknown) => Promise<{
  preview?: Preview;
  run?: { id: string };
}>;

class DraftSyntaxError extends Error {
  constructor(message: string, readonly offset: number) {
    super(message);
  }
}

function parseDraft(source: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const position = /position (\d+)/.exec(message);
    // V8 sometimes reports only the unexpected character. Locate it only when unambiguous.
    const token = /^Unexpected token '(.)'/.exec(message)?.[1];
    const unique = token && source.includes(token) && source.indexOf(token) === source.lastIndexOf(token);
    const offset = position ? Number(position[1]) : /end of JSON/i.test(message) ? source.length
      : unique ? source.indexOf(token) : undefined;
    if (offset === undefined) throw new Error(`Invalid JSON. ${message}`);
    const lines = source.slice(0, offset).split(/\r\n?|\n/);
    throw new DraftSyntaxError(`Invalid JSON at line ${lines.length}, column ${lines.at(-1)!.length + 1}. ${message.split(' at position ')[0]}`, offset);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Paste one JSON object.');
  return parsed;
}

function ContractChanges({ current, proposed }: { current: StudySummary['config']; proposed: Record<string, unknown> }) {
  const before: Record<string, unknown> = current ?? {};
  const fields = [...new Set([...Object.keys(before), ...Object.keys(proposed)])].sort()
    .filter(field => JSON.stringify(before[field]) !== JSON.stringify(proposed[field]));
  return <details open className="contract-changes">
    <summary>Contract changes ({fields.length})</summary>
    {fields.map(field => <div key={field}>
      <strong>{field}</strong>
      <div>Current <code>{JSON.stringify(before[field]) ?? 'Not set'}</code></div>
      <div>Proposed <code>{JSON.stringify(proposed[field]) ?? 'Not set'}</code></div>
    </div>)}
  </details>;
}

export function StudyDraftEditor({ request, busy, transitionId, current, onInspect, buffers }: {
  request: DraftRequest;
  buffers?: DraftBuffers;
  busy: boolean;
  transitionId: string | null;
  current?: StudySummary['config'];
  onInspect?: (id: string) => void;
}) {
  const [kind, setKind] = useState<'contract' | 'proposal'>('proposal');
  const [sources, setSources] = useState(() => buffers?.current ?? { contract: '', proposal: '' });
  function updateSource(value: string) {
    const next = { ...sources, [kind]: value };
    if (buffers) buffers.current = next;
    setSources(next);
  }
  const [review, setReview] = useState<{ preview: Preview; transitionId: string | null } | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const errorId = useId();
  const [error, setError] = useState<Error | null>(null);
  const [saved, setSaved] = useState<{ runId?: string } | null>(null);
  const [pending, setPending] = useState(false);
  const disabled = pending || busy;
  const source = sources[kind];
  const contract = kind === 'contract';
  const preview = review?.transitionId === transitionId ? review.preview : null;
  function resetReview() {
    setReview(null);
    setError(null);
    setSaved(null);
  }

  async function submit() {
    if (disabled) return;
    setPending(true);
    resetReview();
    try {
      const input = parseDraft(source);
      const action = contract ? (preview ? 'contract-attach' : 'contract-preview') : (preview ? 'assisted-draft' : 'runs/preview');
      const result = await request(action, input);
      if (preview) {
        updateSource('');
        setSaved({ runId: result.run?.id });
      } else if (!result.preview || (contract ? !result.preview.review_prompt : result.preview.eligible !== true)) {
        setError(new Error(result.preview?.errors?.map(e => e.message).join(' ') || 'No eligible preview returned. Check the draft and try again.'));
      } else {
        setReview({ preview: result.preview, transitionId });
      }
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setPending(false);
    }
  }
  return (
    <details className="study-draft-editor">
      <summary>Prepare a draft for this study</summary>
      <p className="muted">Saving a draft requires separate approval before execution. Attaching a contract replaces the current contract.</p>
      <select aria-label="Draft type" disabled={disabled} value={kind}
        onChange={e => { setKind(e.target.value === 'contract' ? 'contract' : 'proposal'); resetReview(); }}>
        <option value="proposal">Assisted candidate</option>
        <option value="contract">Study contract</option>
      </select>
      <textarea ref={editor} aria-invalid={error instanceof DraftSyntaxError} aria-describedby={error ? errorId : undefined}
        className="mono" rows={7} spellCheck={false}
        aria-label={contract ? 'Study contract JSON' : 'Candidate proposal JSON'}
        placeholder={contract ? 'Paste a study contract in JSON' : 'Paste a run proposal in JSON'}
        disabled={disabled} value={source} onChange={e => { updateSource(e.target.value); resetReview(); }} />
      {review && !preview && <p role="status">The study workflow changed. Preview this draft again before saving.</p>}
      {preview && <>
        {contract && preview.config && <ContractChanges current={current} proposed={preview.config}/>}
        <pre tabIndex={0}>{[preview.review_prompt ?? JSON.stringify({
          command: preview.effective_command, evaluation: preview.effective_eval_command,
        }, null, 2), ...(preview.warnings ?? []).map(w => typeof w === 'string' ? w : JSON.stringify(w))].join('\n')}</pre>
      </>}
      {error && <p role="alert" id={errorId}>{error.message}
        {error instanceof DraftSyntaxError && <> <button type="button" className="btn-compact" disabled={disabled}
          onClick={() => {
            editor.current?.focus();
            editor.current?.setSelectionRange(error.offset, error.offset + 1);
          }}>Go to error</button></>}
      </p>}
      {saved && <p role="status">{contract ? 'Unapproved contract attached.' : 'Proposed run saved.'}
        {saved.runId && <> <code>{saved.runId}</code> {onInspect &&
          <button type="button" className="btn-compact" onClick={() => onInspect(saved.runId!)}>Inspect run</button>}</>}
      </p>}
      <button type="button" disabled={disabled || !source.trim()} onClick={() => void submit()}>
        {pending ? 'Working…' : preview ? (contract ? 'Attach unapproved contract' : 'Save proposed run') : 'Preview draft'}
      </button>
    </details>
  );
}
