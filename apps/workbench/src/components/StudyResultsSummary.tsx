import { useEffect, useState } from 'react';
import type { ComparisonResponse, RunListItem, StudySummary } from '../types.js';

const formatMetric = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 });
const formatDelta = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5, signDisplay: 'exceptZero' });

function metricValue(run: RunListItem): number | null {
  if (run.ingestion === 'error') return null;
  const value = run.final_metric?.value ?? run.final_value;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

type FetchCompare = (
  baselineIds: string[],
  candidateIds: string[],
  options: { studyId: string; signal: AbortSignal },
) => Promise<ComparisonResponse>;

function BaselineDelta({ baselineId, candidateId, studyId, fetchCompare }: {
  baselineId: string;
  candidateId: string;
  studyId: string;
  fetchCompare: FetchCompare;
}) {
  const [delta, setDelta] = useState<number | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setDelta(null);
    void fetchCompare([baselineId], [candidateId], { studyId, signal: controller.signal }).then(
      result => {
        if (!controller.signal.aborted && result.compatibility === 'comparable' && Number.isFinite(result.delta)) {
          setDelta(result.delta);
        }
      },
      () => {},
    );
    return () => controller.abort();
  }, [baselineId, candidateId, studyId, fetchCompare]);
  return delta !== null ? <span className="badge">{formatDelta.format(delta)} vs baseline</span> : null;
}

export function StudyResultsSummary({ study, runs, runsError, baselineRunId, fetchCompare }: {
  study: StudySummary | null;
  runs: RunListItem[];
  runsError: string | null;
  baselineRunId: string | null;
  fetchCompare: FetchCompare;
}) {
  const epoch = study?.protocol_epoch ?? 1;
  const primary = study?.config?.metric;
  const latest = runs.find(run => run.status === 'completed' && run.protocol_epoch === epoch &&
    (!study || run.study_id === study.id) && (!primary || run.metric === primary) && metricValue(run) !== null);
  const value = latest ? metricValue(latest) : null;

  return (
    <section className="card" aria-label="Study results">
      <h2 className="card-title">Study results</h2>
      {runsError ? <p className="muted">Recent metrics unavailable.</p> : latest && value !== null ? (
        <div className="row">
          <strong>{latest.metric}: {formatMetric.format(value)}</strong>
          {study && baselineRunId && baselineRunId !== latest.id && (
            <BaselineDelta
              key={JSON.stringify([study.id, baselineRunId, latest.id, value])}
              baselineId={baselineRunId}
              candidateId={latest.id}
              studyId={study.id}
              fetchCompare={fetchCompare}
            />
          )}
          <span className="muted">Latest completed result · {latest.name}</span>
        </div>
      ) : (
        <p className="muted">No completed {primary ?? 'primary metric'} result yet.</p>
      )}
    </section>
  );
}
