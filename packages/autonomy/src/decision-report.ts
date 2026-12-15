import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { resolveEvidenceProvenance, resolveJobKind } from '@mlstack/contracts';
import {
  finalPrimaryMetric,
  findPromotableCandidates,
  gitRefExists,
  parseNumstat,
  Store,
  studyBudgetUsage,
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
}

export interface DecisionReport {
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

function summarizeRun(store: Store, run: Run): DecisionReportRunSummary | null {
  const val = finalPrimaryMetric(store, run);
  if (val === null) return null;
  return {
    id: run.id,
    name: run.spec.name,
    metric: run.spec.metric,
    direction: run.spec.direction,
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

/**
 * Build a concise morning-after decision report + in-memory reviewable Git diff preview for a study.
 * Strictly read-only unless `writePatch: true` is explicitly passed (used by `writeDecisionReport` / CLI export).
 * Keeps `main` untouched and surfaces the exact `mlctl study apply <study_id> --run <run_id>` command.
 */
export function buildDecisionReportPreview(
  store: Store,
  studyId: string,
  options: { candidateRunId?: string; writePatch?: boolean } = {},
): DecisionReportPreview {
  const study = store.study(studyId);
  const epoch = study.protocol_epoch ?? 1;
  const runs = store.runsForStudy(studyId);
  const usage = studyBudgetUsage(store, studyId);

  const runsCompleted = runs.filter(r => r.status === 'completed').length;
  const runsFailed = runs.filter(r => r.status === 'failed').length;
  const runsCancelled = runs.filter(r => r.status === 'cancelled').length;

  const baselineId = study.root_run_id ?? study.adopted_baseline_run_id ?? null;
  let baselineRun: DecisionReportRunSummary | null = null;
  if (baselineId) {
    try {
      const bRun = store.run(baselineId);
      if ((bRun.protocol_epoch ?? 1) === epoch) {
        baselineRun = summarizeRun(store, bRun);
      }
    } catch {
      baselineRun = null;
    }
  }

  const promotable = findPromotableCandidates(store, studyId);
  const completedEpochRuns = runs
    .filter(
      r =>
        r.status === 'completed' &&
        r.ingestion === 'complete' &&
        resolveJobKind(r.spec) !== 'eval' &&
        (r.protocol_epoch ?? 1) === epoch &&
        resolveEvidenceProvenance(r) !== 'reported',
    )
    .map(r => ({ run: r, summary: summarizeRun(store, r) }))
    .filter((x): x is { run: Run; summary: DecisionReportRunSummary } => x.summary !== null);

  let chosenRun: { run: Run; summary: DecisionReportRunSummary } | null = null;
  if (options.candidateRunId) {
    const r = store.run(options.candidateRunId);
    if (r.study_id !== studyId) throw new Error(`Candidate run ${r.id} does not belong to study ${studyId}`);
    if (r.status !== 'completed') throw new Error(`Candidate run ${r.id} is not completed (${r.status})`);
    if ((r.protocol_epoch ?? 1) !== epoch) {
      throw new Error(`Candidate run ${r.id} protocol_epoch (${r.protocol_epoch ?? 1}) does not match study epoch (${epoch})`);
    }
    if (resolveEvidenceProvenance(r) === 'reported') {
      throw new Error(`Candidate run ${r.id} has evidence_provenance=reported and cannot be recommended for apply`);
    }
    if (resolveJobKind(r.spec) === 'eval') {
      throw new Error(`Candidate run ${r.id} is a standalone eval job (job_kind=eval) and cannot be applied`);
    }
    const s = summarizeRun(store, r);
    if (s) chosenRun = { run: r, summary: s };
  } else if (promotable.length > 0) {
    const repId = promotable[0]!.representative_run_id;
    chosenRun = completedEpochRuns.find(x => x.run.id === repId) ?? null;
  } else if (completedEpochRuns.length > 0) {
    const targetMetric = study.config?.metric ?? completedEpochRuns.at(-1)!.summary.metric;
    const targetDir = study.config?.direction ?? completedEpochRuns.at(-1)!.summary.direction;
    const matching = completedEpochRuns.filter(
      x => x.summary.metric === targetMetric && x.summary.direction === targetDir && x.run.id !== baselineId,
    );
    const pool = matching.length > 0 ? matching : completedEpochRuns;
    pool.sort((a, b) => (targetDir === 'maximize' ? b.summary.value - a.summary.value : a.summary.value - b.summary.value));
    chosenRun = pool[0] ?? null;
  }

  let comparison: StatisticalComparison | null = null;
  let deltaVsBaseline: number | null = null;
  let beatsBaseline = !baselineRun;
  if (baselineRun && chosenRun && baselineRun.id !== chosenRun.run.id) {
    try {
      comparison = compareRunsStatistical(store, [baselineRun.id], [chosenRun.run.id]);
      deltaVsBaseline = comparison.delta !== null ? Math.round(comparison.delta * 1e6) / 1e6 : null;
      if (deltaVsBaseline !== null && comparison.compatibility === 'comparable') {
        beatsBaseline = comparison.direction === 'maximize' ? deltaVsBaseline > 0 : deltaVsBaseline < 0;
      }
    } catch {
      // Never synthesize a cross-epoch or incompatible delta on comparison error.
      comparison = null;
      deltaVsBaseline = null;
      beatsBaseline = false;
    }
  }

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
  if (study.config?.promote_after_seeds && study.config.promote_after_seeds > 1 && promotable.length === 0) {
    caveats.push(`No candidate met promote_after_seeds=${study.config.promote_after_seeds} confirmation yet.`);
  }
  if (store.listEvalPeeks().length > 0) {
    const peeks = store.listEvalPeeks().map(p => `${p.split_role}=${p.peek_count}`).join(', ');
    caveats.push(`Evaluation split peeks recorded: ${peeks}.`);
  }

  if (chosenRun && baselineRun && chosenRun.run.id !== baselineRun.id && !beatsBaseline) {
    caveats.push(`Top observed candidate ${chosenRun.run.id} did not beat baseline ${baselineRun.id}; apply_command omitted.`);
  }

  const applyCommand =
    chosenRun && chosenRun.run.worktree_branch && (beatsBaseline || Boolean(options.candidateRunId))
      ? `mlctl study apply ${studyId} --run ${chosenRun.run.id}`
      : null;

  const recommended = chosenRun ? { ...chosenRun.summary, delta_vs_baseline: deltaVsBaseline } : null;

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
  if (baselineRun) {
    mdLines.push(`- **Baseline:** \`${baselineRun.id}\` (${baselineRun.name}) — \`${baselineRun.metric}=${baselineRun.value}\``);
  }
  if (recommended) {
    const deltaStr =
      recommended.delta_vs_baseline !== null
        ? ` (delta: ${recommended.delta_vs_baseline >= 0 ? '+' : ''}${recommended.delta_vs_baseline})`
        : '';
    mdLines.push(
      `- **Recommended run:** \`${recommended.id}\` (${recommended.name}) — \`${recommended.metric}=${recommended.value}\`${deltaStr}`,
    );
  } else {
    mdLines.push('- **Recommended run:** None (no completed verified candidate yet).');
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

  const report: DecisionReport = {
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
    baseline_run: baselineRun,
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
