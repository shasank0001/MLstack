import { useState } from 'react';

export type DraftAction = 'runs/preview' | 'assisted-draft' | 'contract-preview' | 'contract-attach';
export type DraftRequest = (action: DraftAction, input: unknown) => Promise<{
  preview?: {
    review_prompt?: string;
    warnings?: unknown[];
    eligible?: boolean;
    errors?: Array<{ message: string }>;
    effective_command?: string[];
    effective_eval_command?: string[];
  };
}>;

export function StudyDraftEditor({ request, busy }: { request: DraftRequest; busy: boolean }) {
  const [contract, setContract] = useState(false);
  const [source, setSource] = useState('');
  const [review, setReview] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const disabled = pending || busy;
  const submit = async (save: boolean) => {
    setPending(true);
    setError('');
    try {
      const action = contract ? (save ? 'contract-attach' : 'contract-preview') : (save ? 'assisted-draft' : 'runs/preview');
      const { preview } = await request(action, JSON.parse(source));
      if (save) {
        setSource('');
        setReview('');
      } else if (preview?.eligible === false) {
        setError(preview.errors?.map(e => e.message).join(' ') || 'This proposal is ineligible.');
      } else if (preview) {
        setReview([preview.review_prompt ?? JSON.stringify({
          command: preview.effective_command, evaluation: preview.effective_eval_command,
        }, null, 2), ...((preview.warnings ?? []).map(w => typeof w === 'string' ? w : JSON.stringify(w)))].join('\n'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };
  return (
    <details style={{ marginBlock: 12 }}>
      <summary>Prepare a draft for this study</summary>
      <p className="muted">Saving a draft requires separate approval before execution. Attaching a contract replaces the current contract.</p>
      <select aria-label="Draft type" disabled={disabled} value={contract ? 'contract' : 'proposal'}
        onChange={e => { setContract(e.target.value === 'contract'); setSource(''); setReview(''); setError(''); }}>
        <option value="proposal">Assisted candidate</option>
        <option value="contract">Study contract</option>
      </select>
      <textarea className="mono" style={{ width: '100%', marginBlock: 8 }} rows={7}
        aria-label={contract ? 'Study contract JSON' : 'Candidate proposal JSON'}
        placeholder={contract ? 'Paste a study contract in JSON' : 'Paste a run proposal in JSON'}
        disabled={disabled} value={source} onChange={e => { setSource(e.target.value); setReview(''); setError(''); }} />
      {review && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{review}</pre>}
      {error && <p role="alert">{error}</p>}
      <button type="button" disabled={disabled || !source.trim()} onClick={() => void submit(Boolean(review))}>
        {review ? (contract ? 'Attach unapproved contract' : 'Save proposed run') : 'Preview draft'}
      </button>
    </details>
  );
}
