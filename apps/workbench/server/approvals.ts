import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import {
  approveAutonomousStudy,
  approveStudyUnlock,
  applyStudyRunToBranch,
  prepareStudyApproval,
  prepareStudyRunApply,
  Store,
  type ApplyStudyRunResult,
  type Study,
} from '@mlstack/engine';
import { formatUnlockReviewPrompt } from '@mlstack/autonomy';

export type ApprovalKind = 'approve_study' | 'approve_unlock' | 'apply_run';

export interface StudyApprovalReviewBinding {
  kind: 'approve_study';
  project_id: string;
  project_root: string;
  study_id: string;
  study_title: string;
  study_status: string;
  protocol_epoch: number;
  base_ref: string;
  base_ref_sha: string;
  root_run_id: string | null;
  root_run_source_digest: string | null;
  command_template: string[];
  eval_command_template: string[] | null;
  immutable_paths: string[];
  mutable_paths: string[];
  max_runs: number;
  max_wall_time_sec: number;
  max_total_wall_time_sec: number;
  immutable_digest: string;
  approval_digest: string;
  prior_approved_at: string | null;
  prior_approval_digest: string | null;
}

export interface UnlockApprovalReviewBinding {
  kind: 'approve_unlock';
  project_id: string;
  project_root: string;
  study_id: string;
  study_title: string;
  protocol_epoch: number;
  next_protocol_epoch: number;
  base_ref: string;
  base_ref_sha: string;
  immutable_digest: string;
  unlock_id: string;
  patch_path: string;
  patch_sha256: string;
  reason: string;
  proposed_at: string;
  proposed_by: string;
}

export interface ApplyApprovalReviewBinding {
  kind: 'apply_run';
  project_id: string;
  project_root: string;
  study_id: string;
  study_title: string;
  run_id: string;
  run_name: string;
  run_source_digest: string | null;
  protocol_epoch: number;
  base_ref: string;
  base_ref_sha: string;
  worktree_branch: string;
  run_branch_sha: string;
  branch: string;
  patch_sha256: string;
  files_changed: number;
  lines_added: number;
  lines_removed: number;
  modified_files: string[];
}

export type ApprovalReviewBinding =
  | StudyApprovalReviewBinding
  | UnlockApprovalReviewBinding
  | ApplyApprovalReviewBinding;

interface StoredApprovalEntry<B extends ApprovalReviewBinding = ApprovalReviewBinding> {
  approval_id: string;
  binding: B;
  created_at: string;
  expires_at: string;
  expires_ms: number;
  used: boolean;
}

const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
const MAX_STORED_APPROVALS = 512;
const MAX_UNLOCK_PREVIEW_BYTES = 64 * 1024;

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function gitRevParse(repoRoot: string, ref: string): string {
  try {
    return execFileSync('git', ['rev-parse', '--verify', ref], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw httpError(409, `Git ref is missing or unreadable: ${ref}`);
  }
}

function checkOptionalStringField(
  body: Record<string, unknown>,
  key: string,
  expected: string | null,
  label: string,
): void {
  if (body[key] === undefined) return;
  if (body[key] !== expected) {
    throw httpError(
      409,
      `Approval mismatch for ${label}: expected ${String(expected)}, received ${String(body[key])}`,
    );
  }
}

function checkOptionalNumberField(
  body: Record<string, unknown>,
  key: string,
  expected: number,
  label: string,
): void {
  if (body[key] === undefined) return;
  if (body[key] !== expected) {
    throw httpError(
      409,
      `Approval mismatch for ${label}: expected ${expected}, received ${String(body[key])}`,
    );
  }
}

/**
 * In-memory, single-use server-prepared approval binding store.
 * Binds Study Approval, Unlock Approval, and Apply Change across the actual human UI wait,
 * rejects stale, mismatched, expired, or replayed submissions, and re-verifies with Engine safeguards.
 */
export class ApprovalBindingStore {
  private readonly entries = new Map<string, StoredApprovalEntry>();
  private readonly ttlMs: number;

  constructor(options: { ttlMs?: number } = {}) {
    this.ttlMs = Math.max(50, options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS);
  }

  private pruneOld(): void {
    if (this.entries.size <= MAX_STORED_APPROVALS) return;
    const nowMs = Date.now();
    for (const [key, entry] of this.entries.entries()) {
      if (entry.expires_ms <= nowMs) {
        this.entries.delete(key);
      }
      if (this.entries.size <= MAX_STORED_APPROVALS) return;
    }
    // Evict oldest entries if still over cap.
    const excess = this.entries.size - MAX_STORED_APPROVALS;
    let removed = 0;
    for (const key of this.entries.keys()) {
      if (removed >= excess) break;
      this.entries.delete(key);
      removed += 1;
    }
  }

  private issue<B extends ApprovalReviewBinding>(binding: B): {
    approval_id: string;
    created_at: string;
    expires_at: string;
  } {
    this.pruneOld();
    const approval_id = `appr-${randomBytes(20).toString('hex')}`;
    const nowMs = Date.now();
    const expiresMs = nowMs + this.ttlMs;
    const created_at = new Date(nowMs).toISOString();
    const expires_at = new Date(expiresMs).toISOString();
    this.entries.set(approval_id, {
      approval_id,
      binding,
      created_at,
      expires_at,
      expires_ms: expiresMs,
      used: false,
    });
    return { approval_id, created_at, expires_at };
  }

  private consume<K extends ApprovalKind>(
    approvalIdRaw: unknown,
    expectedKind: K,
    expectedProjectRoot: string,
    expectedStudyId: string,
  ): Extract<ApprovalReviewBinding, { kind: K }> {
    if (typeof approvalIdRaw !== 'string' || !approvalIdRaw.trim()) {
      throw httpError(400, 'approval_id from a server-prepared review is required');
    }
    const approvalId = approvalIdRaw.trim();
    const entry = this.entries.get(approvalId);
    if (!entry) {
      throw httpError(409, 'Unknown or expired approval_id; prepare a fresh review before confirming');
    }
    if (entry.used) {
      throw httpError(409, 'Approval has already been used (replay rejected); prepare a fresh review');
    }
    // Mark single-use immediately (synchronously) before any async/mutation step to block replays and races.
    entry.used = true;

    if (Date.now() > entry.expires_ms) {
      throw httpError(409, 'Approval review expired; prepare a fresh review before confirming');
    }
    if (entry.binding.kind !== expectedKind) {
      throw httpError(
        409,
        `Approval kind mismatch: prepared for ${entry.binding.kind}, cannot execute ${expectedKind}`,
      );
    }
    if (entry.binding.project_root !== expectedProjectRoot) {
      throw httpError(409, 'Approval project mismatch; prepare a fresh review in the target project');
    }
    if (entry.binding.study_id !== expectedStudyId) {
      throw httpError(
        409,
        `Approval study mismatch: prepared for ${entry.binding.study_id}, cannot apply to ${expectedStudyId}`,
      );
    }
    return entry.binding as Extract<ApprovalReviewBinding, { kind: K }>;
  }

  /** Read-only preparation of autonomous study approval review state. */
  prepareStudy(store: Store, projectRoot: string, studyId: string): {
    approval_id: string;
    created_at: string;
    expires_at: string;
    binding: StudyApprovalReviewBinding;
    prompt: string;
  } {
    const prepared = prepareStudyApproval(store, studyId);
    const study = prepared.study;
    const config = study.config!;
    const baseRef = study.base_ref!;
    const baseRefSha = gitRevParse(store.root, baseRef);
    let rootRunSourceDigest: string | null = null;
    if (study.root_run_id) {
      try {
        rootRunSourceDigest = store.run(study.root_run_id).provenance?.source_digest ?? null;
      } catch {
        rootRunSourceDigest = null;
      }
    }

    const binding: StudyApprovalReviewBinding = {
      kind: 'approve_study',
      project_id: store.project.id,
      project_root: projectRoot,
      study_id: study.id,
      study_title: study.title,
      study_status: study.status ?? 'active',
      protocol_epoch: study.protocol_epoch ?? 1,
      base_ref: baseRef,
      base_ref_sha: baseRefSha,
      root_run_id: study.root_run_id ?? null,
      root_run_source_digest: rootRunSourceDigest,
      command_template: [...config.command_template],
      eval_command_template: config.eval_command_template ? [...config.eval_command_template] : null,
      immutable_paths: [...config.immutable_paths],
      mutable_paths: [...config.mutable_paths],
      max_runs: config.max_runs,
      max_wall_time_sec: config.max_wall_time_sec,
      max_total_wall_time_sec: config.max_total_wall_time_sec,
      immutable_digest: prepared.immutableDigest,
      approval_digest: prepared.approvalDigest,
      prior_approved_at: config.approved_at ?? null,
      prior_approval_digest: config.approval_digest ?? null,
    };
    const issued = this.issue(binding);
    return { ...issued, binding, prompt: prepared.prompt };
  }

  /** Read-only preparation of immutable-path unlock review state. */
  prepareUnlock(store: Store, projectRoot: string, studyId: string): {
    approval_id: string;
    created_at: string;
    expires_at: string;
    binding: UnlockApprovalReviewBinding;
    patch_preview: string;
    prompt: string;
  } {
    const study = store.study(studyId);
    if (study.mode !== 'autonomous' || !study.config || !study.base_ref) {
      throw httpError(400, 'Study is not an autonomous study');
    }
    if (study.status !== 'paused_awaiting_approval' || !study.pending_unlock) {
      throw httpError(400, 'Study has no pending unlock proposal to review');
    }
    const proposal = study.pending_unlock;
    const storedPatch = resolve(store.root, proposal.patch_path);
    if (!storedPatch.startsWith(store.root + sep) || !existsSync(storedPatch)) {
      throw httpError(409, 'Stored unlock patch file is missing or escapes repository root');
    }
    const patchBytes = readFileSync(storedPatch);
    if (sha256(patchBytes) !== proposal.patch_sha256) {
      throw httpError(409, 'Unlock patch integrity check failed');
    }
    const patchText = patchBytes.toString('utf8');
    const patchPreview =
      patchText.length > MAX_UNLOCK_PREVIEW_BYTES
        ? `${patchText.slice(0, MAX_UNLOCK_PREVIEW_BYTES)}\n... [truncated]`
        : patchText;
    const baseRefSha = gitRevParse(store.root, study.base_ref);
    const epoch = study.protocol_epoch ?? 1;

    const binding: UnlockApprovalReviewBinding = {
      kind: 'approve_unlock',
      project_id: store.project.id,
      project_root: projectRoot,
      study_id: study.id,
      study_title: study.title,
      protocol_epoch: epoch,
      next_protocol_epoch: epoch + 1,
      base_ref: study.base_ref,
      base_ref_sha: baseRefSha,
      immutable_digest: study.config.immutable_digest,
      unlock_id: proposal.id,
      patch_path: proposal.patch_path,
      patch_sha256: proposal.patch_sha256,
      reason: proposal.reason,
      proposed_at: proposal.proposed_at,
      proposed_by: proposal.proposed_by,
    };
    const prompt = formatUnlockReviewPrompt(store, study);
    const issued = this.issue(binding);
    return { ...issued, binding, patch_preview: patchPreview, prompt };
  }

  /** Read-only preparation of candidate run apply review state + exact reviewed patch. */
  prepareApply(
    store: Store,
    projectRoot: string,
    studyId: string,
    runId: string,
    branchName?: string,
  ): {
    approval_id: string;
    created_at: string;
    expires_at: string;
    binding: ApplyApprovalReviewBinding;
    patch: string;
    prompt: string;
  } {
    const prepared = prepareStudyRunApply(store, studyId, runId, { branchName });
    const baseRefSha = gitRevParse(store.root, prepared.base_ref);
    const worktreeBranch = prepared.run.worktree_branch!;
    const runBranchSha = gitRevParse(store.root, worktreeBranch);

    const binding: ApplyApprovalReviewBinding = {
      kind: 'apply_run',
      project_id: store.project.id,
      project_root: projectRoot,
      study_id: prepared.study.id,
      study_title: prepared.study.title,
      run_id: prepared.run.id,
      run_name: prepared.run.spec.name,
      run_source_digest: prepared.run.provenance?.source_digest ?? null,
      protocol_epoch: prepared.study.protocol_epoch ?? 1,
      base_ref: prepared.base_ref,
      base_ref_sha: baseRefSha,
      worktree_branch: worktreeBranch,
      run_branch_sha: runBranchSha,
      branch: prepared.branch,
      patch_sha256: prepared.patch_sha256,
      files_changed: prepared.files_changed,
      lines_added: prepared.lines_added,
      lines_removed: prepared.lines_removed,
      modified_files: prepared.modified_files,
    };
    const issued = this.issue(binding);
    return { ...issued, binding, patch: prepared.patch, prompt: prepared.prompt };
  }

  /** Re-verify bound study approval against live Engine/Git state and commit via `approveAutonomousStudy`. */
  commitStudyApproval(
    store: Store,
    projectRoot: string,
    studyId: string,
    body: Record<string, unknown>,
  ): { approved: true; study: Study } {
    const binding = this.consume(body.approval_id, 'approve_study', projectRoot, studyId);
    if (store.project.id !== binding.project_id) {
      throw httpError(409, 'Project identity changed while study approval was pending');
    }
    checkOptionalStringField(body, 'project_id', binding.project_id, 'project_id');
    checkOptionalStringField(body, 'study_id', binding.study_id, 'study_id');
    checkOptionalStringField(body, 'base_ref', binding.base_ref, 'base_ref');
    checkOptionalStringField(body, 'base_ref_sha', binding.base_ref_sha, 'base_ref_sha');
    checkOptionalNumberField(body, 'protocol_epoch', binding.protocol_epoch, 'protocol_epoch');
    checkOptionalStringField(body, 'immutable_digest', binding.immutable_digest, 'immutable_digest');
    checkOptionalStringField(body, 'approval_digest', binding.approval_digest, 'approval_digest');

    const liveStudy = store.study(studyId);
    if (liveStudy.mode !== 'autonomous' || !liveStudy.config || !liveStudy.base_ref) {
      throw httpError(409, 'Study is no longer eligible for autonomous study approval');
    }
    if ((liveStudy.status ?? 'active') !== binding.study_status) {
      throw httpError(409, 'Study status changed while approval was pending. Review and approve again.');
    }
    if ((liveStudy.protocol_epoch ?? 1) !== binding.protocol_epoch) {
      throw httpError(409, 'Study protocol_epoch changed while approval was pending. Review and approve again.');
    }
    if (liveStudy.base_ref !== binding.base_ref || gitRevParse(store.root, liveStudy.base_ref) !== binding.base_ref_sha) {
      throw httpError(409, 'Study base_ref changed while approval was pending. Review and approve again.');
    }
    if ((liveStudy.root_run_id ?? null) !== binding.root_run_id) {
      throw httpError(409, 'Study baseline root_run_id changed while approval was pending. Review and approve again.');
    }
    if (binding.root_run_id) {
      const liveRootSourceDigest = store.run(binding.root_run_id).provenance?.source_digest ?? null;
      if (liveRootSourceDigest !== binding.root_run_source_digest) {
        throw httpError(409, 'Baseline source_digest changed while approval was pending. Review and approve again.');
      }
    }
    if (
      (liveStudy.config.approved_at ?? null) !== binding.prior_approved_at ||
      (liveStudy.config.approval_digest ?? null) !== binding.prior_approval_digest
    ) {
      throw httpError(409, 'Study approval state changed while approval was pending. Refresh and review again.');
    }

    try {
      const study = approveAutonomousStudy(store, studyId, {
        expectedImmutableDigest: binding.immutable_digest,
        expectedApprovalDigest: binding.approval_digest,
      });
      return { approved: true, study };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw httpError(409, msg);
    }
  }

  /** Re-verify bound unlock approval against live Engine/Git state and commit via `approveStudyUnlock`. */
  commitUnlockApproval(
    store: Store,
    projectRoot: string,
    studyId: string,
    body: Record<string, unknown>,
  ): { approved: true; result: ReturnType<typeof approveStudyUnlock> } {
    const binding = this.consume(body.approval_id, 'approve_unlock', projectRoot, studyId);
    if (store.project.id !== binding.project_id) {
      throw httpError(409, 'Project identity changed while unlock approval was pending');
    }
    checkOptionalStringField(body, 'project_id', binding.project_id, 'project_id');
    checkOptionalStringField(body, 'study_id', binding.study_id, 'study_id');
    checkOptionalStringField(body, 'unlock_id', binding.unlock_id, 'unlock_id');
    checkOptionalStringField(body, 'patch_sha256', binding.patch_sha256, 'patch_sha256');
    checkOptionalStringField(body, 'base_ref', binding.base_ref, 'base_ref');
    checkOptionalStringField(body, 'base_ref_sha', binding.base_ref_sha, 'base_ref_sha');
    checkOptionalNumberField(body, 'protocol_epoch', binding.protocol_epoch, 'protocol_epoch');
    checkOptionalStringField(body, 'immutable_digest', binding.immutable_digest, 'immutable_digest');

    const liveStudy = store.study(studyId);
    if (liveStudy.status !== 'paused_awaiting_approval' || !liveStudy.pending_unlock || !liveStudy.config || !liveStudy.base_ref) {
      throw httpError(409, 'Study unlock state changed while approval was pending. Refresh and review again.');
    }
    if ((liveStudy.protocol_epoch ?? 1) !== binding.protocol_epoch) {
      throw httpError(409, 'Study protocol_epoch changed while unlock approval was pending');
    }
    if (liveStudy.base_ref !== binding.base_ref || gitRevParse(store.root, liveStudy.base_ref) !== binding.base_ref_sha) {
      throw httpError(409, 'Study base_ref changed while unlock approval was pending');
    }
    if (liveStudy.config.immutable_digest !== binding.immutable_digest) {
      throw httpError(409, 'Study immutable_digest changed while unlock approval was pending');
    }

    try {
      const result = approveStudyUnlock(store, studyId, {
        expectedUnlockId: binding.unlock_id,
        expectedPatchSha256: binding.patch_sha256,
      });
      return { approved: true, result };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw httpError(409, msg);
    }
  }

  /** Re-verify bound run apply approval against live Engine/Git state and commit via `applyStudyRunToBranch`. */
  commitApplyApproval(
    store: Store,
    projectRoot: string,
    studyId: string,
    body: Record<string, unknown>,
  ): { applied: true; result: ApplyStudyRunResult } {
    const runId = typeof body.run_id === 'string' ? body.run_id.trim() : '';
    if (!runId) {
      throw httpError(400, 'run_id is required');
    }
    const binding = this.consume(body.approval_id, 'apply_run', projectRoot, studyId);
    if (store.project.id !== binding.project_id) {
      throw httpError(409, 'Project identity changed while apply approval was pending');
    }
    if (runId !== binding.run_id) {
      throw httpError(
        409,
        `Approval run mismatch: reviewed diff belongs to run ${binding.run_id}, refusing to apply run ${runId}`,
      );
    }
    checkOptionalStringField(body, 'project_id', binding.project_id, 'project_id');
    checkOptionalStringField(body, 'study_id', binding.study_id, 'study_id');
    checkOptionalStringField(body, 'branch', binding.branch, 'branch');
    checkOptionalStringField(body, 'base_ref', binding.base_ref, 'base_ref');
    checkOptionalStringField(body, 'base_ref_sha', binding.base_ref_sha, 'base_ref_sha');
    checkOptionalStringField(body, 'worktree_branch', binding.worktree_branch, 'worktree_branch');
    checkOptionalStringField(body, 'run_branch_sha', binding.run_branch_sha, 'run_branch_sha');
    checkOptionalStringField(body, 'patch_sha256', binding.patch_sha256, 'patch_sha256');
    checkOptionalNumberField(body, 'protocol_epoch', binding.protocol_epoch, 'protocol_epoch');

    const liveStudy = store.study(studyId);
    if (!liveStudy.base_ref || liveStudy.base_ref !== binding.base_ref) {
      throw httpError(409, 'Study base_ref changed while apply approval was pending');
    }
    if (gitRevParse(store.root, liveStudy.base_ref) !== binding.base_ref_sha) {
      throw httpError(409, 'Study base_ref commit changed while apply approval was pending');
    }
    if ((liveStudy.protocol_epoch ?? 1) !== binding.protocol_epoch) {
      throw httpError(409, 'Study protocol_epoch changed while apply approval was pending');
    }
    const liveRun = store.run(binding.run_id);
    if (liveRun.study_id !== studyId) {
      throw httpError(409, `Run ${binding.run_id} does not belong to study ${studyId}`);
    }
    if (!liveRun.worktree_branch || liveRun.worktree_branch !== binding.worktree_branch) {
      throw httpError(409, 'Candidate run worktree_branch changed while apply approval was pending');
    }
    if (gitRevParse(store.root, liveRun.worktree_branch) !== binding.run_branch_sha) {
      throw httpError(409, 'Candidate run branch commit changed while apply approval was pending');
    }
    if ((liveRun.provenance?.source_digest ?? null) !== binding.run_source_digest) {
      throw httpError(409, 'Candidate run source_digest changed while apply approval was pending');
    }

    try {
      const result = applyStudyRunToBranch(store, studyId, binding.run_id, {
        branchName: binding.branch,
        expectedPatchSha256: binding.patch_sha256,
      });
      return { applied: true, result };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw httpError(409, msg);
    }
  }
}
