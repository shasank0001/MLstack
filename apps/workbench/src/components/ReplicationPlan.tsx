import { useState } from 'react';
import type { RunListItem } from '../types.js';

export function ReplicationPlan({ runs, studyId, baselineId, preferredId, onDraft, blocked }: {
  runs: RunListItem[];
  studyId: string;
  baselineId: string | null;
  preferredId: string | null;
  onDraft?: (text: string) => void;
  blocked?: string;
}) {
  const [selection, setSelection] = useState('');
  const [copy, setCopy] = useState<{ text: string; message: string } | null>(null);
  const completed = runs.filter(run => run.study_id === studyId && run.job_kind !== 'eval' && run.status === 'completed');
  const baseline = completed.find(run => run.id === baselineId);
  const candidates = completed.filter(run => run.id !== baselineId);
  const target = candidates.find(run => run.id === (selection || preferredId)) ?? candidates[0];
  if (!target || !baseline) return null;
  const differentProtocol = baseline.protocol_epoch !== target.protocol_epoch ||
    baseline.metric !== target.metric || baseline.direction !== target.direction;
  const prompt = [
    `Draft a replication plan for study ${studyId}. Compare baseline ${baseline.id} with candidate ${target.id}.`,
    differentProtocol ? 'Resolve the protocol or metric mismatch before comparing results.' : '',
    'Check provenance, data splits, evaluation, training budget and other confounders. Propose fresh matched seeds, stopping criteria and an uncertainty estimate within the remaining budget.',
    'Explain the plan only. Do not edit files, run commands, launch jobs or apply changes.',
  ].filter(Boolean).join(' ');
  return <details className="card replication-plan">
    <summary>Plan replication</summary>
    <p>Keep the current baseline while you investigate. Drafting a request leaves the study unchanged.</p>
    <label>Candidate to replicate
      <select value={target.id} onChange={event => { setSelection(event.target.value); setCopy(null); }}>
        {candidates.map(run => <option key={run.id} value={run.id}>{run.name} · {run.id}</option>)}
      </select>
    </label>
    <p>{prompt}</p>
    <div className="row">
      {onDraft && <button type="button" className="btn-primary" disabled={Boolean(blocked)}
        onClick={() => onDraft(prompt)}>Draft in Chat</button>}
      <button type="button" onClick={async () => {
        try {
          await navigator.clipboard.writeText(prompt);
          setCopy({ text: prompt, message: 'Request copied.' });
        } catch {
          setCopy({ text: prompt, message: 'Select the request above and copy it manually.' });
        }
      }}>Copy request</button>
      <small role="status">{copy?.text === prompt ? copy.message : blocked}</small>
    </div>
  </details>;
}
