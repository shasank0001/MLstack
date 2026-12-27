import { evaluationRole } from '@mlstack/contracts';
import { studyEvidence } from './findings.js';
import { createHash } from 'node:crypto';
import { resolveEvidenceProvenance, resolveJobKind, type MetricPoint } from '@mlstack/contracts';
import {
  evaluateStudyReadiness,
  finalPrimaryMetric,
  metricPoints,
  readLiveMetrics,
  resolveStudyBaselineAndPromotedGroups,
  Store,
  studyBudgetUsage,
  type Job,
  type Run,
} from '@mlstack/engine';
import {
  buildReportData,
  type AggregationPoint,
  type ExperimentResult,
  type ReportData,
  type ReportEvalPeek,
  type ReportPromotionRecord,
  type StatisticalComparison,
} from '@mlstack/evaluate';
import { compareRunsStatistical } from './analysis.js';
import { buildDecisionReportPreview, type DecisionReportRunSummary } from './decision-report.js';
import { buildStudyStatePacket } from './packet.js';

export const REPORT_EVIDENCE_SECTIONS = [
  'summary',
  'comparisons',
  'training_curves',
  'compute',
  'caveats',
  'lineage',
  'runs',
  'reproducibility',
] as const;

export type ReportEvidenceSection = (typeof REPORT_EVIDENCE_SECTIONS)[number];

export const DEFAULT_REPORT_EVIDENCE_SECTIONS: readonly ReportEvidenceSection[] = [
  'summary',
  'comparisons',
  'training_curves',
  'compute',
  'caveats',
];

export type ReportRunRole = 'baseline' | 'promoted' | 'confirm' | 'trial' | 'eval';

export interface AssembleStudyReportOptions {
  /** Include live metrics from active runs (used by Daemon/Workbench and live MCP queries). */
  includeLiveMetrics?: boolean;
}

export interface StructuredReportEvidenceOptions {
  sections?: readonly ReportEvidenceSection[];
  maxPoints?: number;
  maxRuns?: number;
  maxCurveRuns?: number;
  baselineRunIds?: readonly string[];
  candidateRunIds?: readonly string[];
  aggregation?: AggregationPoint;
  metric?: string;
  includeLiveMetrics?: boolean;
  /** Optional text sanitizer (e.g. log/browser redaction) applied to untrusted patch preview. */
  sanitizeText?: (text: string) => string;
}

export interface EnrichedComparisonValue {
  run_id: string;
  name: string | null;
  seed: number | null;
  value: number;
}

export interface EnrichedStatisticalComparison extends Omit<StatisticalComparison, 'baseline_values' | 'candidate_values'> {
  baseline_values: EnrichedComparisonValue[];
  candidate_values: EnrichedComparisonValue[];
}

export interface ReportGroupStats {
  run_ids: string[];
  count: number;
  mean: number | null;
  sample_sd: number | null;
  min: number | null;
  max: number | null;
  representative_run: {
    id: string;
    name: string;
    seed: number | null;
    value: number | null;
  } | null;
}

export interface ReportCurveSeries {
  run_id: string;
  name: string;
  seed: number | null;
  role: ReportRunRole;
  status: string;
  metric: string;
  available_metrics: string[];
  total_points: number;
  truncated: boolean;
  points: Array<{ step: number; value: number }>;
}

export interface ReportRoleComputeStats {
  role: ReportRunRole;
  runs_count: number;
  completed_count: number;
  mean_value: number | null;
  sample_sd: number | null;
  mean_wall_time_sec: number | null;
  total_wall_time_sec: number;
  peak_vram_mib: number | null;
  mean_gpu_util_pct: number | null;
}

export interface ReportEnrichedRunRow {
  id: string;
  name: string;
  seed: number | null;
  role: ReportRunRole;
  parent_run_id: string | null;
  protocol_epoch: number;
  status: string;
  value: number | null;
  delta_vs_parent: number | null;
  wall_time_sec: number | null;
  peak_vram_mib: number | null;
  mean_gpu_util_pct: number | null;
  source_digest: string | null;
  evidence_provenance: string;
  diff_stats: Run['diff_stats'] | null;
  flags: string[];
  sandbox_mode: string | null;
  network_isolated: boolean | null;
  mlflow_status: string | null;
  capture_status: string | null;
  ingestion_status: string | null;
  is_root: boolean;
  is_pareto: boolean;
}

export interface StructuredReportEvidence {
  evidence: ReturnType<typeof studyEvidence>;
  schema_version: 1;
  study_id: string;
  generated_at: string;
  evidence_digest: string;
  sections_included: ReportEvidenceSection[];
  summary?: {
    study: ReportData['study'];
    metric: string;
    direction: 'maximize' | 'minimize';
    best_value: number | null;
    runs_total: number;
    status_counts: Record<string, number>;
    baseline_group: ReportGroupStats | null;
    promoted_or_best_group: ReportGroupStats | null;
    recommended_run: (DecisionReportRunSummary & { delta_vs_baseline: number | null }) | null;
    budget_used: {
      runs_used: number;
      max_runs: number | null;
      total_wall_time_sec: number;
      max_total_wall_time_sec: number | null;
    };
    readiness: {
      ready: boolean;
      status: string;
      issues: string[];
    };
    stagnation_count: number;
    promotions_count: number;
  };
  comparisons?: {
    primary: EnrichedStatisticalComparison | null;
    custom: EnrichedStatisticalComparison | null;
  };
  training_curves?: {
    max_points: number;
    metric_filter: string | null;
    series: ReportCurveSeries[];
  };
  compute?: {
    total_wall_time_sec: number;
    total_gpu_hours: number;
    mean_wall_time_sec: number | null;
    overall_peak_vram_mib: number | null;
    mean_gpu_util_pct: number | null;
    by_role: ReportRoleComputeStats[];
    integrity: {
      total_runs: number;
      completed_runs: number;
      sandboxed_runs: number;
      network_isolated_runs: number;
      mlflow_synced_runs: number;
      capture_complete_runs: number;
      ingestion_complete_runs: number;
    };
  };
  caveats?: {
    items: string[];
    eval_peeks: ReportEvalPeek[];
    eval_peeks_warning: string | null;
    validation_peek_count: number;
    holdout_peek_count: number;
    holdout_evaluated: boolean;
    exact_p_floor: number | null;
    representative_vs_group_note: string | null;
  };
  lineage?: {
    trajectory_points: ReportData['trajectory_points'];
    pareto_points: ReportData['pareto_points'];
    epochs: ReportData['epochs'];
    promotions: ReportPromotionRecord[];
  };
  runs?: {
    total: number;
    returned: number;
    truncated: boolean;
    rows: ReportEnrichedRunRow[];
  };
  reproducibility?: {
    immutable_digest: string | null;
    approval_digest: string | null;
    base_ref: string | null;
    command_template: string[] | null;
    eval_command_template: string[] | null;
    mutable_paths: string[];
    immutable_paths: string[];
    recommended_run_id: string | null;
    apply_command: string | null;
    diff_stats: { files_changed: number; lines_added: number; lines_removed: number } | null;
    patch_preview: {
      untrusted_output: true;
      text: string | null;
      truncated: boolean;
      bytes: number;
    };
  };
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function sampleStats(values: readonly number[]): {
  mean: number | null;
  sample_sd: number | null;
  min: number | null;
  max: number | null;
} {
  if (values.length === 0) return { mean: null, sample_sd: null, min: null, max: null };
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  let sd: number | null = null;
  if (values.length >= 2) {
    const sumSq = values.reduce((acc, v) => acc + (v - mean) ** 2, 0);
    sd = round6(Math.sqrt(sumSq / (values.length - 1)));
  }
  return {
    mean: round6(mean),
    sample_sd: sd,
    min: round6(Math.min(...values)),
    max: round6(Math.max(...values)),
  };
}

function downsamplePoints<T>(points: readonly T[], maxPoints: number): { points: T[]; truncated: boolean } {
  if (points.length <= maxPoints) return { points: [...points], truncated: false };
  if (maxPoints <= 2) return { points: [points[0]!, points[points.length - 1]!], truncated: true };
  const result: T[] = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    const idx = i === maxPoints - 1 ? points.length - 1 : Math.round(i * step);
    result.push(points[idx]!);
  }
  return { points: result, truncated: true };
}

/**
 * Single canonical report-data assembler shared by CLI (`mlctl study report`),
 * MCP (`mlstack_report_data`), and Daemon (`GET /api/studies/:id/report-data`).
 *
 * Ensures promotion history, budget usage, stagnation count, evaluation split peeks,
 * and optional live metrics are assembled identically across all hosts.
 */
export function assembleStudyReportData(
  store: Store,
  studyId: string,
  options: AssembleStudyReportOptions = {},
): ReportData {
  const study = store.study(studyId);
  const runs = store.runsForStudy(studyId).filter(r => evaluationRole(r.spec) === 'validation');
  const usage = studyBudgetUsage(store, studyId);
  let packet: ReturnType<typeof buildStudyStatePacket> | null = null;
  try {
    packet = buildStudyStatePacket(store, studyId);
  } catch {
    packet = null;
  }

  const results: ExperimentResult[] = runs.map((run: Run) => {
    const hasSummary = run.summary_metrics && run.summary_metrics.primary_final !== undefined;
    let metrics: MetricPoint[] | undefined;
    if (run.ingestion === 'complete') {
      if (!hasSummary) {
        try {
          metrics = metricPoints(store, run);
        } catch {
          metrics = [];
        }
      }
    } else if (options.includeLiveMetrics) {
      try {
        metrics = readLiveMetrics(store, run);
      } catch {
        metrics = [];
      }
    }
    return { run, ...(metrics !== undefined ? { metrics } : {}) };
  });

  const promotions: ReportPromotionRecord[] = store
    .events({ aggregate_id: studyId, type: 'study.candidate_promoted', limit: 50 })
    .map(e => {
      const p = (e.payload ?? {}) as Record<string, unknown>;
      return {
        promoted_run_id: typeof p.promoted_run_id === 'string' ? p.promoted_run_id : null,
        observed_distinct_seeds:
          typeof p.observed_distinct_seeds === 'number' ? p.observed_distinct_seeds : null,
        required_seeds: typeof p.required_seeds === 'number' ? p.required_seeds : null,
        delta: typeof p.delta === 'number' ? p.delta : null,
        created_at: e.created_at,
      };
    });

  return buildReportData({
    study,
    results,
    total_wall_time_sec: usage.total_wall_time_sec,
    best_run: packet?.best_run && study.config?.objective?.kind !== 'compute_at_quality' ? { metric: packet.best_run.metric, value: packet.best_run.value } : null,
    stagnation_count: packet?.search_guidance.stagnation_count ?? 0,
    eval_peeks: packet?.eval_peeks ?? [],
    eval_peeks_warning: packet?.search_guidance.eval_peeks_warning ?? null,
    promotions,
  });
}

function classifyRunRole(
  run: Run,
  baselineIds: ReadonlySet<string>,
  promotedIds: ReadonlySet<string>,
  recommendedIds: ReadonlySet<string>,
): ReportRunRole {
  if (resolveJobKind(run.spec) === 'eval') return 'eval';
  if (baselineIds.has(run.id)) return 'baseline';
  if (promotedIds.has(run.id)) return 'promoted';
  if (recommendedIds.has(run.id) && recommendedIds.size > 1) return 'confirm';
  return 'trial';
}

function enrichComparison(
  store: Store,
  cmp: StatisticalComparison | null,
): EnrichedStatisticalComparison | null {
  if (!cmp) return null;
  const resolveName = (runId: string): string | null => {
    try {
      return store.run(runId).spec.name;
    } catch {
      return null;
    }
  };
  return {
    ...cmp,
    baseline_values: cmp.baseline_values.map(v => ({
      run_id: v.run_id,
      name: resolveName(v.run_id),
      seed: v.seed,
      value: v.value,
    })),
    candidate_values: cmp.candidate_values.map(v => ({
      run_id: v.run_id,
      name: resolveName(v.run_id),
      seed: v.seed,
      value: v.value,
    })),
  };
}

function truncateUtf8Safe(input: string, maxBytes: number): { text: string; truncated: boolean; bytes: number } {
  const bytes = Buffer.byteLength(input, 'utf8');
  if (bytes <= maxBytes) return { text: input, truncated: false, bytes };
  let accBytes = 0;
  let endIdx = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (accBytes + chBytes > maxBytes) break;
    accBytes += chBytes;
    endIdx += ch.length;
  }
  return { text: input.slice(0, endIdx), truncated: true, bytes };
}

function buildGroupStats(
  store: Store,
  runIds: readonly string[],
  valueById: ReadonlyMap<string, number | null>,
  repId?: string | null,
): ReportGroupStats | null {
  const uniqueIds = [...new Set(runIds)].filter(Boolean);
  if (uniqueIds.length === 0) return null;
  const resolvedVals = new Map<string, number>();
  for (const id of uniqueIds) {
    try { if (evaluationRole(store.run(id).spec) !== 'validation') continue; } catch { continue; }
    const v = valueById.get(id);
    if (typeof v === 'number' && Number.isFinite(v)) {
      resolvedVals.set(id, v);
    } else {
      try {
        const r = store.run(id);
        const val = finalPrimaryMetric(store, r);
        if (typeof val === 'number' && Number.isFinite(val)) {
          resolvedVals.set(id, val);
        }
      } catch {
        /* ignore missing external run */
      }
    }
  }
  const vals = [...resolvedVals.values()];
  const stats = sampleStats(vals);
  const chosenRepId = repId && uniqueIds.includes(repId) ? repId : uniqueIds[0]!;
  let rep: ReportGroupStats['representative_run'] = null;
  try {
    const r = store.run(chosenRepId);
    const repVal = resolvedVals.get(r.id) ?? null;
    rep = {
      id: r.id,
      name: r.spec.name,
      seed: r.spec.seed ?? null,
      value: repVal !== null ? round6(repVal) : null,
    };
  } catch {
    rep = null;
  }
  return {
    run_ids: uniqueIds,
    count: uniqueIds.length,
    mean: stats.mean,
    sample_sd: stats.sample_sd,
    min: stats.min,
    max: stats.max,
    representative_run: rep,
  };
}

/**
 * Build bounded, structured, strictly read-only study report evidence with selectable sections.
 * Powers `mlstack_report_data` (MCP), standalone HTML5 exports (`report.ts`), and Desktop report views.
 */
export function buildStructuredReportEvidence(
  store: Store,
  studyId: string,
  options: StructuredReportEvidenceOptions = {},
): StructuredReportEvidence {
  const requestedSections =
    options.sections && options.sections.length > 0
      ? [...new Set(options.sections.filter(s => (REPORT_EVIDENCE_SECTIONS as readonly string[]).includes(s)))]
      : [...DEFAULT_REPORT_EVIDENCE_SECTIONS];
  const sectionSet = new Set<ReportEvidenceSection>(requestedSections);

  const maxPoints = Math.max(10, Math.min(500, Math.floor(options.maxPoints ?? 120)));
  const maxRuns = Math.max(1, Math.min(200, Math.floor(options.maxRuns ?? 60)));
  const maxCurveRuns = Math.max(1, Math.min(20, Math.floor(options.maxCurveRuns ?? 12)));

  const study = store.study(studyId);
  const runs = store.runsForStudy(studyId).filter(r => evaluationRole(r.spec) === 'validation');
  const reportData = assembleStudyReportData(store, studyId, {
    includeLiveMetrics: options.includeLiveMetrics ?? true,
  });

  let decisionPreview: ReturnType<typeof buildDecisionReportPreview> | null = null;
  try {
    decisionPreview = buildDecisionReportPreview(store, studyId);
  } catch {
    decisionPreview = null;
  }

  const groups = resolveStudyBaselineAndPromotedGroups(store, studyId);
  const baselineIdSet = new Set<string>(groups.baselineRunIds);
  const promotedIdSet = new Set<string>(groups.promotedRunIds);
  const recommendedIds = decisionPreview?.report.recommended_run?.run_ids ?? (
    decisionPreview?.report.recommended_run ? [decisionPreview.report.recommended_run.id] : []
  );
  const recommendedIdSet = new Set<string>(recommendedIds);

  const valueById = new Map<string, number | null>(reportData.rows.map(r => [r.id, r.value]));
  const rowById = new Map(reportData.rows.map(r => [r.id, r]));

  // Latest job per run (for telemetry, sandbox, and integrity provenance)
  const runIdSet = new Set(runs.map(r => r.id));
  const latestJobByRun = new Map<string, Job>();
  for (const job of store.list<Job>('jobs')) {
    if (!runIdSet.has(job.run_id)) continue;
    const prev = latestJobByRun.get(job.run_id);
    if (!prev || job.created_at >= prev.created_at) {
      latestJobByRun.set(job.run_id, job);
    }
  }

  const statusCounts: Record<string, number> = {};
  for (const r of runs) {
    statusCounts[r.status] = (statusCounts[r.status] ?? 0) + 1;
  }

  const enrichedRows: ReportEnrichedRunRow[] = runs.map(r => {
    const row = rowById.get(r.id);
    const job = latestJobByRun.get(r.id);
    return {
      id: r.id,
      name: r.spec.name,
      seed: r.spec.seed ?? null,
      role: classifyRunRole(r, baselineIdSet, promotedIdSet, recommendedIdSet),
      parent_run_id: r.parent_run_id ?? null,
      protocol_epoch: r.protocol_epoch ?? 1,
      status: r.status,
      value: row?.value ?? null,
      delta_vs_parent: row?.delta_vs_parent ?? null,
      wall_time_sec: job?.final_wall_time_sec ?? job?.telemetry?.wall_time_sec ?? row?.wall_time_sec ?? null,
      peak_vram_mib: job?.telemetry?.peak_vram_mib ?? row?.peak_vram_mib ?? null,
      mean_gpu_util_pct: job?.telemetry?.mean_gpu_util_pct ?? null,
      source_digest: r.provenance?.source_digest ?? null,
      evidence_provenance: resolveEvidenceProvenance(r),
      diff_stats: r.diff_stats ?? null,
      flags: row?.flags ?? [],
      sandbox_mode: job?.sandbox?.effective_mode ?? null,
      network_isolated: job?.sandbox?.network_isolated ?? null,
      mlflow_status:
        r.sink_status?.mlflow?.status ??
        (r.mlflow ? 'synced' : r.mlflow_error ? 'failed' : null),
      capture_status: r.capture
        ? (r.capture_error || r.capture.status === 'error' ? 'failed' : r.capture.status)
        : (r.capture_error ? 'failed' : null),
      ingestion_status: r.ingestion ?? null,
      is_root: r.id === study.root_run_id,
      is_pareto: row?.is_pareto ?? false,
    };
  });

  const evidence = decisionPreview?.report.evidence ?? studyEvidence(store, studyId);
  const digestSource = JSON.stringify({
    evidence,
    study_id: study.id,
    protocol_epoch: study.protocol_epoch ?? 1,
    metric: reportData.metric,
    baseline_run_ids: groups.baselineRunIds,
    promoted_run_ids: groups.promotedRunIds,
    runs: enrichedRows.map(r => [r.id, r.status, r.value, r.source_digest, r.capture_status, r.mlflow_status]),
    primary_delta: decisionPreview?.report.comparison?.delta ?? null,
    promotions: reportData.promotions.length,
    eval_peeks: reportData.eval_peeks.map(p => [p.dataset_version, p.split_role, p.peek_count]),
  });
  const evidenceDigest = createHash('sha256').update(digestSource).digest('hex');

  const output: StructuredReportEvidence = {
    evidence,
    schema_version: 1,
    study_id: study.id,
    generated_at: new Date().toISOString(),
    evidence_digest: evidenceDigest,
    sections_included: requestedSections,
  };

  if (sectionSet.has('summary')) {
    const usage = studyBudgetUsage(store, studyId);
    let readinessSummary = { ready: false, status: 'unknown', issues: [] as string[] };
    try {
      const readiness = evaluateStudyReadiness(store, studyId);
      readinessSummary = {
        ready: readiness.ready_for_auto_mode,
        status: readiness.readiness,
        issues: readiness.checks
          .filter(c => c.status === 'fail' || c.status === 'warn')
          .map(c => `${c.label}: ${c.message}`),
      };
    } catch {
      /* interactive studies may not have autonomous readiness */
    }

    const primary = decisionPreview?.report.comparison;
    const incomplete = evidence.decision === 'rejected' && !primary;
    if (primary && study.config?.objective?.kind === 'compute_at_quality') {
      for (const entry of [...primary.baseline_values, ...primary.candidate_values]) valueById.set(entry.run_id, entry.value);
    }
    const baseGroup = incomplete ? null : buildGroupStats(
      store,
      primary ? primary.baseline_values.map(v => v.run_id) : groups.baselineRunIds,
      valueById,
      study.adopted_baseline_run_id ?? study.root_run_id ?? null,
    );
    const targetGroupIds =
      primary ? primary.candidate_values.map(v => v.run_id) : groups.promotedRunIds.length > 0 ? groups.promotedRunIds : recommendedIds;
    const promotedOrBestGroup = incomplete ? null : buildGroupStats(
      store,
      targetGroupIds,
      valueById,
      decisionPreview?.report.recommended_run?.id ?? null,
    );

    output.summary = {
      study: reportData.study,
      metric: primary?.metric ?? reportData.metric,
      direction: primary?.direction ?? reportData.direction,
      best_value: study.config?.objective?.kind === 'compute_at_quality' ? decisionPreview?.report.recommended_run?.value ?? null : reportData.best_value,
      runs_total: runs.length,
      status_counts: statusCounts,
      baseline_group: baseGroup,
      promoted_or_best_group: promotedOrBestGroup,
      recommended_run: decisionPreview?.report.recommended_run ?? null,
      budget_used: {
        runs_used: usage.runs_used,
        max_runs: study.config?.max_runs ?? null,
        total_wall_time_sec: round6(usage.total_wall_time_sec),
        max_total_wall_time_sec: study.config?.max_total_wall_time_sec ?? null,
      },
      readiness: readinessSummary,
      stagnation_count: reportData.stagnation_count,
      promotions_count: reportData.promotions_count,
    };
  }

  if (sectionSet.has('comparisons')) {
    const primary = enrichComparison(store, decisionPreview?.report.comparison ?? null);
    let custom: EnrichedStatisticalComparison | null = null;
    if (
      options.baselineRunIds &&
      options.baselineRunIds.length > 0 &&
      options.candidateRunIds &&
      options.candidateRunIds.length > 0
    ) {
      const rawCustom = compareRunsStatistical(
        store,
        [...options.baselineRunIds],
        [...options.candidateRunIds],
        { aggregation: options.aggregation ?? 'final' },
      );
      custom = enrichComparison(store, rawCustom);
    }
    output.comparisons = { primary, custom };
  }

  if (sectionSet.has('training_curves')) {
    const metricFilter =
      typeof options.metric === 'string' && options.metric.trim() ? options.metric.trim() : null;
    // Prioritize active runs first so live runs are never crowded out by multi-seed confirmation replicates,
    // then include representative baseline/promoted/recommended runs and latest completed runs.
    const selectedRunIds: string[] = [];
    const addId = (id: string | null | undefined) => {
      if (!id || selectedRunIds.includes(id) || selectedRunIds.length >= maxCurveRuns) return;
      selectedRunIds.push(id);
    };
    for (const r of [...runs].reverse()) {
      if (r.status === 'active') addId(r.id);
    }
    for (const id of groups.baselineRunIds.slice(0, 4)) addId(id);
    for (const id of groups.promotedRunIds.slice(0, 4)) addId(id);
    for (const id of recommendedIds) addId(id);
    for (const id of groups.baselineRunIds) addId(id);
    for (const id of groups.promotedRunIds) addId(id);
    for (const r of [...runs].reverse()) {
      if (r.status === 'completed') addId(r.id);
    }

    const series: ReportCurveSeries[] = [];
    for (const runId of selectedRunIds) {
      let run: Run;
      try {
        run = store.run(runId);
      } catch {
        continue;
      }
      let rawPts: MetricPoint[] = [];
      try {
        rawPts =
          run.ingestion === 'complete'
            ? metricPoints(store, run)
            : (options.includeLiveMetrics ?? true)
              ? readLiveMetrics(store, run)
              : [];
      } catch {
        rawPts = [];
      }
      const availableMetrics = [...new Set(rawPts.map(p => p.name))].sort();
      const targetMetric =
        metricFilter ??
        (availableMetrics.includes(reportData.metric) &&
        rawPts.filter(p => p.name === reportData.metric).length > 1
          ? reportData.metric
          : availableMetrics.includes('train_loss')
            ? 'train_loss'
            : reportData.metric);
      const filtered = rawPts
        .filter(p => p.name === targetMetric)
        .sort((a, b) => a.step - b.step);
      const sampled = downsamplePoints(filtered, maxPoints);
      series.push({
        run_id: run.id,
        name: run.spec.name,
        seed: run.spec.seed ?? null,
        role: classifyRunRole(run, baselineIdSet, promotedIdSet, recommendedIdSet),
        status: run.status,
        metric: targetMetric,
        available_metrics: availableMetrics,
        total_points: filtered.length,
        truncated: sampled.truncated,
        points: sampled.points.map(p => ({ step: p.step, value: p.value })),
      });
    }
    output.training_curves = {
      max_points: maxPoints,
      metric_filter: metricFilter,
      series,
    };
  }

  if (sectionSet.has('compute')) {
    const wallTimes = enrichedRows
      .map(r => r.wall_time_sec)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const vrams = enrichedRows
      .map(r => r.peak_vram_mib)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const gpuUtils = enrichedRows
      .map(r => r.mean_gpu_util_pct)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

    const totalWall = wallTimes.reduce((a, b) => a + b, 0);
    const rolesOrder: ReportRunRole[] = ['baseline', 'promoted', 'confirm', 'trial', 'eval'];
    const byRole: ReportRoleComputeStats[] = [];
    const currentEpoch = study.protocol_epoch ?? 1;
    for (const role of rolesOrder) {
      const group = enrichedRows.filter(r => r.role === role);
      if (group.length === 0) continue;
      // Metric mean/SD strictly filter to completed current-epoch runs so failed or prior-epoch runs never skew stats.
      const vals = group
        .filter(r => r.status === 'completed' && r.protocol_epoch === currentEpoch)
        .map(r => r.value)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const gWalls = group
        .map(r => r.wall_time_sec)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const gVrams = group
        .map(r => r.peak_vram_mib)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const gUtils = group
        .map(r => r.mean_gpu_util_pct)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const vStats = sampleStats(vals);
      byRole.push({
        role,
        runs_count: group.length,
        completed_count: group.filter(r => r.status === 'completed').length,
        mean_value: vStats.mean,
        sample_sd: vStats.sample_sd,
        mean_wall_time_sec:
          gWalls.length > 0 ? round6(gWalls.reduce((a, b) => a + b, 0) / gWalls.length) : null,
        total_wall_time_sec: round6(gWalls.reduce((a, b) => a + b, 0)),
        peak_vram_mib: gVrams.length > 0 ? Math.max(...gVrams) : null,
        mean_gpu_util_pct:
          gUtils.length > 0 ? round6(gUtils.reduce((a, b) => a + b, 0) / gUtils.length) : null,
      });
    }

    output.compute = {
      total_wall_time_sec: round6(totalWall),
      total_gpu_hours: round6(enrichedRows.reduce((sum, row) =>
        sum + (row.wall_time_sec ?? 0) * (latestJobByRun.get(row.id)?.device_ids?.length ?? 0), 0) / 3600),
      mean_wall_time_sec: wallTimes.length > 0 ? round6(totalWall / wallTimes.length) : null,
      overall_peak_vram_mib: vrams.length > 0 ? Math.max(...vrams) : null,
      mean_gpu_util_pct:
        gpuUtils.length > 0 ? round6(gpuUtils.reduce((a, b) => a + b, 0) / gpuUtils.length) : null,
      by_role: byRole,
      integrity: {
        total_runs: enrichedRows.length,
        completed_runs: enrichedRows.filter(r => r.status === 'completed').length,
        sandboxed_runs: enrichedRows.filter(
          r => r.sandbox_mode !== null && r.sandbox_mode !== 'none',
        ).length,
        network_isolated_runs: enrichedRows.filter(r => r.network_isolated === true).length,
        mlflow_synced_runs: enrichedRows.filter(r => r.mlflow_status === 'synced').length,
        capture_complete_runs: enrichedRows.filter(r => r.capture_status === 'complete').length,
        ingestion_complete_runs: enrichedRows.filter(r => r.ingestion_status === 'complete').length,
      },
    };
  }

  if (sectionSet.has('caveats')) {
    const valPeeks = reportData.eval_peeks
      .filter(p => p.split_role === 'validation')
      .reduce((s, p) => s + p.peek_count, 0);
    const holdoutPeeks = reportData.eval_peeks
      .filter(p => p.split_role === 'test' || p.split_role === 'holdout')
      .reduce((s, p) => s + p.peek_count, 0);
    const cmp = decisionPreview?.report.comparison ?? null;
    const exactPFloor =
      cmp && cmp.paired && cmp.n >= 2 && cmp.compatibility !== 'not_directly_comparable'
        ? (cmp.min_achievable_permutation_p_value ??
            (cmp.n > 12 ? round6(1 / 2001) : round6(2 / 2 ** cmp.n)))
        : null;
    const rec = decisionPreview?.report.recommended_run ?? null;
    const repNote =
      rec && (rec.replicate_count ?? 1) > 1 && typeof rec.representative_value === 'number'
        ? `Headline ${rec.metric}=${round6(rec.value)} is the ${rec.replicate_count}-seed confirmation mean; representative branch run ${rec.name} (${rec.id}) individually scored ${round6(rec.representative_value)}.`
        : null;

    const items = [...(decisionPreview?.report.caveats ?? [])];
    if (holdoutPeeks === 0 && valPeeks > 0) {
      items.push(
        `No final holdout/test evaluation recorded yet (${valPeeks} validation peeks); confirm on an untouched holdout split before final claims.`,
      );
    }

    output.caveats = {
      items: [...new Set(items)],
      eval_peeks: reportData.eval_peeks,
      eval_peeks_warning: reportData.eval_peeks_warning,
      validation_peek_count: valPeeks,
      holdout_peek_count: holdoutPeeks,
      holdout_evaluated: holdoutPeeks > 0,
      exact_p_floor: exactPFloor,
      representative_vs_group_note: repNote,
    };
  }

  if (sectionSet.has('lineage')) {
    output.lineage = {
      trajectory_points: reportData.trajectory_points,
      pareto_points: reportData.pareto_points,
      epochs: reportData.epochs,
      promotions: reportData.promotions,
    };
  }

  if (sectionSet.has('runs')) {
    const sliced = enrichedRows.slice(0, maxRuns);
    output.runs = {
      total: enrichedRows.length,
      returned: sliced.length,
      truncated: enrichedRows.length > sliced.length,
      rows: sliced,
    };
  }

  if (sectionSet.has('reproducibility')) {
    const rawPatch = decisionPreview?.patch ?? null;
    const sanitizedPatch =
      rawPatch !== null ? (options.sanitizeText ? options.sanitizeText(rawPatch) : rawPatch) : null;
    const MAX_PATCH_BYTES = 64 * 1024;
    const patchSlice =
      sanitizedPatch !== null
        ? truncateUtf8Safe(sanitizedPatch, MAX_PATCH_BYTES)
        : { text: null, truncated: false, bytes: 0 };
    output.reproducibility = {
      immutable_digest: study.config?.immutable_digest ?? null,
      approval_digest: study.config?.approval_digest ?? null,
      base_ref: study.base_ref ?? null,
      command_template: study.config?.command_template ?? null,
      eval_command_template: study.config?.eval_command_template ?? null,
      mutable_paths: study.config?.mutable_paths ?? [],
      immutable_paths: study.config?.immutable_paths ?? [],
      recommended_run_id: decisionPreview?.report.recommended_run?.id ?? null,
      apply_command: decisionPreview?.report.apply_command ?? null,
      diff_stats: decisionPreview?.report.diff_stats ?? null,
      patch_preview: {
        untrusted_output: true,
        text: patchSlice.text,
        truncated: patchSlice.truncated,
        bytes: patchSlice.bytes,
      },
    };
  }

  return output;
}
