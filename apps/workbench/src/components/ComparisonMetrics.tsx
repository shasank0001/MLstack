import { useEffect, useState } from 'react';
import type { RunDetailResponse } from '../types.js';
import { MetricOverlay } from './MetricOverlay.js';

type DetailLoader = (id: string, signal: AbortSignal) => Promise<RunDetailResponse>;
type Pair = { baseline: RunDetailResponse; candidate: RunDetailResponse };

export async function loadComparisonMetrics(
  load: DetailLoader, studyId: string, baselineId: string, candidateId: string, signal: AbortSignal, adoptedId?: string,
): Promise<Pair> {
  const [baseline, candidate] = await Promise.all([load(baselineId, signal), load(candidateId, signal)]);
  signal.throwIfAborted();
  if (baseline.run.id !== baselineId || candidate.run.id !== candidateId ||
      (baseline.run.study_id !== studyId && baselineId !== adoptedId) ||
      (candidate.run.study_id !== studyId && candidateId !== adoptedId)) {
    throw new Error('Run details do not match the selected comparison.');
  }
  return { baseline, candidate };
}

// The parent keys this component by the comparison owner so a new pair never renders old curves.
export function ComparisonMetrics({ load, studyId, baselineId, candidateId, adoptedId }: {
  load: DetailLoader; studyId: string; baselineId: string; candidateId: string; adoptedId?: string;
}) {
  const [result, setResult] = useState<Pair | string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setResult(null);
    void loadComparisonMetrics(load, studyId, baselineId, candidateId, controller.signal, adoptedId).then(
      pair => { if (!controller.signal.aborted) setResult(pair); },
      error => { if (!controller.signal.aborted) setResult(error instanceof Error ? error.message : String(error)); },
    );
    return () => controller.abort();
  }, [load, studyId, baselineId, candidateId, adoptedId, attempt]);
  if (result === null) return <small role="status">Loading metric curves…</small>;
  if (typeof result === 'string') return <div role="status" className="row">
    <span>Metric curves unavailable. {result}</span>
    <button type="button" onClick={() => setAttempt(n => n + 1)}>Retry curves</button>
  </div>;
  return <MetricOverlay {...result}/>;
}
