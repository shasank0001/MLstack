import { evaluationRole, resolveEvidenceProvenance, resolveJobKind, type CheckpointRef } from '@mlstack/contracts';
import { assertDispatchLease } from './controller-lease.js';
import { metricPoints } from './core.js';
import { evidenceState, verifyCheckpointRef } from './evidence.js';
import { now, type Store } from './store.js';
import type { Run } from './types.js';

export interface FreezeFinalistsOptions {
  /** Optional explicit checkpoint SHA-256 disambiguation per run ID when multiple distinct hashes share the highest step. */
  checkpointSha256ByRunId?: Record<string, string>;
}

export function verifiedSearchRun(run: Run, studyStartupCheckEnabled = false): boolean {
  return run.kind === 'managed' && !['reported', 'imported'].includes(resolveEvidenceProvenance(run)) &&
    evaluationRole(run.spec) === 'validation' && run.status === 'completed' && run.ingestion === 'complete' &&
    (!(run.spec.startup_check?.enabled || run.startup_check_report || studyStartupCheckEnabled) || run.startup_check_report?.status === 'verified');
}

function selectFinalistCheckpoint(
  store: Store,
  run: Run,
  explicitSha256?: string,
): CheckpointRef[] {
  const all = [...(run.checkpoints ?? [])];
  const explicit = explicitSha256?.trim().toLowerCase();
  if (all.length === 0) {
    if (explicit) {
      throw new Error(`Finalist ${run.id} has no checkpoints matching disambiguation hash ${explicit}`);
    }
    return [];
  }
  const maxStep = all.reduce((max, ckpt) => Math.max(max, ckpt.step), -Infinity);
  const atMaxStep = all.filter(ckpt => ckpt.step === maxStep);
  let selected: CheckpointRef;
  if (explicit) {
    const matches = atMaxStep
      .filter(ckpt => ckpt.sha256.toLowerCase() === explicit)
      .sort((a, b) => a.path.localeCompare(b.path));
    if (matches.length === 0) {
      throw new Error(
        `Finalist ${run.id} checkpoint disambiguation hash ${explicit} not found at highest step ${maxStep}`,
      );
    }
    selected = matches[0]!;
  } else {
    const distinctHashes = [...new Set(atMaxStep.map(ckpt => ckpt.sha256.toLowerCase()))].sort();
    if (distinctHashes.length > 1) {
      throw new Error(
        `Finalist ${run.id} has ambiguous same-step checkpoints at step ${maxStep} (${distinctHashes.length} distinct hashes: ${distinctHashes.map(h => h.slice(0, 12)).join(', ')}); disambiguate before freezing`,
      );
    }
    selected = [...atMaxStep].sort((a, b) => a.path.localeCompare(b.path))[0]!;
  }
  if (selected.run_id !== run.id) {
    throw new Error(`Finalist ${run.id} checkpoint belongs to another run (${selected.run_id})`);
  }
  const state = verifyCheckpointRef(store, selected);
  if (state !== 'verified') {
    throw new Error(`Finalist ${run.id} checkpoint is ${state}: ${selected.path}`);
  }
  return [selected];
}

/** Final labels stay with an external evaluator. The project receives aggregate evidence only. */
export function freezeFinalists(store: Store, studyId: string, ids: string[], options?: FreezeFinalistsOptions) {
  return store.transaction(() => {
    const study = store.study(studyId);
    assertDispatchLease(store, studyId);
    if (study.status !== 'completed' || store.activeRunsForStudy(studyId).length ||
        store.runsForStudy(studyId).some(r => store.jobFor(r.id)?.status === 'unreconciled'))
      throw new Error('Complete the study and reconcile workers before freezing finalists.');
    if (study.finalists) throw new Error('Finalists already frozen');
    if (!ids.length || new Set(ids).size !== ids.length) throw new Error('Specify distinct finalist run IDs');
    const epoch = study.protocol_epoch ?? 1;
    const studyStartupCheckEnabled = Boolean(study.config?.startup_check?.enabled);
    const runs = ids.map(id => {
      const run = store.run(id);
      if (run.study_id !== study.id || !verifiedSearchRun(run, studyStartupCheckEnabled) || resolveJobKind(run.spec) === 'eval' ||
          !run.provenance?.source_digest || (run.protocol_epoch ?? 1) !== epoch)
        throw new Error('Finalists require verified current-epoch validation training results');
      if (!run.metrics_evidence || evidenceState(store, run.metrics_evidence) !== 'verified') {
        throw new Error(`Finalist ${id} requires verified metric evidence`);
      }
      let primaryPoints: Array<{ step: number; value: number }>;
      try {
        primaryPoints = metricPoints(store, run)
          .filter(p => p.name === run.spec.metric)
          .sort((a, b) => a.step - b.step);
      } catch (error) {
        throw new Error(
          `Finalist ${id} requires verified metric evidence: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const finalPrimary = primaryPoints.at(-1)?.value;
      if (
        primaryPoints.length === 0 ||
        primaryPoints.some(p => typeof p.value !== 'number' || !Number.isFinite(p.value)) ||
        typeof finalPrimary !== 'number' ||
        !Number.isFinite(finalPrimary)
      ) {
        throw new Error(`Finalist ${id} requires a finite primary metric (${run.spec.metric}) in verified metric evidence`);
      }
      const checkpoints = selectFinalistCheckpoint(store, run, options?.checkpointSha256ByRunId?.[id]);
      return {
        run_id: id,
        source_digest: run.provenance.source_digest,
        seed: run.spec.seed ?? null,
        parameters: run.spec.parameters ?? {},
        checkpoints,
      };
    });
    study.finalists = { version: 1, frozen_at: now(), protocol_epoch: epoch, runs };
    store.put('studies', study);
    store.event('study.finalists_frozen', studyId, study.finalists);
    return study.finalists;
  });
}
