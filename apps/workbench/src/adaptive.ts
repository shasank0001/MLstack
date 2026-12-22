import type { LiveAutoModeStatus, RunListItem } from './types.js';

const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'queued',
  'starting',
  'running',
]);

function isActiveStatus(status: string): boolean {
  return ACTIVE_RUN_STATUSES.has(status);
}

function isTrackableStudyRun(run: RunListItem, studyId: string): boolean {
  return run.study_id === studyId && run.job_kind !== 'eval';
}

export function runDestination(
  previous: readonly RunListItem[] | null,
  current: readonly RunListItem[],
  studyId: string,
): 'Runs' | 'Review' | null {
  if (previous === null || !studyId) {
    return null;
  }

  const prevActiveIds = new Set<string>();
  for (const run of previous) {
    if (isTrackableStudyRun(run, studyId) && isActiveStatus(run.status)) {
      prevActiveIds.add(run.id);
    }
  }

  const currById = new Map<string, RunListItem>();
  let hasCurrentActive = false;
  let hasNewlyActive = false;

  for (const run of current) {
    if (!isTrackableStudyRun(run, studyId)) {
      continue;
    }
    currById.set(run.id, run);
    if (isActiveStatus(run.status)) {
      hasCurrentActive = true;
      if (!prevActiveIds.has(run.id)) {
        hasNewlyActive = true;
      }
    }
  }

  const finished: RunListItem[] = [];
  for (const id of prevActiveIds) {
    const currRun = currById.get(id);
    if (currRun && !isActiveStatus(currRun.status)) {
      finished.push(currRun);
    }
  }

  if (hasNewlyActive || finished.some((run) => run.status !== 'completed')) {
    return 'Runs';
  }

  if (hasCurrentActive || finished.length === 0) {
    return null;
  }

  return 'Review';
}

export function automationHandoff(auto: LiveAutoModeStatus, runs: readonly RunListItem[]) {
  if (auto.loop_active) return null;
  if (auto.state !== 'stopped' && !(auto.state === 'paused' && (auto.last_stopped_reason || auto.last_error))) {
    return null;
  }
  if (auto.last_error || ['error', 'paused', 'paused_awaiting_unlock', 'needs_approval', 'aborted'].includes(auto.last_stopped_reason ?? '')) {
    return 'Automation';
  }
  const training = runs.filter(run => isTrackableStudyRun(run, auto.study_id));
  if (training.some(run => isActiveStatus(run.status))) return 'Runs';
  return training.some(run => run.status === 'completed') ? 'Review' : 'Runs';
}

export function studyDestination(
  previous: readonly RunListItem[] | null,
  current: readonly RunListItem[],
  studyId: string,
  priorAuto?: LiveAutoModeStatus | null,
  auto?: LiveAutoModeStatus | null,
) {
  if (!studyId) return null;
  const next = runDestination(previous, current, studyId);
  if (!auto || auto.study_id !== studyId) return next;
  if (auto.loop_active) return next === 'Review' ? null : next;
  if (priorAuto?.study_id === studyId && priorAuto.loop_active && priorAuto.started_at === auto.started_at) {
    return automationHandoff(auto, current) ?? next;
  }
  return next;
}
