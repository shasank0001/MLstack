import {
  checkTreatmentGroupConsistency,
  evaluationRole,
  groupRunsByTreatment,
  resolveEvidenceProvenance,
  resolveJobKind,
  resolveSeedReplicates,
  splitConfirmationCohort,
  treatmentKeyForRun,
  type PromotionKind,
  type PromotionReadiness,
  type PromotionWarningCode,
  type TreatmentIdentityContext,
  type TreatmentRetryPolicy,
} from '@mlstack/contracts';
import { compareObjectiveGroups, objectiveResult } from './objective.js';
import { compareExperimentGroups } from './compare.js';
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

function addWarning(
  warnings: string[],
  warningCodes: PromotionWarningCode[],
  code: PromotionWarningCode,
  message: string,
): void {
  if (!warningCodes.includes(code)) warningCodes.push(code);
  if (!warnings.includes(message)) warnings.push(message);
}

/**
 * Extract the final primary metric strictly from verified/readable metric points,
 * never trusting a cached `summary_metrics` value when evidence is unreadable or absent.
 */
function readableFinalPrimaryMetric(item: ExperimentResult): number | null {
  const { run } = item;
  if (run.ingestion !== 'complete') return null;
  if (item.metrics_error) return null;
  const pts = (item.metrics ?? [])
    .filter(p => p.name === run.spec.metric)
    .sort((a, b) => a.step - b.step);
  if (pts.length === 0) return null;
  if (pts.some(p => typeof p.value !== 'number' || !Number.isFinite(p.value))) return null;
  return pts.at(-1)!.value;
}

function withReadablePrimarySummary(item: ExperimentResult, primary: number): ExperimentResult {
  return {
    ...item,
    run: {
      ...item.run,
      summary_metrics: {
        primary_final: primary,
        primary_best: item.run.summary_metrics?.primary_best ?? primary,
        wall_time_sec: item.run.summary_metrics?.wall_time_sec ?? null,
      },
    },
  };
}

function checkStartupVerification(
  run: ExperimentResult['run'],
  reasons: string[],
  studyStartupCheckEnabled?: boolean,
): void {
  const status = run.startup_check_report?.status;
  if (
    (run.spec.startup_check?.enabled || run.startup_check_report || studyStartupCheckEnabled) &&
    status !== 'verified'
  ) {
    reasons.push(`Unverified implementation: ${run.id}${status ? ` (${status})` : ''}`);
  }
}

/**
 * Pure promotion-eligibility evaluation operating on supplied `ExperimentResult`s
 * (and optional pre-computed comparison summary) without SQLite or Git access.
 *
 * Enforces hard factual-integrity invariants (Engine-verified provenance, matching
 * protocol epoch/source digest, paired seeds + CI when `promote_require_ci=true`,
 * and an explicit baseline for competitive promotion) while surfacing structured
 * caveats (`warnings`, `warning_codes`, `readiness`) for agent-guided trade-off
 * judgment and human `apply` review.
 */
export function evaluatePromotionEligibility(
  input: PromotionEligibilityInput,
  treatmentContext?: TreatmentIdentityContext,
): PromotionGateResult {
  const { study } = input;
  const currentEpoch = study.protocol_epoch ?? 1;
  const requiredSeeds = Math.max(1, study.promote_after_seeds ?? 1);
  const uniqueCandidates = dedupeResults(input.candidates);
  const uniqueCandIds = uniqueCandidates.map(c => c.run.id);
  const reasons: string[] = [];
  const warnings: string[] = [];
  const warningCodes: PromotionWarningCode[] = [];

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
    const prov = resolveEvidenceProvenance(run);
    if (run.kind === 'imported' || prov === 'reported' || prov === 'imported') {
      reasons.push(
        `Run ${run.id} has evidence_provenance=${prov} and cannot be promoted without Engine-verified execution or reproduction`,
      );
    }
    if (resolveJobKind(run.spec) === 'eval') {
      reasons.push(`Run ${run.id} is a standalone eval job (job_kind=eval) and cannot be promoted as a training candidate`);
    }
  }

  if (uniqueCandidates.length > 1 || requiredSeeds > 1) {
    const treatmentCheck = checkTreatmentGroupConsistency(
      uniqueCandidates.map(c => c.run),
      treatmentContext,
    );
    if (!treatmentCheck.consistent) {
      reasons.push(...treatmentCheck.reasons);
    }
  }

  const candSeedResolution = resolveSeedReplicates(
    uniqueCandidates.map(c => c.run),
    'reject',
  );
  if (!candSeedResolution.ok) {
    reasons.push(...candSeedResolution.reasons);
  }
  if (requiredSeeds > 1 && candSeedResolution.unseeded_runs.length > 0) {
    reasons.push(
      `Multi-seed confirmation requires declared seeds on all candidate runs (missing seed on ${candSeedResolution.unseeded_runs.map(r => r.id).join(', ')})`,
    );
  }

  const seeds = uniqueCandidates.map(c => c.run.spec.seed).filter((s): s is number => typeof s === 'number');
  const distinctSeeds = new Set(seeds);
  if (requiredSeeds > 1 && distinctSeeds.size < requiredSeeds) {
    reasons.push(`Multi-seed confirmation requires ${requiredSeeds} distinct seeds (observed ${distinctSeeds.size})`);
  }

  const uniqueBaseline = dedupeResults(input.baseline ?? []);
  if (uniqueBaseline.length > 1) {
    const baseSeedResolution = resolveSeedReplicates(
      uniqueBaseline.map(b => b.run),
      'reject',
    );
    if (!baseSeedResolution.ok) {
      reasons.push(...baseSeedResolution.reasons.map(r => `Baseline: ${r}`));
    }
    const managedBaseline = uniqueBaseline.filter(b => b.run.kind !== 'imported');
    if (managedBaseline.length > 0) {
      const baseTreatment = checkTreatmentGroupConsistency(
        managedBaseline.map(b => b.run),
        treatmentContext,
      );
      if (!baseTreatment.consistent) {
        reasons.push(...baseTreatment.reasons.map(r => `Baseline: ${r}`));
      }
    }
  }
  const all = [...uniqueCandidates, ...uniqueBaseline];
  const readablePrimaryById = new Map<string, number | null>();
  const studyStartupCheckEnabled = Boolean(study.startup_check_enabled);
  for (const item of all) {
    const r = item.run;
    if (evaluationRole(r.spec) !== 'validation') reasons.push('Protected split cannot influence promotion: ' + r.id);
    checkStartupVerification(r, reasons, studyStartupCheckEnabled);
    if (item.metrics_error) {
      reasons.push(`Metric evidence unreadable for ${r.id}: ${item.metrics_error}`);
    }
    const readablePrimary = readableFinalPrimaryMetric(item);
    readablePrimaryById.set(r.id, readablePrimary);
    if (study.objective) {
      if (r.spec.metric !== study.metric || r.spec.direction !== study.direction) reasons.push('Objective metric mismatch: ' + r.id);
      if (!item.metrics_error) {
        if (readablePrimary === null) {
          reasons.push(`Primary metric unavailable for ${r.id}`);
        } else {
          try { objectiveResult(withReadablePrimarySummary(item, readablePrimary), study.objective); } catch (error) { reasons.push((error as Error).message); }
        }
      }
    }
  }
  if (input.strict_auto && !study.allow_budget_mismatch && new Set(all.map(x => x.run.spec.timeout_seconds)).size > 1)
    reasons.push('Unattended promotion requires matched timeout budgets');
  const baseIds = uniqueBaseline.map(b => b.run.id);
  const configuredBaselineIds = study.baseline_run_ids?.length
    ? [...new Set(study.baseline_run_ids)]
    : (study.root_run_id ? [study.root_run_id] : []);
  const studyHasConfiguredBaseline = configuredBaselineIds.length > 0;
  const isBaselineEstablishment =
    uniqueBaseline.length === 0 &&
    !input.comparison &&
    Boolean(input.allow_baseline_establishment) &&
    !studyHasConfiguredBaseline;
  const promotionKind: PromotionKind = isBaselineEstablishment
    ? 'baseline_establishment'
    : 'competitive_promotion';

  let delta: number | null = null;
  if (isBaselineEstablishment) {
    for (const item of uniqueCandidates) {
      if (!item.metrics_error && (readablePrimaryById.get(item.run.id) ?? null) === null) {
        const msg = `Primary metric unavailable for ${item.run.id}`;
        if (!reasons.includes(msg)) reasons.push(msg);
      }
    }
    addWarning(
      warnings,
      warningCodes,
      'baseline_establishment',
      'Initial baseline establishment: no prior current-epoch baseline existed, so no competitive delta or statistical CI was computed',
    );
  } else if (uniqueBaseline.length === 0) {
    reasons.push(
      studyHasConfiguredBaseline
        ? 'Configured study baseline record(s) are missing or unreadable; cannot verify competitive promotion'
        : 'Competitive promotion requires at least one current-epoch baseline run (establish or adopt a baseline first)',
    );
  } else {
    // R4: Validate baseline run provenance & integrity (never allow unverified baselines to drive unattended or CI-required decisions).
    for (const baseItem of uniqueBaseline) {
      const bRun = baseItem.run;
      const bProv = bRun.kind === 'imported' && resolveEvidenceProvenance(bRun) === 'reproduced' ? 'imported' : resolveEvidenceProvenance(bRun);
      if (bProv === 'reported' || bProv === 'imported') {
        if (input.strict_auto || study.promote_require_ci || bProv === 'reported') {
          reasons.push(
            `Baseline run ${bRun.id} has unverified evidence_provenance=${bProv} and cannot anchor promotion without Engine-verified execution or reproduction`,
          );
        } else {
          addWarning(
            warnings,
            warningCodes,
            'mixed_provenance',
            `Baseline run ${bRun.id} has external evidence_provenance=${bProv}; reproduce under Engine for strict verification`,
          );
        }
      }
    }
  }

  if (!isBaselineEstablishment && uniqueBaseline.length > 0 && reasons.length === 0) {
    try {
      const cmp = study.objective
        ? compareObjectiveGroups(
            uniqueBaseline.map(b => withReadablePrimarySummary(b, readablePrimaryById.get(b.run.id)!)),
            uniqueCandidates.map(c => withReadablePrimarySummary(c, readablePrimaryById.get(c.run.id)!)),
            study.objective,
          )
        : input.comparison ?? compareExperimentGroups(uniqueBaseline, uniqueCandidates, input.compareOptions);
      const maxObservableN = Math.min(uniqueBaseline.length, uniqueCandidates.length);
      if (cmp.compatibility !== 'comparable') {
        reasons.push(`Not directly comparable to baseline: ${cmp.reasons.join('; ')}`);
      } else if (cmp.delta === null) {
        reasons.push('Unable to compute metric delta against baseline');
      } else if (cmp.n > maxObservableN) {
        reasons.push(
          `Supplied comparison n=${cmp.n} exceeds supplied evidence count (min(baseline=${uniqueBaseline.length}, candidate=${uniqueCandidates.length})=${maxObservableN})`,
        );
      } else {
        delta = cmp.delta;
        const improved = cmp.direction === 'maximize' ? cmp.delta > 0 : cmp.delta < 0;
        if (!improved) {
          reasons.push(`Candidate mean (${cmp.candidate_mean}) did not improve over baseline mean (${cmp.baseline_mean})`);
        } else {
          if (cmp.comparability_tier === 'label_matched_budget_differs') {
            const budgetWarn =
              cmp.warnings?.find(w => /step\/budget/i.test(w)) ??
              'Evaluation step/budget differs between baseline and candidate (label_matched_budget_differs)';
            if (input.strict_auto && !study.allow_budget_mismatch) {
              reasons.push(
                `${budgetWarn}; unattended auto_promote requires matched compute budgets unless allow_budget_mismatch=true`,
              );
            } else {
              addWarning(warnings, warningCodes, 'budget_mismatch', budgetWarn);
            }
          } else if (input.strict_auto && !study.allow_budget_mismatch && cmp.comparability_tier !== 'strict_matched') {
            reasons.push(
              `Unattended auto_promote requires confirmed strict_matched comparability (observed comparability_tier=${String(cmp.comparability_tier ?? 'unknown')})`,
            );
          }

          if (study.promote_require_ci) {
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
            if (cmp.paired !== true) {
              reasons.push(
                `Paired baseline and candidate seeds are required when promote_require_ci=true (observed paired=${String(cmp.paired ?? 'unknown')})`,
              );
            }
          } else {
            if (cmp.paired === false) {
              addWarning(
                warnings,
                warningCodes,
                'unpaired_seeds',
                'Baseline and candidate seeds are unpaired; confirm with matched seeds for stronger inference',
              );
            }
            if (cmp.n < 5) {
              addWarning(
                warnings,
                warningCodes,
                'low_n_no_ci',
                `Comparison has n=${cmp.n} replicate(s) (< 5); bootstrap 95% CI is unavailable`,
              );
            }
          }

          if (
            cmp.min_achievable_permutation_p_value !== null &&
            cmp.min_achievable_permutation_p_value !== undefined &&
            cmp.min_achievable_permutation_p_value >= 0.05
          ) {
            addWarning(
              warnings,
              warningCodes,
              'low_n_exact_p_floor',
              `Exact two-sided paired permutation test at n=${cmp.n} has minimum achievable p=${cmp.min_achievable_permutation_p_value} (>= 0.05); n >= 6 is needed for exact p < 0.05`,
            );
          }
          for (const w of cmp.warnings ?? []) {
            if (/Partial split_digest/i.test(w)) addWarning(warnings, warningCodes, 'partial_split_digest', w);
            else if (/Holdout\/split_role mismatch/i.test(w)) addWarning(warnings, warningCodes, 'split_role_mismatch', w);
            else if (/Mixed evidence provenance/i.test(w)) addWarning(warnings, warningCodes, 'mixed_provenance', w);
          }
        }
      }
    } catch (error) {
      reasons.push(error instanceof Error ? error.message : String(error));
    }
  }

  const eligible = reasons.length === 0;
  const readiness: PromotionReadiness = !eligible
    ? 'blocked_integrity_failure'
    : warningCodes.length > 0
      ? 'ready_with_warnings'
      : 'strict_ready';
  return {
    eligible,
    promotion_kind: promotionKind,
    readiness,
    reasons,
    warnings,
    warning_codes: warningCodes,
    required_seeds: requiredSeeds,
    observed_distinct_seeds: distinctSeeds.size,
    candidate_run_ids: uniqueCandIds,
    baseline_run_ids: baseIds,
    promoted_run_id: eligible ? uniqueCandIds[0]! : null,
    delta,
  };
}

/**
 * Pure discovery of current-epoch, unpromoted treatment groups that satisfy
 * `evaluatePromotionEligibility` against the study's baseline, sorted best-first.
 */
export function findPromotableCandidateGroups(
  study: PromotionStudyPolicy,
  results: ExperimentResult[],
  options: {
    compareOptions?: { aggregation?: AggregationPoint; rngSeed?: number };
    allow_baseline_establishment?: boolean;
    strict_auto?: boolean;
    treatment_context?: TreatmentIdentityContext;
    retry_policy?: TreatmentRetryPolicy;
  } = {},
): PromotableCandidateGroup[] {
  const currentEpoch = study.protocol_epoch ?? 1;
  const baselineIdList = study.baseline_run_ids?.length
    ? [...new Set(study.baseline_run_ids)]
    : (study.root_run_id ? [study.root_run_id] : []);
  const baselineSet = new Set(baselineIdList);
  const resultById = new Map(results.map(r => [r.run.id, r]));
  const baselineResults: ExperimentResult[] = [];
  let hasMissingBaselineRecord = false;
  let allConfiguredArePriorEpoch = baselineIdList.length > 0;
  for (const id of baselineIdList) {
    const found = resultById.get(id);
    if (!found) {
      hasMissingBaselineRecord = true;
      allConfiguredArePriorEpoch = false;
      continue;
    }
    if ((found.run.protocol_epoch ?? 1) === currentEpoch) {
      baselineResults.push(found);
      allConfiguredArePriorEpoch = false;
    }
  }
  if (hasMissingBaselineRecord) return [];
  // R3: Only clear configured baseline when every configured baseline is confirmed to be from an earlier epoch.
  // Missing/unreadable baseline records stay configured so evaluatePromotionEligibility fails closed.
  const effectivePolicy: PromotionStudyPolicy =
    baselineResults.length === 0 && !hasMissingBaselineRecord && allConfiguredArePriorEpoch
      ? { ...study, root_run_id: null, baseline_run_ids: null }
      : study;

  const epochResults = results.filter(
    item => item.run.study_id === study.id && (item.run.protocol_epoch ?? 1) === currentEpoch,
  );
  const eligibleRuns = epochResults.filter(item => {
    const r = item.run;
    const prov = resolveEvidenceProvenance(r);
    return (
      evaluationRole(r.spec) === 'validation' &&
      r.kind !== 'imported' &&
      r.status === 'completed' &&
      r.ingestion === 'complete' &&
      prov !== 'reported' &&
      prov !== 'imported' &&
      resolveJobKind(r.spec) !== 'eval' &&
      !!r.provenance?.source_digest &&
      (!study.metric || r.spec.metric === study.metric) &&
      (!study.direction || r.spec.direction === study.direction)
    );
  });

  const compute = study.objective?.kind === 'compute_at_quality';
  const scoredByRunId = new Map<string, { item: ExperimentResult; val: number }>();
  for (const item of eligibleRuns) {
    const readablePrimary = readableFinalPrimaryMetric(item);
    if (readablePrimary === null) continue;
    const val = compute
      ? (item.run.summary_metrics?.wall_time_sec ?? item.run.diagnostics?.wall_time_sec ?? null)
      : readablePrimary;
    if (val == null || !Number.isFinite(val) || (compute && val <= 0)) continue;
    scoredByRunId.set(item.run.id, { item, val });
  }

  const baselineTreatmentIds = new Set(
    baselineResults
      .map(b => treatmentKeyForRun(b.run, options.treatment_context))
      .filter((k): k is string => k !== null),
  );
  const retryPolicy = options.retry_policy ?? 'reject';
  const grouped = groupRunsByTreatment(
    epochResults.map(item => item.run),
    options.treatment_context,
  );

  const candidates: PromotableCandidateGroup[] = [];
  for (const group of grouped.groups) {
    if (group.runs.some(r => baselineSet.has(r.id)) || baselineTreatmentIds.has(group.treatment_key)) {
      continue;
    }
    const { confirmation, nonConfirmation } = splitConfirmationCohort(group.runs);
    const cohortRuns = confirmation.length > 0 ? confirmation : nonConfirmation;
    const eligibleCohortRuns = cohortRuns.filter(r => scoredByRunId.has(r.id));
    if (eligibleCohortRuns.length === 0) continue;
    const resolved = resolveSeedReplicates(eligibleCohortRuns, retryPolicy);
    if (!resolved.ok || resolved.selected.length === 0) continue;
    const entries = resolved.selected
      .map(r => scoredByRunId.get(r.id))
      .filter((e): e is { item: ExperimentResult; val: number } => e !== undefined);
    if (entries.length === 0) continue;
    const direction = compute ? 'minimize' : entries[0]!.item.run.spec.direction;
    const metric = compute ? 'wall_time_sec' : entries[0]!.item.run.spec.metric;
    const sorted = [...entries].sort((a, b) => (direction === 'maximize' ? b.val - a.val : a.val - b.val));
    const groupResults = sorted.map(e => e.item);
    const gate = evaluatePromotionEligibility(
      {
        study: effectivePolicy,
        candidates: groupResults,
        baseline: baselineResults,
        compareOptions: options.compareOptions,
        allow_baseline_establishment: options.allow_baseline_establishment,
        strict_auto: options.strict_auto,
      },
      options.treatment_context,
    );
    if (!gate.eligible || !gate.promoted_run_id) continue;
    const meanValue = sorted.reduce((acc, e) => acc + e.val, 0) / sorted.length;
    candidates.push({
      source_digest: group.source_digest,
      run_ids: groupResults.map(r => r.run.id),
      representative_run_id: sorted[0]!.item.run.id,
      representative_name: sorted[0]!.item.run.spec.name,
      metric,
      direction,
      mean_value: Math.round(meanValue * 1e6) / 1e6,
      delta: gate.delta,
      observed_distinct_seeds: gate.observed_distinct_seeds,
      required_seeds: gate.required_seeds,
      promotion_kind: gate.promotion_kind,
      readiness: gate.readiness,
      warnings: gate.warnings,
      warning_codes: gate.warning_codes,
    });
  }

  candidates.sort((a, b) => (a.direction === 'maximize' ? b.mean_value - a.mean_value : a.mean_value - b.mean_value));
  return candidates;
}
