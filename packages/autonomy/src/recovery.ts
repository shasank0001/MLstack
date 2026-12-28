import {
  alive, stalledLocalWorker, assertDispatchLease, getStudyControllerLease, id, now, type Job, type Run, type Store,
} from '@mlstack/engine';

export interface AttemptIdentity {
  provider: string;
  model: string | null;
  effort: string | null;
}

export interface StudyAttempt extends AttemptIdentity {
  version: 1;
  study_id: string;
  attempt_id: string;
  transition_id: string | null;
  grant_id: string | null;
  protocol_epoch: number;
  phase: 'waiting' | 'model' | 'dispatch' | 'backoff' | 'stopped';
  turn_limit: number;
  turns_started: number;
  retry_count: number;
  retry_limit: number;
  event_cursor: number;
  stop_reason: string | null;
  updated_at: string;
}

const key = (studyId: string) => `auto_mode_attempt:${studyId}`;

export function readStudyAttempt(store: Store, studyId: string): StudyAttempt | null {
  const raw = store.getMeta(key(studyId));
  if (!raw) return null;
  const a = JSON.parse(raw) as StudyAttempt;
  if (a?.version !== 1 || a.study_id !== studyId || typeof a.attempt_id !== 'string' || !a.attempt_id ||
      !Number.isSafeInteger(a.protocol_epoch) || a.protocol_epoch < 1 ||
      typeof a.updated_at !== 'string' || !Number.isFinite(Date.parse(a.updated_at)) ||
      ![a.transition_id, a.grant_id, a.model, a.effort, a.stop_reason].every(v => v === null || typeof v === 'string') ||
      typeof a.provider !== 'string' || !['waiting', 'model', 'dispatch', 'backoff', 'stopped'].includes(a.phase) ||
      ![a.turns_started, a.turn_limit, a.retry_count, a.retry_limit, a.event_cursor].every(n => Number.isSafeInteger(n) && n >= 0) ||
      a.turn_limit < 1 || a.turn_limit > 200 || a.turns_started > a.turn_limit || a.retry_limit > 3 || a.retry_count > a.retry_limit) {
    throw new Error('Unrecognized Auto Mode attempt. Inspect the ledger before continuing.');
  }
  return a;
}

export function pendingTrainingDispatches(store: Store, attempt: StudyAttempt) {
  if (attempt.phase !== 'dispatch') return [];
  return store.runsForStudy(attempt.study_id).filter(run =>
    run.attempt_id === attempt.attempt_id && run.status === 'approved' && !store.jobFor(run.id) &&
    run.spec.job_kind !== 'eval' && run.dispatch_id?.startsWith(`${attempt.attempt_id}:${attempt.turns_started}:`));
}

export function beginAttempt(store: Store, studyId: string, identity: AttemptIdentity, turnLimit: number,
  retryLimit: number, recoverId?: string, expectedPriorId?: string | null): StudyAttempt {
  const study = store.study(studyId);
  const attempt: StudyAttempt = {
    ...identity, version: 1, study_id: studyId, attempt_id: id('attempt'),
    transition_id: study.last_transition?.id ?? null, grant_id: study.config?.grant_id ?? null,
    protocol_epoch: study.protocol_epoch ?? 1, phase: 'waiting', turns_started: 0,
    turn_limit: turnLimit, retry_count: 0, retry_limit: retryLimit, stop_reason: null,
    event_cursor: store.getAutoModeCheckpointState(studyId)?.wakeup_cursor_seq ?? 0, updated_at: now(),
  };
  const prior = readStudyAttempt(store, studyId);
  if (expectedPriorId !== undefined && (prior?.attempt_id ?? null) !== expectedPriorId) {
    throw new Error('The study attempt changed. Review Auto Mode before starting again.');
  }
  if (!recoverId) {
    if (prior && prior.transition_id === attempt.transition_id && pendingTrainingDispatches(store, prior).length) {
      throw new Error('Recover the blocked dispatch with --recover-attempt before starting a new attempt.');
    }
    return attempt;
  }
  if (!prior || prior.attempt_id !== recoverId || prior.phase === 'stopped' ||
      prior.transition_id !== attempt.transition_id || prior.grant_id !== attempt.grant_id ||
      prior.protocol_epoch !== attempt.protocol_epoch || prior.provider !== identity.provider ||
      prior.model !== identity.model || prior.effort !== identity.effort) {
    throw new Error('Recovery binding changed or attempt already stopped. Review the study before starting a new attempt.');
  }
  return prior;
}

export function saveAttempt(store: Store, attempt: StudyAttempt, token: string, nowMs: number): void {
  store.transaction(() => {
    assertDispatchLease(store, attempt.study_id, token, nowMs);
    attempt.updated_at = now();
    attempt.event_cursor = store.getAutoModeCheckpointState(attempt.study_id)?.wakeup_cursor_seq ?? attempt.event_cursor;
    store.setMeta(key(attempt.study_id), JSON.stringify(attempt));
    store.event('auto_mode.attempt', attempt.study_id, attempt);
  });
}

/** Scheduler patience may expire independently of the worker's approved deadline. */
export function healthyWorkerWithinLimit(job: Job, timeoutSec: number, atMs: number): boolean {
  if (job.status === 'queued') return atMs - Date.parse(job.created_at) < 15_000;
  if (!['running', 'starting'].includes(job.status) || !alive(job.worker)) return false;
  const start = Date.parse(job.started_at ?? job.created_at);
  const heartbeat = Date.parse(job.heartbeat_at ?? job.created_at);
  return atMs >= start && atMs - start < timeoutSec * 1000 && atMs - heartbeat < 15_000;
}

function outcome(run: Run, job?: Job) {
  return {
    run_id: run.id, dispatch_id: run.dispatch_id ?? run.id, attempt_id: run.attempt_id ?? null,
    job_id: job?.id ?? null, worker_verified: Boolean(job && alive(job.worker)),
    stalled: stalledLocalWorker(job),
    execution: run.spec.job_kind === 'eval' ? 'checkpoint_evaluation'
      : run.spec.checkpoint_ref ? 'checkpoint_input' : 'fresh_training',
    checkpoint: run.spec.checkpoint_ref ? { run_id: run.spec.checkpoint_ref.run_id, step: run.spec.checkpoint_ref.step } : null,
    process: { status: job?.status ?? 'not_dispatched', exit_code: job?.exit_code ?? null, signal: job?.signal ?? null },
    ingestion: run.ingestion, artifacts: run.capture_error ? 'error' : run.capture ? 'captured' : 'not_recorded',
    isolation: job?.sandbox?.effective_mode ?? null, publication: Object.fromEntries(
      Object.entries(run.sink_status ?? {}).map(([name, { status, updated_at }]) => [name, { status, updated_at }]),
    ),
  };
}

export function studyRecoveryStatus(store: Store, studyId: string) {
  const attempt = readStudyAttempt(store, studyId);
  const jobs = store.runsForStudy(studyId).flatMap(run => {
    const job = store.jobFor(run.id);
    return job || run.attempt_id ? [outcome(run, job)] : [];
  });
  const stalled = jobs.filter(j => j.stalled);
  const uncertain = jobs.filter(j => j.process.status === 'unreconciled');
  return {
    attempt, event_cursor: store.getAutoModeCheckpointState(studyId)?.wakeup_cursor_seq ?? 0,
    controller: getStudyControllerLease(store, studyId), jobs,
    prepared_run_ids: jobs.filter(j => j.process.status === 'not_dispatched' && store.run(j.run_id).status === 'approved').map(j => j.run_id),
    stalled_job_ids: stalled.map(j => j.job_id),
    unresolved_job_ids: uncertain.map(j => j.job_id),
    recovery_action: uncertain.length
      ? 'Inspect run logs and worker identities. Use mlctl cancel <run_id> --orphan --dialog only for a verified live orphan. Never relaunch an unknown outcome.'
      : stalled.length ? 'Inspect the verified supervisor. Resume it if suspended and confirm its heartbeat. Cancellation stays pending until it responds. Keep the slot reserved while stalled.'
      : attempt?.stop_reason === 'dispatch_blocked' ? 'Correct the launch failure and retry --recover-attempt with the same attempt ID.' : null,
  };
}
