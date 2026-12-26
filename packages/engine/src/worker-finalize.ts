import type { Store } from './store.js';
import { ingest } from './core.js';
import { computeAndSaveDiagnostics } from './diagnostics.js';
import { applyRetentionPolicy } from './retention.js';
import { findPromotableCandidates, promoteCandidate, resolveCurrentEpochBaselineIds } from './study.js';
import { dispatchAsyncSinks } from './telemetry-sink.js';
import { appendWakeup } from './watchdogs.js';
import type { Run, Study } from './types.js';

/**
 * Post-exit run finalization:
 * ingest metrics, generate diagnostics, run optional autonomous auto-promote & auto-prune,
 * emit run.settled wakeup, and dispatch non-blocking telemetry sinks.
 */
export function finalizeWorkerRun(
  store: Store,
  run: Run,
  study: Study,
  options: { skipIngest?: boolean } = {},
): void {
  if (options.skipIngest) {
    store.transaction(() => {
      const current = store.run(run.id);
      current.ingestion = 'not_available';
      current.ingestion_error = null;
      store.put('runs', current);
    });
  } else {
    ingest(store, run.id);
  }
  const diag = computeAndSaveDiagnostics(store, run.id);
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
          if (best) promoteCandidate(store, freshStudy.id, best.run_ids, undefined, undefined, autoOpts);
        }
      } catch { /* Best-effort post-run auto-promote. */ }
    }
    if (freshStudy.config?.auto_prune) {
      try { applyRetentionPolicy(store, freshStudy.id); } catch { /* Best-effort post-run auto-prune. */ }
    }
  }
  appendWakeup(store.state, {
    event: 'run.settled',
    run_id: run.id,
    study_id: run.study_id,
    status: store.run(run.id).status,
    flags: diag.flags,
  });
  // Non-blocking async telemetry sink publication.
  dispatchAsyncSinks(store, run.id);
}
