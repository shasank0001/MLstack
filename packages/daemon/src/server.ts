import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { alive, Store, type Job } from '@mlstack/engine';
import { workbenchBindAddress } from '@mlstack/cli';
import { ApprovalBindingStore } from './approvals.js';
import { ChatEditReviewBroker } from './chat-edit-review.js';
import { DaemonAuthManager, hasReverseProxyHeaders, isLoopbackHostHeader } from './auth.js';
import { AutoModeController } from './auto-mode-controller.js';
import { History, conflict, type Project } from './history.js';
import { sendJson } from './http-utils.js';
import { MOCK_ACP_SESSION_CONFIG, MockAntigravityAcpAdapter } from './mock-acp.js';
import { acceptsPrivateNetworkConnection, isAllowedHostHeader, isLoopbackAddress, isPrivateIpAddress } from './net.js';
import { handleApprovalRoutes } from './routes/approvals.js';
import { handleAutoModeRoutes, recoverSupervisedStudy } from './routes/auto-mode.js';
import { handleMemoryRequest } from './routes/memory.js';
import { handleChatRoutes } from './routes/chat.js';
import type { ActiveChatTurn, DaemonRouteContext, ProjectRouteContext, SseClient } from './routes/context.js';
import { handleEventRoutes } from './routes/events.js';
import { handleMcpRoutes } from './routes/mcp.js';
import { DelegatedTaskManager } from './mcp/delegation.js';
import { PairingGrantStore } from './remote/pairing.js';
import { TailscaleServeManager } from './remote/tailscale.js';
import { handleProjectRoutes, handleRegistryRoute, handleSystemPickFolderRoute, pickLinuxFolderWithZenity } from './routes/projects.js';
import { handleProviderRoutes, normalizeProviderSummary, handleGlobalProviderRoutes } from './routes/providers.js';
import { handleRemoteRoutes, renderPairingLandingHtml } from './routes/remote.js';
import { handleRunRoutes } from './routes/runs.js';
import { handleStudyRoutes } from './routes/studies.js';
import { removeDaemonRuntimeMetadata, writeDaemonRuntimeMetadata } from './runtime-file.js';
import {
  isCheckableAgentAdapter,
  type DaemonAdapterResolver,
  type DaemonAgentSessionConfig,
  type DaemonProviderRegistry,
  type DaemonProviderRegistryResolver,
  type DaemonServerHandle,
  type DaemonServerOptions,
  type DaemonStartInfo,
  type ResolvedDaemonAdapter,
  type StartDaemonOptions,
} from './types.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

let registeredDefaultAdapterResolver: DaemonAdapterResolver | null = null;
let registeredProviderRegistryResolver: DaemonProviderRegistryResolver | null = null;

/**
 * Register a default agent adapter resolver (e.g. Antigravity ACP discovery)
 * without coupling `@mlstack/daemon` directly to `integrations/`.
 */
export function registerDaemonAdapterResolver(resolver: DaemonAdapterResolver | null): void {
  registeredDefaultAdapterResolver = resolver;
}

/**
 * Register a multi-provider registry resolver (Antigravity, Codex, Claude, Mistral Vibe, Gemini CLI)
 * without coupling `@mlstack/daemon` directly to `integrations/`.
 */
export function registerDaemonProviderRegistryResolver(
  resolver: DaemonProviderRegistryResolver | null,
): void {
  registeredProviderRegistryResolver = resolver;
}

function wrapSingleAdapterAsRegistry(
  resolved: ResolvedDaemonAdapter,
  id: string,
  label: string,
  kind: 'acp' | 'mock',
  defaultSessionConfig: DaemonAgentSessionConfig | null = null,
): DaemonProviderRegistry {
  let cachedConfig: DaemonAgentSessionConfig | null = defaultSessionConfig;
  const isMock = kind === 'mock';
  let authState: 'ready' | 'unverified' | 'auth_required' | 'not_configured' | 'protocol_error' | 'timeout' | 'failed' =
    !resolved.adapter ? 'not_configured' : isMock ? 'ready' : 'unverified';
  let verified = isMock && resolved.adapter !== null;
  let checkedAt: string | null = null;
  let enforcementStatus: {
    provider_id: string;
    callback_mediation: 'verified' | 'unverified' | 'bypass_observed';
    supports_unattended_enforcement: boolean;
    warnings: string[];
    remedy: string | null;
  } = {
    provider_id: id,
    callback_mediation: isMock ? 'verified' : 'unverified',
    supports_unattended_enforcement: isMock && resolved.adapter !== null,
    warnings: isMock ? [] : [`Provider "${id}" has not been verified for unattended permission enforcement.`],
    remedy: isMock ? null : `Verify provider "${id}" permission mediation before running unattended Auto Mode.`,
  };
  const signInCommand = id === 'antigravity' && !isMock ? 'agy login' : null;
  const signedInState = (): 'yes' | 'no' | 'unknown' => {
    if (!resolved.adapter || authState === 'not_configured' || authState === 'auth_required') return 'no';
    if (isMock || (authState === 'ready' && verified)) return 'yes';
    return 'unknown';
  };
  return {
    defaultProviderId: () => id,
    hasProvider: target => target === id,
    listProviders: () => [
      normalizeProviderSummary({
        id,
        label,
        kind,
        available: resolved.adapter !== null,
        installed: resolved.adapter !== null,
        signedIn: signedInState(),
        verified,
        checkedAt,
        signInCommand,
        authState,
        detail: resolved.acpDetail,
        action: null,
        sessionConfig: cachedConfig,
        enforcement: enforcementStatus,
      }),
    ],
    resolveProvider: target => {
      const want = target && target.trim() ? target.trim() : id;
      if (want !== id) return null;
      return {
        id,
        label,
        kind,
        available: resolved.adapter !== null,
        detail: resolved.acpDetail,
        action: null,
        signInCommand,
        adapter: resolved.adapter,
        sessionConfig: cachedConfig,
      };
    },
    getAdapter: target => {
      const want = target && target.trim() ? target.trim() : id;
      return want === id ? resolved.adapter : null;
    },
    getEnforcementCapability: target => {
      const want = target && target.trim() ? target.trim() : id;
      return want === id ? enforcementStatus : null;
    },
    recordProviderBoundaryViolation: (target, summary, remedy) => {
      const want = target && target.trim() ? target.trim() : id;
      if (want !== id) return;
      enforcementStatus = {
        provider_id: id,
        callback_mediation: 'bypass_observed',
        supports_unattended_enforcement: false,
        warnings: [summary],
        remedy:
          remedy ??
          `Provider "${id}" executed tools outside host permission callbacks. Disable provider-local shell/web tools before resuming Auto Mode.`,
      };
    },
    checkProvider: async (target, opts) => {
      const nowIso = new Date().toISOString();
      const want = target && target.trim() ? target.trim() : id;
      if (want !== id) {
        return {
          providerId: want,
          ok: false,
          state: 'not_configured',
          installed: false,
          signedIn: 'no',
          verified: false,
          checkedAt: nowIso,
          signInCommand: null,
          detail: `Unknown provider "${want}". MLStack will not silently substitute another provider.`,
          action: null,
          sessionConfig: null,
        };
      }
      if (!resolved.adapter) {
        authState = 'not_configured';
        verified = false;
        checkedAt = nowIso;
        return {
          providerId: id,
          ok: false,
          state: 'not_configured',
          installed: false,
          signedIn: 'no',
          verified: false,
          checkedAt: nowIso,
          signInCommand,
          detail: resolved.acpDetail,
          action: null,
          sessionConfig: null,
        };
      }
      if (isCheckableAgentAdapter(resolved.adapter)) {
        const res = await resolved.adapter.checkConnection(opts);
        authState = res.state;
        verified = Boolean(res.ok && res.state === 'ready');
        checkedAt = nowIso;
        if (res.sessionConfig !== undefined) cachedConfig = res.sessionConfig ?? null;
        return {
          providerId: id,
          ok: res.ok,
          state: res.state,
          installed: true,
          signedIn: signedInState(),
          verified,
          checkedAt: nowIso,
          signInCommand,
          detail: res.ok ? `${label} connected.` : `${label} check returned ${res.state}.`,
          action: res.state === 'auth_required' && signInCommand ? `Run \`${signInCommand}\` in your terminal, then retry.` : null,
          sessionConfig: cachedConfig,
          enforcement: enforcementStatus,
        };
      }
      authState = 'ready';
      verified = true;
      checkedAt = nowIso;
      return {
        providerId: id,
        ok: true,
        state: 'ready',
        installed: true,
        signedIn: 'yes',
        verified: true,
        checkedAt: nowIso,
        signInCommand,
        detail: resolved.acpDetail,
        action: null,
        sessionConfig: cachedConfig,
        enforcement: enforcementStatus,
      };
    },
  };
}

function resolveProviders(
  options: DaemonServerOptions,
  launchRoot: string | null,
): { resolved: ResolvedDaemonAdapter; providerRegistry: DaemonProviderRegistry } {
  if (options.providerRegistry) {
    const reg = options.providerRegistry;
    const def = reg.resolveProvider(reg.defaultProviderId());
    const anyAvailable = reg.listProviders().find(p => p.available);
    const active = def?.adapter ? def : anyAvailable ? reg.resolveProvider(anyAvailable.id) : def;
    return {
      resolved: {
        adapter: active?.adapter ?? null,
        acpMode: options.mockAcp || active?.kind === 'mock' ? 'mock' : 'antigravity',
        acpDetail: active?.detail ?? 'No providers available.',
      },
      providerRegistry: reg,
    };
  }
  if (options.adapter) {
    const resolved: ResolvedDaemonAdapter = {
      adapter: options.adapter,
      acpMode: options.mockAcp ? 'mock' : 'antigravity',
      acpDetail: `Custom adapter (${options.adapter.name})`,
    };
    return {
      resolved,
      providerRegistry: wrapSingleAdapterAsRegistry(
        resolved,
        options.mockAcp ? 'mock' : 'antigravity',
        options.adapter.name,
        options.mockAcp ? 'mock' : 'acp',
        options.mockAcp ? MOCK_ACP_SESSION_CONFIG : null,
      ),
    };
  }
  if (options.mockAcp) {
    const resolved: ResolvedDaemonAdapter = {
      adapter: new MockAntigravityAcpAdapter({ delayMs: 75 }),
      acpMode: 'mock',
      acpDetail: 'Offline mock ACP mode (--mock-acp)',
    };
    return {
      resolved,
      providerRegistry: wrapSingleAdapterAsRegistry(
        resolved,
        'antigravity',
        'Offline Mock ACP',
        'mock',
        MOCK_ACP_SESSION_CONFIG,
      ),
    };
  }
  const regResolver = options.resolveProviderRegistry ?? registeredProviderRegistryResolver;
  if (regResolver && !options.resolveDefaultAdapter) {
    const reg = regResolver({ projectRoot: launchRoot, mockAcp: options.mockAcp });
    const def = reg.resolveProvider(reg.defaultProviderId());
    return {
      resolved: {
        adapter: def?.adapter ?? null,
        acpMode: 'antigravity',
        acpDetail: def?.detail ?? 'No provider configured.',
      },
      providerRegistry: reg,
    };
  }
  const resolver = options.resolveDefaultAdapter ?? registeredDefaultAdapterResolver;
  if (resolver) {
    const resolved = resolver({ projectRoot: launchRoot, mockAcp: options.mockAcp });
    return {
      resolved,
      providerRegistry: wrapSingleAdapterAsRegistry(
        resolved,
        resolved.acpMode === 'mock' ? 'mock' : 'antigravity',
        resolved.acpMode === 'mock' ? 'Offline Mock ACP' : 'Antigravity',
        resolved.acpMode === 'mock' ? 'mock' : 'acp',
        resolved.acpMode === 'mock' ? MOCK_ACP_SESSION_CONFIG : null,
      ),
    };
  }
  const resolved: ResolvedDaemonAdapter = {
    adapter: null,
    acpMode: 'antigravity',
    acpDetail: 'No ACP adapter resolver registered. Launch with --mock-acp or register an adapter.',
  };
  return {
    resolved,
    providerRegistry: wrapSingleAdapterAsRegistry(resolved, 'antigravity', 'Antigravity', 'acp'),
  };
}

function resolveDaemonBindHost(host: string | undefined, allowPrivateNetwork: boolean): string {
  if (!allowPrivateNetwork) {
    return workbenchBindAddress(host);
  }
  const candidate = (host ?? '127.0.0.1').trim();
  if (!candidate) {
    throw new Error('Daemon bind host must be non-empty');
  }
  if (candidate === '127.0.0.1' || candidate.toLowerCase() === 'localhost') return '127.0.0.1';
  if (candidate === '::1' || candidate === '[::1]') return '::1';
  const stripped = candidate.startsWith('[') && candidate.endsWith(']') ? candidate.slice(1, -1) : candidate;
  if (isPrivateIpAddress(stripped)) return stripped;
  throw new Error(`Private-network mode requires a loopback or private IP bind address (got ${candidate})`);
}

/**
 * Create and start the headless MLStack control-plane daemon (`mlstackd`).
 * Serves versioned `/api/*` REST/SSE routes with scoped auth (`desktop-admin`, `browser-local`,
 * `remote-monitor`, `coordinator`) and socket-level private-network filtering.
 * Static frontend assets are served only when `options.staticDir` is explicitly supplied.
 */
export async function createDaemonServer(
  options: DaemonServerOptions,
): Promise<DaemonServerHandle> {
  const rawProjectRoot =
    typeof options.projectRoot === 'string' && options.projectRoot.trim()
      ? options.projectRoot
      : null;
  if (rawProjectRoot && rawProjectRoot.split('/').includes('..')) {
    conflict('Use a canonical launch directory');
  }
  const launchRoot = rawProjectRoot ? resolve(rawProjectRoot) : null;
  const allowPrivateNetwork = Boolean(options.allowPrivateNetwork);
  const host = resolveDaemonBindHost(options.host, allowPrivateNetwork);
  const requestedPort = options.port ?? 4173;
  const staticDir = options.staticDir ? resolve(options.staticDir) : null;
  const ssePollMs = Math.max(50, options.ssePollIntervalMs ?? 250);
  const chatTurnTimeoutSec = Math.max(1, options.chatTurnTimeoutSec ?? 120);
  const enableBrowserLocal = options.browserLocal ?? (staticDir !== null || !options.adminToken);

  const auth = new DaemonAuthManager({
    adminToken: options.adminToken,
    browserLocal: enableBrowserLocal,
    remoteMonitorTokens: options.remoteMonitorTokens,
    coordinatorToken: options.coordinatorToken,
    requireAuthForReads: options.requireAuthForReads,
  });

  const { resolved: resolvedDefault, providerRegistry } = resolveProviders(options, launchRoot);
  const { adapter, acpMode, acpDetail } = resolvedDefault;

  const serveStatic = (req: IncomingMessage, pathname: string, res: ServerResponse): void => {
    if (!staticDir) {
      sendJson(res, 404, { error: 'Headless mlstackd serves /api/* endpoints only' });
      return;
    }
    if (!existsSync(staticDir)) {
      sendJson(res, 503, {
        error: `Workbench frontend bundle not found at ${staticDir}. Run "npm run build" first.`,
      });
      return;
    }

    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidate = resolve(staticDir, normalize(rel));
    if (candidate !== staticDir && !candidate.startsWith(staticDir + sep)) {
      sendJson(res, 403, { error: 'Forbidden path' });
      return;
    }

    let filePath = candidate;
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      filePath = join(staticDir, 'index.html');
      if (!existsSync(filePath)) {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }
    }

    const ext = extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';

    if (filePath === join(staticDir, 'index.html')) {
      const html = readFileSync(filePath, 'utf8');
      // NEVER inject `desktop-admin` or `coordinator` tokens into static HTML;
      // only inject `browser-local` on direct loopback connections when Tailscale Serve is inactive.
      const allowInjectBrowserLocal =
        Boolean(auth.browserLocalToken) &&
        !tailscale.getStatus().running &&
        isLoopbackAddress(req.socket.remoteAddress) &&
        !hasReverseProxyHeaders(req) &&
        isLoopbackHostHeader(req);
      const injected = allowInjectBrowserLocal
        ? (() => {
            const metaTag = `<meta name="mlstack-session-token" content="${auth.browserLocalToken}" />`;
            return html.includes('</head>')
              ? html.replace('</head>', `  ${metaTag}\n  </head>`)
              : `${metaTag}\n${html}`;
          })()
        : html;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(injected);
      return;
    }

    const content = readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(content);
  };

  const history = new History(launchRoot ?? '', () => auth.allSecrets());
  const pairingGrants = new PairingGrantStore(history.db);
  const tailscale = new TailscaleServeManager({
    runner: options.tailscaleRunner,
    httpsPort: options.tailscaleHttpsPort,
  });
  let launchId: string | null = null;
  if (launchRoot !== null) {
    try {
      const launchProject = history.projects().find(p => p.root === launchRoot) ?? history.register(launchRoot);
      launchId = launchProject.id;
    } catch (error) {
      history.db.close();
      throw error;
    }
  }
  const getLaunchProject = (): Project | null =>
    launchId ? (history.projects().find(p => p.id === launchId) ?? null) : null;

  const contexts = new Map<string, ProjectRouteContext>();

  auth.onRemoteSessionsRevoked(() => {
    for (const ctx of contexts.values()) {
      for (const client of [...ctx.sseClients]) {
        if (client.role === 'remote-monitor') {
          if (client.close) {
            client.close();
          } else {
            ctx.sseClients.delete(client);
            try {
              client.res.end();
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
  });

  function jobs(p: Project, gpuOnly = false): boolean {
    if (!history.online(p)) return true;
    if (!existsSync(join(p.root, '.mlstack/ledger.db'))) return false;
    const store = new Store(p.root, { readOnly: true });
    try {
      return store
        .list<Job>('jobs')
        .some(j => (!['exited', 'failed', 'terminated'].includes(j.status) || alive(j.worker)) && (!gpuOnly || j.device_ids?.length !== 0));
    } finally {
      store.close();
    }
  }

  function createProjectContext(project: Project): ProjectRouteContext {
    const projectRoot = project.root;
    const autoMode = new AutoModeController();
    const delegatedTasks = new DelegatedTaskManager();
    const reviews = new Map<string, ApprovalBindingStore>();
    const editReviews = new ChatEditReviewBroker();
    const sseClients = new Set<SseClient>();
    const sseTimers = new Set<ReturnType<typeof setInterval>>();
    const activeChatTurns = new Map<string, ActiveChatTurn>();
    let cachedAgentConfig: DaemonAgentSessionConfig | null | undefined = undefined;

    const verify = () => {
      if (!history.online(project) || !history.projects().some(p => p.id === project.id && p.identity === project.identity)) {
        conflict('Project offline. Relink the checkout before continuing.');
      }
    };

    const canSchedule = () => {
      verify();
      return !history.projects().some(p => {
        if (p.id === project.id) return false;
        const other = contexts.get(p.id);
        return Boolean(other?.autoMode.ownsGpu()) || jobs(p, true);
      });
    };

    const broadcastSse: ProjectRouteContext['broadcastSse'] = (eventName, data, scope = {}) => {
      const frame = `event: ${eventName}\ndata: ${JSON.stringify({ project_id: project.id, source: 'auto_mode', ...data })}\n\n`;
      for (const client of sseClients) {
        if (scope.role !== undefined && client.role !== scope.role) continue;
        if (scope.tokenId !== undefined && client.tokenId !== scope.tokenId) continue;
        if (scope.interactive) {
          if (client.thread !== scope.thread) continue;
          if (scope.clientId !== undefined && client.clientId !== scope.clientId) continue;
        }
        if (scope.studyId !== undefined) {
          if (client.onboardingOnly) {
            if (scope.studyId !== null) continue;
          } else if (client.studyId !== null && client.studyId !== scope.studyId) {
            continue;
          }
        }
        try {
          client.res.write(frame);
        } catch {
          sseClients.delete(client);
        }
      }
    };

    const withReadStore = <T>(fn: (store: Store) => T): T => {
      verify();
      const store = new Store(projectRoot, { readOnly: true });
      try {
        return fn(store);
      } finally {
        store.close();
      }
    };

    const chatSnapshot = (fn: (store: Store) => void) => {
      verify();
      const file = join(projectRoot, '.mlstack/ledger.db');
      if (!existsSync(file)) return withReadStore(fn);
      const before = statSync(file, { bigint: true });
      const live = existsSync(file + '-wal');
      if (live && !existsSync(file + '-shm')) conflict('Ledger needs WAL recovery before chat');
      const store = new Store(projectRoot, { snapshot: !live, readOnly: true });
      try {
        fn(store);
        if (!live && (existsSync(file + '-wal') || statSync(file, { bigint: true }).ctimeNs !== before.ctimeNs)) {
          conflict('Ledger changed during chat snapshot');
        }
      } finally {
        store.close();
      }
    };

    const withWriteStore = <T>(fn: (store: Store) => T): T => {
      verify();
      const store = new Store(projectRoot);
      try {
        return fn(store);
      } finally {
        store.close();
      }
    };

    const withWriteStoreAsync = async <T>(fn: (store: Store) => Promise<T>): Promise<T> => {
      verify();
      const store = new Store(projectRoot);
      try {
        return await fn(store);
      } finally {
        store.close();
      }
    };

    return {
      project,
      projectRoot,
      history,
      auth,
      adapter,
      providerRegistry,
      resolveAdapterForProvider: (providerId?: string | null) => {
        const targetId = providerId && providerId.trim() ? providerId.trim() : providerRegistry.defaultProviderId();
        const entry = providerRegistry.resolveProvider(targetId);
        if (!entry) {
          return {
            providerId: targetId,
            adapter: null,
            statusCode: 400,
            error: `Unknown provider "${targetId}". MLStack will not silently substitute another provider.`,
          };
        }
        if (!entry.available || !entry.adapter) {
          return {
            providerId: entry.id,
            adapter: null,
            statusCode: 503,
            error: `${entry.label} is unavailable: ${entry.detail}${entry.action ? ` ${entry.action}` : ''} MLStack will not silently substitute another provider.`,
          };
        }
        return { providerId: entry.id, adapter: entry.adapter };
      },
      acpMode,
      acpDetail,
      autoMode,
      delegatedTasks,
      reviews,
      editReviews,
      sseClients,
      sseTimers,
      activeChatTurns,
      ssePollMs,
      approvalTtlMs: options.approvalTtlMs,
      chatTurnTimeoutSec,
      verify,
      canSchedule,
      memory: options.memory,
      withReadStore,
      chatSnapshot,
      withWriteStore,
      withWriteStoreAsync,
      broadcastSse,
      getCachedAgentConfig: () => cachedAgentConfig,
      setCachedAgentConfig: cfg => {
        cachedAgentConfig = cfg;
      },
      getApprovals: tabKey => {
        const existing = reviews.get(tabKey);
        if (existing) return existing;
        const created = new ApprovalBindingStore({ ttlMs: options.approvalTtlMs });
        reviews.set(tabKey, created);
        return created;
      },
      deleteApprovals: tabKey => {
        reviews.delete(tabKey);
      },
      hasActiveApprovals: (tabKey, store) => reviews.get(tabKey) === store,
      requireScope: (session, scope) => auth.requireScope(session, scope),
    };
  }

  const getOrCreateContext = (project: Project): ProjectRouteContext => {
    const existing = contexts.get(project.id);
    if (existing) return existing;
    const created = createProjectContext(project);
    contexts.set(project.id, created);
    return created;
  };

  let actualPort = requestedPort;
  let actualBaseUrl = `http://${host === '::1' ? '[::1]' : host}:${requestedPort}`;

  const daemonCtx: DaemonRouteContext = {
    acpMode,
    get launch() {
      return getLaunchProject();
    },
    history,
    auth,
    contexts,
    getOrCreateContext,
    jobs,
    folderPicker: options.folderPicker ?? pickLinuxFolderWithZenity,
    tailscale,
    pairingGrants,
    pairingTtlMs: options.pairingTtlMs,
    remoteSessionTtlMs: options.remoteSessionTtlMs,
    isLanReachable: () => allowPrivateNetwork && !isLoopbackAddress(host),
    getPort: () => actualPort,
    getBaseUrl: () => actualBaseUrl,
  };

  const dispatchApi = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    res.setHeader('X-MLStack-Auth-Version', String(auth.authVersion));

    const match = /^\/api\/projects(?:\/([^/]+)(\/.*)?)?$/.exec(url.pathname);
    const method = (req.method ?? 'GET').toUpperCase();

    // Single-use pairing code redemption authenticates via the code itself (not an existing session).
    if (url.pathname === '/api/remote/pair/redeem' && method === 'POST') {
      await handleRemoteRoutes(daemonCtx, req, res, url, null);
      return;
    }

    const streamAccessParam =
      match && method === 'GET' && match[2] === '/events/stream'
        ? url.searchParams.get('access')
        : null;

    const authResult = auth.authenticate(req, {
      expectedPort: actualPort,
      allowStreamAccessParam: streamAccessParam,
    });
    if (!authResult.ok) {
      sendJson(res, authResult.statusCode, { error: authResult.error });
      return;
    }
    const session = authResult.session;

    if (url.pathname.startsWith('/api/remote/')) {
      if (await handleRemoteRoutes(daemonCtx, req, res, url, session)) return;
    }

    // Daemon-level endpoints must remain available regardless of whether a launch project
    // was configured, went offline, or changed identity on disk.
    if (url.pathname === '/api/health' && method === 'GET') {
      if (auth.requireAuthForReads || session) {
        auth.requireScope(session, 'read');
      }
      sendJson(res, 200, {
        ok: true,
        project: getLaunchProject()?.root ?? null,
        acp_mode: acpMode,
        acp_detail: acpDetail,
        acp_available: adapter !== null,
        auth_version: auth.authVersion,
        storage_status: history.storageStatus,
        version: '2.0.0-rc.1',
      });
      return;
    }

    if (url.pathname === '/api/auth/session' && method === 'GET') {
      const verified = auth.requireScope(session, 'read');
      sendJson(res, 200, {
        auth_version: verified.authVersion,
        role: verified.role,
        scopes: [...verified.scopes],
        token_id: verified.tokenId,
      });
      return;
    }

    if (url.pathname === '/api/system/pick-folder') {
      await handleSystemPickFolderRoute(daemonCtx, req, res, session);
      return;
    }

    if (
      await handleGlobalProviderRoutes(
        {
          providerRegistry,
          acpMode,
          auth,
          cwd: getLaunchProject()?.root ?? process.cwd(),
          onDefaultConfigUpdated: cfg => {
            const launchProj = getLaunchProject();
            if (launchProj) contexts.get(launchProj.id)?.setCachedAgentConfig(cfg);
          },
        },
        req,
        res,
        url,
        session,
      )
    ) {
      return;
    }

    let targetProject = getLaunchProject();
    if (match) {
      const reg = await handleRegistryRoute(daemonCtx, req, res, url, match, session);
      if (reg.handled) return;
      targetProject = reg.project!;
      url.pathname = '/api' + (match[2] ?? '');
    }

    // Authenticate before resolving project-local routes, including with no launch project.
    if (!session && (auth.requireAuthForReads || (method !== 'GET' && method !== 'HEAD'))) {
      sendJson(res, 403, { error: 'Missing or invalid session token (X-MLStack-Token)' });
      return;
    }

    if (!targetProject) {
      conflict('No active launch project. Select or register a project under /api/projects.');
    }

    const ctx = getOrCreateContext(targetProject);
    const isScoped = Boolean(match);
    const tabKey = JSON.stringify([isScoped, req.headers['x-mlstack-client'] ?? '']);

    ctx.verify();

    if (isScoped && method === 'POST' && url.pathname === '/api/memory') {
      await handleMemoryRequest(ctx, req, res, session, options.memory);
      return;
    }
    if (await handleProjectRoutes(ctx, req, res, url, isScoped, tabKey, session)) return;
    if (await handleProviderRoutes(ctx, req, res, url, session)) return;
    if (await handleMcpRoutes(ctx, req, res, url, session)) return;
    if (await handleEventRoutes(ctx, req, res, url, isScoped, session)) return;
    if (await handleApprovalRoutes(ctx, req, res, url, tabKey, session)) return;
    if (await handleAutoModeRoutes(ctx, req, res, url, session)) return;
    if (await handleStudyRoutes(ctx, req, res, url, session)) return;
    if (await handleRunRoutes(ctx, req, res, url, session)) return;
    if (await handleChatRoutes(ctx, req, res, url, isScoped, session)) return;

    sendJson(res, 404, { error: `Unknown API route: ${method} ${url.pathname}` });
  };

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const tsHost = tailscale.getAllowedHost();
        const effectiveAllowedHosts = tsHost
          ? [...(options.allowedHosts ?? []), tsHost]
          : options.allowedHosts;
        if (
          !isAllowedHostHeader(req, {
            allowPrivateNetwork: allowPrivateNetwork || Boolean(tsHost),
            allowedHosts: effectiveAllowedHosts,
          })
        ) {
          sendJson(res, 403, { error: 'Forbidden Host header (localhost only)' });
          return;
        }
        const urlObj = new URL(req.url ?? '/', 'http://localhost');
        if (urlObj.pathname.startsWith('/api/')) {
          await dispatchApi(req, res, urlObj);
        } else if (urlObj.pathname === '/pair' && (req.method ?? 'GET').toUpperCase() === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(renderPairingLandingHtml());
        } else {
          serveStatic(req, urlObj.pathname, res);
        }
      } catch (error) {
        const statusCode =
          error && typeof error === 'object' && 'statusCode' in error && typeof (error as { statusCode: unknown }).statusCode === 'number'
            ? (error as { statusCode: number }).statusCode
            : 400;
        const msg = error instanceof Error ? error.message : String(error);
        const outcome =
          error && typeof error === 'object' && 'outcome' in error && typeof (error as { outcome: unknown }).outcome === 'string'
            ? (error as { outcome: string }).outcome
            : undefined;
        const reopenable =
          error && typeof error === 'object' && 'reopenable' in error && typeof (error as { reopenable: unknown }).reopenable === 'boolean'
            ? (error as { reopenable: boolean }).reopenable
            : undefined;
        if (!res.headersSent) {
          sendJson(res, statusCode, {
            error: msg,
            ...(error instanceof Error && 'reason_code' in error && typeof error.reason_code === 'string'
              ? { reason_code: error.reason_code } : {}),
            ...(outcome !== undefined ? { outcome } : {}),
            ...(reopenable !== undefined ? { reopenable } : {}),
          });
        } else {
          res.end();
        }
      }
    })();
  });

  server.on('connection', socket => {
    if (!acceptsPrivateNetworkConnection(socket.remoteAddress, { allowPrivateNetwork })) {
      socket.destroy();
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  }).catch(error => {
    history.db.close();
    throw error;
  });

  const addr = server.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
  const url = `http://${host === '::1' ? '[::1]' : host}:${actualPort}`;
  actualBaseUrl = url;
  const instanceId = randomUUID();
  const shouldPublishRuntime = options.publishRuntimeFile ?? Boolean(history.file);
  const runtimeFile =
    shouldPublishRuntime && history.file
      ? writeDaemonRuntimeMetadata({
          instance_id: instanceId,
          pid: process.pid,
          url,
          host,
          port: actualPort,
          auth_version: auth.authVersion,
          coordinator_token: auth.coordinatorToken,
          started_at: new Date().toISOString(),
          project_root: launchRoot,
          headless: staticDir === null,
        }) ?? undefined
      : undefined;

  const close = async () => {
    await tailscale.stop().catch(() => {});
    for (const ctx of contexts.values()) {
      for (const active of ctx.activeChatTurns.values()) active.controller.abort();
      ctx.activeChatTurns.clear();
      ctx.editReviews.cancelAll();
      await ctx.delegatedTasks.cancelAllAndWait();
      await ctx.autoMode.stopAll();
      for (const timer of ctx.sseTimers) clearInterval(timer);
      ctx.sseTimers.clear();
      for (const client of ctx.sseClients) {
        try {
          client.res.end();
        } catch { /* ignore */ }
      }
      ctx.sseClients.clear();
    }
    const closePromise = new Promise<void>((resolveClose, rejectClose) => {
      server.close(err => (err ? rejectClose(err) : resolveClose()));
    });
    server.closeAllConnections?.();
    await closePromise;
    if (runtimeFile) {
      removeDaemonRuntimeMetadata(instanceId);
    }
    history.db.close();
  };

  if (options.recoverStudyId) {
    try {
      const project = getLaunchProject();
      if (!project) throw new Error('Recovery requires a registered launch project');
      const context = getOrCreateContext(project);
      try {
        await recoverSupervisedStudy(context, options.recoverStudyId);
      } catch {
        // Keep inspection and human recovery available even when scheduling is blocked.
        context.autoMode.recordRecoveryBlocked(options.recoverStudyId);
      }
    } catch (error) {
      await close();
      throw error;
    }
  }
  return {
    server,
    host,
    port: actualPort,
    url,
    token: auth.primaryToken(),
    ...(auth.adminToken ? { adminToken: auth.adminToken } : {}),
    coordinatorToken: auth.coordinatorToken,
    authVersion: auth.authVersion,
    acpMode,
    acpDetail,
    headless: staticDir === null,
    storageWarning: history.warning,
    storageStatus: history.storageStatus,
    ...(runtimeFile ? { runtimeFile } : {}),
    issueRemoteMonitorToken: explicit => auth.issueRemoteMonitorToken(explicit),
    close,
  };
}

/**
 * Start `mlstackd` and wait until SIGINT/SIGTERM (unless `noWait` is true).
 */
export async function startDaemonServer(options: StartDaemonOptions): Promise<DaemonStartInfo> {
  const handle = await createDaemonServer(options);
  const resolvedProject =
    typeof options.projectRoot === 'string' && options.projectRoot.trim()
      ? resolve(options.projectRoot)
      : null;
  const info: DaemonStartInfo = {
    url: handle.url,
    host: handle.host,
    port: handle.port,
    project: resolvedProject,
    acp_mode: handle.acpMode,
    acp_detail: handle.acpDetail,
    headless: handle.headless,
  };

  options.onReady?.(info);

  if (options.noWait) {
    await handle.close();
    return info;
  }

  console.error(`MLStack ${handle.headless ? 'Daemon (mlstackd)' : 'Workbench'} listening at ${handle.url}`);
  console.error(`Project: ${resolvedProject ?? '(none — select or add a project in the Workbench)'}`);
  console.error(`Agent backend: ${handle.acpMode} (${handle.acpDetail})`);
  if (handle.storageWarning) console.error(handle.storageWarning);
  console.error('Press Ctrl+C to stop.');

  await new Promise<void>(resolveWait => {
    let shuttingDown = false;
    let lifelineStream: ReturnType<typeof createReadStream> | null = null;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      if (lifelineStream) {
        lifelineStream.removeAllListeners();
        lifelineStream.destroy();
        lifelineStream = null;
      }
      void handle.close().finally(resolveWait);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    if (typeof options.parentLifelineFd === 'number' && Number.isInteger(options.parentLifelineFd) && options.parentLifelineFd >= 3) {
      try {
        lifelineStream = createReadStream('', { fd: options.parentLifelineFd, autoClose: true });
        lifelineStream.on('data', () => { /* drain lifeline pipe */ });
        lifelineStream.once('end', shutdown);
        lifelineStream.once('close', shutdown);
        lifelineStream.once('error', shutdown);
      } catch {
        shutdown();
      }
    }
  });

  return info;
}
