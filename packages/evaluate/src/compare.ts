import {
  externalImportToRunRecord,
  inferSplitRole,
  resolveEvidenceProvenance,
  validateExternalExperimentImport,
  type ComparabilityTier,
  type Comparison,
  type MetricPoint,
} from '@mlstack/contracts';
import type {
  AggregationPoint,
  BootstrapCI,
  ExperimentResult,
  RunTreeNode,
  StatisticalComparison,
  TieBreakerDiff,
} from './types.js';

/** Deterministic Mulberry32 PRNG for reproducible bootstrap CIs and permutation tests. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function aggregateMetric(
  points: MetricPoint[],
  metric: string,
  direction: 'maximize' | 'minimize',
  point: AggregationPoint,
): number | null {
  const series = points.filter(p => p.name === metric).sort((a, b) => a.step - b.step);
  if (series.length === 0) return null;
  if (point === 'final') return series.at(-1)!.value;
  if (point === 'mean') return series.reduce((sum, p) => sum + p.value, 0) / series.length;
  return series.reduce(
    (best, p) => (direction === 'maximize' ? Math.max(best, p.value) : Math.min(best, p.value)),
    series[0]!.value,
  );
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** RLiable-style pairwise Probability of Improvement: P(candidate beats baseline), ties count as 0.5. */
export function probabilityOfImprovement(
  baseline: number[],
  candidate: number[],
  direction: 'maximize' | 'minimize',
): number | null {
  if (baseline.length === 0 || candidate.length === 0) return null;
  let wins = 0;
  const total = baseline.length * candidate.length;
  for (const b of baseline) {
    for (const c of candidate) {
      if (Math.abs(c - b) <= 1e-12) wins += 0.5;
      else if (direction === 'maximize' ? c > b : c < b) wins += 1;
    }
  }
  return Math.round((wins / total) * 1e6) / 1e6;
}

/** Non-parametric two-sided paired sign-flip permutation test (exact for n <= 12, seeded Monte Carlo for n > 12). */
export function pairedPermutationPValue(
  baseline: number[],
  candidate: number[],
  rngSeed: number,
  resamples = 2000,
): number | null {
  const n = baseline.length;
  if (n < 2 || candidate.length !== n) return null;
  const diffs = baseline.map((b, i) => candidate[i]! - b);
  const obs = Math.abs(mean(diffs));
  if (obs <= 1e-12) return 1;
  if (n <= 12) {
    const total = 1 << n;
    let extreme = 0;
    for (let mask = 0; mask < total; mask++) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += ((mask >> i) & 1) ? diffs[i]! : -diffs[i]!;
      if (Math.abs(sum / n) >= obs - 1e-12) extreme += 1;
    }
    return Math.round((extreme / total) * 1e6) / 1e6;
  }
  const rand = mulberry32(rngSeed ^ 0x9E3779B9);
  let extreme = 0;
  for (let b = 0; b < resamples; b++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += rand() < 0.5 ? diffs[i]! : -diffs[i]!;
    if (Math.abs(sum / n) >= obs - 1e-12) extreme += 1;
  }
  return Math.round(((extreme + 1) / (resamples + 1)) * 1e6) / 1e6;
}

export function bootstrapDeltaCI(
  baseline: number[],
  candidate: number[],
  paired: boolean,
  rngSeed: number,
  resamples = 2000,
): BootstrapCI {
  const rand = mulberry32(rngSeed);
  const deltas: number[] = [];
  for (let b = 0; b < resamples; b++) {
    if (paired) {
      let sum = 0;
      for (let i = 0; i < baseline.length; i++) {
        const idx = Math.floor(rand() * baseline.length);
        sum += candidate[idx]! - baseline[idx]!;
      }
      deltas.push(sum / baseline.length);
    } else {
      let sumA = 0;
      for (let i = 0; i < baseline.length; i++) sumA += baseline[Math.floor(rand() * baseline.length)]!;
      let sumB = 0;
      for (let i = 0; i < candidate.length; i++) sumB += candidate[Math.floor(rand() * candidate.length)]!;
      deltas.push(sumB / candidate.length - sumA / baseline.length);
    }
  }
  deltas.sort((a, b) => a - b);
  const lower = deltas[Math.floor(0.025 * resamples)]!;
  const upper = deltas[Math.min(resamples - 1, Math.floor(0.975 * resamples))]!;
  return { lower, upper, level: 0.95, resamples };
}

/**
 * Pure pairwise comparability and final-metric comparison on two supplied `ExperimentResult`s.
 * Mirrors `comparisonFacts` without requiring a SQLite `Store` or filesystem access.
 */
export function compareRunPair(
  leftResult: ExperimentResult,
  rightResult: ExperimentResult,
): Omit<Comparison, 'id' | 'created_at'> {
  const left = leftResult.run;
  const right = rightResult.run;
  if (left.id === right.id) throw new Error('Select two different runs');

  const reasons: string[] = [];
  let mismatch = false;
  let missing = false;

  for (const field of ['dataset', 'split', 'evaluation'] as const) {
    const a = left.spec.protocol[field];
    const b = right.spec.protocol[field];
    if (!a || !b) {
      missing = true;
      reasons.push(`Unknown ${field} identity`);
    } else if (a !== b) {
      mismatch = true;
      reasons.push(`Different ${field}: ${a} / ${b}`);
    }
  }

  const leftEpoch = left.protocol_epoch ?? 1;
  const rightEpoch = right.protocol_epoch ?? 1;
  if (leftEpoch !== rightEpoch) {
    mismatch = true;
    reasons.push(`Different protocol_epoch: ${leftEpoch} / ${rightEpoch}`);
  }

  if (left.spec.split_digest && right.spec.split_digest && left.spec.split_digest !== right.spec.split_digest) {
    mismatch = true;
    reasons.push(`Different split_digest: ${left.spec.split_digest} / ${right.spec.split_digest}`);
  }

  if (left.spec.metric !== right.spec.metric || left.spec.direction !== right.spec.direction) {
    mismatch = true;
    reasons.push('Different primary metric or optimization direction');
  }

  const warnings: string[] = [];
  const leftProv = resolveEvidenceProvenance(left);
  const rightProv = resolveEvidenceProvenance(right);
  const reportedIds = [left, right].filter(r => resolveEvidenceProvenance(r) === 'reported').map(r => r.id);
  const importedIds = [left, right].filter(r => resolveEvidenceProvenance(r) === 'imported').map(r => r.id);
  if (reportedIds.length > 0) {
    warnings.push(`Unverified reported evidence included (${reportedIds.join(', ')}); claims are not Engine-verified`);
  }
  if (importedIds.length > 0) {
    warnings.push(`External imported evidence included (${importedIds.join(', ')}); verify provenance before promotion`);
  }
  if (leftProv !== rightProv) {
    warnings.push(`Mixed evidence provenance: ${leftProv} / ${rightProv}`);
  }
  if (Boolean(left.spec.split_digest) !== Boolean(right.spec.split_digest)) {
    warnings.push('Partial split_digest coverage: only one run declares split_digest');
  }
  const leftRole = inferSplitRole(left.spec.protocol.split, left.spec.split_role);
  const rightRole = inferSplitRole(right.spec.protocol.split, right.spec.split_role);
  if (leftRole !== rightRole) {
    warnings.push(`Holdout/split_role mismatch: ${leftRole} / ${rightRole}`);
  }
  let seedMismatch = false;
  if (left.spec.seed !== undefined && right.spec.seed !== undefined && left.spec.seed !== right.spec.seed) {
    seedMismatch = true;
    warnings.push(`Different seeds: ${left.spec.seed} / ${right.spec.seed}`);
  } else if ((left.spec.seed !== undefined) !== (right.spec.seed !== undefined)) {
    seedMismatch = true;
    warnings.push(`Seed mismatch: only one run declares a seed (${left.spec.seed ?? 'none'} / ${right.spec.seed ?? 'none'})`);
  }

  const pair = [leftResult, rightResult] as const;
  const values = pair.map(item => {
    const run = item.run;
    let points: MetricPoint[] = [];
    if (item.metrics_error) {
      reasons.push(`Metric evidence unreadable for ${run.id}: ${item.metrics_error}`);
    } else if (run.ingestion === 'complete') {
      points = (item.metrics ?? [])
        .filter(p => p.name === run.spec.metric)
        .sort((a, b) => b.step - a.step);
    }
    const point = points[0];
    if (!point) {
      missing = true;
      reasons.push(`Primary metric unavailable for ${run.id}`);
    }
    if (run.status !== 'completed') {
      missing = true;
      reasons.push(`${run.id} execution is ${run.status}`);
    }
    return { run_id: run.id, metric: run.spec.metric, value: point?.value ?? null, step: point?.step ?? null };
  });

  const leftStep = values[0]?.step ?? null;
  const rightStep = values[1]?.step ?? null;
  const budgetDiffers = leftStep !== null && rightStep !== null && leftStep !== rightStep;
  if (budgetDiffers) {
    warnings.push(`Different evaluation step/budget: ${leftStep} / ${rightStep}`);
  }

  const compatibility = mismatch ? 'not_directly_comparable' : missing ? 'insufficient_information' : 'comparable';
  const comparabilityTier: ComparabilityTier = compatibility !== 'comparable'
    ? 'unmatched'
    : budgetDiffers
      ? 'label_matched_budget_differs'
      : seedMismatch
        ? 'label_matched_unpaired'
        : 'strict_matched';
  const a = values[0]?.value;
  const b = values[1]?.value;
  const delta = left.spec.metric === right.spec.metric &&
    left.spec.direction === right.spec.direction &&
    typeof a === 'number' &&
    typeof b === 'number'
    ? b - a
    : null;

  let interpretation = 'Evidence does not support a direct improvement claim.';
  if (compatibility === 'comparable' && delta !== null) {
    const better = left.spec.direction === 'maximize' ? delta > 0 : delta < 0;
    interpretation = delta === 0
      ? 'The selected final metric values are equal.'
      : `The second run has a ${better ? 'better' : 'worse'} final observed metric. This alone does not establish repeatability or statistical significance.`;
  }

  return {
    run_ids: [left.id, right.id],
    metric: left.spec.metric,
    compatibility,
    comparability_tier: comparabilityTier,
    warnings,
    reasons,
    values,
    delta,
    interpretation,
  };
}

/**
 * Pure deterministic statistical comparison of baseline vs candidate `ExperimentResult` groups:
 * - Refuses cross-epoch comparisons (throws an Error).
 * - Reports n, paired/unpaired, fixed rng_seed, declared aggregation_point.
 * - Omits bootstrap CI when n < 5.
 * - Uses supplied `tieBreakerDiff` (or falls back to single-digest candidate's `tie_breaker_diff`/`diff_stats`).
 */
export function compareExperimentGroups(
  baselineResults: ExperimentResult[],
  candidateResults: ExperimentResult[],
  options: {
    aggregation?: AggregationPoint;
    rngSeed?: number;
    tieBreakerDiff?: TieBreakerDiff | null;
  } = {},
): StatisticalComparison {
  if (!baselineResults.length || !candidateResults.length) {
    throw new Error('Both baseline and candidate run IDs are required');
  }
  const baselineIds = baselineResults.map(r => r.run.id);
  const candidateIds = candidateResults.map(r => r.run.id);
  const uniqueBase = new Set(baselineIds);
  const uniqueCand = new Set(candidateIds);
  if (uniqueBase.size !== baselineIds.length || uniqueCand.size !== candidateIds.length) {
    throw new Error('Duplicate run IDs are not allowed within baseline or candidate groups');
  }
  for (const id of uniqueBase) {
    if (uniqueCand.has(id)) throw new Error(`Run ${id} cannot appear in both baseline and candidate groups`);
  }

  const allResults = [...baselineResults, ...candidateResults];
  const allRuns = allResults.map(r => r.run);

  // Hard refusal on cross-epoch comparisons.
  const epochs = [...new Set(allRuns.map(r => r.protocol_epoch ?? 1))];
  if (epochs.length > 1) {
    throw new Error(`Refusing cross-epoch comparison: runs span protocol_epoch values [${epochs.join(', ')}]`);
  }
  const protocolEpoch = epochs[0]!;

  const aggregation: AggregationPoint = options.aggregation ?? 'final';
  const rngSeed = options.rngSeed ?? 20261210;
  const firstResult = baselineResults[0]!;
  const first = firstResult.run;
  const reasons: string[] = [];
  let mismatch = false;
  let missing = false;

  // Validate protocol/metric consistency across ALL runs (catching non-null conflicts even when first has null).
  for (const field of ['dataset', 'split', 'evaluation'] as const) {
    const nonNull = new Set(allRuns.map(r => r.spec.protocol[field]).filter((v): v is string => !!v));
    if (nonNull.size > 1) {
      mismatch = true;
      reasons.push(`Different ${field}: ${[...nonNull].join(' / ')}`);
    }
    if (allRuns.some(r => !r.spec.protocol[field])) {
      missing = true;
      reasons.push(`Unknown ${field} identity`);
    }
  }
  const warnings: string[] = [];
  const reportedIds = allRuns.filter(r => resolveEvidenceProvenance(r) === 'reported').map(r => r.id);
  const importedIds = allRuns.filter(r => resolveEvidenceProvenance(r) === 'imported').map(r => r.id);
  if (reportedIds.length > 0) {
    warnings.push(`Unverified reported evidence included (${reportedIds.join(', ')}); claims are not Engine-verified`);
  }
  if (importedIds.length > 0) {
    warnings.push(`External imported evidence included (${importedIds.join(', ')}); verify provenance before promotion`);
  }
  const provSet = new Set(allRuns.map(r => resolveEvidenceProvenance(r)));
  if (provSet.size > 1) {
    warnings.push(`Mixed evidence provenance: ${[...provSet].join(' / ')}`);
  }
  const splitDigests = new Set(allRuns.map(r => r.spec.split_digest).filter((v): v is string => !!v));
  if (splitDigests.size > 1) {
    mismatch = true;
    reasons.push(`Different split_digest: ${[...splitDigests].join(' / ')}`);
  } else if (splitDigests.size === 1 && allRuns.some(r => !r.spec.split_digest)) {
    warnings.push('Partial split_digest coverage: some runs omit split_digest');
  }
  const splitRoles = new Set(allRuns.map(r => inferSplitRole(r.spec.protocol.split, r.spec.split_role)));
  if (splitRoles.size > 1) {
    warnings.push(`Holdout/split_role mismatch: ${[...splitRoles].join(' / ')}`);
  }

  const metricsSet = new Set(allRuns.map(r => `${r.spec.metric}::${r.spec.direction}`));
  if (metricsSet.size > 1) {
    mismatch = true;
    reasons.push('Different primary metric or optimization direction');
  }
  for (const result of allResults.slice(1)) {
    const facts = compareRunPair(firstResult, result);
    if (facts.compatibility === 'not_directly_comparable') {
      mismatch = true;
      reasons.push(...facts.reasons);
    } else if (facts.compatibility === 'insufficient_information') {
      missing = true;
      reasons.push(...facts.reasons);
    }
  }

  const observedSteps = new Set<number>();
  const extract = (items: ExperimentResult[]) => items.map(item => {
    const run = item.run;
    let pts: MetricPoint[] = [];
    if (run.ingestion === 'complete') {
      if (item.metrics_error) {
        missing = true;
        reasons.push(`Metric evidence unreadable for ${run.id}: ${item.metrics_error}`);
      } else {
        pts = item.metrics ?? [];
      }
    }
    const primarySeries = pts.filter(p => p.name === run.spec.metric).sort((a, b) => a.step - b.step);
    const finalStep = primarySeries.at(-1)?.step ?? null;
    if (finalStep !== null) observedSteps.add(finalStep);
    const value = aggregateMetric(pts, run.spec.metric, run.spec.direction, aggregation);
    if (value === null) {
      missing = true;
      reasons.push(`Primary metric unavailable for ${run.id}`);
    }
    if (run.status !== 'completed') {
      missing = true;
      reasons.push(`${run.id} status is ${run.status}`);
    }
    return { run_id: run.id, seed: run.spec.seed ?? null, value };
  });

  const rawBase = extract(baselineResults);
  const rawCand = extract(candidateResults);
  const validBase = rawBase.filter((x): x is { run_id: string; seed: number | null; value: number } => x.value !== null);
  const validCand = rawCand.filter((x): x is { run_id: string; seed: number | null; value: number } => x.value !== null);

  const budgetDiffers = observedSteps.size > 1;
  if (budgetDiffers) {
    warnings.push(`Different evaluation step/budget across runs: ${[...observedSteps].sort((a, b) => a - b).join(' vs ')}`);
  }

  // Detect whether groups are paired by identical seed sets.
  let paired = false;
  let baseOrdered = validBase;
  let candOrdered = validCand;
  if (
    validBase.length === validCand.length &&
    validBase.length > 0 &&
    validBase.every(x => x.seed !== null) &&
    validCand.every(x => x.seed !== null)
  ) {
    const baseSeeds = validBase.map(x => x.seed!).sort((a, b) => a - b);
    const candSeeds = validCand.map(x => x.seed!).sort((a, b) => a - b);
    if (baseSeeds.every((s, i) => s === candSeeds[i]) && new Set(baseSeeds).size === baseSeeds.length) {
      paired = true;
      baseOrdered = [...validBase].sort((a, b) => a.seed! - b.seed!);
      candOrdered = [...validCand].sort((a, b) => a.seed! - b.seed!);
    }
  }
  if (!paired && validBase.length > 0 && validCand.length > 0) {
    const anyMissingSeed = validBase.some(x => x.seed === null) || validCand.some(x => x.seed === null);
    if (anyMissingSeed) {
      warnings.push('Unpaired comparison: one or more runs omit seed declarations');
    } else {
      warnings.push('Unpaired comparison: baseline and candidate seed sets do not match');
    }
  }

  const nBaseline = baseOrdered.length;
  const nCandidate = candOrdered.length;
  const n = Math.min(nBaseline, nCandidate);
  const anyDeclaredSeed = validBase.some(x => x.seed !== null) || validCand.some(x => x.seed !== null);
  const unpairedWithSeedsOrMulti = !paired && (nBaseline > 1 || nCandidate > 1 || anyDeclaredSeed);
  const compatibility = mismatch ? 'not_directly_comparable' : missing ? 'insufficient_information' : 'comparable';
  const comparabilityTier: ComparabilityTier = compatibility !== 'comparable'
    ? 'unmatched'
    : budgetDiffers
      ? 'label_matched_budget_differs'
      : unpairedWithSeedsOrMulti
        ? 'label_matched_unpaired'
        : 'strict_matched';

  const baselineMean = nBaseline > 0 ? mean(baseOrdered.map(x => x.value)) : null;
  const candidateMean = nCandidate > 0 ? mean(candOrdered.map(x => x.value)) : null;
  const delta = baselineMean !== null && candidateMean !== null && compatibility !== 'not_directly_comparable'
    ? candidateMean - baselineMean
    : null;
  const probImprove = compatibility !== 'not_directly_comparable' && nBaseline > 0 && nCandidate > 0
    ? probabilityOfImprovement(baseOrdered.map(x => x.value), candOrdered.map(x => x.value), first.spec.direction)
    : null;
  const permPValue = compatibility !== 'not_directly_comparable' && paired && n >= 2
    ? pairedPermutationPValue(baseOrdered.map(x => x.value), candOrdered.map(x => x.value), rngSeed)
    : null;
  const minAchievablePermP = compatibility !== 'not_directly_comparable' && paired && n >= 2
    ? (n <= 12 ? Math.round((2 / (1 << n)) * 1e6) / 1e6 : Math.round((1 / 2001) * 1e6) / 1e6)
    : null;
  if (minAchievablePermP !== null && minAchievablePermP >= 0.05) {
    warnings.push(
      `Exact two-sided paired permutation test at n=${n} has minimum achievable p=${minAchievablePermP} (>= 0.05); n >= 6 is required for exact p < 0.05`,
    );
  }

  let bootstrapCi: StatisticalComparison['bootstrap_ci'] = null;
  let ciOmittedReason: string | null = null;
  if (compatibility === 'not_directly_comparable') {
    ciOmittedReason = 'runs are not directly comparable';
  } else if (n < 5) {
    ciOmittedReason = `omitted when n < 5 (observed n=${n})`;
  } else {
    bootstrapCi = bootstrapDeltaCI(
      baseOrdered.map(x => x.value),
      candOrdered.map(x => x.value),
      paired,
      rngSeed,
    );
  }

  let tieBreakerDiff: TieBreakerDiff | null = null;
  if (options.tieBreakerDiff !== undefined) {
    tieBreakerDiff = options.tieBreakerDiff;
  } else {
    let tieBreakerTarget: ExperimentResult | null = null;
    if (candidateResults.length === 1) {
      tieBreakerTarget = candidateResults[0]!;
    } else if (candidateResults.length > 1) {
      const digests = new Set(
        candidateResults.map(r => r.run.provenance?.source_digest).filter((d): d is string => !!d),
      );
      if (digests.size === 1) tieBreakerTarget = candidateResults[0]!;
    }
    if (tieBreakerTarget) {
      if (tieBreakerTarget.tie_breaker_diff !== undefined) {
        tieBreakerDiff = tieBreakerTarget.tie_breaker_diff;
      } else if (tieBreakerTarget.run.diff_stats) {
        tieBreakerDiff = {
          run_id: tieBreakerTarget.run.id,
          parent_run_id: tieBreakerTarget.run.parent_run_id ?? null,
          lines_added: tieBreakerTarget.run.diff_stats.lines_added,
          lines_removed: tieBreakerTarget.run.diff_stats.lines_removed,
          files_changed: tieBreakerTarget.run.diff_stats.files_changed,
          mutable_paths_only: false,
        };
      }
    }
  }

  return {
    compatibility,
    comparability_tier: comparabilityTier,
    warnings: [...new Set(warnings)],
    reasons: [...new Set(reasons)],
    metric: first.spec.metric,
    direction: first.spec.direction,
    protocol_epoch: protocolEpoch,
    aggregation_point: aggregation,
    paired,
    n_baseline: nBaseline,
    n_candidate: nCandidate,
    n,
    rng_seed: rngSeed,
    baseline_values: baseOrdered,
    candidate_values: candOrdered,
    baseline_mean: baselineMean,
    candidate_mean: candidateMean,
    delta,
    probability_of_improvement: probImprove,
    paired_permutation_p_value: permPValue,
    min_achievable_permutation_p_value: minAchievablePermP,
    bootstrap_ci: bootstrapCi,
    ci_omitted_reason: ciOmittedReason,
    tie_breaker_diff: tieBreakerDiff,
  };
}

/**
 * Validate an external/historical experiment JSON payload and convert it into a
 * portable `ExperimentResult` for standalone `@mlstack/evaluate` analysis.
 */
export function validateExternalExperimentResult(
  input: unknown,
  options: { runId: string; studyId: string; createdAt?: string; defaultProtocolEpoch?: number },
): ExperimentResult {
  const validated = validateExternalExperimentImport(input);
  const { run, metrics } = externalImportToRunRecord(validated, options);
  return { run, metrics };
}

/** Resolve a run's final primary metric from summary_metrics or supplied metric points. */
export function resolveFinalPrimaryMetric(result: ExperimentResult): number | null {
  const { run } = result;
  if (run.ingestion !== 'complete') return null;
  if (run.summary_metrics && run.summary_metrics.primary_final !== undefined) {
    return run.summary_metrics.primary_final;
  }
  if (result.metrics_error || !result.metrics) return null;
  return aggregateMetric(result.metrics, run.spec.metric, run.spec.direction, 'final');
}

/** Build a hierarchical run lineage tree from supplied `ExperimentResult`s without a SQLite `Store`. */
export function buildRunTreeFromResults(results: ExperimentResult[]): RunTreeNode[] {
  const valueMap = new Map<string, number | null>();
  for (const item of results) {
    valueMap.set(item.run.id, resolveFinalPrimaryMetric(item));
  }

  const runById = new Map(results.map(r => [r.run.id, r.run]));
  const nodeMap = new Map<string, RunTreeNode>();
  for (const item of results) {
    const run = item.run;
    const val = valueMap.get(run.id) ?? null;
    const parent = run.parent_run_id ? runById.get(run.parent_run_id) : undefined;
    const sameBasis = parent &&
      (parent.protocol_epoch ?? 1) === (run.protocol_epoch ?? 1) &&
      parent.spec.metric === run.spec.metric &&
      parent.spec.direction === run.spec.direction;
    const parentVal = sameBasis ? (valueMap.get(parent.id) ?? null) : null;
    const worktreeBranch = item.worktree_branch
      ?? (run as { worktree_branch?: string | null }).worktree_branch
      ?? null;
    nodeMap.set(run.id, {
      id: run.id,
      name: run.spec.name,
      study_id: run.study_id,
      parent_run_id: run.parent_run_id ?? null,
      status: run.status,
      protocol_epoch: run.protocol_epoch ?? 1,
      metric: run.spec.metric,
      final_value: val,
      delta_vs_parent: val !== null && parentVal !== null ? val - parentVal : null,
      worktree_branch: worktreeBranch,
      diff_stats: run.diff_stats ?? null,
      diagnostics_summary: run.diagnostics ? {
        flags: run.diagnostics.flags,
        wall_time_sec: run.diagnostics.wall_time_sec,
        peak_vram_mib: run.diagnostics.peak_vram_mib,
        steps_per_sec: run.diagnostics.steps_per_sec,
        loss_slope_overall: run.diagnostics.loss_slope_overall,
        train_val_gap: run.diagnostics.train_val_gap,
      } : null,
      children: [],
    });
  }

  const roots: RunTreeNode[] = [];
  for (const node of nodeMap.values()) {
    if (node.parent_run_id && nodeMap.has(node.parent_run_id)) {
      nodeMap.get(node.parent_run_id)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}
