import type { RunListItem } from './types.js';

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

  if (hasNewlyActive) {
    return 'Runs';
  }

  if (hasCurrentActive) {
    return null;
  }

  const finished: RunListItem[] = [];
  for (const id of prevActiveIds) {
    const currRun = currById.get(id);
    if (currRun) {
      finished.push(currRun);
    }
  }

  if (finished.length === 0) {
    return null;
  }

  return finished.every((run) => run.status === 'completed') ? 'Review' : 'Runs';
}
