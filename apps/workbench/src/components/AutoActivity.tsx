import { useEffect, useState } from 'react';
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
  const [attention, setAttention] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void load(studyId, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(result?.events)) { setError(true); return; }
      setEvents(result.events.filter(e => e.aggregate_id === studyId).reverse());
      setError(false);
    }, () => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [studyId, load, refresh, autoMode?.state, autoMode?.started_at, autoMode?.turns_executed,
    autoMode?.progress?.phase, autoMode?.progress?.retry_count]);
  const rows = events?.flatMap(event => {
    const entry = describe(event);
    return entry && (!attention || entry.attention) ? [{ ...entry, seq: event.seq, at: event.created_at }] : [];
  }) ?? [];
  const known = new Map(runs.filter(r => r.study_id === studyId).map(r => [r.id, r.name]));
  const guidance = autoMode?.search_guidance ?? null;
  const pareto = Array.isArray(guidance?.pareto_frontier) ? guidance.pareto_frontier : [];
  const deadBranches = Array.isArray(guidance?.dead_branches) ? guidance.dead_branches : [];
  const hasGuidance = Boolean(
    guidance && (
      guidance.stagnation_count > 0 ||
      pareto.length > 0 ||
      deadBranches.length > 0 ||
      guidance.eval_peeks_warning ||
      guidance.duplicate_digest_warning
    ),
  );
  return <section className="card auto-activity" aria-label="Coordinator activity">
    <div className="card-header">
      <h2 className="card-title">Coordinator activity</h2>
      <div className="row">
        <label><input type="checkbox" checked={attention} onChange={e => {
          setAttention(e.target.checked);
          setExpanded(false);
        }} /> Warnings only</label>
        <button type="button" className="btn-ghost btn-compact" onClick={() => setRefresh(v => v + 1)}>Refresh</button>
      </div>
    </div>
    {autoMode?.search_guidance_unavailable && (
      <p className="muted" role="status">Search intelligence is temporarily unavailable.</p>
    )}
    {hasGuidance && guidance && (
      <div className="search-guidance-strip" aria-label="Search intelligence">
        <div className="search-guidance-badges">
          <span className={`badge ${guidance.stagnation_count >= 3 ? 'badge-warn' : 'badge-muted'}`}>
            Stagnation: {guidance.stagnation_count}
            {typeof autoMode?.max_stagnation === 'number' ? ` / ${autoMode.max_stagnation}` : ''}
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
    {!error && !rows.length && <p className="muted">{!events ? 'Loading activity…'
      : attention ? 'No warnings in recent activity.' : 'No coordinator activity in recent study events.'}</p>}
    {rows.length > 0 && <>
      <ol>
        {rows.slice(0, expanded ? rows.length : 5).map(row => <li key={row.seq}>
          <time dateTime={row.at}>{row.at && new Date(row.at).toLocaleString()}</time>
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
        <small className="muted">From the latest 200 study events · Local time</small>
        {rows.length > 5 && <button type="button" className="btn-ghost btn-compact" onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show latest five' : `Show all ${rows.length}`}
        </button>}
      </div>
    </>}
  </section>;
}
