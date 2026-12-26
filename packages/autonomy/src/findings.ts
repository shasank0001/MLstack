import { evaluationRole, resolveEvidenceProvenance } from '@mlstack/contracts';
import { compareObjectiveGroups } from '@mlstack/evaluate';
import { finalPrimaryMetric, resolveStudyBaselineAndPromotedGroups, verifiedSearchRun,
  type PromotionGateResult, type Run, type Store } from '@mlstack/engine';
import { loadExperimentResult } from './analysis.js';

export function researchContext(store: Store, studyId: string, runs: Run[]) {
  const study = store.study(studyId);
  const epoch = study.protocol_epoch ?? 1;
  const observations = [];
  const open = [];
  for (const run of runs.slice().reverse()) {
    if ((run.protocol_epoch ?? 1) !== epoch || evaluationRole(run.spec) !== 'validation' || run.kind !== 'managed') continue;
    const hypothesis = run.annotations?.hypothesis;
    const ref = { run_id: run.id, protocol_epoch: epoch,
      hypothesis: (typeof hypothesis === 'string' ? hypothesis : run.spec.name).slice(0, 180) };
    const value = verifiedSearchRun(run) ? finalPrimaryMetric(store, run) : null;
    if (value == null) {
      if (open.length < 6) open.push({ ...ref, status: run.status, implementation: run.startup_check_report?.status ?? 'unconfirmed' });
    } else if (observations.length < 8) {
      observations.push({ ...ref, metric: run.spec.metric, value, seed: run.spec.seed ?? null,
        implementation: run.startup_check_report?.status ?? 'execution_only' });
    }
    if (open.length === 6 && observations.length === 8) break;
  }
  return { objective: study.config?.objective ?? null, observations, open_questions: open };
}

// Manual, non-CI decisions may compare against imported validation evidence.
// Preserve the recorded warning and sample without qualifying it for search.
export function replayBaseline(run: Run, decision: PromotionGateResult | null): boolean {
  return verifiedSearchRun(run) || !!(decision?.warning_codes.includes('mixed_provenance') &&
    decision.baseline_run_ids.includes(run.id) && run.kind === 'imported' &&
    resolveEvidenceProvenance(run) !== 'reported' && evaluationRole(run.spec) === 'validation' &&
    run.status === 'completed' && run.ingestion === 'complete');
}

export function latestDecision(store: Store, studyId: string) {
  const epoch = store.study(studyId).protocol_epoch ?? 1;
  const event = store.events({ aggregate_id: studyId, type: 'study.comparison_decided', limit: 1 })[0];
  const record = event?.payload as { version: number; protocol_epoch: number; gate: PromotionGateResult } | undefined;
  return record?.version === 1 && record.protocol_epoch === epoch ? record.gate : null;
}

/** Rebuild from immutable run evidence, never infer a rejected treatment from the best score. */
export function studyEvidence(store: Store, studyId: string) {
  const study = store.study(studyId);
  const epoch = study.protocol_epoch ?? 1;
  const groups = resolveStudyBaselineAndPromotedGroups(store, studyId);
  const decision = latestDecision(store, studyId);
  const baseline = decision?.baseline_run_ids ?? groups.baselineRunIds;
  const treatment = decision?.candidate_run_ids ?? groups.promotedRunIds;
  const excluded: { run_id: string; reason: string }[] = [];
  const members = (ids: string[], candidate: boolean) => ids.flatMap(id => {
    try {
      const r = store.run(id);
      if ((candidate && r.study_id !== studyId) || (r.protocol_epoch ?? 1) !== epoch || !(candidate ? verifiedSearchRun(r) : replayBaseline(r, decision)) ||
          finalPrimaryMetric(store, r) == null) {
        excluded.push({ run_id: id, reason: [r.status, r.ingestion, evaluationRole(r.spec), resolveEvidenceProvenance(r),
          r.startup_check_report?.status, 'epoch ' + (r.protocol_epoch ?? 1)].filter(Boolean).join(', ') });
        return [];
      }
      return [r];
    } catch {
      excluded.push({ run_id: id, reason: 'unreadable evidence' });
      return [];
    }
  });
  const bases = members(baseline, false);
  const candidates = members(treatment, true);
  const caveats = [...(decision?.reasons ?? []), ...(decision?.warnings ?? [])];
  let comparison = null;
  if (bases.length && candidates.length && !excluded.length) {
    try {
      comparison = compareObjectiveGroups(bases.map(r => loadExperimentResult(store, r)),
        candidates.map(r => loadExperimentResult(store, r)), study.config?.objective);
      caveats.push(...comparison.warnings, ...comparison.reasons);
      if (comparison.ci_omitted_reason) caveats.push(comparison.ci_omitted_reason);
    } catch (error) { caveats.push((error as Error).message); }
  }
  if (excluded.length) caveats.push('Incomplete groups. No estimate computed on a subset.');
  const runs = store.runsForStudy(studyId).filter(r => (r.protocol_epoch ?? 1) === epoch);
  const costs = [...new Map([...runs, ...bases].map(r => [r.id, r])).values()].map(r => {
    const job = store.jobFor(r.id);
    const elapsed = job?.started_at && job.finished_at ? (Date.parse(job.finished_at) - Date.parse(job.started_at)) / 1000 : null;
    const split = evaluationRole(r.spec);
    return { run_id: r.id, parent_run_id: r.parent_run_id ?? null, seed: r.spec.seed ?? null, split, provenance: resolveEvidenceProvenance(r),
      final_evaluation: r.final_evaluation ?? null,
      role: split !== 'validation' ? (r.final_evaluation ? 'final' : 'historical_holdout') : r.kind === 'imported' ? 'external' :
        r.spec.purpose === 'confirmation' ? 'confirmation' : r.spec.job_kind === 'eval' ? 'evaluation' : 'search',
      wall_time_sec: r.summary_metrics?.wall_time_sec ?? r.diagnostics?.wall_time_sec ?? elapsed,
      cap_sec: r.kind === 'managed' ? r.spec.timeout_seconds : null };
  });
  return { version: 1, protocol_epoch: epoch, objective: study.config?.objective ?? null,
    original_baseline_run_ids: groups.baselineRunIds, winner_run_ids: groups.promotedRunIds,
    decision: decision ? decision.eligible ? decision.promotion_kind : 'rejected' : null,
    baseline_run_ids: baseline, treatment_run_ids: treatment, excluded, costs, comparison,
    caveats: [...new Set(caveats)], reserved_confirmations: study.config?.reserved_confirmations ?? 0,
    finalists: study.finalists ?? null };
}
