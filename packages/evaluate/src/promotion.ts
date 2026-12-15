import { resolveEvidenceProvenance, resolveJobKind } from '@mlstack/contracts';
import { compareExperimentGroups, resolveFinalPrimaryMetric } from './compare.js';
import type {
  AggregationPoint,
  ExperimentResult,
  PromotableCandidateGroup,
  PromotionEligibilityInput,
  PromotionGateResult,
  PromotionStudyPolicy,
} from './types.js';

function dedupeResults(items: ExperimentResult[]): ExperimentResult[] {
  const seen = new Set<string>();
  const unique: ExperimentResult[] = [];
  for (const item of items) {
    if (seen.has(item.run.id)) continue;
    seen.add(item.run.id);
    unique.push(item);
  }
  return unique;
}

/**
 * Pure promotion-eligibility evaluation operating on supplied `ExperimentResult`s
 * (and optional pre-computed comparison summary) without SQLite or Git access.
 *
 * When `promote_require_ci=true`, fails closed whenever `n < 5` (bootstrap CI
 * unavailable) or the 95% CI includes 0.
 */
export function evaluatePromotionEligibility(input: PromotionEligibilityInput): PromotionGateResult {
  const { study } = input;
  const currentEpoch = study.protocol_epoch ?? 1;
  const requiredSeeds = Math.max(1, study.promote_after_seeds ?? 1);
  const uniqueCandidates = dedupeResults(input.candidates);
  const uniqueCandIds = uniqueCandidates.map(c => c.run.id);
  const reasons: string[] = [];

  if (uniqueCandidates.length === 0) {
    throw new Error('At least one candidate run ID is required for promotion');
  }

  for (const item of uniqueCandidates) {
    const run = item.run;
    if (run.study_id !== study.id) reasons.push(`Run ${run.id} does not belong to study ${study.id}`);
    if (run.status !== 'completed') reasons.push(`Run ${run.id} is not completed (${run.status})`);
    if (run.ingestion !== 'complete') reasons.push(`Run ${run.id} metrics are not ingested (${run.ingestion})`);
    if ((run.protocol_epoch ?? 1) !== currentEpoch) {
      reasons.push(`Run ${run.id} protocol_epoch (${run.protocol_epoch ?? 1}) does not match current study epoch (${currentEpoch})`);
    }
    if (resolveEvidenceProvenance(run) === 'reported') {
      reasons.push(`Run ${run.id} has evidence_provenance=reported and cannot be promoted without Engine-verified execution or reproduction`);
    }
    if (resolveJobKind(run.spec) === 'eval') {
      reasons.push(`Run ${run.id} is a standalone eval job (job_kind=eval) and cannot be promoted as a training candidate`);
    }
  }

  if (uniqueCandidates.length > 1) {
    if (uniqueCandidates.some(c => !c.run.provenance?.source_digest)) {
      reasons.push('All candidate runs require non-null source_digest for multi-seed confirmation');
    } else {
      const sourceDigests = new Set(uniqueCandidates.map(c => c.run.provenance!.source_digest));
      if (sourceDigests.size > 1) {
        reasons.push('Candidate runs have different source_digest values; multi-seed confirmation requires identical code/config');
      }
    }
  }

  const seeds = uniqueCandidates.map(c => c.run.spec.seed).filter((s): s is number => typeof s === 'number');
  const distinctSeeds = new Set(seeds);
  if (requiredSeeds > 1 && distinctSeeds.size < requiredSeeds) {
    reasons.push(`Multi-seed confirmation requires ${requiredSeeds} distinct seeds (observed ${distinctSeeds.size})`);
  }

  const uniqueBaseline = dedupeResults(input.baseline ?? []);
  const baseIds = uniqueBaseline.map(b => b.run.id);

  let delta: number | null = null;
  if (reasons.length === 0 && (input.comparison || uniqueBaseline.length > 0)) {
    try {
      const cmp = input.comparison ?? compareExperimentGroups(uniqueBaseline, uniqueCandidates, input.compareOptions);
      if (cmp.compatibility !== 'comparable') {
        reasons.push(`Not directly comparable to baseline: ${cmp.reasons.join('; ')}`);
      } else if (cmp.delta === null) {
        reasons.push('Unable to compute metric delta against baseline');
      } else {
        delta = cmp.delta;
        const improved = cmp.direction === 'maximize' ? cmp.delta > 0 : cmp.delta < 0;
        if (!improved) {
          reasons.push(`Candidate mean (${cmp.candidate_mean}) did not improve over baseline mean (${cmp.baseline_mean})`);
        } else if (study.promote_require_ci) {
          if (cmp.n < 5) {
            reasons.push(`Bootstrap 95% CI requires n >= 5 (observed n=${cmp.n}) while promote_require_ci=true`);
          } else if (!cmp.bootstrap_ci) {
            reasons.push('Bootstrap 95% CI unavailable (no statistical comparator registered) while promote_require_ci=true');
          } else {
            const ciExcludesZero = cmp.direction === 'maximize'
              ? cmp.bootstrap_ci.lower > 0
              : cmp.bootstrap_ci.upper < 0;
            if (!ciExcludesZero) {
              reasons.push(`Bootstrap 95% CI [${cmp.bootstrap_ci.lower}, ${cmp.bootstrap_ci.upper}] includes 0 (promote_require_ci=true)`);
            }
          }
        }
      }
    } catch (error) {
      reasons.push(error instanceof Error ? error.message : String(error));
    }
  }

  const eligible = reasons.length === 0;
  return {
    eligible,
    reasons,
    required_seeds: requiredSeeds,
    observed_distinct_seeds: distinctSeeds.size,
    candidate_run_ids: uniqueCandIds,
    baseline_run_ids: baseIds,
    promoted_run_id: eligible ? uniqueCandIds[0]! : null,
    delta,
  };
}

/**
 * Pure discovery of current-epoch, unpromoted `source_digest` groups that satisfy
 * `evaluatePromotionEligibility` against the study's baseline, sorted best-first.
 */
export function findPromotableCandidateGroups(
  study: PromotionStudyPolicy,
  results: ExperimentResult[],
  options: { compareOptions?: { aggregation?: AggregationPoint; rngSeed?: number } } = {},
): PromotableCandidateGroup[] {
  const currentEpoch = study.protocol_epoch ?? 1;
  const baselineIdList = study.baseline_run_ids?.length
    ? [...new Set(study.baseline_run_ids)]
    : (study.root_run_id ? [study.root_run_id] : []);
  const baselineSet = new Set(baselineIdList);
  const resultById = new Map(results.map(r => [r.run.id, r]));
  const baselineResults = baselineIdList
    .map(id => resultById.get(id))
    .filter((r): r is ExperimentResult => !!r && (r.run.protocol_epoch ?? 1) === currentEpoch);

  const eligibleRuns = results.filter(item => {
    const r = item.run;
    return (
      r.study_id === study.id &&
      r.status === 'completed' &&
      r.ingestion === 'complete' &&
      resolveJobKind(r.spec) !== 'eval' &&
      (r.protocol_epoch ?? 1) === currentEpoch &&
      !!r.provenance?.source_digest &&
      (!study.metric || r.spec.metric === study.metric) &&
      (!study.direction || r.spec.direction === study.direction)
    );
  });

  const byDigest = new Map<string, { item: ExperimentResult; val: number }[]>();
  for (const item of eligibleRuns) {
    const val = resolveFinalPrimaryMetric(item);
    if (val === null) continue;
    const digest = item.run.provenance!.source_digest;
    const bucket = byDigest.get(digest) ?? [];
    bucket.push({ item, val });
    byDigest.set(digest, bucket);
  }

  const candidates: PromotableCandidateGroup[] = [];
  for (const [digest, entries] of byDigest.entries()) {
    if (entries.some(e => baselineSet.has(e.item.run.id))) continue;
    const direction = entries[0]!.item.run.spec.direction;
    const metric = entries[0]!.item.run.spec.metric;
    const sorted = [...entries].sort((a, b) => (direction === 'maximize' ? b.val - a.val : a.val - b.val));
    const groupResults = sorted.map(e => e.item);
    const gate = evaluatePromotionEligibility({
      study,
      candidates: groupResults,
      baseline: baselineResults,
      compareOptions: options.compareOptions,
    });
    if (!gate.eligible || !gate.promoted_run_id) continue;
    const meanValue = sorted.reduce((acc, e) => acc + e.val, 0) / sorted.length;
    candidates.push({
      source_digest: digest,
      run_ids: groupResults.map(r => r.run.id),
      representative_run_id: sorted[0]!.item.run.id,
      representative_name: sorted[0]!.item.run.spec.name,
      metric,
      direction,
      mean_value: Math.round(meanValue * 1e6) / 1e6,
      delta: gate.delta,
      observed_distinct_seeds: gate.observed_distinct_seeds,
      required_seeds: gate.required_seeds,
    });
  }

  candidates.sort((a, b) => (a.direction === 'maximize' ? b.mean_value - a.mean_value : a.mean_value - b.mean_value));
  return candidates;
}
