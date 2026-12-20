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
  type AntigravityConnectionState,
} from './acp/index.js';
import { AntigravityAcpAdapter, inspectAntigravityAcpDiscovery } from './antigravity/index.js';
import { ClaudeAgentAdapter, DEFAULT_CLAUDE_SESSION_CONFIG, inspectClaudeDiscovery, type ClaudeSdkQueryFn } from './claude/index.js';
import { CodexAppServerAdapter, inspectCodexDiscovery } from './codex/index.js';

export type AgentProviderKind = 'acp' | 'codex' | 'claude' | 'mock';

export interface ProviderSummary {
  id: string;
  label: string;
  kind: AgentProviderKind;
  available: boolean;
  authState: AntigravityConnectionState;
  detail: string;
  action: string | null;
  sessionConfig: AcpSessionConfigSummary | null;
}

export interface ProviderCheckResult {
  providerId: string;
  ok: boolean;
  state: AntigravityConnectionState;
  detail: string;
  action: string | null;
  sessionConfig: AcpSessionConfigSummary | null;
}

export interface RegisteredAgentProvider {
  id: string;
  label: string;
  kind: AgentProviderKind;
  available: boolean;
  detail: string;
  action: string | null;
  adapter: AgentAdapter | null;
  checkConnection?: (options: { cwd: string; verifySession?: boolean; timeoutMs?: number }) => Promise<ProviderCheckResult>;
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
 */
export class AgentProviderRegistry {
  private readonly providers = new Map<string, RegisteredAgentProvider>();
  private readonly defaultId: string;
  private readonly authStates = new Map<string, AntigravityConnectionState>();
  private readonly cachedConfigs = new Map<string, AcpSessionConfigSummary | null>();

  constructor(entries: RegisteredAgentProvider[], defaultProviderId?: string) {
    for (const entry of entries) {
      this.providers.set(entry.id, entry);
      this.authStates.set(entry.id, entry.available ? 'ready' : 'not_configured');
      if (entry.sessionConfig !== undefined) {
        this.cachedConfigs.set(entry.id, entry.sessionConfig);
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
    return [...this.providers.values()].map(p => ({
      id: p.id,
      label: p.label,
      kind: p.kind,
      available: p.available,
      authState: this.authStates.get(p.id) ?? (p.available ? 'ready' : 'not_configured'),
      detail: p.detail,
      action: p.action,
      sessionConfig: this.cachedConfigs.get(p.id) ?? p.sessionConfig ?? null,
    }));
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
    const targetId = providerId && providerId.trim() ? providerId.trim() : this.defaultId;
    const entry = this.providers.get(targetId);
    if (!entry) {
      return {
        providerId: targetId,
        ok: false,
        state: 'not_configured',
        detail: `Unknown provider "${targetId}". MLStack will not silently substitute another provider.`,
        action: null,
        sessionConfig: null,
      };
    }
    if (!entry.checkConnection) {
      const state: AntigravityConnectionState = entry.available ? 'ready' : 'not_configured';
      this.authStates.set(entry.id, state);
      return {
        providerId: entry.id,
        ok: entry.available,
        state,
        detail: entry.detail,
        action: entry.action,
        sessionConfig: this.cachedConfigs.get(entry.id) ?? entry.sessionConfig ?? null,
      };
    }
    const res = await entry.checkConnection(options);
    this.authStates.set(entry.id, res.state);
    if (res.sessionConfig !== undefined) {
      this.cachedConfigs.set(entry.id, res.sessionConfig);
    }
    return res;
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
    detail:
      agyDiscovery.found && agyDiscovery.resolution
        ? `CLI found via ${agyDiscovery.resolution.source}. Sign in with agy before use.`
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
            detail: r.summary,
            action: r.action,
            sessionConfig: r.sessionConfig ?? null,
          };
        }
      : undefined,
  });

  // 2. Codex app-server (ChatGPT Plus/Pro subscription)
  const codexDiscovery = inspectCodexDiscovery({ env, homeDir });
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
    detail:
      codexDiscovery.found && codexDiscovery.source
        ? `Codex CLI found via ${codexDiscovery.source}. Uses ChatGPT subscription (\`codex login\`).`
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
            detail: r.summary,
            action: r.action,
            sessionConfig: r.sessionConfig ?? null,
          };
        }
      : undefined,
  });

  // 3. Claude Code (Claude Pro/Max subscription)
  const claudeDiscovery = inspectClaudeDiscovery({ env, homeDir });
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
    detail: options.claudeSdkQuery
      ? 'Claude Agent SDK configured.'
      : claudeDiscovery.found && claudeDiscovery.source
        ? `Claude CLI found via ${claudeDiscovery.source}. Uses Claude subscription (\`claude login\`).`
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
      detail:
        disc.found && disc.source
          ? `${spec.label} ACP CLI found via ${disc.source}.`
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
