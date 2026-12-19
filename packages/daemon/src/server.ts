import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { alive, Store, type Job } from '@mlstack/engine';
import { workbenchBindAddress } from '@mlstack/cli';
import { ApprovalBindingStore } from './approvals.js';
import { DaemonAuthManager } from './auth.js';
import { AutoModeController } from './auto-mode-controller.js';
import { History, conflict, type Project } from './history.js';
import { sendJson } from './http-utils.js';
import { MockAntigravityAcpAdapter } from './mock-acp.js';
import { acceptsPrivateNetworkConnection, isAllowedHostHeader, isPrivateIpAddress } from './net.js';
import { handleApprovalRoutes } from './routes/approvals.js';
import { handleAutoModeRoutes } from './routes/auto-mode.js';
import { handleChatRoutes } from './routes/chat.js';
import type { ActiveChatTurn, DaemonRouteContext, ProjectRouteContext, SseClient } from './routes/context.js';
import { handleEventRoutes } from './routes/events.js';
import {
  handleProjectRoutes,
  handleRegistryRoute,
  handleSystemPickFolderRoute,
  pickLinuxFolderWithZenity,
} from './routes/projects.js';
import { handleRunRoutes } from './routes/runs.js';
import { handleStudyRoutes } from './routes/studies.js';
import { removeDaemonRuntimeMetadata, writeDaemonRuntimeMetadata } from './runtime-file.js';
import type {
  DaemonAdapterResolver,
  DaemonAgentSessionConfig,
  DaemonServerHandle,
  DaemonServerOptions,
  DaemonStartInfo,
  ResolvedDaemonAdapter,
  StartDaemonOptions,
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

/**
 * Register a default agent adapter resolver (e.g. Antigravity ACP discovery)
 * without coupling `@mlstack/daemon` directly to `integrations/`.
 */
export function registerDaemonAdapterResolver(resolver: DaemonAdapterResolver | null): void {
  registeredDefaultAdapterResolver = resolver;
}

function resolveAdapter(options: DaemonServerOptions, launchRoot: string | null): ResolvedDaemonAdapter {
  if (options.adapter) {
    return {
      adapter: options.adapter,
      acpMode: options.mockAcp ? 'mock' : 'antigravity',
      acpDetail: `Custom adapter (${options.adapter.name})`,
    };
  }
  if (options.mockAcp) {
    return {
      adapter: new MockAntigravityAcpAdapter({ delayMs: 75 }),
      acpMode: 'mock',
      acpDetail: 'Offline mock ACP mode (--mock-acp)',
    };
  }
  const resolver = options.resolveDefaultAdapter ?? registeredDefaultAdapterResolver;
  if (resolver) {
    return resolver({ projectRoot: launchRoot, mockAcp: options.mockAcp });
  }
  return {
    adapter: null,
    acpMode: 'antigravity',
    acpDetail: 'No ACP adapter resolver registered. Launch with --mock-acp or register an adapter.',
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

  const { adapter, acpMode, acpDetail } = resolveAdapter(options, launchRoot);

  const serveStatic = (pathname: string, res: ServerResponse): void => {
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
      // NEVER inject `desktop-admin` or `coordinator` tokens into static HTML; only `browser-local`.
      const injected = auth.browserLocalToken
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
    const reviews = new Map<string, ApprovalBindingStore>();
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
      acpMode,
      acpDetail,
      autoMode,
      reviews,
      sseClients,
      sseTimers,
      activeChatTurns,
      ssePollMs,
      approvalTtlMs: options.approvalTtlMs,
      chatTurnTimeoutSec,
      verify,
      canSchedule,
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

  const daemonCtx: DaemonRouteContext = {
    get launch() {
      return getLaunchProject();
    },
    history,
    auth,
    contexts,
    getOrCreateContext,
    jobs,
    folderPicker: options.folderPicker ?? pickLinuxFolderWithZenity,
  };

  let actualPort = requestedPort;

  const dispatchApi = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    res.setHeader('X-MLStack-Auth-Version', String(auth.authVersion));

    const match = /^\/api\/projects(?:\/([^/]+)(\/.*)?)?$/.exec(url.pathname);
    const method = (req.method ?? 'GET').toUpperCase();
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
        version: '1.2.0',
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

    if (await handleProjectRoutes(ctx, req, res, url, isScoped, tabKey, session)) return;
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
        if (!isAllowedHostHeader(req, { allowPrivateNetwork, allowedHosts: options.allowedHosts })) {
          sendJson(res, 403, { error: 'Forbidden Host header (localhost only)' });
          return;
        }
        const urlObj = new URL(req.url ?? '/', 'http://localhost');
        if (urlObj.pathname.startsWith('/api/')) {
          await dispatchApi(req, res, urlObj);
        } else {
          serveStatic(urlObj.pathname, res);
        }
      } catch (error) {
        const statusCode =
          error && typeof error === 'object' && 'statusCode' in error && typeof (error as { statusCode: unknown }).statusCode === 'number'
            ? (error as { statusCode: number }).statusCode
            : 400;
        const msg = error instanceof Error ? error.message : String(error);
        if (!res.headersSent) {
          sendJson(res, statusCode, { error: msg });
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
    for (const ctx of contexts.values()) {
      for (const active of ctx.activeChatTurns.values()) active.controller.abort();
      ctx.activeChatTurns.clear();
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
    const shutdown = () => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      void handle.close().finally(resolveWait);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

  return info;
}
