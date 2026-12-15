import React, { useState } from 'react';
import type { DecisionReportResponse, RunDiffResponse } from '../types';
import { ConfirmModal } from './ConfirmModal';

export interface EvidenceAndDecisionProps {
  studyId: string | null;
  selectedRunId: string | null;
  runDiff: RunDiffResponse | null;
  runLogs: { stdout: { text: string }; stderr: { text: string } } | null;
  decision: DecisionReportResponse | null;
  busy: boolean;
  onApplyRun: (runId: string) => Promise<void>;
}

export const EvidenceAndDecision: React.FC<EvidenceAndDecisionProps> = ({
  studyId,
  selectedRunId,
  runDiff,
  runLogs,
  decision,
  busy,
  onApplyRun,
}) => {
  const [tab, setTab] = useState<'decision' | 'diff' | 'logs'>('decision');
  const [confirmApplyOpen, setConfirmApplyOpen] = useState(false);

  const recommended = decision?.report.recommended_run ?? null;
  const applyTargetRunId = recommended?.id ?? selectedRunId;

  return (
    <div className="card">
      <div className="card-header">
        <h2 className="card-title">Evidence Inspector &amp; Morning-After Decision Report</h2>
        {recommended && studyId && (
          <button
            type="button"
            className="btn-ok"
            disabled={busy}
            onClick={() => setConfirmApplyOpen(true)}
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
        open={confirmApplyOpen}
        title="Apply Candidate Change to Review Branch"
        description="This applies the verified candidate patch onto a new isolated Git branch while leaving your main branch completely untouched."
        details={[
          `Study ID: ${studyId ?? ''}`,
          `Candidate Run: ${applyTargetRunId ?? ''}`,
          `Target Branch: mlstack/apply-${applyTargetRunId ?? ''}`,
          'Main branch: UNTOUCHED',
        ]}
        confirmLabel="Confirm & Apply to Branch"
        variant="ok"
        busy={busy}
        onCancel={() => setConfirmApplyOpen(false)}
        onConfirm={() => {
          if (!applyTargetRunId) return;
          void onApplyRun(applyTargetRunId).finally(() => setConfirmApplyOpen(false));
        }}
      />
    </div>
  );
};
