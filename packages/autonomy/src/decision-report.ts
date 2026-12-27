import {
  checkTreatmentGroupConsistency,
  computeTreatmentIdentity,
  groupRunsByTreatment,
  objectiveValue,
  resolveEvidenceProvenance,
  resolveJobKind,
  resolveSeedReplicates,
  splitConfirmationCohort,
} from '@mlstack/contracts';
import { compareObjectiveGroups } from '@mlstack/evaluate';
import { loadExperimentResult } from './analysis.js';
import { studyEvidence, latestDecision, replayBaseline } from './findings.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
  finalPrimaryMetric,
  findPromotableCandidates,
  gitRefExists,
  parseNumstat,
  resolveStudyBaselineAndPromotedGroups,
  Store,
  studyBudgetUsage,
  studyTreatmentContext,
  verifiedSearchRun,
  type PromotableCandidate,
  type Run,
} from '@mlstack/engine';
import type { StatisticalComparison } from '@mlstack/evaluate';
import { compareRunsStatistical } from './analysis.js';

export interface DecisionReportRunSummary {
  id: string;
  name: string;
  metric: string;
  direction: 'maximize' | 'minimize';
  value: number;
  provenance: string;
  protocol_epoch: number;
  worktree_branch: string | null;
  run_ids?: string[];
  replicate_count?: number;
  representative_value?: number;
}

export interface DecisionReport {
  evidence: ReturnType<typeof studyEvidence>;
  schema_version: 1;
  study_id: string;
  title: string;
  hypothesis: string;
  generated_at: string;
  status: string;
  protocol_epoch: number;
  runs_total: number;
  runs_completed: number;
  runs_failed: number;
  runs_cancelled: number;
  budget_used: {
    runs_used: number;
    max_runs: number | null;
    total_wall_time_sec: number;
    max_total_wall_time_sec: number | null;
  };
  baseline_run: DecisionReportRunSummary | null;
  recommended_run: (DecisionReportRunSummary & { delta_vs_baseline: number | null }) | null;
  comparison: StatisticalComparison | null;
  promotable_candidates: PromotableCandidate[];
  review_patch_path: string | null;
  diff_stats: { files_changed: number; lines_added: number; lines_removed: number } | null;
  caveats: string[];
  apply_command: string | null;
  markdown: string;
}

function summarizeRun(store: Store, run: Run, objective?: import('@mlstack/contracts').StudyObjective): DecisionReportRunSummary | null {
  const val = objectiveValue(run, finalPrimaryMetric(store, run), objective);
  if (val === null) return null;
  return {
    id: run.id,
    name: run.spec.name,
    metric: objective?.kind === 'compute_at_quality' ? 'wall_time_sec' : run.spec.metric,
    direction: objective?.kind === 'compute_at_quality' ? 'minimize' : run.spec.direction,
    value: val,
    provenance: resolveEvidenceProvenance(run),
    protocol_epoch: run.protocol_epoch ?? 1,
    worktree_branch: run.worktree_branch ?? null,
  };
}

export interface DecisionReportPreview {
  report: DecisionReport;
  patch: string | null;
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function summarizeGroup(
  entries: Array<{ run: Run; summary: DecisionReportRunSummary }>,
  representativeId?: string | null,
  meanOverride?: number | null,
): DecisionReportRunSummary | null {
  if (entries.length === 0) return null;
  const targetDir = entries[0]!.summary.direction;
  const sorted = [...entries].sort((a, b) =>
    targetDir === 'maximize' ? b.summary.value - a.summary.value : a.summary.value - b.summary.value,
  );
  const rep =
    (representativeId ? entries.find(e => e.run.id === representativeId) : undefined) ?? sorted[0]!;
  const groupMean =
    meanOverride !== null && meanOverride !== undefined
      ? round6(meanOverride)
      : round6(entries.reduce((acc, e) => acc + e.summary.value, 0) / entries.length);
  return {
    ...rep.summary,
    value: groupMean,
    run_ids: entries.map(e => e.run.id),
    replicate_count: entries.length,
    ...(entries.length > 1 ? { representative_value: rep.summary.value } : {}),
  };
}

/**
 * Build a concise morning-after decision report + in-memory reviewable Git diff preview for a study.
 * Strictly read-only unless `writePatch: true` is explicitly passed (used by `writeDecisionReport` / CLI export).
 * Keeps `main` untouched and surfaces the exact `mlctl study apply <study_id> --run <run_id> --dialog` command.
 */
export function buildDecisionReportPreview(
  store: Store,
  studyId: string,
  options: { candidateRunId?: string; writePatch?: boolean } = {},
): DecisionReportPreview {
  const study = store.study(studyId);
  const epoch = study.protocol_epoch ?? 1;
  const objective = study.config?.objective;
  const runs = store.runsForStudy(studyId);
  const usage = studyBudgetUsage(store, studyId);

  const runsCompleted = runs.filter(r => r.status === 'completed').length;
  const runsFailed = runs.filter(r => r.status === 'failed').length;
  const runsCancelled = runs.filter(r => r.status === 'cancelled').length;

  const groups = resolveStudyBaselineAndPromotedGroups(store, studyId);
  const recorded = latestDecision(store, studyId);
  const competitiveRecorded = recorded?.promotion_kind === 'competitive_promotion' ? recorded : null;
  const replay = !options.candidateRunId ? competitiveRecorded : null;
  const baselineEntries: Array<{ run: Run; summary: DecisionReportRunSummary }> = [];
  for (const bId of replay?.baseline_run_ids ?? groups.baselineRunIds) {
    try {
      const bRun = store.run(bId);
      if (replayBaseline(bRun, competitiveRecorded) && (bRun.protocol_epoch ?? 1) === epoch && resolveJobKind(bRun.spec) !== 'eval') {
        const s = summarizeRun(store, bRun, objective);
        if (s) baselineEntries.push({ run: bRun, summary: s });
      }
    } catch {
      /* Skip unreadable baseline run. */
    }
  }
  const baselineSet = new Set(baselineEntries.map(e => e.run.id));

  const promotable = findPromotableCandidates(store, studyId);
  const completedEpochRuns = runs
    .filter(
      r => {
        const prov = resolveEvidenceProvenance(r);
        return (
          verifiedSearchRun(r) &&
          r.ingestion === 'complete' &&
          resolveJobKind(r.spec) !== 'eval' &&
          (r.protocol_epoch ?? 1) === epoch &&
          prov !== 'reported' &&
          prov !== 'imported'
        );
      },
    )
    .map(r => ({ run: r, summary: summarizeRun(store, r, objective) }))
    .filter((x): x is { run: Run; summary: DecisionReportRunSummary } => x.summary !== null);
  const completedById = new Map(completedEpochRuns.map(x => [x.run.id, x]));

  const treatmentCtx = studyTreatmentContext(study);
  const unresolvedHistory = new Map<string, string[]>();
  const treatmentCaveats: string[] = [];
  let candidateTreatmentBlocked = false;

  let candidateEntries: Array<{ run: Run; summary: DecisionReportRunSummary }> = [];
  let candidateRepId: string | null = null;
  let chosenRun: { run: Run; summary: DecisionReportRunSummary } | null = null;

  if (options.candidateRunId) {
    const r = store.run(options.candidateRunId);
    if (r.study_id !== studyId) throw new Error(`Candidate run ${r.id} does not belong to study ${studyId}`);
    if (r.status !== 'completed') throw new Error(`Candidate run ${r.id} is not completed (${r.status})`);
    if ((r.protocol_epoch ?? 1) !== epoch) {
      throw new Error(`Candidate run ${r.id} protocol_epoch (${r.protocol_epoch ?? 1}) does not match study epoch (${epoch})`);
    }
    const prov = resolveEvidenceProvenance(r);
    if (prov === 'reported' || prov === 'imported') {
      throw new Error(
        `Candidate run ${r.id} has evidence_provenance=${prov} and cannot be recommended for apply without Engine-verified execution or reproduction`,
      );
    }
    if (!verifiedSearchRun(r)) throw new Error('Candidate must be a verified validation run');
    if (resolveJobKind(r.spec) === 'eval') {
      throw new Error(`Candidate run ${r.id} is a standalone eval job (job_kind=eval) and cannot be applied`);
    }
    const s = summarizeRun(store, r, objective);
    if (s) {
      const explicit = { run: r, summary: s };
      const matchingPromotable = promotable.find(p => p.run_ids.includes(r.id));
      if (matchingPromotable) {
        candidateEntries = matchingPromotable.run_ids
          .map(id => completedById.get(id))
          .filter((x): x is { run: Run; summary: DecisionReportRunSummary } => !!x);
      } else if (groups.promotedRunIds.includes(r.id)) {
        candidateEntries = groups.promotedRunIds
          .map(id => completedById.get(id))
          .filter((x): x is { run: Run; summary: DecisionReportRunSummary } => !!x);
      } else {
        const targetIdentity = computeTreatmentIdentity(r, treatmentCtx);
        if (targetIdentity.resolvable && targetIdentity.treatment_key) {
          const groupedSiblings = groupRunsByTreatment(
            completedEpochRuns.filter(x => !baselineSet.has(x.run.id)).map(x => x.run),
            treatmentCtx,
          );
          for (const u of groupedSiblings.unresolvable) {
            unresolvedHistory.set(u.run.id, u.reasons);
          }
          const matchGroup = groupedSiblings.groups.find(g => g.treatment_key === targetIdentity.treatment_key);
          if (matchGroup) {
            const { confirmation, nonConfirmation } = splitConfirmationCohort(matchGroup.runs);
            const cohort = r.spec.purpose === 'confirmation' ? confirmation : nonConfirmation;
            const resolved = resolveSeedReplicates(cohort, 'reject');
            if (!resolved.ok) {
              for (const reason of resolved.reasons) {
                if (!treatmentCaveats.includes(reason)) treatmentCaveats.push(reason);
              }
              candidateTreatmentBlocked = true;
              candidateEntries = [explicit];
            } else {
              const siblings = resolved.selected
                .map(run => completedById.get(run.id))
                .filter((x): x is { run: Run; summary: DecisionReportRunSummary } => !!x);
              candidateEntries = siblings.some(x => x.run.id === r.id) ? siblings : [explicit];
            }
          } else {
            candidateEntries = [explicit];
          }
        } else {
          unresolvedHistory.set(r.id, targetIdentity.unresolved_reasons);
          candidateTreatmentBlocked = true;
          candidateEntries = [explicit];
        }
      }
      candidateRepId = r.id;
      chosenRun = explicit;
    }
  } else if (replay) {
    candidateEntries = replay.candidate_run_ids.flatMap(id => completedById.get(id) ?? []);
    chosenRun = candidateEntries[0] ?? null;
    candidateRepId = chosenRun?.run.id ?? null;
  } else if (promotable.length > 0) {
    const top = promotable[0]!;
    candidateEntries = top.run_ids
      .map(id => completedById.get(id))
      .filter((x): x is { run: Run; summary: DecisionReportRunSummary } => !!x);
    candidateRepId = top.representative_run_id;
    chosenRun = candidateEntries.find(x => x.run.id === candidateRepId) ?? candidateEntries[0] ?? null;
  } else if (groups.promotedRunIds.length > 0) {
    candidateEntries = groups.promotedRunIds
      .map(id => completedById.get(id))
      .filter((x): x is { run: Run; summary: DecisionReportRunSummary } => !!x);
    candidateRepId = groups.promotedRepresentativeRunId ?? candidateEntries[0]?.run.id ?? null;
    chosenRun = candidateEntries.find(x => x.run.id === candidateRepId) ?? candidateEntries[0] ?? null;
  } else if (completedEpochRuns.length > 0) {
    const targetMetric = objective?.kind === 'compute_at_quality' ? 'wall_time_sec' : study.config?.metric ?? completedEpochRuns.at(-1)!.summary.metric;
    const targetDir = objective?.kind === 'compute_at_quality' ? 'minimize' : study.config?.direction ?? completedEpochRuns.at(-1)!.summary.direction;
    const nonBaseline = completedEpochRuns.filter(
      x => x.summary.metric === targetMetric && x.summary.direction === targetDir && !baselineSet.has(x.run.id),
    );
    const pool = nonBaseline.length > 0 ? nonBaseline : completedEpochRuns;
    const poolById = new Map(pool.map(e => [e.run.id, e]));
    const epochRunsForGrouping = runs.filter(
      r => (r.protocol_epoch ?? 1) === epoch && (nonBaseline.length === 0 || !baselineSet.has(r.id)),
    );
    const groupedAll = groupRunsByTreatment(epochRunsForGrouping, treatmentCtx);
    for (const u of groupedAll.unresolvable) {
      if (poolById.has(u.run.id)) unresolvedHistory.set(u.run.id, u.reasons);
    }
    const rankedGroups: Array<{ entries: Array<{ run: Run; summary: DecisionReportRunSummary }>; mean: number }> = [];
    for (const group of groupedAll.groups) {
      const { confirmation, nonConfirmation } = splitConfirmationCohort(group.runs);
      const cohortRuns = confirmation.length > 0 ? confirmation : nonConfirmation;
      const eligibleCohortRuns = cohortRuns.filter(r => poolById.has(r.id));
      if (eligibleCohortRuns.length === 0) continue;
      const resolved = resolveSeedReplicates(eligibleCohortRuns, 'reject');
      if (!resolved.ok) {
        for (const reason of resolved.reasons) {
          if (!treatmentCaveats.includes(reason)) treatmentCaveats.push(reason);
        }
        continue;
      }
      const entries = resolved.selected
        .map(run => poolById.get(run.id))
        .filter((e): e is { run: Run; summary: DecisionReportRunSummary } => !!e);
      if (entries.length === 0) continue;
      const mean = entries.reduce((acc, e) => acc + e.summary.value, 0) / entries.length;
      rankedGroups.push({ entries, mean });
    }
    rankedGroups.sort((a, b) => (targetDir === 'maximize' ? b.mean - a.mean : a.mean - b.mean));
    const bestGroup = rankedGroups[0];
    if (bestGroup) {
      candidateEntries = bestGroup.entries;
      const sortedReps = [...bestGroup.entries].sort((a, b) =>
        targetDir === 'maximize' ? b.summary.value - a.summary.value : a.summary.value - b.summary.value,
      );
      chosenRun = sortedReps[0] ?? null;
      candidateRepId = chosenRun?.run.id ?? null;
    }
  }

  if (candidateEntries.length > 0) {
    const consistency = checkTreatmentGroupConsistency(
      candidateEntries.map(e => e.run),
      treatmentCtx,
    );
    if (!consistency.consistent) {
      for (const reason of consistency.reasons) {
        if (!treatmentCaveats.includes(reason)) treatmentCaveats.push(reason);
      }
      for (const rid of consistency.unresolvable_run_ids) {
        if (!unresolvedHistory.has(rid)) unresolvedHistory.set(rid, consistency.reasons);
      }
      candidateTreatmentBlocked = true;
    }
    const seedResolution = resolveSeedReplicates(candidateEntries.map(e => e.run), 'reject');
    if (!seedResolution.ok) {
      for (const reason of seedResolution.reasons) {
        if (!treatmentCaveats.includes(reason)) treatmentCaveats.push(reason);
      }
      candidateTreatmentBlocked = true;
    }
  }

  if (baselineEntries.length > 0) {
    const managedBaseline = baselineEntries.map(e => e.run).filter(r => r.kind !== 'imported');
    if (managedBaseline.length > 0) {
      const baseConsistency = checkTreatmentGroupConsistency(managedBaseline, treatmentCtx);
      if (!baseConsistency.consistent) {
        for (const reason of baseConsistency.reasons) {
          const msg = `Baseline: ${reason}`;
          if (!treatmentCaveats.includes(msg)) treatmentCaveats.push(msg);
        }
        for (const rid of baseConsistency.unresolvable_run_ids) {
          if (!unresolvedHistory.has(rid)) unresolvedHistory.set(rid, baseConsistency.reasons);
        }
        if (baselineEntries.length > 1) candidateTreatmentBlocked = true;
      }
    }
    if (baselineEntries.length > 1) {
      const baseSeeds = resolveSeedReplicates(baselineEntries.map(e => e.run), 'reject');
      if (!baseSeeds.ok) {
        for (const reason of baseSeeds.reasons) {
          const msg = `Baseline: ${reason}`;
          if (!treatmentCaveats.includes(msg)) treatmentCaveats.push(msg);
        }
        candidateTreatmentBlocked = true;
      }
    }
  }

  const baselineIds = baselineEntries.map(e => e.run.id);
  const candidateIds = candidateEntries.map(e => e.run.id);
  const candidateSet = new Set(candidateIds);
  const baselineRun = summarizeGroup(
    baselineEntries,
    study.adopted_baseline_run_id && baselineSet.has(study.adopted_baseline_run_id)
      ? study.adopted_baseline_run_id
      : baselineIds[0],
  );

  let comparison: StatisticalComparison | null = null;
  let deltaVsBaseline: number | null = null;
  let beatsBaseline = !baselineRun;
  const groupsDisjoint =
    baselineIds.length > 0 &&
    candidateIds.length > 0 &&
    baselineIds.every(id => !candidateSet.has(id));
  const completeGroups = !replay || (baselineIds.length === replay.baseline_run_ids.length &&
    candidateIds.length === replay.candidate_run_ids.length);
  if (groupsDisjoint && completeGroups) {
    try {
      comparison = objective ? compareObjectiveGroups(baselineEntries.map(e => loadExperimentResult(store, e.run)),
        candidateEntries.map(e => loadExperimentResult(store, e.run)), objective)
        : compareRunsStatistical(store, baselineIds, candidateIds);
      deltaVsBaseline = comparison.delta !== null ? round6(comparison.delta) : null;
      if (deltaVsBaseline !== null && comparison.compatibility === 'comparable') {
        beatsBaseline = comparison.direction === 'maximize' ? deltaVsBaseline > 0 : deltaVsBaseline < 0;
      } else {
        beatsBaseline = false;
      }
    } catch {
      // Never synthesize a cross-epoch or incompatible delta on comparison error.
      comparison = null;
      deltaVsBaseline = null;
      beatsBaseline = false;
    }
  }

  const baselineSummary =
    baselineRun && comparison?.baseline_mean !== null && comparison?.baseline_mean !== undefined
      ? { ...baselineRun, value: round6(comparison.baseline_mean) }
      : baselineRun;

  let reviewPatchPath: string | null = null;
  let patchContent: string | null = null;
  let diffStats: { files_changed: number; lines_added: number; lines_removed: number } | null = null;
  if (
    chosenRun &&
    study.base_ref &&
    chosenRun.run.worktree_branch &&
    gitRefExists(store.root, study.base_ref) &&
    gitRefExists(store.root, chosenRun.run.worktree_branch)
  ) {
    try {
      const patch = execFileSync(
        'git',
        ['diff', '--no-ext-diff', study.base_ref, chosenRun.run.worktree_branch],
        { cwd: store.root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      if (patch.trim()) {
        patchContent = patch;
        const numstat = execFileSync(
          'git',
          ['diff', '--numstat', '--no-ext-diff', study.base_ref, chosenRun.run.worktree_branch],
          { cwd: store.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
        diffStats = parseNumstat(numstat);
        if (options.writePatch) {
          const studyDir = join(store.state, 'studies', studyId);
          mkdirSync(studyDir, { recursive: true, mode: 0o700 });
          const patchAbs = join(studyDir, `decision-${chosenRun.run.id}.patch`);
          writeFileSync(patchAbs, patch, { mode: 0o600 });
          reviewPatchPath = relative(store.root, patchAbs);
        }
      }
    } catch {
      /* Patch generation is best-effort when git refs are unavailable. */
    }
  }

  const caveats: string[] = [];
  if (runsFailed > 0) caveats.push(`${runsFailed} run(s) failed during the study.`);
  if (runsCancelled > 0) caveats.push(`${runsCancelled} run(s) were cancelled or stopped by watchdogs.`);
  if (comparison && comparison.n < 5) {
    caveats.push(`Comparison has n=${comparison.n} replicate(s); consider multi-seed confirmation before merging.`);
  }
  if (comparison?.warnings?.length) {
    for (const w of comparison.warnings) {
      if (!caveats.includes(w)) caveats.push(w);
    }
  }
  if (
    study.config?.promote_after_seeds &&
    study.config.promote_after_seeds > 1 &&
    promotable.length === 0 &&
    groups.promotedRunIds.length < study.config.promote_after_seeds
  ) {
    caveats.push(`No candidate met promote_after_seeds=${study.config.promote_after_seeds} confirmation yet.`);
  }
  if (store.listEvalPeeks().length > 0) {
    const peeks = store.listEvalPeeks().map(p => `${p.split_role}=${p.peek_count}`).join(', ');
    caveats.push(`Evaluation split peeks recorded: ${peeks}.`);
  }

  if (chosenRun && baselineRun && chosenRun.run.id !== baselineRun.id && !beatsBaseline) {
    caveats.push(`Top observed candidate ${chosenRun.run.id} did not beat baseline ${baselineRun.id}; apply_command omitted.`);
  }

  if (unresolvedHistory.size > 0) {
    const ids = [...unresolvedHistory.keys()];
    caveats.push(
      `Unresolved treatment history for ${ids.length} run(s) (${ids.join(', ')}); excluded from treatment grouping.`,
    );
  }
  for (const c of treatmentCaveats) {
    if (!caveats.includes(c)) caveats.push(c);
  }

  const evidence = studyEvidence(store, studyId);
  if (replay) caveats.push(...evidence.caveats.filter(c => !caveats.includes(c)));
  const applyCommand =
    !candidateTreatmentBlocked && (!objective || !!comparison || !baselineEntries.length && !groups.baselineRunIds.length) && completeGroups && (!replay || replay.eligible) && chosenRun && chosenRun.run.worktree_branch && (beatsBaseline || Boolean(options.candidateRunId))
      ? `mlctl study apply ${studyId} --run ${chosenRun.run.id} --dialog`
      : null;

  const recommendedSummary = summarizeGroup(
    candidateEntries,
    candidateRepId,
    comparison?.candidate_mean ?? null,
  );
  const recommended = recommendedSummary && (!replay || replay.eligible)
    ? { ...recommendedSummary, delta_vs_baseline: deltaVsBaseline }
    : null;

  const mdLines: string[] = [
    `# Morning-After Decision Report — ${study.title} (${study.id})`,
    '',
    `- **Hypothesis:** ${study.hypothesis}`,
    `- **Status:** ${study.status ?? 'active'} | **Protocol Epoch:** ${epoch}`,
    `- **Runs:** ${runs.length} total (${runsCompleted} completed, ${runsFailed} failed, ${runsCancelled} cancelled)`,
    `- **Budget:** ${usage.runs_used}/${study.config?.max_runs ?? '∞'} runs, ${usage.total_wall_time_sec}s/${study.config?.max_total_wall_time_sec ?? '∞'}s wall time`,
    '',
    '## Outcome',
  ];
  if (baselineSummary) {
    const nBase = baselineSummary.replicate_count && baselineSummary.replicate_count > 1
      ? `, n=${baselineSummary.replicate_count} mean`
      : '';
    mdLines.push(
      `- **Baseline:** \`${baselineSummary.id}\` (${baselineSummary.name}${nBase}) — \`${baselineSummary.metric}=${baselineSummary.value}\``,
    );
  }
  if (recommended) {
    const nCand = recommended.replicate_count && recommended.replicate_count > 1
      ? `, n=${recommended.replicate_count} mean`
      : '';
    const deltaStr =
      recommended.delta_vs_baseline !== null
        ? ` (delta: ${recommended.delta_vs_baseline >= 0 ? '+' : ''}${recommended.delta_vs_baseline})`
        : '';
    mdLines.push(
      `- **Recommended run:** \`${recommended.id}\` (${recommended.name}${nCand}) — \`${recommended.metric}=${recommended.value}\`${deltaStr}`,
    );
  } else {
    mdLines.push(replay && !replay.eligible ? '- **Promotion rejected.** No run recommended.'
      : '- **Recommended run:** None (no completed verified candidate yet).');
  }
  if (comparison) {
    const statParts = [`n=${comparison.n} (${comparison.paired ? 'paired' : 'unpaired'})`];
    if (comparison.bootstrap_ci) {
      statParts.push(`95% CI [${comparison.bootstrap_ci.lower}, ${comparison.bootstrap_ci.upper}]`);
    }
    if (comparison.probability_of_improvement !== null) {
      statParts.push(`P(improve)=${comparison.probability_of_improvement}`);
    }
    if (comparison.paired_permutation_p_value !== null) {
      statParts.push(`p=${comparison.paired_permutation_p_value}`);
    }
    mdLines.push(`- **Statistical comparison:** ${statParts.join(', ')}`);
  }
  if (reviewPatchPath && diffStats) {
    mdLines.push(
      `- **Reviewable Git patch:** \`${reviewPatchPath}\` (${diffStats.files_changed} file(s), +${diffStats.lines_added}/-${diffStats.lines_removed} lines)`,
    );
  } else if (patchContent && diffStats) {
    mdLines.push(
      `- **Reviewable Git diff:** ${diffStats.files_changed} file(s), +${diffStats.lines_added}/-${diffStats.lines_removed} lines (in-memory preview)`,
    );
  }
  if (caveats.length > 0) {
    mdLines.push('', '## Caveats');
    for (const c of caveats) mdLines.push(`- ${c}`);
  }
  mdLines.push('', '## Next Step');
  if (applyCommand) {
    mdLines.push(
      `Review the patch above, then apply safely onto a new branch (leaving \`main\` untouched):`,
      '',
      '```bash',
      applyCommand,
      '```',
    );
  } else {
    mdLines.push('Inspect runs via `mlctl runs --study ' + studyId + '` before deciding next steps.');
  }

  mdLines.push('', '## Decision evidence', '','```json', JSON.stringify(evidence, null, 2), '```');
  const report: DecisionReport = {
    evidence,
    schema_version: 1,
    study_id: study.id,
    title: study.title,
    hypothesis: study.hypothesis,
    generated_at: new Date().toISOString(),
    status: study.status ?? 'active',
    protocol_epoch: epoch,
    runs_total: runs.length,
    runs_completed: runsCompleted,
    runs_failed: runsFailed,
    runs_cancelled: runsCancelled,
    budget_used: {
      runs_used: usage.runs_used,
      max_runs: study.config?.max_runs ?? null,
      total_wall_time_sec: usage.total_wall_time_sec,
      max_total_wall_time_sec: study.config?.max_total_wall_time_sec ?? null,
    },
    baseline_run: baselineSummary,
    recommended_run: recommended,
    comparison,
    promotable_candidates: promotable,
    review_patch_path: reviewPatchPath,
    diff_stats: diffStats,
    caveats,
    apply_command: applyCommand,
    markdown: `${mdLines.join('\n')}\n`,
  };
  return { report, patch: patchContent };
}

/**
 * Build a concise morning-after decision report (read-only by default; pass `writePatch: true` to persist patch).
 */
export function buildDecisionReport(
  store: Store,
  studyId: string,
  options: { candidateRunId?: string; writePatch?: boolean } = {},
): DecisionReport {
  return buildDecisionReportPreview(store, studyId, options).report;
}

/**
 * Generate and persist the morning-after decision report (Markdown + JSON + reviewable patch).
 */
export function writeDecisionReport(
  store: Store,
  studyId: string,
  options: { outPath?: string; candidateRunId?: string } = {},
): { report: DecisionReport; markdown_path: string; patch_path: string | null } {
  const { report } = buildDecisionReportPreview(store, studyId, {
    candidateRunId: options.candidateRunId,
    writePatch: true,
  });
  const targetMd = options.outPath
    ? resolve(options.outPath)
    : join(store.state, 'studies', studyId, 'decision-report.md');
  mkdirSync(dirname(targetMd), { recursive: true, mode: 0o700 });
  writeFileSync(targetMd, report.markdown, { mode: 0o600 });
  const relMd = relative(store.root, targetMd);
  return {
    report,
    markdown_path: relMd.startsWith('..') ? targetMd : relMd,
    patch_path: report.review_patch_path,
  };
}
