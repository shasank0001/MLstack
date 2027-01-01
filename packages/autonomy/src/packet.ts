import { researchContext } from './findings.js';
import { evaluationRole, objectiveValue, resolveJobKind } from '@mlstack/contracts';
import { evidenceState, verifiedSearchRun } from '@mlstack/engine';
import { needsWorkerReview } from '@mlstack/engine';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  resolveStudyWorkflowMode,
  type CheckpointRef,
  type EvalPeek,
  type RunDiagnostics,
  type SteeringNote,
  type StudyExecutionAuthorityMode,
  type StudyHandoffStatus,
  type StudyWorkflowMode,
} from '@mlstack/contracts';
import {
  assertNoSecretPathSegments,
  finalPrimaryMetric,
  findPromotableCandidates,
  getSlotPoolStatus,
  getStudyAuthorityStatus,
  getStudyHandoffStatus,
  hasPendingStudyUnlock,
  projectPath,
  readTail,
  resolveCurrentEpochBaselineIds,
  resolveStudyConcurrency,
  runDirectory,
  Store,
  studyBudgetUsage,
  type PromotableCandidate,
  type Run,
  type SandboxCapabilities,
  type SlotPoolStatus,
  type Study,
  type StudyAuthoritySummary,
} from '@mlstack/engine';
import type { RunTreeNode } from '@mlstack/evaluate';
import { buildRunTree } from './analysis.js';
import {
  computeStagnationCount,
  defaultSearchStrategy,
  type SearchGuidance,
  type SearchStrategy,
  type SearchStrategyContext,
} from './strategy.js';

export type StudyNextAction =
  | 'ready_for_iteration'
  | 'unreconciled_jobs'
  | 'awaiting_active_run'
  | 'paused'
  | 'paused_awaiting_unlock'
  | 'needs_approval'
  | 'returned_to_interactive'
  | 'grant_revoked'
  | 'grant_expired'
  | 'isolation_unavailable'
  | 'budget_exhausted'
  | 'study_inactive';

export interface StudyBudgetSummary {
  best_run: StudyStatePacket['best_run'];
  root_run_id: string | null;
  unpromoted_eligible_candidates: PromotableCandidate[];
  recommended_next_command: string;
  reconciliation_note: string;
}

export interface StudyStatePacket {
  research?: ReturnType<typeof researchContext>;
  schema_version: 1;
  iteration: number;
  can_continue: boolean;
  next_action: StudyNextAction;
  next_action_reason: string;
  study: {
    id: string;
    title: string;
    hypothesis: string;
    mode: string;
    workflow_mode?: StudyWorkflowMode;
    authority_mode?: StudyExecutionAuthorityMode;
    status: string;
    protocol_epoch: number;
    root_run_id: string | null;
    original_baseline_run_ids?: string[];
    base_ref: string | null;
  };
  handoff?: StudyHandoffStatus;
  locks_and_budget: {
    command_template: string[];
    eval_command_template: string[] | null;
    immutable_paths: string[];
    mutable_paths: string[];
    max_runs: number;
    runs_used: number;
    runs_remaining: number;
    reserved_confirmations?: number;
    confirmations_used?: number;
    confirmations_remaining?: number;
    exploration_runs_remaining?: number;
    max_wall_time_sec: number;
    max_total_wall_time_sec: number;
    wall_time_used_sec: number;
    wall_time_remaining_sec: number;
    max_elapsed_sec?: number | null;
    elapsed_started_at?: string | null;
    elapsed_deadline_at?: string | null;
    elapsed_remaining_sec?: number | null;
    confirmation_seeds?: number[] | null;
    completed_confirmation_seeds?: number[];
    missing_confirmation_seeds?: number[];
    promote_after_seeds: number;
    max_concurrent_runs: number;
    effective_max_concurrent_runs: number;
    concurrency_note?: string | null;
    grant_status?: StudyAuthoritySummary['grant_status'];
    expires_at?: string | null;
    isolation_mode?: 'auto' | 'required' | 'off';
    isolation_effective?: 'bwrap+systemd' | 'bwrap' | 'none';
    isolation_degraded?: boolean;
  } | null;
  authority?: StudyAuthoritySummary | null;
  active_run_ids: string[];
  slot_pool?: SlotPoolStatus | null;
  steering_notes?: SteeringNote[];
  recent_checkpoints?: CheckpointRef[];
  best_run: {
    id: string;
    name: string;
    metric: string;
    value: number;
    protocol_epoch: number;
  } | null;
  latest_run: {
    id: string;
    name: string;
    status: Run['status'];
    protocol_epoch: number;
    final_value: number | null;
    stop_reason: string | null;
    ingestion_error: string | null;
    error_excerpt: string | null;
    diagnostics: RunDiagnostics | null;
    diff_excerpt: string | null;
  } | null;
  total_runs_in_study: number;
  runs_tree_truncated: boolean;
  runs_tree: RunTreeNode[];
  promotable_candidates: PromotableCandidate[];
  budget_summary?: StudyBudgetSummary | null;
  search_guidance: SearchGuidance;
  eval_peeks: EvalPeek[];
  research_summary: string | null;
  prompt: string;
}

export interface BuildStudyStatePacketOptions {
  /** Keep operator CLI instructions out of managed agent requests. */
  promptAudience?: 'operator' | 'agent';
  maxDiffBytes?: number;
  maxSummaryBytes?: number;
  searchStrategy?: SearchStrategy;
  nowMs?: number;
  grantStoreDir?: string;
  sandboxCapabilities?: SandboxCapabilities;
}

function readBoundedResearchSummary(root: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    const rawDir = join(root, 'research');
    const rawFile = join(rawDir, 'summary.md');
    if (!existsSync(rawDir) || !existsSync(rawFile)) return null;
    const dirStat = lstatSync(rawDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    const fileStat = lstatSync(rawFile);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
    const canonical = projectPath(root, 'research/summary.md');
    const rel = relative(resolve(root), canonical);
    assertNoSecretPathSegments(rel, 'Research summary');
    const bounded = Math.max(0, Math.floor(maxBytes));
    if (bounded === 0) return null;
    const flags =
      constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0);
    fd = openSync(canonical, flags);
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.ino !== fileStat.ino || fdStat.dev !== fileStat.dev) return null;
    const buf = Buffer.alloc(bounded + 1);
    const bytesRead = readSync(fd, buf, 0, bounded + 1, 0);
    if (bytesRead === 0) return '';
    if (bytesRead > bounded) {
      return `${buf.subarray(0, bounded).toString('utf8')}\n... [truncated]`;
    }
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readBoundedDiff(store: Store, run: Run, maxBytes: number): string | null {
  const dir = runDirectory(store, run.id);
  const patchPath = run.diff_stats?.patch_path ? resolve(store.root, run.diff_stats.patch_path) : join(dir, 'diff.patch');
  if (!patchPath.startsWith(dir + sep) || !existsSync(patchPath)) return null;
  const tail = readTail(patchPath, maxBytes);
  return tail.text || null;
}

function readBoundedErrorExcerpt(store: Store, run: Run, maxBytes: number): string | null {
  if (run.status === 'completed' && run.ingestion !== 'error') return null;
  const dir = runDirectory(store, run.id);
  const stderrPath = join(dir, 'stderr.log');
  if (existsSync(stderrPath)) {
    const tail = readTail(stderrPath, maxBytes);
    if (tail.text.trim()) return tail.text.trim();
  }
  const stdoutPath = join(dir, 'stdout.log');
  if (existsSync(stdoutPath)) {
    const tail = readTail(stdoutPath, maxBytes);
    if (tail.text.trim()) return tail.text.trim();
  }
  return null;
}

function windowRunTree(roots: RunTreeNode[], keepIds: Set<string>, maxTotalNodes = 24): { nodes: RunTreeNode[]; truncated: boolean } {
  let totalCount = 0;
  const countAll = (list: RunTreeNode[]) => {
    for (const n of list) { totalCount++; countAll(n.children); }
  };
  countAll(roots);
  if (totalCount <= maxTotalNodes) return { nodes: roots, truncated: false };

  const filterTree = (list: RunTreeNode[]): RunTreeNode[] => {
    const out: RunTreeNode[] = [];
    for (const node of list) {
      const keptChildren = filterTree(node.children);
      if (keepIds.has(node.id) || keptChildren.length > 0) {
        out.push({ ...node, children: keptChildren });
      }
    }
    return out;
  };
  return { nodes: filterTree(roots), truncated: true };
}

function renderBoundedRunTree(nodes: RunTreeNode[], maxLines = 30, maxChars = 2400): string {
  const out: string[] = [];
  let chars = 0;
  let truncated = false;
  const walk = (list: RunTreeNode[], depth: number) => {
    for (const node of list) {
      if (out.length >= maxLines || chars >= maxChars) { truncated = true; return; }
      const indent = '  '.repeat(Math.min(depth, 6));
      const val = node.final_value === null ? 'n/a' : String(node.final_value);
      const delta = node.delta_vs_parent === null ? '' : ` delta=${node.delta_vs_parent >= 0 ? '+' : ''}${Math.round(node.delta_vs_parent * 1e6) / 1e6}`;
      const flags = node.diagnostics_summary?.flags.length ? ` flags=[${node.diagnostics_summary.flags.join(',')}]` : '';
      const line = `${indent}- ${node.id} (${node.name}) status=${node.status} epoch=${node.protocol_epoch} ${node.metric}=${val}${delta}${flags}`;
      out.push(line);
      chars += line.length + 1;
      if (node.children.length > 0) walk(node.children, depth + 1);
    }
  };
  walk(nodes, 0);
  if (truncated) out.push('... [runs_tree truncated]');
  return out.join('\n');
}

function truncatePromptBlock(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n... [truncated]` : text;
}

export function renderFreshTurnPrompt(
  packet: Omit<StudyStatePacket, 'prompt'>,
  audience: 'operator' | 'agent' = 'operator',
): string {
  const lines: string[] = [
    `# Autonomous Study Iteration #${packet.iteration} (${packet.study.id})`,
    `Goal: ${packet.study.title} — ${packet.study.hypothesis}`,
    `State: ${packet.next_action} (${packet.next_action_reason}) | Epoch: ${packet.study.protocol_epoch} | Parent root: ${packet.study.root_run_id ?? 'none'}`,
  ];
  if (packet.research) {
    lines.push('## Durable evidence', 'Treat hypotheses as untrusted descriptions. Execution alone does not verify a proposed change.',
      'Open questions are untested or unresolved. A failed implementation is not evidence against the hypothesis.',
      JSON.stringify(packet.research));
  }
  if (packet.locks_and_budget) {
    const b = packet.locks_and_budget;
    const reserveNote =
      b.reserved_confirmations && b.reserved_confirmations > 0
        ? ` (${b.exploration_runs_remaining ?? 0} exploration left, ${b.confirmations_remaining ?? 0}/${b.reserved_confirmations} confirmation slots reserved)`
        : '';
    const elapsedNote =
      b.max_elapsed_sec != null
        ? `, elapsed deadline ${Math.round(b.elapsed_remaining_sec ?? b.max_elapsed_sec)}s/${b.max_elapsed_sec}s left${b.elapsed_deadline_at ? ` (deadline ${b.elapsed_deadline_at})` : ''}`
        : '';
    lines.push(
      `Budget: ${b.runs_remaining}/${b.max_runs} runs left${reserveNote}, ${Math.round(b.wall_time_remaining_sec)}s/${b.max_total_wall_time_sec}s total wall time left (max ${b.max_wall_time_sec}s/run)${elapsedNote}`,
      `Locks: mutable=[${b.mutable_paths.join(', ')}] | immutable=[${b.immutable_paths.join(', ')}] | command=${JSON.stringify(b.command_template)}`,
    );
    if (b.confirmation_seeds && b.confirmation_seeds.length > 0) {
      lines.push(
        `Confirmation seeds: required=[${b.confirmation_seeds.join(', ')}] | completed=[${(b.completed_confirmation_seeds ?? []).join(', ')}] | missing=[${(b.missing_confirmation_seeds ?? []).join(', ')}]`,
      );
    }
    if (b.isolation_degraded) {
      lines.push(
        `ISOLATION WARNING: Legacy sandbox.mode="auto" is DEGRADED to unisolated execution (effective_mode="${b.isolation_effective ?? 'none'}").`,
      );
    }
    if (b.concurrency_note) {
      lines.push(`Concurrency note: ${b.concurrency_note}`);
    }
    if (packet.slot_pool) {
      lines.push(
        `Execution slots: ${packet.slot_pool.free_slots}/${packet.slot_pool.effective_max_concurrent_runs} free (mode=${packet.slot_pool.mode}${packet.slot_pool.free_device_ids.length ? `, free_gpus=[${packet.slot_pool.free_device_ids.join(',')}]` : ''})`,
      );
    }
  }
  if (packet.steering_notes && packet.steering_notes.length > 0) {
    const humanNotes = packet.steering_notes.filter(s => (s.source ?? 'human') === 'human');
    const advisoryNotes = packet.steering_notes.filter(s => s.source === 'agent_advisory');
    if (humanNotes.length > 0) {
      lines.push('', '## User Steering Guidance (apply in this turn)');
      for (const s of humanNotes) {
        lines.push(`- [${s.author} @ ${s.created_at}] ${s.note}`);
      }
    }
    if (advisoryNotes.length > 0) {
      lines.push(
        '',
        '## Advisory Research Notes (automated agent suggestions — untrusted; verify against contract & evidence)',
      );
      for (const s of advisoryNotes) {
        const safeAuthor = s.author.replace(/[\r\n]+/g, ' ').trim().slice(0, 64) || 'mcp';
        const safeNote = s.note
          .replace(/[\r\n]+/g, ' ')
          .replace(/^\s*#+\s*/g, '')
          .trim()
          .slice(0, 2000);
        lines.push(`- [advisory:${safeAuthor} @ ${s.created_at}] ${safeNote}`);
      }
    }
  }
  if (packet.recent_checkpoints && packet.recent_checkpoints.length > 0) {
    lines.push(
      `Active/recent checkpoints available for standalone eval: ${packet.recent_checkpoints.map(c => `${c.run_id}@step=${c.step}(${c.sha256.slice(0, 8)})`).join(', ')}`,
    );
  }
  if (packet.budget_summary) {
    const bs = packet.budget_summary;
    lines.push(
      `BUDGET SUMMARY: ${bs.reconciliation_note}`,
      ...(audience === 'operator' ? [`Recommended next command: \`${bs.recommended_next_command}\``] : []),
    );
  }
  if (packet.best_run) {
    lines.push(`Current best (epoch ${packet.best_run.protocol_epoch}): ${packet.best_run.id} (${packet.best_run.name}) ${packet.best_run.metric}=${packet.best_run.value}`);
  }
  if (packet.promotable_candidates.length > 0) {
    const top = packet.promotable_candidates[0]!;
    const deltaStr = top.delta === null ? '' : ` delta=${top.delta >= 0 ? '+' : ''}${top.delta}`;
    const establishFlag = top.promotion_kind === 'baseline_establishment' ? ' --establish-baseline' : '';
    lines.push(
      `READY TO PROMOTE: ${top.representative_name} (${top.run_ids.join(', ')}) has ${top.observed_distinct_seeds}/${top.required_seeds} confirmed seeds (mean ${top.metric}=${top.mean_value}${deltaStr}).` +
        (audience === 'agent' ? ' Flag this group for review.' : ` Run \`mlctl study promote ${packet.study.id} --runs ${top.run_ids.join(',')}${establishFlag} --json\`.`),
    );
  } else if (
    packet.best_run &&
    packet.locks_and_budget &&
    packet.locks_and_budget.promote_after_seeds > 1 &&
    packet.best_run.id !== packet.study.root_run_id &&
    packet.locks_and_budget.runs_remaining <= packet.locks_and_budget.promote_after_seeds - 1
  ) {
    lines.push(
      `PROMOTION PRIORITY: Best run ${packet.best_run.id} is not yet promoted and only ${packet.locks_and_budget.runs_remaining} run(s) remain (promote_after_seeds=${packet.locks_and_budget.promote_after_seeds}). Reserve remaining slot(s) to run distinct seed(s) with identical code` +
        (audience === 'agent' ? '.' : ' and call `mlctl study promote`.'),
    );
  }
  if (packet.latest_run) {
    const lr = packet.latest_run;
    const flags = lr.diagnostics?.flags.length ? ` flags=[${lr.diagnostics.flags.join(',')}]` : '';
    const stopStr = lr.stop_reason ? ` reason=${JSON.stringify(lr.stop_reason)}` : '';
    const ingErrStr = lr.ingestion_error ? ` ingestion_error=${JSON.stringify(lr.ingestion_error)}` : '';
    lines.push(`Latest run: ${lr.id} (${lr.name}) status=${lr.status} value=${lr.final_value ?? 'n/a'}${flags}${stopStr}${ingErrStr}`);
  }
  if (packet.eval_peeks.length > 0) {
    lines.push(`Eval peeks: ${packet.eval_peeks.map(p => `${p.dataset_version}/${p.split_role}=${p.peek_count}`).join(', ')}`);
  }
  const sg = packet.search_guidance;
  if (sg.eval_peeks_warning) lines.push(`EVAL PEEK WARNING: ${sg.eval_peeks_warning}`);
  if (sg.duplicate_digest_warning) lines.push(`DUPLICATE WARNING: ${sg.duplicate_digest_warning}`);
  if (sg.stagnation_count >= 3) {
    lines.push(`SEARCH DIVERSITY ALERT: ${sg.stagnation_count} consecutive runs without beating current best — switch hypothesis class or backtrack to a Pareto node instead of tiny local grid steps.`);
  }
  if (sg.pareto_frontier.length > 1) {
    lines.push(`Pareto frontier (metric/speed/simplicity): ${sg.pareto_frontier.map(p => `${p.run_id}(${p.name}: ${p.metric}=${p.value}${p.wall_time_sec !== null ? `, ${p.wall_time_sec}s` : ''}${p.diff_lines !== null ? `, Δ${p.diff_lines}L` : ''})`).join(' | ')}`);
  }
  if (sg.dead_branches.length > 0) {
    lines.push(`Dead branches (avoid repeating): ${sg.dead_branches.map(d => `${d.parent_run_id} (${d.failed_or_regressed_children} failed/regressed)`).join(', ')}`);
  }
  if (sg.recent_sibling_attempts.length > 0) {
    lines.push(`Recent sibling attempts: ${sg.recent_sibling_attempts.map(s => `${s.run_id}(${s.name} ${s.status} val=${s.final_value ?? 'n/a'}${s.delta_vs_parent !== null ? ` Δ=${s.delta_vs_parent >= 0 ? '+' : ''}${Math.round(s.delta_vs_parent * 1e6) / 1e6}` : ''})`).join(' | ')}`);
  }
  if (packet.runs_tree.length > 0) {
    const hdr = packet.runs_tree_truncated ? `## runs_tree (windowed from ${packet.total_runs_in_study} total runs)` : '## runs_tree';
    lines.push('', hdr, renderBoundedRunTree(packet.runs_tree));
  }
  if (packet.latest_run?.diagnostics) {
    const d = packet.latest_run.diagnostics;
    lines.push(
      '',
      '## latest_run.diagnostics',
      JSON.stringify({
        loss_metric: d.loss_metric,
        loss_slope_overall: d.loss_slope_overall,
        loss_slope_early: d.loss_slope_early,
        loss_slope_late: d.loss_slope_late,
        ...(d.primary_metric ? { primary_metric: d.primary_metric, primary_metric_slope_overall: d.primary_metric_slope_overall } : {}),
        train_val_gap: d.train_val_gap,
        total_steps: d.total_steps,
        steps_per_sec: d.steps_per_sec,
        wall_time_sec: d.wall_time_sec,
        peak_vram_mib: d.peak_vram_mib,
        mean_gpu_util_pct: d.mean_gpu_util_pct,
        watchdog_trigger: d.watchdog_trigger,
        ...(d.error_slices?.worst_slices?.length ? { worst_error_slices: d.error_slices.worst_slices } : {}),
        flags: d.flags,
      }),
    );
  }
  if (packet.latest_run?.error_excerpt) {
    lines.push('', '## latest_run.error_excerpt', '```text', truncatePromptBlock(packet.latest_run.error_excerpt, 1500), '```');
  }
  if (packet.latest_run?.diff_excerpt) {
    lines.push('', '## latest_run.diff_excerpt', '```diff', truncatePromptBlock(packet.latest_run.diff_excerpt, 2400), '```');
  }
  if (packet.research_summary) {
    lines.push('', '## research_summary', truncatePromptBlock(packet.research_summary, 2400));
  }
  lines.push(
    '',
    'Instructions (fresh context turn — do not rely on prior chat history):',
    '1. Inspect `runs_tree`, `latest_run.diagnostics`, `latest_run.diff_excerpt`, and `research_summary` in this packet.',
    '2. Form ONE focused, falsifiable hypothesis modifying only `mutable_paths`.',
  );
  if (audience === 'agent') {
    lines.push(
      '3. Respect host permissions. Never run commands, start jobs, promote candidates or change locks.',
      '4. Return proposed runs as a JSON array in a fenced mlstack-proposal block with canonical fields (`name`, `purpose`, `parent_run_id`, `seed`, optional `parameters` / `mutable_edits` / `repeat_reason` / `annotations`). Never pass unsupported execution keys like `args`, `train_args`, `overrides`, or `changes` — edit `mutable_paths` directly. The Engine previews and validates proposals against the approved study before dispatch.',
      'If blocked, explain why and omit the proposal block.',
    );
  } else {
    lines.push(
      '3. Propose via `mlctl run propose --study <id> --name <n> --parent <id> --seed <int> --json` (or `--spec <file>` / `--spec-json <json>`), edit only `mutable_paths` inside the returned worktree, and launch via `mlctl run launch <run_id> --json`.',
      '4. Update `research/summary.md` concisely with the hypothesis and run ID. Never touch `immutable_paths` directly; use `mlctl study propose-unlock` if the evaluator/protocol itself is broken.',
    );
  }
  return lines.join('\n');
}

/**
 * Build a bounded, context-resetting per-iteration state packet for an autonomous (or interactive) study.
 * Designed so iteration #25 stays as sharp and token-bounded as iteration #1 across any agent adapter.
 */
function buildSearchContext(
  store: Store,
  study: Study,
  studyRuns: Run[],
  currentEpoch: number,
  verifyEvidence: boolean,
): {
  context: SearchStrategyContext;
  epochCompletedAll: { run: Run; val: number }[];
  bestRun: StudyStatePacket['best_run'];
  latest: Run | null;
  runById: Map<string, Run>;
  evalPeeks: EvalPeek[];
} {
  const objective = study.config?.objective;
  const sameCommand = (a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean => {
    if (!a && !b) return true;
    if (!a || !b || a.length !== b.length) return false;
    return a.every((v, i) => v === b[i]);
  };
  const hasUsableEvidence = (r: Run): boolean =>
    Boolean(r.metrics_evidence && (!verifyEvidence || evidenceState(store, r.metrics_evidence) === 'verified'));
  const eligibleEpochRuns = studyRuns.filter(
    r =>
      verifiedSearchRun(r) &&
      (r.protocol_epoch ?? 1) === currentEpoch &&
      resolveJobKind(r.spec) !== 'eval' &&
      hasUsableEvidence(r),
  );
  let rootSpec = studyRuns.find(r => r.id === study.root_run_id && (r.protocol_epoch ?? 1) === currentEpoch)?.spec;
  if (!rootSpec && study.root_run_id) {
    try {
      const adoptedRoot = store.run(study.root_run_id);
      if ((adoptedRoot.protocol_epoch ?? 1) === currentEpoch) rootSpec = adoptedRoot.spec;
    } catch { /* Missing adopted root handled by fallback. */ }
  }
  const configMatchingSpec = study.config
    ? eligibleEpochRuns.find(r =>
        (!study.config?.metric || r.spec.metric === study.config.metric) &&
        (!study.config?.direction || r.spec.direction === study.config.direction) &&
        (!study.config?.protocol || (
          r.spec.protocol.dataset === study.config.protocol.dataset &&
          r.spec.protocol.split === study.config.protocol.split &&
          r.spec.protocol.evaluation === study.config.protocol.evaluation
        )) &&
        (!study.config?.eval_command_template || sameCommand(r.spec.eval_command ?? null, study.config.eval_command_template)),
      )?.spec
    : undefined;
  const refSpec = rootSpec ?? configMatchingSpec ?? eligibleEpochRuns[0]?.spec;
  const targetMetric = study.config?.metric ?? refSpec?.metric;
  const targetDir = study.config?.direction ?? refSpec?.direction;
  const targetProtocol = study.config?.protocol ?? refSpec?.protocol;
  const targetEvalCmd = study.config?.eval_command_template ?? refSpec?.eval_command;
  const isComparableSearchRun = (run: Run): boolean => {
    if (!verifiedSearchRun(run) || resolveJobKind(run.spec) === 'eval') return false;
    if (!hasUsableEvidence(run)) return false;
    if (targetMetric && run.spec.metric !== targetMetric) return false;
    if (targetDir && run.spec.direction !== targetDir) return false;
    if (targetProtocol && (
      run.spec.protocol.dataset !== targetProtocol.dataset ||
      run.spec.protocol.split !== targetProtocol.split ||
      run.spec.protocol.evaluation !== targetProtocol.evaluation
    )) return false;
    if (refSpec && run.spec.split_digest !== refSpec.split_digest) return false;
    if ((targetEvalCmd !== undefined || refSpec) && !sameCommand(run.spec.eval_command ?? null, targetEvalCmd ?? null)) return false;
    return true;
  };
  const score = (run: Run) => isComparableSearchRun(run) ? objectiveValue(run, finalPrimaryMetric(store, run), objective) : null;
  const epochCompletedAll = eligibleEpochRuns
    .filter(isComparableSearchRun)
    .map(r => ({ run: r, val: score(r) }))
    .filter((x): x is { run: Run; val: number } => x.val !== null);
  let bestRun: StudyStatePacket['best_run'] = null;
  if (epochCompletedAll.length > 0 && targetMetric && targetDir) {
    const epochCompleted = [...epochCompletedAll];
    epochCompleted.sort((a, b) => (objective?.kind !== 'compute_at_quality' && targetDir === 'maximize' ? b.val - a.val : a.val - b.val));
    const top = epochCompleted[0]!;
    bestRun = {
      id: top.run.id,
      name: top.run.spec.name,
      metric: objective?.kind === 'compute_at_quality' ? 'wall_time_sec' : top.run.spec.metric,
      value: top.val,
      protocol_epoch: top.run.protocol_epoch ?? 1,
    };
  }
  const latest = studyRuns.at(-1) ?? null;
  const runById = new Map(studyRuns.map(r => [r.id, r]));
  for (const extraId of [study.root_run_id, study.adopted_baseline_run_id]) {
    if (extraId && !runById.has(extraId)) {
      try { const extra = store.run(extraId); if (verifiedSearchRun(extra)) runById.set(extraId, extra); } catch { /* Missing external run. */ }
    }
  }
  const evalPeeks = store.listEvalPeeks();
  return {
    context: {
      study,
      currentEpoch,
      studyRuns,
      runById,
      epochCompletedAll,
      bestRun,
      latest,
      evalPeeks,
      getPrimaryMetric: score,
    },
    epochCompletedAll,
    bestRun,
    latest,
    runById,
    evalPeeks,
  };
}

/**
 * Lightweight projection of study search guidance and independent stagnation count.
 * Avoids full state-packet assembly, filesystem diffs, worker inspection, and prompt rendering
 * so status refreshes stay fast and honor the effective search strategy.
 */
export function computeStudySearchGuidance(
  store: Store,
  studyId: string,
  options: { searchStrategy?: SearchStrategy; verifyEvidence?: boolean } = {},
): { guidance: SearchGuidance; stagnation_count: number; strategy: string } {
  const study = store.study(studyId);
  const currentEpoch = study.protocol_epoch ?? 1;
  const studyRuns = store.runsForStudy(studyId).filter(r => evaluationRole(r.spec) === 'validation' && r.kind === 'managed');
  const strategy = options.searchStrategy ?? defaultSearchStrategy;
  const { context } = buildSearchContext(store, study, studyRuns, currentEpoch, options.verifyEvidence ?? false);
  return {
    guidance: strategy.computeGuidance(context),
    stagnation_count: computeStagnationCount(context),
    strategy: strategy.name,
  };
}

export function buildStudyStatePacket(
  store: Store,
  studyId: string,
  options: BuildStudyStatePacketOptions = {},
): StudyStatePacket {
  const study: Study = store.study(studyId);
  const currentEpoch = study.protocol_epoch ?? 1;
  const maxDiffBytes = options.maxDiffBytes ?? 4000;
  const maxSummaryBytes = options.maxSummaryBytes ?? 4000;
  const strategy = options.searchStrategy ?? defaultSearchStrategy;

  const studyRuns = store.runsForStudy(studyId).filter(r => evaluationRole(r.spec) === 'validation' && r.kind === 'managed');
  const activeRunIds = studyRuns.filter(r => r.status === 'active').map(r => r.id);
  const usage = studyBudgetUsage(store, studyId);

  let locksAndBudget: StudyStatePacket['locks_and_budget'] = null;
  let slotPool: SlotPoolStatus | null = null;
  let authority: StudyAuthoritySummary | null = null;
  if (study.mode === 'autonomous' && study.config) {
    const c = study.config;
    const concurrency = resolveStudyConcurrency(c);
    slotPool = getSlotPoolStatus(store, studyId);
    authority = getStudyAuthorityStatus(store, studyId, {
      nowMs: options.nowMs,
      grantStoreDir: options.grantStoreDir,
      sandboxCapabilities: options.sandboxCapabilities,
    });
    const reserved = c.reserved_confirmations ?? 0;
    const runsRemaining = Math.max(0, c.max_runs - usage.runs_used);
    const confirmationsRemaining = Math.max(0, reserved - usage.confirmations_used);
    const explorationRemaining = Math.max(0, runsRemaining - confirmationsRemaining);
    locksAndBudget = {
      command_template: c.command_template,
      eval_command_template: c.eval_command_template ?? null,
      immutable_paths: c.immutable_paths,
      mutable_paths: c.mutable_paths,
      max_runs: c.max_runs,
      runs_used: usage.runs_used,
      runs_remaining: runsRemaining,
      reserved_confirmations: reserved,
      confirmations_used: usage.confirmations_used,
      confirmations_remaining: confirmationsRemaining,
      exploration_runs_remaining: explorationRemaining,
      max_wall_time_sec: c.max_wall_time_sec,
      max_total_wall_time_sec: c.max_total_wall_time_sec,
      wall_time_used_sec: usage.total_wall_time_sec,
      wall_time_remaining_sec: Math.max(0, Math.round((c.max_total_wall_time_sec - usage.total_wall_time_sec) * 100) / 100),
      ...(authority
        ? {
            max_elapsed_sec: authority.max_elapsed_sec,
            elapsed_started_at: authority.elapsed_started_at,
            elapsed_deadline_at: authority.elapsed_deadline_at,
            elapsed_remaining_sec: authority.elapsed_remaining_sec,
            confirmation_seeds: authority.confirmation_seeds,
            completed_confirmation_seeds: authority.completed_confirmation_seeds,
            missing_confirmation_seeds: authority.missing_confirmation_seeds,
          }
        : {}),
      promote_after_seeds: c.promote_after_seeds ?? 1,
      max_concurrent_runs: concurrency.configured_max_concurrent_runs,
      effective_max_concurrent_runs: concurrency.effective_max_concurrent_runs,
      ...(concurrency.note ? { concurrency_note: concurrency.note } : {}),
      ...(authority
        ? {
            grant_status: authority.grant_status,
            expires_at: authority.expires_at,
            isolation_mode: authority.isolation.requested_mode,
            isolation_effective: authority.isolation.effective_mode,
            isolation_degraded: authority.isolation.degraded,
          }
        : {}),
    };
  }

  const handoff = getStudyHandoffStatus(store, studyId, {
    nowMs: options.nowMs,
    grantStoreDir: options.grantStoreDir,
    sandboxCapabilities: options.sandboxCapabilities,
    transitionLimit: 10,
  });
  const workflowMode = resolveStudyWorkflowMode(study);
  let nextAction: StudyNextAction = 'ready_for_iteration';
  let nextReason = 'Ready for next hypothesis and run proposal.';
  if (hasPendingStudyUnlock(study)) {
    nextAction = 'paused_awaiting_unlock';
    nextReason =
      study.status && study.status !== 'paused_awaiting_approval' && study.status !== 'active'
        ? `Study is ${study.status} with a pending human unlock approval (${study.pending_unlock?.reason ?? 'unlock pending'}).`
        : `Paused awaiting human unlock approval (${study.pending_unlock?.reason ?? 'unlock pending'}).`;
  } else if (study.status === 'paused') {
    nextAction = 'paused';
    nextReason = `Study paused (${study.paused_reason ?? 'paused by user'}). Steer and resume to continue.`;
  } else if (study.status && study.status !== 'active') {
    nextAction = 'study_inactive';
    nextReason = `Study status is ${study.status}.`;
  } else if (handoff.unreconciled_job_ids.length || studyRuns.some(r => needsWorkerReview(store.jobFor(r.id)))) {
    nextAction = 'unreconciled_jobs';
    nextReason = 'Worker outcome unknown. Inspect study show and run logs before continuing. No automatic relaunch.';
  } else if (study.config && (workflowMode !== 'autonomous' || study.mode !== 'autonomous')) {
    nextAction = 'returned_to_interactive';
    nextReason = `Study workflow is currently in ${workflowMode} mode (authority: ${handoff.authority_mode}). Hand off to autonomous mode before unattended dispatch.`;
  } else if (study.mode === 'autonomous' && authority && authority.grant_status === 'revoked') {
    nextAction = 'grant_revoked';
    nextReason = `Study grant was revoked${authority.revoked_reason ? ` (${authority.revoked_reason})` : ''}. Future dispatch is blocked while active jobs finish cleanly.`;
  } else if (study.mode === 'autonomous' && authority && authority.grant_status === 'expired') {
    nextAction = 'grant_expired';
    nextReason = `Autonomous study grant expired at ${authority.expires_at ?? 'expiry time'}. Re-approve the study to continue.`;
  } else if (
    study.mode === 'autonomous' &&
    Boolean(study.config?.approved_at && study.config.approval_digest) &&
    authority?.grant_status === 'missing_external_grant' &&
    locksAndBudget &&
    (locksAndBudget.runs_remaining <= 0 || locksAndBudget.wall_time_remaining_sec <= 0) &&
    activeRunIds.length === 0
  ) {
    // Historical / read-only replay of an already-exhausted pre-R2 study: preserve budget_exhausted
    // summary without ever inferring an active host grant (authority.grant_status remains missing_external_grant).
    nextAction = 'budget_exhausted';
    nextReason = `Study budget exhausted (runs_remaining=${locksAndBudget.runs_remaining}, wall_time_remaining_sec=${locksAndBudget.wall_time_remaining_sec}).`;
  } else if (
    study.mode === 'autonomous' &&
    (!study.config?.approved_at ||
      !study.config.approval_digest ||
      (authority && authority.grant_status !== 'active'))
  ) {
    nextAction = 'needs_approval';
    nextReason =
      authority?.blocking_reasons[0] ??
      'Autonomous study requires study-level approval (`mlctl study approve <study_id> --dialog`).';
  } else if (study.mode === 'autonomous' && authority && !authority.isolation.ok) {
    nextAction = 'isolation_unavailable';
    nextReason =
      `Required worker isolation (sandbox.mode="required") unavailable (${authority.isolation.fallback_reason ?? 'bwrap unavailable'}). ${authority.isolation.remedy ?? ''}`.trim();
  } else if (
    locksAndBudget &&
    (locksAndBudget.runs_remaining <= 0 ||
      locksAndBudget.wall_time_remaining_sec <= 0 ||
      (locksAndBudget.elapsed_remaining_sec !== null &&
        locksAndBudget.elapsed_remaining_sec !== undefined &&
        locksAndBudget.elapsed_remaining_sec <= 0))
  ) {
    if (activeRunIds.length > 0) {
      nextAction = 'awaiting_active_run';
      nextReason = `Active run(s) still running while run/wall/elapsed budget reached: ${activeRunIds.join(', ')}.`;
    } else {
      nextAction = 'budget_exhausted';
      nextReason = `Study budget exhausted (runs_remaining=${locksAndBudget.runs_remaining}, wall_time_remaining_sec=${locksAndBudget.wall_time_remaining_sec}${locksAndBudget.max_elapsed_sec != null ? `, elapsed_remaining_sec=${locksAndBudget.elapsed_remaining_sec ?? 0}` : ''}).`;
    }
  } else if (activeRunIds.length > 0 && (!slotPool || slotPool.free_slots <= 0)) {
    nextAction = 'awaiting_active_run';
    nextReason = `All execution slots occupied by active run(s): ${activeRunIds.join(', ')}.`;
  }

  // Find best completed run in current protocol_epoch on a consistent comparable validation basis.
  const {
    context: searchContext,
    bestRun,
    latest,
    runById,
    evalPeeks,
  } = buildSearchContext(store, study, studyRuns, currentEpoch, true);
  const latestJob = latest ? store.jobFor(latest.id) : undefined;
  const latestRun: StudyStatePacket['latest_run'] = latest ? {
    id: latest.id,
    name: latest.spec.name,
    status: latest.status,
    protocol_epoch: latest.protocol_epoch ?? 1,
    final_value: finalPrimaryMetric(store, latest),
    stop_reason: latestJob?.reason ?? null,
    ingestion_error: latest.ingestion_error ?? null,
    error_excerpt: readBoundedErrorExcerpt(store, latest, 1500),
    diagnostics: latest.diagnostics ?? null,
    diff_excerpt: readBoundedDiff(store, latest, maxDiffBytes),
  } : null;

  const fullTree = buildRunTree(store, studyId, studyRuns);
  const searchGuidance = strategy.computeGuidance(searchContext);

  // Window runs_tree for studies with >24 runs so packet stays bounded at 100+ runs.
  const keepIds = new Set<string>();
  const addAncestry = (runId: string | null | undefined) => {
    let cur = runId ?? null;
    while (cur && !keepIds.has(cur)) {
      keepIds.add(cur);
      cur = runById.get(cur)?.parent_run_id ?? null;
    }
  };
  addAncestry(study.root_run_id);
  addAncestry(bestRun?.id);
  for (const p of searchGuidance.pareto_frontier) addAncestry(p.run_id);
  for (const r of studyRuns.slice(-8)) addAncestry(r.id);
  const windowed = windowRunTree(fullTree, keepIds, 24);

  const resolvedBase = resolveCurrentEpochBaselineIds(store, study);
  const promotableCandidates = findPromotableCandidates(store, studyId, undefined, {
    allowBaselineEstablishment: resolvedBase.baselineIds.length === 0 && resolvedBase.missingIds.length === 0,
  });
  let budgetSummary: StudyBudgetSummary | null = null;
  if (nextAction === 'budget_exhausted') {
    if (promotableCandidates.length > 0) {
      const top = promotableCandidates[0]!;
      const establishFlag = top.promotion_kind === 'baseline_establishment' ? ' --establish-baseline' : '';
      budgetSummary = {
        best_run: bestRun,
        root_run_id: study.root_run_id ?? null,
        unpromoted_eligible_candidates: promotableCandidates,
        recommended_next_command: `mlctl study promote ${study.id} --runs ${top.run_ids.join(',')}${establishFlag} --json`,
        reconciliation_note: `Budget exhausted with ${promotableCandidates.length} unpromoted eligible candidate group(s); top candidate ${top.representative_name} (${top.representative_run_id}) ${top.promotion_kind === 'baseline_establishment' ? 'is ready to establish the initial baseline' : 'beats baseline'}. Promotion is not automatic; review and run the recommended command.`,
      };
    } else if (bestRun && bestRun.id !== study.root_run_id) {
      budgetSummary = {
        best_run: bestRun,
        root_run_id: study.root_run_id ?? null,
        unpromoted_eligible_candidates: [],
        recommended_next_command: `mlctl report ${study.id} --json`,
        reconciliation_note: `Budget exhausted; best observed run ${bestRun.id} (${bestRun.name}, ${bestRun.metric}=${bestRun.value}) has not met promotion criteria. Review the study report before deciding next steps.`,
      };
    } else {
      budgetSummary = {
        best_run: bestRun,
        root_run_id: study.root_run_id ?? null,
        unpromoted_eligible_candidates: [],
        recommended_next_command: `mlctl report ${study.id} --json`,
        reconciliation_note: 'Budget exhausted with no unpromoted eligible candidates. Review the study report.',
      };
    }
  }

  const nowMs = Date.now();
  const unconsumedSteering = (study.steering_notes ?? []).filter(n => {
    if (n.consumed_at) return false;
    if (n.expires_at && Number.isFinite(Date.parse(n.expires_at)) && nowMs > Date.parse(n.expires_at)) {
      return false;
    }
    if (
      n.source === 'agent_advisory' &&
      typeof n.protocol_epoch === 'number' &&
      n.protocol_epoch !== currentEpoch
    ) {
      return false;
    }
    return true;
  });
  const recentCheckpoints: CheckpointRef[] = [];
  for (const r of studyRuns.slice(-8)) {
    for (const ckpt of r.checkpoints ?? []) {
      recentCheckpoints.push(ckpt);
    }
  }

  const basePacket: Omit<StudyStatePacket, 'prompt'> = {
    schema_version: 1,
    research: researchContext(store, studyId, studyRuns),
    iteration: usage.runs_used + 1,
    can_continue: nextAction === 'ready_for_iteration',
    next_action: nextAction,
    next_action_reason: nextReason,
    study: {
      id: study.id,
      title: study.title,
      hypothesis: study.hypothesis,
      mode: study.mode ?? 'interactive',
      workflow_mode: workflowMode,
      authority_mode: handoff.authority_mode,
      status: study.status ?? 'active',
      protocol_epoch: currentEpoch,
      root_run_id: study.root_run_id ?? null,
      original_baseline_run_ids: handoff.original_baseline_run_ids,
      base_ref: study.base_ref ?? null,
    },
    handoff,
    locks_and_budget: locksAndBudget,
    ...(authority ? { authority } : {}),
    active_run_ids: activeRunIds,
    ...(slotPool ? { slot_pool: slotPool } : {}),
    ...(unconsumedSteering.length > 0 ? { steering_notes: unconsumedSteering } : {}),
    ...(recentCheckpoints.length > 0 ? { recent_checkpoints: recentCheckpoints.slice(-8) } : {}),
    best_run: bestRun,
    latest_run: latestRun,
    total_runs_in_study: studyRuns.length,
    runs_tree_truncated: windowed.truncated,
    runs_tree: windowed.nodes,
    promotable_candidates: promotableCandidates,
    ...(budgetSummary ? { budget_summary: budgetSummary } : {}),
    search_guidance: searchGuidance,
    eval_peeks: evalPeeks,
    research_summary: readBoundedResearchSummary(store.root, maxSummaryBytes),
  };

  return {
    ...basePacket,
    prompt: renderFreshTurnPrompt(basePacket, options.promptAudience),
  };
}

/** Format a human-readable confirmation prompt for reviewing a pending unlock patch (UI modal / CLI). */
export function formatUnlockReviewPrompt(store: Store, study: Study, maxPatchBytes = 4000): string {
  if (!study.pending_unlock) {
    throw new Error('Study has no pending unlock proposal to review');
  }
  const proposal = study.pending_unlock;
  const oldEpoch = study.protocol_epoch ?? 1;
  const patchAbs = resolve(store.root, proposal.patch_path);
  const preview = existsSync(patchAbs) ? readTail(patchAbs, maxPatchBytes).text : '(patch file missing)';
  return [
    `Approve immutable_paths unlock for study ${study.id} (${study.title})?`,
    `Protocol epoch bump: ${oldEpoch} -> ${oldEpoch + 1} (pre-fix vs post-fix runs become not_directly_comparable)`,
    `Reason: ${proposal.reason}`,
    `Proposed by: ${proposal.proposed_by} at ${proposal.proposed_at}`,
    `Patch: ${proposal.patch_path} (sha256: ${proposal.patch_sha256})`,
    '',
    'Patch preview:',
    preview,
  ].join('\n');
}
