import { now, type Store } from './store.js';
import { captureAfterIngest, ingest } from './core.js';
import { computeAndSaveDiagnostics } from './diagnostics.js';
import { applyRetentionPolicy } from './retention.js';
import { findPromotableCandidates, promoteCandidate, resolveCurrentEpochBaselineIds } from './study.js';
import { dispatchAsyncSinks } from './telemetry-sink.js';
import { appendWakeup } from './watchdogs.js';
import { alive, identity } from './process.js';
import { isTerminalJob, needsPostExitFinalizationRecovery, type ExecutionBackend } from './backend.js';
import type { Job, JobFinalizationState, ProcessIdentity, Run, Study } from './types.js';

export interface FinalizeWorkerRunOptions {
  skipIngest?: boolean;
  /** True when resuming incomplete finalization after worker loss via reconcile(). */
  recover?: boolean;
  /** Optional liveness override (used by ExecutionBackend during reconcile). */
  isWorkerAlive?: (job: Job) => boolean;
}

function sameIdentity(a: ProcessIdentity | null | undefined, b: ProcessIdentity | null | undefined): boolean {
  return !!a && !!b && a.pid === b.pid && a.start === b.start && a.boot === b.boot;
}

/**
 * Canonical terminal-settlement predicate shared across Engine recovery, CLI, and MCP.
 * - Active runs are never settled.
 * - Non-running pre-execution or unknown runs (`proposed`, `approved`, `unknown`) are settled.
 * - Terminal runs with `ingestion === 'pending'` remain unsettled so pending ingestion stays visible.
 * - Terminal runs with `ingestion === 'not_available'` (e.g., startup-check mismatch with `skip_ingest`,
 *   or pre-launch cancellation) settle once ingest is skipped or finalization completes, without hanging
 *   on missing artifact capture.
 * - Normal ingested managed runs (`complete` / `error`) wait for artifact `capture` or `capture_error`
 *   (or completed finalization) to avoid observing the post-ingest capture race.
 */
export function isRunSettled(run: Run, job?: Job | null): boolean {
  if (run.status === 'active') return false;
  if (run.status === 'proposed' || run.status === 'approved' || run.status === 'unknown') {
    return true;
  }
  if (run.ingestion === 'pending') return false;
  if (run.ingestion === 'not_available') {
    if (job?.finalization && !job.finalization.completed_at && job.finalization.ingest !== 'skipped') {
      return false;
    }
    return true;
  }
  if (run.kind === 'managed' && !run.capture && !run.capture_error) {
    if (job?.finalization?.completed_at) {
      return true;
    }
    return false;
  }
  return true;
}

/**
 * Post-exit run finalization:
 * ingest metrics, generate diagnostics, run optional autonomous auto-promote & auto-prune,
 * emit run.settled wakeup, and dispatch non-blocking telemetry sinks.
 *
 * Each phase records durable markers on `job.finalization` so crashes after `job.exited`
 * can be recovered independently without re-execution or duplicate side effects, while
 * failures in any phase remain visible and do not suppress subsequent phases.
 */
export function finalizeWorkerRun(
  store: Store,
  run: Run,
  study: Study,
  options: FinalizeWorkerRunOptions = {},
): JobFinalizationState | null {
  const selfIdentity = identity(process.pid);
  const claimed = store.transaction(() => {
    const job = store.jobFor(run.id);
    if (!job) {
      if (options.recover) return null;
      return {
        jobId: null as string | null,
        state: { skip_ingest: Boolean(options.skipIngest) } as JobFinalizationState,
      };
    }
    if (options.recover) {
      if (!isTerminalJob(job)) return null;
      if (!job.finalization || job.finalization.completed_at) return null;
      const workerAlive = options.isWorkerAlive ? options.isWorkerAlive(job) : alive(job.worker);
      if (workerAlive) return null;
    }
    const existing = job.finalization;
    if (existing?.completed_at) return null;
    if (existing?.owner && alive(existing.owner) && !sameIdentity(existing.owner, selfIdentity)) {
      return null;
    }
    const next: JobFinalizationState = existing
      ? { ...existing, owner: selfIdentity }
      : { skip_ingest: Boolean(options.skipIngest), owner: selfIdentity };
    job.finalization = next;
    store.putJob(job);
    return { jobId: job.id as string | null, state: next };
  });

  if (!claimed) return null;

  const { jobId } = claimed;
  let state: JobFinalizationState = claimed.state;

  const persistFinalization = (
    patch: Partial<JobFinalizationState>,
    event?: { type: string; aggregateId?: string; payload: Record<string, unknown> },
  ): JobFinalizationState => {
    state = { ...state, ...patch };
    if (!jobId) {
      if (event) {
        store.transaction(() => {
          store.event(event.type, event.aggregateId ?? run.id, event.payload);
        });
      }
      return state;
    }
    store.transaction(() => {
      const currentJob = store.job(jobId);
      const merged: JobFinalizationState = {
        ...(currentJob.finalization ?? { skip_ingest: state.skip_ingest }),
        ...patch,
      };
      currentJob.finalization = merged;
      store.putJob(currentJob);
      if (event) {
        store.event(event.type, event.aggregateId ?? jobId, event.payload);
      }
      state = merged;
    });
    return state;
  };

  try {
    // Phase 1: Metric ingestion (or explicit skip_ingest).
    if (!state.ingest || state.ingest === 'pending' || state.ingest === 'in_progress') {
      const currentRun = store.run(run.id);
      if ((state.ingest === 'in_progress' || options.recover) && currentRun.ingestion !== 'pending') {
        if (!state.skip_ingest && !currentRun.capture && !currentRun.capture_error) {
          captureAfterIngest(store, run.id);
        }
        const refreshedRun = store.run(run.id);
        if (refreshedRun.ingestion === 'error') {
          persistFinalization({
            ingest: 'failed',
            ingest_error: refreshedRun.ingestion_error ?? 'Metric ingestion failed',
          });
        } else {
          persistFinalization({
            ingest: state.skip_ingest ? 'skipped' : 'completed',
            ingest_error: null,
          });
        }
      } else if (state.skip_ingest) {
        try {
          store.transaction(() => {
            const current = store.run(run.id);
            current.ingestion = 'not_available';
            current.ingestion_error = null;
            store.put('runs', current);
            store.event('artifacts.capture_skipped', run.id, {
              job_id: jobId,
              reason: 'skip_ingest',
            });
            if (jobId) {
              const currentJob = store.job(jobId);
              const merged: JobFinalizationState = {
                ...(currentJob.finalization ?? state),
                ingest: 'skipped',
                ingest_error: null,
              };
              currentJob.finalization = merged;
              store.putJob(currentJob);
              state = merged;
            } else {
              state = { ...state, ingest: 'skipped', ingest_error: null };
            }
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          persistFinalization(
            { ingest: 'failed', ingest_error: msg },
            { type: 'finalization.error', payload: { run_id: run.id, phase: 'ingest', error: msg } },
          );
        }
      } else {
        persistFinalization({ ingest: 'in_progress', ingest_error: null });
        try {
          const result = ingest(store, run.id);
          if (result.status === 'error') {
            persistFinalization({
              ingest: 'failed',
              ingest_error: result.error ?? store.run(run.id).ingestion_error ?? 'Metric ingestion failed',
            });
          } else {
            persistFinalization({ ingest: 'completed', ingest_error: null });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          try {
            store.transaction(() => {
              const current = store.run(run.id);
              if (current.ingestion === 'pending') {
                current.ingestion = 'error';
                current.ingestion_error = msg;
                store.put('runs', current);
              }
            });
          } catch { /* Best-effort run ingestion error update. */ }
          persistFinalization(
            { ingest: 'failed', ingest_error: msg },
            { type: 'finalization.error', payload: { run_id: run.id, phase: 'ingest', error: msg } },
          );
        }
      }
    }

    // Phase 2: Diagnostics generation (failure must stay visible and never suppress publication).
    let diagFlags: string[] = store.run(run.id).diagnostics?.flags ?? [];
    if (!state.diagnostics || state.diagnostics === 'pending' || state.diagnostics === 'in_progress') {
      const existingDiag = store.run(run.id).diagnostics;
      if ((state.diagnostics === 'in_progress' || options.recover) && existingDiag) {
        diagFlags = existingDiag.flags;
        persistFinalization({ diagnostics: 'completed', diagnostics_error: null });
      } else {
        persistFinalization({ diagnostics: 'in_progress', diagnostics_error: null });
        try {
          const diag = computeAndSaveDiagnostics(store, run.id);
          diagFlags = diag.flags;
          persistFinalization({ diagnostics: 'completed', diagnostics_error: null });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          persistFinalization(
            { diagnostics: 'failed', diagnostics_error: msg },
            { type: 'diagnostics.error', aggregateId: run.id, payload: { job_id: jobId, run_id: run.id, error: msg } },
          );
        }
      }
    }

    // Phase 3: Optional autonomous auto-promote (conservative on ambiguous interruption).
    if (!state.auto_promote || state.auto_promote === 'pending') {
      if (study.mode === 'autonomous') {
        const freshStudy = store.study(study.id);
        if (freshStudy.mode === 'autonomous' && freshStudy.config?.auto_promote) {
          try {
            const resolvedBase = resolveCurrentEpochBaselineIds(store, freshStudy);
            if (resolvedBase.missingIds.length === 0) {
              const hasCurrentBaseline = resolvedBase.baselineIds.length > 0;
              const autoOpts = {
                allowBaselineEstablishment: !hasCurrentBaseline,
                strictAuto: true,
              };
              const candidates = findPromotableCandidates(store, freshStudy.id, undefined, autoOpts);
              const best = candidates[0];
              if (best) {
                persistFinalization({ auto_promote: 'in_progress', auto_promote_error: null });
                promoteCandidate(store, freshStudy.id, best.run_ids, undefined, undefined, autoOpts);
                persistFinalization({ auto_promote: 'completed', auto_promote_error: null });
              } else {
                persistFinalization({ auto_promote: 'skipped', auto_promote_error: null });
              }
            } else {
              persistFinalization({ auto_promote: 'skipped', auto_promote_error: null });
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            persistFinalization(
              { auto_promote: 'failed', auto_promote_error: msg },
              { type: 'finalization.error', payload: { run_id: run.id, phase: 'auto_promote', error: msg } },
            );
          }
        } else {
          persistFinalization({ auto_promote: 'skipped', auto_promote_error: null });
        }
      } else {
        persistFinalization({ auto_promote: 'skipped', auto_promote_error: null });
      }
    } else if (state.auto_promote === 'in_progress') {
      const msg = 'Worker terminated while auto_promote was in progress; skipped on recovery to avoid duplicate promotion.';
      persistFinalization(
        { auto_promote: 'ambiguous', auto_promote_error: msg },
        { type: 'finalization.ambiguous', payload: { run_id: run.id, phase: 'auto_promote', error: msg } },
      );
    }

    // Phase 4: Optional autonomous auto-prune (conservative on ambiguous interruption).
    if (!state.auto_prune || state.auto_prune === 'pending') {
      if (study.mode === 'autonomous') {
        const freshStudy = store.study(study.id);
        if (freshStudy.mode === 'autonomous' && freshStudy.config?.auto_prune) {
          persistFinalization({ auto_prune: 'in_progress', auto_prune_error: null });
          try {
            applyRetentionPolicy(store, freshStudy.id);
            persistFinalization({ auto_prune: 'completed', auto_prune_error: null });
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            persistFinalization(
              { auto_prune: 'failed', auto_prune_error: msg },
              { type: 'finalization.error', payload: { run_id: run.id, phase: 'auto_prune', error: msg } },
            );
          }
        } else {
          persistFinalization({ auto_prune: 'skipped', auto_prune_error: null });
        }
      } else {
        persistFinalization({ auto_prune: 'skipped', auto_prune_error: null });
      }
    } else if (state.auto_prune === 'in_progress') {
      const msg = 'Worker terminated while auto_prune was in progress; skipped on recovery to avoid duplicate pruning.';
      persistFinalization(
        { auto_prune: 'ambiguous', auto_prune_error: msg },
        { type: 'finalization.ambiguous', payload: { run_id: run.id, phase: 'auto_prune', error: msg } },
      );
    }

    // Phase 5: Emit run.settled wakeup (conservative on ambiguous interruption).
    if (!state.wakeup || state.wakeup === 'pending') {
      persistFinalization({ wakeup: 'in_progress', wakeup_error: null });
      try {
        appendWakeup(store.state, {
          event: 'run.settled',
          run_id: run.id,
          study_id: run.study_id,
          status: store.run(run.id).status,
          flags: diagFlags,
        });
        persistFinalization({ wakeup: 'completed', wakeup_error: null });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        persistFinalization(
          { wakeup: 'failed', wakeup_error: msg },
          { type: 'finalization.error', payload: { run_id: run.id, phase: 'wakeup', error: msg } },
        );
      }
    } else if (state.wakeup === 'in_progress') {
      const msg = 'Worker terminated while emitting run.settled wakeup; skipped on recovery to avoid duplicate wakeup.';
      persistFinalization(
        { wakeup: 'ambiguous', wakeup_error: msg },
        { type: 'finalization.ambiguous', payload: { run_id: run.id, phase: 'wakeup', error: msg } },
      );
    }

    // Phase 6: Non-blocking async telemetry sink publication (conservative on ambiguous interruption).
    if (!state.sinks || state.sinks === 'pending') {
      const currentRun = store.run(run.id);
      if (currentRun.sink_status && Object.keys(currentRun.sink_status).length > 0) {
        const msg = 'Run already has recorded sink_status entries; skipped dispatch to avoid duplicate publication.';
        persistFinalization(
          { sinks: 'ambiguous', sinks_error: msg },
          { type: 'finalization.ambiguous', payload: { run_id: run.id, phase: 'sinks', error: msg } },
        );
      } else {
        persistFinalization({ sinks: 'in_progress', sinks_error: null });
        try {
          dispatchAsyncSinks(store, run.id);
          persistFinalization({ sinks: 'completed', sinks_error: null });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          persistFinalization(
            { sinks: 'failed', sinks_error: msg },
            { type: 'finalization.error', payload: { run_id: run.id, phase: 'sinks', error: msg } },
          );
        }
      }
    } else if (state.sinks === 'in_progress') {
      const msg = 'Worker terminated while dispatching telemetry sinks; skipped on recovery to avoid duplicate publication.';
      persistFinalization(
        { sinks: 'ambiguous', sinks_error: msg },
        { type: 'finalization.ambiguous', payload: { run_id: run.id, phase: 'sinks', error: msg } },
      );
    }

    const completedAt = now();
    persistFinalization(
      {
        completed_at: completedAt,
        owner: null,
        ...(options.recover ? { recovered_at: completedAt } : {}),
      },
      options.recover
        ? {
            type: 'job.finalization_recovered',
            payload: {
              run_id: run.id,
              ingest: state.ingest ?? null,
              diagnostics: state.diagnostics ?? null,
              auto_promote: state.auto_promote ?? null,
              auto_prune: state.auto_prune ?? null,
              wakeup: state.wakeup ?? null,
              sinks: state.sinks ?? null,
            },
          }
        : undefined,
    );
    return state;
  } finally {
    if (jobId) {
      try {
        store.transaction(() => {
          const currentJob = store.job(jobId);
          if (currentJob.finalization && sameIdentity(currentJob.finalization.owner, selfIdentity)) {
            currentJob.finalization.owner = null;
            store.putJob(currentJob);
          }
        });
      } catch { /* Store may already be closed or unwritable. */ }
    }
  }
}

/**
 * Resume incomplete post-exit finalization for a terminal dead-worker job.
 * Must be called outside any active SQLite transaction.
 */
export function recoverJobFinalization(
  store: Store,
  jobId: string,
  backend?: Pick<ExecutionBackend, 'isJobAlive'>,
): JobFinalizationState | null {
  const job = store.job(jobId);
  const isAlive = backend ? (j: typeof job) => backend.isJobAlive(j) : undefined;
  if (!needsPostExitFinalizationRecovery(job, isAlive)) return null;
  const run = store.run(job.run_id);
  // Mirror worker.ts policy: only worktree-backed runs retain autonomous post-exit hooks.
  const study = store.study(run.study_id);
  if (run.worktree_path) {
    study.mode = 'autonomous';
  } else {
    study.mode = 'interactive';
    study.config = undefined;
  }
  return finalizeWorkerRun(store, run, study, {
    skipIngest: job.finalization!.skip_ingest,
    recover: true,
    isWorkerAlive: isAlive,
  });
}
