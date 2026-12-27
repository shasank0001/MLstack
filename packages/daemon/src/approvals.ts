import { randomBytes } from 'node:crypto';
import type { HumanApprovalOutcome, RunSpec } from '@mlstack/contracts';
import {
  approveAndLaunchInteractiveRun,
  approveAutonomousStudy,
  approveStudyUnlock,
  applyStudyRunToBranch,
  DEFAULT_APPROVAL_DECLINE_COOLDOWN_MS,
  findRecentApprovalDecline,
  MAX_IMMUTABLE_FILE_BYTES,
  prepareInteractiveRunLaunch,
  prepareStudyApproval,
  prepareStudyRunApply,
  prepareStudyUnlockApproval,
  recordNonApprovedRunOutcome,
  rejectStudyUnlock,
  Store,
  type ApplyStudyRunResult,
  type Job,
  type Run,
  type SandboxConfig,
  type Study,
  type WatchdogConfig,
} from '@mlstack/engine';
import { formatUnlockReviewPrompt } from '@mlstack/autonomy';

export type ApprovalKind = 'approve_study' | 'approve_unlock' | 'apply_run' | 'launch_run';

export interface StudyApprovalReviewBinding {
  kind: 'approve_study';
  project_id: string;
  project_root: string;
  study_id: string;
  study_title: string;
  study_status: string;
  transition_id: string | null;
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
  reserved_confirmations: number;
  max_wall_time_sec: number;
  max_total_wall_time_sec: number;
  max_concurrent_runs: number;
  grant_ttl_sec: number | null;
  expires_at: string | null;
  allowed_tools: string[];
  allowed_device_ids: string[] | null;
  network_isolated: boolean;
  isolation_mode: 'auto' | 'required' | 'off';
  isolation_effective: 'bwrap+systemd' | 'bwrap' | 'none';
  isolation_degraded: boolean;
  promote_after_seeds: number;
  promote_require_ci: boolean;
  allow_budget_mismatch: boolean;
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
  allow_budget_mismatch: boolean;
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
  prior_grant_revoked_at: string | null;
  transition_id: string | null;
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

export interface LaunchRunApprovalReviewBinding {
  kind: 'launch_run';
  project_id: string;
  ledger_project_id: string;
  project_root: string;
  study_id: string;
  study_title: string;
  study_status: string;
  transition_id: string | null;
  protocol_epoch: number;
  run_id: string;
  run_name: string;
  run_status: 'proposed';
  spec: RunSpec;
  source_digest: string;
  source_files: string[];
  approval_digest: string;
}

export type ApprovalReviewBinding =
  | StudyApprovalReviewBinding
  | UnlockApprovalReviewBinding
  | ApplyApprovalReviewBinding
  | LaunchRunApprovalReviewBinding;

interface StoredApprovalEntry<B extends ApprovalReviewBinding = ApprovalReviewBinding> {
  approval_id: string;
  binding: B;
  session_token_id: string | null;
  expected_spec_json?: string;
  created_at: string;
  expires_at: string;
  expires_ms: number;
  used: boolean;
}

const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
const MAX_STORED_APPROVALS = 512;

function httpError(
  statusCode: number,
  message: string,
  extra?: { outcome?: HumanApprovalOutcome; reopenable?: boolean },
): Error & { statusCode: number; outcome?: HumanApprovalOutcome; reopenable?: boolean } {
  return Object.assign(new Error(message), { statusCode, ...extra });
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
  private readonly now: () => number;

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = Math.max(50, options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS);
    this.now = options.now ?? (() => Date.now());
  }

  private pruneOld(): void {
    if (this.entries.size <= MAX_STORED_APPROVALS) return;
    const nowMs = this.now();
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

  private issue<B extends ApprovalReviewBinding>(
    binding: B,
    options: { sessionTokenId?: string | null; expectedSpecJson?: string } = {},
  ): {
    approval_id: string;
    created_at: string;
    expires_at: string;
  } {
    this.pruneOld();
    const approval_id = `appr-${randomBytes(20).toString('hex')}`;
    const nowMs = this.now();
    const expiresMs = nowMs + this.ttlMs;
    const created_at = new Date(nowMs).toISOString();
    const expires_at = new Date(expiresMs).toISOString();
    this.entries.set(approval_id, {
      approval_id,
      binding,
      session_token_id: options.sessionTokenId ?? null,
      ...(options.expectedSpecJson !== undefined ? { expected_spec_json: options.expectedSpecJson } : {}),
      created_at,
      expires_at,
      expires_ms: expiresMs,
      used: false,
    });
    return { approval_id, created_at, expires_at };
  }

  private consumeEntry<K extends ApprovalKind>(
    approvalIdRaw: unknown,
    expectedKind: K,
    expectedProjectRoot: string,
    expectedStudyId: string,
    expectedSessionTokenId?: string | null,
  ): StoredApprovalEntry<Extract<ApprovalReviewBinding, { kind: K }>> {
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

    if (this.now() > entry.expires_ms) {
      throw httpError(
        409,
        'Approval review expired; prepare a fresh review before confirming',
        { outcome: 'expired', reopenable: true },
      );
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
    if (entry.session_token_id !== null && entry.session_token_id !== (expectedSessionTokenId ?? null)) {
      throw httpError(409, 'Approval session mismatch; prepare a fresh review in the active session');
    }
    return entry as StoredApprovalEntry<Extract<ApprovalReviewBinding, { kind: K }>>;
  }

  private consume<K extends ApprovalKind>(
    approvalIdRaw: unknown,
    expectedKind: K,
    expectedProjectRoot: string,
    expectedStudyId: string,
    expectedSessionTokenId?: string | null,
  ): Extract<ApprovalReviewBinding, { kind: K }> {
    return this.consumeEntry(
      approvalIdRaw,
      expectedKind,
      expectedProjectRoot,
      expectedStudyId,
      expectedSessionTokenId,
    ).binding;
  }

  /** Read-only preparation of autonomous study approval review state. */
  prepareStudy(
    store: Store,
    projectRoot: string,
    studyId: string,
    options: { sessionTokenId?: string | null } = {},
  ): {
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
      transition_id: study.last_transition?.id ?? null,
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
      reserved_confirmations: config.reserved_confirmations ?? 0,
      max_wall_time_sec: config.max_wall_time_sec,
      max_total_wall_time_sec: config.max_total_wall_time_sec,
      max_concurrent_runs: config.max_concurrent_runs ?? 1,
      grant_ttl_sec: config.grant_ttl_sec ?? null,
      expires_at: config.expires_at ?? null,
      allowed_tools: config.allowed_tools ? [...config.allowed_tools] : [],
      allowed_device_ids: config.allowed_device_ids ? [...config.allowed_device_ids] : null,
      network_isolated: !(config.sandbox?.allow_network ?? false),
      isolation_mode: prepared.isolation.requested_mode,
      isolation_effective: prepared.isolation.effective_mode,
      isolation_degraded: prepared.isolation.degraded,
      promote_after_seeds: config.promote_after_seeds ?? 1,
      promote_require_ci: Boolean(config.promote_require_ci),
      allow_budget_mismatch: Boolean(config.allow_budget_mismatch),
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
    const issued = this.issue(binding, { sessionTokenId: options.sessionTokenId ?? null });
    return { ...issued, binding, prompt: prepared.prompt };
  }

  /** Read-only preparation of immutable-path unlock review state with full unfrozen patch up to Engine limit. */
  prepareUnlock(
    store: Store,
    projectRoot: string,
    studyId: string,
    options: { sessionTokenId?: string | null } = {},
  ): {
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
      allow_budget_mismatch: Boolean(config.allow_budget_mismatch),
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
      prior_grant_revoked_at: prepared.priorGrantRevokedAt,
      transition_id: prepared.transitionId,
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
    const issued = this.issue(binding, { sessionTokenId: options.sessionTokenId ?? null });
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
    options: { sessionTokenId?: string | null } = {},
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
    const issued = this.issue(binding, { sessionTokenId: options.sessionTokenId ?? null });
    return { ...issued, binding, patch: prepared.patch, prompt: prepared.prompt };
  }

  /** Read-only preparation of interactive managed run launch review state + exact command/source digests. */
  prepareRunLaunch(
    store: Store,
    projectRoot: string,
    studyId: string,
    runId: string,
    options: { projectId?: string; sessionTokenId?: string | null } = {},
  ): {
    approval_id: string;
    created_at: string;
    expires_at: string;
    binding: LaunchRunApprovalReviewBinding;
    prompt: string;
  } {
    let prepared: ReturnType<typeof prepareInteractiveRunLaunch>;
    try {
      prepared = prepareInteractiveRunLaunch(store, studyId, runId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isNotFound = /^(?:(?:studies|runs): .+ not found|Unknown (?:study|run):)/i.test(msg);
      throw httpError(isNotFound ? 404 : 409, msg);
    }
    const recentDecline = findRecentApprovalDecline(
      store,
      runId,
      prepared.approvalDigest,
      DEFAULT_APPROVAL_DECLINE_COOLDOWN_MS,
      this.now(),
    );
    if (recentDecline) {
      throw httpError(
        409,
        `Approval for run ${runId} with this exact specification and source was recently declined (${recentDecline.declined_at}). Revise the run specification or source before requesting approval again.`,
        { outcome: 'refused', reopenable: false },
      );
    }
    const specClone = structuredClone(prepared.run.spec);
    const expectedSpecJson = JSON.stringify(prepared.run.spec);
    const binding: LaunchRunApprovalReviewBinding = {
      kind: 'launch_run',
      project_id: options.projectId ?? store.project.id,
      ledger_project_id: store.project.id,
      project_root: projectRoot,
      study_id: prepared.study.id,
      study_title: prepared.study.title,
      transition_id: prepared.study.last_transition?.id ?? null,
      study_status: prepared.study.status ?? 'active',
      protocol_epoch: prepared.study.protocol_epoch ?? 1,
      run_id: prepared.run.id,
      run_name: prepared.run.spec.name,
      run_status: 'proposed',
      spec: specClone,
      source_digest: prepared.sourceDigest,
      source_files: [...prepared.provenance.files],
      approval_digest: prepared.approvalDigest,
    };
    const issued = this.issue(binding, {
      sessionTokenId: options.sessionTokenId ?? null,
      expectedSpecJson,
    });
    return {
      ...issued,
      binding: structuredClone(binding),
      prompt: prepared.prompt,
    };
  }

  /** Re-verify bound study approval against live Engine/Git state inside Engine's transaction and commit via `approveAutonomousStudy`. */
  commitStudyApproval(
    store: Store,
    projectRoot: string,
    studyId: string,
    body: Record<string, unknown>,
    options: { sessionTokenId?: string | null } = {},
  ): { approved: true; study: Study } {
    const binding = this.consume(
      body.approval_id,
      'approve_study',
      projectRoot,
      studyId,
      options.sessionTokenId ?? null,
    );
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
      const study = approveAutonomousStudy(
        store,
        studyId,
        {
          expectedImmutableDigest: binding.immutable_digest,
          expectedApprovalDigest: binding.approval_digest,
          expectedTransitionId: binding.transition_id,
          expectedBaseRef: binding.base_ref,
          expectedBaseRefSha: binding.base_ref_sha,
          expectedProtocolEpoch: binding.protocol_epoch,
          expectedStudyStatus: binding.study_status,
          expectedRootRunId: binding.root_run_id,
          expectedRootRunSourceDigest: binding.root_run_source_digest,
          expectedPriorApprovedAt: binding.prior_approved_at,
          expectedPriorApprovalDigest: binding.prior_approval_digest,
        },
        { approverChannel: 'desktop_admin' },
      );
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
    options: { sessionTokenId?: string | null } = {},
  ): { approved: true; result: ReturnType<typeof approveStudyUnlock> } {
    const binding = this.consume(
      body.approval_id,
      'approve_unlock',
      projectRoot,
      studyId,
      options.sessionTokenId ?? null,
    );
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
    checkOptionalStringField(body, 'prior_grant_revoked_at', binding.prior_grant_revoked_at, 'prior_grant_revoked_at');
    checkOptionalStringField(body, 'transition_id', binding.transition_id, 'transition_id');
    checkOptionalStringField(body, 'root_run_id', binding.root_run_id, 'root_run_id');

    try {
      const result = approveStudyUnlock(
        store,
        studyId,
        {
          expectedUnlockId: binding.unlock_id,
          expectedPatchSha256: binding.patch_sha256,
          expectedProtocolEpoch: binding.protocol_epoch,
          expectedBaseRef: binding.base_ref,
          expectedBaseRefSha: binding.base_ref_sha,
          expectedImmutableDigest: binding.immutable_digest,
          expectedPreUnlockApprovalDigest: binding.pre_unlock_approval_digest,
          expectedPriorApprovedAt: binding.prior_approved_at,
          expectedPriorApprovalDigest: binding.prior_approval_digest,
          expectedPriorGrantRevokedAt: binding.prior_grant_revoked_at,
          expectedTransitionId: binding.transition_id,
          expectedRootRunId: binding.root_run_id,
          expectedRootRunSourceDigest: binding.root_run_source_digest,
        },
        { approverChannel: 'desktop_admin' },
      );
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
    options: { sessionTokenId?: string | null } = {},
  ): { rejected: true; study: Study } {
    const binding = this.consume(
      body.approval_id,
      'approve_unlock',
      projectRoot,
      studyId,
      options.sessionTokenId ?? null,
    );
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
    checkOptionalStringField(body, 'transition_id', binding.transition_id, 'transition_id');

    const reasonRaw = typeof body.reason === 'string' ? body.reason.trim() : '';
    const reason = reasonRaw ? reasonRaw.slice(0, 500) : 'Rejected from Workbench UI';

    try {
      const study = rejectStudyUnlock(store, studyId, reason, {
        expectedUnlockId: binding.unlock_id,
        expectedPatchSha256: binding.patch_sha256,
        expectedProtocolEpoch: binding.protocol_epoch,
        expectedTransitionId: binding.transition_id,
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
    options: { sessionTokenId?: string | null } = {},
  ): { applied: true; result: ApplyStudyRunResult } {
    const runId = typeof body.run_id === 'string' ? body.run_id.trim() : '';
    if (!runId) {
      throw httpError(400, 'run_id is required');
    }
    const binding = this.consume(
      body.approval_id,
      'apply_run',
      projectRoot,
      studyId,
      options.sessionTokenId ?? null,
    );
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

  /**
   * Record a non-approved review outcome (`refused`, `cancelled`, `expired`, `display_failed`)
   * for a prepared interactive run launch review.
   * Only `'refused'` writes `run.declined` and triggers the 5-minute refusal cooldown.
   */
  recordRunLaunchOutcome(
    store: Store,
    projectRoot: string,
    urlRunId: string,
    body: Record<string, unknown>,
    options: { projectId?: string; sessionTokenId?: string | null } = {},
  ): {
    recorded: true;
    outcome: Exclude<HumanApprovalOutcome, 'approved'>;
    reopenable: boolean;
    run_id: string;
  } {
    const rawOutcome = body.outcome;
    if (
      rawOutcome !== 'refused' &&
      rawOutcome !== 'cancelled' &&
      rawOutcome !== 'expired' &&
      rawOutcome !== 'display_failed'
    ) {
      throw httpError(400, 'outcome must be refused, cancelled, expired, or display_failed');
    }
    const approvalIdRaw = body.approval_id;
    if (typeof approvalIdRaw !== 'string' || !approvalIdRaw.trim()) {
      throw httpError(400, 'approval_id is required');
    }
    const entry = this.entries.get(approvalIdRaw.trim());
    if (!entry || entry.binding.kind !== 'launch_run') {
      throw httpError(409, 'Unknown approval_id for run launch outcome');
    }
    if (entry.used) {
      throw httpError(409, 'Approval has already been finalized');
    }
    const binding = entry.binding;
    if (binding.project_root !== projectRoot || binding.run_id !== urlRunId) {
      throw httpError(409, 'Approval binding does not match target run');
    }
    if (options.projectId !== undefined && options.projectId !== binding.project_id) {
      throw httpError(409, 'Approval project mismatch');
    }
    if (entry.session_token_id !== null && entry.session_token_id !== (options.sessionTokenId ?? null)) {
      throw httpError(409, 'Approval session mismatch');
    }
    // Never allow an already-expired review to be mis-recorded as an explicit refusal (which would
    // erroneously trigger the 5-minute refusal cooldown).
    const isExpired = this.now() > entry.expires_ms;
    if (isExpired && rawOutcome === 'refused') {
      entry.used = true;
      recordNonApprovedRunOutcome(store, binding.run_id, binding.approval_digest, {
        outcome: 'expired',
        reason: 'Approval review had already expired before refusal was submitted.',
      });
      throw httpError(
        409,
        'Approval review already expired; recorded as expired (not refused) so it can be reopened after revalidation.',
        { outcome: 'expired', reopenable: true },
      );
    }
    entry.used = true;
    const effectiveOutcome: Exclude<HumanApprovalOutcome, 'approved'> = isExpired ? 'expired' : rawOutcome;
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : undefined;
    recordNonApprovedRunOutcome(store, binding.run_id, binding.approval_digest, {
      outcome: effectiveOutcome,
      ...(reason ? { reason } : {}),
    });
    return {
      recorded: true,
      outcome: effectiveOutcome,
      reopenable: effectiveOutcome !== 'refused',
      run_id: binding.run_id,
    };
  }

  /**
   * Consume a single-use launch binding, verify project/study/run/digest/session integrity,
   * and atomically approve + launch only that managed run via Engine protections.
   */
  commitRunLaunch(
    store: Store,
    projectRoot: string,
    urlRunId: string,
    body: Record<string, unknown>,
    options: { projectId?: string; sessionTokenId?: string | null } = {},
  ): {
    launched: true;
    already_launched: boolean;
    duplicate: boolean;
    project_id: string;
    study_id: string;
    run_id: string;
    job_id: string;
    approval_digest: string;
    source_digest: string;
    run: Run;
    job: Job;
  } {
    const projectId = typeof body.project_id === 'string' ? body.project_id.trim() : '';
    if (!projectId) {
      throw httpError(400, 'project_id is required');
    }
    const studyId = typeof body.study_id === 'string' ? body.study_id.trim() : '';
    if (!studyId) {
      throw httpError(400, 'study_id is required');
    }
    const bodyRunId = typeof body.run_id === 'string' ? body.run_id.trim() : '';
    if (!bodyRunId) {
      throw httpError(400, 'run_id is required');
    }
    const approvalDigest = typeof body.approval_digest === 'string' ? body.approval_digest.trim() : '';
    if (!approvalDigest) {
      throw httpError(400, 'approval_digest is required');
    }
    const sourceDigest = typeof body.source_digest === 'string' ? body.source_digest.trim() : '';
    if (!sourceDigest) {
      throw httpError(400, 'source_digest is required');
    }

    let entry: StoredApprovalEntry<LaunchRunApprovalReviewBinding>;
    try {
      entry = this.consumeEntry(
        body.approval_id,
        'launch_run',
        projectRoot,
        studyId,
        options.sessionTokenId ?? null,
      );
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'outcome' in error &&
        (error as { outcome?: unknown }).outcome === 'expired'
      ) {
        const stored =
          typeof body.approval_id === 'string' ? this.entries.get(body.approval_id.trim()) : undefined;
        if (stored && stored.binding.kind === 'launch_run' && stored.binding.run_id === urlRunId) {
          recordNonApprovedRunOutcome(store, stored.binding.run_id, stored.binding.approval_digest, {
            outcome: 'expired',
            reason: 'Approval review expired before launch confirmation.',
          });
        }
      }
      throw error;
    }
    const binding = entry.binding;

    if (options.projectId !== undefined && options.projectId !== binding.project_id) {
      throw httpError(409, 'Approval project mismatch; prepare a fresh review in the target project');
    }
    if (projectId !== binding.project_id) {
      throw httpError(
        409,
        `Approval mismatch for project_id: expected ${binding.project_id}, received ${projectId}`,
      );
    }
    if (store.project.id !== binding.ledger_project_id) {
      throw httpError(409, 'Project identity changed while launch approval was pending');
    }
    if (urlRunId !== binding.run_id) {
      throw httpError(
        409,
        `Approval run mismatch: prepared for run ${binding.run_id}, refusing to launch run ${urlRunId}`,
      );
    }
    if (bodyRunId !== binding.run_id) {
      throw httpError(
        409,
        `Approval mismatch for run_id: expected ${binding.run_id}, received ${bodyRunId}`,
      );
    }
    if (approvalDigest !== binding.approval_digest) {
      throw httpError(
        409,
        `Approval mismatch for approval_digest: expected ${binding.approval_digest}, received ${approvalDigest}`,
      );
    }
    if (sourceDigest !== binding.source_digest) {
      throw httpError(
        409,
        `Approval mismatch for source_digest: expected ${binding.source_digest}, received ${sourceDigest}`,
      );
    }

    try {
      const result = approveAndLaunchInteractiveRun(store, binding.study_id, binding.run_id, {
        expectedStudyId: binding.study_id,
        expectedProtocolEpoch: binding.protocol_epoch,
        expectedSourceDigest: binding.source_digest,
        expectedApprovalDigest: binding.approval_digest,
        expectedTransitionId: binding.transition_id,
        expectedSpecJson: entry.expected_spec_json ?? JSON.stringify(binding.spec),
      });
      return {
        launched: true,
        already_launched: result.already_launched,
        duplicate: result.already_launched,
        project_id: binding.project_id,
        study_id: binding.study_id,
        run_id: result.run.id,
        job_id: result.job.id,
        approval_digest: result.run.approval_digest ?? binding.approval_digest,
        source_digest: result.run.provenance?.source_digest ?? binding.source_digest,
        run: result.run,
        job: result.job,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw httpError(409, msg);
    }
  }
}
