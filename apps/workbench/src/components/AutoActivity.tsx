import { useEffect, useRef, useState } from 'react';
import type { LedgerEvent, LiveAutoModeStatus, RunListItem } from '../types.js';
import { stopTone } from '../notifications.js';

interface ActivityProps {
  studyId: string;
  load: (studyId: string, signal: AbortSignal) => Promise<{ events: LedgerEvent[] }>;
  runs: Pick<RunListItem, 'id' | 'study_id' | 'name'>[];
  autoMode: LiveAutoModeStatus | null;
  onInspect: (runId: string) => void;
}

interface Entry {
  title: string;
  detail?: string;
  run?: string;
  attention?: boolean;
}

function describe(event: LedgerEvent): Entry | null {
  const data = (event.payload ?? {}) as Record<string, unknown>;
  const reason = typeof data.reason === 'string' ? data.reason : '';
  switch (event.type) {
    case 'auto_mode.turn_started':
      return { title: 'Agent turn started', detail: typeof data.max_proposed_runs === 'number'
        ? `Up to ${data.max_proposed_runs} proposals` : undefined };
    case 'auto_mode.turn_completed': {
      const status = typeof data.status === 'string' ? data.status : 'unknown';
      return { title: 'Agent turn ended', detail: status, attention: ['failed', 'timeout'].includes(status) };
    }
    case 'auto_mode.job_dispatched':
    case 'auto_mode.checkpoint_eval_dispatched':
      return { title: event.type === 'auto_mode.job_dispatched' ? 'Job dispatched' : 'Checkpoint evaluation dispatched',
        run: typeof data.run_id === 'string' ? data.run_id : undefined };
    case 'auto_mode.attempt':
      return data.phase === 'backoff' && typeof data.retry_count === 'number' && typeof data.retry_limit === 'number'
        ? { title: `Retry ${data.retry_count} of ${data.retry_limit}`, detail: 'Transient agent failure', attention: true }
        : null;
    case 'auto_mode.proposal_rejected':
      return { title: 'Proposal rejected', detail: typeof data.error === 'string' ? data.error : undefined, attention: true };
    case 'auto_mode.proposals_overflow':
      return { title: 'Excess proposals skipped', detail: reason, attention: true };
    case 'auto_mode.provider_boundary_violation':
      return { title: 'Provider exceeded its permissions', attention: true };
    case 'auto_mode.isolation_degraded':
      return { title: 'Worker isolation degraded', attention: true };
    case 'auto_mode.paused':
      return { title: 'Paused', detail: reason, attention: true };
    case 'auto_mode.resumed':
      return { title: 'Resumed' };
    case 'auto_mode.stopped':
      return { title: 'Coordinator stopped', detail: reason.replaceAll('_', ' '),
        attention: ['danger', 'warn'].includes(stopTone(reason)) };
    default: return null;
  }
}

export function AutoActivity({ studyId, load, runs, autoMode, onInspect }: ActivityProps) {
  const [events, setEvents] = useState<LedgerEvent[] | null>(null);
  const [error, setError] = useState(false);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const list = useRef<HTMLOListElement>(null);
  const [attention, setAttention] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    void load(studyId, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(result?.events)) { setError(true); return; }
      setEvents(result.events.filter(e => e.aggregate_id === studyId).reverse());
      setError(false);
    }, () => { if (!controller.signal.aborted) setError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [studyId, load, refresh, autoMode?.state, autoMode?.started_at, autoMode?.turns_executed,
    autoMode?.progress?.phase, autoMode?.progress?.retry_count]);
  const known = new Map(runs.filter(r => r.study_id === studyId).map(r => [r.id, r.name]));
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const entries = events?.flatMap(event => {
    const entry = describe(event);
    return entry ? [{ ...entry, seq: event.seq, at: event.created_at ?? event.timestamp }] : [];
  }) ?? [];
  // Search only the projected entry and known run label. Hidden payload fields
  // should never become discoverable through the result count.
  const rows = entries.filter(entry => {
    if (attention && !entry.attention) return false;
    if (!terms.length) return true;
    const text = [entry.title, entry.detail, entry.run, entry.run && known.get(entry.run)]
      .join(' ').toLowerCase();
    return terms.every(term => /^#\d+$/.test(term) ? term === '#' + entry.seq : text.includes(term));
  });
  const warningCount = entries.filter(entry => entry.attention).length;
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [query, attention, expanded]);
  const guidance = autoMode?.search_guidance ?? null;
  const pareto = Array.isArray(guidance?.pareto_frontier) ? guidance.pareto_frontier : [];
  const deadBranches = Array.isArray(guidance?.dead_branches) ? guidance.dead_branches : [];
  const limit = autoMode?.max_stagnation;
  const stagnation = typeof limit === 'number' ? autoMode?.stagnation_count ?? guidance?.stagnation_count : guidance?.stagnation_count;
  const hasGuidance = Boolean(
    guidance && (
      typeof limit === 'number' || (stagnation ?? 0) > 0 ||
      pareto.length > 0 ||
      deadBranches.length > 0 ||
      guidance.eval_peeks_warning ||
      guidance.duplicate_digest_warning
    ),
  );
  return <section className="card auto-activity" aria-label="Coordinator activity">
    <div className="card-header">
      <h2 className="card-title">Coordinator activity</h2>
      <button type="button" className="btn-ghost btn-compact" disabled={loading} onClick={() => setRefresh(v => v + 1)}>
        {loading ? 'Refreshing…' : error ? 'Retry' : 'Refresh'}
      </button>
    </div>
    {(entries.length > 0 || query || attention) && <div className="activity-filters">
      <input type="search" aria-label="Search coordinator activity" placeholder="Event, reason, run or #sequence"
        value={query} onChange={event => { setQuery(event.target.value); setExpanded(false); }}/>
      <label><input type="checkbox" checked={attention} onChange={e => {
        setAttention(e.target.checked);
        setExpanded(false);
      }} /> Warnings only ({warningCount})</label>
      {(query || attention) && <button type="button" className="btn-ghost btn-compact" onClick={() => {
        setQuery(''); setAttention(false); setExpanded(false);
      }}>Clear filters</button>}
    </div>}
    {autoMode?.search_guidance_unavailable && (
      <p className="muted" role="status">Search intelligence is temporarily unavailable.</p>
    )}
    {hasGuidance && guidance && (
      <div className="search-guidance-strip" aria-label="Search intelligence">
        <div className="search-guidance-badges">
          <span className={`badge ${(stagnation ?? 0) >= (limit ?? 3) ? 'badge-warn' : 'badge-muted'}`}>
            Stagnation: {stagnation}
            {typeof limit === 'number' ? ` / ${limit}` : ''}
          </span>
          {deadBranches.length > 0 && (
            <span className="badge badge-warn">
              Dead branches: {deadBranches.length}
            </span>
          )}
          {autoMode?.search_strategy && (
            <span className="badge badge-muted">Strategy: {autoMode.search_strategy}</span>
          )}
        </div>
        {pareto.length > 0 && (
          <div className="search-guidance-pareto">
            <small className="muted">Pareto frontier:</small>
            {pareto.map(entry => (
              <button
                key={entry.run_id}
                type="button"
                className="btn-ghost btn-compact"
                onClick={() => onInspect(entry.run_id)}
              >
                {entry.name} · {entry.metric}={Number.isFinite(entry.value) ? Number(entry.value.toPrecision(4)) : entry.value}
              </button>
            ))}
          </div>
        )}
        {guidance.eval_peeks_warning && (
          <small className="activity-warning">{guidance.eval_peeks_warning}</small>
        )}
        {guidance.duplicate_digest_warning && (
          <small className="activity-warning">{guidance.duplicate_digest_warning}</small>
        )}
      </div>
    )}
    {error && <p role="alert">Could not refresh activity. Any entries shown may be out of date.</p>}
    {!error && !rows.length && <p role="status" className="muted">{!events ? 'Loading activity…'
      : terms.length ? 'No matching activity.' : attention ? 'No warnings in recent activity.' : 'No coordinator activity in recent study events.'}</p>}
    {rows.length > 0 && <>
      <ol ref={list} aria-label="Recent coordinator events">
        {rows.slice(0, expanded ? rows.length : 5).map(row => <li key={row.seq}>
          <time dateTime={row.at}>#{row.seq}{row.at && ' · ' + new Date(row.at).toLocaleString()}</time>
          <div>
            <strong className={row.attention ? 'activity-warning' : undefined}>{row.title}</strong>
            {row.detail && <span> · {row.detail}</span>}
            {row.run && (known.has(row.run)
              ? <button type="button" className="btn-ghost btn-compact" onClick={() => onInspect(row.run!)}>{known.get(row.run)}</button>
              : <code> {row.run}</code>)}
          </div>
        </li>)}
      </ol>
      <div className="row">
        <small className="muted" role="status">Showing {expanded ? rows.length : Math.min(5, rows.length)} of {rows.length} · Latest 200 study events · Local time</small>
        {rows.length > 5 && <button type="button" className="btn-ghost btn-compact" onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show latest five' : `Show all ${rows.length}`}
        </button>}
      </div>
    </>}
  </section>;
}
