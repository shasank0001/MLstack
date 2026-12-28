import { useEffect, useState } from 'react';
import { matchesRunTerm } from '../run-groups.js';
import { request } from '../api.js';
import type { RunListItem, StudyOverviewItem } from '../types.js';

export function BaselinePicker({ study, studies, projectUrl, value, onChange, busy }: {
  study: StudyOverviewItem;
  studies: StudyOverviewItem[];
  projectUrl: string;
  value: string;
  onChange: (id: string) => void;
  busy: boolean;
}) {
  const [runs, setRuns] = useState<RunListItem[]>();
  const [query, setQuery] = useState('');
  const [failure, setFailure] = useState('');
  const [retry, setRetry] = useState(0);
  const blocked = study.baseline_blocked;
  useEffect(() => {
    if (blocked) return;
    const controller = new AbortController();
    const { signal } = controller;
    setFailure('');
    setRuns(undefined);
    void request<{ runs: RunListItem[] }>(projectUrl + '/runs?status=completed', { signal })
      .then(data => { if (!signal.aborted) setRuns(data.runs); })
      .catch(error => { if (!signal.aborted) setFailure(String(error)); });
    return () => controller.abort();
  }, [projectUrl, blocked, retry]);

  const titles = new Map(studies.map(item => [item.id, item.title]));
  const terms = query.toLowerCase().trim().split(/\s+/);
  const matches = (runs ?? []).filter(run => {
    const text = [run.name, run.id, run.metric, run.study_id, titles.get(run.study_id), run.seed].join(' ').toLowerCase();
    return terms.every(term => matchesRunTerm(term, text, run));
  });
  const protectedRuns = matches.filter(run => run.split_role && run.split_role !== 'validation');
  const validation = matches.filter(run => !run.split_role || run.split_role === 'validation');
  const choices = validation.filter(run => study.protocol_epoch == null || run.protocol_epoch === study.protocol_epoch);
  const selected = choices.find(run => run.id === value);
  const otherEpoch = validation.length - choices.length;
  return <>
    <strong>{study.title} · {study.id}</strong>
    <small>Current baseline · {study.baseline ?? 'None'}{study.protocol_epoch != null && ` · Protocol epoch ${study.protocol_epoch}`}</small>
    {blocked ? <div role="status">{blocked === 'unlock'
      ? 'Resolve the pending unlock request before changing the baseline.'
      : 'The baseline is locked because finalists have been frozen.'}</div>
    : failure ? <><div role="alert">{failure}</div><button type="button" onClick={() => setRetry(n => n + 1)}>Retry loading runs</button></>
    : !runs ? <span role="status">Loading completed runs…</span>
    : !runs.length ? <span role="status">No completed runs in this project yet.</span>
    : <>
      <label>Find a run<input type="search" disabled={busy} placeholder="Name, ID, study, metric or seed:1" value={query}
        onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
        onChange={event => { setQuery(event.target.value); onChange(''); }}/></label>
      <small role="status">{!matches.length ? 'No matching runs' : `${choices.length} available`}
        {protectedRuns.length > 0 && ` · ${protectedRuns.length} protected`}
        {otherEpoch > 0 && ` · ${otherEpoch} from another epoch`}</small>
      <label>Completed run<select required name="run" disabled={busy || !choices.length} value={value} onChange={event => onChange(event.target.value)}>
        <option value="">Select a run</option>
        {choices.map(run => <option key={run.id} value={run.id}>{run.name} · {run.id} · {run.metric}{run.seed != null && ` · seed ${run.seed}`}</option>)}
      </select></label>
      {selected && <div className="baseline-preview">
        <strong>{selected.name} · {selected.id}</strong>
        <span>{selected.study_id === study.id ? 'This study' : `From another study · ${titles.get(selected.study_id) ?? selected.study_id}`}</span>
        <span>{selected.metric}{selected.final_value != null && ` = ${selected.final_value}`} · epoch {selected.protocol_epoch}
          {selected.seed != null && ` · seed ${selected.seed}`}{selected.evidence_provenance && ` · ${selected.evidence_provenance}`}</span>
      </div>}
    </>}
  </>;
}
