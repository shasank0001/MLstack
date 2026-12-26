import type { SteeringNote } from '@mlstack/contracts';
import type { RunTreeNode } from '@mlstack/evaluate';

const DEFAULT_SUMMARY_MAX_BYTES = 2048;
const RAW_EXCERPT_SUMMARY_MAX_BYTES = 4096;

/**
 * Truncate a UTF-8 string so its byte length is strictly `<= maxBytes` without splitting
 * multi-byte UTF-8 sequences or UTF-16 surrogate pairs.
 */
export function truncateUtf8(input: string, maxBytes: number, suffix = '…'): string {
  const limit = Math.max(0, Math.floor(maxBytes));
  if (Buffer.byteLength(input, 'utf8') <= limit) return input;
  if (limit === 0) return '';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (limit <= suffixBytes) {
    let out = '';
    for (const ch of input) {
      if (Buffer.byteLength(out + ch, 'utf8') > limit) break;
      out += ch;
    }
    return out;
  }
  const target = limit - suffixBytes;
  let bytes = 0;
  let end = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > target) break;
    bytes += chBytes;
    end += ch.length;
  }
  return input.slice(0, end) + suffix;
}

/**
 * Sanitize and JSON-quote an untrusted scalar string so embedded newlines, carriage returns,
 * tabs, or control characters can never forge extra lines in plain-text model summaries.
 */
function safeQuoted(v: unknown, maxBytes = 120): string {
  const raw = String(v ?? '')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .trim();
  return JSON.stringify(truncateUtf8(raw, maxBytes));
}

function safeToken(v: unknown, maxBytes = 64): string {
  const raw = String(v ?? '')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .trim();
  return truncateUtf8(raw, maxBytes);
}

function fmtNum(v: unknown, digits = 4): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return Math.abs(v) >= 100 ? v.toFixed(2) : v.toFixed(digits);
}

function shellPreview(argv: unknown): string {
  if (!Array.isArray(argv) || argv.length === 0) return '';
  return argv
    .map(arg => {
      const s = String(arg ?? '').replace(/[\r\n\x00]+/g, ' ');
      if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
      return `'${s.replace(/'/g, `'\\''`)}'`;
    })
    .join(' ');
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/**
 * Paginate a lineage forest deterministically in pre-order (breadth-stable per sibling list),
 * bounding total returned nodes for 100- and 1,000-run studies while preserving parent→child
 * nesting for every included node.
 */
export function paginateRunTree(
  roots: RunTreeNode[],
  options: { limit?: number; offset?: number } = {},
): {
  tree: RunTreeNode[];
  total_nodes: number;
  returned_nodes: number;
  limit: number;
  offset: number;
  truncated: boolean;
  has_more: boolean;
} {
  const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));

  let total = 0;
  const includedIds = new Set<string>();
  const countAndMark = (nodes: RunTreeNode[]) => {
    for (const n of nodes) {
      const idx = total++;
      if (idx >= offset && includedIds.size < limit) {
        includedIds.add(n.id);
      }
      if (n.children.length > 0) countAndMark(n.children);
    }
  };
  countAndMark(roots);

  if (offset === 0 && total <= limit) {
    return {
      tree: roots,
      total_nodes: total,
      returned_nodes: total,
      limit,
      offset,
      truncated: false,
      has_more: false,
    };
  }

  const rebuild = (nodes: RunTreeNode[]): RunTreeNode[] => {
    const out: RunTreeNode[] = [];
    for (const n of nodes) {
      const keptChildren = rebuild(n.children);
      if (includedIds.has(n.id)) {
        out.push({ ...n, children: keptChildren });
      } else if (keptChildren.length > 0) {
        out.push(...keptChildren);
      }
    }
    return out;
  };

  const tree = rebuild(roots);
  const returnedNodes = includedIds.size;
  return {
    tree,
    total_nodes: total,
    returned_nodes: returnedNodes,
    limit,
    offset,
    truncated: returnedNodes < total,
    has_more: offset + returnedNodes < total,
  };
}

/**
 * Strictly enforce `Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes` on
 * `mlstack_study_next_packet` structured payloads, progressively trimming optional fields
 * and falling back to a guaranteed minimal bounded envelope for extreme inputs (such as
 * very long Unicode titles/hypotheses or tiny `max_bytes`).
 */
export function enforcePacketByteBudget(
  projected: Record<string, unknown>,
  maxBytes: number,
): Record<string, unknown> {
  const limit = Math.max(64, Math.floor(maxBytes));
  const truncatedFields: string[] = Array.isArray(projected.truncated_fields)
    ? [...(projected.truncated_fields as string[])]
    : [];
  const out: Record<string, unknown> = { ...projected, truncated_fields: truncatedFields };

  const sizeOf = (obj: Record<string, unknown> = out) =>
    Buffer.byteLength(JSON.stringify(obj), 'utf8');
  const markTrunc = (field: string) => {
    if (!truncatedFields.includes(field)) truncatedFields.push(field);
    out.truncated = true;
  };

  const latest = asObj(out.latest_run);
  const hasLatest = out.latest_run && typeof out.latest_run === 'object';

  if (sizeOf() > limit && out.research_summary) {
    out.research_summary = null;
    markTrunc('research_summary');
  }
  if (sizeOf() > limit && hasLatest && latest.diff_excerpt) {
    latest.diff_excerpt = null;
    markTrunc('latest_run.diff_excerpt');
  }
  if (sizeOf() > limit && hasLatest && latest.error_excerpt) {
    latest.error_excerpt = null;
    markTrunc('latest_run.error_excerpt');
  }
  if (sizeOf() > limit && Array.isArray(out.runs_tree) && out.runs_tree.length > 0) {
    out.runs_tree = [];
    out.runs_tree_truncated = true;
    markTrunc('runs_tree');
  }
  if (sizeOf() > limit && Array.isArray(out.recent_checkpoints) && out.recent_checkpoints.length > 0) {
    out.recent_checkpoints = [];
    markTrunc('recent_checkpoints');
  }
  if (sizeOf() > limit && Array.isArray(out.eval_peeks) && out.eval_peeks.length > 0) {
    out.eval_peeks = [];
    markTrunc('eval_peeks');
  }
  if (sizeOf() > limit && hasLatest && latest.diagnostics) {
    latest.diagnostics = null;
    markTrunc('latest_run.diagnostics');
  }
  if (sizeOf() > limit && out.search_guidance) {
    out.search_guidance = null;
    markTrunc('search_guidance');
  }
  if (sizeOf() > limit && Array.isArray(out.promotable_candidates) && out.promotable_candidates.length > 0) {
    out.promotable_candidates = [];
    markTrunc('promotable_candidates');
  }
  if (sizeOf() > limit && Array.isArray(out.advisory_notes) && out.advisory_notes.length > 0) {
    out.advisory_notes = [];
    markTrunc('advisory_notes');
  }
  if (sizeOf() > limit && out.budget_summary) {
    out.budget_summary = null;
    markTrunc('budget_summary');
  }
  if (sizeOf() > limit && Array.isArray(out.human_steering_notes) && out.human_steering_notes.length > 0) {
    out.human_steering_notes = (out.human_steering_notes as SteeringNote[]).slice(-3).map(n => ({
      ...n,
      note: truncateUtf8(n.note, 120),
    }));
    markTrunc('human_steering_notes');
  }
  if (sizeOf() > limit && out.locks_and_budget) {
    out.locks_and_budget = null;
    markTrunc('locks_and_budget');
  }
  if (sizeOf() > limit && Array.isArray(out.human_steering_notes) && out.human_steering_notes.length > 0) {
    out.human_steering_notes = [];
    markTrunc('human_steering_notes');
  }

  // Hard tail trimming for core fields (e.g. very long Unicode hypothesis/title).
  if (sizeOf() > limit && out.slot_pool) {
    out.slot_pool = null;
    markTrunc('slot_pool');
  }
  if (sizeOf() > limit && out.latest_run) {
    out.latest_run = null;
    markTrunc('latest_run');
  }
  if (sizeOf() > limit && out.best_run) {
    out.best_run = null;
    markTrunc('best_run');
  }
  if (sizeOf() > limit && Array.isArray(out.active_run_ids) && out.active_run_ids.length > 0) {
    out.active_run_ids = [];
    markTrunc('active_run_ids');
  }
  if (sizeOf() > limit && typeof out.next_action_reason === 'string' && out.next_action_reason.length > 80) {
    out.next_action_reason = truncateUtf8(out.next_action_reason, 80);
    markTrunc('next_action_reason');
  }
  if (sizeOf() > limit && out.study && typeof out.study === 'object') {
    const studyCopy = { ...(out.study as Record<string, unknown>) };
    if (typeof studyCopy.hypothesis === 'string' && Buffer.byteLength(studyCopy.hypothesis, 'utf8') > 160) {
      studyCopy.hypothesis = truncateUtf8(studyCopy.hypothesis, 160);
      out.study = studyCopy;
      markTrunc('study.hypothesis');
    }
    if (sizeOf() > limit && typeof studyCopy.title === 'string' && Buffer.byteLength(studyCopy.title, 'utf8') > 80) {
      studyCopy.title = truncateUtf8(studyCopy.title, 80);
      out.study = studyCopy;
      markTrunc('study.title');
    }
    if (sizeOf() > limit && typeof studyCopy.hypothesis === 'string') {
      studyCopy.hypothesis = '';
      out.study = studyCopy;
      markTrunc('study.hypothesis');
    }
  }

  // Final guaranteed minimal envelope strictly bounded `<= limit` (including tiny direct-caller caps like 256 B).
  if (sizeOf() > limit) {
    const studyObj = asObj(out.study);
    const minimal: Record<string, unknown> = {
      schema_version: out.schema_version ?? 1,
      snapshot_id: out.snapshot_id ?? null,
      high_water_seq: out.high_water_seq ?? 0,
      study: {
        id: studyObj.id ?? null,
        status: studyObj.status ?? null,
        protocol_epoch: studyObj.protocol_epoch ?? 1,
      },
      can_continue: Boolean(out.can_continue),
      next_action: out.next_action ?? null,
      truncated: true,
      budget_enforced: true,
      truncated_fields: truncatedFields.slice(0, 8),
    };
    while (sizeOf(minimal) > limit && Array.isArray(minimal.truncated_fields) && minimal.truncated_fields.length > 0) {
      (minimal.truncated_fields as string[]).pop();
    }
    if (sizeOf(minimal) > limit) delete minimal.truncated_fields;
    if (sizeOf(minimal) > limit && typeof minimal.snapshot_id === 'string') {
      minimal.snapshot_id = truncateUtf8(minimal.snapshot_id, 16, '');
    }
    if (sizeOf(minimal) > limit) delete minimal.snapshot_id;
    if (sizeOf(minimal) > limit) delete minimal.high_water_seq;
    if (sizeOf(minimal) > limit) delete minimal.schema_version;
    if (sizeOf(minimal) > limit) {
      return {
        study_id: typeof studyObj.id === 'string' ? truncateUtf8(studyObj.id, 32, '') : null,
        truncated: true,
        budget_enforced: true,
      };
    }
    return minimal;
  }

  return out;
}

/**
 * Produce a concise, model-friendly text summary for MCP `content[0].text` without
 * duplicating the full JSON object already returned in `structuredContent`.
 * Untrusted experiment-provided scalars are JSON-quoted onto single lines so they cannot
 * forge synthetic lines or instructions.
 */
export function summarizeToolPayload(
  toolName: string,
  payload: unknown,
  maxBytes?: number,
): string {
  const isRawExcerptTool = toolName === 'mlstack_run_diff' || toolName === 'mlstack_logs';
  const budget = Math.max(
    128,
    Math.floor(maxBytes ?? (isRawExcerptTool ? RAW_EXCERPT_SUMMARY_MAX_BYTES : DEFAULT_SUMMARY_MAX_BYTES)),
  );
  const p = asObj(payload);
  const lines: string[] = [];

  switch (toolName) {
    case 'mlstack_status': {
      if (p.initialized === false) {
        lines.push(`MLStack uninitialized at ${safeQuoted(p.project_root, 160)}`);
        if (p.git_worktree_of) lines.push(`git_worktree_of: ${safeQuoted(p.git_worktree_of, 160)}`);
        if (p.hint) lines.push(`hint: ${safeQuoted(p.hint, 240)}`);
        break;
      }
      const studies = asArr(p.studies);
      const activeRuns = asArr(p.active_runs);
      const primary = asObj(p.primary_result);
      lines.push(
        `MLStack status (${safeToken(p.scope ?? 'project')}): ${studies.length} study(s), ${String(p.total_runs ?? p.runs_count ?? 0)} run(s), ${activeRuns.length} active.`,
      );
      if (primary.metric) {
        lines.push(
          `Latest primary: ${safeQuoted(primary.metric, 48)}=${fmtNum(primary.value)} (${safeQuoted(primary.run_name ?? primary.run_id ?? '', 64)}${typeof primary.delta_vs_baseline === 'number' ? `, delta=${primary.delta_vs_baseline >= 0 ? '+' : ''}${fmtNum(primary.delta_vs_baseline)}` : ''}).`,
        );
      }
      const recent = asArr(p.recent_runs).slice(0, 5);
      for (const r of recent) {
        const ro = asObj(r);
        const fm = asObj(ro.final_metric);
        lines.push(
          `- ${safeToken(ro.id)} ${safeQuoted(ro.name, 64)} [${safeToken(ro.status)}] ${fm.value !== undefined ? `${safeQuoted(ro.metric, 40)}=${fmtNum(fm.value)}` : ''}`.trim(),
        );
      }
      if (p.runs_has_more) lines.push('More runs exist; see structuredContent or call mlstack_study_show with runs_offset.');
      break;
    }

    case 'mlstack_doctor': {
      const proj = asObj(p.project);
      const git = asObj(p.git);
      const daemon = asObj(p.daemon);
      const gpus = asArr(p.gpus);
      const trust = asObj(p.remote_approver_trust);
      lines.push(
        `Doctor (${safeToken(p.hostname ?? 'host')}): initialized=${String(proj.initialized)} · git=${safeToken(git.branch ?? 'n/a')}@${safeToken(git.head_sha ?? 'n/a', 12)} · gpus=${gpus.length} · daemon=${daemon.running ? 'running' : 'stopped'} · trusted_approvers=${String(trust.key_count ?? 0)}.`,
      );
      const warnings = asArr(p.warnings);
      if (warnings.length > 0) {
        lines.push(`warnings (${warnings.length}): ${warnings.slice(0, 3).map(w => safeQuoted(w, 120)).join('; ')}`);
      }
      break;
    }

    case 'mlstack_study_readiness': {
      const checks = asArr(p.checks);
      const failed = checks.filter(c => asObj(c).status === 'fail');
      lines.push(
        `Readiness (${safeToken(p.study_id ?? '')}): ${safeToken(p.readiness ?? 'unknown')} · ready_for_auto_mode=${String(p.ready_for_auto_mode)} · ${failed.length} blocker(s).`,
      );
      for (const f of failed.slice(0, 4)) {
        const fo = asObj(f);
        lines.push(`- [fail] ${safeQuoted(fo.label ?? fo.id, 48)}: ${safeQuoted(fo.message, 120)}`);
      }
      break;
    }

    case 'mlstack_study_show': {
      const study = asObj(p.study);
      const handoff = asObj(p.handoff);
      if (handoff.workflow_mode) lines.push(`Workflow ${safeToken(handoff.workflow_mode)} · authority ${safeToken(handoff.authority_mode)} · last transition ${safeToken(asObj(handoff.last_transition).reason_code ?? 'none')}`);
      const state = asObj(p.state_summary);
      const counts = asObj(p.run_status_counts);
      const primary = asObj(p.primary_result);
      const recent = asArr(p.recent_runs);
      lines.push(
        `Study ${safeToken(study.id)} (${safeQuoted(study.title, 80)}) · mode=${safeToken(study.mode)} · status=${safeToken(study.status)} · epoch=${String(study.protocol_epoch ?? 1)}`,
      );
      lines.push(
        `Runs: ${String(p.total_runs ?? recent.length)} total (${String(counts.completed ?? 0)} completed, ${String(counts.active ?? 0)} active, ${String(counts.proposed ?? 0)} proposed, ${String(counts.failed ?? 0)} failed). Showing ${recent.length} (offset=${String(p.runs_offset ?? 0)}${p.has_more_runs ? ', has_more=true' : ''}).`,
      );
      if (primary.metric) {
        lines.push(`Primary: ${safeQuoted(primary.metric, 48)}=${fmtNum(primary.value)} (${safeQuoted(primary.run_name ?? '', 64)}).`);
      }
      if (state.controller_loop_active) lines.push('Auto Mode controller loop is active.');
      const readiness = asObj(p.readiness);
      if (readiness.readiness) lines.push(`Readiness: ${safeToken(readiness.readiness)}`);
      break;
    }

    case 'mlstack_study_control': {
      const study = asObj(p.study);
      lines.push(
        `Study control (${safeToken(p.action)}): study=${safeToken(study.id ?? p.study_id)} · status=${safeToken(study.status ?? 'ok')}${p.controller_stopped ? ' · controller_stopped=true' : ''}.`,
      );
      if (p.note) lines.push(`note: ${safeQuoted(p.note, 180)}`);
      break;
    }

    case 'mlstack_run_cancel': {
      lines.push(
        `Cancel requested for run ${safeToken(p.run_id)}: cancel_requested=${String(p.cancel_requested)} · job_status=${safeToken(p.status)}.`,
      );
      break;
    }

    case 'mlstack_run_import': {
      const run = asObj(p.run);
      lines.push(
        `Imported run ${safeToken(run.id)} (${safeQuoted(asObj(run.spec).name, 64)}): provenance=${safeToken(run.evidence_provenance)} · status=${safeToken(run.status)} (not eligible for promotion without reproduction).`,
      );
      break;
    }

    case 'mlstack_run_tree': {
      lines.push(
        `Lineage tree${p.study_id ? ` for ${safeToken(p.study_id)}` : ''}: ${String(p.returned_nodes ?? 0)} of ${String(p.total_nodes ?? 0)} node(s) (offset=${String(p.offset ?? 0)}, limit=${String(p.limit ?? 100)}${p.has_more ? ', has_more=true' : ''}).`,
      );
      const roots = asArr(p.tree).slice(0, 8);
      for (const r of roots) {
        const n = asObj(r);
        lines.push(
          `- ${safeToken(n.id)} ${safeQuoted(n.name, 64)} [${safeToken(n.status)}] ${n.final_value != null ? `${safeQuoted(n.metric, 40)}=${fmtNum(n.final_value)}` : ''}`.trim(),
        );
      }
      if (p.truncated) lines.push('Tree paginated; pass offset/limit to fetch additional nodes.');
      break;
    }

    case 'mlstack_run_show': {
      const run = asObj(p.run);
      const outcomes = asObj(p.outcomes);
      const proc = asObj(outcomes.process);
      const ing = asObj(outcomes.ingestion);
      const cap = asObj(outcomes.capture);
      const pub = asObj(outcomes.publication);
      lines.push(
        `Run ${safeToken(p.run_id ?? run.id)} (${safeQuoted(asObj(run.spec).name, 64)}) · settled=${String(p.settled)} · process=${safeToken(proc.run_status ?? run.status)}${proc.exit_code != null ? `(exit ${String(proc.exit_code)})` : ''} · ingestion=${safeToken(ing.status)}(${String(ing.points_count ?? 0)} pts) · capture=${safeToken(cap.status)} · mlflow=${pub.mlflow_error ? 'error' : pub.mlflow ? 'synced' : 'none'}`,
      );
      if (ing.error) lines.push(`ingestion_error: ${safeQuoted(ing.error, 160)}`);
      if (cap.error) lines.push(`capture_error: ${safeQuoted(cap.error, 160)}`);
      if (pub.mlflow_error) lines.push(`mlflow_error: ${safeQuoted(pub.mlflow_error, 160)}`);
      if (p.metrics_truncated) {
        lines.push(`metrics truncated to latest ${asArr(p.metrics).length} of ${String(p.metrics_total_count)} points.`);
      }
      break;
    }

    case 'mlstack_run_propose':
    case 'mlstack_study_create':
    case 'mlstack_study_protocol_change_propose':
    case 'mlstack_checkpoint_eval': {
      const ha = asObj(p.human_approval);
      const ra = asObj(ha.remote_approval);
      const study = asObj(p.study);
      const targetId = safeToken(p.run_id ?? p.study_id ?? study.id ?? '');
      if (toolName === 'mlstack_checkpoint_eval' && Array.isArray(p.checkpoints)) {
        lines.push(
          `Checkpoints: ${asArr(p.checkpoints).length} saved, ${asArr(p.eval_runs).length} eval run(s). See structuredContent for full list.`,
        );
        break;
      }
      lines.push(
        `${toolName}: target=${targetId} · status=${safeToken(p.status ?? study.status ?? 'ok')}${p.source_digest ? ` · source_digest=${safeToken(p.source_digest, 12)}` : ''}`,
      );
      if (Array.isArray(ha.argv) && ha.argv.length > 0) {
        lines.push(`human_approval.argv: ${shellPreview(ha.argv)}`);
      }
      if (ra.challenge_id) {
        lines.push(`remote_challenge: ${safeToken(ra.challenge_id)} (expires ${safeToken(ra.expires_at)})`);
        if (Array.isArray(ra.local_approve_argv)) {
          lines.push(`remote_approve.argv: ${shellPreview(ra.local_approve_argv)}`);
        }
      }
      break;
    }

    case 'mlstack_compare': {
      const ci = asObj(p.bootstrap_ci);
      const nVal = typeof p.n === 'number' ? p.n : 0;
      const pLabel = nVal > 12 ? 'mc p' : 'exact p';
      const ciStr =
        typeof ci.lower === 'number' && typeof ci.upper === 'number'
          ? `[${fmtNum(ci.lower)}, ${fmtNum(ci.upper)}]`
          : `omitted (${safeQuoted(p.ci_omitted_reason ?? 'n < 5', 80)})`;
      lines.push(
        `Compare (${safeQuoted(p.metric, 48)}, ${safeToken(p.direction)}): ${safeToken(p.compatibility)} · tier=${safeToken(p.comparability_tier)} · n=${nVal} (${p.paired ? 'paired' : 'unpaired'})`,
      );
      lines.push(
        `baseline=${fmtNum(p.baseline_mean)} · candidate=${fmtNum(p.candidate_mean)} · delta=${typeof p.delta === 'number' ? `${p.delta >= 0 ? '+' : ''}${fmtNum(p.delta)}` : '—'} · 95% CI=${ciStr}`,
      );
      lines.push(
        `P(improve)=${fmtNum(p.probability_of_improvement, 3)} · ${pLabel}=${fmtNum(p.paired_permutation_p_value, 4)}${p.min_achievable_permutation_p_value != null ? ` (min achievable=${fmtNum(p.min_achievable_permutation_p_value, 4)})` : ''}`,
      );
      const reasons = asArr(p.reasons);
      const warnings = asArr(p.warnings);
      if (reasons.length > 0) lines.push(`reasons: ${reasons.slice(0, 4).map(r => safeQuoted(r, 120)).join('; ')}`);
      if (warnings.length > 0) lines.push(`warnings: ${warnings.slice(0, 4).map(w => safeQuoted(w, 120)).join('; ')}`);
      break;
    }

    case 'mlstack_decision_preview':
    case 'mlstack_decision_report': {
      const rep = asObj(p.report);
      const base = asObj(rep.baseline_run);
      const rec = asObj(rep.recommended_run);
      const cmp = asObj(rep.comparison);
      const ha = asObj(p.human_apply ?? p.human_approval);
      lines.push(
        `Decision (${safeToken(rep.study_id)}): baseline=${base.id ? `${safeQuoted(base.name ?? base.id, 64)} (${fmtNum(base.value)})` : 'none'} · recommended=${rec.id ? `${safeQuoted(rec.name ?? rec.id, 64)} (${fmtNum(rec.value)}, delta=${typeof rec.delta_vs_baseline === 'number' ? `${rec.delta_vs_baseline >= 0 ? '+' : ''}${fmtNum(rec.delta_vs_baseline)}` : '—'})` : 'none'}`,
      );
      if (cmp.compatibility) {
        lines.push(
          `Comparison: ${safeToken(cmp.compatibility)} / ${safeToken(cmp.comparability_tier)} · n=${String(cmp.n ?? 0)} (${cmp.paired ? 'paired' : 'unpaired'})`,
        );
      }
      const caveats = asArr(rep.caveats);
      if (caveats.length > 0) {
        lines.push(`Caveats (${caveats.length}): ${caveats.slice(0, 4).map(c => safeQuoted(c, 120)).join(' | ')}`);
      }
      if (p.patch_bytes) {
        lines.push(
          `Patch (untrusted_output): ${String(p.patch_returned_bytes ?? p.patch_bytes)} of ${String(p.patch_bytes)} bytes${p.patch_truncated ? ' (truncated)' : ''} (see structuredContent.patch).`,
        );
      }
      if (Array.isArray(ha.argv) && ha.argv.length > 0) {
        lines.push(`human_apply.argv: ${shellPreview(ha.argv)}`);
      } else if (rep.apply_command) {
        lines.push(`apply_command: ${safeToken(rep.apply_command, 220)}`);
      }
      break;
    }

    case 'mlstack_run_diff': {
      const stats = asObj(p.diff_stats);
      lines.push(
        `Diff for ${safeToken(p.run_id)} [untrusted_output]: files=${String(stats.files_changed ?? '—')} +${String(stats.lines_added ?? 0)}/-${String(stats.lines_removed ?? 0)} · ${String(p.patch_returned_bytes ?? 0)}/${String(p.patch_bytes ?? 0)} bytes${p.patch_truncated ? ' (truncated)' : ''}.`,
      );
      if (typeof p.patch === 'string' && p.patch.length > 0) {
        lines.push('--- begin untrusted_output diff excerpt ---');
        lines.push(truncateUtf8(p.patch, Math.max(256, budget - 280)));
      } else {
        lines.push('(no diff patch recorded)');
      }
      break;
    }

    case 'mlstack_logs': {
      lines.push(`Logs for ${safeToken(p.run_id)} [${safeToken(p.status)}] [untrusted_output]:`);
      const partBudget = Math.max(200, Math.floor((budget - 220) / 3));
      for (const streamName of ['stdout', 'stderr', 'supervisor'] as const) {
        const s = asObj(p[streamName]);
        if (typeof s.text === 'string' && s.text.length > 0) {
          lines.push(`--- ${streamName} (${String(s.bytes ?? s.text.length)} B, untrusted_output) ---`);
          lines.push(truncateUtf8(s.text, partBudget));
        }
      }
      break;
    }

    case 'mlstack_events': {
      const evs = asArr(p.events);
      lines.push(`Events [untrusted_output]: ${String(p.count ?? evs.length)} event(s).`);
      for (const ev of evs.slice(-6)) {
        const eo = asObj(ev);
        lines.push(`- #${String(eo.seq ?? '')} ${safeToken(eo.type)} (${safeToken(eo.aggregate_id)}) @ ${safeToken(eo.created_at)}`);
      }
      break;
    }

    case 'mlstack_challenge_status': {
      lines.push(
        `Challenge ${safeToken(p.challenge_id)}: found=${String(p.found)} · state=${safeToken(p.state)}${p.action ? ` · action=${safeToken(p.action)}` : ''}${p.remaining_seconds != null ? ` · remaining=${String(p.remaining_seconds)}s` : ''}${p.target_status ? ` · target_status=${safeToken(p.target_status)}` : ''}.`,
      );
      break;
    }

    case 'mlstack_study_delta': {
      const alerts = asArr(p.alerts);
      const events = asArr(p.events);
      const reachability = p.controller_reachability ?? asObj(p.controller).reachability ?? 'unknown';
      lines.push(
        `Study delta (${safeToken(p.study_id)}) [untrusted_output]: controller=${safeToken(reachability)} · ${events.length} event(s) · next_seq=${String(p.next_seq ?? 0)} / high_water=${String(p.high_water_seq ?? 0)}${p.has_more ? ' (has_more)' : ''} · alerts=${alerts.length}.`,
      );
      for (const a of alerts.slice(0, 4)) {
        const ao = asObj(a);
        lines.push(
          `! [${safeToken(ao.severity ?? 'warn')}] ${safeToken(ao.code ?? ao.kind ?? 'alert')}: ${safeQuoted(ao.message ?? '', 120)}`,
        );
      }
      break;
    }

    case 'mlstack_study_next_packet': {
      const study = asObj(p.study);
      const best = asObj(p.best_run);
      const trunc = asArr(p.truncated_fields).map(f => safeToken(f, 40));
      lines.push(
        `Study packet (${safeToken(study.id ?? p.study_id)}) [untrusted_output] · iter=${String(p.iteration ?? 0)} · can_continue=${String(p.can_continue)} · next_action=${safeToken(p.next_action)}${p.snapshot_id ? ` · snapshot=${safeToken(p.snapshot_id, 24)}` : ''}`,
      );
      if (p.next_action_reason) lines.push(`reason: ${safeQuoted(p.next_action_reason, 160)}`);
      if (best.id) lines.push(`best_run: ${safeToken(best.id)} (${fmtNum(best.value)})`);
      if (p.truncated) lines.push(`truncated_fields: ${trunc.join(', ')}`);
      break;
    }

    case 'mlstack_run_diagnostics': {
      const diag = asObj(p.diagnostics);
      const flags = asArr(diag.flags).map(f => safeToken(f, 40));
      const slices = asArr(asObj(p.error_slices_summary).slices);
      lines.push(
        `Diagnostics (${safeToken(p.run_id)}) [${safeToken(p.status)}]: flags=[${flags.join(', ')}] · error_slices=${slices.length}.`,
      );
      for (const s of slices.slice(0, 4)) {
        const so = asObj(s);
        lines.push(
          `- slice ${safeQuoted(so.slice ?? so.name, 48)}: ${safeQuoted(so.metric, 40)}=${fmtNum(so.value)} (n=${String(so.count ?? '—')})`,
        );
      }
      break;
    }

    case 'mlstack_run_metrics': {
      const series = asArr(p.series);
      lines.push(`Metric series (${series.length}):`);
      for (const s of series.slice(0, 8)) {
        const so = asObj(s);
        const pts = asArr(so.points);
        const last = asObj(pts.at(-1));
        lines.push(
          `- ${safeToken(so.run_id)} ${safeQuoted(so.metric, 40)}: ${pts.length}/${String(so.total_points ?? pts.length)} pts, latest=${fmtNum(last.value)} @ step ${String(last.step ?? '—')}`,
        );
      }
      break;
    }

    case 'mlstack_report_data': {
      const sections = asArr(p.sections_included).map(s => safeToken(s, 24));
      const summary = asObj(p.summary);
      const cmp = asObj(asObj(p.comparisons).primary);
      const curves = asArr(asObj(p.training_curves).series);
      const cavs = asArr(asObj(p.caveats).items);
      lines.push(
        `Report data (${safeToken(p.study_id)}): sections=[${sections.join(', ')}] · digest=${safeToken(p.evidence_digest, 12)}.`,
      );
      if (summary.metric) {
        lines.push(
          `metric=${safeToken(summary.metric)} (${safeToken(summary.direction)}) · best=${fmtNum(summary.best_value)} · runs=${String(summary.runs_total ?? '—')}`,
        );
      }
      if (typeof cmp.delta === 'number') {
        lines.push(
          `primary comparison: delta=${fmtNum(cmp.delta)} · tier=${safeToken(cmp.comparability_tier)} · n=${String(cmp.n ?? '—')}`,
        );
      }
      if (curves.length > 0) lines.push(`training_curves: ${curves.length} series`);
      if (cavs.length > 0) lines.push(`caveats (${cavs.length}): ${safeQuoted(cavs[0], 140)}`);
      break;
    }

    case 'mlstack_memory': {
      const recs = asArr(p.records);
      lines.push(
        `Memory (${safeToken(p.action ?? 'ok')}): ${p.record ? `saved ${safeToken(asObj(p.record).id)}` : `${recs.length} record(s)`}.`,
      );
      break;
    }

    case 'mlstack_study_report': {
      if (Array.isArray(p.reports)) {
        lines.push(`Saved study reports (${safeToken(p.study_id)}): ${p.reports.length} file(s).`);
        for (const r of asArr(p.reports).slice(0, 6)) {
          const ro = asObj(r);
          lines.push(
            `- ${safeQuoted(ro.file_name, 80)} (${String(ro.bytes ?? 0)} B · digest=${safeToken(ro.evidence_digest, 12)})`,
          );
        }
      } else {
        lines.push(
          `Study HTML5 report written: path=${safeQuoted(p.path, 160)} (${String(p.bytes ?? 0)} B${p.evidence_digest ? ` · digest=${safeToken(p.evidence_digest, 12)}` : ''}).`,
        );
      }
      break;
    }

    case 'mlstack_run_preview': {
      const prev = asObj(p.preview);
      const parent = asObj(prev.resolved_parent);
      const errs = asArr(prev.errors);
      const warns = asArr(prev.warnings);
      const corrs = asArr(prev.corrections);
      const dups = asArr(prev.duplicate_matches);
      lines.push(
        `Proposal preview (${safeToken(prev.study_id)}): eligible=${String(Boolean(prev.eligible))} · classification=${safeToken(prev.classification)} · parent=${safeToken(parent.run_id ?? 'none')} · errors=${errs.length} · warnings=${warns.length} · duplicates=${dups.length}.`,
      );
      for (const e of errs.slice(0, 3)) {
        const eo = asObj(e);
        lines.push(`- error [${safeToken(eo.code)}]: ${safeQuoted(eo.message, 160)}`);
      }
      for (const c of corrs.slice(0, 2)) {
        lines.push(`- correction: ${safeQuoted(c, 160)}`);
      }
      break;
    }

    case 'mlstack_dataset_inspect': {
      const cols = asArr(p.columns);
      lines.push(
        `Dataset (${safeToken(p.format ?? 'unknown')}): path=${safeQuoted(p.path, 120)} · rows=${String(p.rows ?? '—')} · cols=${cols.length} · sha256_prefix=${safeToken(p.prefix_sha256 ?? p.sha256, 16)}.`,
      );
      break;
    }

    case 'mlstack_workspace_files': {
      const files = asArr(p.files);
      lines.push(
        `Workspace files (scope=${safeToken(p.scope ?? 'all')}): ${files.length} file(s)${p.truncated ? ' [truncated]' : ''}.`,
      );
      for (const f of files.slice(0, 8)) {
        const fo = asObj(f);
        lines.push(`- ${safeQuoted(fo.path, 100)} (${safeToken(fo.tier)}, ${String(fo.size_bytes ?? 0)} B)`);
      }
      break;
    }

    case 'mlstack_workspace_diff': {
      lines.push(
        `Workspace diff (untrusted_output): ${String(p.patch_bytes ?? 0)} B${p.patch_truncated ? ' [truncated]' : ''}${asArr(p.scoped_paths).length ? ` · scoped=[${asArr(p.scoped_paths).slice(0, 4).map(x => safeToken(x, 40)).join(', ')}]` : ''}.`,
      );
      break;
    }

    case 'mlstack_study_contract_preview': {
      const prev = asObj(p.preview);
      const warns = asArr(prev.warnings);
      lines.push(
        `Contract preview (${safeToken(prev.study_id)}): workflow=${safeToken(prev.current_workflow_mode)} · epoch=${String(prev.protocol_epoch ?? 1)} · root=${safeToken(prev.resolved_root_run_id ?? 'none')} · warnings=${warns.length} [DRAFT — NOT APPROVED].`,
      );
      for (const w of warns.slice(0, 2)) {
        lines.push(`- warning: ${safeQuoted(w, 160)}`);
      }
      break;
    }

    default: {
      // Never echo raw full JSON verbatim; emit compact key/scalar summary pointing to structuredContent.
      const entries = Object.entries(p)
        .filter(([, v]) => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
        .slice(0, 8)
        .map(([k, v]) => `${safeToken(k, 32)}=${typeof v === 'string' ? safeQuoted(v, 64) : String(v)}`);
      const keys = Object.keys(p).slice(0, 12).map(k => safeToken(k, 32));
      lines.push(
        `${safeToken(toolName)}: ${entries.length > 0 ? entries.join(' · ') : `keys=[${keys.join(', ')}]`} (see structuredContent).`,
      );
      break;
    }
  }

  return truncateUtf8(lines.join('\n'), budget);
}
