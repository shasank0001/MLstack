import React, { useEffect, useRef, useState } from 'react';
import { Tabs } from '@base-ui/react/tabs';
import { getDesktopBridge } from '../notifications.js';
import { AsyncEpochGuard, shouldAcceptPreparedApproval } from '../state.js';
import type {
  BootstrapCiSummary,
  DecisionReportResponse,
  PreparedApplyApprovalResponse,
  RunDiffResponse,
  RunLogsResponse,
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
  remoteMonitor?: boolean;
  studyId: string | null;
  selectedRunId: string | null;
  availableRunCount?: number;
  runDiff: RunDiffResponse | null;
  runLogs: RunLogsResponse | null;
  runEvidenceLoading?: boolean;
  runDiffError?: string | null;
  runLogsError?: string | null;
  decision: DecisionReportResponse | null;
  decisionError?: string | null;
  busy: boolean;
  theme?: 'dark' | 'light';
  onSelectRun?: (runId: string) => void;
  onInspectLatestRun?: () => void;
  onRefreshEvidence?: () => void;
  onLoadFullDiff?: () => void;
  onRefreshDecision?: () => void;
  onCompareRuns?: (baselineId: string, candidateId: string) => void;
  onPrepareApplyRun: (studyId: string, runId: string) => Promise<PreparedApplyApprovalResponse | null>;
  onApplyRun: (studyId: string, prepared: PreparedApplyApprovalResponse) => Promise<AppliedBranchResult | null | void>;
  /** Optional initial active tab (used for deterministic rendering checks). */
  initialTab?: 'decision' | 'diff' | 'logs';
  /** Optional controlled tab override (used by Command Palette navigation). */
  activeTab?: 'decision' | 'diff' | 'logs';
  onTabChange?: (tab: 'decision' | 'diff' | 'logs') => void;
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

export const EvidenceAndDecision: React.FC<EvidenceAndDecisionProps> = ({
  projectId = null,
  projectRoot,
  remoteMonitor = false,
  studyId,
  selectedRunId,
  availableRunCount = 0,
  runDiff,
  runLogs,
  runEvidenceLoading = false,
  runDiffError = null,
  runLogsError = null,
  decision,
  decisionError = null,
  busy,
  theme,
  onSelectRun,
  onInspectLatestRun,
  onRefreshEvidence,
  onLoadFullDiff,
  onRefreshDecision,
  onCompareRuns,
  onPrepareApplyRun,
  onApplyRun,
  initialTab = 'decision',
  activeTab,
  onTabChange,
}) => {
  const [internalTab, setInternalTab] = useState<'decision' | 'diff' | 'logs'>(initialTab);
  const tab = activeTab ?? internalTab;
  const setTab = (next: 'decision' | 'diff' | 'logs') => {
    setInternalTab(next);
    onTabChange?.(next);
  };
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
  // Defense-in-depth owner guard: never render diff or logs belonging to a different run than selectedRunId.
  const matchedRunDiff = selectedRunId && runDiff && runDiff.run_id === selectedRunId ? runDiff : null;
  const matchedRunLogs = selectedRunId && runLogs && runLogs.run_id === selectedRunId ? runLogs : null;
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
    <div className="card">
      <div className="card-header">
        <h2 className="card-title">Evidence Inspector &amp; Morning Summary</h2>
        {recommended && studyId && !candidateId && (
          <span className="muted">No branch application suggested. Review the evidence and caveats below.</span>
        )}
        {candidateId && studyId && (!remoteMonitor && getDesktopBridge()?.getBootstrap ? (
          <button
            type="button"
            className="btn-ok"
            disabled={busy || preparing}
            onClick={() => void handleOpenApply(candidateId)}
          >
            Review Change ({candidateId})
          </button>
        ) : (
          <span className="muted">Review this change on MLStack Desktop{!remoteMonitor && ' or use mlctl with --dialog'}.</span>
        ))}
      </div>

      {lastApplied && (
        <div className="banner banner-ok" role="status" style={{ marginBottom: 10 }}>
          Applied run <span className="mono">{lastApplied.runId}</span> to review branch{' '}
          <strong className="mono">{lastApplied.branch}</strong> at commit{' '}
          <strong className="mono">{lastApplied.commit.slice(0, 12)}</strong> (main untouched).
        </div>
      )}

      <Tabs.Root
        value={tab}
        onValueChange={next => {
          if (next === 'decision' || next === 'diff' || next === 'logs') {
            setTab(next);
          }
        }}
      >
        <Tabs.List className="tabs" aria-label="Evidence views">
          <Tabs.Tab
            value="decision"
            className={`tab-btn ${tab === 'decision' ? 'active' : ''}`}
          >
            Morning Summary
          </Tabs.Tab>
          <Tabs.Tab
            value="diff"
            className={`tab-btn ${tab === 'diff' ? 'active' : ''}`}
          >
            Run Diff {selectedRunId ? `(${selectedRunId})` : ''}
          </Tabs.Tab>
          <Tabs.Tab
            value="logs"
            className={`tab-btn ${tab === 'logs' ? 'active' : ''}`}
          >
            Run Logs
          </Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel value="decision">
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
              <div className="row" style={{ marginBottom: 8, flexWrap: 'wrap' }}>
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

              <div className="check-list" style={{ marginBottom: 10 }}>
                <div className="check-item">
                  <strong>Baseline:</strong>
                  {baseline ? (
                    <span className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <span className="mono">{baseline.id}</span>
                      <span>({baseline.name})</span>
                      <span className="mono">
                        {baseline.metric}={baseline.value} ({baseline.direction})
                      </span>
                      <span className="badge badge-purple">{baseline.provenance}</span>
                      {baseline.replicate_count !== undefined && baseline.replicate_count > 1 && (
                        <span
                          className="badge badge-accent"
                          title={baseline.run_ids?.length ? `Runs: ${baseline.run_ids.join(', ')}` : undefined}
                        >
                          n={baseline.replicate_count} mean
                          {baseline.representative_value !== undefined ? ` (rep ${baseline.representative_value})` : ''}
                        </span>
                      )}
                    </span>
                  ) : (
                    <span className="muted">None recorded in protocol epoch {report.protocol_epoch}</span>
                  )}
                </div>

                <div className="check-item">
                  <strong>Recommended candidate:</strong>
                  {recommended ? (
                    <span className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <span className="mono">{recommended.id}</span>
                      <span>({recommended.name})</span>
                      <span className="mono">
                        {recommended.metric}={recommended.value} ({recommended.direction}
                        {recommended.delta_vs_baseline !== null
                          ? `, Δ=${recommended.delta_vs_baseline >= 0 ? '+' : ''}${recommended.delta_vs_baseline}`
                          : ''}
                        )
                      </span>
                      <span className="badge badge-purple">{recommended.provenance}</span>
                      {recommended.replicate_count !== undefined && recommended.replicate_count > 1 && (
                        <span
                          className="badge badge-accent"
                          title={recommended.run_ids?.length ? `Runs: ${recommended.run_ids.join(', ')}` : undefined}
                        >
                          n={recommended.replicate_count} mean
                          {recommended.representative_value !== undefined ? ` (rep ${recommended.representative_value})` : ''}
                        </span>
                      )}
                      {report.diff_stats && (
                        <span className="badge badge-accent">
                          {report.diff_stats.files_changed} files (+{report.diff_stats.lines_added}/-
                          {report.diff_stats.lines_removed})
                        </span>
                      )}
                    </span>
                  ) : (
                    <span className="muted">
                      No recommendation yet — no completed verified non-reported candidate exists in protocol epoch{' '}
                      {report.protocol_epoch}.
                    </span>
                  )}
                </div>

                {comparison && (
                  <div className="check-item">
                    <strong>Uncertainty &amp; comparability:</strong>
                    <span className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <span
                        className={`badge ${comparison.compatibility === 'comparable' ? 'badge-ok' : 'badge-warn'}`}
                      >
                        {comparison.compatibility}
                      </span>
                      {comparison.comparability_tier && (
                        <span className="badge">{comparison.comparability_tier}</span>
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
                          P(improve)={Number(comparison.probability_of_improvement).toFixed(3)}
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

              {recommended && (
                <div className="row" style={{ marginBottom: 10, gap: 6, flexWrap: 'wrap' }}>
                  {baseline && baseline.id !== recommended.id && onCompareRuns && (
                    <button
                      type="button"
                      onClick={() => onCompareRuns(baseline.id, recommended.id)}
                    >
                      Compare baseline vs recommended
                    </button>
                  )}
                  {onSelectRun && (
                    <button
                      type="button"
                      onClick={() => {
                        onSelectRun(recommended.id);
                        setTab('logs');
                      }}
                    >
                      Inspect recommended logs
                    </button>
                  )}
                  {onSelectRun && (
                    <button
                      type="button"
                      onClick={() => {
                        onSelectRun(recommended.id);
                        setTab('diff');
                      }}
                    >
                      View candidate patch
                    </button>
                  )}
                </div>
              )}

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

              {decision.patch ? (
                <DiffView patch={decision.patch} theme={theme} label="Candidate decision patch" />
              ) : (
                <pre className="diff-box">{report.markdown}</pre>
              )}
            </>
          )}
        </Tabs.Panel>

        <Tabs.Panel value="diff">
          {!selectedRunId ? (
            <EmptyState
              title="No run selected for diff"
              description="Select a run in the Experiment Inspector or lineage tree to view its immutable patch."
              action={
                <div className="row" style={{ gap: 6 }}>
                  {availableRunCount > 0 && onInspectLatestRun && (
                    <button type="button" className="btn-primary btn-compact" onClick={onInspectLatestRun}>
                      Inspect latest run
                    </button>
                  )}
                  <button type="button" className="btn-ghost btn-compact" onClick={() => setTab('decision')}>
                    View Morning Summary
                  </button>
                </div>
              }
            />
          ) : runEvidenceLoading ? (
            <p className="muted" style={{ margin: 0 }}>
              Loading evidence diff for {selectedRunId}...
            </p>
          ) : runDiffError ? (
            <EmptyState
              title={`Failed to load diff for ${selectedRunId}: ${runDiffError}`}
              description="Check the daemon connection and retry loading the diff patch."
              action={
                onRefreshEvidence ? (
                  <button type="button" className="btn-primary btn-compact" onClick={onRefreshEvidence}>
                    Retry diff
                  </button>
                ) : undefined
              }
            />
          ) : !matchedRunDiff ? (
            <EmptyState
              title={`No diff evidence available for ${selectedRunId}`}
              description="This run may be external, baseline-only, or still initializing its worktree diff."
              action={
                onRefreshEvidence ? (
                  <button type="button" className="btn-ghost btn-compact" onClick={onRefreshEvidence}>
                    Refresh diff
                  </button>
                ) : undefined
              }
            />
          ) : (
            <>
              <div className="row" style={{ marginBottom: 8 }}>
                <span className="mono muted">run: {matchedRunDiff.run_id}</span>
                {matchedRunDiff.parent_run_id && <span className="mono muted">parent: {matchedRunDiff.parent_run_id}</span>}
                {matchedRunDiff.worktree_branch && <span className="badge">{matchedRunDiff.worktree_branch}</span>}
                {matchedRunDiff.mutable_diff && (
                  <span className="badge badge-accent">
                    {matchedRunDiff.mutable_diff.files_changed} files (+{matchedRunDiff.mutable_diff.lines_added}/-
                    {matchedRunDiff.mutable_diff.lines_removed})
                    {matchedRunDiff.mutable_diff.mutable_paths_only ? ' · mutable paths' : ''}
                  </span>
                )}
              </div>
              {matchedRunDiff.patch_truncated && (
                <div className="check-item" style={{ marginBottom: 8 }}>
                  <span className="badge badge-warn">patch truncated</span>
                  <span className="muted">
                    {matchedRunDiff.patch_bytes && matchedRunDiff.patch_returned_bytes
                      ? `Showing ${matchedRunDiff.patch_returned_bytes.toLocaleString()} of ${matchedRunDiff.patch_bytes.toLocaleString()} bytes.`
                      : 'Large diff preview was truncated.'}
                  </span>
                  {onLoadFullDiff && (
                    <button type="button" className="btn-ghost btn-compact" onClick={onLoadFullDiff}>
                      Load full patch
                    </button>
                  )}
                </div>
              )}
              {matchedRunDiff.patch ? (
                <DiffView patch={matchedRunDiff.patch} theme={theme} label={`Diff for ${matchedRunDiff.run_id}`} />
              ) : (
                <pre className="diff-box">
                  {(matchedRunDiff.mutable_diff?.files_changed ?? matchedRunDiff.diff_stats?.files_changed ?? 0) > 0
                    ? '(Patch text unavailable for this run)'
                    : '(No code changes recorded for this run)'}
                </pre>
              )}
            </>
          )}
        </Tabs.Panel>

        <Tabs.Panel value="logs">
          {!selectedRunId ? (
            <EmptyState
              title="No run selected for logs"
              description="Select a run to inspect its captured stdout, stderr, and supervisor logs."
              action={
                <div className="row" style={{ gap: 6 }}>
                  {availableRunCount > 0 && onInspectLatestRun && (
                    <button type="button" className="btn-primary btn-compact" onClick={onInspectLatestRun}>
                      Inspect latest run
                    </button>
                  )}
                  <button type="button" className="btn-ghost btn-compact" onClick={() => setTab('decision')}>
                    View Morning Summary
                  </button>
                </div>
              }
            />
          ) : runEvidenceLoading ? (
            <p className="muted" style={{ margin: 0 }}>
              Loading logs for {selectedRunId}...
            </p>
          ) : runLogsError ? (
            <EmptyState
              title={`Failed to load logs for ${selectedRunId}: ${runLogsError}`}
              description="Check the daemon connection and retry loading stdout/stderr logs."
              action={
                onRefreshEvidence ? (
                  <button type="button" className="btn-primary btn-compact" onClick={onRefreshEvidence}>
                    Retry logs
                  </button>
                ) : undefined
              }
            />
          ) : !matchedRunLogs ? (
            <EmptyState
              title={`No logs available for ${selectedRunId}`}
              description="Logs appear once the detached worker starts writing output."
              action={
                onRefreshEvidence ? (
                  <button type="button" className="btn-ghost btn-compact" onClick={onRefreshEvidence}>
                    Refresh logs
                  </button>
                ) : undefined
              }
            />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div>
                <div className="muted" style={{ marginBottom: 4 }}>
                  stdout (tail) · {matchedRunLogs.run_id}
                  {matchedRunLogs.stdout.truncated ? ' · truncated' : ''}
                  {(matchedRunLogs.stdout.bytes ?? matchedRunLogs.stdout.size_bytes) !== undefined
                    ? ` · ${matchedRunLogs.stdout.bytes ?? matchedRunLogs.stdout.size_bytes} B`
                    : ''}
                </div>
                <pre className="diff-box">
                  {matchedRunLogs.stdout.error
                    ? `Log unavailable: ${matchedRunLogs.stdout.error}`
                    : matchedRunLogs.stdout.text || '(empty)'}
                </pre>
              </div>
              <div>
                <div className="muted" style={{ marginBottom: 4 }}>
                  stderr (tail) · {matchedRunLogs.run_id}
                  {matchedRunLogs.stderr.truncated ? ' · truncated' : ''}
                  {(matchedRunLogs.stderr.bytes ?? matchedRunLogs.stderr.size_bytes) !== undefined
                    ? ` · ${matchedRunLogs.stderr.bytes ?? matchedRunLogs.stderr.size_bytes} B`
                    : ''}
                </div>
                <pre className="diff-box">
                  {matchedRunLogs.stderr.error
                    ? `Log unavailable: ${matchedRunLogs.stderr.error}`
                    : matchedRunLogs.stderr.text || '(empty)'}
                </pre>
              </div>
              {matchedRunLogs.supervisor && (matchedRunLogs.supervisor.text || matchedRunLogs.supervisor.error) && (
                <div>
                  <div className="muted" style={{ marginBottom: 4 }}>
                    supervisor (tail) · {matchedRunLogs.run_id}
                    {matchedRunLogs.supervisor.truncated ? ' · truncated' : ''}
                    {(matchedRunLogs.supervisor.bytes ?? matchedRunLogs.supervisor.size_bytes) !== undefined
                      ? ` · ${matchedRunLogs.supervisor.bytes ?? matchedRunLogs.supervisor.size_bytes} B`
                      : ''}
                  </div>
                  <pre className="diff-box">
                    {matchedRunLogs.supervisor.error
                      ? `Log unavailable: ${matchedRunLogs.supervisor.error}`
                      : matchedRunLogs.supervisor.text}
                  </pre>
                </div>
              )}
            </div>
          )}
        </Tabs.Panel>
      </Tabs.Root>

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
