import React, { useEffect, useRef, useState } from 'react';
import { AsyncEpochGuard, shouldAcceptPreparedApproval } from '../state';
import type {
  PreparedStudyApprovalResponse,
  PreparedUnlockApprovalResponse,
  StudyReadinessReport,
  StudySummary,
} from '../types';
import { ConfirmModal } from './ConfirmModal';

export interface ReadinessCardProps {
  study: StudySummary | null;
  readiness: StudyReadinessReport | null;
  busy: boolean;
  onPrepareApproveStudy: (studyId: string) => Promise<PreparedStudyApprovalResponse | null>;
  onApproveStudy: (studyId: string, prepared: PreparedStudyApprovalResponse) => Promise<void>;
  onPrepareApproveUnlock: (studyId: string) => Promise<PreparedUnlockApprovalResponse | null>;
  onApproveUnlock: (studyId: string, prepared: PreparedUnlockApprovalResponse) => Promise<void>;
  onRejectUnlock: (studyId: string) => Promise<void>;
}

export const ReadinessCard: React.FC<ReadinessCardProps> = ({
  study,
  readiness,
  busy,
  onPrepareApproveStudy,
  onApproveStudy,
  onPrepareApproveUnlock,
  onApproveUnlock,
  onRejectUnlock,
}) => {
  const [preparedStudyApproval, setPreparedStudyApproval] = useState<PreparedStudyApprovalResponse | null>(null);
  const [preparedUnlockApproval, setPreparedUnlockApproval] = useState<PreparedUnlockApprovalResponse | null>(null);
  const [preparing, setPreparing] = useState(false);

  const studyIdRef = useRef<string | null>(study?.id ?? null);
  const prepareGuardRef = useRef(new AsyncEpochGuard());

  // Dismiss any open approval modal and invalidate in-flight prepare requests on study navigation.
  useEffect(() => {
    studyIdRef.current = study?.id ?? null;
    prepareGuardRef.current.invalidate('approve_study');
    prepareGuardRef.current.invalidate('approve_unlock');
    setPreparedStudyApproval(null);
    setPreparedUnlockApproval(null);
    setPreparing(false);
  }, [study?.id]);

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

  const handleOpenApproveStudy = async () => {
    const originStudyId = study.id;
    const req = prepareGuardRef.current.begin('approve_study');
    setPreparing(true);
    try {
      const prepared = await onPrepareApproveStudy(originStudyId);
      if (
        prepared &&
        shouldAcceptPreparedApproval(
          studyIdRef.current,
          originStudyId,
          req.token,
          prepareGuardRef.current.current('approve_study'),
        )
      ) {
        setPreparedStudyApproval(prepared);
      }
    } finally {
      if (req.isCurrent()) setPreparing(false);
    }
  };

  const handleOpenApproveUnlock = async () => {
    const originStudyId = study.id;
    const req = prepareGuardRef.current.begin('approve_unlock');
    setPreparing(true);
    try {
      const prepared = await onPrepareApproveUnlock(originStudyId);
      if (
        prepared &&
        shouldAcceptPreparedApproval(
          studyIdRef.current,
          originStudyId,
          req.token,
          prepareGuardRef.current.current('approve_unlock'),
        )
      ) {
        setPreparedUnlockApproval(prepared);
      }
    } finally {
      if (req.isCurrent()) setPreparing(false);
    }
  };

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
            <button
              type="button"
              className="btn-warn"
              disabled={busy || preparing}
              onClick={() => void handleOpenApproveUnlock()}
            >
              Approve Unlock
            </button>
            <button type="button" disabled={busy || preparing} onClick={() => void onRejectUnlock(study.id)}>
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
            disabled={busy || preparing || !canApprove}
            onClick={() => void handleOpenApproveStudy()}
          >
            Approve Study
          </button>
        </div>
      )}

      <ConfirmModal
        open={Boolean(preparedStudyApproval)}
        title="Approve Autonomous Study Contract"
        description={
          preparedStudyApproval
            ? `Confirm human approval for "${preparedStudyApproval.binding.study_title}" (${preparedStudyApproval.binding.study_id}). This binds the exact reviewed configuration and immutable path digests.`
            : ''
        }
        details={
          preparedStudyApproval
            ? [
                `Project: ${preparedStudyApproval.binding.project_root}`,
                `Study ID: ${preparedStudyApproval.binding.study_id} (epoch ${preparedStudyApproval.binding.protocol_epoch})`,
                `Base ref: ${preparedStudyApproval.binding.base_ref} (${preparedStudyApproval.binding.base_ref_sha.slice(0, 12)})`,
                `Command: ${JSON.stringify(preparedStudyApproval.binding.command_template)}`,
                `Immutable paths: ${preparedStudyApproval.binding.immutable_paths.join(', ') || '(none)'}`,
                `Immutable SHA-256: ${preparedStudyApproval.binding.immutable_digest.slice(0, 16)}`,
                `Mutable paths: ${preparedStudyApproval.binding.mutable_paths.join(', ') || '(none)'}`,
                `Approval digest: ${preparedStudyApproval.binding.approval_digest.slice(0, 16)}`,
                `Budget: max_runs=${preparedStudyApproval.binding.max_runs}, max_wall_time_sec=${preparedStudyApproval.binding.max_wall_time_sec}s, max_total=${preparedStudyApproval.binding.max_total_wall_time_sec}s`,
              ]
            : []
        }
        confirmLabel="Confirm & Approve Study"
        variant="ok"
        busy={busy}
        onCancel={() => setPreparedStudyApproval(null)}
        onConfirm={() => {
          const frozen = preparedStudyApproval;
          if (!frozen) return;
          void onApproveStudy(frozen.binding.study_id, frozen).finally(() => setPreparedStudyApproval(null));
        }}
      />

      <ConfirmModal
        open={Boolean(preparedUnlockApproval)}
        title="Approve Immutable-Path Unlock"
        description={
          preparedUnlockApproval
            ? `Approve unlock proposal for "${preparedUnlockApproval.binding.study_title}". This bumps protocol_epoch from ${preparedUnlockApproval.binding.protocol_epoch} to ${preparedUnlockApproval.binding.next_protocol_epoch}.`
            : ''
        }
        details={
          preparedUnlockApproval
            ? [
                `Project: ${preparedUnlockApproval.binding.project_root}`,
                `Study ID: ${preparedUnlockApproval.binding.study_id}`,
                `Unlock ID: ${preparedUnlockApproval.binding.unlock_id}`,
                `Reason: ${preparedUnlockApproval.binding.reason}`,
                `Base ref: ${preparedUnlockApproval.binding.base_ref} (${preparedUnlockApproval.binding.base_ref_sha.slice(0, 12)})`,
                `Patch: ${preparedUnlockApproval.binding.patch_path}`,
                `Patch SHA-256: ${preparedUnlockApproval.binding.patch_sha256}`,
              ]
            : []
        }
        codePreview={preparedUnlockApproval?.patch_preview ?? null}
        confirmLabel="Confirm & Approve Unlock"
        variant="warn"
        busy={busy}
        onCancel={() => setPreparedUnlockApproval(null)}
        onConfirm={() => {
          const frozen = preparedUnlockApproval;
          if (!frozen) return;
          void onApproveUnlock(frozen.binding.study_id, frozen).finally(() => setPreparedUnlockApproval(null));
        }}
      />
    </div>
  );
};
