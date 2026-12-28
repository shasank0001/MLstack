import { createHash } from 'node:crypto';
import { getStudyControllerLease, needsPostExitFinalizationRecovery, stalledLocalWorker,
  type Job, type Store, type Study } from '@mlstack/engine';
import {
  computeStudySearchGuidance,
  pendingTrainingDispatches,
  readStudyAttempt,
  resolveSearchStrategy,
  type StudyAttempt,
} from '@mlstack/autonomy';
import { attemptCheckpoint, readBinding, verifyBinding } from './attempt-binding.js';
import type { ProjectRouteContext } from './routes/context.js';

type Issue = { run_id: string; kind: 'unresolved' | 'stalled' | 'finalization' | 'prepared' };

function workerIssues(jobs: Job[]): Issue[] {
  const issues: Issue[] = [];
  for (const job of jobs) {
    const kind = job.status === 'unreconciled' ? 'unresolved' : stalledLocalWorker(job) ? 'stalled'
      : needsPostExitFinalizationRecovery(job) ? 'finalization' : null;
    if (kind) issues.push({ run_id: job.run_id, kind });
  }
  return issues;
}

export function recoveryReview(ctx: ProjectRouteContext, store: Store, attempt: StudyAttempt) {
  const binding = readBinding(ctx.history.db, ctx.project.id, attempt.study_id, attempt.attempt_id);
  verifyBinding(attempt, binding);
  // Legacy attempts can still use the existing CLI recovery path. Only offer
  // one-click Desktop review when there is an independent progress checkpoint.
  if (!binding.checkpoint) return null;
  const pending = pendingTrainingDispatches(store, attempt);
  const { provider, model, effort, turn_timeout_sec, wait_on_pause, search_strategy, max_stagnation } = binding;
  const settings = { provider, model, effort, turn_timeout_sec, wait_on_pause, search_strategy, max_stagnation };
  const revision = createHash('sha256').update(JSON.stringify([
    ctx.project.id, attemptCheckpoint(attempt), settings,
    pending.map(run => [run.id, run.dispatch_id, run.approval_digest, run.spec]),
  ])).digest('hex');
  return { ...settings, revision, pending_count: pending.length, pending_run_ids: pending.slice(0, 12).map(r => r.id) };
}

/** Keep project-wide polling cheap. Only project the requested study, never raw lease or grant fields. */
export function studyCoordinatorStatus(ctx: ProjectRouteContext, store: Store, study: Study, jobs: Job[], desktop: boolean) {
  const liveBase = ctx.autoMode.getStatusForStudy(study.id, study.status);
  if (study.mode !== 'autonomous') return liveBase;
  const savedStrategy = ctx.history.getStudyAgentConfig(ctx.project, study.id).limits?.searchStrategy ?? 'default';
  const effectiveStrategyName = liveBase.search_strategy ?? savedStrategy;
  let searchGuidancePatch:
    | { search_guidance: ReturnType<typeof computeStudySearchGuidance>['guidance']; search_strategy: string; stagnation_count: number }
    | { search_guidance_unavailable: true }
    | Record<string, never> = {};
  try {
    const projected = computeStudySearchGuidance(store, study.id, {
      searchStrategy: resolveSearchStrategy(effectiveStrategyName),
      verifyEvidence: false,
    });
    searchGuidancePatch = {
      search_guidance: projected.guidance,
      stagnation_count: projected.stagnation_count,
      search_strategy: projected.strategy,
    };
  } catch {
    searchGuidancePatch = { search_guidance_unavailable: true };
  }
  const live = { ...liveBase, ...searchGuidancePatch };
  const issues = workerIssues(jobs);
  const external = !live.loop_active && !!getStudyControllerLease(store, study.id);
  let saved: StudyAttempt | null;
  try {
    saved = readStudyAttempt(store, study.id);
  } catch {
    return { ...live, recovery_summary: {
      state: 'invalid', new_attempt_blocked: true, issues: issues.slice(0, 12), issue_count: issues.length,
    } };
  }
  const attempt = saved;
  const interrupted = attempt && attempt.phase !== 'stopped' && !live.loop_active && !external;
  const sameTransition = attempt && attempt.transition_id === (study.last_transition?.id ?? null);
  const superseded = interrupted && (!sameTransition || attempt.grant_id !== (study.config?.grant_id ?? null) ||
    attempt.protocol_epoch !== (study.protocol_epoch ?? 1));
  const workerBlocked = issues.some(i => i.kind === 'stalled' || i.kind === 'unresolved');
  const pending = interrupted && sameTransition ? pendingTrainingDispatches(store, attempt) : [];
  if (!live.loop_active && !external) {
    const scheduled = new Set(jobs.map(j => j.run_id));
    for (const run of store.runsForStudy(study.id)) {
      if (run.attempt_id && run.status === 'approved' && !scheduled.has(run.id)) issues.push({ run_id: run.id, kind: 'prepared' });
    }
  }
  if (!attempt && !issues.length && !external) return live;
  let review;
  let unverified = false;
  if (desktop && interrupted && !superseded && !workerBlocked && study.status === 'active') {
    try { review = recoveryReview(ctx, store, attempt); } catch { unverified = true; }
  }
  const recovery_summary = {
    state: live.loop_active ? 'attached' : external ? 'external' : !attempt ? 'none' : superseded ? 'superseded'
      : unverified ? 'unverified' : interrupted ? 'interrupted' : 'stopped',
    attempt_id: attempt?.attempt_id, updated_at: attempt?.updated_at,
    new_attempt_blocked: external || workerBlocked || pending.length > 0,
    issues: issues.slice(0, 12), issue_count: issues.length,
    ...(review ? { review } : {}),
  };
  if (!attempt || live.loop_active) return { ...live, recovery_summary };
  const { phase, turn_limit, turns_started, retry_limit, retry_count } = attempt;
  const progress = { phase, turn_limit, turns_started, retry_limit, retry_count };
  const stopped = phase === 'stopped' && live.state === 'idle';
  return {
    ...live, progress, recovery_summary,
    ...(stopped ? {
      state: 'stopped', finished_at: attempt.updated_at,
      last_stopped_reason: attempt.stop_reason && /^[a-z_]{1,64}$/.test(attempt.stop_reason) ? attempt.stop_reason : null,
    } : {}),
  };
}

export function overviewRecoveryLabel(store: Store, studyId: string): string | null {
  try {
    const attempt = readStudyAttempt(store, studyId);
    if (!attempt || attempt.phase === 'stopped' || getStudyControllerLease(store, studyId)) return null;
    if (attempt.transition_id !== (store.study(studyId).last_transition?.id ?? null)) return null;
    return 'Interrupted attempt';
  } catch {
    return 'Check attempt';
  }
}
