import React, { useEffect, useRef, useState } from 'react';
import { getDesktopBridge } from '../notifications.js';
import { AsyncEpochGuard, shouldAcceptPreparedApproval } from '../state.js';
import type {
  BootstrapCiSummary,
  DecisionReportResponse,
  PreparedApplyApprovalResponse,
  SaveStudyReportResponse,
  StudyReportHtmlResponse,
} from '../types.js';
import { ConfirmModal } from './ConfirmModal.js';
import { DiffView } from './DiffView.js';
import { StudyReportHost } from './StudyReportHost.js';
import { EmptyState } from './ui/PanelState.js';
import {
  formatWallSec,
  humanizeComparability,
  humanizeMetricLabel,
  statusGlyphFor,
  statusToneFor,
} from './ui/format.js';

export interface AppliedBranchResult {
  branch: string;
  commit: string;
}

export interface EvidenceAndDecisionProps {
  projectId?: string | null;
  projectRoot?: string | null;
  replication?: React.ReactNode;
  remoteMonitor?: boolean;
  studyId: string | null;
  selectedRunId: string | null;
  decision: DecisionReportResponse | null;
  decisionError?: string | null;
  busy: boolean;
  theme?: 'dark' | 'light';
  onInspectRun?: (runId: string) => void;
  onRefreshDecision?: () => void;
  onCompareRuns?: (baselineId: string, candidateId: string) => void;
  onPrepareApplyRun: (studyId: string, runId: string) => Promise<PreparedApplyApprovalResponse | null>;
  onApplyRun: (studyId: string, prepared: PreparedApplyApprovalResponse) => Promise<AppliedBranchResult | null | void>;
  onFetchStudyReportHtml?: (studyId: string, signal?: AbortSignal) => Promise<StudyReportHtmlResponse>;
  onSaveStudyReportSnapshot?: (studyId: string, name?: string) => Promise<SaveStudyReportResponse>;
}

function parseBootstrapCiBounds(ci: BootstrapCiSummary | null | undefined): { lower: number; upper: number; pct: number } | null {
  if (!ci) return null;
  if (Array.isArray(ci)) {
    if (ci.length === 2 && Number.isFinite(ci[0]) && Number.isFinite(ci[1])) {
      return { lower: ci[0]!, upper: ci[1]!, pct: 95 };
    }
    return null;
  }
  if (typeof ci.lower === 'number' && typeof ci.upper === 'number' && Number.isFinite(ci.lower) && Number.isFinite(ci.upper)) {
    const pct = ci.level !== undefined && Number.isFinite(ci.level) ? Math.round(ci.level * 100) : 95;
    return { lower: ci.lower, upper: ci.upper, pct };
  }
  return null;
}

export function formatBootstrapCi(ci: BootstrapCiSummary | null | undefined): string | null {
  const bounds = parseBootstrapCiBounds(ci);
  if (!bounds) return null;
  return `${bounds.pct}% CI [${bounds.lower}, ${bounds.upper}]`;
}

/** Inline 28px SVG forest-plot strip plotting delta + 95% CI against a zero line. */
const ForestPlotStrip: React.FC<{
  delta: number;
  lower: number;
  upper: number;
}> = ({ delta, lower, upper }) => {
  const W = 240;
  const H = 28;
  const padX = 16;
  const lo = Math.min(0, lower, delta);
  const hi = Math.max(0, upper, delta);
  const span = Math.max(1e-9, hi - lo);
  const margin = span * 0.12;
  const minVal = lo - margin;
  const maxVal = hi + margin;
  const xOf = (v: number) => padX + ((v - minVal) / (maxVal - minVal)) * (W - padX * 2);
  const zeroX = xOf(0);
  const lowX = xOf(lower);
  const highX = xOf(upper);
  const deltaX = xOf(delta);
  const midY = 12;

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="forest-svg"
      role="img"
      aria-label={`Confidence interval forest plot: delta ${delta}, CI [${lower}, ${upper}] against zero`}
    >
      {/* Horizontal axis hairline */}
      <line x1={padX} y1={midY} x2={W - padX} y2={midY} stroke="var(--border)" strokeWidth={1} />
      {/* Zero reference tick */}
      <line x1={zeroX} y1={4} x2={zeroX} y2={20} stroke="var(--text-muted)" strokeWidth={1} strokeDasharray="2,2" />
      <text x={zeroX} y={H - 1} textAnchor="middle" fill="var(--text-muted)" fontSize="9" fontFamily="var(--mono)">0</text>
      {/* CI whisker bar */}
      <line x1={lowX} y1={midY} x2={highX} y2={midY} stroke="var(--text)" strokeWidth={2} />
      <line x1={lowX} y1={midY - 3.5} x2={lowX} y2={midY + 3.5} stroke="var(--text)" strokeWidth={1.5} />
      <line x1={highX} y1={midY - 3.5} x2={highX} y2={midY + 3.5} stroke="var(--text)" strokeWidth={1.5} />
      {/* Point estimate in signal orange */}
      <circle cx={deltaX} cy={midY} r={3.8} fill="var(--accent)" stroke="var(--surface)" strokeWidth={1.2} />
    </svg>
  );
};

function StudyBasePatch({ patch, theme }: { patch: string; theme?: 'dark' | 'light' }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>Candidate patch against study base</summary>
      {open && (
        <>
          <p className="muted">Includes inherited changes from earlier runs, unlike a parent-relative run diff.</p>
          <DiffView patch={patch} theme={theme} label="Study-base candidate patch" />
        </>
      )}
    </details>
  );
}

export const EvidenceAndDecision: React.FC<EvidenceAndDecisionProps> = ({
  projectId = null,
  projectRoot,
  replication,
  remoteMonitor = false,
  studyId,
  selectedRunId,
  decision,
  decisionError = null,
  busy,
  theme,
  onInspectRun,
  onRefreshDecision,
  onCompareRuns,
  onPrepareApplyRun,
  onApplyRun,
  onFetchStudyReportHtml,
  onSaveStudyReportSnapshot,
}) => {
  const [preparedApply, setPreparedApply] = useState<PreparedApplyApprovalResponse | null>(null);
  const [lastApplied, setLastApplied] = useState<(AppliedBranchResult & { runId: string }) | null>(null);
  const [preparing, setPreparing] = useState(false);

  const projectIdRef = useRef<string | null>(projectId);
  const studyIdRef = useRef<string | null>(studyId);
  const prepareGuardRef = useRef(new AsyncEpochGuard());

  // Dismiss any open apply modal and invalidate in-flight prepare requests on project or study navigation.
  useEffect(() => {
    projectIdRef.current = projectId;
    studyIdRef.current = studyId;
    prepareGuardRef.current.invalidate('apply_run');
    setPreparedApply(null);
    setLastApplied(null);
    setPreparing(false);
  }, [projectId, studyId]);

  const report = decision?.report?.study_id === studyId ? decision.report : null;
  const baseline = report?.baseline_run ?? null;
  const recommended = report?.recommended_run ?? null;
  const comparison = report?.comparison ?? null;
  const candidateId = report?.apply_command ? recommended?.id : undefined;
  const inspectedDiffersFromRecommended = Boolean(selectedRunId && recommended && selectedRunId !== recommended.id);

  const ciBounds = parseBootstrapCiBounds(comparison?.bootstrap_ci);
  const handleOpenApply = async (targetRunId: string) => {
    if (!studyId) return;
    const originStudyId = studyId;
    const originProjectId = projectId;
    const req = prepareGuardRef.current.begin('apply_run');
    setPreparing(true);
    try {
      const prepared = await onPrepareApplyRun(originStudyId, targetRunId);
      if (
        prepared &&
        projectIdRef.current === originProjectId &&
        shouldAcceptPreparedApproval(
          studyIdRef.current,
          originStudyId,
          req.token,
          prepareGuardRef.current.current('apply_run'),
        )
      ) {
        setPreparedApply(prepared);
      }
    } finally {
      if (req.isCurrent()) setPreparing(false);
    }
  };

  return (
    <div className="card decision-report">
      <div className="notebook-header">
        <h2 className="card-title">Morning Summary</h2>
        {report && (
          <div className="notebook-meta decision-counts mono">
            <span>epoch {report.protocol_epoch}</span>
            <span>{report.runs_completed} completed</span>
            {report.runs_failed > 0 && <span className="status-tone-danger">{report.runs_failed} failed</span>}
            {report.runs_failed === 0 && <span>0 failed</span>}
            {report.runs_cancelled > 0 && <span className="status-tone-warn">{report.runs_cancelled} cancelled</span>}
            {report.runs_cancelled === 0 && <span>0 cancelled</span>}
            <span>{report.runs_total} total</span>
            {report.budget_used && (
              <span>
                {report.budget_used.runs_used}/{report.budget_used.max_runs ?? '∞'} runs ·{' '}
                {formatWallSec(report.budget_used.total_wall_time_sec)}/
                {report.budget_used.max_total_wall_time_sec !== null
                  ? formatWallSec(report.budget_used.max_total_wall_time_sec)
                  : '∞'}
              </span>
            )}
          </div>
        )}
      </div>

      {lastApplied && (
        <div className="banner banner-ok" role="status" style={{ marginBottom: 14 }}>
          Applied run <span className="mono">{lastApplied.runId}</span> to review branch{' '}
          <strong className="mono">{lastApplied.branch}</strong> at commit{' '}
          <strong className="mono">{lastApplied.commit.slice(0, 12)}</strong> (main untouched).
        </div>
      )}

      {!decision || !report ? (
        decisionError ? (
          <EmptyState
            title={`Failed to load decision report: ${decisionError}`}
            description="Check the daemon connection and retry loading the Morning Summary."
            action={
              onRefreshDecision ? (
                <button type="button" className="btn-primary btn-compact" onClick={onRefreshDecision}>
                  Retry summary
                </button>
              ) : undefined
            }
          />
        ) : (
          <EmptyState
            title="No decision report available yet"
            description="Complete at least one baseline and candidate run in this study to generate a Morning Summary and reviewable patch."
            action={
              onRefreshDecision ? (
                <button type="button" className="btn-ghost btn-compact" onClick={onRefreshDecision}>
                  Refresh summary
                </button>
              ) : undefined
            }
          />
        )
      ) : (
        <>
          {decisionError && (
            <div className="check-item" role="alert" style={{ marginBottom: 12 }}>
              <span className="status-label status-tone-danger">■ Refresh failed</span>
              <span className="muted">Showing last loaded summary — {decisionError}</span>
              {onRefreshDecision && (
                <button type="button" className="btn-ghost btn-compact" onClick={onRefreshDecision}>
                  Retry
                </button>
              )}
            </div>
          )}

          {inspectedDiffersFromRecommended && (
            <div className="check-item" style={{ marginBottom: 12 }}>
              <span className="mono">Inspected: {selectedRunId}</span>
              <span className="mono status-tone-ok">Recommended: {recommended!.id}</span>
              <span className="muted">
                You are currently inspecting a different run than the recommended candidate.
              </span>
            </div>
          )}

          <section className="verdict-block" aria-label="Verdict">
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              {recommended ? (
                <h3 className="decision-title">
                  {comparison?.compatibility !== 'comparable' || comparison.delta == null
                    ? 'Review candidate evidence'
                    : comparison.delta === 0
                      ? 'No observed difference'
                      : `${comparison.delta < 0 ? 'Lower' : 'Higher'} ${humanizeMetricLabel(recommended.metric)} observed`}
                </h3>
              ) : (
                <h3 className="decision-title">No candidate recommended</h3>
              )}
            </div>

            {recommended ? (
              <div className="verdict-figure-row">
                <span className="verdict-primary-num tnum">{recommended.value}</span>
                {recommended.delta_vs_baseline !== null && (
                  <span className="verdict-delta mono">
                    Δ {recommended.delta_vs_baseline >= 0 ? '+' : ''}{recommended.delta_vs_baseline} vs baseline
                  </span>
                )}
                <span className="muted mono">
                  {recommended.metric} · {recommended.direction}
                </span>
              </div>
            ) : (
              <p className="muted" style={{ margin: 0 }}>
                No recommendation yet — no completed verified non-reported candidate exists in protocol epoch{' '}
                {report.protocol_epoch}.
              </p>
            )}

            <div className="verdict-compare-line">
              <div className="verdict-endpoint">
                <span className="verdict-endpoint-label">Evaluation baseline</span>
                {baseline ? (
                  <>
                    <span className="verdict-endpoint-val tnum">{baseline.value}</span>
                    <div className="verdict-endpoint-meta">
                      <span>{baseline.name}</span>
                      <span className="mono">{baseline.id}</span>
                      <span>· {baseline.provenance}</span>
                      {baseline.replicate_count !== undefined && baseline.replicate_count > 1 && (
                        <span
                          className="mono"
                          title={baseline.run_ids?.length ? `Runs: ${baseline.run_ids.join(', ')}` : undefined}
                        >
                          · n={baseline.replicate_count} mean
                          {baseline.representative_value !== undefined ? ` (representative run ${baseline.representative_value})` : ''}
                        </span>
                      )}
                    </div>
                  </>
                ) : (
                  <span className="muted">None recorded in protocol epoch {report.protocol_epoch}</span>
                )}
              </div>

              <div className="verdict-endpoint">
                <span className="verdict-endpoint-label">
                  {(recommended?.replicate_count ?? 0) > 1 ? 'Candidate mean' : 'Recommended candidate'}
                </span>
                {recommended ? (
                  <>
                    <span className="verdict-endpoint-val tnum">{recommended.value}</span>
                    <div className="verdict-endpoint-meta">
                      <span>{recommended.name}</span>
                      <span className="mono">{recommended.id}</span>
                      <span>· {recommended.provenance}</span>
                      {recommended.replicate_count !== undefined && recommended.replicate_count > 1 && (
                        <span
                          className="mono"
                          title={recommended.run_ids?.length ? `Runs: ${recommended.run_ids.join(', ')}` : undefined}
                        >
                          · n={recommended.replicate_count} mean
                          {recommended.representative_value !== undefined ? ` (representative run ${recommended.representative_value})` : ''}
                        </span>
                      )}
                      {report.diff_stats && (
                        <span className="mono">
                          · {report.diff_stats.files_changed} {report.diff_stats.files_changed === 1 ? 'file' : 'files'} (+{report.diff_stats.lines_added}/-{report.diff_stats.lines_removed})
                        </span>
                      )}
                    </div>
                  </>
                ) : (
                  <span className="muted">—</span>
                )}
              </div>
            </div>

            {comparison && (
              <div className="forest-strip">
                {ciBounds && comparison.delta != null && (
                  <ForestPlotStrip delta={comparison.delta} lower={ciBounds.lower} upper={ciBounds.upper} />
                )}
                <div className="forest-stats mono">
                  <span
                    className={`status-label status-tone-${comparison.compatibility === 'comparable' && comparison.comparability_tier === 'strict_matched' ? 'ok' : 'warn'}`}
                  >
                    <span className="status-glyph" aria-hidden="true">
                      {statusGlyphFor(comparison.compatibility === 'comparable' && comparison.comparability_tier === 'strict_matched' ? 'ok' : 'warn')}
                    </span>
                    {comparison.compatibility}
                  </span>
                  {comparison.comparability_tier && (
                    <span>{humanizeComparability(comparison.comparability_tier)}</span>
                  )}
                  {comparison.n !== undefined && (
                    <span>n={comparison.n}{comparison.paired != null && (comparison.paired ? ' (paired)' : ' (unpaired)')}</span>
                  )}
                  {formatBootstrapCi(comparison.bootstrap_ci) ? (
                    <span>{formatBootstrapCi(comparison.bootstrap_ci)}</span>
                  ) : comparison.compatibility === 'not_directly_comparable' ? (
                    <span className="muted">CI omitted for incompatible runs</span>
                  ) : comparison.n !== undefined && comparison.n < 5 ? (
                    <span className="muted">CI omitted (n &lt; 5)</span>
                  ) : null}
                  {comparison.probability_of_improvement != null && (
                    <span>Observed pairwise win rate · P(improve)={Number(comparison.probability_of_improvement).toFixed(3)}</span>
                  )}
                  {comparison.paired_permutation_p_value != null && (
                    <span>p={Number(comparison.paired_permutation_p_value).toFixed(4)}</span>
                  )}
                </div>
              </div>
            )}
          </section>

          <h3>Evidence quality</h3>
          {comparison && <details className="evidence-explainer">
            <summary>How to read this comparison</summary>
            <dl>
              <dt>Protocol epochs</dt>
              <dd>Baseline {baseline?.protocol_epoch ?? 'unknown'} · {recommended
                ? `Candidate ${recommended.protocol_epoch ?? 'unknown'}` : 'No candidate recommended'}</dd>
              <dt>Seeds</dt>
              <dd>{comparison.paired == null ? 'Pairing not reported.' : comparison.paired
                ? comparison.n === 1 ? 'One matched seed. A single pair cannot show variation across seeds.'
                  : 'Baseline and candidate runs are paired by seed.'
                : 'Runs are unpaired. The sample count is the size of the smaller group.'}</dd>
              <dt>Interval</dt>
              <dd>{ciBounds
                ? `The ${ciBounds.pct}% bootstrap interval for the difference ${ciBounds.lower <= 0 && ciBounds.upper >= 0 ? 'includes' : 'excludes'} zero.`
                : 'No bootstrap interval was reported.'}</dd>
              <dt>Permutation test</dt>
              <dd>{comparison.paired_permutation_p_value != null
                ? `Two-sided paired test, p = ${comparison.paired_permutation_p_value}.`
                : comparison.paired === false || (comparison.n != null && comparison.n < 2)
                  ? 'Requires at least two matched seed pairs.' : 'No p-value was reported.'}</dd>
            </dl>
          </details>}
          <div className="check-list">
            {recommended && report.promotable_candidates && (
              <p style={{ margin: '0 0 6px', fontWeight: 500 }}>
                {report.promotable_candidates.some(group => group.run_ids.includes(recommended.id) || group.representative_run_id === recommended.id)
                  ? '● Eligible for promotion'
                  : '▲ Promotion criteria unmet'}
              </p>
            )}
            {comparison?.warnings?.map((warning, index) => (
              <div className="banner banner-warn" key={index}>{warning}</div>
            ))}
          </div>

          {recommended && (
            <>
              <h3>Next actions</h3>
              {studyId && !candidateId && (
                <p className="muted" style={{ margin: '0 0 8px' }}>
                  No branch application suggested. Review the evidence and caveats below.
                </p>
              )}
              {candidateId && studyId && !(!remoteMonitor && getDesktopBridge()?.getBootstrap) && (
                <p className="muted" style={{ margin: '0 0 8px' }}>
                  Review this change on MLStack Desktop{!remoteMonitor && ' or use mlctl with --dialog'}.
                </p>
              )}
              <div className="row" style={{ marginBottom: 12, gap: 8, flexWrap: 'wrap' }}>
                {candidateId && studyId && !remoteMonitor && getDesktopBridge()?.getBootstrap && (
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={busy || preparing}
                    onClick={() => void handleOpenApply(candidateId)}
                  >
                    Review Change ({candidateId})
                  </button>
                )}
                {baseline && baseline.id !== recommended.id && onCompareRuns && (
                  <button
                    type="button"
                    onClick={() => onCompareRuns(baseline.id, recommended.id)}
                  >
                    Compare representative run
                  </button>
                )}
                {onInspectRun && (
                  <button type="button" onClick={() => onInspectRun(recommended.id)}>
                    Inspect recommended run
                  </button>
                )}
              </div>
            </>
          )}

          {replication}

          <h3>Supporting evidence</h3>
          {report.caveats.length > 0 && (
            <div className="caveat-list">
              {report.caveats.map((c, idx) => (
                <div key={idx} className="caveat-row">
                  <span className={`status-glyph status-tone-${statusToneFor('warn')}`} aria-hidden="true">▲</span>
                  <span>{c}</span>
                </div>
              ))}
            </div>
          )}

          {recommended && decision.patch && (
            <StudyBasePatch
              key={JSON.stringify([projectId, studyId, recommended.id])}
              patch={decision.patch}
              theme={theme}
            />
          )}
          <details style={{ marginTop: 8 }}>
            <summary>Full report</summary>
            <pre className="diff-box">{report.markdown}</pre>
          </details>
        </>
      )}

      {studyId && onFetchStudyReportHtml && (
        <StudyReportHost
          key={`${projectId ?? ''}:${studyId}`}
          studyId={studyId}
          theme={theme}
          remoteMonitor={remoteMonitor}
          onFetchStudyReportHtml={onFetchStudyReportHtml}
          onSaveStudyReportSnapshot={onSaveStudyReportSnapshot}
        />
      )}

      {!report && replication}
      <ConfirmModal
        open={Boolean(preparedApply)}
        review={preparedApply ? { kind: 'apply_run', prepared: preparedApply, projectRoot, studyId,
          epoch: report?.protocol_epoch, candidateId } : undefined}
        theme={theme}
        title="Apply Candidate Change to Review Branch"
        description="This applies the exact reviewed candidate patch below onto a new isolated Git review branch while leaving your current checkout, index, working files, and main branch untouched."
        details={
          preparedApply
            ? [
                `Project: ${preparedApply.binding.project_root} (${preparedApply.binding.project_id})`,
                `Study ID: ${preparedApply.binding.study_id} (epoch ${preparedApply.binding.protocol_epoch})`,
                `Candidate Run: ${preparedApply.binding.run_id} (${preparedApply.binding.run_name})${
                  preparedApply.binding.run_source_digest
                    ? ` · source ${preparedApply.binding.run_source_digest.slice(0, 12)}`
                    : ''
                }`,
                `Destination Branch: ${preparedApply.binding.branch}`,
                `Pinned Base Ref: ${preparedApply.binding.base_ref} (${preparedApply.binding.base_ref_sha})`,
                `Pinned Candidate Commit: ${preparedApply.binding.worktree_branch} (${preparedApply.binding.run_branch_sha})`,
                `Changed Files (${preparedApply.binding.files_changed}): ${preparedApply.binding.modified_files.join(', ')} (+${preparedApply.binding.lines_added}/-${preparedApply.binding.lines_removed})`,
                `Patch SHA-256: ${preparedApply.binding.patch_sha256}`,
                'Main branch, HEAD, index & working tree: UNTOUCHED',
              ]
            : []
        }
        codePreview={preparedApply?.patch ?? null}
        codePreviewKind="diff"
        confirmLabel="Confirm & Apply to Branch"
        variant="ok"
        busy={busy}
        onCancel={() => setPreparedApply(null)}
        onConfirm={() => {
          const frozen = preparedApply;
          if (!frozen) return;
          void onApplyRun(frozen.binding.study_id, frozen)
            .then(result => {
              if (result && result.branch && result.commit) {
                setLastApplied({ runId: frozen.binding.run_id, branch: result.branch, commit: result.commit });
              }
            })
            .finally(() => setPreparedApply(null));
        }}
      />
    </div>
  );
};
