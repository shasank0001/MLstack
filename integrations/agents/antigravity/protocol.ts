import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';

export const SUPPORTED_ACP_PROTOCOL_VERSION = 1 as const;

/**
 * Default client capabilities advertised by MLStack during ACP `initialize`.
 * Fail-closed: only advertise capabilities actually implemented by `onServerRequest`.
 */
export const DEFAULT_ACP_CLIENT_CAPABILITIES = {
  fs: {
    readTextFile: false,
    writeTextFile: false,
  },
  terminal: false,
} as const;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface AcpAuthMethodInfo {
  id: string;
  name: string | null;
}

export interface AcpSelectOption {
  value: string;
  name: string;
}

export interface AcpSessionConfigSummary {
  currentModel: string | null;
  models: AcpSelectOption[];
  currentEffort: string | null;
  effortConfigId: string;
  efforts: AcpSelectOption[];
  effortsByModel: Record<string, string[]>;
}

const SAFE_CONFIG_ID_RE = /^[A-Za-z0-9._:/-]{1,80}$/;

function parseSelectOptions(raw: unknown): AcpSelectOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpSelectOption[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, 64)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const value = typeof rec.value === 'string' ? rec.value.trim() : '';
    if (!value || !SAFE_CONFIG_ID_RE.test(value) || seen.has(value)) continue;
    seen.add(value);
    const name = cleanShortString(rec.name, 80) ?? value;
    out.push({ value, name });
  }
  return out;
}

/**
 * Parse model and reasoning/thinking effort options from an ACP `session/new` or
 * `session/set_config_option` result. Returns null if neither models nor efforts are advertised.
 */
export function parseAcpSessionConfig(raw: unknown): AcpSessionConfigSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const configOptions = Array.isArray(obj.configOptions) ? obj.configOptions : [];

  let currentModel: string | null = null;
  let models: AcpSelectOption[] = [];
  let currentEffort: string | null = null;
  let effortConfigId = 'thought_level';
  let efforts: AcpSelectOption[] = [];

  for (const item of configOptions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const category = typeof rec.category === 'string' ? rec.category.trim() : '';
    if (id === 'model' || category === 'model') {
      models = parseSelectOptions(rec.options);
      const cur = typeof rec.currentValue === 'string' ? rec.currentValue.trim() : '';
      if (cur && SAFE_CONFIG_ID_RE.test(cur)) currentModel = cur;
    } else if (id === 'thought_level' || id === 'effort' || category === 'thought_level' || category === 'effort') {
      if (id && SAFE_CONFIG_ID_RE.test(id)) effortConfigId = id;
      efforts = parseSelectOptions(rec.options);
      const cur = typeof rec.currentValue === 'string' ? rec.currentValue.trim() : '';
      if (cur && SAFE_CONFIG_ID_RE.test(cur)) currentEffort = cur;
    }
  }

  // Derive per-model allowed effort levels (and fallback model list) from `models.availableModels` when present.
  const effortsByModel: Record<string, string[]> = {};
  const rawModelsBlock =
    obj.models && typeof obj.models === 'object' && !Array.isArray(obj.models)
      ? (obj.models as Record<string, unknown>)
      : null;
  const availableModels = Array.isArray(rawModelsBlock?.availableModels) ? rawModelsBlock.availableModels : [];

  if (models.length === 0 && availableModels.length > 0) {
    const seen = new Set<string>();
    for (const entry of availableModels.slice(0, 64)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const rawId =
        typeof rec.modelId === 'string'
          ? rec.modelId.trim()
          : typeof rec.id === 'string'
            ? rec.id.trim()
            : '';
      if (!rawId || !SAFE_CONFIG_ID_RE.test(rawId) || seen.has(rawId)) continue;
      seen.add(rawId);
      const name = cleanShortString(rec.name ?? rec.displayName, 80) ?? rawId;
      models.push({ value: rawId, name });
    }
    if (!currentModel && rawModelsBlock) {
      const curRaw =
        typeof rawModelsBlock.currentModelId === 'string'
          ? rawModelsBlock.currentModelId.trim()
          : typeof rawModelsBlock.currentModel === 'string'
            ? rawModelsBlock.currentModel.trim()
            : '';
      if (curRaw && SAFE_CONFIG_ID_RE.test(curRaw)) currentModel = curRaw;
    }
  }

  if (models.length > 0 && efforts.length > 0 && availableModels.length > 0) {
    const effortValues = efforts.map(e => e.value);
    const availableIds = new Set<string>();
    for (const entry of availableModels) {
      if (!entry || typeof entry !== 'object') continue;
      const mid = (entry as Record<string, unknown>).modelId;
      if (typeof mid === 'string' && SAFE_CONFIG_ID_RE.test(mid.trim())) availableIds.add(mid.trim());
    }
    for (const m of models) {
      const matched = effortValues.filter(ev => availableIds.has(`${m.value}-${ev}`));
      if (matched.length > 0) {
        effortsByModel[m.value] = matched;
      } else if (availableIds.has(m.value)) {
        effortsByModel[m.value] = [];
      }
    }
  }

  if (models.length === 0 && efforts.length === 0) return null;
  return { currentModel, models, currentEffort, effortConfigId, efforts, effortsByModel };
}

export interface AcpAgentCapabilitiesSummary {
  loadSession: boolean;
  promptCapabilities: {
    image: boolean;
    audio: boolean;
    embeddedContext: boolean;
  };
  mcpCapabilities: {
    http: boolean;
    sse: boolean;
  };
}

export interface ValidatedAcpInitializeResult {
  protocolVersion: number;
  agentInfo: { name: string | null; version: string | null } | null;
  capabilities: AcpAgentCapabilitiesSummary;
  authMethods: AcpAuthMethodInfo[];
  authRequired: boolean;
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly rpcMessage: string;
  readonly hasData: boolean;

  constructor(code: number, rpcMessage: string, hasData = false) {
    super(`ACP RPC error (${code}): ${rpcMessage}`);
    this.name = 'AcpRpcError';
    this.code = code;
    this.rpcMessage = rpcMessage;
    this.hasData = hasData;
  }
}

export class AcpTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`ACP request "${method}" timed out after ${timeoutMs}ms`);
    this.name = 'AcpTimeoutError';
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

export class AcpProtocolError extends Error {
  readonly code: 'protocol_mismatch' | 'invalid_response';
  readonly receivedVersion: unknown;

  constructor(code: 'protocol_mismatch' | 'invalid_response', message: string, receivedVersion?: unknown) {
    super(message);
    this.name = 'AcpProtocolError';
    this.code = code;
    this.receivedVersion = receivedVersion;
  }
}

export class AcpTransportClosedError extends Error {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderrTail: string[];

  constructor(
    message: string,
    exitCode: number | null = null,
    signal: NodeJS.Signals | null = null,
    stderrTail: string[] = [],
  ) {
    super(message);
    this.name = 'AcpTransportClosedError';
    this.exitCode = exitCode;
    this.signal = signal;
    this.stderrTail = [...stderrTail];
  }
}

function cleanShortString(value: unknown, maxLen = 80): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\x00-\x1F\x7F]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

/**
 * Strictly validate an ACP `initialize` response against MLStack's supported protocol version
 * and normalize agent info, capabilities, and advertised auth methods.
 */
export function validateAcpInitializeResult(raw: unknown): ValidatedAcpInitializeResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AcpProtocolError('invalid_response', 'ACP initialize returned a non-object result');
  }
  const obj = raw as Record<string, unknown>;
  const protoVersion = obj.protocolVersion;
  if (typeof protoVersion !== 'number' || !Number.isInteger(protoVersion) || protoVersion < 1) {
    throw new AcpProtocolError(
      'protocol_mismatch',
      `ACP initialize returned invalid protocolVersion: ${String(protoVersion)}`,
      protoVersion,
    );
  }
  if (protoVersion !== SUPPORTED_ACP_PROTOCOL_VERSION) {
    throw new AcpProtocolError(
      'protocol_mismatch',
      `ACP protocolVersion mismatch: server returned ${protoVersion}, expected ${SUPPORTED_ACP_PROTOCOL_VERSION}`,
      protoVersion,
    );
  }

  let agentInfo: { name: string | null; version: string | null } | null = null;
  if (obj.agentInfo && typeof obj.agentInfo === 'object' && !Array.isArray(obj.agentInfo)) {
    const info = obj.agentInfo as Record<string, unknown>;
    const name = cleanShortString(info.name, 80);
    const version = cleanShortString(info.version, 40);
    if (name !== null || version !== null) {
      agentInfo = { name, version };
    }
  }

  const rawCaps =
    obj.agentCapabilities && typeof obj.agentCapabilities === 'object' && !Array.isArray(obj.agentCapabilities)
      ? (obj.agentCapabilities as Record<string, unknown>)
      : {};
  const rawPromptCaps =
    rawCaps.promptCapabilities &&
    typeof rawCaps.promptCapabilities === 'object' &&
    !Array.isArray(rawCaps.promptCapabilities)
      ? (rawCaps.promptCapabilities as Record<string, unknown>)
      : {};
  const rawMcpCaps =
    rawCaps.mcpCapabilities &&
    typeof rawCaps.mcpCapabilities === 'object' &&
    !Array.isArray(rawCaps.mcpCapabilities)
      ? (rawCaps.mcpCapabilities as Record<string, unknown>)
      : {};

  const capabilities: AcpAgentCapabilitiesSummary = {
    loadSession: rawCaps.loadSession === true,
    promptCapabilities: {
      image: rawPromptCaps.image === true,
      audio: rawPromptCaps.audio === true,
      embeddedContext: rawPromptCaps.embeddedContext === true,
    },
    mcpCapabilities: {
      http: rawMcpCaps.http === true,
      sse: rawMcpCaps.sse === true,
    },
  };

  const authMethods: AcpAuthMethodInfo[] = [];
  if (Array.isArray(obj.authMethods)) {
    for (const item of obj.authMethods.slice(0, 16)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const rawId = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!rawId || !/^[A-Za-z0-9._:/-]{1,64}$/.test(rawId)) continue;
      authMethods.push({
        id: rawId,
        name: cleanShortString(rec.name, 64),
      });
    }
  }

  const authRequired = obj.authRequired === true || obj.authenticated === false;

  return {
    protocolVersion: protoVersion,
    agentInfo,
    capabilities,
    authMethods,
    authRequired,
  };
}

export interface AcpStdioClientOptions {
  executable: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Grace window in ms between SIGTERM and SIGKILL during `close()` (default 1200ms). */
  closeGraceMs?: number;
  onNotification?: (method: string, params: unknown) => void;
  onServerRequest?: (method: string, params: unknown, id: number | string) => Promise<unknown>;
  onStderr?: (line: string) => void;
}

const MAX_STDERR_LINES = 50;
const MAX_STDERR_LINE_CHARS = 500;

/**
 * Minimal newline-delimited JSON-RPC 2.0 over stdio client for the Agent Client Protocol (ACP).
 * Zero external runtime dependencies (Node.js built-ins only).
 */
export class AcpStdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly stdoutRl: ReadlineInterface;
  private readonly stderrRl: ReadlineInterface;
  private nextId = 1;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private readonly pending = new Map<
    number | string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }
  >();
  private readonly stderrLines: string[] = [];

  constructor(private readonly options: AcpStdioClientOptions) {
    this.child = spawn(options.executable, options.args ?? [], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Guard against uncaught EPIPE when writing to an exiting subprocess.
    this.child.stdin.on('error', () => {
      /* Handled via child exit / pending request rejection. */
    });

    this.stdoutRl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.stderrRl = createInterface({ input: this.child.stderr, crlfDelay: Infinity });

    this.stdoutRl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.handleLine(trimmed);
    });

    this.stderrRl.on('line', line => {
      const bounded =
        line.length > MAX_STDERR_LINE_CHARS ? `${line.slice(0, MAX_STDERR_LINE_CHARS)}...` : line;
      this.stderrLines.push(bounded);
      if (this.stderrLines.length > MAX_STDERR_LINES) this.stderrLines.shift();
      this.options.onStderr?.(bounded);
    });

    this.child.once('error', err => {
      this.closed = true;
      this.rejectAll(new Error(`ACP process error: ${err.message}`));
    });

    this.child.once('exit', (code, signal) => {
      this.closed = true;
      const tail = this.stderrLines.slice(-5).join(' | ');
      this.rejectAll(
        new AcpTransportClosedError(
          `ACP subprocess exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `: ${tail}` : ''}`,
          code,
          signal,
          this.stderrLines.slice(-10),
        ),
      );
    });
  }

  getStderrTail(): string[] {
    return [...this.stderrLines];
  }

  isClosed(): boolean {
    return this.closed;
  }

  private rejectAll(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  private writeMessage(msg: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse): void {
    if (this.closed || this.child.stdin.destroyed || !this.child.stdin.writable) {
      throw new AcpTransportClosedError('ACP client transport is closed', this.child.exitCode, this.child.signalCode, this.stderrLines.slice(-10));
    }
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private handleLine(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const parsed = raw as Record<string, unknown>;

    const hasId = typeof parsed.id === 'number' || typeof parsed.id === 'string';
    const hasMethod = typeof parsed.method === 'string';

    // Response to a client -> agent request
    if (hasId && !hasMethod) {
      const id = parsed.id as number | string;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      if (parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)) {
        const errObj = parsed.error as { code?: unknown; message?: unknown; data?: unknown };
        const code = typeof errObj.code === 'number' ? errObj.code : -1;
        const message = typeof errObj.message === 'string' ? errObj.message : 'unknown error';
        entry.reject(new AcpRpcError(code, message, errObj.data !== undefined));
      } else {
        entry.resolve(parsed.result);
      }
      return;
    }

    // Server -> client request (e.g. session/request_permission)
    if (hasId && hasMethod) {
      const id = parsed.id as number | string;
      const method = parsed.method as string;
      void (async () => {
        try {
          if (!this.options.onServerRequest) {
            if (!this.closed) {
              this.writeMessage({
                jsonrpc: '2.0',
                id,
                error: { code: -32601, message: `Unsupported client method: ${method}` },
              });
            }
            return;
          }
          const result = await this.options.onServerRequest(method, parsed.params, id);
          if (!this.closed) {
            this.writeMessage({ jsonrpc: '2.0', id, result });
          }
        } catch (error) {
          if (!this.closed) {
            try {
              this.writeMessage({
                jsonrpc: '2.0',
                id,
                error: {
                  code: -32000,
                  message: error instanceof Error ? error.message : String(error),
                },
              });
            } catch {
              /* Ignore failure on closing transport. */
            }
          }
        }
      })();
      return;
    }

    // Notification (e.g. session/update)
    if (!hasId && hasMethod) {
      this.options.onNotification?.(parsed.method as string, parsed.params);
    }
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new AcpTransportClosedError('ACP client is closed', this.child.exitCode, this.child.signalCode, this.stderrLines.slice(-10)),
      );
    }
    const id = this.nextId++;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              rejectPromise(new AcpTimeoutError(method, timeoutMs));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, {
        resolve: value => resolvePromise(value as T),
        reject: rejectPromise,
        timer,
      });
      try {
        this.writeMessage({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): boolean {
    if (this.closed) return false;
    try {
      this.writeMessage({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
      return true;
    } catch {
      /* Ignore notification failure on closing pipe. */
      return false;
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.rejectAll(
      new AcpTransportClosedError('ACP client closed', this.child.exitCode, this.child.signalCode, this.stderrLines.slice(-10)),
    );
    this.stdoutRl.close();
    this.stderrRl.close();
    try {
      this.child.stdin.end();
    } catch {
      /* Ignore. */
    }
    // The detached ACP leader can exit while helpers still hold its pipes or
    // ignore SIGTERM. Keep the deadline until the entire owned group exits.
    const pgid = this.child.pid;
    const signalGroup = (signal: NodeJS.Signals | 0): boolean => {
      if (!pgid) return false;
      try {
        process.kill(-pgid, signal);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
        throw error;
      }
    };
    const graceMs = Math.max(50, this.options.closeGraceMs ?? 1200);
    this.closePromise = (async () => {
      if (!signalGroup('SIGTERM')) return;
      const deadline = performance.now() + graceMs;
      while (signalGroup(0)) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          signalGroup('SIGKILL');
          break;
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(20, remaining)));
      }
    })();
    return this.closePromise;
  }
}
