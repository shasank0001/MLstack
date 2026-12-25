import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Store } from '@mlstack/engine';
import { resolveMlctlExtensions } from '../extensions.js';
import {
  EXTERNAL_MCP_INSTRUCTIONS,
  parseMcpUiMode,
  type McpJsonRpcRequest,
  type McpJsonRpcResponse,
  type McpUiMode,
} from './catalog.js';
import { dispatchMcpRequest } from './dispatch.js';
import type { McpHost } from './host.js';
import { resolveExternalProjectRoot, validateCanonicalDirectoryRoot } from './project.js';

export interface StdioMcpServerOptions {
  pinnedProjects?: readonly string[];
  accessMode?: 'read' | 'write';
  uiMode?: McpUiMode;
  mlctlEntrypoint?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errOutput?: NodeJS.WritableStream;
}

/**
 * Resolve the absolute path to `dist/mlctl.js` so `human_approval.argv` works
 * reliably regardless of the host agent's PATH or shell nvm setup.
 */
export function resolveMlctlEntrypoint(explicit?: string): string {
  if (explicit && existsSync(explicit)) {
    return realpathSync(explicit);
  }
  const arg1 = process.argv[1];
  if (arg1 && /(?:^|\/)mlctl\.js$/.test(arg1) && existsSync(arg1)) {
    return realpathSync(arg1);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../../../../dist/mlctl.js'),
    resolve(here, '../../../../../dist/mlctl.js'),
    resolve(process.cwd(), 'dist/mlctl.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return realpathSync(candidate);
  }
  return join(process.cwd(), 'dist/mlctl.js');
}

function parseClientRootsPayload(result: unknown): string[] {
  if (!result || typeof result !== 'object') return [];
  const rawRoots = (result as { roots?: unknown }).roots;
  if (!Array.isArray(rawRoots)) return [];
  const valid: string[] = [];
  for (const entry of rawRoots) {
    if (!entry || typeof entry !== 'object') continue;
    const uri = (entry as { uri?: unknown }).uri;
    if (typeof uri !== 'string' || !uri.startsWith('file://')) continue;
    try {
      const fsPath = fileURLToPath(uri);
      const canonical = validateCanonicalDirectoryRoot(fsPath, 'client_root');
      valid.push(canonical);
    } catch {
      /* Ignore invalid/unowned/symlinked client roots. */
    }
  }
  return [...new Set(valid)];
}

/**
 * Run MLStack's standalone stdio MCP server (`mlctl mcp [--project <root>]...`).
 * Redirects `console.*` to stderr so stdout carries strictly valid JSON-RPC frames.
 */
export async function runStdioMcpServer(options: StdioMcpServerOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errOutput = options.errOutput ?? process.stderr;

  const pinnedRoots = (options.pinnedProjects ?? []).map(p =>
    validateCanonicalDirectoryRoot(resolve(p), '--project'),
  );
  const accessMode: 'read' | 'write' = options.accessMode === 'read' ? 'read' : 'write';
  const uiMode: McpUiMode = parseMcpUiMode(options.uiMode ?? process.env.MLSTACK_MCP_UI);
  const mlctlEntrypoint = resolveMlctlEntrypoint(options.mlctlEntrypoint);

  const origConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    debug: console.debug,
  };
  const writeErr = (...args: unknown[]) => {
    const line = args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    errOutput.write(`${line}\n`);
  };
  console.log = writeErr;
  console.info = writeErr;
  console.warn = writeErr;
  console.debug = writeErr;

  let clientSupportsRoots = false;
  let clientRoots: string[] = [];
  let clientRootsFailed = false;
  let rootsDirty = false;
  let rootsGeneration = 0;
  let rootsRefreshInFlight: Promise<void> | null = null;
  let serverReqSeq = 0;
  const pendingClientResponses = new Map<string, (resp: { result?: unknown; error?: unknown }) => void>();

  const writeFrame = (frame: unknown) => {
    output.write(`${JSON.stringify(frame)}\n`);
  };

  async function refreshClientRootsOnce(): Promise<void> {
    if (!clientSupportsRoots || pinnedRoots.length > 0) return;
    const targetGen = rootsGeneration;
    const reqId = `mlstack-roots-${++serverReqSeq}`;
    const response = await new Promise<{ result?: unknown; error?: unknown } | null>(resolveResp => {
      const timer = setTimeout(() => {
        pendingClientResponses.delete(reqId);
        resolveResp(null);
      }, 1500);
      timer.unref();
      pendingClientResponses.set(reqId, msg => {
        clearTimeout(timer);
        resolveResp(msg);
      });
      writeFrame({ jsonrpc: '2.0', id: reqId, method: 'roots/list', params: {} });
    });
    if (response && !response.error) {
      if (targetGen === rootsGeneration) {
        clientRoots = parseClientRootsPayload(response.result);
        clientRootsFailed = false;
        rootsDirty = false;
      }
    } else {
      // Fail closed on timeout or RPC error and keep rootsDirty=true so later calls can recover.
      clientRoots = [];
      clientRootsFailed = true;
      rootsDirty = true;
    }
  }

  async function ensureClientRootsFresh(): Promise<void> {
    if (!clientSupportsRoots || pinnedRoots.length > 0) return;
    while (rootsDirty) {
      if (!rootsRefreshInFlight) {
        rootsRefreshInFlight = refreshClientRootsOnce().finally(() => {
          rootsRefreshInFlight = null;
        });
      }
      await rootsRefreshInFlight;
      if (clientRootsFailed) break;
    }
  }

  const host: McpHost = {
    transport: 'stdio',
    accessMode,
    uiMode,
    requireProjectRoot: true,
    instructions:
      accessMode === 'read'
        ? `${EXTERNAL_MCP_INSTRUCTIONS}\nRead-only MCP profile (--access read): write, proposal, study control, and cancellation tools are disabled.`
        : EXTERNAL_MCP_INSTRUCTIONS,
    mlctlEntrypoint,
    checkScope: scope => {
      if (accessMode === 'read' && scope === 'write') {
        throw new Error(
          'MCP server is running in read-only mode (--access read): write, proposal, control, and cancellation tools are disabled.',
        );
      }
    },
    resolveProject: async (args, opts) => {
      await ensureClientRootsFresh();
      return resolveExternalProjectRoot(
        args.project_root,
        {
          pinnedRoots,
          clientRoots,
          enforceClientRoots: clientSupportsRoots,
          clientRootsFailed,
        },
        opts,
      );
    },
    withReadStore: (projectRoot, fn) => {
      const store = new Store(projectRoot, { readOnly: true });
      try {
        return fn(store);
      } finally {
        store.close();
      }
    },
    withWriteStore: (projectRoot, fn) => {
      if (accessMode === 'read') {
        throw new Error(
          'MCP server is running in read-only mode (--access read): write store access is disabled.',
        );
      }
      const store = new Store(projectRoot);
      try {
        return fn(store);
      } finally {
        store.close();
      }
    },
    getAutoModeStatus: async (projectRoot, studyId) => {
      const ext = resolveMlctlExtensions();
      if (!ext.queryDaemonAutoModeStatus) return null;
      return ext.queryDaemonAutoModeStatus({ projectRoot, studyId });
    },
    stopAutoMode: async (projectRoot, studyId, reason) => {
      const ext = resolveMlctlExtensions();
      if (!ext.stopDaemonAutoMode) return null;
      return ext.stopDaemonAutoMode({ projectRoot, studyId, reason });
    },
    probeDaemonHealth: async () => {
      const ext = resolveMlctlExtensions();
      if (!ext.probeDaemonHealth) return null;
      return ext.probeDaemonHealth();
    },
    get projectMemory() {
      return resolveMlctlExtensions().projectMemory;
    },
  };

  const rl = createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();

  const handleLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      const errResp: McpJsonRpcResponse = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' },
      };
      writeFrame(errResp);
      return;
    }

    // Handle client responses to server-initiated requests (e.g., roots/list) immediately.
    if (
      typeof parsed.method !== 'string' &&
      ('result' in parsed || 'error' in parsed) &&
      (typeof parsed.id === 'string' || typeof parsed.id === 'number')
    ) {
      const key = String(parsed.id);
      const resolver = pendingClientResponses.get(key);
      if (resolver) {
        pendingClientResponses.delete(key);
        resolver({ result: parsed.result, error: parsed.error });
      }
      return;
    }

    const req = parsed as McpJsonRpcRequest;
    if (req.method === 'initialize') {
      const params =
        req.params && typeof req.params === 'object' ? (req.params as Record<string, unknown>) : {};
      const caps =
        params.capabilities && typeof params.capabilities === 'object'
          ? (params.capabilities as Record<string, unknown>)
          : {};
      if (caps.roots !== undefined) {
        clientSupportsRoots = true;
        rootsGeneration += 1;
        rootsDirty = true;
      }
    } else if (req.method === 'notifications/roots/list_changed') {
      rootsGeneration += 1;
      rootsDirty = true;
      return;
    }

    const response = await dispatchMcpRequest(host, req);
    if (response !== null) {
      writeFrame(response);
    }
  };

  try {
    await new Promise<void>(resolveDone => {
      rl.on('line', line => {
        const p = handleLine(line).catch(err => {
          writeErr('[mlstack-mcp] unhandled line error:', err instanceof Error ? err.message : String(err));
        });
        inFlight.add(p);
        void p.finally(() => inFlight.delete(p));
      });
      rl.once('close', () => {
        void Promise.allSettled([...inFlight]).then(() => resolveDone());
      });
    });
  } finally {
    rl.close();
    console.log = origConsole.log;
    console.info = origConsole.info;
    console.warn = origConsole.warn;
    console.debug = origConsole.debug;
  }
}
