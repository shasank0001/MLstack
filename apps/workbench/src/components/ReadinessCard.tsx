import React, { useState } from 'react';
import type { StudyReadinessReport, StudySummary } from '../types';
import { ConfirmModal } from './ConfirmModal';

export interface ReadinessCardProps {
  study: StudySummary | null;
  readiness: StudyReadinessReport | null;
  busy: boolean;
  onApproveStudy: () => Promise<void>;
  onApproveUnlock: () => Promise<void>;
  onRejectUnlock: () => Promise<void>;
}

export const ReadinessCard: React.FC<ReadinessCardProps> = ({
  study,
  readiness,
  busy,
  onApproveStudy,
  onApproveUnlock,
  onRejectUnlock,
}) => {
  const [confirmApproveOpen, setConfirmApproveOpen] = useState(false);
  const [confirmUnlockOpen, setConfirmUnlockOpen] = useState(false);

  if (!study || !readiness) {
    return (
      <div className="card">
        <div className="card-header">
          <h2 className="card-title">Study Contract Readiness</h2>
        </div>
        <p className="muted" style={{ margin: 0 }}>
          Select or create a study to inspect readiness checks and human approval gates.
        </p>
      </div>
    );
  }

  const readinessClass =
    readiness.readiness === 'ready'
      ? 'badge-ok'
      : readiness.readiness === 'partially_ready'
        ? 'badge-warn'
        : 'badge-danger';

  const canApprove =
    study.mode === 'autonomous' &&
    !readiness.approved &&
    readiness.checks.filter(c => c.id !== 'study_approval' && c.status === 'fail').length === 0;

  return (
    <div className="card">
      <div className="card-header">
        <h2 className="card-title">Study Contract Readiness</h2>
        <div className="row">
          <span className={`badge ${readinessClass}`}>{readiness.readiness}</span>
          <span className={`badge ${readiness.approved ? 'badge-ok' : 'badge-warn'}`}>
            {readiness.approved ? 'approved' : 'unapproved'}
          </span>
          <span className={`badge ${readiness.can_start_auto_mode ? 'badge-ok' : 'badge-danger'}`}>
            {readiness.can_start_auto_mode ? 'can_start_auto_mode' : 'auto_mode_blocked'}
          </span>
        </div>
      </div>

      <div className="row" style={{ marginBottom: 10 }}>
        <span className="muted">
          Checks: <strong>{readiness.summary.pass}</strong> pass · <strong>{readiness.summary.warn}</strong> warn ·{' '}
          <strong>{readiness.summary.fail}</strong> fail
        </span>
        <span className="muted">
          Slots: {readiness.effective_max_concurrent_runs}/{readiness.configured_max_concurrent_runs}
        </span>
      </div>

      {study.pending_unlock && (
        <div
          className="check-item"
          style={{
            border: '1px solid rgba(245, 158, 11, 0.5)',
            background: 'rgba(245, 158, 11, 0.1)',
            marginBottom: 10,
            justifyContent: 'space-between',
          }}
        >
          <div>
            <strong>Pending Immutable-Path Unlock</strong>
            <div className="muted">{study.pending_unlock.reason}</div>
            <div className="mono muted" style={{ fontSize: 11 }}>
              patch: {study.pending_unlock.patch_path} ({study.pending_unlock.patch_sha256.slice(0, 12)})
            </div>
          </div>
          <div className="row">
            <button type="button" className="btn-warn" disabled={busy} onClick={() => setConfirmUnlockOpen(true)}>
              Approve Unlock
            </button>
            <button type="button" disabled={busy} onClick={() => void onRejectUnlock()}>
              Reject
            </button>
          </div>
        </div>
      )}

      <div className="check-list">
        {readiness.checks.map(check => (
          <div key={check.id} className="check-item">
            <span
              className={`badge ${
                check.status === 'pass' ? 'badge-ok' : check.status === 'warn' ? 'badge-warn' : 'badge-danger'
              }`}
            >
              {check.status}
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div>
                <strong>{check.label}</strong>: {check.message}
              </div>
              {check.remediation && (
                <div className="muted mono" style={{ fontSize: 11.5, marginTop: 2 }}>
                  {check.remediation}
                </div>
              )}
            </div>
          </div>
        ))}
      </div>

      {study.mode === 'autonomous' && !readiness.approved && (
        <div className="row" style={{ marginTop: 12, justifyContent: 'space-between' }}>
          <span className="muted">
            Human approval locks immutable paths and authorizes Auto Mode within the study budget.
          </span>
          <button
            type="button"
            className="btn-ok"
            disabled={busy || !canApprove}
            onClick={() => setConfirmApproveOpen(true)}
          >
            Approve Study
          </button>
        </div>
      )}

      <ConfirmModal
        open={confirmApproveOpen}
        title="Approve Autonomous Study Contract"
        description={`Confirm human approval for "${study.title}" (${study.id}). This binds the current immutable path digests and enables Auto Mode.`}
        details={[
          `Study ID: ${study.id}`,
          `Immutable paths: ${(study.config?.immutable_paths ?? []).join(', ') || '(none)'}`,
          `Mutable paths: ${(study.config?.mutable_paths ?? []).join(', ') || '(none)'}`,
          `Budget: max_runs=${study.config?.max_runs ?? '?'}, max_wall_time_sec=${study.config?.max_wall_time_sec ?? '?'}`,
        ]}
        confirmLabel="Confirm & Approve Study"
        variant="ok"
        busy={busy}
        onCancel={() => setConfirmApproveOpen(false)}
        onConfirm={() => {
          void onApproveStudy().finally(() => setConfirmApproveOpen(false));
        }}
      />

      <ConfirmModal
        open={confirmUnlockOpen}
        title="Approve Immutable-Path Unlock"
        description={`Approve unlock proposal for "${study.title}". This bumps protocol_epoch from ${study.protocol_epoch ?? 1} to ${(study.protocol_epoch ?? 1) + 1}.`}
        details={
          study.pending_unlock
            ? [
                `Unlock ID: ${study.pending_unlock.id}`,
                `Reason: ${study.pending_unlock.reason}`,
                `Patch: ${study.pending_unlock.patch_path}`,
                `SHA-256: ${study.pending_unlock.patch_sha256}`,
              ]
            : []
        }
        confirmLabel="Confirm & Approve Unlock"
        variant="warn"
        busy={busy}
        onCancel={() => setConfirmUnlockOpen(false)}
        onConfirm={() => {
          void onApproveUnlock().finally(() => setConfirmUnlockOpen(false));
        }}
      />
    </div>
  );
};
