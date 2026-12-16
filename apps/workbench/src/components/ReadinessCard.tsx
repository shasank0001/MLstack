import React, { useEffect, useRef, useState } from 'react';
import { AsyncEpochGuard, shouldAcceptPreparedApproval } from '../state.js';
import type {
  PreparedStudyApprovalResponse,
  PreparedUnlockApprovalResponse,
  StudyReadinessReport,
  StudySummary,
} from '../types.js';
import { ConfirmModal } from './ConfirmModal.js';

export interface ReadinessCardProps {
  study: StudySummary | null;
  readiness: StudyReadinessReport | null;
  busy: boolean;
  onPrepareApproveStudy: (studyId: string) => Promise<PreparedStudyApprovalResponse | null>;
  onApproveStudy: (studyId: string, prepared: PreparedStudyApprovalResponse) => Promise<void>;
  onPrepareApproveUnlock: (studyId: string) => Promise<PreparedUnlockApprovalResponse | null>;
  onApproveUnlock: (studyId: string, prepared: PreparedUnlockApprovalResponse) => Promise<void>;
  onRejectUnlock: (studyId: string) => Promise<void>;
  /** Optional initial server-prepared approval reviews (used for deterministic rendering checks). */
  initialPreparedStudyApproval?: PreparedStudyApprovalResponse | null;
  initialPreparedUnlockApproval?: PreparedUnlockApprovalResponse | null;
}

function formatSandboxLine(sandbox: PreparedStudyApprovalResponse['binding']['sandbox']): string {
  const mode = sandbox?.mode ?? 'auto';
  const allowNetwork = sandbox?.allow_network ?? false;
  const parts = [`mode=${mode}`, `allow_network=${String(allowNetwork)}`];
  if (sandbox?.memory_max) parts.push(`memory_max=${sandbox.memory_max}`);
  if (sandbox?.cpu_quota) parts.push(`cpu_quota=${sandbox.cpu_quota}`);
  if (sandbox?.tasks_max !== undefined) parts.push(`tasks_max=${sandbox.tasks_max}`);
  return `Sandbox: ${parts.join(', ')}`;
}

export function formatStudyApprovalDetails(binding: PreparedStudyApprovalResponse['binding']): string[] {
  const lines: string[] = [
    `Project: ${binding.project_root}`,
    `Study ID: ${binding.study_id} (epoch ${binding.protocol_epoch})`,
    `Base ref: ${binding.base_ref} (${binding.base_ref_sha.slice(0, 12)})`,
    `command_template: ${JSON.stringify(binding.command_template)}`,
    `eval_command_template: ${binding.eval_command_template ? JSON.stringify(binding.eval_command_template) : 'null'}`,
    `Immutable paths: ${JSON.stringify(binding.immutable_paths)}`,
    `Immutable SHA-256: ${binding.immutable_digest.slice(0, 16)}`,
    `Mutable paths: ${JSON.stringify(binding.mutable_paths)}`,
    `Limits: max_runs=${binding.max_runs}, max_wall_time_sec=${binding.max_wall_time_sec}s, max_total_wall_time_sec=${binding.max_total_wall_time_sec}s, max_concurrent_runs=${binding.max_concurrent_runs ?? 1}`,
    `Promotion & retention: promote_after_seeds=${binding.promote_after_seeds ?? 1}, promote_require_ci=${String(Boolean(binding.promote_require_ci))}, auto_promote=${String(Boolean(binding.auto_promote))}, auto_prune=${String(Boolean(binding.auto_prune))}${binding.keep_top_k != null ? `, keep_top_k=${binding.keep_top_k}` : ''}${binding.warn_eval_peeks != null ? `, warn_eval_peeks=${binding.warn_eval_peeks}` : ''}`,
    formatSandboxLine(binding.sandbox),
  ];
  if (binding.metric || binding.direction || binding.protocol) {
    lines.push(
      `Metric & protocol: metric=${binding.metric ?? '(unpinned)'}, direction=${binding.direction ?? '(unpinned)'}${binding.protocol ? `, protocol=${JSON.stringify(binding.protocol)}` : ''}`,
    );
  }
  if (binding.allowed_output_paths && binding.allowed_output_paths.length > 0) {
    lines.push(`Allowed output paths: ${JSON.stringify(binding.allowed_output_paths)}`);
  }
  if (binding.symlink_caches && Object.keys(binding.symlink_caches).length > 0) {
    lines.push(`Symlink caches: ${JSON.stringify(binding.symlink_caches)}`);
  }
  if (binding.watchdogs && Object.keys(binding.watchdogs).length > 0) {
    lines.push(`Watchdogs: ${JSON.stringify(binding.watchdogs)}`);
  }
  if (binding.sinks && binding.sinks.length > 0) {
    lines.push(`Sinks: ${JSON.stringify(binding.sinks)}`);
  }
  lines.push(`Approval digest: ${binding.approval_digest.slice(0, 16)}`);
  return lines;
}

export function isUnlockPreviewComplete(prepared: PreparedUnlockApprovalResponse | null): boolean {
  if (!prepared) return false;
  if (prepared.patch_truncated === true) return false;
  if (typeof prepared.patch_preview !== 'string' || prepared.patch_preview.length === 0) return false;
  return true;
}

export function formatUnlockApprovalDetails(prepared: PreparedUnlockApprovalResponse): string[] {
  const b = prepared.binding;
  const lines: string[] = [
    `Project: ${b.project_root}`,
    `Study ID: ${b.study_id}`,
    `Unlock ID: ${b.unlock_id}`,
    `Reason: ${b.reason}`,
    `Base ref: ${b.base_ref} (${b.base_ref_sha.slice(0, 12)})`,
    `Patch: ${b.patch_path}${prepared.patch_bytes !== undefined ? ` (${prepared.patch_bytes} bytes)` : ''}`,
    `Patch SHA-256: ${b.patch_sha256}`,
  ];
  if (b.command_template) {
    lines.push(`command_template: ${JSON.stringify(b.command_template)}`);
  }
  if (b.eval_command_template !== undefined) {
    lines.push(`eval_command_template: ${b.eval_command_template ? JSON.stringify(b.eval_command_template) : 'null'}`);
  }
  if (b.max_runs !== undefined && b.max_wall_time_sec !== undefined && b.max_total_wall_time_sec !== undefined) {
    lines.push(
      `Limits: max_runs=${b.max_runs}, max_wall_time_sec=${b.max_wall_time_sec}s, max_total_wall_time_sec=${b.max_total_wall_time_sec}s, max_concurrent_runs=${b.max_concurrent_runs ?? 1}`,
    );
  }
  if (b.pre_unlock_approval_digest) {
    lines.push(`Pre-unlock config digest: ${b.pre_unlock_approval_digest.slice(0, 16)}`);
  }
  if (b.prior_approved_at !== undefined) {
    lines.push(`Prior approval: ${b.prior_approved_at ?? '(unapproved)'}`);
  }
  if (!isUnlockPreviewComplete(prepared)) {
    lines.push('BLOCKED: Complete frozen unlock patch preview is unavailable or truncated; confirmation is disabled.');
  }
  return lines;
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
  initialPreparedStudyApproval = null,
  initialPreparedUnlockApproval = null,
}) => {
  const [preparedStudyApproval, setPreparedStudyApproval] = useState<PreparedStudyApprovalResponse | null>(
    initialPreparedStudyApproval,
  );
  const [preparedUnlockApproval, setPreparedUnlockApproval] = useState<PreparedUnlockApprovalResponse | null>(
    initialPreparedUnlockApproval,
  );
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
        details={preparedStudyApproval ? formatStudyApprovalDetails(preparedStudyApproval.binding) : []}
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
            ? isUnlockPreviewComplete(preparedUnlockApproval)
              ? `Approve unlock proposal for "${preparedUnlockApproval.binding.study_title}". This bumps protocol_epoch from ${preparedUnlockApproval.binding.protocol_epoch} to ${preparedUnlockApproval.binding.next_protocol_epoch}.`
              : `Cannot confirm unlock proposal for "${preparedUnlockApproval.binding.study_title}": complete frozen patch preview is unavailable or truncated.`
            : ''
        }
        details={preparedUnlockApproval ? formatUnlockApprovalDetails(preparedUnlockApproval) : []}
        codePreview={isUnlockPreviewComplete(preparedUnlockApproval) ? preparedUnlockApproval!.patch_preview : null}
        confirmLabel="Confirm & Approve Unlock"
        confirmDisabled={!isUnlockPreviewComplete(preparedUnlockApproval)}
        variant="warn"
        busy={busy}
        onCancel={() => setPreparedUnlockApproval(null)}
        onConfirm={() => {
          const frozen = preparedUnlockApproval;
          if (!frozen || !isUnlockPreviewComplete(frozen)) return;
          void onApproveUnlock(frozen.binding.study_id, frozen).finally(() => setPreparedUnlockApproval(null));
        }}
      />
    </div>
  );
};
