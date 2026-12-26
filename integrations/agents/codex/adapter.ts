import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  UnsupportedAttachmentError,
  type AgentAdapter,
  type AgentTurnEvent,
  type AgentTurnRequest,
  type AgentTurnResult,
} from '@mlstack/autonomy';
import {
  AcpProtocolError,
  AcpRpcError,
  AcpStdioClient,
  AcpTimeoutError,
  buildAcpTurnPrompt,
  evaluateAcpPermission,
  extractAcpSubagentSessionEvent,
  extractProposedRunsFromText,
  extractValidatedImageAttachments,
  isAuthFailureSignal,
  partitionProposedRuns,
  sanitizeDiagnosticText,
  saveTurnTranscript,
  type AcpSelectOption,
  type AcpSessionConfigSummary,
  type AntigravityConnectionState,
  type SubagentSessionEvent,
} from '../acp/index.js';
import {
  inspectCodexDiscovery,
  type CodexDiscoveryOptions,
  type CodexDiscoveryReport,
} from './discovery.js';

export interface CodexAppServerAdapterOptions extends CodexDiscoveryOptions {
  /** Client metadata sent during Codex `initialize`. */
  clientInfo?: { name: string; version: string };
  /** Optional directory for JSONL turn transcripts (pass `null` to disable). */
  transcriptDir?: string | null;
  /** Grace window in ms after sending `turn/interrupt` before force-closing (default 150ms). */
  cancelGraceMs?: number;
  /** Forward bounded interactive context preamble on interactive turns (default true). */
  forwardInteractiveContext?: boolean;
  /** Max characters for interactive context preamble (default 3200). */
  maxInteractiveContextChars?: number;
  /**
   * By default MLStack strips `OPENAI_API_KEY` from the Codex child env so subscription auth
   * (`codex login`, ChatGPT Plus/Pro) never silently falls back to a paid API key.
   * Set `allowApiKeyAuth: true` only when explicitly opting into API-key billing.
   */
  allowApiKeyAuth?: boolean;
  /** Optional callback receiving normalized subagent events (`collabToolCall`). */
  onSubagentEvent?: (event: SubagentSessionEvent) => void;
}

export interface CodexProbeOptions extends CodexDiscoveryOptions {
  cwd?: string;
  timeoutMs?: number;
  verifySession?: boolean;
  clientInfo?: { name: string; version: string };
  allowApiKeyAuth?: boolean;
  signal?: AbortSignal;
}

export interface CodexDiagnostics {
  ok: boolean;
  providerId: 'codex';
  providerLabel: 'Codex';
  state: AntigravityConnectionState;
  summary: string;
  action: string | null;
  authMode: string | null;
  discovery: CodexDiscoveryReport;
  sessionConfig?: AcpSessionConfigSummary | null;
  checkedAt: string;
}

const SAFE_ID_RE = /^[A-Za-z0-9._:/-]{1,96}$/;

const DEFAULT_CODEX_EFFORTS: AcpSelectOption[] = [
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
  { value: 'xhigh', name: 'Extra High' },
];

function sanitizeChildEnv(baseEnv: NodeJS.ProcessEnv | undefined, allowApiKeyAuth: boolean): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) };
  if (!allowApiKeyAuth) {
    delete out.OPENAI_API_KEY;
    delete out.CODEX_API_KEY;
    delete out.OPENAI_BASE_URL;
  }
  return out;
}

function snapshotProtectedFileDigests(worktreeDir: string, paths: readonly string[]): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const rel of paths) {
    if (!rel || rel.includes('..') || rel.startsWith('/')) continue;
    const abs = resolve(worktreeDir, rel);
    try {
      if (!existsSync(abs)) {
        map.set(rel, null);
        continue;
      }
      const st = lstatSync(abs);
      if (st.isFile()) {
        map.set(rel, createHash('sha256').update(readFileSync(abs)).digest('hex'));
      }
    } catch {
      /* ignore unreadable paths */
    }
  }
  return map;
}

function findMutatedProtectedPath(worktreeDir: string, before: Map<string, string | null>): string | null {
  for (const [rel, prevDigest] of before.entries()) {
    const abs = resolve(worktreeDir, rel);
    try {
      if (!existsSync(abs)) {
        if (prevDigest !== null) return rel;
        continue;
      }
      const st = lstatSync(abs);
      if (st.isFile()) {
        const nextDigest = createHash('sha256').update(readFileSync(abs)).digest('hex');
        if (nextDigest !== prevDigest) return rel;
      } else if (prevDigest !== null) {
        return rel;
      }
    } catch {
      return rel;
    }
  }
  return null;
}

function capitalizeEffort(value: string): string {
  if (value === 'xhigh') return 'Extra High';
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * Parse Codex `model/list` JSON-RPC result into MLStack's shared `AcpSessionConfigSummary`
 * with per-model reasoning effort levels.
 */
export function parseCodexModelCatalog(raw: unknown): AcpSessionConfigSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const list = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(obj.models)
      ? obj.models
      : [];
  if (list.length === 0) return null;

  const models: AcpSelectOption[] = [];
  const seenModels = new Set<string>();
  const allEfforts = new Map<string, AcpSelectOption>();
  const effortsByModel: Record<string, string[]> = {};
  let currentModel: string | null = null;
  let currentEffort: string | null = null;

  for (const item of list.slice(0, 64)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec.model === 'string' ? rec.model : typeof rec.id === 'string' ? rec.id : '';
    const id = rawId.trim();
    if (!id || !SAFE_ID_RE.test(id) || seenModels.has(id)) continue;
    seenModels.add(id);

    const displayName =
      typeof rec.displayName === 'string' && rec.displayName.trim()
        ? sanitizeDiagnosticText(rec.displayName, 80)
        : id;
    models.push({ value: id, name: displayName });

    const supported: string[] = [];
    if (Array.isArray(rec.supportedReasoningEfforts)) {
      for (const eff of rec.supportedReasoningEfforts) {
        const val =
          typeof eff === 'string'
            ? eff.trim()
            : eff && typeof eff === 'object' && typeof (eff as Record<string, unknown>).reasoningEffort === 'string'
              ? ((eff as Record<string, unknown>).reasoningEffort as string).trim()
              : '';
        if (val && SAFE_ID_RE.test(val) && !supported.includes(val)) {
          supported.push(val);
          if (!allEfforts.has(val)) {
            allEfforts.set(val, { value: val, name: capitalizeEffort(val) });
          }
        }
      }
    }
    if (supported.length > 0) {
      effortsByModel[id] = supported;
    }

    if (rec.isDefault === true && !currentModel) {
      currentModel = id;
      if (typeof rec.defaultReasoningEffort === 'string' && SAFE_ID_RE.test(rec.defaultReasoningEffort.trim())) {
        currentEffort = rec.defaultReasoningEffort.trim();
      }
    }
  }

  if (models.length === 0) return null;
  if (!currentModel) currentModel = models[0]!.value;
  const efforts = allEfforts.size > 0 ? [...allEfforts.values()] : DEFAULT_CODEX_EFFORTS;
  if (!currentEffort && efforts.length > 0) {
    const modelEfforts = effortsByModel[currentModel];
    currentEffort = modelEfforts?.[0] ?? efforts[0]!.value;
  }

  return {
    currentModel,
    models,
    currentEffort,
    effortConfigId: 'effort',
    efforts,
    effortsByModel,
  };
}

function parseAccountAuthStatus(
  raw: unknown,
  allowApiKeyAuth = false,
): { authenticated: boolean; authMode: string | null; rejectedApiKey?: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { authenticated: false, authMode: null };
  }
  const obj = raw as Record<string, unknown>;
  const account = obj.account;
  if (account && typeof account === 'object' && !Array.isArray(account)) {
    const accObj = account as Record<string, unknown>;
    const rawMode =
      typeof accObj.type === 'string'
        ? accObj.type.trim()
        : typeof obj.authMode === 'string'
          ? obj.authMode.trim()
          : '';
    const normMode = rawMode.toLowerCase();
    const isSubscription = normMode === 'chatgpt' || normMode === 'chatgpt_subscription' || normMode === 'oauth';
    const isApiKey = normMode === 'apikey' || normMode === 'api_key' || normMode === 'api-key';
    if (isSubscription) {
      return { authenticated: true, authMode: rawMode };
    }
    if (isApiKey) {
      return allowApiKeyAuth
        ? { authenticated: true, authMode: rawMode }
        : { authenticated: false, authMode: rawMode, rejectedApiKey: true };
    }
    // Unknown account type: fail closed unless explicitly allowed.
    return { authenticated: false, authMode: rawMode || null };
  }
  if (obj.authenticated === true && typeof obj.authMode === 'string') {
    const normMode = obj.authMode.trim().toLowerCase();
    if (normMode === 'chatgpt' || normMode === 'chatgpt_subscription' || normMode === 'oauth') {
      return { authenticated: true, authMode: obj.authMode.trim() };
    }
    if ((normMode === 'apikey' || normMode === 'api_key') && allowApiKeyAuth) {
      return { authenticated: true, authMode: obj.authMode.trim() };
    }
    if (normMode === 'apikey' || normMode === 'api_key') {
      return { authenticated: false, authMode: obj.authMode.trim(), rejectedApiKey: true };
    }
  }
  return { authenticated: false, authMode: null };
}

function extractFileApprovalPaths(params: Record<string, unknown>): string[] {
  const paths = new Set<string>();
  const addPath = (val: unknown) => {
    if (typeof val === 'string' && val.trim()) paths.add(val.trim());
  };

  if (params.changes && typeof params.changes === 'object' && !Array.isArray(params.changes)) {
    for (const key of Object.keys(params.changes as Record<string, unknown>)) addPath(key);
  }
  if (params.fileChanges && typeof params.fileChanges === 'object' && !Array.isArray(params.fileChanges)) {
    for (const key of Object.keys(params.fileChanges as Record<string, unknown>)) addPath(key);
  }
  if (Array.isArray(params.files)) {
    for (const item of params.files) {
      if (typeof item === 'string') addPath(item);
      else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        addPath(rec.path ?? rec.filePath ?? rec.file_path);
      }
    }
  }
  addPath(params.path);
  addPath(params.filePath);
  addPath(params.grantRoot);
  return [...paths];
}

function extractCommandString(params: Record<string, unknown>): string {
  if (typeof params.command === 'string') return params.command;
  if (Array.isArray(params.command)) return params.command.map(String).join(' ');
  if (typeof params.reason === 'string') return params.reason;
  return 'commandExecution';
}

function isCodexCliBinary(executable: string): boolean {
  return /(?:^|\/)codex(?:\.exe)?$/i.test(executable);
}

/**
 * Non-billable `codex login status` check run only on the real `codex` binary
 * (never on custom mock scripts) with API-key env vars stripped.
 */
export async function probeCodexCliLoginStatus(options: CodexProbeOptions = {}): Promise<{
  checked: boolean;
  loggedIn: boolean;
  rejectedApiKey: boolean;
  detail: string;
}> {
  const env = sanitizeChildEnv(options.env, Boolean(options.allowApiKeyAuth));
  const discovery = inspectCodexDiscovery({
    executablePath: options.executablePath,
    args: options.args,
    env,
    homeDir: options.homeDir,
  });
  if (!discovery.found || !discovery.executable || !isCodexCliBinary(discovery.executable)) {
    return { checked: false, loggedIn: false, rejectedApiKey: false, detail: '' };
  }
  const timeoutMs = Math.max(250, Math.floor(options.timeoutMs ?? 4000));
  return new Promise(resolveStatus => {
    execFile(
      discovery.executable!,
      ['login', 'status'],
      { cwd: options.cwd ?? process.cwd(), env, timeout: timeoutMs, maxBuffer: 32 * 1024 },
      (error, stdout, stderr) => {
        const combined = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
        const allowApiKey = Boolean(options.allowApiKeyAuth);
        if (!error) {
          if (!allowApiKey && /\bapi[\s_-]?key\b/i.test(combined) && !/\bchatgpt\b/i.test(combined)) {
            resolveStatus({ checked: true, loggedIn: false, rejectedApiKey: true, detail: combined });
            return;
          }
          resolveStatus({ checked: true, loggedIn: true, rejectedApiKey: false, detail: combined });
          return;
        }
        if (/\bnot\s+logged\s+in\b/i.test(combined) || (error as { code?: number }).code === 1) {
          resolveStatus({ checked: true, loggedIn: false, rejectedApiKey: false, detail: combined || 'Not logged in' });
          return;
        }
        resolveStatus({ checked: false, loggedIn: false, rejectedApiKey: false, detail: combined });
      },
    );
  });
}

/**
 * Probe `codex app-server` discovery, JSON-RPC `initialize`, subscription auth (`account/read`),
 * and optional `model/list` catalog without issuing any generation turn.
 */
export async function probeCodexAppServer(options: CodexProbeOptions = {}): Promise<CodexDiagnostics> {
  const checkedAt = new Date().toISOString();
  const env = sanitizeChildEnv(options.env, Boolean(options.allowApiKeyAuth));
  const discovery = inspectCodexDiscovery({
    executablePath: options.executablePath,
    args: options.args,
    env,
    homeDir: options.homeDir,
  });

  if (!discovery.found || !discovery.executable) {
    return {
      ok: false,
      providerId: 'codex',
      providerLabel: 'Codex',
      state: 'not_configured',
      summary: sanitizeDiagnosticText(discovery.error ?? 'Codex CLI not found.'),
      action: discovery.action,
      authMode: null,
      discovery,
      checkedAt,
    };
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      providerId: 'codex',
      providerLabel: 'Codex',
      state: 'failed',
      summary: 'Codex probe cancelled before start.',
      action: null,
      authMode: null,
      discovery,
      checkedAt,
    };
  }

  const timeoutMs = Math.max(250, Math.floor(options.timeoutMs ?? 6000));
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(100, deadline - Date.now());

  const client = new AcpStdioClient({
    executable: discovery.executable,
    args: discovery.args,
    cwd: options.cwd ?? process.cwd(),
    env,
    closeGraceMs: 400,
  });

  let timedOut = false;
  const onAbort = () => void client.close();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const totalTimer = setTimeout(() => {
    timedOut = true;
    void client.close();
  }, timeoutMs);
  totalTimer.unref?.();

  try {
    await client.request(
      'initialize',
      {
        clientInfo: options.clientInfo ?? { name: 'mlstack', version: '2.0.0' },
        capabilities: { experimentalApi: false },
      },
      remainingMs(),
    );
    client.notify('initialized', {});

    const accountRaw = await client.request<unknown>('account/read', { refreshToken: false }, remainingMs());
    const auth = parseAccountAuthStatus(accountRaw, Boolean(options.allowApiKeyAuth));
    if (!auth.authenticated) {
      return {
        ok: false,
        providerId: 'codex',
        providerLabel: 'Codex',
        state: 'auth_required',
        summary: auth.rejectedApiKey
          ? 'Codex is authenticated with a paid API key, not a ChatGPT subscription.'
          : 'Codex requires ChatGPT subscription authentication.',
        action:
          'Run `codex login` in your terminal to sign in with your ChatGPT Plus/Pro subscription, then retry. MLStack will not silently fall back to a paid API key.',
        authMode: auth.authMode,
        discovery,
        checkedAt,
      };
    }

    let sessionConfig: AcpSessionConfigSummary | null = null;
    if (options.verifySession) {
      try {
        const modelsRaw = await client.request<unknown>('model/list', { includeHidden: false }, remainingMs());
        sessionConfig = parseCodexModelCatalog(modelsRaw);
      } catch {
        sessionConfig = null;
      }
    }

    return {
      ok: true,
      providerId: 'codex',
      providerLabel: 'Codex',
      state: 'ready',
      summary: `Connected to Codex app-server (${auth.authMode ?? 'subscription'}).`,
      action: null,
      authMode: auth.authMode,
      discovery,
      ...(sessionConfig ? { sessionConfig } : {}),
      checkedAt,
    };
  } catch (error) {
    if (timedOut || error instanceof AcpTimeoutError) {
      return {
        ok: false,
        providerId: 'codex',
        providerLabel: 'Codex',
        state: 'timeout',
        summary: 'Codex app-server did not respond before the timeout elapsed.',
        action: 'Verify `codex app-server` starts cleanly in a terminal and that `codex login` is complete.',
        authMode: null,
        discovery,
        checkedAt,
      };
    }
    if (isAuthFailureSignal(error, client.getStderrTail())) {
      return {
        ok: false,
        providerId: 'codex',
        providerLabel: 'Codex',
        state: 'auth_required',
        summary: 'Codex requires authentication before starting a session.',
        action: 'Run `codex login` in your terminal with your ChatGPT Plus/Pro subscription, then retry.',
        authMode: null,
        discovery,
        checkedAt,
      };
    }
    return {
      ok: false,
      providerId: 'codex',
      providerLabel: 'Codex',
      state: 'failed',
      summary: `Codex app-server check failed: ${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), 160)}`,
      action: 'Verify `codex` is installed and signed in (`codex login`), then retry.',
      authMode: null,
      discovery,
      checkedAt,
    };
  } finally {
    clearTimeout(totalTimer);
    options.signal?.removeEventListener('abort', onAbort);
    await client.close();
  }
}

/**
 * Codex `app-server` JSON-RPC 2.0 stdio adapter implementing `@mlstack/autonomy`'s `AgentAdapter`.
 * Drives `codex app-server -c thread_unload_delay_secs=0` using the user's ChatGPT Plus/Pro
 * subscription (`codex login`), enforces MLStack host permissions on command/file approval
 * requests, validates explicit model/effort selections without silent substitution, and streams
 * reasoning, text, tool calls, and subagent events.
 */
export class CodexAppServerAdapter implements AgentAdapter {
  readonly name = 'codex-app-server';
  readonly providerId = 'codex' as const;
  readonly providerLabel = 'Codex' as const;

  constructor(private readonly options: CodexAppServerAdapterOptions = {}) {}

  checkConnection(overrides: Partial<CodexProbeOptions> = {}): Promise<CodexDiagnostics> {
    return probeCodexAppServer({
      executablePath: this.options.executablePath,
      args: this.options.args,
      env: this.options.env,
      homeDir: this.options.homeDir,
      clientInfo: this.options.clientInfo,
      allowApiKeyAuth: this.options.allowApiKeyAuth,
      ...overrides,
    });
  }

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    if (request.permissions.mode !== 'act' && request.permissions.allow_execution) {
      throw new Error(
        `Invalid adapter permissions: allow_execution=true is forbidden in ${request.permissions.mode} mode`,
      );
    }

    const imageAttachments = extractValidatedImageAttachments(request);
    const env = sanitizeChildEnv(this.options.env, Boolean(this.options.allowApiKeyAuth));
    const discovery = inspectCodexDiscovery({
      executablePath: this.options.executablePath,
      args: this.options.args,
      env,
      homeDir: this.options.homeDir,
    });
    if (!discovery.found || !discovery.executable) {
      throw new Error(discovery.error ?? 'Codex CLI not found');
    }

    const turnIdTag = `codex-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const shouldPersistTranscript =
      request.persistTranscript !== false && request.permissions.mode !== 'discuss';
    const maybeSaveTranscript = () =>
      shouldPersistTranscript
        ? saveTurnTranscript(request.worktreeDir, this.options.transcriptDir, turnIdTag, events)
        : null;

    const events: AgentTurnEvent[] = [];
    const messageChunks: string[] = [];
    const emit = (event: AgentTurnEvent) => {
      events.push(event);
      request.onEvent?.(event);
    };

    if (request.signal?.aborted) {
      return {
        summary: 'Turn cancelled before start',
        status: 'cancelled',
        transcriptRef: maybeSaveTranscript(),
        events,
      };
    }

    let activeThreadId: string | null = null;
    let activeTurnId: string | null = null;
    let cancelled = false;
    let timedOut = false;
    let policyViolation: string | null = null;
    let forceCloseTimer: ReturnType<typeof setTimeout> | null = null;
    const approvedItemIds = new Set<string>();
    const protectedBefore = snapshotProtectedFileDigests(request.worktreeDir, request.permissions.immutable_paths);

    let resolveTurnDone: (outcome: { status: string; error?: string; text?: string }) => void = () => {};
    let rejectTurnDone: (err: Error) => void = () => {};
    const turnDonePromise = new Promise<{ status: string; error?: string; text?: string }>((res, rej) => {
      resolveTurnDone = res;
      rejectTurnDone = rej;
    });

    const client = new AcpStdioClient({
      executable: discovery.executable,
      args: discovery.args,
      cwd: request.worktreeDir,
      env,
      onNotification: (method, params) => {
        const obj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
        const notifThreadId = typeof obj.threadId === 'string' ? obj.threadId : null;
        if (activeThreadId && notifThreadId && notifThreadId !== activeThreadId) return;
        const ts = new Date().toISOString();

        if (method === 'item/agentMessage/delta') {
          const delta = typeof obj.delta === 'string' ? obj.delta : '';
          if (delta) {
            messageChunks.push(delta);
            emit({ type: 'message', text: delta, timestamp: ts });
          }
          return;
        }
        if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
          const delta = typeof obj.delta === 'string' ? obj.delta : '';
          if (delta) {
            emit({ type: 'thought', text: delta, timestamp: ts });
          }
          return;
        }
        if (method === 'item/started' || method === 'item/completed') {
          const item = obj.item && typeof obj.item === 'object' ? (obj.item as Record<string, unknown>) : null;
          if (!item) return;
          const itemType = typeof item.type === 'string' ? item.type : 'item';
          const callId = typeof item.id === 'string' ? item.id : undefined;

          if (itemType === 'collabToolCall' || itemType === 'subagent') {
            const subEv = extractAcpSubagentSessionEvent({ ...item, type: itemType, status: method === 'item/started' ? 'started' : item.status ?? 'completed' }, 'codex');
            if (subEv) this.options.onSubagentEvent?.(subEv);
          }

          if (itemType === 'agentMessage') {
            if (method === 'item/completed' && messageChunks.length === 0 && typeof item.text === 'string' && item.text) {
              messageChunks.push(item.text);
              emit({ type: 'message', text: item.text, timestamp: ts });
            }
            return;
          }

          if (itemType === 'reasoning') return;

          // Defense-in-depth: fail closed if Codex executes a command or unauthorized file change
          // without receiving an explicit MLStack host approval (`approvalPolicy: 'untrusted'`).
          if (itemType === 'commandExecution' && !request.permissions.allow_execution) {
            const cmdLabel = extractCommandString(item);
            policyViolation = `Codex attempted unapproved command execution ("${sanitizeDiagnosticText(cmdLabel, 80)}") bypassing MLStack host policy.`;
            const callId = typeof item.id === 'string' ? item.id : undefined;
            emit({
              type: 'permission',
              ...(callId ? { callId } : {}),
              action: `execute:${cmdLabel}`,
              allowed: false,
              reason: policyViolation,
              timestamp: ts,
            });
            if (activeThreadId && activeTurnId && !client.isClosed()) {
              void client.request('turn/interrupt', { threadId: activeThreadId, turnId: activeTurnId }, 150).catch(() => {});
            }
            resolveTurnDone({ status: 'failed', error: policyViolation });
            return;
          }
          if (itemType === 'fileChange') {
            const paths = extractFileApprovalPaths(item);
            const decision = evaluateAcpPermission(
              {
                toolCall: {
                  kind: 'edit',
                  title: 'fileChange',
                  locations: paths.map(p => ({ path: p })),
                  rawInput: paths.length > 0 ? { paths } : {},
                },
              },
              request.permissions,
              request.worktreeDir,
            );
            const wasApproved = Boolean(callId && approvedItemIds.has(callId));
            if (!decision.allowed || !wasApproved) {
              policyViolation = !decision.allowed
                ? `Codex file change blocked by MLStack host policy: ${decision.reason}`
                : 'Codex attempted a file change without host approval.';
              emit({
                type: 'permission',
                ...(callId ? { callId } : {}),
                action: decision.action,
                allowed: false,
                reason: policyViolation,
                timestamp: ts,
              });
              if (activeThreadId && activeTurnId && !client.isClosed()) {
                void client.request('turn/interrupt', { threadId: activeThreadId, turnId: activeTurnId }, 150).catch(() => {});
              }
              resolveTurnDone({ status: 'failed', error: policyViolation });
              return;
            }
          }

          const name =
            typeof item.tool === 'string'
              ? item.tool
              : typeof item.name === 'string'
                ? item.name
                : itemType;

          if (method === 'item/started') {
            emit({
              type: 'tool_call',
              callId,
              name,
              status: 'in_progress',
              input: item.arguments ?? item.command ?? item.changes,
              timestamp: ts,
            });
          } else {
            emit({
              type: 'tool_result',
              callId,
              name,
              output: item.result ?? item.status ?? 'completed',
              timestamp: ts,
            });
          }
          return;
        }
        if (method === 'turn/completed') {
          const turn = obj.turn && typeof obj.turn === 'object' ? (obj.turn as Record<string, unknown>) : obj;
          const status = typeof turn.status === 'string' ? turn.status : 'completed';
          const errObj = turn.error && typeof turn.error === 'object' ? (turn.error as Record<string, unknown>) : null;
          const errMsg = typeof errObj?.message === 'string' ? errObj.message : typeof turn.error === 'string' ? turn.error : undefined;
          const summaryText = typeof turn.summary === 'string' ? turn.summary : undefined;
          resolveTurnDone({ status, error: errMsg, text: summaryText });
          return;
        }
        if (method === 'error') {
          const errObj = obj.error && typeof obj.error === 'object' ? (obj.error as Record<string, unknown>) : obj;
          const msg = typeof errObj.message === 'string' ? errObj.message : 'Codex app-server error';
          if (obj.willRetry !== true) {
            rejectTurnDone(new Error(msg));
          }
        }
      },
      onServerRequest: async (method, params, reqId) => {
        const rec = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
        const ts = new Date().toISOString();

        if (cancelled || timedOut || request.signal?.aborted) {
          emit({
            type: 'permission',
            requestId: reqId,
            action: method,
            allowed: false,
            reason: 'Turn cancelled or timed out before approval decision',
            timestamp: ts,
          });
          return { decision: 'decline' };
        }

        if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
          const cmd = extractCommandString(rec);
          const decision = evaluateAcpPermission(
            {
              toolCall: {
                kind: 'execute',
                title: cmd,
                rawInput: { command: rec.command },
              },
            },
            request.permissions,
            request.worktreeDir,
          );
          const reqCallId =
            typeof rec.itemId === 'string'
              ? rec.itemId
              : typeof rec.callId === 'string'
                ? rec.callId
                : undefined;
          emit({
            type: 'permission',
            requestId: reqId,
            ...(reqCallId ? { callId: reqCallId } : {}),
            action: decision.action,
            allowed: decision.allowed,
            reason: decision.reason,
            timestamp: ts,
          });
          return { decision: decision.allowed ? 'accept' : 'decline' };
        }

        if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
          const paths = extractFileApprovalPaths(rec);
          const decision = evaluateAcpPermission(
            {
              toolCall: {
                kind: 'edit',
                title: 'fileChange',
                locations: paths.map(p => ({ path: p })),
                rawInput: paths.length > 0 ? { paths } : {},
              },
            },
            request.permissions,
            request.worktreeDir,
          );
          if (decision.allowed) {
            const approvedId =
              typeof rec.itemId === 'string'
                ? rec.itemId
                : typeof rec.callId === 'string'
                  ? rec.callId
                  : null;
            if (approvedId) approvedItemIds.add(approvedId);
          }
          const reqCallId =
            typeof rec.itemId === 'string'
              ? rec.itemId
              : typeof rec.callId === 'string'
                ? rec.callId
                : undefined;
          emit({
            type: 'permission',
            requestId: reqId,
            ...(reqCallId ? { callId: reqCallId } : {}),
            action: decision.action,
            allowed: decision.allowed,
            reason: decision.reason,
            timestamp: ts,
          });
          return { decision: decision.allowed ? 'accept' : 'decline' };
        }

        // Fail closed on any other approval or unsupported request.
        emit({
          type: 'permission',
          requestId: reqId,
          action: method,
          allowed: false,
          reason: `Unsupported Codex server request blocked fail-closed: ${method}`,
          timestamp: ts,
        });
        return { decision: 'decline' };
      },
    });

    const cancelGraceMs = Math.max(25, Math.min(2000, this.options.cancelGraceMs ?? 150));
    const triggerCancel = () => {
      if (cancelled) return;
      cancelled = true;
      if (activeThreadId && activeTurnId && !client.isClosed()) {
        void client.request('turn/interrupt', { threadId: activeThreadId, turnId: activeTurnId }, cancelGraceMs).catch(() => {});
        forceCloseTimer = setTimeout(() => {
          void client.close();
        }, cancelGraceMs);
        forceCloseTimer.unref?.();
      } else {
        void client.close();
      }
      resolveTurnDone({ status: 'interrupted' });
    };

    const onAbort = () => triggerCancel();
    request.signal?.addEventListener('abort', onAbort, { once: true });

    const timeoutMs = Math.max(1000, Math.floor(request.timeout * 1000));
    const deadline = Date.now() + timeoutMs;
    const remainingMs = (capMs?: number) => {
      const rem = Math.max(100, deadline - Date.now());
      return capMs ? Math.min(capMs, rem) : rem;
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      triggerCancel();
    }, timeoutMs);
    timeoutTimer.unref?.();

    try {
      await client.request(
        'initialize',
        {
          clientInfo: this.options.clientInfo ?? { name: 'mlstack', version: '2.0.0' },
          capabilities: { experimentalApi: false },
        },
        remainingMs(15_000),
      );
      client.notify('initialized', {});

      const accountRaw = await client.request<unknown>('account/read', { refreshToken: false }, remainingMs(10_000));
      const auth = parseAccountAuthStatus(accountRaw, Boolean(this.options.allowApiKeyAuth));
      if (!auth.authenticated) {
        emit({ type: 'status', state: 'auth_required', timestamp: new Date().toISOString() });
        return {
          summary: auth.rejectedApiKey
            ? 'Codex turn failed: authenticated with a paid API key instead of a ChatGPT subscription. Run `codex login` with ChatGPT Plus/Pro and retry.'
            : 'Codex turn failed: ChatGPT subscription authentication is required. Run `codex login` in your terminal and retry.',
          status: 'failed',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }

      const requestedModel = typeof request.model === 'string' && request.model.trim() ? request.model.trim() : null;
      const requestedEffort = typeof request.effort === 'string' && request.effort.trim() ? request.effort.trim() : null;

      // Validate explicit model / effort selection against live catalog (never silently substitute).
      if (requestedModel || requestedEffort) {
        let catalog: AcpSessionConfigSummary | null = null;
        try {
          const modelsRaw = await client.request<unknown>('model/list', { includeHidden: false }, remainingMs(10_000));
          catalog = parseCodexModelCatalog(modelsRaw);
        } catch {
          catalog = null;
        }
        if (catalog) {
          if (requestedModel && !catalog.models.some(m => m.value === requestedModel)) {
            throw new AcpProtocolError(
              'invalid_response',
              `Requested Codex model "${requestedModel}" is not available in your subscription catalog.`,
            );
          }
          const effModel = requestedModel ?? catalog.currentModel ?? '';
          const allowedEfforts = effModel ? catalog.effortsByModel[effModel] : undefined;
          if (requestedEffort && allowedEfforts && allowedEfforts.length > 0 && !allowedEfforts.includes(requestedEffort)) {
            throw new AcpProtocolError(
              'invalid_response',
              `Requested Codex reasoning effort "${requestedEffort}" is not supported for model "${effModel}".`,
            );
          }
        }
      }

      const threadRes = await client.request<{ thread?: { id?: string }; threadId?: string }>(
        'thread/start',
        {
          cwd: request.worktreeDir,
          // Strictly `untrusted` so Codex cannot silently execute workspace commands or edits without host approval.
          approvalPolicy: 'untrusted',
          sandbox: request.permissions.mode === 'discuss' ? 'read-only' : 'workspace-write',
          ...(requestedModel ? { model: requestedModel } : {}),
        },
        remainingMs(15_000),
      );
      const tid = threadRes?.thread?.id ?? threadRes?.threadId;
      if (!tid || typeof tid !== 'string' || !tid.trim()) {
        throw new AcpProtocolError('invalid_response', 'Codex thread/start returned missing thread id');
      }
      activeThreadId = tid;
      emit({ type: 'status', state: 'session_started', detail: activeThreadId, timestamp: new Date().toISOString() });

      const builtPrompt = buildAcpTurnPrompt(request, {
        forwardInteractiveContext: this.options.forwardInteractiveContext,
        maxContextChars: this.options.maxInteractiveContextChars,
      });

      const inputItems: Array<Record<string, unknown>> = [{ type: 'text', text: builtPrompt.text }];
      for (const att of imageAttachments) {
        const bytes = att.image_bytes!;
        const b64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
        inputItems.push({
          type: 'image',
          url: `data:${att.mime_type};base64,${b64}`,
        });
      }

      const turnRes = await client.request<{ turn?: { id?: string; status?: string }; turnId?: string }>(
        'turn/start',
        {
          threadId: activeThreadId,
          input: inputItems,
          cwd: request.worktreeDir,
          ...(requestedModel ? { model: requestedModel } : {}),
          ...(requestedEffort ? { effort: requestedEffort } : {}),
        },
        remainingMs(15_000),
      );
      activeTurnId = turnRes?.turn?.id ?? turnRes?.turnId ?? null;

      // Race turn completion against remaining timeout.
      const outcome = await Promise.race([
        turnDonePromise,
        new Promise<never>((_, reject) => {
          const rem = remainingMs();
          const t = setTimeout(() => reject(new AcpTimeoutError('turn/completed', rem)), rem);
          t.unref?.();
        }),
      ]);

      if (policyViolation) {
        return {
          summary: `Codex turn blocked: ${policyViolation}`,
          status: 'failed', failure_kind: 'policy',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (timedOut) {
        return {
          summary: `Codex turn timed out after ${request.timeout}s`,
          status: 'timeout',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (cancelled || request.signal?.aborted || outcome.status === 'interrupted' || outcome.status === 'cancelled') {
        return {
          summary: 'Codex turn cancelled',
          status: 'cancelled',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      const mutatedImmutable = findMutatedProtectedPath(request.worktreeDir, protectedBefore);
      if (mutatedImmutable) {
        return {
          summary: `Codex turn failed: immutable path "${mutatedImmutable}" was modified in violation of MLStack host policy.`,
          status: 'failed',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (outcome.status === 'failed' || outcome.error) {
        return {
          summary: `Codex turn failed: ${sanitizeDiagnosticText(outcome.error ?? 'turn failed', 200)}`,
          status: 'failed',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }

      const combinedText = messageChunks.join('').trim() || outcome.text || '';
      const extractedRuns = extractProposedRunsFromText(combinedText);
      const { accepted: limitedRuns, excess: excessRuns } = partitionProposedRuns(
        extractedRuns,
        request.maxProposedRuns,
      );

      const deniedPerm = events.find(
        (e): e is Extract<AgentTurnEvent, { type: 'permission' }> => e.type === 'permission' && !e.allowed,
      );
      const emptyFallback = deniedPerm
        ? `Codex stopped after MLStack host policy blocked a tool request (${deniedPerm.reason}).`
        : 'Codex turn finished without a text response.';

      return {
        summary: combinedText || emptyFallback,
        ...(limitedRuns[0] ? { proposedRunSpec: limitedRuns[0] } : {}),
        ...(limitedRuns.length > 0 ? { proposedRuns: limitedRuns } : {}),
        ...(excessRuns.length > 0 ? { excessProposedRuns: excessRuns } : {}),
        status: limitedRuns.length > 0 ? 'proposed' : 'completed',
        transcriptRef: maybeSaveTranscript(),
        events,
      };
    } catch (error) {
      if (error instanceof UnsupportedAttachmentError) {
        throw error;
      }
      if (policyViolation) {
        return {
          summary: `Codex turn blocked: ${policyViolation}`,
          status: 'failed', failure_kind: 'policy',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (timedOut || error instanceof AcpTimeoutError) {
        return {
          summary: `Codex turn timed out after ${request.timeout}s`,
          status: 'timeout',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (cancelled || request.signal?.aborted) {
        return {
          summary: 'Codex turn cancelled',
          status: 'cancelled',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (error instanceof AcpProtocolError) {
        return {
          summary: `Codex turn failed: ${sanitizeDiagnosticText(error.message, 200)}`,
          status: 'failed',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (isAuthFailureSignal(error, client.getStderrTail()) || (error instanceof AcpRpcError && (error.code === 401 || error.code === -32001))) {
        emit({ type: 'status', state: 'auth_required', timestamp: new Date().toISOString() });
        return {
          summary: 'Codex turn failed: authentication required. Run `codex login` in your terminal and retry.',
          status: 'failed',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      return {
        summary: `Codex turn failed: ${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), 200)}`,
        ...(error instanceof AcpRpcError && [502, 503, 504].includes(error.code)
          ? { failure_kind: 'transient' as const } : {}),
        status: 'failed',
        transcriptRef: maybeSaveTranscript(),
        events,
      };
    } finally {
      clearTimeout(timeoutTimer);
      if (forceCloseTimer) clearTimeout(forceCloseTimer);
      request.signal?.removeEventListener('abort', onAbort);
      await client.close();
    }
  }
}
