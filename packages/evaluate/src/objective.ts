import { objectiveValue, type StudyObjective } from '@mlstack/contracts';
import { compareExperimentGroups, resolveFinalPrimaryMetric } from './compare.js';
import type { ExperimentResult } from './types.js';

/** Compare total elapsed seconds of completed runs meeting the quality floor.
 * Never infer first-crossing time from a step index or discard a missed target. */
export function objectiveResult(item: ExperimentResult, objective?: StudyObjective): ExperimentResult {
  if (!objective) return item;
  const { run } = item;
  const seconds = run.summary_metrics?.wall_time_sec ?? run.diagnostics?.wall_time_sec;
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0)
    throw new Error('Missing measured compute for ' + run.id);
  const score = objectiveValue(run, resolveFinalPrimaryMetric(item), objective);
  if (objective.kind === 'quality_at_fixed_time') {
    if (score === null)
      throw new Error('Fixed time budget mismatch for ' + run.id);
    return item;
  }
  if (score === null)
    throw new Error('Quality threshold not reached for ' + run.id);
  const metric = 'wall_time_sec';
  const step = (item.metrics ?? []).reduce((max, p) => p.name === run.spec.metric ? Math.max(max, p.step) : max, 0);
  return { ...item, run: { ...run, spec: { ...run.spec, metric, direction: 'minimize' },
    summary_metrics: { primary_final: seconds, primary_best: seconds, wall_time_sec: seconds } },
    metrics: [{ name: metric, step, value: seconds }] };
}

export function compareObjectiveGroups(base: ExperimentResult[], treatment: ExperimentResult[], objective?: StudyObjective) {
  const raw = compareExperimentGroups(base, treatment);
  if (!objective || raw.compatibility !== 'comparable') return raw;
  return compareExperimentGroups(base.map(r => objectiveResult(r, objective)), treatment.map(r => objectiveResult(r, objective)));
}
