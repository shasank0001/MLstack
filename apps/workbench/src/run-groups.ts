import type { RunListItem } from './types.js';

export function matchesRunTerm(term: string, text: string, run: Pick<RunListItem, 'seed' | 'protocol_epoch'>) {
  if (/^seed:-?\d+$/.test(term)) return run.seed === Number(term.slice(5));
  if (/^epoch:\d+$/.test(term)) return run.protocol_epoch === Number(term.slice(6));
  return text.includes(term);
}

export function primaryValue(run: RunListItem): number | null {
  if (run.split_role && run.split_role !== 'validation') return null;
  const value = run.final_metric?.value ?? run.final_value;
  return run.ingestion !== 'error' && typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// This is a descriptive view of the filtered list. Only the comparison service
// can assess matched seeds, configuration equivalence and promotion eligibility.
export function groupVisibleRuns(visible: readonly RunListItem[]) {
  const groups = new Map<string, { baseName: string; items: RunListItem[] }>();
  for (const run of visible) {
    const baseName = run.name.replace(/(?:[-_\s]+seed[-_\s]*\d+|\s*\(seed\s*\d+\))$/i, '').trim() || run.name;
    const key = JSON.stringify([
      run.study_id, run.protocol_epoch, baseName, run.metric, run.direction,
      run.protocol?.dataset, run.protocol?.split, run.protocol?.evaluation,
      run.split_digest, run.split_role, run.job_kind, run.evidence_provenance, run.kind,
    ]);
    const existing = groups.get(key);
    if (existing) existing.items.push(run);
    else groups.set(key, { baseName, items: [run] });
  }
  return [...groups.entries()].map(([key, { baseName, items }]) => {
    const completedVals = items
      .filter(r => r.status === 'completed' && r.ingestion === 'complete')
      .map(primaryValue)
      .filter((v): v is number => v !== null);
    const mean = completedVals.length > 0
      ? completedVals.reduce((a, b) => a + b, 0) / completedVals.length
      : null;
    const variance = completedVals.length > 1 && mean !== null
      ? completedVals.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (completedVals.length - 1)
      : null;
    const std = variance !== null ? Math.sqrt(variance) : null;
    return { key, baseName, items, lead: items[0]!, mean, std, count: items.length, completedCount: completedVals.length };
  });
}
