import type { AgentAdapter } from '@mlstack/autonomy';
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
  capabilityStoreKey,
  loadPersistedProviderCapabilities,
  resolveCurrentServiceAccount,
  savePersistedProviderCapability,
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
  detail: string;
  action: string | null;
  sessionConfig: AcpSessionConfigSummary | null;
  enforcement?: ProviderEnforcementCapability;
}

export interface RegisteredAgentProvider {
  id: string;
  label: string;
  kind: AgentProviderKind;
  available: boolean;
  detail: string;
  action: string | null;
  signInCommand?: string | null;
  adapter: AgentAdapter | null;
  checkConnection?: (options: { cwd: string; verifySession?: boolean; timeoutMs?: number }) => Promise<Omit<ProviderCheckResult, 'installed' | 'signedIn' | 'verified' | 'checkedAt' | 'signInCommand'> & Partial<Pick<ProviderCheckResult, 'installed' | 'signedIn' | 'verified' | 'checkedAt' | 'signInCommand'>>>;
  sessionConfig?: AcpSessionConfigSummary | null;
}

export interface CreateDefaultProviderRegistryOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  mcpServers?: readonly AcpMcpServerConfig[];
  customAcpProviders?: readonly AcpProviderSpec[];
  claudeSdkQuery?: ClaudeSdkQueryFn;
  defaultProviderId?: string;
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
    const persisted = loadPersistedProviderCapabilities(this.capabilityStorePath);
    const account = resolveCurrentServiceAccount();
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
      // Restore persisted capability or bypass_observed ban for this provider under the active service account.
      const matched = Object.values(persisted).find(
        rec => rec.provider_id === entry.id && rec.service_account.uid === account.uid,
      );
      if (matched) {
        this.enforcementMap.set(entry.id, matched);
        if (matched.provider_version) this.providerVersions.set(entry.id, matched.provider_version);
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
        authState,
        detail: this.latestDetails.get(p.id) ?? p.detail,
        action: this.latestActions.has(p.id) ? (this.latestActions.get(p.id) ?? null) : p.action,
        sessionConfig: this.cachedConfigs.get(p.id) ?? p.sessionConfig ?? null,
        enforcement: this.getEnforcementCapability(p.id) ?? undefined,
      };
    });
  }

  getEnforcementCapability(providerId?: string | null): ProviderEnforcementCapability | null {
    const id = providerId && providerId.trim() ? providerId.trim() : this.defaultId;
    const entry = this.providers.get(id);
    if (!entry) return null;
    const existing = this.enforcementMap.get(id);
    if (existing) return existing;
    const account = resolveCurrentServiceAccount();
    const version = this.providerVersions.get(id) ?? null;
    const persisted = loadPersistedProviderCapabilities(this.capabilityStorePath);
    const persistedRecord =
      persisted[capabilityStoreKey(id, version, account.uid)] ??
      Object.values(persisted).find(r => r.provider_id === id && r.service_account.uid === account.uid);
    if (persistedRecord) {
      this.enforcementMap.set(id, persistedRecord);
      return persistedRecord;
    }
    const isMock = entry.kind === 'mock';
    // Fail closed for unverified live providers: unattended Auto Mode requires verified capability
    // enforcement under the active service account (mock providers are deterministic in-process fixtures).
    return {
      provider_id: entry.id,
      provider_label: entry.label,
      provider_version: version,
      service_account: account,
      callback_mediation: isMock ? 'verified' : 'unverified',
      supports_unattended_enforcement: isMock && entry.available,
      warnings: isMock
        ? []
        : [
            `Provider "${entry.id}" has not yet been verified for host permission enforcement under service account "${account.username}".`,
          ],
      remedy: isMock
        ? null
        : `Verify provider "${entry.id}" under service account "${account.username}" (and confirm host callback mediation) before starting unattended Auto Mode.`,
      checked_at: this.checkedAtMap.get(id) ?? new Date().toISOString(),
    };
  }

  recordProviderBoundaryViolation(
    providerId: string | null | undefined,
    summary: string,
    remedy?: string | null,
  ): void {
    const id = providerId && providerId.trim() ? providerId.trim() : this.defaultId;
    const entry = this.providers.get(id);
    const prev = this.enforcementMap.get(id);
    const cap: ProviderEnforcementCapability = {
      provider_id: id,
      provider_label: entry?.label ?? id,
      provider_version: prev?.provider_version ?? this.providerVersions.get(id) ?? null,
      service_account: resolveCurrentServiceAccount(),
      callback_mediation: 'bypass_observed',
      supports_unattended_enforcement: false,
      warnings: [summary],
      remedy:
        remedy ??
        `Provider "${id}" executed tools outside host permission callbacks under this service account. Disable provider-local shell/web tools or switch to a verified provider before resuming Auto Mode.`,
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
    this.enforcementMap.set(capability.provider_id, capability);
    if (capability.provider_version) {
      this.providerVersions.set(capability.provider_id, capability.provider_version);
    }
    try {
      savePersistedProviderCapability(capability, this.capabilityStorePath);
    } catch {
      /* Best-effort persistence if host state dir is read-only. */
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
      return {
        providerId: entry.id,
        ok: entry.available && stages.verified,
        state,
        installed: stages.installed,
        signedIn: stages.signedIn,
        verified: stages.verified,
        checkedAt,
        signInCommand,
        detail: this.latestDetails.get(entry.id) ?? entry.detail,
        action: this.latestActions.has(entry.id) ? (this.latestActions.get(entry.id) ?? null) : entry.action,
        sessionConfig: this.cachedConfigs.get(entry.id) ?? entry.sessionConfig ?? null,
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
    this.authStates.set(entry.id, res.state);
    this.verifiedFlags.set(entry.id, stages.verified);
    this.checkedAtMap.set(entry.id, finalCheckedAt);
    this.latestDetails.set(entry.id, res.detail);
    this.latestActions.set(entry.id, res.action);
    if (res.sessionConfig !== undefined) {
      this.cachedConfigs.set(entry.id, res.sessionConfig);
    }
    return {
      providerId: entry.id,
      ok: res.ok,
      state: res.state,
      installed: stages.installed,
      signedIn: stages.signedIn,
      verified: stages.verified,
      checkedAt: finalCheckedAt,
      signInCommand: finalSignInCommand,
      detail: res.detail,
      action: res.action,
      sessionConfig: res.sessionConfig ?? this.cachedConfigs.get(entry.id) ?? null,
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
              detail: r.summary,
              action: r.action,
              sessionConfig: r.sessionConfig ?? null,
            };
          }
        : undefined,
    });
  }

  return new AgentProviderRegistry(entries, options.defaultProviderId ?? 'antigravity');
}
