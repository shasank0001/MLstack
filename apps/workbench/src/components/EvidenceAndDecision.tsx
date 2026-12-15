import React, { useEffect, useRef, useState } from 'react';
import { AsyncEpochGuard, shouldAcceptPreparedApproval } from '../state';
import type {
  DecisionReportResponse,
  PreparedApplyApprovalResponse,
  RunDiffResponse,
} from '../types';
import { ConfirmModal } from './ConfirmModal';

export interface EvidenceAndDecisionProps {
  studyId: string | null;
  selectedRunId: string | null;
  runDiff: RunDiffResponse | null;
  runLogs: { stdout: { text: string }; stderr: { text: string } } | null;
  decision: DecisionReportResponse | null;
  busy: boolean;
  onPrepareApplyRun: (studyId: string, runId: string) => Promise<PreparedApplyApprovalResponse | null>;
  onApplyRun: (studyId: string, prepared: PreparedApplyApprovalResponse) => Promise<void>;
}

export const EvidenceAndDecision: React.FC<EvidenceAndDecisionProps> = ({
  studyId,
  selectedRunId,
  runDiff,
  runLogs,
  decision,
  busy,
  onPrepareApplyRun,
  onApplyRun,
}) => {
  const [tab, setTab] = useState<'decision' | 'diff' | 'logs'>('decision');
  const [preparedApply, setPreparedApply] = useState<PreparedApplyApprovalResponse | null>(null);
  const [preparing, setPreparing] = useState(false);

  const studyIdRef = useRef<string | null>(studyId);
  const prepareGuardRef = useRef(new AsyncEpochGuard());

  // Dismiss any open apply modal and invalidate in-flight prepare requests on study navigation.
  useEffect(() => {
    studyIdRef.current = studyId;
    prepareGuardRef.current.invalidate('apply_run');
    setPreparedApply(null);
    setPreparing(false);
  }, [studyId]);

  const recommended = decision?.report.recommended_run ?? null;

  const handleOpenApply = async (targetRunId: string) => {
    if (!studyId) return;
    const originStudyId = studyId;
    const req = prepareGuardRef.current.begin('apply_run');
    setPreparing(true);
    try {
      const prepared = await onPrepareApplyRun(originStudyId, targetRunId);
      if (
        prepared &&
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
        <h2 className="card-title">Evidence Inspector &amp; Morning-After Decision Report</h2>
        {recommended && studyId && (
          <button
            type="button"
            className="btn-ok"
            disabled={busy || preparing}
            onClick={() => void handleOpenApply(recommended.id)}
          >
            Apply Change ({recommended.id})
          </button>
        )}
      </div>

      <div className="tabs">
        <button
          type="button"
          className={`tab-btn ${tab === 'decision' ? 'active' : ''}`}
          onClick={() => setTab('decision')}
        >
          Decision Report
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === 'diff' ? 'active' : ''}`}
          onClick={() => setTab('diff')}
        >
          Run Diff {selectedRunId ? `(${selectedRunId})` : ''}
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === 'logs' ? 'active' : ''}`}
          onClick={() => setTab('logs')}
        >
          Run Logs
        </button>
      </div>

      {tab === 'decision' && (
        <div>
          {!decision ? (
            <p className="muted" style={{ margin: 0 }}>
              No decision report available yet for this study.
            </p>
          ) : (
            <>
              <div className="row" style={{ marginBottom: 10 }}>
                <span className="badge">
                  runs: {decision.report.runs_completed}/{decision.report.runs_total} completed
                </span>
                {decision.report.baseline_run && (
                  <span className="badge">
                    baseline: {decision.report.baseline_run.name} ({decision.report.baseline_run.value})
                  </span>
                )}
                {recommended && (
                  <span className="badge badge-ok">
                    recommended: {recommended.name} ({recommended.value}
                    {recommended.delta_vs_baseline !== null
                      ? `, Δ=${recommended.delta_vs_baseline >= 0 ? '+' : ''}${recommended.delta_vs_baseline}`
                      : ''}
                    )
                  </span>
                )}
                {decision.report.diff_stats && (
                  <span className="badge badge-accent">
                    {decision.report.diff_stats.files_changed} files (+{decision.report.diff_stats.lines_added}/-
                    {decision.report.diff_stats.lines_removed})
                  </span>
                )}
              </div>

              {decision.report.caveats.length > 0 && (
                <div className="check-list" style={{ marginBottom: 10 }}>
                  {decision.report.caveats.map((c, idx) => (
                    <div key={idx} className="check-item">
                      <span className="badge badge-warn">caveat</span>
                      <span>{c}</span>
                    </div>
                  ))}
                </div>
              )}

              {decision.patch ? (
                <pre className="diff-box">{decision.patch}</pre>
              ) : (
                <pre className="diff-box">{decision.report.markdown}</pre>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'diff' && (
        <div>
          {!runDiff ? (
            <p className="muted" style={{ margin: 0 }}>
              Select a run in the lineage tree to inspect its immutable evidence diff.
            </p>
          ) : (
            <>
              <div className="row" style={{ marginBottom: 8 }}>
                <span className="mono muted">run: {runDiff.run_id}</span>
                {runDiff.parent_run_id && <span className="mono muted">parent: {runDiff.parent_run_id}</span>}
                {runDiff.worktree_branch && <span className="badge">{runDiff.worktree_branch}</span>}
              </div>
              <pre className="diff-box">
                {runDiff.patch || runDiff.mutable_diff || '(No code changes recorded for this run)'}
              </pre>
            </>
          )}
        </div>
      )}

      {tab === 'logs' && (
        <div>
          {!runLogs ? (
            <p className="muted" style={{ margin: 0 }}>
              Select a run to inspect stdout/stderr logs.
            </p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div>
                <div className="muted" style={{ marginBottom: 4 }}>
                  stdout (tail)
                </div>
                <pre className="diff-box">{runLogs.stdout.text || '(empty)'}</pre>
              </div>
              <div>
                <div className="muted" style={{ marginBottom: 4 }}>
                  stderr (tail)
                </div>
                <pre className="diff-box">{runLogs.stderr.text || '(empty)'}</pre>
              </div>
            </div>
          )}
        </div>
      )}

      <ConfirmModal
        open={Boolean(preparedApply)}
        title="Apply Candidate Change to Review Branch"
        description="This applies the exact reviewed candidate patch below onto a new isolated Git branch while leaving your main branch completely untouched."
        details={
          preparedApply
            ? [
                `Project: ${preparedApply.binding.project_root}`,
                `Study ID: ${preparedApply.binding.study_id} (epoch ${preparedApply.binding.protocol_epoch})`,
                `Candidate Run: ${preparedApply.binding.run_id} (${preparedApply.binding.run_name})`,
                `Base ref: ${preparedApply.binding.base_ref} (${preparedApply.binding.base_ref_sha.slice(0, 12)})`,
                `Target Branch: ${preparedApply.binding.branch}`,
                `Files (${preparedApply.binding.files_changed}): ${preparedApply.binding.modified_files.join(', ')} (+${preparedApply.binding.lines_added}/-${preparedApply.binding.lines_removed})`,
                `Patch SHA-256: ${preparedApply.binding.patch_sha256}`,
                'Main branch: UNTOUCHED',
              ]
            : []
        }
        codePreview={preparedApply?.patch ?? null}
        confirmLabel="Confirm & Apply to Branch"
        variant="ok"
        busy={busy}
        onCancel={() => setPreparedApply(null)}
        onConfirm={() => {
          const frozen = preparedApply;
          if (!frozen) return;
          void onApplyRun(frozen.binding.study_id, frozen).finally(() => setPreparedApply(null));
        }}
      />
    </div>
  );
};
