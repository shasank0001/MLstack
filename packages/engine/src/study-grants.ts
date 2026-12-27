import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveHostMachineId } from './backend.js';
import type { Study } from './types.js';

export type GrantApproverChannel = 'cli_dialog' | 'desktop_admin' | 'remote_ed25519' | 'in_process';

export interface ExternalStudyGrantRecord {
  version: 1;
  grant_id: string;
  host_id: string;
  project_root: string;
  study_id: string;
  protocol_epoch: number;
  approval_digest: string;
  immutable_digest: string;
  base_ref: string;
  base_ref_sha: string;
  approved_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  revoked_reason: string | null;
  revoked_by: string | null;
  max_runs: number;
  reserved_confirmations: number;
  max_wall_time_sec: number;
  max_total_wall_time_sec: number;
  allowed_tools: string[];
  allowed_device_ids: string[] | null;
  network_isolated: boolean;
  isolation_mode: 'auto' | 'required' | 'off';
  approver_channel: GrantApproverChannel;
}

export type StudyGrantAuthorityState =
  | 'unapproved'
  | 'active'
  | 'expired'
  | 'revoked'
  | 'scope_changed'
  | 'missing_external_grant'
  | 'ledger_uncommitted';

export interface StudyGrantVerification {
  ok: boolean;
  status: StudyGrantAuthorityState;
  grant_id: string | null;
  host_id: string;
  project_root: string;
  approved_at: string | null;
  expires_at: string | null;
  time_remaining_sec: number | null;
  revoked_at: string | null;
  revoked_reason: string | null;
  external_grant_verified: boolean;
  external_grant_path: string;
  external_record: ExternalStudyGrantRecord | null;
  reason: string | null;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function lstatOrNull(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function canonicalExistingAncestor(targetPath: string): string {
  let cur = resolve(targetPath);
  while (lstatOrNull(cur) === null) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const st = lstatOrNull(cur);
  if (st?.isSymbolicLink()) {
    throw new Error(`External study grant store ancestor must not be a symlink: ${cur}`);
  }
  try {
    return realpathSync(cur);
  } catch {
    return cur;
  }
}

function isInsideOrEqual(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function canonicalProjectRoot(projectRoot: string): string {
  const abs = resolve(projectRoot);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Resolve the host-side directory where bounded study grants are persisted OUTSIDE
 * project-controlled files. Rejects any path inside the project root or through symlinks.
 */
export function resolveExternalGrantStoreDir(projectRoot: string, overrideDir?: string): string {
  const rawDir =
    overrideDir?.trim() ||
    process.env.MLSTACK_GRANTS_DIR?.trim() ||
    join(process.env.XDG_STATE_HOME?.trim() || join(homedir(), '.local', 'state'), 'mlstack', 'grants');
  const resolvedDir = resolve(rawDir);
  const realProject = canonicalProjectRoot(projectRoot);

  // Reject lexical or canonical containment inside project-controlled files.
  if (isInsideOrEqual(realProject, resolvedDir)) {
    throw new Error(
      `External study grant store must live outside project-controlled files (refusing ${resolvedDir} inside ${realProject})`,
    );
  }
  const existingAncestor = canonicalExistingAncestor(resolvedDir);
  if (isInsideOrEqual(realProject, existingAncestor)) {
    throw new Error(
      `External study grant store resolves inside project-controlled files (refusing ${resolvedDir})`,
    );
  }
  const dirStat = lstatOrNull(resolvedDir);
  if (dirStat !== null) {
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`External study grant store must be a regular non-symlink directory: ${resolvedDir}`);
    }
    const realDir = realpathSync(resolvedDir);
    if (isInsideOrEqual(realProject, realDir)) {
      throw new Error(
        `External study grant store canonical path escapes into project-controlled files: ${realDir}`,
      );
    }
  }
  return resolvedDir;
}

export function externalGrantFilePath(projectRoot: string, studyId: string, overrideDir?: string): string {
  const dir = resolveExternalGrantStoreDir(projectRoot, overrideDir);
  const key = sha256Hex(`${canonicalProjectRoot(projectRoot)}\0${studyId}`).slice(0, 32);
  return join(dir, `${key}.json`);
}

function assertNotSymlinkIfExists(filePath: string, label: string): void {
  const st = lstatOrNull(filePath);
  if (st === null) return;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file: ${filePath}`);
  }
}

export function generateGrantId(): string {
  return `grant-${randomBytes(8).toString('hex')}`;
}

/**
 * Compute the canonical approval digest over the immutable contract configuration of a study.
 * Strips approval/grant lifecycle fields so re-computing detects any silent contract tampering.
 */
export function studyApprovalDigest(study: Study): string {
  if (!study.config) throw new Error('Study has no autonomous configuration');
  const {
    approved_at: _a,
    approval_digest: _d,
    grant_id: _gid,
    grant_expires_at: _gexp,
    grant_revoked_at: _grev,
    grant_revoked_reason: _grevr,
    ...rest
  } = study.config;
  return createHash('sha256')
    .update(
      JSON.stringify({
        study_id: study.id,
        base_ref: study.base_ref,
        protocol_epoch: study.protocol_epoch ?? 1,
        config: rest,
      }),
    )
    .digest('hex');
}

/** Atomically write a mode-0600 study grant record outside project-controlled files. */
export function writeExternalStudyGrant(
  projectRoot: string,
  record: ExternalStudyGrantRecord,
  overrideDir?: string,
): string {
  const filePath = externalGrantFilePath(projectRoot, record.study_id, overrideDir);
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* Best effort when directory owned by current user. */
  }
  assertNotSymlinkIfExists(filePath, 'External study grant');
  const tmpPath = join(dir, `.grant-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, 0o600);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
  return filePath;
}

export function readExternalStudyGrant(
  projectRoot: string,
  studyId: string,
  overrideDir?: string,
): { path: string; record: ExternalStudyGrantRecord | null; error?: string } {
  const filePath = externalGrantFilePath(projectRoot, studyId, overrideDir);
  const st = lstatOrNull(filePath);
  if (st === null) {
    return { path: filePath, record: null };
  }
  try {
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`External study grant must be a regular non-symlink file: ${filePath}`);
    }
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as ExternalStudyGrantRecord;
    if (!parsed || parsed.version !== 1 || typeof parsed.grant_id !== 'string' || typeof parsed.study_id !== 'string') {
      return { path: filePath, record: null, error: 'Malformed external study grant record' };
    }
    return { path: filePath, record: parsed };
  } catch (error) {
    return {
      path: filePath,
      record: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Persist an authoritative revocation record in the external grant store outside project files.
 * Works even for legacy pre-R2 studies that did not previously have an external grant file.
 */
export function revokeExternalStudyGrant(
  projectRoot: string,
  study: Study,
  options: { reason?: string; by?: string; revokedAt?: string; overrideDir?: string } = {},
): { path: string; record: ExternalStudyGrantRecord } {
  const realProject = canonicalProjectRoot(projectRoot);
  const hostId = resolveHostMachineId();
  const revokedAt = options.revokedAt ?? new Date().toISOString();
  const reason = options.reason?.trim() || 'Revoked by user';
  const by = options.by?.trim() || 'user';
  const existing = readExternalStudyGrant(projectRoot, study.id, options.overrideDir);
  const cfg = study.config;
  const base: ExternalStudyGrantRecord = existing.record ?? {
    version: 1,
    grant_id: cfg?.grant_id ?? generateGrantId(),
    host_id: hostId,
    project_root: realProject,
    study_id: study.id,
    protocol_epoch: study.protocol_epoch ?? 1,
    approval_digest: cfg?.approval_digest ?? '',
    immutable_digest: cfg?.immutable_digest ?? '',
    base_ref: study.base_ref ?? '',
    base_ref_sha: '',
    approved_at: cfg?.approved_at ?? revokedAt,
    expires_at: cfg?.grant_expires_at ?? cfg?.expires_at ?? null,
    revoked_at: null,
    revoked_reason: null,
    revoked_by: null,
    max_runs: cfg?.max_runs ?? 0,
    reserved_confirmations: cfg?.reserved_confirmations ?? 0,
    max_wall_time_sec: cfg?.max_wall_time_sec ?? 0,
    max_total_wall_time_sec: cfg?.max_total_wall_time_sec ?? 0,
    allowed_tools: [...(cfg?.allowed_tools ?? [])],
    allowed_device_ids: cfg?.allowed_device_ids ? [...cfg.allowed_device_ids] : null,
    network_isolated: !(cfg?.sandbox?.allow_network ?? false),
    isolation_mode: cfg?.sandbox?.mode ?? 'auto',
    approver_channel: 'in_process',
  };
  const updated: ExternalStudyGrantRecord = {
    ...base,
    revoked_at: revokedAt,
    revoked_reason: reason,
    revoked_by: by,
  };
  const path = writeExternalStudyGrant(projectRoot, updated, options.overrideDir);
  return { path, record: updated };
}

function sameStringArray(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  const arrA = a ?? [];
  const arrB = b ?? [];
  return arrA.length === arrB.length && arrA.every((v, i) => v === arrB[i]);
}

export function earlierIsoTimestamp(a: string | null | undefined, b: string | null | undefined): string | null {
  const msA = a ? Date.parse(a) : Number.NaN;
  const msB = b ? Date.parse(b) : Number.NaN;
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return msA <= msB ? a! : b!;
  }
  if (Number.isFinite(msA)) return a!;
  if (Number.isFinite(msB)) return b!;
  return null;
}

function resolveLiveBaseRefSha(projectRoot: string, ref: string | null | undefined): string | null {
  const trimmed = ref?.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  try {
    return execFileSync('git', ['rev-parse', '--verify', `${trimmed}^{commit}`], {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Verify bounded study grant authority against BOTH the external host-side grant store
 * (outside project-controlled files) and the study ledger record.
 */
export function verifyStudyGrantAuthority(
  projectRoot: string,
  study: Study,
  options: {
    expectedApprovalDigest: string;
    nowMs?: number;
    overrideDir?: string;
  },
): StudyGrantVerification {
  const nowMs = options.nowMs ?? Date.now();
  const realProject = canonicalProjectRoot(projectRoot);
  const hostId = resolveHostMachineId();
  const cfg = study.config ?? null;
  const loaded = readExternalStudyGrant(projectRoot, study.id, options.overrideDir);
  const ext = loaded.record;
  const effectiveExpires = earlierIsoTimestamp(
    ext?.expires_at,
    cfg?.grant_expires_at ?? cfg?.expires_at ?? null,
  );
  const timeRemainingSec =
    effectiveExpires && Number.isFinite(Date.parse(effectiveExpires))
      ? Math.max(0, Math.round(((Date.parse(effectiveExpires) - nowMs) / 1000) * 100) / 100)
      : null;

  const baseResult = {
    grant_id: cfg?.grant_id ?? ext?.grant_id ?? null,
    host_id: hostId,
    project_root: realProject,
    approved_at: cfg?.approved_at ?? null,
    expires_at: effectiveExpires,
    time_remaining_sec: timeRemainingSec,
    revoked_at: ext?.revoked_at ?? cfg?.grant_revoked_at ?? null,
    revoked_reason: ext?.revoked_reason ?? cfg?.grant_revoked_reason ?? null,
    external_grant_verified: false,
    external_grant_path: loaded.path,
    external_record: ext,
  };

  if (loaded.error) {
    return {
      ...baseResult,
      ok: false,
      status: 'missing_external_grant',
      reason: `External study grant record is unreadable (${loaded.error}); re-approve the study.`,
    };
  }

  // External revocation ALWAYS takes precedence over project-controlled ledger state.
  if (ext?.revoked_at) {
    return {
      ...baseResult,
      ok: false,
      status: 'revoked',
      reason: `Study grant was revoked at ${ext.revoked_at}${ext.revoked_reason ? ` (${ext.revoked_reason})` : ''}. Future dispatch is blocked.`,
    };
  }
  if (cfg?.grant_revoked_at) {
    return {
      ...baseResult,
      ok: false,
      status: 'revoked',
      reason: `Study grant was revoked at ${cfg.grant_revoked_at}${cfg.grant_revoked_reason ? ` (${cfg.grant_revoked_reason})` : ''}. Future dispatch is blocked.`,
    };
  }

  if (!cfg || !cfg.approved_at || !cfg.approval_digest) {
    if (ext) {
      return {
        ...baseResult,
        ok: false,
        status: 'ledger_uncommitted',
        reason: `External study grant ${ext.grant_id} exists outside project files (${loaded.path}), but ledger approval is uncommitted (interrupted approval). Re-approve or revoke the study to reconcile authority.`,
      };
    }
    return {
      ...baseResult,
      ok: false,
      status: 'unapproved',
      reason: 'Autonomous study requires explicit study-level approval before running.',
    };
  }

  if (options.expectedApprovalDigest !== cfg.approval_digest) {
    return {
      ...baseResult,
      ok: false,
      status: 'scope_changed',
      reason: 'Autonomous study configuration changed since approval; re-approve the study.',
    };
  }

  // Fail closed whenever the host-side external study grant record is missing outside project files.
  // Never infer autonomous dispatch authority from project-controlled `.mlstack/ledger.db` alone.
  if (!ext) {
    return {
      ...baseResult,
      ok: false,
      status: 'missing_external_grant',
      reason: `External study grant record is missing outside project files (${loaded.path}). Re-approve the study on this host to issue a verified bounded grant.`,
    };
  }

  const mismatches: string[] = [];
  if (!cfg.grant_id || ext.grant_id !== cfg.grant_id) mismatches.push('grant_id');
  if (ext.host_id !== hostId) mismatches.push('host_id');
  if (ext.project_root !== realProject) mismatches.push('project_root');
  if (ext.study_id !== study.id) mismatches.push('study_id');
  if (ext.protocol_epoch !== (study.protocol_epoch ?? 1)) mismatches.push('protocol_epoch');
  if (ext.approval_digest !== options.expectedApprovalDigest) mismatches.push('approval_digest');
  if (ext.immutable_digest !== cfg.immutable_digest) mismatches.push('immutable_digest');
  const extBaseRef = typeof ext.base_ref === 'string' ? ext.base_ref.trim() : '';
  const studyBaseRef = typeof study.base_ref === 'string' ? study.base_ref.trim() : '';
  if (!extBaseRef || !studyBaseRef || extBaseRef !== studyBaseRef) {
    mismatches.push('base_ref');
  }
  const extBaseRefSha = typeof ext.base_ref_sha === 'string' ? ext.base_ref_sha.trim() : '';
  if (!/^[0-9a-f]{40}$/i.test(extBaseRefSha)) {
    mismatches.push('base_ref_sha');
  } else {
    const liveSha = extBaseRef ? resolveLiveBaseRefSha(realProject, extBaseRef) : null;
    if (!liveSha || liveSha.toLowerCase() !== extBaseRefSha.toLowerCase()) {
      mismatches.push('base_ref_sha');
    }
  }
  if (ext.max_runs !== cfg.max_runs) mismatches.push('max_runs');
  if (ext.reserved_confirmations !== (cfg.reserved_confirmations ?? 0)) mismatches.push('reserved_confirmations');
  if (ext.max_wall_time_sec !== cfg.max_wall_time_sec) mismatches.push('max_wall_time_sec');
  if (ext.max_total_wall_time_sec !== cfg.max_total_wall_time_sec) mismatches.push('max_total_wall_time_sec');
  if (!sameStringArray(ext.allowed_tools, cfg.allowed_tools ?? [])) mismatches.push('allowed_tools');
  if ((ext.allowed_device_ids === null) !== (!cfg.allowed_device_ids) || !sameStringArray(ext.allowed_device_ids, cfg.allowed_device_ids)) {
    mismatches.push('allowed_device_ids');
  }
  if (ext.network_isolated !== !(cfg.sandbox?.allow_network ?? false)) mismatches.push('network_isolated');
  if (ext.isolation_mode !== (cfg.sandbox?.mode ?? 'auto')) mismatches.push('isolation_mode');

  if (mismatches.length > 0) {
    return {
      ...baseResult,
      ok: false,
      status: 'scope_changed',
      reason: `Study grant scope differs from host-side external grant record (${mismatches.join(', ')}); re-approve the study.`,
    };
  }

  if (effectiveExpires && Number.isFinite(Date.parse(effectiveExpires)) && nowMs >= Date.parse(effectiveExpires)) {
    return {
      ...baseResult,
      ok: false,
      status: 'expired',
      external_grant_verified: true,
      reason: `Autonomous study grant expired at ${effectiveExpires}. Re-approve the study to continue.`,
    };
  }

  return {
    ...baseResult,
    ok: true,
    status: 'active',
    external_grant_verified: true,
    reason: null,
  };
}
