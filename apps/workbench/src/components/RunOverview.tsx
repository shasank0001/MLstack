import { ChevronRight } from 'lucide-react';
import type { RunListItem } from '../types.js';
import { primaryValue } from '../run-groups.js';
import { statusToneFor } from './ui/format.js';

interface Props {
  runs: RunListItem[];
  filter: string;
  search: boolean;
  baselineRunId: string | null;
  recommendedRunId: string | null;
  onFilter: (status: string) => void;
  onSelect: (runId: string) => void;
}

// The run list arrives newest first. Keep the overview in that order even
// when the browser is sorted by name or seed.
export function RunOverview({ runs, filter, search, baselineRunId, recommendedRunId, onFilter, onSelect }: Props) {
  const counts = new Map<string, number>();
  for (const run of runs) counts.set(run.status, (counts.get(run.status) ?? 0) + 1);
  const statuses = [...counts].sort(([a], [b]) => a.localeCompare(b));
  const matching = filter === 'all' ? runs : runs.filter(run => run.status === filter);
  const highlights = new Map<RunListItem, string[]>();
  function include(run: RunListItem | undefined, label: string) {
    if (run) highlights.set(run, [...(highlights.get(run) ?? []), label]);
  }
  include(matching[0], 'Latest');
  include(matching.find(run => run.id === baselineRunId), 'Baseline');
  include(matching.find(run => run.id === recommendedRunId), 'Recommended');
  const active = matching.find(run => statusToneFor(run.status) === 'accent');
  if (active && !highlights.has(active)) include(active, 'Latest active');
  const failed = matching.find(run => run.status === 'failed');
  if (failed && !highlights.has(failed)) include(failed, 'Latest failure');
  const ingestion = matching.find(run => run.ingestion === 'error');
  if (ingestion) include(ingestion, 'Metrics error');

  return <section className="run-overview" aria-label="Run overview">
    <div className="overview-title">
      <h3>{search ? 'Search results' : 'Run overview'}</h3>
      <small>{runs.length} {runs.length === 1 ? 'run' : 'runs'} across all statuses</small>
    </div>
    <div className="overview-distribution" aria-hidden="true">
      {statuses.map(([status, count]) => <span key={status} data-tone={statusToneFor(status)} style={{ flex: count }}/>)}
    </div>
    <div className="overview-filters" role="group" aria-label="Filter runs by status">
      {statuses.map(([status, count]) => <button type="button" key={status} aria-pressed={filter === status}
        onClick={() => onFilter(filter === status ? 'all' : status)}>
        <span data-tone={statusToneFor(status)} aria-hidden="true"/>{status} <b>{count}</b>
      </button>)}
      {filter !== 'all' && <button type="button" onClick={() => onFilter('all')}>All statuses</button>}
    </div>
    {matching.length > 0 && <h4>Inspect a run</h4>}
    {[...highlights].map(([run, labels]) => {
      const value = run.status === 'completed' && run.ingestion === 'complete' ? primaryValue(run) : null;
      const protectedRole = run.split_role && run.split_role !== 'validation' ? run.split_role : null;
      return <button key={run.id} type="button" className="overview-run" onClick={() => onSelect(run.id)}>
        <span className="overview-run-label">{labels.join(' · ')}</span>
        <span className="overview-run-name"><strong>{run.name}</strong><small>{run.id}{run.seed != null && ` · Seed ${run.seed}`}</small></span>
        <span className="overview-run-result">{run.status}
          {protectedRole ? <small>Protected {protectedRole}</small> : value !== null &&
            <small>{run.metric} = {Number(value.toPrecision(6))}</small>}
        </span>
        <ChevronRight size={15} aria-hidden="true"/>
      </button>;
    })}
  </section>;
}
