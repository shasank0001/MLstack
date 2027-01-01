import type { AgentAdapter, ProviderTurnAudit } from '@mlstack/autonomy';
import {
  ANTIGRAVITY_ACP_PRESET,
  GEMINI_CLI_ACP_PRESET,
  GenericAcpAdapter,
  MISTRAL_VIBE_ACP_PRESET,
  discoverAcpProviderBinary,
  parseCustomAcpProvidersEnv,
  type AcpMcpServerConfig,
  type AcpProviderSpec,
  type AcpSessionConfigSummary,
} from './acp/index.js';
import { AntigravityAcpAdapter, inspectAntigravityAcpDiscovery } from './antigravity/index.js';
import { ClaudeAgentAdapter, DEFAULT_CLAUDE_SESSION_CONFIG, inspectClaudeDiscovery, type ClaudeSdkQueryFn } from './claude/index.js';
import { CodexAppServerAdapter, inspectCodexDiscovery } from './codex/index.js';
import {
  deriveProviderStages,
  resolveVerifiedSignInCommand,
  type ProviderAuthState,
  type ProviderKind,
  type ProviderSignedInState,
} from './readiness.js';
import {
  buildProviderEnforcementRemedy,
  createCapabilityProbeStatePacket,
  loadPersistedProviderCapabilities,
  normalizeProviderVersion,
  probeProviderEnforcementUnderServiceAccount,
  resolveCurrentServiceAccount,
  resolvePersistedEnforcementCapability,
  resolveProviderCapabilityStorePath,
  savePersistedProviderCapability,
  serviceAccountMatches,
  type ProviderEnforcementCapability,
} from './capability-probe.js';

export type AgentProviderKind = ProviderKind;

export interface ProviderSummary {
  id: string;
  label: string;
  kind: AgentProviderKind;
  available: boolean;
  installed: boolean;
  signedIn: ProviderSignedInState;
  verified: boolean;
  checkedAt: string | null;
  signInCommand: string | null;
  providerVersion?: string | null;
  authState: ProviderAuthState;
  detail: string;
  action: string | null;
  sessionConfig: AcpSessionConfigSummary | null;
  enforcement?: ProviderEnforcementCapability;
}

export interface ProviderCheckResult {
  providerId: string;
  ok: boolean;
  state: ProviderAuthState;
  installed: boolean;
  signedIn: ProviderSignedInState;
  verified: boolean;
  checkedAt: string;
  signInCommand: string | null;
  providerVersion?: string | null;
  detail: string;
  action: string | null;
  sessionConfig: AcpSessionConfigSummary | null;
  enforcement?: ProviderEnforcementCapability;
}

export interface ProviderEnforcementVerificationResult {
  ok: boolean;
  providerId: string;
  providerVersion: string | null;
  capability: ProviderEnforcementCapability;
  audit?: ProviderTurnAudit;
  detail: string;
  action: string | null;
}

export interface RegisteredAgentProvider {
  id: string;
  label: string;
  kind: AgentProviderKind;
  available: boolean;
  providerVersion?: string | null;
  detail: string;
  action: string | null;
  signInCommand?: string | null;
  adapter: AgentAdapter | null;
  checkConnection?: (options: { cwd: string; verifySession?: boolean; timeoutMs?: number }) => Promise<Omit<ProviderCheckResult, 'installed' | 'signedIn' | 'verified' | 'checkedAt' | 'signInCommand'> & Partial<Pick<ProviderCheckResult, 'installed' | 'signedIn' | 'verified' | 'checkedAt' | 'signInCommand' | 'providerVersion'>>>;
  sessionConfig?: AcpSessionConfigSummary | null;
}

export interface CreateDefaultProviderRegistryOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  mcpServers?: readonly AcpMcpServerConfig[];
  customAcpProviders?: readonly AcpProviderSpec[];
  claudeSdkQuery?: ClaudeSdkQueryFn;
  defaultProviderId?: string;
  capabilityStorePath?: string;
}

/**
 * Multi-provider registry holding all subscription-backed coding agents
 * (Antigravity ACP, Codex app-server, Claude Code, Mistral Vibe ACP, Gemini CLI ACP,
 * plus any custom ACP Registry entries).
 *
 * Non-negotiable invariant: `resolveProvider(id)` NEVER silently substitutes another provider
 * when the requested provider is unavailable or unauthenticated.
 *
 * Honest readiness invariant: installed non-mock providers start as `authState: 'unverified'`,
 * `signedIn: 'unknown'`, `verified: false` until a non-billable connection check succeeds.
 * Sign-in / connection verification NEVER grants unattended host-callback enforcement trust.
 */
export class AgentProviderRegistry {
  private readonly providers = new Map<string, RegisteredAgentProvider>();
  private readonly defaultId: string;
  private readonly authStates = new Map<string, ProviderAuthState>();
  private readonly verifiedFlags = new Map<string, boolean>();
  private readonly checkedAtMap = new Map<string, string | null>();
  private readonly latestDetails = new Map<string, string>();
  private readonly latestActions = new Map<string, string | null>();
  private readonly cachedConfigs = new Map<string, AcpSessionConfigSummary | null>();
  private readonly enforcementMap = new Map<string, ProviderEnforcementCapability>();
  private readonly providerVersions = new Map<string, string | null>();
  private readonly capabilityStorePath?: string;

  constructor(
    entries: RegisteredAgentProvider[],
    defaultProviderId?: string,
    options: { capabilityStorePath?: string } = {},
  ) {
    this.capabilityStorePath = options.capabilityStorePath;
    for (const entry of entries) {
      this.providers.set(entry.id, entry);
      const isMock = entry.kind === 'mock';
      const initialAuth: ProviderAuthState = !entry.available
        ? 'not_configured'
        : isMock
          ? 'ready'
          : 'unverified';
      this.authStates.set(entry.id, initialAuth);
      this.verifiedFlags.set(entry.id, isMock && entry.available);
      this.checkedAtMap.set(entry.id, null);
      this.latestDetails.set(entry.id, entry.detail);
      this.latestActions.set(entry.id, entry.action);
      if (entry.sessionConfig !== undefined) {
        this.cachedConfigs.set(entry.id, entry.sessionConfig);
      }
      const explicitVersion = normalizeProviderVersion(entry.providerVersion);
      if (explicitVersion !== null) {
        this.providerVersions.set(entry.id, explicitVersion);
      }
    }
    this.defaultId =
      defaultProviderId && this.providers.has(defaultProviderId)
        ? defaultProviderId
        : entries.find(e => e.available)?.id ?? entries[0]?.id ?? 'antigravity';
  }

  defaultProviderId(): string {
    return this.defaultId;
  }

  hasProvider(id: string): boolean {
    return this.providers.has(id);
  }

  listProviders(): ProviderSummary[] {
    return [...this.providers.values()].map(p => {
      const authState = this.authStates.get(p.id) ?? (p.available ? (p.kind === 'mock' ? 'ready' : 'unverified') : 'not_configured');
      const verified = this.verifiedFlags.get(p.id) ?? (p.kind === 'mock' && p.available);
      const stages = deriveProviderStages({
        kind: p.kind,
        installed: p.available,
        authState,
        verified,
      });
      return {
        id: p.id,
        label: p.label,
        kind: p.kind,
        available: p.available,
        installed: stages.installed,
        signedIn: stages.signedIn,
        verified: stages.verified,
        checkedAt: this.checkedAtMap.get(p.id) ?? null,
        signInCommand: p.signInCommand ?? null,
        providerVersion: this.providerVersions.get(p.id) ?? null,
        authState,
        detail: this.latestDetails.get(p.id) ?? p.detail,
        action: this.latestActions.has(p.id) ? (this.latestActions.get(p.id) ?? null) : p.action,
        sessionConfig: this.cachedConfigs.get(p.id) ?? p.sessionConfig ?? null,
        enforcement: this.getEnforcementCapability(p.id) ?? undefined,
      };
    });
  }

  private updateObservedVersion(providerId: string, version: string | null): void {
    const prev = this.providerVersions.get(providerId) ?? null;
    this.providerVersions.set(providerId, version);
    const cached = this.enforcementMap.get(providerId);
    if (cached && prev !== version && cached.provider_version !== version) {
      this.enforcementMap.delete(providerId);
    }
  }

  getEnforcementCapability(providerId?: string | null): ProviderEnforcementCapability | null {
    const id = providerId && providerId.trim() ? providerId.trim() : this.defaultId;
    const entry = this.providers.get(id);
    if (!entry) return null;

    const account = resolveCurrentServiceAccount();
    const currentVersion = this.providerVersions.get(id) ?? null;

    if (entry.kind === 'mock') {
      return {
        provider_id: entry.id,
        provider_label: entry.label,
        provider_version: currentVersion,
        service_account: account,
        callback_mediation: 'verified',
        callback_observed: true,
        supports_unattended_enforcement: entry.available,
        warnings: [],
        remedy: null,
        checked_at: this.checkedAtMap.get(id) ?? new Date().toISOString(),
      };
    }

    const persisted = loadPersistedProviderCapabilities(this.capabilityStorePath);
    const { record: persistedRecord, mismatchReason } = resolvePersistedEnforcementCapability(persisted, {
      providerId: id,
      providerVersion: currentVersion,
      account,
    });
    const inMemory = this.enforcementMap.get(id);

    // 1. Persisted bypass_observed bans always take highest precedence (never masked by stale cache).
    if (persistedRecord?.callback_mediation === 'bypass_observed') {
      this.enforcementMap.set(id, persistedRecord);
      return persistedRecord;
    }

    // 2. Preserve in-memory bypass_observed bans (e.g. if state dir was read-only when recorded).
    if (
      inMemory?.callback_mediation === 'bypass_observed' &&
      serviceAccountMatches(inMemory.service_account, account) &&
      (currentVersion === null || inMemory.provider_version === currentVersion || inMemory.provider_version === null)
    ) {
      return inMemory;
    }

    // 3. Do not let a stale persisted verified record override a newer in-memory failed re-probe
    // (e.g. when persistence failed during a failed re-probe).
    if (
      inMemory?.callback_mediation === 'unverified' &&
      serviceAccountMatches(inMemory.service_account, account) &&
      (currentVersion === null || inMemory.provider_version === currentVersion) &&
      (!persistedRecord || Date.parse(inMemory.checked_at) >= Date.parse(persistedRecord.checked_at))
    ) {
      return inMemory;
    }

    // 4. Exact version + service-account verified record from disk ONLY (never trust unpersisted/stale in-memory verified).
    if (
      persistedRecord?.callback_mediation === 'verified' &&
      persistedRecord.supports_unattended_enforcement &&
      persistedRecord.callback_observed === true &&
      currentVersion !== null &&
      persistedRecord.provider_version === currentVersion
    ) {
      return persistedRecord;
    }

    // 5. Fail closed for unverified live providers with an actionable blocker.
    const signInVerified = this.verifiedFlags.get(id) === true;
    const warning =
      mismatchReason ??
      persistedRecord?.warnings[0] ??
      (signInVerified
        ? `Sign-in/connection check succeeded for "${entry.id}" (${currentVersion ?? 'unknown version'}), but host permission callback mediation is unverified under service account "${account.username}" (uid ${account.uid ?? 'unknown'}).`
        : `Provider "${entry.id}" (${currentVersion ?? 'unknown version'}) has not yet been verified for host permission callback mediation under service account "${account.username}" (uid ${account.uid ?? 'unknown'}).`);

    return {
      provider_id: entry.id,
      provider_label: entry.label,
      provider_version: currentVersion,
      service_account: account,
      callback_mediation: 'unverified',
      callback_observed: false,
      supports_unattended_enforcement: false,
      warnings: [warning],
      remedy: buildProviderEnforcementRemedy({
        providerId: entry.id,
        providerVersion: currentVersion,
        account,
        mediation: 'unverified',
      }),
      checked_at: persistedRecord?.checked_at ?? this.checkedAtMap.get(id) ?? new Date().toISOString(),
    };
  }

  recordProviderBoundaryViolation(
    providerId: string | null | undefined,
    summary: string,
    remedy?: string | null,
  ): void {
    const id = providerId && providerId.trim() ? providerId.trim() : this.defaultId;
    const entry = this.providers.get(id);
    const version = this.providerVersions.get(id) ?? null;
    const account = resolveCurrentServiceAccount();
    const cap: ProviderEnforcementCapability = {
      provider_id: id,
      provider_label: entry?.label ?? id,
      provider_version: version,
      service_account: account,
      callback_mediation: 'bypass_observed',
      callback_observed: false,
      supports_unattended_enforcement: false,
      warnings: [summary],
      remedy:
        remedy ??
        buildProviderEnforcementRemedy({
          providerId: id,
          providerVersion: version,
          account,
          mediation: 'bypass_observed',
        }),
      checked_at: new Date().toISOString(),
    };
    this.enforcementMap.set(id, cap);
    try {
      savePersistedProviderCapability(cap, this.capabilityStorePath);
    } catch {
      /* Best-effort persistence if host state dir is read-only. */
    }
  }

  setProviderEnforcementCapability(capability: ProviderEnforcementCapability): void {
    const normalizedVersion = normalizeProviderVersion(capability.provider_version);
    const normalized: ProviderEnforcementCapability = {
      ...capability,
      provider_id: capability.provider_id.trim(),
      provider_version: normalizedVersion,
    };
    if (
      normalized.supports_unattended_enforcement &&
      (normalized.callback_mediation !== 'verified' ||
        normalized.callback_observed !== true ||
        normalizedVersion === null ||
        normalized.service_account.uid === null)
    ) {
      throw new Error(
        `Refusing to accept unverified or unbound unattended enforcement capability for "${normalized.provider_id}"`,
      );
    }
    const current = this.enforcementMap.get(normalized.provider_id);
    if (current?.callback_mediation === 'bypass_observed' && normalized.callback_mediation === 'unverified') {
      return;
    }
    if (normalizedVersion !== null) {
      this.providerVersions.set(normalized.provider_id, normalizedVersion);
    }
    try {
      savePersistedProviderCapability(normalized, this.capabilityStorePath);
      if (normalized.callback_mediation === 'verified') {
        // Clear any prior in-memory denial override only after persistence succeeds;
        // verified trust is always read back from disk rather than cached in memory.
        this.enforcementMap.delete(normalized.provider_id);
      } else {
        this.enforcementMap.set(normalized.provider_id, normalized);
      }
    } catch {
      // Never grant in-memory verified trust if persistence failed; keep denials in memory fail-closed.
      if (normalized.callback_mediation !== 'verified') {
        this.enforcementMap.set(normalized.provider_id, normalized);
      }
    }
  }

  /**
   * Resolve the exact requested provider without ever silently falling back to another provider.
   * When `providerId` is omitted/null, returns the configured default provider.
   */
  resolveProvider(providerId?: string | null): RegisteredAgentProvider | null {
    const id = providerId && providerId.trim() ? providerId.trim() : this.defaultId;
    return this.providers.get(id) ?? null;
  }

  getAdapter(providerId?: string | null): AgentAdapter | null {
    return this.resolveProvider(providerId)?.adapter ?? null;
  }

  /**
   * Refresh the live CLI's reported version via a non-billable handshake (no LLM prompts)
   * so cached capability records are strictly matched against the currently installed version.
   */
  async resolveProviderVersion(
    providerId: string | null | undefined,
    options: { cwd: string; timeoutMs?: number },
  ): Promise<string | null> {
    const targetId = providerId && providerId.trim() ? providerId.trim() : this.defaultId;
    const entry = this.providers.get(targetId);
    if (!entry || entry.kind === 'mock') return null;
    if (!entry.checkConnection) {
      const explicit = normalizeProviderVersion(entry.providerVersion ?? this.providerVersions.get(entry.id));
      this.updateObservedVersion(entry.id, explicit);
      return explicit;
    }
    try {
      const res = await entry.checkConnection({
        cwd: options.cwd,
        verifySession: false,
        timeoutMs: options.timeoutMs ?? 5000,
      });
      const version = normalizeProviderVersion(res.providerVersion);
      this.updateObservedVersion(entry.id, version);
      return version;
    } catch {
      this.updateObservedVersion(entry.id, null);
      return null;
    }
  }

  async checkProvider(
    providerId: string | null | undefined,
    options: { cwd: string; verifySession?: boolean; timeoutMs?: number },
  ): Promise<ProviderCheckResult> {
    const checkedAt = new Date().toISOString();
    const targetId = providerId && providerId.trim() ? providerId.trim() : this.defaultId;
    const entry = this.providers.get(targetId);
    if (!entry) {
      return {
        providerId: targetId,
        ok: false,
        state: 'not_configured',
        installed: false,
        signedIn: 'no',
        verified: false,
        checkedAt,
        signInCommand: null,
        providerVersion: null,
        detail: `Unknown provider "${targetId}". MLStack will not silently substitute another provider.`,
        action: null,
        sessionConfig: null,
      };
    }
    const signInCommand = entry.signInCommand ?? null;
    if (!entry.checkConnection) {
      const state: ProviderAuthState = !entry.available
        ? 'not_configured'
        : entry.kind === 'mock'
          ? 'ready'
          : 'unverified';
      const verified = entry.kind === 'mock' && entry.available;
      const stages = deriveProviderStages({
        kind: entry.kind,
        installed: entry.available,
        authState: state,
        verified,
      });
      this.authStates.set(entry.id, state);
      this.verifiedFlags.set(entry.id, stages.verified);
      this.checkedAtMap.set(entry.id, checkedAt);
      const version = this.providerVersions.get(entry.id) ?? null;
      return {
        providerId: entry.id,
        ok: entry.available && stages.verified,
        state,
        installed: stages.installed,
        signedIn: stages.signedIn,
        verified: stages.verified,
        checkedAt,
        signInCommand,
        providerVersion: version,
        detail: this.latestDetails.get(entry.id) ?? entry.detail,
        action: this.latestActions.has(entry.id) ? (this.latestActions.get(entry.id) ?? null) : entry.action,
        sessionConfig: this.cachedConfigs.get(entry.id) ?? entry.sessionConfig ?? null,
        enforcement: this.getEnforcementCapability(entry.id) ?? undefined,
      };
    }
    const res = await entry.checkConnection(options);
    const verified = Boolean(res.ok && res.state === 'ready');
    const stages = deriveProviderStages({
      kind: entry.kind,
      installed: res.installed ?? entry.available,
      authState: res.state,
      verified,
    });
    const finalCheckedAt = res.checkedAt ?? checkedAt;
    const finalSignInCommand = res.signInCommand ?? signInCommand;
    if (res.providerVersion !== undefined) {
      this.updateObservedVersion(entry.id, normalizeProviderVersion(res.providerVersion));
    }
    this.authStates.set(entry.id, res.state);
    this.verifiedFlags.set(entry.id, stages.verified);
    this.checkedAtMap.set(entry.id, finalCheckedAt);
    this.latestDetails.set(entry.id, res.detail);
    this.latestActions.set(entry.id, res.action);
    if (res.sessionConfig !== undefined) {
      this.cachedConfigs.set(entry.id, res.sessionConfig);
    }
    const version = this.providerVersions.get(entry.id) ?? null;
    return {
      providerId: entry.id,
      ok: res.ok,
      state: res.state,
      installed: stages.installed,
      signedIn: stages.signedIn,
      verified: stages.verified,
      checkedAt: finalCheckedAt,
      signInCommand: finalSignInCommand,
      providerVersion: version,
      detail: res.detail,
      action: res.action,
      sessionConfig: res.sessionConfig ?? this.cachedConfigs.get(entry.id) ?? null,
      enforcement: this.getEnforcementCapability(entry.id) ?? undefined,
    };
  }

  /**
   * Execute the real host-permission-callback enforcement probe for a provider under the active
   * Linux service account. Strictly distinct from non-billable sign-in/connection checks.
   * Fails closed if sign-in fails, version is unavailable, zero callbacks are observed, or any
   * tool/filesystem boundary violation occurs.
   */
  async verifyProviderEnforcement(
    providerId: string | null | undefined,
    options: { cwd: string; timeoutSec?: number; checkTimeoutMs?: number },
  ): Promise<ProviderEnforcementVerificationResult> {
    const targetId = providerId && providerId.trim() ? providerId.trim() : this.defaultId;
    const entry = this.providers.get(targetId);
    const account = resolveCurrentServiceAccount();
    const nowIso = new Date().toISOString();

    if (!entry) {
      const cap: ProviderEnforcementCapability = {
        provider_id: targetId,
        provider_label: targetId,
        provider_version: null,
        service_account: account,
        callback_mediation: 'unverified',
        callback_observed: false,
        supports_unattended_enforcement: false,
        warnings: [`Unknown provider "${targetId}". MLStack will not silently substitute another provider.`],
        remedy: null,
        checked_at: nowIso,
      };
      return { ok: false, providerId: targetId, providerVersion: null, capability: cap, detail: cap.warnings[0]!, action: null };
    }

    if (entry.kind === 'mock') {
      const cap = this.getEnforcementCapability(entry.id)!;
      return {
        ok: cap.supports_unattended_enforcement,
        providerId: entry.id,
        providerVersion: cap.provider_version,
        capability: cap,
        detail: 'Deterministic offline mock provider ready.',
        action: null,
      };
    }

    if (!entry.available || !entry.adapter) {
      const cap: ProviderEnforcementCapability = {
        provider_id: entry.id,
        provider_label: entry.label,
        provider_version: null,
        service_account: account,
        callback_mediation: 'unverified',
        callback_observed: false,
        supports_unattended_enforcement: false,
        warnings: [`${entry.label} is unavailable: ${entry.detail}`],
        remedy: entry.action,
        checked_at: nowIso,
      };
      return { ok: false, providerId: entry.id, providerVersion: null, capability: cap, detail: cap.warnings[0]!, action: entry.action };
    }

    // 1. Confirm live connection, sign-in, and concrete CLI version before running a bounded probe turn.
    let providerVersion = normalizeProviderVersion(entry.providerVersion ?? this.providerVersions.get(entry.id));
    if (entry.checkConnection) {
      const check = await this.checkProvider(entry.id, {
        cwd: options.cwd,
        verifySession: true,
        timeoutMs: options.checkTimeoutMs ?? 8000,
      });
      providerVersion = normalizeProviderVersion(check.providerVersion ?? this.providerVersions.get(entry.id));
      if (!check.ok) {
        const current = this.getEnforcementCapability(entry.id)!;
        const cap: ProviderEnforcementCapability =
          current.callback_mediation === 'bypass_observed'
            ? current
            : {
                ...current,
                warnings: [
                  `Cannot verify host permission callback mediation before "${entry.id}" connection and sign-in succeed: ${check.detail}`,
                ],
                remedy: check.action ?? current.remedy,
                checked_at: nowIso,
              };
        return {
          ok: false,
          providerId: entry.id,
          providerVersion,
          capability: cap,
          detail: cap.warnings[0] ?? check.detail,
          action: check.action,
        };
      }
    }

    if (!providerVersion) {
      const current = this.getEnforcementCapability(entry.id)!;
      const warning = `Provider "${entry.id}" did not report a concrete version during handshake; refusing to verify unattended enforcement without version binding.`;
      const cap: ProviderEnforcementCapability =
        current.callback_mediation === 'bypass_observed'
          ? current
          : {
              ...current,
              warnings: [warning],
              checked_at: nowIso,
            };
      return {
        ok: false,
        providerId: entry.id,
        providerVersion: null,
        capability: cap,
        detail: warning,
        action: cap.remedy,
      };
    }

    // 2. Execute the bounded read-only canary probe with mandatory observed host callback.
    const persistPath = resolveProviderCapabilityStorePath(this.capabilityStorePath);
    const probe = await probeProviderEnforcementUnderServiceAccount({
      providerId: entry.id,
      providerLabel: entry.label,
      providerVersion,
      adapter: entry.adapter,
      timeoutSec: options.timeoutSec ?? 25,
      allowedTools: [],
      requireObservedCallback: true,
      statePacket: createCapabilityProbeStatePacket(entry.id),
    });

    let persistError: string | null = null;
    try {
      savePersistedProviderCapability(probe.capability, persistPath);
    } catch (error) {
      persistError = error instanceof Error ? error.message : String(error);
    }

    if (persistError) {
      const failedCap: ProviderEnforcementCapability =
        probe.capability.callback_mediation === 'bypass_observed'
          ? {
              ...probe.capability,
              warnings: [...probe.capability.warnings, `Capability store persistence failed: ${persistError}`],
            }
          : {
              ...probe.capability,
              callback_mediation: 'unverified',
              supports_unattended_enforcement: false,
              warnings: [
                ...probe.capability.warnings,
                `Capability verification could not be persisted to ${persistPath}: ${persistError}`,
              ],
              remedy:
                probe.capability.remedy ??
                buildProviderEnforcementRemedy({
                  providerId: entry.id,
                  providerVersion,
                  account,
                  mediation: 'unverified',
                }),
            };
      // Hold denial/failure in memory so a stale persisted verified record cannot be re-enabled.
      const existingOnDisk = this.getEnforcementCapability(entry.id);
      if (
        existingOnDisk?.callback_mediation !== 'bypass_observed' ||
        failedCap.callback_mediation === 'bypass_observed'
      ) {
        this.enforcementMap.set(entry.id, failedCap);
      }
      const effectiveCap = this.getEnforcementCapability(entry.id) ?? failedCap;
      return {
        ok: false,
        providerId: entry.id,
        providerVersion,
        capability: effectiveCap,
        audit: probe.audit,
        detail: effectiveCap.warnings[0] ?? failedCap.warnings[0] ?? probe.audit.summary,
        action: effectiveCap.remedy,
      };
    }

    if (probe.capability.callback_mediation === 'verified') {
      // Verified trust is always read from disk; clear any earlier in-memory override.
      this.enforcementMap.delete(entry.id);
    } else {
      const existingOnDisk = this.getEnforcementCapability(entry.id);
      if (
        existingOnDisk?.callback_mediation !== 'bypass_observed' ||
        probe.capability.callback_mediation === 'bypass_observed'
      ) {
        this.enforcementMap.set(entry.id, probe.capability);
      }
    }
    const finalCap = this.getEnforcementCapability(entry.id) ?? probe.capability;

    return {
      ok: finalCap.supports_unattended_enforcement,
      providerId: entry.id,
      providerVersion,
      capability: finalCap,
      audit: probe.audit,
      detail: finalCap.supports_unattended_enforcement
        ? `Verified host permission callback mediation for "${entry.id}" (${providerVersion}) under "${account.username}".`
        : (finalCap.warnings[0] ?? probe.audit.summary),
      action: finalCap.remedy,
    };
  }
}

/**
 * Build the default multi-provider registry discovering installed subscription CLIs locally
 * without running any live AI prompts or falling back to paid API keys.
 */
export function createDefaultProviderRegistry(
  options: CreateDefaultProviderRegistryOptions = {},
): AgentProviderRegistry {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir;
  const mcpServers = options.mcpServers;
  const entries: RegisteredAgentProvider[] = [];

  // 1. Antigravity ACP
  const agyDiscovery = inspectAntigravityAcpDiscovery({ env, homeDir });
  const agySignIn = resolveVerifiedSignInCommand('antigravity', agyDiscovery.resolution?.executable);
  const agyAdapter =
    agyDiscovery.found && agyDiscovery.resolution
      ? new AntigravityAcpAdapter({
          executablePath: agyDiscovery.resolution.executable,
          args: agyDiscovery.resolution.args,
          env,
          homeDir,
        })
      : null;
  entries.push({
    id: 'antigravity',
    label: ANTIGRAVITY_ACP_PRESET.label,
    kind: 'acp',
    available: agyAdapter !== null,
    signInCommand: agySignIn,
    detail:
      agyDiscovery.found && agyDiscovery.resolution
        ? `CLI found via ${agyDiscovery.resolution.source}. Not verified yet — click Verify or run \`${agySignIn}\`.`
        : agyDiscovery.error ?? 'Antigravity ACP CLI not found.',
    action: agyDiscovery.action,
    adapter: agyAdapter,
    checkConnection: agyAdapter
      ? async opts => {
          const r = await agyAdapter.checkConnection(opts);
          return {
            providerId: 'antigravity',
            ok: r.ok,
            state: r.state,
            checkedAt: r.checkedAt,
            signInCommand: agySignIn,
            providerVersion: r.initialization.agentInfo?.version ?? null,
            detail: r.summary,
            action: r.action,
            sessionConfig: r.sessionConfig ?? null,
          };
        }
      : undefined,
  });

  // 2. Codex app-server (ChatGPT Plus/Pro subscription)
  const codexDiscovery = inspectCodexDiscovery({ env, homeDir });
  const codexSignIn = resolveVerifiedSignInCommand('codex', codexDiscovery.executable);
  const codexAdapter =
    codexDiscovery.found && codexDiscovery.executable
      ? new CodexAppServerAdapter({
          executablePath: codexDiscovery.executable,
          args: codexDiscovery.args,
          env,
          homeDir,
        })
      : null;
  entries.push({
    id: 'codex',
    label: 'Codex (ChatGPT)',
    kind: 'codex',
    available: codexAdapter !== null,
    signInCommand: codexSignIn,
    detail:
      codexDiscovery.found && codexDiscovery.source
        ? `Codex CLI found via ${codexDiscovery.source}. Not verified yet — uses ChatGPT subscription (\`${codexSignIn}\`).`
        : codexDiscovery.error ?? 'Codex CLI not found.',
    action: codexDiscovery.action,
    adapter: codexAdapter,
    checkConnection: codexAdapter
      ? async opts => {
          const r = await codexAdapter.checkConnection(opts);
          return {
            providerId: 'codex',
            ok: r.ok,
            state: r.state,
            checkedAt: r.checkedAt,
            signInCommand: codexSignIn,
            providerVersion: r.serverVersion ?? null,
            detail: r.summary,
            action: r.action,
            sessionConfig: r.sessionConfig ?? null,
          };
        }
      : undefined,
  });

  // 3. Claude Code (Claude Pro/Max subscription)
  const claudeDiscovery = inspectClaudeDiscovery({ env, homeDir });
  const claudeSignIn = resolveVerifiedSignInCommand('claude', claudeDiscovery.executable);
  const claudeAdapter =
    options.claudeSdkQuery || (claudeDiscovery.found && claudeDiscovery.executable)
      ? new ClaudeAgentAdapter({
          executablePath: claudeDiscovery.executable ?? undefined,
          args: claudeDiscovery.args,
          env,
          homeDir,
          mcpServers,
          sdkQuery: options.claudeSdkQuery,
        })
      : null;
  entries.push({
    id: 'claude',
    label: 'Claude Code',
    kind: 'claude',
    available: claudeAdapter !== null,
    signInCommand: claudeSignIn,
    detail: options.claudeSdkQuery
      ? 'Claude Agent SDK configured. Not verified yet.'
      : claudeDiscovery.found && claudeDiscovery.source
        ? `Claude CLI found via ${claudeDiscovery.source}. Not verified yet — uses Claude subscription (\`${claudeSignIn}\`).`
        : claudeDiscovery.error ?? 'Claude Code CLI not found.',
    action: claudeDiscovery.action,
    adapter: claudeAdapter,
    sessionConfig: claudeAdapter ? DEFAULT_CLAUDE_SESSION_CONFIG : null,
    checkConnection: claudeAdapter
      ? async opts => {
          const r = await claudeAdapter.checkConnection(opts);
          return {
            providerId: 'claude',
            ok: r.ok,
            state: r.state,
            checkedAt: r.checkedAt,
            signInCommand: claudeSignIn,
            providerVersion: r.cliVersion ?? null,
            detail: r.summary,
            action: r.action,
            sessionConfig: r.sessionConfig ?? DEFAULT_CLAUDE_SESSION_CONFIG,
          };
        }
      : undefined,
  });

  // 4. Generic ACP presets (Mistral Vibe, Gemini CLI) + Custom ACP Registry entries
  const acpSpecs: AcpProviderSpec[] = [
    MISTRAL_VIBE_ACP_PRESET,
    GEMINI_CLI_ACP_PRESET,
    ...parseCustomAcpProvidersEnv(env),
    ...(options.customAcpProviders ?? []),
  ];
  const seenIds = new Set(entries.map(e => e.id));
  for (const spec of acpSpecs) {
    if (seenIds.has(spec.id)) continue;
    seenIds.add(spec.id);
    const disc = discoverAcpProviderBinary(spec, { env, homeDir });
    const specSignIn = resolveVerifiedSignInCommand(spec.id, disc.executable, spec.signInCommand);
    const adapter =
      disc.found && disc.executable
        ? new GenericAcpAdapter({
            provider: {
              ...spec,
              command: disc.executable,
              args: disc.args,
              pathCandidates: undefined,
              knownPaths: undefined,
            },
            executablePath: disc.executable,
            env,
            homeDir,
            mcpServers,
          })
        : null;
    entries.push({
      id: spec.id,
      label: spec.label,
      kind: 'acp',
      available: adapter !== null,
      signInCommand: specSignIn,
      detail:
        disc.found && disc.source
          ? `${spec.label} ACP CLI found via ${disc.source}. Not verified yet${specSignIn ? ` — run \`${specSignIn}\` if needed` : ''}.`
          : disc.error ?? `${spec.label} ACP CLI not found.`,
      action: disc.action,
      adapter,
      checkConnection: adapter
        ? async opts => {
            const r = await adapter.checkConnection(opts);
            return {
              providerId: spec.id,
              ok: r.ok,
              state: r.state,
              checkedAt: r.checkedAt,
              signInCommand: specSignIn,
              providerVersion: r.initialization.agentInfo?.version ?? null,
              detail: r.summary,
              action: r.action,
              sessionConfig: r.sessionConfig ?? null,
            };
          }
        : undefined,
    });
  }

  return new AgentProviderRegistry(entries, options.defaultProviderId ?? 'antigravity', {
    capabilityStorePath: options.capabilityStorePath,
  });
}
