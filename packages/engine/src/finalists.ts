import { evaluationRole, resolveEvidenceProvenance, resolveJobKind } from '@mlstack/contracts';
import { assertDispatchLease } from './controller-lease.js';
import { evidenceState, verifyCheckpointRef } from './evidence.js';
import { now, type Store } from './store.js';
import type { Run } from './types.js';

export function verifiedSearchRun(run: Run): boolean {
  return run.kind === 'managed' && !['reported', 'imported'].includes(resolveEvidenceProvenance(run)) &&
    evaluationRole(run.spec) === 'validation' && run.status === 'completed' && run.ingestion === 'complete' &&
    (!(run.spec.startup_check?.enabled || run.startup_check_report) || run.startup_check_report?.status === 'verified');
}

/** Final labels stay with an external evaluator. The project receives aggregate evidence only. */
export function freezeFinalists(store: Store, studyId: string, ids: string[]) {
  return store.transaction(() => {
    const study = store.study(studyId);
    assertDispatchLease(store, studyId);
    if (study.status !== 'completed' || store.activeRunsForStudy(studyId).length ||
        store.runsForStudy(studyId).some(r => store.jobFor(r.id)?.status === 'unreconciled'))
      throw new Error('Complete the study and reconcile workers before freezing finalists.');
    if (study.finalists) throw new Error('Finalists already frozen');
    if (!ids.length || new Set(ids).size !== ids.length) throw new Error('Specify distinct finalist run IDs');
    const epoch = study.protocol_epoch ?? 1;
    const runs = ids.map(id => {
      const run = store.run(id);
      if (run.study_id !== study.id || !verifiedSearchRun(run) || resolveJobKind(run.spec) === 'eval' ||
          !run.provenance?.source_digest || (run.protocol_epoch ?? 1) !== epoch || run.summary_metrics?.primary_final == null)
        throw new Error('Finalists require verified current-epoch validation training results');
      if (!run.metrics_evidence || evidenceState(store, run.metrics_evidence) !== 'verified') {
        throw new Error(`Finalist ${id} requires verified metric evidence`);
      }
      const checkpoints = [...(run.checkpoints ?? [])].sort((a, b) => b.step - a.step).slice(0, 1);
      for (const ckpt of checkpoints) {
        const state = verifyCheckpointRef(store, ckpt);
        if (state !== 'verified') {
          throw new Error(`Finalist ${id} checkpoint is ${state}: ${ckpt.path}`);
        }
      }
      return { run_id: id, source_digest: run.provenance.source_digest, seed: run.spec.seed ?? null,
        parameters: run.spec.parameters ?? {},
        checkpoints };
    });
    study.finalists = { version: 1, frozen_at: now(), protocol_epoch: epoch, runs };
    store.put('studies', study);
    store.event('study.finalists_frozen', studyId, study.finalists);
    return study.finalists;
  });
}
