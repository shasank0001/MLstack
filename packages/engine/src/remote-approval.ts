import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveEvidenceProvenance } from '@mlstack/contracts';
import { resolveHostMachineId } from './backend.js';
import type { Store } from './store.js';

export { resolveHostMachineId };
import {
  approveAndLaunchInteractiveRun,
  prepareInteractiveRunLaunch,
  type InteractiveRunLaunchResult,
} from './supervisor.js';
import {
  applyStudyRunToBranch,
  approveAutonomousStudy,
  approveStudyUnlock,
  prepareStudyApproval,
  prepareStudyRunApply,
  prepareStudyUnlockApproval,
  type ApplyStudyRunResult,
} from './study.js';

export type RemoteApprovalAction =
  | 'run_launch'
  | 'study_approve'
  | 'study_unlock'
  | 'study_apply';

export interface TrustedApproverKey {
  fingerprint: string;
  public_key_b64: string;
  label: string;
  source_path: string;
}

export interface RemoteApprovalChallenge {
  version: 1;
  challenge_id: string;
  nonce: string;
  machine_id: string;
  project_root: string;
  action: RemoteApprovalAction;
  study_id: string;
  target_id: string;
  protocol_epoch: number;
  issued_at: string;
  expires_at: string;
  summary: string;
  binding: Record<string, unknown>;
}

interface StoredRemoteChallenge {
  challenge: RemoteApprovalChallenge;
  consumed_at: string | null;
  consumed_by_fingerprint: string | null;
  superseded_at?: string | null;
  superseded_by_challenge_id?: string | null;
}

export interface SignedApprovalReceipt {
  version: 1;
  challenge: RemoteApprovalChallenge;
  key_fingerprint: string;
  signature_b64: string;
  signed_at: string;
}

export interface RemoteApprovalExecutionResult {
  verified: true;
  action: RemoteApprovalAction;
  challenge_id: string;
  key_fingerprint: string;
  result:
    | InteractiveRunLaunchResult
    | ReturnType<typeof approveAutonomousStudy>
    | ReturnType<typeof approveStudyUnlock>
    | ApplyStudyRunResult;
}

const CHALLENGE_PREFIX = 'mlch1.';
const RECEIPT_PREFIX = 'mlrc1.';
const PUBKEY_PREFIX = 'mlstack-ed25519';
const META_KEY_PREFIX = 'remote_approval_challenge:';
const DEFAULT_TTL_SECONDS = 300;
const MAX_TTL_SECONDS = 900;

export const SYSTEM_TRUSTED_APPROVERS_PATH = '/etc/mlstack/trusted-approvers.pub';

export function defaultApproverDir(): string {
  const base =
    process.env.MLSTACK_HOME ||
    join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'mlstack');
  return resolve(base);
}

export function defaultApproverKeyPath(): string {
  if (process.env.MLSTACK_APPROVER_KEY_PATH) return resolve(process.env.MLSTACK_APPROVER_KEY_PATH);
  return join(defaultApproverDir(), 'approver.key');
}

export function defaultApproverPubPath(keyPath = defaultApproverKeyPath()): string {
  return keyPath.endsWith('.key') ? `${keyPath.slice(0, -4)}.pub` : `${keyPath}.pub`;
}

export function resolveTrustedApproversPath(overridePath?: string): {
  path: string;
  isSystem: boolean;
  exists: boolean;
  writableByUser: boolean;
} {
  const envPath = overridePath || process.env.MLSTACK_TRUSTED_APPROVERS_PATH;
  const chosen = envPath
    ? resolve(envPath)
    : existsSync(SYSTEM_TRUSTED_APPROVERS_PATH)
      ? SYSTEM_TRUSTED_APPROVERS_PATH
      : join(defaultApproverDir(), 'trusted-approvers.pub');
  const exists = existsSync(chosen);
  let writableByUser = false;
  let isSystem = false;
  if (exists) {
    try {
      accessSync(chosen, constants.W_OK);
      writableByUser = true;
    } catch {
      writableByUser = false;
    }
    try {
      isSystem = statSync(chosen).uid === 0;
    } catch {
      isSystem = false;
    }
  }
  return { path: chosen, isSystem, exists, writableByUser };
}

function assertNoSymlinkFile(filePath: string, label: string): void {
  if (!existsSync(filePath)) return;
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file: ${filePath}`);
  }
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => canonicalJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function publicKeyFingerprint(spkiDer: Buffer): string {
  return `sha256:${sha256Hex(spkiDer).slice(0, 32)}`;
}

export function formatApproverPublicKeyLine(spkiDer: Buffer, label = hostname()): string {
  const fp = publicKeyFingerprint(spkiDer);
  const safeLabel = label.replace(/[\r\n\s]+/g, '-').slice(0, 64) || 'local';
  return `${PUBKEY_PREFIX} ${spkiDer.toString('base64')} ${fp} ${safeLabel}`;
}

export function parseApproverPublicKeyLine(line: string, sourcePath = ''): TrustedApproverKey {
  const trimmed = line.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length < 2 || parts[0] !== PUBKEY_PREFIX) {
    throw new Error(`Invalid MLStack Ed25519 public key line (expected "${PUBKEY_PREFIX} <base64> ...")`);
  }
  const b64 = parts[1]!;
  const der = Buffer.from(b64, 'base64');
  // Validate SPKI structure strictly as an Ed25519 key.
  const keyObj = createPublicKey({ key: der, format: 'der', type: 'spki' });
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Expected Ed25519 public key (got ${String(keyObj.asymmetricKeyType)})`);
  }
  const normalizedDer = keyObj.export({ format: 'der', type: 'spki' }) as Buffer;
  const fingerprint = publicKeyFingerprint(normalizedDer);
  if (parts[2] && parts[2].startsWith('sha256:') && parts[2] !== fingerprint) {
    throw new Error(`Public key fingerprint mismatch: expected ${fingerprint}, got ${parts[2]}`);
  }
  const label = parts.slice(parts[2]?.startsWith('sha256:') ? 3 : 2).join(' ') || 'unnamed';
  return {
    fingerprint,
    public_key_b64: normalizedDer.toString('base64'),
    label,
    source_path: sourcePath,
  };
}

export function generateApproverKeypair(options: {
  keyPath?: string;
  passphrase?: string;
  label?: string;
  force?: boolean;
} = {}): {
  key_path: string;
  pub_path: string;
  fingerprint: string;
  public_key_line: string;
  encrypted: boolean;
  warning: string | null;
} {
  const keyPath = resolve(options.keyPath ?? defaultApproverKeyPath());
  const pubPath = defaultApproverPubPath(keyPath);
  assertNoSymlinkFile(keyPath, 'Approver private key');
  assertNoSymlinkFile(pubPath, 'Approver public key');
  if (existsSync(keyPath) && !options.force) {
    throw new Error(`Approver key already exists at ${keyPath}. Pass --force to replace it.`);
  }
  mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const encrypted = Boolean(options.passphrase && options.passphrase.length > 0);
  const pem = encrypted
    ? (privateKey.export({
        type: 'pkcs8',
        format: 'pem',
        cipher: 'aes-256-cbc',
        passphrase: options.passphrase!,
      }) as string)
    : (privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);

  writeFileSync(keyPath, pem, { mode: 0o600 });
  chmodSync(keyPath, 0o600);
  const pubLine = formatApproverPublicKeyLine(spkiDer, options.label ?? hostname());
  writeFileSync(pubPath, `${pubLine}\n`, { mode: 0o644 });

  return {
    key_path: keyPath,
    pub_path: pubPath,
    fingerprint: publicKeyFingerprint(spkiDer),
    public_key_line: pubLine,
    encrypted,
    warning: encrypted
      ? null
      : 'Private key is stored unencrypted (mode 0600). Any shell-capable agent running as the same local OS user could read it; prefer passphrase encryption when running local shell agents.',
  };
}

export function loadTrustedApproverKeys(trustStoreOverride?: string): {
  path: string;
  is_system: boolean;
  writable_by_user: boolean;
  keys: TrustedApproverKey[];
} {
  const info = resolveTrustedApproversPath(trustStoreOverride);
  if (!info.exists) {
    return {
      path: info.path,
      is_system: info.isSystem,
      writable_by_user: info.writableByUser,
      keys: [],
    };
  }
  assertNoSymlinkFile(info.path, 'Trusted approvers file');
  const lines = readFileSync(info.path, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith('#'));
  const keys = lines.map(line => parseApproverPublicKeyLine(line, info.path));
  return {
    path: info.path,
    is_system: info.isSystem,
    writable_by_user: info.writableByUser,
    keys,
  };
}

export function hasTrustedRemoteApprovers(trustStoreOverride?: string): boolean {
  try {
    return loadTrustedApproverKeys(trustStoreOverride).keys.length > 0;
  } catch {
    return false;
  }
}

export function trustApproverPublicKey(
  keyLineOrFile: string,
  options: { trustStorePath?: string } = {},
): { trust_store_path: string; added: boolean; key: TrustedApproverKey; warning: string | null } {
  const raw =
    existsSync(keyLineOrFile) && !keyLineOrFile.startsWith(PUBKEY_PREFIX)
      ? readFileSync(keyLineOrFile, 'utf8').trim()
      : keyLineOrFile.trim();
  const parsed = parseApproverPublicKeyLine(raw);
  const storeInfo = resolveTrustedApproversPath(options.trustStorePath);
  const targetPath = options.trustStorePath
    ? resolve(options.trustStorePath)
    : storeInfo.path;
  assertNoSymlinkFile(targetPath, 'Trusted approvers file');
  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  const existing = existsSync(targetPath) ? loadTrustedApproverKeys(targetPath).keys : [];
  if (existing.some(k => k.fingerprint === parsed.fingerprint)) {
    return {
      trust_store_path: targetPath,
      added: false,
      key: parsed,
      warning: storeInfo.isSystem
        ? null
        : 'Trust store is user-writable. On shared or shell-capable remote hosts, prefer installing keys to root-owned /etc/mlstack/trusted-approvers.pub.',
    };
  }
  const line = `${PUBKEY_PREFIX} ${parsed.public_key_b64} ${parsed.fingerprint} ${parsed.label}`;
  const prevText = existsSync(targetPath) ? readFileSync(targetPath, 'utf8').trimEnd() : '';
  const nextText = prevText ? `${prevText}\n${line}\n` : `${line}\n`;
  writeFileSync(targetPath, nextText, { mode: 0o644 });
  return {
    trust_store_path: targetPath,
    added: true,
    key: { ...parsed, source_path: targetPath },
    warning:
      targetPath === SYSTEM_TRUSTED_APPROVERS_PATH
        ? null
        : 'Trust store is user-writable. On shared or shell-capable remote hosts, prefer installing keys to root-owned /etc/mlstack/trusted-approvers.pub.',
  };
}

export function revokeApproverKey(
  fingerprint: string,
  options: { trustStorePath?: string } = {},
): { trust_store_path: string; revoked: boolean; remaining: number } {
  const target = fingerprint.trim();
  if (!target) throw new Error('Key fingerprint is required');
  const loaded = loadTrustedApproverKeys(options.trustStorePath);
  if (!existsSync(loaded.path)) {
    return { trust_store_path: loaded.path, revoked: false, remaining: 0 };
  }
  const kept = loaded.keys.filter(k => k.fingerprint !== target);
  if (kept.length === loaded.keys.length) {
    return { trust_store_path: loaded.path, revoked: false, remaining: kept.length };
  }
  const content = kept
    .map(k => `${PUBKEY_PREFIX} ${k.public_key_b64} ${k.fingerprint} ${k.label}`)
    .join('\n');
  writeFileSync(loaded.path, content ? `${content}\n` : '', { mode: 0o644 });
  return { trust_store_path: loaded.path, revoked: true, remaining: kept.length };
}

export function encodeChallengeToken(challenge: RemoteApprovalChallenge): string {
  return `${CHALLENGE_PREFIX}${Buffer.from(canonicalJson(challenge), 'utf8').toString('base64url')}`;
}

export function decodeChallengeToken(token: string): RemoteApprovalChallenge {
  const trimmed = token.trim();
  if (!trimmed.startsWith(CHALLENGE_PREFIX)) {
    throw new Error(`Invalid challenge token (expected prefix "${CHALLENGE_PREFIX}")`);
  }
  const parsed = JSON.parse(
    Buffer.from(trimmed.slice(CHALLENGE_PREFIX.length), 'base64url').toString('utf8'),
  ) as RemoteApprovalChallenge;
  if (!parsed || parsed.version !== 1 || !parsed.challenge_id || !parsed.nonce || !parsed.action) {
    throw new Error('Malformed remote approval challenge payload');
  }
  return parsed;
}

export function encodeReceiptToken(receipt: SignedApprovalReceipt): string {
  return `${RECEIPT_PREFIX}${Buffer.from(canonicalJson(receipt), 'utf8').toString('base64url')}`;
}

export function decodeReceiptToken(token: string): SignedApprovalReceipt {
  const trimmed = token.trim();
  if (!trimmed.startsWith(RECEIPT_PREFIX)) {
    throw new Error(`Invalid signed approval receipt (expected prefix "${RECEIPT_PREFIX}")`);
  }
  const parsed = JSON.parse(
    Buffer.from(trimmed.slice(RECEIPT_PREFIX.length), 'base64url').toString('utf8'),
  ) as SignedApprovalReceipt;
  if (
    !parsed ||
    parsed.version !== 1 ||
    !parsed.challenge ||
    !parsed.key_fingerprint ||
    !parsed.signature_b64
  ) {
    throw new Error('Malformed signed approval receipt payload');
  }
  return parsed;
}

function challengeSigningBytes(challenge: RemoteApprovalChallenge): Buffer {
  return Buffer.from(`mlstack-remote-approval-v1\n${canonicalJson(challenge)}`, 'utf8');
}

/**
 * Format the plain-text Zenity review directly from the EXACT canonical challenge fields that will be signed.
 */
export function formatRemoteChallengeReview(
  challenge: RemoteApprovalChallenge,
  signerFingerprint?: string,
): string {
  const lines: string[] = [
    `MLStack Remote Cryptographic Approval (${challenge.action})`,
    `============================================================`,
    `Remote Machine:  ${challenge.machine_id}`,
    `Project Root:    ${challenge.project_root}`,
    `Study ID:        ${challenge.study_id}`,
    `Target ID:       ${challenge.target_id}`,
    `Protocol Epoch:  ${challenge.protocol_epoch}`,
    `Challenge ID:    ${challenge.challenge_id}`,
    `Expires At:      ${challenge.expires_at}`,
    ...(signerFingerprint ? [`Signer Key:      ${signerFingerprint}`] : []),
    '',
    `Summary: ${challenge.summary}`,
    '',
  ];
  const b = challenge.binding;
  if (Array.isArray(b.command)) {
    lines.push('Exact Command (argv):');
    (b.command as string[]).forEach((arg, idx) => lines.push(`  [${idx}] ${arg}`));
    lines.push('');
  }
  if (Array.isArray(b.eval_command)) {
    lines.push('Eval Command (argv):');
    (b.eval_command as string[]).forEach((arg, idx) => lines.push(`  [${idx}] ${arg}`));
    lines.push('');
  }
  if (Array.isArray(b.startup_check_command)) {
    lines.push('Startup Check Command (argv):');
    (b.startup_check_command as string[]).forEach((arg, idx) => lines.push(`  [${idx}] ${arg}`));
    lines.push('');
  }
  if (Array.isArray(b.command_template)) {
    lines.push('Command Template (argv):');
    (b.command_template as string[]).forEach((arg, idx) => lines.push(`  [${idx}] ${arg}`));
    lines.push('');
  }
  if (Array.isArray(b.eval_command_template)) {
    lines.push('Eval Command Template (argv):');
    (b.eval_command_template as string[]).forEach((arg, idx) => lines.push(`  [${idx}] ${arg}`));
    lines.push('');
  }
  if (Array.isArray(b.startup_check_command_template)) {
    lines.push('Startup Check Command Template (argv):');
    (b.startup_check_command_template as string[]).forEach((arg, idx) => lines.push(`  [${idx}] ${arg}`));
    lines.push('');
  }
  if (b.startup_check && typeof b.startup_check === 'object') {
    lines.push(`Startup Check:   ${JSON.stringify(b.startup_check)}`);
  }
  if (b.parameter_schema && typeof b.parameter_schema === 'object') {
    lines.push(`Param Schema:    ${Object.keys(b.parameter_schema as Record<string, unknown>).join(', ')}`);
  }
  if (typeof b.proposal_enforcement === 'string') {
    lines.push(`Proposal Policy: ${b.proposal_enforcement}`);
  }
  if (typeof b.metric === 'string') {
    lines.push(`Primary Metric:  ${b.metric} (${String(b.direction ?? 'n/a')})`);
  }
  if (b.protocol && typeof b.protocol === 'object') {
    const proto = b.protocol as { dataset?: string | null; split?: string | null; evaluation?: string | null };
    lines.push(
      `Data & Eval:     dataset=${proto.dataset ?? '(unset)'}, split=${proto.split ?? '(unset)'}, evaluation=${proto.evaluation ?? '(unset)'}`,
    );
  }
  if (Array.isArray(b.immutable_paths)) {
    lines.push(`Immutable Paths: ${(b.immutable_paths as string[]).join(', ') || '(none)'}`);
  }
  if (Array.isArray(b.mutable_paths)) {
    lines.push(`Mutable Paths:   ${(b.mutable_paths as string[]).join(', ') || '(none)'}`);
  }
  if (typeof b.max_runs === 'number' || typeof b.max_wall_time_sec === 'number') {
    lines.push(
      `Budgets:         max_runs=${String(b.max_runs ?? 'n/a')}, reserved_confirmations=${String(b.reserved_confirmations ?? 0)}, max_wall_time_sec=${String(b.max_wall_time_sec ?? 'n/a')}, max_total_wall_time_sec=${String(b.max_total_wall_time_sec ?? 'n/a')}, promote_after_seeds=${String(b.promote_after_seeds ?? 1)}, promote_require_ci=${String(Boolean(b.promote_require_ci))}, auto_promote=${String(Boolean(b.auto_promote))}, allow_budget_mismatch=${String(Boolean(b.allow_budget_mismatch))}`,
    );
  }
  if (b.objective) lines.push('Objective       ' + JSON.stringify(b.objective));
  if (Array.isArray(b.allowed_tools)) {
    lines.push(`Allowed Tools:   ${(b.allowed_tools as string[]).join(', ') || 'none (external tools disabled)'}`);
  }
  if (Array.isArray(b.allowed_device_ids)) {
    lines.push(`Allowed Devices: ${(b.allowed_device_ids as string[]).join(', ')}`);
  }
  if (typeof b.network_isolated === 'boolean') {
    lines.push(`Network Policy:  ${b.network_isolated ? 'isolated (--unshare-net)' : 'allowed'}`);
  }
  if (typeof b.isolation_mode === 'string') {
    const eff = typeof b.isolation_effective === 'string' ? b.isolation_effective : 'unknown';
    const degradedStr =
      b.isolation_degraded === true
        ? ` -> DEGRADED (${typeof b.isolation_fallback_reason === 'string' ? b.isolation_fallback_reason : 'bwrap unavailable'})`
        : ` (effective: ${eff})`;
    lines.push(`Isolation Mode:  ${b.isolation_mode}${degradedStr}`);
  }
  if (typeof b.grant_ttl_sec === 'number' || typeof b.expires_at === 'string') {
    lines.push(`Grant Expiry:    ${typeof b.expires_at === 'string' ? b.expires_at : ''}${typeof b.grant_ttl_sec === 'number' ? ` (+${b.grant_ttl_sec}s)` : ''}`.trim());
  }
  if (typeof b.patch_path === 'string') {
    lines.push(`Unlock Patch:    ${b.patch_path}`);
  }
  if (typeof b.reason === 'string') {
    lines.push(`Unlock Reason:   ${b.reason}`);
  }
  if (typeof b.proposed_by === 'string') {
    lines.push(`Proposed By:     ${b.proposed_by}`);
  }
  if (typeof b.expected_source_digest === 'string') {
    lines.push(`Source Digest:   ${b.expected_source_digest}`);
  }
  if (typeof b.expected_approval_digest === 'string') {
    lines.push(`Approval Digest: ${b.expected_approval_digest}`);
  }
  if (typeof b.expected_patch_sha256 === 'string') {
    lines.push(`Patch SHA-256:   ${b.expected_patch_sha256}`);
  }
  if (typeof b.expected_base_ref_sha === 'string') {
    lines.push(`Base Commit SHA: ${b.expected_base_ref_sha}`);
  }
  if (typeof b.branch === 'string') {
    lines.push(`Target Branch:   ${b.branch}`);
  }
  if (typeof b.evidence_provenance === 'string') {
    lines.push(`Provenance:      ${b.evidence_provenance}`);
  }
  if (typeof b.external_evidence_warning === 'string') {
    lines.push(`WARNING:         ${b.external_evidence_warning}`);
  }
  lines.push('');
  lines.push(`Canonical Binding SHA-256: ${sha256Hex(challengeSigningBytes(challenge))}`);
  return lines.join('\n');
}

export function signRemoteApprovalChallenge(
  challenge: RemoteApprovalChallenge,
  options: { keyPath?: string; passphrase?: string } = {},
): { receipt: SignedApprovalReceipt; receipt_token: string } {
  const keyPath = resolve(options.keyPath ?? defaultApproverKeyPath());
  assertNoSymlinkFile(keyPath, 'Approver private key');
  if (!existsSync(keyPath)) {
    throw new Error(`Approver private key not found at ${keyPath}. Run \`mlctl auth keygen\` first.`);
  }
  const pem = readFileSync(keyPath, 'utf8');
  const privateKey = createPrivateKey({
    key: pem,
    format: 'pem',
    ...(options.passphrase !== undefined ? { passphrase: options.passphrase } : {}),
  });
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Approver private key must be Ed25519');
  }
  const publicKey = createPublicKey(privateKey);
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  const fingerprint = publicKeyFingerprint(spkiDer);
  const sig = cryptoSign(null, challengeSigningBytes(challenge), privateKey);
  const receipt: SignedApprovalReceipt = {
    version: 1,
    challenge,
    key_fingerprint: fingerprint,
    signature_b64: sig.toString('base64'),
    signed_at: new Date().toISOString(),
  };
  return { receipt, receipt_token: encodeReceiptToken(receipt) };
}

/**
 * Mint a single-use, TTL-bound remote approval challenge stored in SQLite `meta` (zero schema bump).
 * Can be called repeatedly to regenerate an expired challenge without creating duplicate proposed runs.
 */
export function mintRemoteApprovalChallenge(
  store: Store,
  input: {
    action: RemoteApprovalAction;
    targetId: string;
    studyId?: string;
    branchName?: string;
    ttlSeconds?: number;
    machineId?: string;
  },
): { challenge: RemoteApprovalChallenge; challenge_token: string } {
  const ttl = Math.max(
    30,
    Math.min(MAX_TTL_SECONDS, Math.floor(input.ttlSeconds ?? DEFAULT_TTL_SECONDS)),
  );
  const nowDate = new Date();
  const expiresAt = new Date(nowDate.getTime() + ttl * 1000).toISOString();
  const challengeId = `chlg-${randomBytes(8).toString('hex')}`;
  const nonce = randomBytes(16).toString('hex');
  const canonicalRoot = realpathSync(store.root);
  const machineId = input.machineId ?? resolveHostMachineId();

  let studyId: string;
  let protocolEpoch: number;
  let summary: string;
  let binding: Record<string, unknown>;

  switch (input.action) {
    case 'run_launch': {
      const run = store.run(input.targetId);
      const prepared = prepareInteractiveRunLaunch(store, run.study_id, run.id);
      studyId = prepared.study.id;
      protocolEpoch = prepared.study.protocol_epoch ?? 1;
      summary = `Approve and launch run ${prepared.run.id} (${prepared.run.spec.name}) in study ${studyId}`;
      binding = {
        command: prepared.run.spec.command,
        ...(prepared.run.spec.eval_command ? { eval_command: prepared.run.spec.eval_command } : {}),
        ...(prepared.run.spec.startup_check?.enabled && prepared.run.spec.startup_check.command
          ? { startup_check_command: prepared.run.spec.startup_check.command }
          : {}),
        ...(prepared.run.spec.startup_check ? { startup_check: prepared.run.spec.startup_check } : {}),
        expected_study_id: prepared.study.id,
        expected_protocol_epoch: protocolEpoch,
        expected_source_digest: prepared.sourceDigest,
        expected_approval_digest: prepared.approvalDigest,
        expected_transition_id: prepared.study.last_transition?.id ?? null,
        expected_spec_sha256: sha256Hex(JSON.stringify(prepared.run.spec)),
      };
      break;
    }
    case 'study_approve': {
      const prepared = prepareStudyApproval(store, input.targetId);
      studyId = prepared.study.id;
      protocolEpoch = prepared.study.protocol_epoch ?? 1;
      summary = `Approve autonomous Study Contract ${studyId} (${prepared.study.title})`;
      const cfg = prepared.study.config;
      binding = {
        ...(cfg
          ? {
              metric: cfg.metric,
              direction: cfg.direction,
              ...(cfg.protocol ? { protocol: cfg.protocol } : {}),
              ...(cfg.split_role ? { split_role: cfg.split_role } : {}),
              ...(cfg.split_digest ? { split_digest: cfg.split_digest } : {}),
              command_template: cfg.command_template,
              ...(cfg.eval_command_template
                ? { eval_command_template: cfg.eval_command_template }
                : {}),
              ...(cfg.startup_check_command_template
                ? { startup_check_command_template: cfg.startup_check_command_template }
                : {}),
              ...(cfg.startup_check ? { startup_check: cfg.startup_check } : {}),
              ...(cfg.parameter_schema ? { parameter_schema: cfg.parameter_schema } : {}),
              ...(cfg.proposal_enforcement ? { proposal_enforcement: cfg.proposal_enforcement } : {}),
              immutable_paths: cfg.immutable_paths,
              mutable_paths: cfg.mutable_paths,
              ...(cfg.objective ? { objective: cfg.objective } : {}),
              max_runs: cfg.max_runs,
              reserved_confirmations: cfg.reserved_confirmations ?? 0,
              max_wall_time_sec: cfg.max_wall_time_sec,
              max_total_wall_time_sec: cfg.max_total_wall_time_sec,
              allowed_tools: cfg.allowed_tools ?? [],
              ...(cfg.allowed_device_ids ? { allowed_device_ids: cfg.allowed_device_ids } : {}),
              network_isolated: !(cfg.sandbox?.allow_network ?? false),
              isolation_mode: prepared.isolation.requested_mode,
              isolation_effective: prepared.isolation.effective_mode,
              isolation_degraded: prepared.isolation.degraded,
              ...(prepared.isolation.fallback_reason
                ? { isolation_fallback_reason: prepared.isolation.fallback_reason }
                : {}),
              ...(cfg.grant_ttl_sec !== undefined ? { grant_ttl_sec: cfg.grant_ttl_sec } : {}),
              ...(cfg.expires_at ? { expires_at: cfg.expires_at } : {}),
              promote_after_seeds: cfg.promote_after_seeds ?? 1,
              promote_require_ci: Boolean(cfg.promote_require_ci),
              auto_promote: Boolean(cfg.auto_promote),
              allow_budget_mismatch: Boolean(cfg.allow_budget_mismatch),
            }
          : {}),
        expected_immutable_digest: prepared.immutableDigest,
        expected_approval_digest: prepared.approvalDigest,
        expected_transition_id: prepared.study.last_transition?.id ?? null,
        expected_base_ref: prepared.study.base_ref ?? null,
        expected_base_ref_sha: prepared.baseRefSha,
        expected_protocol_epoch: protocolEpoch,
        expected_study_status: prepared.study.status ?? 'active',
        expected_root_run_id: prepared.study.root_run_id ?? null,
        expected_prior_approved_at: prepared.study.config?.approved_at ?? null,
        expected_prior_approval_digest: prepared.study.config?.approval_digest ?? null,
      };
      break;
    }
    case 'study_unlock': {
      const prepared = prepareStudyUnlockApproval(store, input.targetId);
      studyId = prepared.study.id;
      protocolEpoch = prepared.study.protocol_epoch ?? 1;
      summary = `Approve protocol change ${prepared.proposal.id} for study ${studyId} (epoch ${protocolEpoch} -> ${protocolEpoch + 1}): ${prepared.proposal.reason}`;
      binding = {
        patch_path: prepared.proposal.patch_path,
        reason: prepared.proposal.reason,
        proposed_by: prepared.proposal.proposed_by,
        ...(prepared.study.config?.immutable_paths
          ? { immutable_paths: prepared.study.config.immutable_paths }
          : {}),
        ...(prepared.study.config
          ? {
              max_runs: prepared.study.config.max_runs,
              max_wall_time_sec: prepared.study.config.max_wall_time_sec,
              max_total_wall_time_sec: prepared.study.config.max_total_wall_time_sec,
              promote_after_seeds: prepared.study.config.promote_after_seeds ?? 1,
              promote_require_ci: Boolean(prepared.study.config.promote_require_ci),
              auto_promote: Boolean(prepared.study.config.auto_promote),
              allow_budget_mismatch: Boolean(prepared.study.config.allow_budget_mismatch),
            }
          : {}),
        expected_unlock_id: prepared.proposal.id,
        expected_patch_sha256: prepared.proposal.patch_sha256,
        expected_protocol_epoch: protocolEpoch,
        expected_base_ref: prepared.study.base_ref ?? null,
        expected_base_ref_sha: prepared.baseRefSha,
        expected_immutable_digest: prepared.immutableDigest,
        expected_pre_unlock_approval_digest: prepared.preUnlockApprovalDigest,
        expected_prior_approved_at: prepared.priorApprovedAt,
        expected_prior_approval_digest: prepared.priorApprovalDigest,
        expected_prior_grant_revoked_at: prepared.priorGrantRevokedAt,
        expected_transition_id: prepared.transitionId,
        expected_root_run_id: prepared.rootRunId,
        expected_root_run_source_digest: prepared.rootRunSourceDigest,
      };
      break;
    }
    case 'study_apply': {
      const run = store.run(input.targetId);
      const targetStudyId = input.studyId ?? run.study_id;
      const prepared = prepareStudyRunApply(store, targetStudyId, run.id, {
        branchName: input.branchName,
      });
      studyId = prepared.study.id;
      protocolEpoch = prepared.study.protocol_epoch ?? 1;
      const prov = resolveEvidenceProvenance(prepared.run);
      const isExternal = prepared.run.kind === 'imported' || prov === 'imported';
      summary = isExternal
        ? `Apply EXTERNAL run ${run.id} (unverified performance; review patch independently) to branch ${prepared.branch} in study ${studyId}`
        : `Apply winner run ${run.id} to branch ${prepared.branch} in study ${studyId}`;
      binding = {
        branch: prepared.branch,
        expected_patch_sha256: prepared.patch_sha256,
        expected_base_ref: prepared.base_ref,
        expected_base_ref_sha: prepared.base_ref_sha,
        expected_run_branch: prepared.run.worktree_branch ?? null,
        expected_run_branch_sha: prepared.run_branch_sha,
        expected_protocol_epoch: protocolEpoch,
        expected_run_source_digest: prepared.run.provenance?.source_digest ?? null,
        evidence_provenance: prov,
        ...(isExternal
          ? {
              external_evidence_warning:
                'External evidence. Review this patch independently; its performance is unverified by MLStack.',
            }
          : {}),
      };
      break;
    }
  }

  const challenge: RemoteApprovalChallenge = {
    version: 1,
    challenge_id: challengeId,
    nonce,
    machine_id: machineId,
    project_root: canonicalRoot,
    action: input.action,
    study_id: studyId,
    target_id: input.targetId,
    protocol_epoch: protocolEpoch,
    issued_at: nowDate.toISOString(),
    expires_at: expiresAt,
    summary,
    binding,
  };

  const record: StoredRemoteChallenge = {
    challenge,
    consumed_at: null,
    consumed_by_fingerprint: null,
    superseded_at: null,
    superseded_by_challenge_id: null,
  };
  const nowIso = nowDate.toISOString();
  store.transaction(() => {
    for (const entry of store.listMetaByPrefix(META_KEY_PREFIX)) {
      try {
        const prev = JSON.parse(entry.value) as StoredRemoteChallenge;
        if (
          prev &&
          prev.challenge &&
          prev.challenge.action === input.action &&
          prev.challenge.target_id === input.targetId &&
          !prev.consumed_at &&
          !prev.superseded_at
        ) {
          prev.superseded_at = nowIso;
          prev.superseded_by_challenge_id = challengeId;
          store.setMeta(entry.key, JSON.stringify(prev));
          store.event('remote_approval.challenge_superseded', input.targetId, {
            challenge_id: prev.challenge.challenge_id,
            superseded_by_challenge_id: challengeId,
            action: input.action,
          });
        }
      } catch {
        /* Ignore malformed historical metadata entries. */
      }
    }
    store.setMeta(`${META_KEY_PREFIX}${challengeId}`, JSON.stringify(record));
    store.event('remote_approval.challenge_minted', input.targetId, {
      challenge_id: challengeId,
      action: input.action,
      expires_at: expiresAt,
    });
  });

  return { challenge, challenge_token: encodeChallengeToken(challenge) };
}

export function getRemoteApprovalChallenge(
  store: Store,
  challengeId: string,
): {
  challenge: RemoteApprovalChallenge;
  challenge_token: string;
  consumed_at: string | null;
  superseded_at: string | null;
  superseded_by_challenge_id: string | null;
} | null {
  const raw = store.getMeta(`${META_KEY_PREFIX}${challengeId}`);
  if (!raw) return null;
  const parsed = JSON.parse(raw) as StoredRemoteChallenge;
  return {
    challenge: parsed.challenge,
    challenge_token: encodeChallengeToken(parsed.challenge),
    consumed_at: parsed.consumed_at,
    superseded_at: parsed.superseded_at ?? null,
    superseded_by_challenge_id: parsed.superseded_by_challenge_id ?? null,
  };
}

/**
 * Verify an Ed25519-signed approval receipt against the host trust store, single-use challenge
 * record, TTL, machine & canonical project binding, and live on-disk TOCTOU snapshot, then execute
 * the exact bound action atomically.
 */
export function verifyAndExecuteRemoteApproval(
  store: Store,
  receiptInput: string | SignedApprovalReceipt,
  options: { trustStorePath?: string; nowMs?: number; expectedMachineId?: string } = {},
): RemoteApprovalExecutionResult {
  const receipt =
    typeof receiptInput === 'string' ? decodeReceiptToken(receiptInput) : receiptInput;
  const challenge = receipt.challenge;
  const nowMs = options.nowMs ?? Date.now();
  const expectedMachine = options.expectedMachineId ?? resolveHostMachineId();
  const canonicalRoot = realpathSync(store.root);

  if (challenge.project_root !== canonicalRoot) {
    throw new Error(
      `Challenge project mismatch: receipt binds ${challenge.project_root}, but active project is ${canonicalRoot}`,
    );
  }
  if (challenge.machine_id !== expectedMachine) {
    throw new Error(
      `Challenge machine mismatch: receipt binds ${challenge.machine_id}, but this host is ${expectedMachine}`,
    );
  }
  const expiresMs = Date.parse(challenge.expires_at);
  if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
    throw new Error(`Approval challenge ${challenge.challenge_id} has expired (${challenge.expires_at}). Mint a fresh challenge and review again.`);
  }

  // 1. Verify Ed25519 signature against trusted approver keys.
  const trust = loadTrustedApproverKeys(options.trustStorePath);
  if (trust.keys.length === 0) {
    throw new Error(
      `No trusted remote approver keys found (${trust.path}). Add your laptop's public key with \`mlctl auth trust <pub>\`.`,
    );
  }
  const matchedKey = trust.keys.find(k => k.fingerprint === receipt.key_fingerprint);
  if (!matchedKey) {
    throw new Error(
      `Untrusted or revoked approver key ${receipt.key_fingerprint}. Check trusted keys with \`mlctl auth list-keys\`.`,
    );
  }
  const pubKeyObj = createPublicKey({
    key: Buffer.from(matchedKey.public_key_b64, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const sigBytes = Buffer.from(receipt.signature_b64, 'base64');
  const verified = cryptoVerify(null, challengeSigningBytes(challenge), pubKeyObj, sigBytes);
  if (!verified) {
    throw new Error(`Invalid Ed25519 signature on approval receipt for challenge ${challenge.challenge_id}`);
  }

  const metaKey = `${META_KEY_PREFIX}${challenge.challenge_id}`;
  const assertChallengeUnconsumed = (): StoredRemoteChallenge => {
    const raw = store.getMeta(metaKey);
    if (!raw) {
      throw new Error(`Unknown remote approval challenge: ${challenge.challenge_id}`);
    }
    const stored = JSON.parse(raw) as StoredRemoteChallenge;
    if (stored.consumed_at) {
      throw new Error(
        `Approval challenge ${challenge.challenge_id} was already consumed at ${stored.consumed_at}`,
      );
    }
    if (stored.superseded_at) {
      throw new Error(
        `Approval challenge ${challenge.challenge_id} was superseded at ${stored.superseded_at} by ${stored.superseded_by_challenge_id ?? 'a newer challenge'}. Mint or fetch the latest challenge.`,
      );
    }
    if (canonicalJson(stored.challenge) !== canonicalJson(challenge)) {
      throw new Error('Receipt challenge payload does not match stored ledger challenge');
    }
    if (nowMs > Date.parse(stored.challenge.expires_at)) {
      throw new Error(`Approval challenge ${challenge.challenge_id} has expired`);
    }
    return stored;
  };
  // Reject already-consumed or mismatched challenges before any action handler can short-circuit.
  assertChallengeUnconsumed();

  const consumeInsideTx = (): StoredRemoteChallenge => {
    const stored = assertChallengeUnconsumed();
    stored.consumed_at = new Date(nowMs).toISOString();
    stored.consumed_by_fingerprint = receipt.key_fingerprint;
    store.setMeta(metaKey, JSON.stringify(stored));
    store.event('remote_approval.consumed', challenge.target_id, {
      challenge_id: challenge.challenge_id,
      action: challenge.action,
      key_fingerprint: receipt.key_fingerprint,
    });
    return stored;
  };

  const b = challenge.binding;
  switch (challenge.action) {
    case 'run_launch': {
      const run = store.run(challenge.target_id);
      const specJson = JSON.stringify(run.spec);
      if (sha256Hex(specJson) !== b.expected_spec_sha256) {
        throw new Error('Run specification changed while remote approval was pending. Review and approve again.');
      }
      const launchResult = approveAndLaunchInteractiveRun(
        store,
        challenge.study_id,
        challenge.target_id,
        {
          expectedStudyId: String(b.expected_study_id),
          expectedProtocolEpoch: Number(b.expected_protocol_epoch),
          expectedSourceDigest: String(b.expected_source_digest),
          expectedApprovalDigest: String(b.expected_approval_digest),
          expectedTransitionId: typeof b.expected_transition_id === 'string' ? b.expected_transition_id : null,
          expectedSpecJson: specJson,
        },
        {
          onBeforeCommit: () => {
            consumeInsideTx();
          },
        },
      );
      return {
        verified: true,
        action: 'run_launch',
        challenge_id: challenge.challenge_id,
        key_fingerprint: receipt.key_fingerprint,
        result: launchResult,
      };
    }

    case 'study_approve': {
      const study = approveAutonomousStudy(
        store,
        challenge.target_id,
        {
          expectedImmutableDigest: String(b.expected_immutable_digest),
          expectedApprovalDigest: String(b.expected_approval_digest),
          expectedTransitionId: typeof b.expected_transition_id === 'string' ? b.expected_transition_id : null,
          expectedBaseRef: typeof b.expected_base_ref === 'string' ? b.expected_base_ref : undefined,
          expectedBaseRefSha: String(b.expected_base_ref_sha),
          expectedProtocolEpoch: Number(b.expected_protocol_epoch),
          expectedStudyStatus: String(b.expected_study_status) as 'active' | 'paused' | 'paused_awaiting_approval' | 'stopped' | 'completed',
          expectedRootRunId: typeof b.expected_root_run_id === 'string' ? b.expected_root_run_id : null,
          expectedPriorApprovedAt: typeof b.expected_prior_approved_at === 'string' ? b.expected_prior_approved_at : null,
          expectedPriorApprovalDigest: typeof b.expected_prior_approval_digest === 'string' ? b.expected_prior_approval_digest : null,
        },
        {
          approverChannel: 'remote_ed25519',
          onBeforeCommit: () => {
            consumeInsideTx();
          },
        },
      );
      return {
        verified: true,
        action: 'study_approve',
        challenge_id: challenge.challenge_id,
        key_fingerprint: receipt.key_fingerprint,
        result: study,
      };
    }

    case 'study_unlock': {
      const unlockResult = approveStudyUnlock(
        store,
        challenge.target_id,
        {
          expectedUnlockId: String(b.expected_unlock_id),
          expectedPatchSha256: String(b.expected_patch_sha256),
          expectedProtocolEpoch: Number(b.expected_protocol_epoch),
          expectedBaseRef: typeof b.expected_base_ref === 'string' ? b.expected_base_ref : undefined,
          expectedBaseRefSha: String(b.expected_base_ref_sha),
          expectedImmutableDigest: String(b.expected_immutable_digest),
          expectedPreUnlockApprovalDigest: String(b.expected_pre_unlock_approval_digest),
          expectedPriorApprovedAt: typeof b.expected_prior_approved_at === 'string' ? b.expected_prior_approved_at : null,
          expectedPriorApprovalDigest: typeof b.expected_prior_approval_digest === 'string' ? b.expected_prior_approval_digest : null,
          expectedPriorGrantRevokedAt: typeof b.expected_prior_grant_revoked_at === 'string' ? b.expected_prior_grant_revoked_at : null,
          expectedTransitionId: typeof b.expected_transition_id === 'string' ? b.expected_transition_id : null,
          expectedRootRunId: typeof b.expected_root_run_id === 'string' ? b.expected_root_run_id : null,
          expectedRootRunSourceDigest: typeof b.expected_root_run_source_digest === 'string' ? b.expected_root_run_source_digest : null,
        },
        {
          approverChannel: 'remote_ed25519',
          onBeforeCommit: () => {
            consumeInsideTx();
          },
        },
      );
      return {
        verified: true,
        action: 'study_unlock',
        challenge_id: challenge.challenge_id,
        key_fingerprint: receipt.key_fingerprint,
        result: unlockResult,
      };
    }

    case 'study_apply': {
      // Atomically claim single-use consumption BEFORE git branch creation so concurrent duplicate
      // receipts or superseding mints can never race and create duplicate branches.
      store.transaction(() => {
        consumeInsideTx();
      });
      const applyResult = applyStudyRunToBranch(store, challenge.study_id, challenge.target_id, {
        branchName: typeof b.branch === 'string' ? b.branch : undefined,
        expectedPatchSha256: String(b.expected_patch_sha256),
        expectedBaseRef: String(b.expected_base_ref),
        expectedBaseRefSha: String(b.expected_base_ref_sha),
        expectedRunBranch: typeof b.expected_run_branch === 'string' ? b.expected_run_branch : undefined,
        expectedRunBranchSha: String(b.expected_run_branch_sha),
        expectedProtocolEpoch: Number(b.expected_protocol_epoch),
        expectedRunSourceDigest:
          typeof b.expected_run_source_digest === 'string' ? b.expected_run_source_digest : null,
      });
      return {
        verified: true,
        action: 'study_apply',
        challenge_id: challenge.challenge_id,
        key_fingerprint: receipt.key_fingerprint,
        result: applyResult,
      };
    }
  }
}
