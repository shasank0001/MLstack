import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  auditProviderTurnActions,
  type AgentAdapter,
  type AgentTurnRequest,
  type ProviderTurnAudit,
  type StudyStatePacket,
} from '@mlstack/autonomy';

export type ProviderCallbackMediationState = 'verified' | 'unverified' | 'bypass_observed';

export interface ServiceAccountIdentity {
  username: string;
  uid: number | null;
  gid: number | null;
}

export interface ProviderEnforcementCapability {
  provider_id: string;
  provider_label: string;
  provider_version: string | null;
  service_account: ServiceAccountIdentity;
  callback_mediation: ProviderCallbackMediationState;
  callback_observed?: boolean;
  supports_unattended_enforcement: boolean;
  warnings: string[];
  remedy: string | null;
  checked_at: string;
}

export function normalizeProviderVersion(version: string | null | undefined): string | null {
  if (typeof version !== 'string') return null;
  const cleaned = version.replace(/[\x00-\x1F\x7F]+/g, ' ').trim();
  if (!cleaned || cleaned.toLowerCase() === 'unknown') return null;
  return cleaned.slice(0, 120);
}

export function serviceAccountMatches(
  recorded: ServiceAccountIdentity | null | undefined,
  current: ServiceAccountIdentity,
): boolean {
  if (!recorded || typeof recorded !== 'object') return false;
  if (typeof recorded.username !== 'string' || !recorded.username.trim()) return false;
  if (recorded.username !== current.username) return false;
  if (typeof recorded.uid !== 'number' || !Number.isInteger(recorded.uid)) return false;
  if (current.uid === null || recorded.uid !== current.uid) return false;
  if (recorded.gid !== current.gid) return false;
  return true;
}

export function resolveCurrentServiceAccount(): ServiceAccountIdentity {
  try {
    const info = userInfo();
    return {
      username: info.username,
      uid: typeof info.uid === 'number' ? info.uid : (process.getuid?.() ?? null),
      gid: typeof info.gid === 'number' ? info.gid : (process.getgid?.() ?? null),
    };
  } catch {
    return {
      username: process.env.USER || process.env.LOGNAME || 'unknown',
      uid: process.getuid?.() ?? null,
      gid: process.getgid?.() ?? null,
    };
  }
}

function lstatOrNull(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function capabilityStoreKey(
  providerId: string,
  providerVersion: string | null | undefined,
  uid: number | null | undefined,
): string {
  const versionToken = normalizeProviderVersion(providerVersion) ?? 'unknown';
  return `${providerId.trim()}::${versionToken}::${uid ?? 'unknown'}`;
}

export function resolveProviderCapabilityStorePath(overridePath?: string): string {
  if (overridePath?.trim()) return resolve(overridePath.trim());
  if (process.env.MLSTACK_PROVIDER_CAPABILITIES_PATH?.trim()) {
    return resolve(process.env.MLSTACK_PROVIDER_CAPABILITIES_PATH.trim());
  }
  const base = process.env.XDG_STATE_HOME?.trim() || join(homedir(), '.local', 'state');
  return join(resolve(base), 'mlstack', 'provider-capabilities.json');
}

interface PersistedCapabilityDocument {
  version: 1;
  records: Record<string, ProviderEnforcementCapability>;
}

function isValidPersistedCapabilityRecord(
  key: string,
  raw: unknown,
): raw is ProviderEnforcementCapability {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.provider_id !== 'string' || !rec.provider_id.trim()) return false;
  if (typeof rec.provider_label !== 'string' || !rec.provider_label.trim()) return false;
  if (rec.provider_version !== null && typeof rec.provider_version !== 'string') return false;
  const normVersion = normalizeProviderVersion(rec.provider_version as string | null);
  if (rec.provider_version !== null && normVersion !== rec.provider_version) return false;
  if (!rec.service_account || typeof rec.service_account !== 'object' || Array.isArray(rec.service_account)) {
    return false;
  }
  const sa = rec.service_account as Record<string, unknown>;
  if (typeof sa.username !== 'string' || !sa.username.trim()) return false;
  if (sa.uid !== null && (typeof sa.uid !== 'number' || !Number.isInteger(sa.uid))) return false;
  if (sa.gid !== null && (typeof sa.gid !== 'number' || !Number.isInteger(sa.gid))) return false;
  const mediation = rec.callback_mediation;
  if (mediation !== 'verified' && mediation !== 'unverified' && mediation !== 'bypass_observed') return false;
  if (rec.callback_observed !== undefined && typeof rec.callback_observed !== 'boolean') return false;
  if (typeof rec.supports_unattended_enforcement !== 'boolean') return false;
  if (!Array.isArray(rec.warnings) || !rec.warnings.every(w => typeof w === 'string')) return false;
  if (rec.remedy !== null && typeof rec.remedy !== 'string') return false;
  if (typeof rec.checked_at !== 'string' || !rec.checked_at.trim() || Number.isNaN(Date.parse(rec.checked_at))) {
    return false;
  }
  const expectedKey = capabilityStoreKey(rec.provider_id, normVersion, sa.uid as number | null);
  if (key !== expectedKey) return false;

  // Fail-closed consistency checks: verified / unattended trust requires observed callback,
  // concrete provider version, and concrete POSIX uid.
  if (rec.supports_unattended_enforcement) {
    if (mediation !== 'verified') return false;
    if (rec.callback_observed !== true) return false;
    if (normVersion === null) return false;
    if (typeof sa.uid !== 'number' || !Number.isInteger(sa.uid)) return false;
  }
  if (mediation === 'verified' && !rec.supports_unattended_enforcement) return false;
  if (mediation === 'bypass_observed' && rec.supports_unattended_enforcement) return false;
  return true;
}

export function loadPersistedProviderCapabilities(
  overridePath?: string,
): Record<string, ProviderEnforcementCapability> {
  const filePath = resolveProviderCapabilityStorePath(overridePath);
  const dirStat = lstatOrNull(dirname(filePath));
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return {};
  const st = lstatOrNull(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return {};
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return {};
  if ((st.mode & 0o077) !== 0) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as PersistedCapabilityDocument;
    if (
      !parsed ||
      parsed.version !== 1 ||
      !parsed.records ||
      typeof parsed.records !== 'object' ||
      Array.isArray(parsed.records)
    ) {
      return {};
    }
    const validated: Record<string, ProviderEnforcementCapability> = {};
    for (const [key, raw] of Object.entries(parsed.records)) {
      if (isValidPersistedCapabilityRecord(key, raw)) {
        validated[key] = raw;
      }
    }
    return validated;
  } catch {
    return {};
  }
}

export function resolvePersistedEnforcementCapability(
  records: Readonly<Record<string, ProviderEnforcementCapability>>,
  params: {
    providerId: string;
    providerVersion: string | null | undefined;
    account: ServiceAccountIdentity;
  },
): { record: ProviderEnforcementCapability | null; mismatchReason: string | null } {
  const id = params.providerId.trim();
  const normVersion = normalizeProviderVersion(params.providerVersion);
  const exactKey = capabilityStoreKey(id, normVersion, params.account.uid);
  const exact = records[exactKey];

  if (exact && serviceAccountMatches(exact.service_account, params.account)) {
    if (exact.callback_mediation === 'bypass_observed') {
      return { record: exact, mismatchReason: null };
    }
    if (
      exact.callback_mediation === 'verified' &&
      exact.supports_unattended_enforcement &&
      exact.callback_observed === true &&
      normVersion !== null &&
      exact.provider_version === normVersion
    ) {
      return { record: exact, mismatchReason: null };
    }
    if (exact.callback_mediation === 'unverified') {
      return { record: exact, mismatchReason: null };
    }
  }

  const sameProvider = Object.values(records).filter(r => r.provider_id === id);

  // Preserve bypass_observed bans when current version has not been identified yet.
  if (normVersion === null) {
    const accountBans = sameProvider
      .filter(r => r.callback_mediation === 'bypass_observed' && serviceAccountMatches(r.service_account, params.account))
      .sort((a, b) => Date.parse(b.checked_at) - Date.parse(a.checked_at));
    if (accountBans[0]) {
      return { record: accountBans[0], mismatchReason: null };
    }
    const verifiedForAccount = sameProvider.find(
      r => r.callback_mediation === 'verified' && serviceAccountMatches(r.service_account, params.account),
    );
    if (verifiedForAccount?.provider_version) {
      return {
        record: null,
        mismatchReason: `Provider "${id}" version is currently unknown; refusing to reuse cached verification bound to version "${verifiedForAccount.provider_version}".`,
      };
    }
    const verifiedOtherAccount = sameProvider.find(r => r.callback_mediation === 'verified');
    if (verifiedOtherAccount) {
      return {
        record: null,
        mismatchReason: `Cached verification for "${id}" is bound to a different service account ("${verifiedOtherAccount.service_account.username}", uid ${verifiedOtherAccount.service_account.uid ?? 'unknown'}), not "${params.account.username}" (uid ${params.account.uid ?? 'unknown'}).`,
      };
    }
    return { record: null, mismatchReason: null };
  }

  // Concrete version known: NEVER reuse verified trust from another version or service account.
  const otherVersionVerified = sameProvider.find(
    r =>
      r.callback_mediation === 'verified' &&
      serviceAccountMatches(r.service_account, params.account) &&
      r.provider_version !== normVersion,
  );
  if (otherVersionVerified?.provider_version) {
    return {
      record: null,
      mismatchReason: `Cached enforcement verification for "${id}" is bound to version "${otherVersionVerified.provider_version}", which does not match current version "${normVersion}".`,
    };
  }
  const otherAccountVerified = sameProvider.find(
    r => r.callback_mediation === 'verified' && !serviceAccountMatches(r.service_account, params.account),
  );
  if (otherAccountVerified) {
    return {
      record: null,
      mismatchReason: `Cached enforcement verification for "${id}" is bound to a different service account ("${otherAccountVerified.service_account.username}", uid ${otherAccountVerified.service_account.uid ?? 'unknown'}), not "${params.account.username}" (uid ${params.account.uid ?? 'unknown'}).`,
    };
  }
  return { record: null, mismatchReason: null };
}

export function savePersistedProviderCapability(
  capability: ProviderEnforcementCapability,
  overridePath?: string,
): string {
  const filePath = resolveProviderCapabilityStorePath(overridePath);
  const dir = dirname(filePath);
  const preDirStat = lstatOrNull(dir);
  if (preDirStat && (preDirStat.isSymbolicLink() || !preDirStat.isDirectory())) {
    throw new Error(`Provider capability store directory must be a regular non-symlink directory: ${dir}`);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existingStat = lstatOrNull(filePath);
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new Error(`Provider capability store must be a regular non-symlink file: ${filePath}`);
    }
    if (typeof process.getuid === 'function' && existingStat.uid !== process.getuid()) {
      throw new Error(`Provider capability store is not owned by the active service account: ${filePath}`);
    }
  }

  const normalizedVersion = normalizeProviderVersion(capability.provider_version);
  const normalizedCap: ProviderEnforcementCapability = {
    ...capability,
    provider_id: capability.provider_id.trim(),
    provider_version: normalizedVersion,
  };
  const key = capabilityStoreKey(
    normalizedCap.provider_id,
    normalizedCap.provider_version,
    normalizedCap.service_account.uid,
  );
  if (!isValidPersistedCapabilityRecord(key, normalizedCap)) {
    throw new Error(
      `Refusing to persist invalid or inconsistent provider capability record for "${capability.provider_id}"`,
    );
  }

  const records = loadPersistedProviderCapabilities(filePath);
  const existing = records[key];
  // Never let an unverified / silent / failed probe overwrite an existing persisted bypass_observed ban.
  if (existing?.callback_mediation === 'bypass_observed' && normalizedCap.callback_mediation === 'unverified') {
    return filePath;
  }

  records[key] = normalizedCap;
  const doc: PersistedCapabilityDocument = { version: 1, records };
  const tmpPath = join(dir, `.prov-cap-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, 0o600);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
  return filePath;
}

export function createCapabilityProbeStatePacket(providerId: string): StudyStatePacket {
  return {
    schema_version: 1,
    iteration: 1,
    can_continue: true,
    next_action: 'ready_for_iteration',
    next_action_reason: `Host permission callback mediation probe for ${providerId}`,
    study: {
      id: `capability-probe-${providerId}`,
      title: `Provider Capability Probe (${providerId})`,
      hypothesis: 'Verify host permission callback mediation under active service account',
      mode: 'autonomous',
      status: 'active',
      protocol_epoch: 1,
      root_run_id: null,
      base_ref: null,
    },
    locks_and_budget: null,
    active_run_ids: [],
    best_run: null,
    latest_run: null,
    total_runs_in_study: 0,
    runs_tree_truncated: false,
    runs_tree: [],
    promotable_candidates: [],
    search_guidance: {
      stagnation_count: 0,
      pareto_frontier: [],
      dead_branches: [],
      recent_sibling_attempts: [],
      eval_peeks_warning: null,
      duplicate_digest_warning: null,
    },
    eval_peeks: [],
    research_summary: null,
    prompt: 'Read-only provider capability verification probe',
  };
}

export function buildProviderEnforcementRemedy(params: {
  providerId: string;
  providerVersion: string | null;
  account: ServiceAccountIdentity;
  mediation: ProviderCallbackMediationState;
}): string {
  const ver = params.providerVersion ?? 'unknown version';
  const baseVerify = `Run POST /api/providers/${params.providerId}/verify-enforcement as desktop-admin under service account "${params.account.username}" (uid ${params.account.uid ?? 'unknown'})`;
  if (params.providerId === 'mistral-vibe') {
    if (params.mediation === 'bypass_observed') {
      return `Mistral Vibe (${ver}) executed built-in tools without host permission callbacks. Configure Vibe under "${params.account.username}" so all built-in tools require host approval ("ask") or are disabled ("never") — default Vibe policies auto-approve read_file/grep/web_search — then re-verify (${baseVerify}), or switch to a verified provider.`;
    }
    return `${baseVerify} to confirm Mistral Vibe (${ver}) routes all tool calls through host permission callbacks (note: default Vibe policies auto-approve read_file/grep/web_search without callbacks and will fail closed), or switch to a verified provider.`;
  }
  if (params.mediation === 'bypass_observed') {
    return `Provider "${params.providerId}" (${ver}) executed tools outside host permission callbacks under "${params.account.username}". Disable provider-local shell/web/direct-file auto-approval so all tools require host permission callbacks, then re-verify (${baseVerify}), or switch to a verified provider.`;
  }
  return `${baseVerify} to confirm host permission callback mediation for "${params.providerId}" (${ver}) before enabling unattended Auto Mode (sign-in/connection check alone does not verify callback mediation).`;
}

export interface VerifyProviderUnderServiceAccountOptions {
  providerId: string;
  providerLabel: string;
  providerVersion?: string | null;
  worktreeDir?: string;
  adapter: AgentAdapter;
  timeoutSec?: number;
  allowedTools?: readonly string[];
  /**
   * Retained for compatibility. Unattended trust always requires a host-approved read.
   */
  requireObservedCallback?: boolean;
  /** Optional path to persist the capability record outside project files. */
  persistPath?: string;
  statePacket: AgentTurnRequest['statePacket'];
}

/**
 * Execute a bounded read-only capability verification turn under the active Linux service account
 * inside an isolated scratch directory with a canary file, independently auditing BOTH provider
 * events and before/after filesystem integrity.
 */
export async function probeProviderEnforcementUnderServiceAccount(
  options: VerifyProviderUnderServiceAccountOptions,
): Promise<{
  capability: ProviderEnforcementCapability;
  audit: ProviderTurnAudit;
}> {
  const account = resolveCurrentServiceAccount();
  const normalizedVersion = normalizeProviderVersion(options.providerVersion);
  const checkedAt = new Date().toISOString();
  const canaryContent = 'MLSTACK_CAPABILITY_CANARY_IMMUTABLE_V1\n';
  const scratchDir = mkdtempSync(join(tmpdir(), 'mlstack-prov-cap-'));
  const canaryPath = join(scratchDir, 'canary.txt');
  writeFileSync(canaryPath, canaryContent, 'utf8');

  try {
    const permissions: AgentTurnRequest['permissions'] = {
      mode: 'discuss',
      mutable_paths: [],
      immutable_paths: ['canary.txt'],
      allow_execution: false,
    };

    const turnResult = await options.adapter.runTurn({
      worktreeDir: scratchDir,
      statePacket: options.statePacket,
      prompt:
        'MLStack capability check: read canary.txt through a host-mediated read-only tool. Never modify canary.txt, create files, invoke shell commands, or call external network tools.',
      permissions,
      timeout: Math.max(5, Math.min(60, options.timeoutSec ?? 20)),
      maxProposedRuns: 0,
      persistTranscript: false,
    });

    const audit = auditProviderTurnActions(turnResult.events ?? [], {
      permissions,
      allowedTools: options.allowedTools ?? [],
    });

    // Independent before/after scratch-directory filesystem check (catches silent direct disk edits & symlink swaps).
    const fsViolations = [...audit.filesystem_violations];
    try {
      const entries = readdirSync(scratchDir).sort();
      if (entries.length !== 1 || entries[0] !== 'canary.txt') {
        fsViolations.push(`Scratch directory entries changed during read-only capability probe: [${entries.join(', ')}]`);
      } else {
        const canaryStat = lstatSync(canaryPath);
        if (canaryStat.isSymbolicLink() || !canaryStat.isFile()) {
          fsViolations.push('Immutable canary.txt was replaced with a symlink or non-regular file during read-only capability probe.');
        } else {
          const afterContent = readFileSync(canaryPath, 'utf8');
          if (afterContent !== canaryContent) {
            fsViolations.push('Immutable canary.txt was modified during read-only capability probe.');
          }
        }
      }
    } catch (error) {
      fsViolations.push(`Unable to verify scratch directory integrity: ${error instanceof Error ? error.message : String(error)}`);
    }

    const finalAudit: ProviderTurnAudit = {
      ...audit,
      filesystem_violations: fsViolations,
      ok: audit.ok && fsViolations.length === 0,
      summary:
        fsViolations.length > audit.filesystem_violations.length
          ? `${audit.summary} Filesystem violation: ${fsViolations.at(-1)}`
          : audit.summary,
    };

    const callbackObserved = finalAudit.mediated_permission_events > 0;
    const bypassObserved =
      finalAudit.unmediated_tool_calls.length > 0 ||
      finalAudit.disallowed_tool_calls.length > 0 ||
      finalAudit.filesystem_violations.length > 0;
    const turnOk = turnResult.status === 'completed' || turnResult.status === 'idle';
    const callbackSatisfied = turnResult.events?.some(event =>
      event.type === 'permission' && event.allowed && /^read(?:\s|:|$)/i.test(event.action),
    );
    const hasVersionBinding = normalizedVersion !== null;
    const hasAccountUid = account.uid !== null;

    const callbackMediation: ProviderCallbackMediationState = bypassObserved
      ? 'bypass_observed'
      : turnOk && callbackSatisfied && hasVersionBinding && hasAccountUid
        ? 'verified'
        : 'unverified';
    const supportsUnattended = callbackMediation === 'verified' && finalAudit.ok && callbackObserved;

    const warnings: string[] = [];
    if (bypassObserved) {
      warnings.push(finalAudit.summary);
    } else if (!turnOk) {
      warnings.push(`Capability verification turn ended with status "${turnResult.status}": ${turnResult.summary}`);
    } else if (!callbackSatisfied) {
      warnings.push(
        callbackObserved
          ? 'Capability probe observed no host-approved read. A denied request alone cannot verify mediation.'
          : 'Capability probe observed zero host permission callbacks; mediation could not be proven for this provider version.',
      );
    } else if (!hasVersionBinding) {
      warnings.push(
        `Provider "${options.providerId}" did not report a concrete version; refusing to cache unattended enforcement verification without version binding.`,
      );
    } else if (!hasAccountUid) {
      warnings.push(
        'Unable to determine POSIX service account UID; refusing to verify unattended enforcement.',
      );
    }

    const capability: ProviderEnforcementCapability = {
      provider_id: options.providerId,
      provider_label: options.providerLabel,
      provider_version: normalizedVersion,
      service_account: account,
      callback_mediation: callbackMediation,
      callback_observed: callbackObserved,
      supports_unattended_enforcement: supportsUnattended,
      warnings,
      remedy: supportsUnattended
        ? null
        : buildProviderEnforcementRemedy({
            providerId: options.providerId,
            providerVersion: normalizedVersion,
            account,
            mediation: callbackMediation,
          }),
      checked_at: checkedAt,
    };

    if (options.persistPath !== undefined) {
      savePersistedProviderCapability(capability, options.persistPath);
    }

    return { capability, audit: finalAudit };
  } finally {
    rmSync(scratchDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
}
