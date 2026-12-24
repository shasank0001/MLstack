import type { RunListItem, StudySummary } from '../types.js';

const formatMetric = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 });
const formatDelta = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5, signDisplay: 'exceptZero' });

function metricValue(run: RunListItem): number | null {
  const value = run.final_metric?.value ?? run.final_value;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function StudyResultsSummary({ study, runs, runsError, baselineRunId }: {
  study: StudySummary | null;
  runs: RunListItem[];
  runsError: string | null;
  baselineRunId: string | null;
}) {
  const epoch = study?.protocol_epoch ?? 1;
  const primary = study?.config?.metric;
  const latest = runs.find(run => run.status === 'completed' && run.protocol_epoch === epoch &&
    (!primary || run.metric === primary) && metricValue(run) !== null);
  const value = latest ? metricValue(latest) : null;
  const baseline = latest && runs.find(run => run.id === baselineRunId && run.id !== latest.id &&
    run.status === 'completed' && run.protocol_epoch === epoch && run.metric === latest.metric &&
    run.direction === latest.direction);
  const baselineValue = baseline ? metricValue(baseline) : null;

  return (
    <section className="card" aria-label="Study results">
      <h2 className="card-title">Study results</h2>
      {runsError ? <p className="muted">Recent metrics unavailable.</p> : latest && value !== null ? (
        <div className="row">
          <strong>{latest.metric}: {formatMetric.format(value)}</strong>
          {baselineValue !== null && <span className="badge">{formatDelta.format(value - baselineValue)} vs baseline</span>}
          <span className="muted">Latest completed result · {latest.name}</span>
        </div>
      ) : (
        <p className="muted">No completed {primary ?? 'primary metric'} result yet.</p>
      )}
    </section>
  );
}
