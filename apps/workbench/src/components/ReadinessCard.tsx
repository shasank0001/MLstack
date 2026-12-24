import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy as CopyIcon } from 'lucide-react';
import { getDesktopBridge } from '../notifications.js';
import { AsyncEpochGuard, shouldAcceptPreparedApproval } from '../state.js';
import type {
  PreparedStudyApprovalResponse,
  PreparedUnlockApprovalResponse,
  StudyReadinessReport,
  StudySummary,
} from '../types.js';
import { ConfirmModal } from './ConfirmModal.js';

export interface ReadinessCardProps {
  projectId?: string | null;
  projectRoot?: string | null;
  remoteMonitor?: boolean;
  study: StudySummary | null;
  readiness: StudyReadinessReport | null;
  readinessError?: string | null;
  onRetryReadiness?: () => void;
  busy: boolean;
  compact?: boolean;
  theme?: 'dark' | 'light';
  onOpenExperiments?: () => void;
  onPrepareApproveStudy: (studyId: string) => Promise<PreparedStudyApprovalResponse | null>;
  onApproveStudy: (studyId: string, prepared: PreparedStudyApprovalResponse) => Promise<void>;
  onPrepareApproveUnlock: (studyId: string) => Promise<PreparedUnlockApprovalResponse | null>;
  onApproveUnlock: (studyId: string, prepared: PreparedUnlockApprovalResponse) => Promise<void>;
  onRejectUnlock: (studyId: string, prepared: PreparedUnlockApprovalResponse, reason?: string) => Promise<void>;
  /** Optional initial server-prepared approval reviews (used for deterministic rendering checks). */
  initialPreparedStudyApproval?: PreparedStudyApprovalResponse | null;
  initialPreparedUnlockApproval?: PreparedUnlockApprovalResponse | null;
}

function formatSandboxLine(sandbox: PreparedStudyApprovalResponse['binding']['sandbox'] | null | undefined): string {
  const mode = sandbox?.mode ?? 'auto';
  const allowNetwork = sandbox?.allow_network ?? false;
  const parts = [`mode=${mode}`, `allow_network=${String(allowNetwork)}`];
  if (sandbox?.memory_max) parts.push(`memory_max=${sandbox.memory_max}`);
  if (sandbox?.cpu_quota) parts.push(`cpu_quota=${sandbox.cpu_quota}`);
  if (sandbox?.tasks_max !== undefined) parts.push(`tasks_max=${sandbox.tasks_max}`);
  return `Sandbox: ${parts.join(', ')}`;
}

export function formatStudyContractDetails(
  study: StudySummary,
  readiness: StudyReadinessReport,
): string[] {
  const cfg = study.config;
  const lines: string[] = [
    `Study: ${study.title} (${study.id}) · mode=${study.mode} · status=${study.status} · epoch=${study.protocol_epoch ?? 1}`,
    `Goal / Hypothesis: ${study.hypothesis}`,
  ];
  if (study.baseline_run) {
    const b = study.baseline_run;
    lines.push(
      `Baseline: ${b.id} (${b.name}) · ${b.metric}=${b.value ?? 'n/a'} (${b.direction}) · provenance=${b.provenance} · epoch=${b.protocol_epoch} · status=${b.status}`,
    );
  } else if (study.root_run_id) {
    lines.push(`Baseline: ${study.root_run_id} (provenance unavailable)`);
  } else {
    lines.push('Baseline: None adopted yet');
  }
  if (study.base_ref) {
    lines.push(`Base ref: ${study.base_ref}`);
  }
  if (cfg) {
    lines.push(
      `Evaluation protocol: metric=${cfg.metric ?? '(unpinned)'}, direction=${cfg.direction ?? '(unpinned)'}${
        cfg.protocol ? `, protocol=${JSON.stringify(cfg.protocol)}` : ''
      }`,
    );
    lines.push(`command_template: ${cfg.command_template ? JSON.stringify(cfg.command_template) : '(none)'}`);
    lines.push(
      `eval_command_template: ${cfg.eval_command_template ? JSON.stringify(cfg.eval_command_template) : 'null'}`,
    );
    lines.push(`Mutable paths: ${JSON.stringify(cfg.mutable_paths)}`);
    lines.push(`Immutable paths: ${JSON.stringify(cfg.immutable_paths)}`);
    if (cfg.allowed_output_paths && cfg.allowed_output_paths.length > 0) {
      lines.push(`Allowed output paths: ${JSON.stringify(cfg.allowed_output_paths)}`);
    }
    lines.push(
      `Limits: max_runs=${cfg.max_runs}, max_wall_time_sec=${cfg.max_wall_time_sec}s, max_total_wall_time_sec=${cfg.max_total_wall_time_sec}s`,
    );
    lines.push(
      `Concurrency: effective=${readiness.effective_max_concurrent_runs}/${readiness.configured_max_concurrent_runs}${
        readiness.concurrency_note ? ` (${readiness.concurrency_note})` : ''
      }`,
    );
    lines.push(formatSandboxLine(cfg.sandbox));
    lines.push(
      `Approval state: ${readiness.approved ? `approved (${cfg.approved_at ?? 'yes'})` : 'unapproved'} · can_start_auto_mode=${String(readiness.can_start_auto_mode)}`,
    );
  } else {
    lines.push('Autonomous contract: Not configured (interactive study).');
  }
  const blockers = readiness.checks.filter(c => c.status === 'fail');
  if (blockers.length > 0) {
    lines.push(
      `Actionable blockers (${blockers.length}): ${blockers
        .map(b => `${b.label}: ${b.message}${b.remediation ? ` [${b.remediation}]` : ''}`)
        .join(' | ')}`,
    );
  } else {
    lines.push('Actionable blockers: None');
  }
  return lines;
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
    `Protocol epoch: ${b.protocol_epoch} -> ${b.next_protocol_epoch}`,
    `Unlock ID: ${b.unlock_id} (proposed by ${b.proposed_by} at ${b.proposed_at})`,
    `Reason: ${b.reason}`,
    `Base ref: ${b.base_ref} (${b.base_ref_sha.slice(0, 12)})`,
    `Patch: ${b.patch_path}${prepared.patch_bytes !== undefined ? ` (${prepared.patch_bytes} bytes)` : ''}`,
    `Patch SHA-256: ${b.patch_sha256}`,
  ];
  if (b.affected_paths && b.affected_paths.length > 0) {
    lines.push(`Affected paths: ${JSON.stringify(b.affected_paths)}`);
  }
  if (b.immutable_paths && b.immutable_paths.length > 0) {
    lines.push(`Immutable paths: ${JSON.stringify(b.immutable_paths)}`);
  }
  if (b.mutable_paths && b.mutable_paths.length > 0) {
    lines.push(`Mutable paths: ${JSON.stringify(b.mutable_paths)}`);
  }
  if (b.root_run_id) {
    lines.push(
      `Root run: ${b.root_run_id}${b.root_run_source_digest ? ` (source ${b.root_run_source_digest.slice(0, 12)})` : ''}`,
    );
  }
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

export function formatReadinessLabel(readiness: StudyReadinessReport['readiness']): string {
  switch (readiness) {
    case 'ready':
      return 'Ready';
    case 'partially_ready':
      return 'Partially ready';
    case 'blocked':
      return 'Blocked';
  }
}

export function buildDialogApprovalCommand(study: Pick<StudySummary, 'id' | 'pending_unlock'>): string {
  return study.pending_unlock
    ? `mlctl study approve-unlock ${study.id} --dialog`
    : `mlctl study approve ${study.id} --dialog`;
}

export const ReadinessCard: React.FC<ReadinessCardProps> = ({
  projectId = null,
  projectRoot,
  remoteMonitor = false,
  study,
  readiness,
  readinessError = null,
  onRetryReadiness,
  busy,
  compact = false,
  theme,
  onOpenExperiments,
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
  const [contractOpen, setContractOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [preparing, setPreparing] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState(false);

  const shouldDefaultExpanded = Boolean(
    !readiness?.approved ||
      readiness.readiness === 'blocked' ||
      study?.pending_unlock ||
      study?.status === 'draft' ||
      study?.status === 'paused_awaiting_approval',
  );
  const [expanded, setExpanded] = useState<boolean>(shouldDefaultExpanded);

  const studyIdRef = useRef<string | null>(study?.id ?? null);
  const projectIdRef = useRef<string | null>(projectId);
  const prepareGuardRef = useRef(new AsyncEpochGuard());

  // Dismiss any open approval/contract modal and invalidate in-flight prepare requests on project or study navigation.
  useEffect(() => {
    studyIdRef.current = study?.id ?? null;
    projectIdRef.current = projectId;
    prepareGuardRef.current.invalidate('approve_study');
    prepareGuardRef.current.invalidate('approve_unlock');
    setPreparedStudyApproval(null);
    setPreparedUnlockApproval(null);
    setContractOpen(false);
    setRejectReason('');
    setPreparing(false);
    setCopiedCommand(false);
  }, [projectId, study?.id]);

  // Auto-expand whenever the study becomes blocked/draft/unapproved or gains a pending unlock;
  // auto-collapse once approved and ready with no pending unlock.
  useEffect(() => {
    setExpanded(shouldDefaultExpanded);
  }, [study?.id, shouldDefaultExpanded]);

  if (!study) {
    if (compact) return null;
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

  if (!readiness || readiness.study_id !== study.id) {
    if (readinessError) {
      return (
        <div className={compact ? 'card chat-readiness-strip' : 'card'} role="alert">
          <div className="card-header">
            <h2 className="card-title">Study Contract Readiness</h2>
            <span className="badge badge-danger">unavailable</span>
          </div>
          <p className="muted" style={{ margin: '0 0 8px' }}>
            Failed to load study readiness: {readinessError}
          </p>
          {onRetryReadiness && (
            <button type="button" className="btn-primary btn-compact" onClick={onRetryReadiness}>
              Retry readiness
            </button>
          )}
        </div>
      );
    }
    if (compact) return null;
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

  const blockers = readiness.checks.filter(c => c.status === 'fail');
  const desktop = !remoteMonitor && Boolean(getDesktopBridge()?.getBootstrap);
  const needsApproval = study.mode === 'autonomous' && !readiness.approved;
  const dialogCommand = buildDialogApprovalCommand(study);
  const copyDialogCommand = async () => {
    try {
      await navigator.clipboard.writeText(dialogCommand);
      setCopiedCommand(true);
      setTimeout(() => setCopiedCommand(false), 1500);
    } catch {
      setCopiedCommand(false);
    }
  };
  const reviewHint = !desktop && (needsApproval || study.pending_unlock) && (remoteMonitor ?
    <p className="muted">Review the {study.pending_unlock ? 'unlock' : 'study contract'} on Desktop. This phone can monitor, pause, steer, resume and stop.</p> :
    <div className="readiness-cli-hint" style={{ marginTop: 6, marginBottom: compact ? 0 : 10 }}>
      <span className="muted">
        Review this {study.pending_unlock ? 'unlock' : 'study'} in MLStack Desktop or run with <code className="mono">--dialog</code>:
      </span>
      <div className="provider-cmd-row">
        <code className="provider-cmd-code">{dialogCommand}</code>
        <button
          type="button"
          className="btn-ghost btn-compact"
          aria-label="Copy mlctl approval command"
          onClick={() => void copyDialogCommand()}
        >
          {copiedCommand ? <Check size={12} aria-hidden="true" /> : <CopyIcon size={12} aria-hidden="true" />}
          {copiedCommand ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
  const readinessLabel = formatReadinessLabel(readiness.readiness);
  const approvalLabel = readiness.approved ? 'Approved' : 'Needs approval';
  const autoModeLabel = readiness.can_start_auto_mode ? 'Auto Mode ready' : 'Auto Mode blocked';
  const isCollapsible =
    !compact &&
    readiness.approved &&
    !study.pending_unlock &&
    readiness.readiness !== 'blocked' &&
    study.status !== 'draft' &&
    study.status !== 'paused_awaiting_approval';
  const canApprove =
    needsApproval && !study.pending_unlock &&
    readiness.checks.filter(c => c.id !== 'study_approval' && c.status === 'fail').length === 0;

  const handleOpenApproveStudy = async () => {
    const originStudyId = study.id;
    const originProjectId = projectId;
    const req = prepareGuardRef.current.begin('approve_study');
    setPreparing(true);
    try {
      const prepared = await onPrepareApproveStudy(originStudyId);
      if (
        prepared &&
        projectIdRef.current === originProjectId &&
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

  const handleOpenUnlockReview = async () => {
    const originStudyId = study.id;
    const originProjectId = projectId;
    const req = prepareGuardRef.current.begin('approve_unlock');
    setPreparing(true);
    try {
      const prepared = await onPrepareApproveUnlock(originStudyId);
      if (
        prepared &&
        projectIdRef.current === originProjectId &&
        shouldAcceptPreparedApproval(
          studyIdRef.current,
          originStudyId,
          req.token,
          prepareGuardRef.current.current('approve_unlock'),
        )
      ) {
        setRejectReason('');
        setPreparedUnlockApproval(prepared);
      }
    } finally {
      if (req.isCurrent()) setPreparing(false);
    }
  };

  const modals = (
    <>
      <ConfirmModal
        open={contractOpen}
        theme={theme}
        title={`Study Contract — ${study.title}`}
        description="Read-only view of the current Study Contract, evaluation protocol, paths, limits, concurrency, sandbox and blockers. Reviewing or approving a contract never launches runs automatically."
        details={formatStudyContractDetails(study, readiness)}
        cancelLabel="Close"
        busy={busy}
        onCancel={() => setContractOpen(false)}
      />

      <ConfirmModal
        open={Boolean(preparedStudyApproval)}
        review={preparedStudyApproval ? { kind: 'approve_study', prepared: preparedStudyApproval, projectRoot,
          studyId: study.id, epoch: study.protocol_epoch, study, eligible: canApprove } : undefined}
        theme={theme}
        title="Approve Autonomous Study Contract"
        description={
          preparedStudyApproval
            ? `Confirm human approval for "${preparedStudyApproval.binding.study_title}" (${preparedStudyApproval.binding.study_id}). This binds the exact reviewed configuration and immutable path digests. Approval alone does not start Auto Mode.`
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
        review={preparedUnlockApproval ? { kind: 'approve_unlock', prepared: preparedUnlockApproval, projectRoot,
          studyId: study.id, epoch: study.protocol_epoch, proposal: study.pending_unlock } : undefined}
        theme={theme}
        title="Review Immutable-Path Unlock"
        description={
          preparedUnlockApproval
            ? isUnlockPreviewComplete(preparedUnlockApproval)
              ? `Review unlock proposal ${preparedUnlockApproval.binding.unlock_id} for "${preparedUnlockApproval.binding.study_title}". Approving bumps protocol_epoch from ${preparedUnlockApproval.binding.protocol_epoch} to ${preparedUnlockApproval.binding.next_protocol_epoch}. Both Approve and Reject are bound to this exact proposal.`
              : `Cannot approve unlock proposal for "${preparedUnlockApproval.binding.study_title}": complete frozen patch preview is unavailable or truncated.`
            : ''
        }
        details={preparedUnlockApproval ? formatUnlockApprovalDetails(preparedUnlockApproval) : []}
        codePreview={isUnlockPreviewComplete(preparedUnlockApproval) ? preparedUnlockApproval!.patch_preview : null}
        codePreviewKind="diff"
        confirmLabel="Confirm & Approve Unlock"
        confirmDisabled={!isUnlockPreviewComplete(preparedUnlockApproval)}
        variant="warn"
        secondaryAction={
          preparedUnlockApproval
            ? {
                label: 'Confirm & Reject Unlock',
                variant: 'danger',
                onClick: () => {
                  const frozen = preparedUnlockApproval;
                  if (!frozen) return;
                  const note = rejectReason.trim() || undefined;
                  void onRejectUnlock(frozen.binding.study_id, frozen, note).finally(() => {
                    setPreparedUnlockApproval(null);
                    setRejectReason('');
                  });
                },
              }
            : undefined
        }
        busy={busy}
        onCancel={() => {
          setPreparedUnlockApproval(null);
          setRejectReason('');
        }}
        onConfirm={() => {
          const frozen = preparedUnlockApproval;
          if (!frozen || !isUnlockPreviewComplete(frozen)) return;
          void onApproveUnlock(frozen.binding.study_id, frozen).finally(() => {
            setPreparedUnlockApproval(null);
            setRejectReason('');
          });
        }}
      >
        {preparedUnlockApproval && (
          <label style={{ display: 'block', marginBottom: 10 }}>
            <span className="muted" style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>
              Optional rejection reason (used only if you click Confirm &amp; Reject Unlock):
            </span>
            <input
              type="text"
              value={rejectReason}
              onChange={e => setRejectReason(e.target.value)}
              placeholder="Rejected from Workbench UI"
              style={{ width: '100%' }}
              disabled={busy}
            />
          </label>
        )}
      </ConfirmModal>
    </>
  );

  if (compact) {
    return (
      <div className="card chat-readiness-strip" aria-label="Study readiness checklist">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 13 }}>Contract: {study.title}</strong>
            <span className={`badge ${readinessClass}`} data-readiness={readiness.readiness}>
              {readinessLabel}
            </span>
            <span className={`badge ${readiness.approved ? 'badge-ok' : 'badge-warn'}`}>
              {approvalLabel}
            </span>
            <span className={`badge ${readiness.can_start_auto_mode ? 'badge-ok' : 'badge-danger'}`}>
              {autoModeLabel}
            </span>
            <span className="muted" style={{ fontSize: 12 }}>
              {readiness.summary.pass} pass · {readiness.summary.warn} warn · {readiness.summary.fail} fail
            </span>
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button type="button" onClick={() => setContractOpen(true)} disabled={busy || preparing}>
              View full contract
            </button>
            {desktop && study.pending_unlock && (
              <button
                type="button"
                className="btn-warn"
                disabled={busy || preparing}
                onClick={() => void handleOpenUnlockReview()}
              >
                Review Unlock
              </button>
            )}
            {desktop && needsApproval && (
              <button
                type="button"
                className="btn-ok"
                disabled={busy || preparing || !canApprove}
                onClick={() => void handleOpenApproveStudy()}
              >
                Approve Study
              </button>
            )}
            {onOpenExperiments && (
              <button type="button" onClick={onOpenExperiments}>
                Supervise
              </button>
            )}
          </div>
        </div>
        {readinessError && (
          <div className="check-item" role="alert" style={{ marginTop: 6 }}>
            <span className="badge badge-danger">refresh failed</span>
            <span className="muted">Showing last loaded readiness — {readinessError}</span>
            {onRetryReadiness && (
              <button type="button" className="btn-ghost btn-compact" onClick={onRetryReadiness}>
                Retry
              </button>
            )}
          </div>
        )}
        {reviewHint}
        {blockers.length > 0 && (
          <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>
            <strong>Blockers:</strong>{' '}
            {blockers
              .slice(0, 2)
              .map(b => `${b.label} (${b.message})`)
              .join(' · ')}
            {blockers.length > 2 ? ` · +${blockers.length - 2} more` : ''}
          </div>
        )}
        {study.pending_unlock && (
          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            <strong>Pending unlock ({study.pending_unlock.id}):</strong> {study.pending_unlock.reason}
          </div>
        )}
        {modals}
      </div>
    );
  }

  return (
    <div className="card">
      <div className="card-header">
        <div className="row" style={{ gap: 6 }}>
          <h2 className="card-title">Study Contract Readiness</h2>
          {isCollapsible && (
            <button
              type="button"
              className="btn-ghost btn-compact"
              aria-expanded={expanded}
              onClick={() => setExpanded(prev => !prev)}
            >
              {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
              {expanded ? 'Hide checks' : 'Show checks'}
            </button>
          )}
        </div>
        <div className="row">
          <span className={`badge ${readinessClass}`} data-readiness={readiness.readiness}>
            {readinessLabel}
          </span>
          <span className={`badge ${readiness.approved ? 'badge-ok' : 'badge-warn'}`}>
            {approvalLabel}
          </span>
          <span className={`badge ${readiness.can_start_auto_mode ? 'badge-ok' : 'badge-danger'}`}>
            {autoModeLabel}
          </span>
          <button type="button" onClick={() => setContractOpen(true)} disabled={busy || preparing}>
            Full Contract
          </button>
        </div>
      </div>

      <div className="row" style={{ marginBottom: expanded || reviewHint || study.pending_unlock ? 10 : 0 }}>
        <span className="muted">
          Checks: <strong>{readiness.summary.pass}</strong> pass · <strong>{readiness.summary.warn}</strong> warn ·{' '}
          <strong>{readiness.summary.fail}</strong> fail
        </span>
        <span className="muted">
          Slots: {readiness.effective_max_concurrent_runs}/{readiness.configured_max_concurrent_runs}
        </span>
        {study.baseline_run && (
          <span className="muted mono" style={{ fontSize: 12 }}>
            Baseline: {study.baseline_run.id} ({study.baseline_run.provenance}, epoch {study.baseline_run.protocol_epoch})
          </span>
        )}
      </div>

      {readinessError && (
        <div className="check-item" role="alert" style={{ marginBottom: 8 }}>
          <span className="badge badge-danger">refresh failed</span>
          <span className="muted">Showing last loaded readiness — {readinessError}</span>
          {onRetryReadiness && (
            <button type="button" className="btn-ghost btn-compact" onClick={onRetryReadiness}>
              Retry
            </button>
          )}
        </div>
      )}

      {reviewHint}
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
            <strong>Pending Immutable-Path Unlock ({study.pending_unlock.id})</strong>
            <div className="muted">{study.pending_unlock.reason}</div>
            <div className="mono muted" style={{ fontSize: 11 }}>
              patch: {study.pending_unlock.patch_path} ({study.pending_unlock.patch_sha256.slice(0, 12)})
            </div>
          </div>
          {desktop && (
            <button
              type="button"
              className="btn-warn"
              disabled={busy || preparing}
              onClick={() => void handleOpenUnlockReview()}
            >
              Review Unlock
            </button>
          )}
        </div>
      )}

      {expanded && (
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
      )}

      {desktop && needsApproval && (
        <div className="row" style={{ marginTop: 12, justifyContent: 'space-between' }}>
          <span className="muted">
            Human approval locks immutable paths and authorizes Auto Mode within the study budget. Approval alone launches nothing.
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

      {modals}
    </div>
  );
};
