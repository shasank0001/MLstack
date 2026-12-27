import { randomUUID } from 'node:crypto';
import {
  UnsupportedAttachmentError,
  type AgentAdapter,
  type AgentTurnEvent,
  type AgentTurnRequest,
  type AgentTurnResult,
  type ProposedRunSpecInput,
} from '@mlstack/autonomy';
import { buildAcpTurnPrompt } from '../antigravity/context.js';
import {
  classifyAcpFailure,
  sanitizeDiagnosticText,
  type AntigravityConnectionState,
  type AntigravityDiagnosticCode,
} from '../antigravity/diagnostics.js';
import {
  evaluateAcpPermission,
  pickPermissionOptionId,
  type AcpPermissionDecision,
  type AcpPermissionRequestParams,
} from '../antigravity/permissions.js';
import {
  AcpProtocolError,
  AcpRpcError,
  AcpStdioClient,
  AcpTimeoutError,
  DEFAULT_ACP_CLIENT_CAPABILITIES,
  SUPPORTED_ACP_PROTOCOL_VERSION,
  parseAcpSessionConfig,
  validateAcpInitializeResult,
  type AcpAgentCapabilitiesSummary,
  type AcpAuthMethodInfo,
  type AcpSessionConfigSummary,
} from '../antigravity/protocol.js';
import {
  discoverAcpProviderBinary,
  type AcpBinaryDiscoveryOptions,
  type AcpBinaryDiscoveryResult,
  type AcpMcpServerConfig,
  type AcpProviderSpec,
} from './presets.js';
import {
  extractValidatedImageAttachments,
  isProposedRunSpec,
  partitionProposedRuns,
  ProposalEnvelopeError,
  resolveProposalEnvelope,
  saveTurnTranscript,
} from './proposals.js';
import { extractAcpSubagentSessionEvent, type SubagentSessionEvent } from './subagent.js';

export interface GenericAcpAdapterOptions extends AcpBinaryDiscoveryOptions {
  /** Provider specification `{ id, label, command, args, env, ... }`. */
  provider: AcpProviderSpec;
  /** Client metadata sent during ACP `initialize`. */
  clientInfo?: { name: string; version: string };
  /** Optional transcript directory (pass `null` to disable disk transcripts). */
  transcriptDir?: string | null;
  /** Grace window in ms after sending `session/cancel` before force-closing subprocess (default 75ms). */
  cancelGraceMs?: number;
  /** Forward bounded interactive context on interactive turns (default true). */
  forwardInteractiveContext?: boolean;
  /** Max characters for interactive context preamble (default 3200). */
  maxInteractiveContextChars?: number;
  /** Optional MCP servers forwarded in ACP `session/new` (merged with `provider.mcpServers`). */
  mcpServers?: readonly AcpMcpServerConfig[];
  /** Optional hook to further restrict (never widen) permission decisions. */
  onPermissionRequest?: (
    params: AcpPermissionRequestParams,
    hostDecision: AcpPermissionDecision,
  ) => Promise<boolean> | boolean;
  /** Optional callback receiving normalized subagent session events extracted from ACP updates. */
  onSubagentEvent?: (event: SubagentSessionEvent) => void;
}

export interface GenericAcpProbeOptions extends AcpBinaryDiscoveryOptions {
  cwd?: string;
  timeoutMs?: number;
  clientInfo?: { name: string; version: string };
  verifySession?: boolean;
  mcpServers?: readonly AcpMcpServerConfig[];
  signal?: AbortSignal;
}

export interface GenericAcpDiagnostics {
  ok: boolean;
  providerId: string;
  providerLabel: string;
  state: AntigravityConnectionState;
  code: AntigravityDiagnosticCode;
  summary: string;
  action: string | null;
  discovery: AcpBinaryDiscoveryResult;
  initialization: {
    attempted: boolean;
    succeeded: boolean;
    protocolVersion: number | null;
    supportedProtocolVersion: number;
    agentInfo: { name: string | null; version: string | null } | null;
    capabilities: AcpAgentCapabilitiesSummary | null;
    authMethods: AcpAuthMethodInfo[];
    authRequired: boolean;
  };
  sessionConfig?: AcpSessionConfigSummary | null;
  checkedAt: string;
}

type AcpPromptContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

function extractTextFromContent(content: unknown, fallbackText: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (block && typeof block === 'object') {
        const rec = block as Record<string, unknown>;
        if ((rec.type === undefined || rec.type === 'text') && typeof rec.text === 'string') {
          parts.push(rec.text);
        }
      }
    }
    if (parts.length > 0) return parts.join('');
  } else if (content && typeof content === 'object') {
    const rec = content as Record<string, unknown>;
    if ((rec.type === undefined || rec.type === 'text') && typeof rec.text === 'string') {
      return rec.text;
    }
  }
  return typeof fallbackText === 'string' ? fallbackText : '';
}

function parseSessionUpdate(
  params: unknown,
  activeSessionId: string | null,
  toolCallNames: Map<string, string>,
): AgentTurnEvent | null {
  if (!params || typeof params !== 'object') return null;
  const obj = params as Record<string, unknown>;
  if (!activeSessionId || (obj.sessionId ?? obj.sid) !== activeSessionId) {
    return null;
  }
  const update = (obj.update && typeof obj.update === 'object' ? obj.update : obj) as Record<string, unknown>;
  const ts = new Date().toISOString();
  const kind = String(update.sessionUpdate ?? update.type ?? '');

  if (kind === 'agent_thought_chunk' || kind === 'thought') {
    const text = extractTextFromContent(update.content, update.text);
    if (text) return { type: 'thought', text, timestamp: ts };
  }
  if (kind === 'agent_message_chunk' || kind === 'message') {
    const text = extractTextFromContent(update.content, update.text);
    if (text) return { type: 'message', text, timestamp: ts };
  }
  if (kind === 'tool_call') {
    const callId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
    const name = String(update.title ?? update.name ?? update.kind ?? 'tool');
    if (callId) toolCallNames.set(callId, name);
    return {
      type: 'tool_call',
      callId,
      name,
      status: typeof update.status === 'string' ? update.status : 'in_progress',
      input: update.rawInput,
      timestamp: ts,
    };
  }
  if (kind === 'tool_call_update' || kind === 'tool_result') {
    const callId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
    const explicitTitle = typeof update.title === 'string' ? update.title : undefined;
    const resolvedName = explicitTitle ?? (callId ? toolCallNames.get(callId) : undefined);
    if (callId && explicitTitle) toolCallNames.set(callId, explicitTitle);
    const status = typeof update.status === 'string' ? update.status : undefined;
    const hasOutput = update.rawOutput !== undefined || update.content !== undefined;

    if (kind === 'tool_call_update' && (status === 'pending' || status === 'in_progress') && !hasOutput) {
      return {
        type: 'tool_call',
        callId,
        name: resolvedName ?? 'tool',
        status,
        input: update.rawInput,
        timestamp: ts,
      };
    }

    return {
      type: 'tool_result',
      callId,
      name: resolvedName,
      output: update.rawOutput ?? update.content ?? status,
      timestamp: ts,
    };
  }
  if (kind === 'plan') {
    const count = Array.isArray(update.entries) ? update.entries.length : 0;
    return {
      type: 'status',
      state: 'plan_updated',
      detail: count > 0 ? `${count} plan item(s)` : undefined,
      timestamp: ts,
    };
  }
  if (kind === 'current_mode_update') {
    return { type: 'status', state: 'agent_mode_notice', timestamp: ts };
  }
  if (typeof update.state === 'string' || typeof update.message === 'string') {
    return {
      type: 'status',
      state: typeof update.state === 'string' ? update.state : 'update',
      detail: typeof update.message === 'string' ? update.message : undefined,
      timestamp: ts,
    };
  }
  return null;
}

function buildAcpMcpServersPayload(
  servers: readonly AcpMcpServerConfig[] | undefined,
  capabilities: AcpAgentCapabilitiesSummary,
): Array<Record<string, unknown>> {
  if (!servers || servers.length === 0) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const s of servers) {
    if (s.transport === 'http' && s.url) {
      if (!capabilities.mcpCapabilities.http) continue;
      out.push({ type: 'http', name: s.name, url: s.url, headers: s.headers ?? [] });
    } else if (s.transport === 'sse' && s.url) {
      if (!capabilities.mcpCapabilities.sse) continue;
      out.push({ type: 'sse', name: s.name, url: s.url, headers: s.headers ?? [] });
    } else if (s.command) {
      out.push({ name: s.name, command: s.command, args: s.args ?? [], env: s.env ?? [] });
    }
  }
  return out;
}

function mergeEnv(baseEnv: NodeJS.ProcessEnv | undefined, extraEnv: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  return { ...(baseEnv ?? process.env), ...(extraEnv ?? {}) };
}

function formatProviderSummary(providerLabel: string, raw: string): string {
  return raw.replace(/Antigravity ACP/g, `${providerLabel} ACP`);
}

/**
 * Probe any stdio ACP CLI (`initialize` + optional `session/new`) without sending a generation prompt.
 */
export async function probeGenericAcp(
  provider: AcpProviderSpec,
  options: GenericAcpProbeOptions = {},
): Promise<GenericAcpDiagnostics> {
  const checkedAt = new Date().toISOString();
  const env = mergeEnv(options.env, provider.env);
  const discovery = discoverAcpProviderBinary(provider, {
    executablePath: options.executablePath,
    args: options.args,
    env,
    homeDir: options.homeDir,
  });

  const emptyInit = {
    attempted: false,
    succeeded: false,
    protocolVersion: null,
    supportedProtocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
    agentInfo: null,
    capabilities: null,
    authMethods: [] as AcpAuthMethodInfo[],
    authRequired: false,
  };

  if (!discovery.found || !discovery.executable) {
    return {
      ok: false,
      providerId: provider.id,
      providerLabel: provider.label,
      state: 'not_configured',
      code: discovery.code === 'ok' ? 'not_installed' : discovery.code,
      summary: sanitizeDiagnosticText(discovery.error ?? `${provider.label} ACP binary not found.`),
      action: discovery.action,
      discovery,
      initialization: emptyInit,
      checkedAt,
    };
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      providerId: provider.id,
      providerLabel: provider.label,
      state: 'failed',
      code: 'cancelled',
      summary: `${provider.label} ACP probe cancelled before start.`,
      action: null,
      discovery,
      initialization: emptyInit,
      checkedAt,
    };
  }

  const timeoutMs = Math.max(250, Math.floor(options.timeoutMs ?? 5000));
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
  let cancelled = false;
  let initResult: ReturnType<typeof validateAcpInitializeResult> | null = null;

  const onAbort = () => {
    cancelled = true;
    void client.close();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const totalTimer = setTimeout(() => {
    timedOut = true;
    void client.close();
  }, timeoutMs);
  totalTimer.unref?.();

  try {
    const rawInit = await client.request(
      'initialize',
      {
        protocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
        clientCapabilities: DEFAULT_ACP_CLIENT_CAPABILITIES,
        clientInfo: options.clientInfo ?? { name: 'mlstack', version: '2.0.0' },
      },
      remainingMs(),
    );

    initResult = validateAcpInitializeResult(rawInit);

    if (initResult.authRequired) {
      return {
        ok: false,
        providerId: provider.id,
        providerLabel: provider.label,
        state: 'auth_required',
        code: 'auth_required',
        summary: `${provider.label} ACP initialized (v${initResult.protocolVersion}) but requires authentication.`,
        action: provider.signInHint ?? `Sign in to ${provider.label} in your terminal, then retry.`,
        discovery,
        initialization: {
          attempted: true,
          succeeded: true,
          protocolVersion: initResult.protocolVersion,
          supportedProtocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
          agentInfo: initResult.agentInfo,
          capabilities: initResult.capabilities,
          authMethods: initResult.authMethods,
          authRequired: true,
        },
        checkedAt,
      };
    }

    let sessionConfig: AcpSessionConfigSummary | null = null;
    if (options.verifySession) {
      const mcpServers = buildAcpMcpServersPayload(
        options.mcpServers ?? provider.mcpServers,
        initResult.capabilities,
      );
      const sessionRes = await client.request<{ sessionId?: unknown }>(
        'session/new',
        {
          cwd: options.cwd ?? process.cwd(),
          mcpServers,
        },
        remainingMs(),
      );
      if (!sessionRes || typeof sessionRes.sessionId !== 'string' || !sessionRes.sessionId.trim()) {
        throw new AcpProtocolError('invalid_response', 'ACP session/new returned missing sessionId');
      }
      sessionConfig = parseAcpSessionConfig(sessionRes);
    }

    const agentLabel = initResult.agentInfo?.name
      ? `${initResult.agentInfo.name}${initResult.agentInfo.version ? ` ${initResult.agentInfo.version}` : ''}`
      : `${provider.label} ACP`;

    return {
      ok: true,
      providerId: provider.id,
      providerLabel: provider.label,
      state: 'ready',
      code: 'ok',
      summary: `Connected to ${agentLabel} (ACP v${initResult.protocolVersion}).`,
      action: null,
      discovery,
      initialization: {
        attempted: true,
        succeeded: true,
        protocolVersion: initResult.protocolVersion,
        supportedProtocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
        agentInfo: initResult.agentInfo,
        capabilities: initResult.capabilities,
        authMethods: initResult.authMethods,
        authRequired: false,
      },
      ...(sessionConfig ? { sessionConfig } : {}),
      checkedAt,
    };
  } catch (error) {
    const failure = classifyAcpFailure(error, {
      stderrTail: client.getStderrTail(),
      authMethods: initResult?.authMethods,
      timedOut,
      cancelled: cancelled || Boolean(options.signal?.aborted),
    });

    return {
      ok: false,
      providerId: provider.id,
      providerLabel: provider.label,
      state: failure.state,
      code: failure.code,
      summary: formatProviderSummary(provider.label, failure.summary),
      action:
        failure.authRequired && provider.signInHint
          ? provider.signInHint
          : failure.action
            ? formatProviderSummary(provider.label, failure.action)
            : null,
      discovery,
      initialization: {
        attempted: true,
        succeeded: initResult !== null,
        protocolVersion: initResult?.protocolVersion ?? null,
        supportedProtocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
        agentInfo: initResult?.agentInfo ?? null,
        capabilities: initResult?.capabilities ?? null,
        authMethods: initResult?.authMethods ?? [],
        authRequired: failure.authRequired || Boolean(initResult?.authRequired),
      },
      checkedAt,
    };
  } finally {
    clearTimeout(totalTimer);
    options.signal?.removeEventListener('abort', onAbort);
    await client.close();
  }
}

/**
 * Generic stdio ACP adapter implementing `@mlstack/autonomy`'s `AgentAdapter`.
 * Supports Antigravity (`agy acp`), Mistral Vibe (`vibe-acp`), Gemini CLI (`gemini --experimental-acp`),
 * and any custom ACP Registry agent (`npx`/`uvx`/binary) with identical fail-closed MLStack host
 * permission enforcement, per-model effort discovery, and MCP server forwarding.
 */
export class GenericAcpAdapter implements AgentAdapter {
  readonly name: string;
  readonly providerId: string;
  readonly providerLabel: string;

  constructor(private readonly options: GenericAcpAdapterOptions) {
    this.providerId = options.provider.id;
    this.providerLabel = options.provider.label;
    this.name = `${options.provider.id}-acp`;
  }

  checkConnection(overrides: Partial<GenericAcpProbeOptions> = {}): Promise<GenericAcpDiagnostics> {
    return probeGenericAcp(this.options.provider, {
      executablePath: this.options.executablePath,
      args: this.options.args,
      env: this.options.env,
      homeDir: this.options.homeDir,
      clientInfo: this.options.clientInfo,
      mcpServers: this.options.mcpServers,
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
    const env = mergeEnv(this.options.env, this.options.provider.env);
    const bin = discoverAcpProviderBinary(this.options.provider, {
      executablePath: this.options.executablePath,
      args: this.options.args,
      env,
      homeDir: this.options.homeDir,
    });
    if (!bin.found || !bin.executable) {
      throw new Error(bin.error ?? `${this.providerLabel} ACP binary not found`);
    }

    const turnId = `acp-${this.providerId}-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const shouldPersistTranscript =
      request.persistTranscript !== false && request.permissions.mode !== 'discuss';
    const maybeSaveTranscript = () =>
      shouldPersistTranscript
        ? saveTurnTranscript(request.worktreeDir, this.options.transcriptDir, turnId, events)
        : null;

    const events: AgentTurnEvent[] = [];
    const messageChunks: string[] = [];
    const toolCallNames = new Map<string, string>();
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

    let sessionId: string | null = null;
    let cancelled = false;
    let timedOut = false;
    let forceCloseTimer: ReturnType<typeof setTimeout> | null = null;
    let initAuthMethods: AcpAuthMethodInfo[] = [];

    const client = new AcpStdioClient({
      executable: bin.executable,
      args: bin.args,
      cwd: request.worktreeDir,
      env,
      onNotification: (method, params) => {
        if (method !== 'session/update') return;
        const subagentEv = extractAcpSubagentSessionEvent(params, 'acp');
        if (subagentEv) this.options.onSubagentEvent?.(subagentEv);
        const ev = parseSessionUpdate(params, sessionId, toolCallNames);
        if (!ev) return;
        if (ev.type === 'message') messageChunks.push(ev.text);
        emit(ev);
      },
      onServerRequest: async (method, params, reqId) => {
        if (method !== 'session/request_permission') {
          throw new Error(`Unsupported ACP client request: ${method}`);
        }
        const permParams = (params ?? {}) as AcpPermissionRequestParams;
        if (!sessionId || permParams.sessionId !== sessionId) return { outcome: { outcome: 'cancelled' } };
        if (cancelled || timedOut || request.signal?.aborted) {
          const action = `${permParams.toolCall?.kind ?? 'tool'}:${permParams.toolCall?.title ?? 'unknown'}`;
          emit({
            type: 'permission',
            requestId: reqId,
            ...(permParams.toolCall?.toolCallId ? { callId: permParams.toolCall.toolCallId } : {}),
            action,
            allowed: false,
            reason: 'Turn was cancelled or timed out before permission decision',
            timestamp: new Date().toISOString(),
          });
          return { outcome: { outcome: 'cancelled' } };
        }

        const hostDecision = evaluateAcpPermission(permParams, request.permissions, request.worktreeDir);
        let allowed = hostDecision.allowed;
        let reason = hostDecision.reason;
        if (allowed && this.options.onPermissionRequest) {
          const hookAllowed = await this.options.onPermissionRequest(permParams, hostDecision);
          if (!hookAllowed) {
            allowed = false;
            reason = 'Denied by custom onPermissionRequest hook';
          }
        }
        if (allowed && (cancelled || timedOut || request.signal?.aborted)) {
          allowed = false;
          reason = 'Turn was cancelled or timed out while awaiting permission decision';
        }
        if (allowed && this.options.onPermissionRequest) {
          const current = evaluateAcpPermission(permParams, request.permissions, request.worktreeDir);
          if (!current.allowed || current.optionId !== hostDecision.optionId) {
            allowed = false;
            reason = 'Permission context changed during review';
          }
        }
        if (allowed && request.permissions.mode !== 'act' && request.permissions.allow_execution) {
          allowed = false;
          reason = 'Host permission invariant violated';
        }

        emit({
          type: 'permission',
          requestId: reqId,
          ...(permParams.toolCall?.toolCallId ? { callId: permParams.toolCall.toolCallId } : {}),
          action: hostDecision.action,
          allowed,
          reason,
          timestamp: new Date().toISOString(),
        });

        const selectedId = allowed
          ? hostDecision.optionId
          : (hostDecision.allowed ? pickPermissionOptionId(permParams.options, false) : hostDecision.optionId);

        if (selectedId) {
          return { outcome: { outcome: 'selected', optionId: selectedId } };
        }
        return { outcome: { outcome: 'cancelled' } };
      },
    });

    const cancelGraceMs = Math.max(25, Math.min(2000, this.options.cancelGraceMs ?? 75));
    const triggerCancel = () => {
      if (cancelled) return;
      cancelled = true;
      if (sessionId && !client.isClosed()) {
        client.notify('session/cancel', { sessionId });
        forceCloseTimer = setTimeout(() => {
          void client.close();
        }, cancelGraceMs);
        forceCloseTimer.unref?.();
        return;
      }
      void client.close();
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
      const rawInit = await client.request(
        'initialize',
        {
          protocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
          clientCapabilities: DEFAULT_ACP_CLIENT_CAPABILITIES,
          clientInfo: this.options.clientInfo ?? { name: 'mlstack', version: '2.0.0' },
        },
        remainingMs(15_000),
      );

      const initResult = validateAcpInitializeResult(rawInit);
      initAuthMethods = initResult.authMethods;
      if (initResult.authRequired) {
        emit({ type: 'status', state: 'auth_required', timestamp: new Date().toISOString() });
        const hint = this.options.provider.signInHint ?? `Sign in to ${this.providerLabel} and retry.`;
        return {
          summary: `${this.providerLabel} ACP turn failed: authentication is required. ${hint}`,
          status: 'failed',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }

      if (imageAttachments.length > 0 && !initResult.capabilities.promptCapabilities.image) {
        emit({ type: 'status', state: 'unsupported_capability', timestamp: new Date().toISOString() });
        throw new UnsupportedAttachmentError(
          `Connected ${this.providerLabel} ACP agent does not advertise image prompt capability (promptCapabilities.image).`,
        );
      }

      const mcpServers = buildAcpMcpServersPayload(
        [...(this.options.provider.mcpServers ?? []), ...(this.options.mcpServers ?? [])],
        initResult.capabilities,
      );

      const sessionRes = await client.request<{ sessionId?: unknown }>(
        'session/new',
        {
          cwd: request.worktreeDir,
          mcpServers,
        },
        remainingMs(15_000),
      );
      if (!sessionRes || typeof sessionRes.sessionId !== 'string' || !sessionRes.sessionId.trim()) {
        throw new AcpProtocolError('invalid_response', 'ACP session/new returned missing sessionId');
      }
      sessionId = sessionRes.sessionId;
      let sessionConfig = parseAcpSessionConfig(sessionRes);

      const requestedModel = typeof request.model === 'string' && request.model.trim() ? request.model.trim() : null;
      if (requestedModel) {
        const modelRes = await client.request<unknown>(
          'session/set_config_option',
          { sessionId, configId: 'model', value: requestedModel },
          remainingMs(10_000),
        );
        const updated = parseAcpSessionConfig(modelRes);
        if (updated) {
          sessionConfig = updated;
          if (updated.currentModel && updated.currentModel !== requestedModel) {
            throw new AcpProtocolError(
              'invalid_response',
              `Requested model "${requestedModel}" was not applied (ACP reported "${updated.currentModel}")`,
            );
          }
        }
      }

      const requestedEffort = typeof request.effort === 'string' && request.effort.trim() ? request.effort.trim() : null;
      if (requestedEffort) {
        const effortConfigId = sessionConfig?.effortConfigId ?? 'thought_level';
        const effortRes = await client.request<unknown>(
          'session/set_config_option',
          { sessionId, configId: effortConfigId, value: requestedEffort },
          remainingMs(10_000),
        );
        const updated = parseAcpSessionConfig(effortRes);
        if (updated?.currentEffort && updated.currentEffort !== requestedEffort) {
          throw new AcpProtocolError(
            'invalid_response',
            `Requested effort "${requestedEffort}" was not applied (ACP reported "${updated.currentEffort}")`,
          );
        }
      }

      emit({ type: 'status', state: 'session_started', detail: sessionId, timestamp: new Date().toISOString() });

      const builtPrompt = buildAcpTurnPrompt(request, {
        forwardInteractiveContext: this.options.forwardInteractiveContext,
        maxContextChars: this.options.maxInteractiveContextChars,
      });

      const promptBlocks: AcpPromptContentBlock[] = [{ type: 'text', text: builtPrompt.text }];
      for (const att of imageAttachments) {
        const bytes = att.image_bytes!;
        promptBlocks.push({
          type: 'image',
          mimeType: att.mime_type,
          data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
        });
      }

      const promptRes = await client.request<{
        stopReason?: string;
        summary?: string;
        proposedRunSpec?: ProposedRunSpecInput;
        proposedRuns?: ProposedRunSpecInput[];
      }>(
        'session/prompt',
        {
          sessionId,
          prompt: promptBlocks,
        },
        remainingMs(),
      );

      if (timedOut) {
        return {
          summary: `${this.providerLabel} ACP turn timed out after ${request.timeout}s`,
          status: 'timeout',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (cancelled || request.signal?.aborted || promptRes?.stopReason === 'cancelled') {
        return {
          summary: `${this.providerLabel} ACP turn cancelled`,
          status: 'cancelled',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }

      const reason = promptRes?.stopReason;
      if (reason === 'max_tokens' || reason === 'max_turn_requests' || reason === 'paused') {
        return {
          summary: messageChunks.join('').trim() || `${this.providerLabel} ACP paused before completing the turn.`,
          status: 'paused',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (reason !== 'end_turn') {
        throw new AcpProtocolError('invalid_response', 'ACP prompt did not complete successfully');
      }
      if (
        (promptRes.summary !== undefined && typeof promptRes.summary !== 'string') ||
        (promptRes.proposedRuns !== undefined &&
          (!Array.isArray(promptRes.proposedRuns) || !promptRes.proposedRuns.every(isProposedRunSpec))) ||
        (promptRes.proposedRunSpec !== undefined && !isProposedRunSpec(promptRes.proposedRunSpec))
      ) {
        throw new AcpProtocolError('invalid_response', 'Invalid ACP prompt result');
      }

      const combinedText = messageChunks.join('').trim() || promptRes.summary || '';
      const extractedRuns = resolveProposalEnvelope(
        promptRes.proposedRuns,
        promptRes.proposedRunSpec,
        combinedText,
        promptRes.summary,
      );
      const { accepted: limitedRuns, excess: excessRuns } = partitionProposedRuns(
        extractedRuns,
        request.maxProposedRuns,
      );

      const deniedPerm = events.find(
        (e): e is Extract<AgentTurnEvent, { type: 'permission' }> => e.type === 'permission' && !e.allowed,
      );
      const emptyFallback = deniedPerm
        ? `${this.providerLabel} ACP stopped after MLStack host policy blocked a tool request (${deniedPerm.reason}).`
        : `${this.providerLabel} ACP turn finished without a text response.`;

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
      if (timedOut || error instanceof AcpTimeoutError) {
        return {
          summary: `${this.providerLabel} ACP turn timed out after ${request.timeout}s`,
          status: 'timeout',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (cancelled || request.signal?.aborted) {
        return {
          summary: `${this.providerLabel} ACP turn cancelled`,
          status: 'cancelled',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (error instanceof ProposalEnvelopeError) {
        return { status: 'failed', summary: error.message, transcriptRef: maybeSaveTranscript(), events };
      }
      const failure = classifyAcpFailure(error, {
        stderrTail: client.getStderrTail(),
        authMethods: initAuthMethods,
      });
      if (failure.authRequired) {
        emit({ type: 'status', state: 'auth_required', timestamp: new Date().toISOString() });
      }
      return {
        summary: `${this.providerLabel} ACP turn failed: ${formatProviderSummary(this.providerLabel, failure.summary)}`,
        ...(!failure.authRequired && error instanceof AcpRpcError && [502, 503, 504].includes(error.code)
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

export { GenericAcpAdapter as AcpAgentAdapter };
