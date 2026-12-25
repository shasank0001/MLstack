import React, { useEffect, useRef, useState } from 'react';
import { getDesktopBridge } from '../notifications.js';
import { AsyncEpochGuard, shouldAcceptPreparedApproval } from '../state.js';
import type {
  BootstrapCiSummary,
  DecisionReportResponse,
  PreparedApplyApprovalResponse,
} from '../types.js';
import { ConfirmModal } from './ConfirmModal.js';
import { DiffView } from './DiffView.js';
import { EmptyState } from './ui/PanelState.js';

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
}

export function formatBootstrapCi(ci: BootstrapCiSummary | null | undefined): string | null {
  if (!ci) return null;
  if (Array.isArray(ci)) {
    return ci.length === 2 ? `95% CI [${ci[0]}, ${ci[1]}]` : null;
  }
  if (typeof ci.lower === 'number' && typeof ci.upper === 'number') {
    const pct = ci.level !== undefined && Number.isFinite(ci.level) ? Math.round(ci.level * 100) : 95;
    return `${pct}% CI [${ci.lower}, ${ci.upper}]`;
  }
  return null;
}

function fmtWallSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0s';
  if (sec < 60) return `${Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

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
      <div className="card-header">
        <h2 className="card-title">Morning Summary</h2>
      </div>

      {lastApplied && (
        <div className="banner banner-ok" role="status" style={{ marginBottom: 10 }}>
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
            <div className="check-item" role="alert" style={{ marginBottom: 8 }}>
              <span className="badge badge-danger">refresh failed</span>
              <span className="muted">Showing last loaded summary — {decisionError}</span>
              {onRefreshDecision && (
                <button type="button" className="btn-ghost btn-compact" onClick={onRefreshDecision}>
                  Retry
                </button>
              )}
            </div>
          )}
          {recommended && <h3 className="decision-title">
            {comparison?.compatibility !== 'comparable' || comparison.delta == null
              ? 'Review candidate evidence'
              : comparison.delta === 0 ? 'No observed difference'
              : `${comparison.delta < 0 ? 'Lower' : 'Higher'} ${recommended.metric} observed`}
          </h3>}
          <div className="row decision-counts" style={{ marginBottom: 8, flexWrap: 'wrap' }}>
            <span className="badge">epoch {report.protocol_epoch}</span>
            <span className="badge badge-ok">{report.runs_completed} completed</span>
            <span className={`badge ${report.runs_failed > 0 ? 'badge-danger' : ''}`}>
              {report.runs_failed} failed
            </span>
            <span className={`badge ${report.runs_cancelled > 0 ? 'badge-warn' : ''}`}>
              {report.runs_cancelled} cancelled
            </span>
            <span className="badge">{report.runs_total} total</span>
            {report.budget_used && (
              <span className="badge">
                budget: {report.budget_used.runs_used}/{report.budget_used.max_runs ?? '∞'} runs ·{' '}
                {fmtWallSec(report.budget_used.total_wall_time_sec)}/
                {report.budget_used.max_total_wall_time_sec !== null
                  ? fmtWallSec(report.budget_used.max_total_wall_time_sec)
                  : '∞'}
              </span>
            )}
          </div>

          {inspectedDiffersFromRecommended && (
            <div className="check-item" style={{ marginBottom: 8 }}>
              <span className="badge badge-accent">Inspected: {selectedRunId}</span>
              <span className="badge badge-ok">Recommended: {recommended!.id}</span>
              <span className="muted">
                You are currently inspecting a different run than the recommended candidate.
              </span>
            </div>
          )}

          <div className="check-list effect-grid" style={{ marginBottom: 14 }}>
            <div className="check-item effect-card">
              <strong className="kpi-eyebrow">Evaluation baseline</strong>
              {baseline ? (
                <>
                  <div className="effect-hero mono">
                    <span className="metric-key">{baseline.metric}=</span>
                    <span className="effect-num">{baseline.value}</span>
                    <span className="effect-dir muted">({baseline.direction})</span>
                  </div>
                  <div className="effect-meta">
                    <span className="effect-run-name">{baseline.name}</span>
                    <span className="mono muted">{baseline.id}</span>
                    <span className="muted">· {baseline.provenance}</span>
                    {baseline.replicate_count !== undefined && baseline.replicate_count > 1 && (
                      <span
                        className="badge badge-accent"
                        title={baseline.run_ids?.length ? `Runs: ${baseline.run_ids.join(', ')}` : undefined}
                      >
                        n={baseline.replicate_count} mean
                        {baseline.representative_value !== undefined ? ` (representative run ${baseline.representative_value})` : ''}
                      </span>
                    )}
                  </div>
                </>
              ) : (
                <span className="muted">None recorded in protocol epoch {report.protocol_epoch}</span>
              )}
            </div>

            <div className="check-item effect-card effect-card-candidate">
              <strong className="kpi-eyebrow">{(recommended?.replicate_count ?? 0) > 1 ? 'Candidate mean' : 'Recommended candidate'}</strong>
              {recommended ? (
                <>
                  <div className="effect-hero mono">
                    <span className="metric-key">{recommended.metric}=</span>
                    <span className="effect-num">{recommended.value}</span>
                    {recommended.delta_vs_baseline !== null && (
                      <span className="effect-delta">
                        Δ={recommended.delta_vs_baseline >= 0 ? '+' : ''}{recommended.delta_vs_baseline}
                      </span>
                    )}
                    <span className="effect-dir muted">({recommended.direction})</span>
                  </div>
                  <div className="effect-meta">
                    <span className="effect-run-name">{recommended.name}</span>
                    <span className="mono muted">{recommended.id}</span>
                    <span className="muted">· {recommended.provenance}</span>
                    {recommended.replicate_count !== undefined && recommended.replicate_count > 1 && (
                      <span
                        className="badge badge-accent"
                        title={recommended.run_ids?.length ? `Runs: ${recommended.run_ids.join(', ')}` : undefined}
                      >
                        n={recommended.replicate_count} mean
                        {recommended.representative_value !== undefined ? ` (representative run ${recommended.representative_value})` : ''}
                      </span>
                    )}
                    {report.diff_stats && (
                      <span className="muted mono">
                        {report.diff_stats.files_changed} {report.diff_stats.files_changed === 1 ? 'file' : 'files'} (+{report.diff_stats.lines_added}/-
                        {report.diff_stats.lines_removed})
                      </span>
                    )}
                  </div>
                </>
              ) : (
                <span className="muted">
                  No recommendation yet — no completed verified non-reported candidate exists in protocol epoch{' '}
                  {report.protocol_epoch}.
                </span>
              )}
            </div>
          </div>
          <h3>Evidence quality</h3>
          <div className="check-list">
            {recommended && report.promotable_candidates && <strong>
              {report.promotable_candidates.some(group => group.run_ids.includes(recommended.id) || group.representative_run_id === recommended.id)
                ? 'Eligible for promotion' : 'Promotion criteria unmet'}
            </strong>}
            {comparison?.warnings?.map((warning, index) =>
              <div className="banner banner-warn" key={index}>{warning}</div>)}
            {comparison && (
              <div className="check-item">
                <strong>Uncertainty &amp; comparability:</strong>
                <span className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  <span
                    className={`badge ${comparison.compatibility === 'comparable' && comparison.comparability_tier !== 'label_matched_budget_differs' ? 'badge-ok' : 'badge-warn'}`}
                  >
                    {comparison.compatibility}
                  </span>
                  {comparison.comparability_tier && (
                    <span className="badge">{comparison.comparability_tier === 'label_matched_budget_differs' ? 'Labels match · budgets differ' : comparison.comparability_tier.replaceAll('_', ' ')}</span>
                  )}
                  {comparison.n !== undefined && (
                    <span className="mono muted">
                      n={comparison.n} ({comparison.paired ? 'paired' : 'unpaired'})
                    </span>
                  )}
                  {formatBootstrapCi(comparison.bootstrap_ci) ? (
                    <span className="mono muted">
                      {formatBootstrapCi(comparison.bootstrap_ci)}
                    </span>
                  ) : comparison.n !== undefined && comparison.n < 5 ? (
                    <span className="muted">CI omitted (n &lt; 5)</span>
                  ) : null}
                  {comparison.probability_of_improvement != null && (
                    <span className="mono muted">
                      Observed pairwise win rate · P(improve)={Number(comparison.probability_of_improvement).toFixed(3)}
                    </span>
                  )}
                  {comparison.paired_permutation_p_value != null && (
                    <span className="mono muted">
                      p={Number(comparison.paired_permutation_p_value).toFixed(4)}
                    </span>
                  )}
                </span>
              </div>
            )}
          </div>

          {recommended && <h3>Next actions</h3>}
          {recommended && (
            <div className="row" style={{ marginBottom: 10, gap: 6, flexWrap: 'wrap' }}>
              {studyId && !candidateId && (
                <span className="muted">No branch application suggested. Review the evidence and caveats below.</span>
              )}
              {candidateId && studyId && (!remoteMonitor && getDesktopBridge()?.getBootstrap ? (
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busy || preparing}
                  onClick={() => void handleOpenApply(candidateId)}
                >
                  Review Change ({candidateId})
                </button>
              ) : (
                <span className="muted">Review this change on MLStack Desktop{!remoteMonitor && ' or use mlctl with --dialog'}.</span>
              ))}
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
          )}

          {replication}
          <h3>Supporting evidence</h3>
          {report.caveats.length > 0 && (
            <div className="check-list" style={{ marginBottom: 10 }}>
              {report.caveats.map((c, idx) => (
                <div key={idx} className="check-item">
                  <span className="badge badge-warn">caveat</span>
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
          <details>
            <summary>Full report</summary>
            <pre className="diff-box">{report.markdown}</pre>
          </details>
        </>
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
