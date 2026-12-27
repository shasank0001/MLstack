import type {
  PreparedLaunch, PreparedApplyApprovalResponse, PreparedStudyApprovalResponse, PreparedUnlockApprovalResponse, StudySummary,
} from './types.js';

type Owner = { projectRoot?: string | null; studyId: string | null; epoch?: number };
export type ApprovalReview = Owner & (
  | { kind: 'approve_study'; prepared: PreparedStudyApprovalResponse; study: StudySummary; eligible: boolean }
  | { kind: 'approve_unlock'; prepared: PreparedUnlockApprovalResponse; proposal: StudySummary['pending_unlock'] }
  | { kind: 'launch_run'; prepared: PreparedLaunch; runId: string; projectId: string }
  | { kind: 'apply_run'; prepared: PreparedApplyApprovalResponse; candidateId?: string }
);

// The registry and ledger have independent project IDs. Compare canonical roots here.
// The daemon independently consumes the single-use binding and checks source digests.
export function reviewIssue(review: ApprovalReview, now = Date.now()): string | null {
  const { prepared, projectRoot, studyId, epoch } = review;
  const binding = prepared.binding;
  const expires = Date.parse(prepared.expires_at);
  if (!prepared.approval_id || !Number.isFinite(expires) || now >= expires) return 'This review has expired.';
  if (review.kind !== binding.kind || !studyId || studyId !== binding.study_id ||
      !projectRoot || projectRoot !== binding.project_root || (epoch ?? 1) !== binding.protocol_epoch) {
    return 'The project, study or protocol no longer matches this review.';
  }
  switch (review.kind) {
    case 'approve_study': {
      const { study, eligible, prepared: { binding: contract } } = review;
      if (!eligible || study.id !== studyId || study.pending_unlock || study.status !== contract.study_status ||
          (study.root_run_id ?? null) !== contract.root_run_id || study.base_ref !== contract.base_ref) {
        return 'The study contract or its readiness changed.';
      }
      break;
    }
    case 'approve_unlock': {
      const { proposal, prepared: { binding: unlock } } = review;
      if (!proposal || proposal.id !== unlock.unlock_id || proposal.patch_sha256 !== unlock.patch_sha256 ||
          proposal.patch_path !== unlock.patch_path) return 'The pending unlock changed.';
      break;
    }
    case 'launch_run': {
      const launch = review.prepared.binding;
      if (launch.project_id !== review.projectId || launch.run_id !== review.runId || !launch.approval_digest || !launch.source_digest ||
          !Array.isArray(launch.spec?.command) || !launch.spec.command.length ||
          launch.spec.command.some(arg => typeof arg !== 'string' || arg.includes('\0')) || !launch.spec.command[0]?.trim() ||
          !Number.isSafeInteger(launch.spec.timeout_seconds) || launch.spec.timeout_seconds < 1 ||
          !Array.isArray(launch.source_files)) {
        return 'The run or its launch details changed.';
      }
      break;
    }
    case 'apply_run':
      if (!review.candidateId || review.candidateId !== review.prepared.binding.run_id ||
          !review.prepared.patch?.trim()) return 'The recommended candidate changed or its patch is missing.';
  }
  return null;
}

// Show invisible and bidirectional characters explicitly in the approval text.
export function reviewText(value: unknown) {
  return JSON.stringify(value, null, 2).replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, c =>
    c.split('').map(unit => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join(''));
}
