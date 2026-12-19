import { randomBytes } from 'node:crypto';
import {
  approveAutonomousStudy,
  approveStudyUnlock,
  applyStudyRunToBranch,
  MAX_IMMUTABLE_FILE_BYTES,
  prepareStudyApproval,
  prepareStudyRunApply,
  prepareStudyUnlockApproval,
  rejectStudyUnlock,
  Store,
  type ApplyStudyRunResult,
  type SandboxConfig,
  type Study,
  type WatchdogConfig,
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
  metric: string | null;
  direction: 'maximize' | 'minimize' | null;
  protocol: { dataset: string | null; split: string | null; evaluation: string | null } | null;
  immutable_paths: string[];
  mutable_paths: string[];
  allowed_output_paths: string[];
  symlink_caches: Record<string, string>;
  max_runs: number;
  max_wall_time_sec: number;
  max_total_wall_time_sec: number;
  max_concurrent_runs: number;
  promote_after_seeds: number;
  promote_require_ci: boolean;
  keep_top_k: number | null;
  auto_prune: boolean;
  auto_promote: boolean;
  warn_eval_peeks: number | null;
  sandbox: SandboxConfig | null;
  sinks: string[];
  watchdogs: WatchdogConfig | null;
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
  root_run_id: string | null;
  root_run_source_digest: string | null;
  command_template: string[];
  eval_command_template: string[] | null;
  metric: string | null;
  direction: 'maximize' | 'minimize' | null;
  protocol: { dataset: string | null; split: string | null; evaluation: string | null } | null;
  immutable_paths: string[];
  mutable_paths: string[];
  allowed_output_paths: string[];
  symlink_caches: Record<string, string>;
  max_runs: number;
  max_wall_time_sec: number;
  max_total_wall_time_sec: number;
  max_concurrent_runs: number;
  promote_after_seeds: number;
  promote_require_ci: boolean;
  keep_top_k: number | null;
  auto_prune: boolean;
  auto_promote: boolean;
  warn_eval_peeks: number | null;
  sandbox: SandboxConfig | null;
  sinks: string[];
  watchdogs: WatchdogConfig | null;
  immutable_digest: string;
  pre_unlock_approval_digest: string;
  prior_approved_at: string | null;
  prior_approval_digest: string | null;
  unlock_id: string;
  patch_path: string;
  patch_sha256: string;
  patch_bytes: number;
  affected_paths: string[];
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

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function extractUnifiedDiffPaths(patchText: string): string[] {
  const seen = new Set<string>();
  const lines = patchText.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (m?.[2]) seen.add(m[2].trim());
      else if (m?.[1]) seen.add(m[1].trim());
      continue;
    }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      const raw = line.slice(4).split('\t')[0]?.trim() ?? '';
      if (!raw || raw === '/dev/null') continue;
      const cleaned = raw.replace(/^[ab]\//, '');
      if (cleaned) seen.add(cleaned);
    }
  }
  return [...seen].sort();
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
    const baseRefSha = prepared.baseRefSha;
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
      metric: config.metric ?? null,
      direction: config.direction ?? null,
      protocol: config.protocol
        ? {
            dataset: config.protocol.dataset ?? null,
            split: config.protocol.split ?? null,
            evaluation: config.protocol.evaluation ?? null,
          }
        : null,
      immutable_paths: [...config.immutable_paths],
      mutable_paths: [...config.mutable_paths],
      allowed_output_paths: config.allowed_output_paths ? [...config.allowed_output_paths] : [],
      symlink_caches: config.symlink_caches ? { ...config.symlink_caches } : {},
      max_runs: config.max_runs,
      max_wall_time_sec: config.max_wall_time_sec,
      max_total_wall_time_sec: config.max_total_wall_time_sec,
      max_concurrent_runs: config.max_concurrent_runs ?? 1,
      promote_after_seeds: config.promote_after_seeds ?? 1,
      promote_require_ci: Boolean(config.promote_require_ci),
      keep_top_k: config.keep_top_k ?? null,
      auto_prune: Boolean(config.auto_prune),
      auto_promote: Boolean(config.auto_promote),
      warn_eval_peeks: config.warn_eval_peeks ?? null,
      sandbox: config.sandbox ? { ...config.sandbox } : null,
      sinks: config.sinks ? [...config.sinks] : [],
      watchdogs: config.watchdogs ? { ...config.watchdogs } : null,
      immutable_digest: prepared.immutableDigest,
      approval_digest: prepared.approvalDigest,
      prior_approved_at: config.approved_at ?? null,
      prior_approval_digest: config.approval_digest ?? null,
    };
    const issued = this.issue(binding);
    return { ...issued, binding, prompt: prepared.prompt };
  }

  /** Read-only preparation of immutable-path unlock review state with full unfrozen patch up to Engine limit. */
  prepareUnlock(store: Store, projectRoot: string, studyId: string): {
    approval_id: string;
    created_at: string;
    expires_at: string;
    binding: UnlockApprovalReviewBinding;
    patch_preview: string;
    patch_bytes: number;
    patch_truncated: false;
    prompt: string;
  } {
    let prepared: ReturnType<typeof prepareStudyUnlockApproval>;
    try {
      prepared = prepareStudyUnlockApproval(store, studyId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isBadRequest = /not an autonomous study|no pending unlock proposal/i.test(msg);
      throw httpError(isBadRequest ? 400 : 409, msg);
    }
    const { study, proposal, patchBytes } = prepared;
    const config = study.config!;
    if (patchBytes.byteLength === 0 || patchBytes.byteLength > MAX_IMMUTABLE_FILE_BYTES) {
      throw httpError(
        409,
        `Unlock patch exceeds Engine review limit (${MAX_IMMUTABLE_FILE_BYTES} bytes); refusing to issue approval`,
      );
    }
    let patchText: string;
    try {
      patchText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(patchBytes);
    } catch {
      throw httpError(
        409,
        'Unlock patch contains invalid UTF-8 or binary byte sequences that cannot be losslessly previewed; refusing to issue approval',
      );
    }
    if (!Buffer.from(patchText, 'utf8').equals(patchBytes)) {
      throw httpError(
        409,
        'Unlock patch failed exact UTF-8 byte roundtrip verification; refusing to issue approval',
      );
    }
    const epoch = study.protocol_epoch ?? 1;

    const binding: UnlockApprovalReviewBinding = {
      kind: 'approve_unlock',
      project_id: store.project.id,
      project_root: projectRoot,
      study_id: study.id,
      study_title: study.title,
      protocol_epoch: epoch,
      next_protocol_epoch: epoch + 1,
      base_ref: study.base_ref!,
      base_ref_sha: prepared.baseRefSha,
      root_run_id: prepared.rootRunId,
      root_run_source_digest: prepared.rootRunSourceDigest,
      command_template: [...config.command_template],
      eval_command_template: config.eval_command_template ? [...config.eval_command_template] : null,
      metric: config.metric ?? null,
      direction: config.direction ?? null,
      protocol: config.protocol
        ? {
            dataset: config.protocol.dataset ?? null,
            split: config.protocol.split ?? null,
            evaluation: config.protocol.evaluation ?? null,
          }
        : null,
      immutable_paths: [...config.immutable_paths],
      mutable_paths: [...config.mutable_paths],
      allowed_output_paths: config.allowed_output_paths ? [...config.allowed_output_paths] : [],
      symlink_caches: config.symlink_caches ? { ...config.symlink_caches } : {},
      max_runs: config.max_runs,
      max_wall_time_sec: config.max_wall_time_sec,
      max_total_wall_time_sec: config.max_total_wall_time_sec,
      max_concurrent_runs: config.max_concurrent_runs ?? 1,
      promote_after_seeds: config.promote_after_seeds ?? 1,
      promote_require_ci: Boolean(config.promote_require_ci),
      keep_top_k: config.keep_top_k ?? null,
      auto_prune: Boolean(config.auto_prune),
      auto_promote: Boolean(config.auto_promote),
      warn_eval_peeks: config.warn_eval_peeks ?? null,
      sandbox: config.sandbox ? { ...config.sandbox } : null,
      sinks: config.sinks ? [...config.sinks] : [],
      watchdogs: config.watchdogs ? { ...config.watchdogs } : null,
      immutable_digest: prepared.immutableDigest,
      pre_unlock_approval_digest: prepared.preUnlockApprovalDigest,
      prior_approved_at: prepared.priorApprovedAt,
      prior_approval_digest: prepared.priorApprovalDigest,
      unlock_id: proposal.id,
      patch_path: proposal.patch_path,
      patch_sha256: proposal.patch_sha256,
      patch_bytes: patchBytes.byteLength,
      affected_paths: extractUnifiedDiffPaths(patchText),
      reason: proposal.reason,
      proposed_at: proposal.proposed_at,
      proposed_by: proposal.proposed_by,
    };
    const prompt = formatUnlockReviewPrompt(store, study);
    const issued = this.issue(binding);
    return {
      ...issued,
      binding,
      patch_preview: patchText,
      patch_bytes: patchBytes.byteLength,
      patch_truncated: false,
      prompt,
    };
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
    const worktreeBranch = prepared.run.worktree_branch!;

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
      base_ref_sha: prepared.base_ref_sha,
      worktree_branch: worktreeBranch,
      run_branch_sha: prepared.run_branch_sha,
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

  /** Re-verify bound study approval against live Engine/Git state inside Engine's transaction and commit via `approveAutonomousStudy`. */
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

    try {
      const study = approveAutonomousStudy(store, studyId, {
        expectedImmutableDigest: binding.immutable_digest,
        expectedApprovalDigest: binding.approval_digest,
        expectedBaseRef: binding.base_ref,
        expectedBaseRefSha: binding.base_ref_sha,
        expectedProtocolEpoch: binding.protocol_epoch,
        expectedStudyStatus: binding.study_status,
        expectedRootRunId: binding.root_run_id,
        expectedRootRunSourceDigest: binding.root_run_source_digest,
        expectedPriorApprovedAt: binding.prior_approved_at,
        expectedPriorApprovalDigest: binding.prior_approval_digest,
      });
      return { approved: true, study };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw httpError(409, msg);
    }
  }

  /** Re-verify bound unlock approval (full pre-unlock config, prior approval, refs, patch) inside Engine's transaction and commit via `approveStudyUnlock`. */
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
    checkOptionalStringField(body, 'pre_unlock_approval_digest', binding.pre_unlock_approval_digest, 'pre_unlock_approval_digest');
    checkOptionalStringField(body, 'prior_approved_at', binding.prior_approved_at, 'prior_approved_at');
    checkOptionalStringField(body, 'prior_approval_digest', binding.prior_approval_digest, 'prior_approval_digest');
    checkOptionalStringField(body, 'root_run_id', binding.root_run_id, 'root_run_id');

    try {
      const result = approveStudyUnlock(store, studyId, {
        expectedUnlockId: binding.unlock_id,
        expectedPatchSha256: binding.patch_sha256,
        expectedProtocolEpoch: binding.protocol_epoch,
        expectedBaseRef: binding.base_ref,
        expectedBaseRefSha: binding.base_ref_sha,
        expectedImmutableDigest: binding.immutable_digest,
        expectedPreUnlockApprovalDigest: binding.pre_unlock_approval_digest,
        expectedPriorApprovedAt: binding.prior_approved_at,
        expectedPriorApprovalDigest: binding.prior_approval_digest,
        expectedRootRunId: binding.root_run_id,
        expectedRootRunSourceDigest: binding.root_run_source_digest,
      });
      return { approved: true, result };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw httpError(409, msg);
    }
  }

  /** Re-verify bound unlock rejection against the exact pending proposal so a delayed rejection cannot reject its replacement. */
  commitUnlockRejection(
    store: Store,
    projectRoot: string,
    studyId: string,
    body: Record<string, unknown>,
  ): { rejected: true; study: Study } {
    const binding = this.consume(body.approval_id, 'approve_unlock', projectRoot, studyId);
    if (store.project.id !== binding.project_id) {
      throw httpError(409, 'Project identity changed while unlock review was pending');
    }
    checkOptionalStringField(body, 'project_id', binding.project_id, 'project_id');
    checkOptionalStringField(body, 'study_id', binding.study_id, 'study_id');
    checkOptionalStringField(body, 'unlock_id', binding.unlock_id, 'unlock_id');
    checkOptionalStringField(body, 'patch_sha256', binding.patch_sha256, 'patch_sha256');
    checkOptionalStringField(body, 'base_ref', binding.base_ref, 'base_ref');
    checkOptionalStringField(body, 'base_ref_sha', binding.base_ref_sha, 'base_ref_sha');
    checkOptionalNumberField(body, 'protocol_epoch', binding.protocol_epoch, 'protocol_epoch');

    const reasonRaw = typeof body.reason === 'string' ? body.reason.trim() : '';
    const reason = reasonRaw ? reasonRaw.slice(0, 500) : 'Rejected from Workbench UI';

    try {
      const study = rejectStudyUnlock(store, studyId, reason, {
        expectedUnlockId: binding.unlock_id,
        expectedPatchSha256: binding.patch_sha256,
        expectedProtocolEpoch: binding.protocol_epoch,
      });
      return { rejected: true, study };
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

    try {
      const result = applyStudyRunToBranch(store, studyId, binding.run_id, {
        branchName: binding.branch,
        expectedPatchSha256: binding.patch_sha256,
        expectedBaseRef: binding.base_ref,
        expectedBaseRefSha: binding.base_ref_sha,
        expectedRunBranch: binding.worktree_branch,
        expectedRunBranchSha: binding.run_branch_sha,
        expectedProtocolEpoch: binding.protocol_epoch,
        expectedRunSourceDigest: binding.run_source_digest,
      });
      return { applied: true, result };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw httpError(409, msg);
    }
  }
}
