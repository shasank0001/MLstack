import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import {
  UnsupportedAttachmentError,
  type AgentAdapter,
  type AgentAdapterPermissions,
  type AgentTurnEvent,
  type AgentTurnRequest,
  type AgentTurnResult,
} from '@mlstack/autonomy';
import {
  AcpProtocolError,
  buildAcpTurnPrompt,
  evaluateAcpPermission,
  reviewToolPermission,
  extractAcpSubagentSessionEvent,
  resolveProposalEnvelope,
  extractValidatedImageAttachments,
  isAuthFailureSignal,
  partitionProposedRuns,
  sanitizeDiagnosticText,
  saveTurnTranscript,
  type AcpMcpServerConfig,
  type AcpSessionConfigSummary,
  type AntigravityConnectionState,
  type SubagentSessionEvent,
} from '../acp/index.js';
import {
  inspectClaudeDiscovery,
  type ClaudeDiscoveryOptions,
  type ClaudeDiscoveryReport,
} from './discovery.js';

export interface ClaudeSdkQueryInput {
  prompt: string | AsyncIterable<Record<string, unknown>>;
  options: {
    cwd: string;
    model?: string;
    effort?: string;
    permissionMode?: string;
    allowedTools?: string[];
    disallowedTools?: string[];
    settingSources?: string[];
    mcpServers?: Record<string, unknown>;
    abortController?: AbortController;
    env?: NodeJS.ProcessEnv;
    canUseTool?: (
      toolName: string,
      input: Record<string, unknown>,
    ) => Promise<{ behavior: 'allow'; updatedInput?: Record<string, unknown> } | { behavior: 'deny'; message: string }>;
  };
}

export type ClaudeSdkQueryFn = (params: ClaudeSdkQueryInput) => AsyncIterable<Record<string, unknown>>;

export interface ClaudeAgentAdapterOptions extends ClaudeDiscoveryOptions {
  /** Optional `@anthropic-ai/claude-agent-sdk` `query` function (or mock driver in tests). */
  sdkQuery?: ClaudeSdkQueryFn;
  /** Optional transcript directory (pass `null` to disable). */
  transcriptDir?: string | null;
  /** Forward bounded interactive context preamble on interactive turns (default true). */
  forwardInteractiveContext?: boolean;
  /** Max characters for interactive context preamble (default 3200). */
  maxInteractiveContextChars?: number;
  /** Optional MCP server configs forwarded via `--mcp-config` or SDK `mcpServers`. */
  mcpServers?: readonly AcpMcpServerConfig[];
  /** Custom model/effort catalog override. */
  sessionConfig?: AcpSessionConfigSummary;
  /**
   * By default MLStack strips `ANTHROPIC_API_KEY` from the Claude child env so Claude Pro/Max
   * subscription auth (`claude auth login`) never silently falls back to a paid API key.
   */
  allowApiKeyAuth?: boolean;
  /** Optional callback receiving normalized subagent events (`parent_tool_use_id`). */
  onSubagentEvent?: (event: SubagentSessionEvent) => void;
}

export interface ClaudeProbeOptions extends ClaudeDiscoveryOptions {
  cwd?: string;
  timeoutMs?: number;
  verifySession?: boolean;
  allowApiKeyAuth?: boolean;
  sdkQuery?: ClaudeSdkQueryFn;
  sessionConfig?: AcpSessionConfigSummary;
  signal?: AbortSignal;
}

export interface ClaudeDiagnostics {
  ok: boolean;
  providerId: 'claude';
  providerLabel: 'Claude Code';
  state: AntigravityConnectionState;
  summary: string;
  action: string | null;
  cliVersion?: string | null;
  discovery: ClaudeDiscoveryReport;
  sessionConfig?: AcpSessionConfigSummary | null;
  checkedAt: string;
}

export const DEFAULT_CLAUDE_SESSION_CONFIG: AcpSessionConfigSummary = {
  currentModel: 'claude-sonnet-4-6',
  models: [
    { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
    { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
    { value: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
  ],
  currentEffort: 'medium',
  effortConfigId: 'effort',
  efforts: [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
    { value: 'xhigh', name: 'Extra High' },
    { value: 'max', name: 'Max' },
  ],
  effortsByModel: {
    'claude-sonnet-4-6': ['low', 'medium', 'high', 'xhigh'],
    'claude-opus-4-6': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-haiku-4-5': ['low', 'medium', 'high'],
  },
};

function sanitizeClaudeEnv(baseEnv: NodeJS.ProcessEnv | undefined, allowApiKeyAuth: boolean): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) };
  if (!allowApiKeyAuth) {
    delete out.ANTHROPIC_API_KEY;
    delete out.ANTHROPIC_AUTH_TOKEN;
    delete out.ANTHROPIC_BASE_URL;
    delete out.CLAUDE_CODE_USE_BEDROCK;
    delete out.CLAUDE_CODE_USE_VERTEX;
    delete out.CLAUDE_CODE_USE_FOUNDRY;
  }
  return out;
}

function isSubscriptionAuthMethod(authMethod: unknown): boolean {
  if (typeof authMethod !== 'string') return false;
  const norm = authMethod.trim().toLowerCase();
  return (
    norm === 'claude.ai' ||
    norm === 'claudeai' ||
    norm === 'oauth' ||
    norm === 'subscription' ||
    norm === 'pro' ||
    norm === 'max'
  );
}

function isNonSubscriptionAuthMethod(authMethod: unknown): boolean {
  if (typeof authMethod !== 'string') return false;
  const norm = authMethod.trim().toLowerCase();
  return (
    norm === 'api_key' ||
    norm === 'apikey' ||
    norm === 'api-key' ||
    norm === 'console' ||
    norm === 'bedrock' ||
    norm === 'vertex' ||
    norm === 'foundry'
  );
}

function classifyClaudeToolKind(toolName: string): 'read' | 'edit' | 'write' | 'execute' {
  const norm = toolName.trim().toLowerCase();
  if (norm === 'read' || norm === 'glob' || norm === 'grep' || norm === 'ls' || norm === 'list' || norm.startsWith('mcp__mlstack__mlstack_status') || norm.startsWith('mcp__mlstack__mlstack_study_readiness') || norm.startsWith('mcp__mlstack__mlstack_compare') || norm.startsWith('mcp__mlstack__mlstack_dataset_inspect') || norm.startsWith('mcp__mlstack__mlstack_logs') || norm.startsWith('mcp__mlstack__orchestrator_capabilities') || norm.startsWith('mcp__mlstack__task_status')) {
    return 'read';
  }
  if (norm === 'write') {
    return 'write';
  }
  if (norm === 'edit' || norm === 'multiedit' || norm === 'notebookedit') {
    return 'edit';
  }
  return 'execute';
}

export function evaluateClaudeToolPermission(
  toolName: string,
  input: Record<string, unknown>,
  permissions: AgentAdapterPermissions,
  worktreeDir: string,
): { allowed: boolean; action: string; reason: string } {
  const kind = classifyClaudeToolKind(toolName);
  const decision = evaluateAcpPermission(
    {
      toolCall: {
        kind,
        title: toolName,
        rawInput: input,
      },
    },
    permissions,
    worktreeDir,
  );
  return { allowed: decision.allowed, action: decision.action, reason: decision.reason };
}

function buildClaudeMcpConfigObject(servers: readonly AcpMcpServerConfig[] | undefined): Record<string, unknown> | null {
  if (!servers || servers.length === 0) return null;
  const mcpServers: Record<string, unknown> = {};
  for (const s of servers) {
    if (s.transport === 'http' && s.url) {
      mcpServers[s.name] = {
        type: 'http',
        url: s.url,
        ...(s.headers && s.headers.length > 0
          ? { headers: Object.fromEntries(s.headers.map(h => [h.name, h.value])) }
          : {}),
      };
    } else if (s.transport === 'sse' && s.url) {
      mcpServers[s.name] = {
        type: 'sse',
        url: s.url,
        ...(s.headers && s.headers.length > 0
          ? { headers: Object.fromEntries(s.headers.map(h => [h.name, h.value])) }
          : {}),
      };
    } else if (s.command) {
      mcpServers[s.name] = {
        command: s.command,
        args: s.args ?? [],
        ...(s.env && s.env.length > 0
          ? { env: Object.fromEntries(s.env.map(e => [e.name, e.value])) }
          : {}),
      };
    }
  }
  return Object.keys(mcpServers).length > 0 ? mcpServers : null;
}

const CLAUDE_READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep', 'LS'] as const;
const CLAUDE_ALL_RESTRICTED_TOOLS = [
  'Bash',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'Agent',
  'Task',
] as const;

function allowedToolsForMode(_permissions: AgentAdapterPermissions): string[] {
  // Never pre-approve write/edit tools; every write must pass through host canUseTool policy and optional edit review.
  return [...CLAUDE_READ_ONLY_TOOLS];
}

function disallowedToolsForMode(permissions: AgentAdapterPermissions): string[] {
  if (permissions.mode === 'discuss') {
    return [...CLAUDE_ALL_RESTRICTED_TOOLS];
  }
  if (!permissions.allow_execution) {
    return ['Bash', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent', 'Task'];
  }
  return ['NotebookEdit', 'WebFetch', 'WebSearch'];
}

function validateModelAndEffort(
  catalog: AcpSessionConfigSummary,
  model: string | null,
  effort: string | null,
): void {
  if (model && !catalog.models.some(m => m.value === model)) {
    throw new AcpProtocolError(
      'invalid_response',
      `Requested Claude model "${model}" is not in the configured model catalog.`,
    );
  }
  const effModel = model ?? catalog.currentModel ?? '';
  const allowedEfforts = effModel ? catalog.effortsByModel[effModel] : undefined;
  if (effort) {
    const valid =
      allowedEfforts && allowedEfforts.length > 0
        ? allowedEfforts.includes(effort)
        : catalog.efforts.some(e => e.value === effort);
    if (!valid) {
      throw new AcpProtocolError(
        'invalid_response',
        `Requested Claude effort "${effort}" is not supported for model "${effModel || 'default'}".`,
      );
    }
  }
}

/**
 * Probe Claude Code CLI discovery and subscription login status (`claude auth status`)
 * without sending any generation prompt or falling back to paid API keys.
 */
export async function probeClaudeAgent(options: ClaudeProbeOptions = {}): Promise<ClaudeDiagnostics> {
  const checkedAt = new Date().toISOString();
  const catalog = options.sessionConfig ?? DEFAULT_CLAUDE_SESSION_CONFIG;
  const env = sanitizeClaudeEnv(options.env, Boolean(options.allowApiKeyAuth));

  if (options.sdkQuery) {
    return {
      ok: true,
      providerId: 'claude',
      providerLabel: 'Claude Code',
      state: 'ready',
      summary: 'Connected to Claude Agent SDK.',
      action: null,
      discovery: {
        found: true,
        executable: 'claude-agent-sdk',
        args: [],
        source: 'explicit',
        code: 'ok',
        error: null,
        action: null,
      },
      sessionConfig: catalog,
      checkedAt,
    };
  }

  const discovery = inspectClaudeDiscovery({
    executablePath: options.executablePath,
    args: options.args,
    env,
    homeDir: options.homeDir,
  });

  if (!discovery.found || !discovery.executable) {
    return {
      ok: false,
      providerId: 'claude',
      providerLabel: 'Claude Code',
      state: 'not_configured',
      summary: sanitizeDiagnosticText(discovery.error ?? 'Claude Code CLI not found.'),
      action: discovery.action,
      discovery,
      checkedAt,
    };
  }

  const timeoutMs = Math.max(250, Math.floor(options.timeoutMs ?? 5000));
  const allowApiKey = Boolean(options.allowApiKeyAuth);
  const checkAuth = await new Promise<{ ok: boolean; authRequired: boolean; rejectedApiKey: boolean; timedOut: boolean; detail: string; version: string | null }>(
    resolveCheck => {
      execFile(
        discovery.executable!,
        ['auth', 'status', '--json'],
        { cwd: options.cwd ?? process.cwd(), env, timeout: timeoutMs, maxBuffer: 64 * 1024 },
        (error, stdout, stderr) => {
          const combined = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
          if (!error) {
            try {
              const parsed = JSON.parse(combined) as Record<string, unknown>;
              const parsedVersion =
                typeof parsed.version === 'string' && parsed.version.trim()
                  ? parsed.version.trim().slice(0, 120)
                  : typeof parsed.cliVersion === 'string' && parsed.cliVersion.trim()
                    ? parsed.cliVersion.trim().slice(0, 120)
                    : null;
              if (parsed.loggedIn === false || parsed.authenticated === false) {
                resolveCheck({ ok: false, authRequired: true, rejectedApiKey: false, timedOut: false, detail: 'Not logged in', version: parsedVersion });
                return;
              }
              const method = parsed.authMethod ?? parsed.auth_method ?? parsed.method;
              if (!allowApiKey) {
                if (isNonSubscriptionAuthMethod(method)) {
                  resolveCheck({
                    ok: false,
                    authRequired: true,
                    rejectedApiKey: true,
                    timedOut: false,
                    detail: `Non-subscription auth method (${String(method)}) rejected`,
                    version: parsedVersion,
                  });
                  return;
                }
                if (method !== undefined && !isSubscriptionAuthMethod(method)) {
                  resolveCheck({
                    ok: false,
                    authRequired: true,
                    rejectedApiKey: false,
                    timedOut: false,
                    detail: `Unverified Claude auth method (${String(method)})`,
                    version: parsedVersion,
                  });
                  return;
                }
                if (parsed.loggedIn !== true && parsed.authenticated !== true) {
                  resolveCheck({
                    ok: false,
                    authRequired: true,
                    rejectedApiKey: false,
                    timedOut: false,
                    detail: 'Claude auth status did not confirm subscription login',
                    version: parsedVersion,
                  });
                  return;
                }
              }
              resolveCheck({ ok: true, authRequired: false, rejectedApiKey: false, timedOut: false, detail: combined, version: parsedVersion });
              return;
            } catch {
              if (/\bnot\s+(?:logged|signed)\s+in\b/i.test(combined)) {
                resolveCheck({ ok: false, authRequired: true, rejectedApiKey: false, timedOut: false, detail: combined, version: null });
                return;
              }
              // Non-JSON text output without explicit logged-in confirmation fails closed for subscription check.
              resolveCheck({
                ok: false,
                authRequired: true,
                rejectedApiKey: false,
                timedOut: false,
                detail: 'Could not verify Claude subscription auth status',
                version: null,
              });
              return;
            }
          }
          const errObj = error as { killed?: boolean; signal?: string; code?: string | number };
          if (errObj.killed || errObj.signal === 'SIGTERM') {
            resolveCheck({ ok: false, authRequired: false, rejectedApiKey: false, timedOut: true, detail: 'timeout', version: null });
            return;
          }
          if (isAuthFailureSignal(error, [combined])) {
            resolveCheck({ ok: false, authRequired: true, rejectedApiKey: false, timedOut: false, detail: combined, version: null });
            return;
          }
          resolveCheck({ ok: false, authRequired: false, rejectedApiKey: false, timedOut: false, detail: combined || error.message, version: null });
        },
      );
    },
  );

  if (checkAuth.timedOut) {
    return {
      ok: false,
      providerId: 'claude',
      providerLabel: 'Claude Code',
      state: 'timeout',
      summary: 'Claude Code auth probe timed out.',
      action: 'Run `claude auth status` in your terminal to check your login state.',
      discovery,
      checkedAt,
    };
  }
  if (checkAuth.authRequired) {
    return {
      ok: false,
      providerId: 'claude',
      providerLabel: 'Claude Code',
      state: 'auth_required',
      summary: checkAuth.rejectedApiKey
        ? 'Claude Code is authenticated via API key/cloud billing instead of a Claude Pro/Max subscription.'
        : 'Claude Code requires Claude Pro/Max subscription authentication.',
      action:
        'Run `claude auth login` in your terminal to sign in with your Claude subscription, then retry. MLStack will not silently fall back to an API key.',
      discovery,
      checkedAt,
    };
  }
  if (!checkAuth.ok) {
    return {
      ok: false,
      providerId: 'claude',
      providerLabel: 'Claude Code',
      state: 'failed',
      summary: `Claude Code check failed: ${sanitizeDiagnosticText(checkAuth.detail, 160)}`,
      action: 'Verify `claude` is installed and signed in (`claude auth login`), then retry.',
      discovery,
      checkedAt,
    };
  }

  return {
    ok: true,
    providerId: 'claude',
    providerLabel: 'Claude Code',
    state: 'ready',
    summary: 'Connected to Claude Code (subscription auth ready).',
    action: null,
    cliVersion: checkAuth.version,
    discovery,
    sessionConfig: catalog,
    checkedAt,
  };
}

/**
 * Claude Code adapter implementing `@mlstack/autonomy`'s `AgentAdapter`.
 * Wraps `@anthropic-ai/claude-agent-sdk` (when injected/installed) or drives the local `claude`
 * CLI via its `stream-json` control protocol using the user's Claude Pro/Max subscription
 * (`claude auth login`), with fail-closed MLStack host permission enforcement and zero silent API-key fallback.
 */
export class ClaudeAgentAdapter implements AgentAdapter {
  readonly name = 'claude-agent';
  readonly providerId = 'claude' as const;
  readonly providerLabel = 'Claude Code' as const;

  constructor(private readonly options: ClaudeAgentAdapterOptions = {}) {}

  checkConnection(overrides: Partial<ClaudeProbeOptions> = {}): Promise<ClaudeDiagnostics> {
    return probeClaudeAgent({
      executablePath: this.options.executablePath,
      args: this.options.args,
      env: this.options.env,
      homeDir: this.options.homeDir,
      allowApiKeyAuth: this.options.allowApiKeyAuth,
      sdkQuery: this.options.sdkQuery,
      sessionConfig: this.options.sessionConfig,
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
    const catalog = this.options.sessionConfig ?? DEFAULT_CLAUDE_SESSION_CONFIG;
    const requestedModel = typeof request.model === 'string' && request.model.trim() ? request.model.trim() : null;
    const requestedEffort = typeof request.effort === 'string' && request.effort.trim() ? request.effort.trim() : null;

    const turnIdTag = `claude-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const shouldPersistTranscript =
      request.persistTranscript !== false && request.permissions.mode !== 'discuss';
    const events: AgentTurnEvent[] = [];
    const messageChunks: string[] = [];
    const maybeSaveTranscript = () =>
      shouldPersistTranscript
        ? saveTurnTranscript(request.worktreeDir, this.options.transcriptDir, turnIdTag, events)
        : null;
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

    try {
      validateModelAndEffort(catalog, requestedModel, requestedEffort);
    } catch (error) {
      return {
        summary: `Claude turn failed: ${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), 200)}`,
        status: 'failed',
        transcriptRef: maybeSaveTranscript(),
        events,
      };
    }

    const env = sanitizeClaudeEnv(this.options.env, Boolean(this.options.allowApiKeyAuth));
    const builtPrompt = buildAcpTurnPrompt(request, {
      forwardInteractiveContext: this.options.forwardInteractiveContext,
      maxContextChars: this.options.maxInteractiveContextChars,
    });
    const mcpServersObj = buildClaudeMcpConfigObject(this.options.mcpServers);
    const allowedTools = allowedToolsForMode(request.permissions);
    const disallowedTools = disallowedToolsForMode(request.permissions);
    let sawStreamTextDelta = false;

    const handleParsedMessage = (msg: Record<string, unknown>): { done?: boolean; isError?: boolean; resultText?: string; authRequired?: boolean } => {
      const ts = new Date().toISOString();
      const subEv = extractAcpSubagentSessionEvent(msg, 'claude');
      if (subEv) this.options.onSubagentEvent?.(subEv);

      const type = typeof msg.type === 'string' ? msg.type : '';
      if (type === 'system' && msg.subtype === 'init') {
        const sid = typeof msg.session_id === 'string' ? msg.session_id : turnIdTag;
        emit({ type: 'status', state: 'session_started', detail: sid, timestamp: ts });
        return {};
      }
      if (type === 'stream_event' && msg.event && typeof msg.event === 'object') {
        const ev = msg.event as Record<string, unknown>;
        const delta = ev.delta && typeof ev.delta === 'object' ? (ev.delta as Record<string, unknown>) : null;
        if (ev.type === 'content_block_delta' && delta) {
          if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
            sawStreamTextDelta = true;
            messageChunks.push(delta.text);
            emit({ type: 'message', text: delta.text, timestamp: ts });
          } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
            emit({ type: 'thought', text: delta.thinking, timestamp: ts });
          }
        }
        return {};
      }
      if (type === 'assistant' && msg.message && typeof msg.message === 'object') {
        const m = msg.message as Record<string, unknown>;
        const content = Array.isArray(m.content) ? m.content : [];
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string' && b.text && !sawStreamTextDelta) {
            messageChunks.push(b.text);
            emit({ type: 'message', text: b.text, timestamp: ts });
          } else if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking) {
            emit({ type: 'thought', text: b.thinking, timestamp: ts });
          } else if (b.type === 'tool_use') {
            emit({
              type: 'tool_call',
              callId: typeof b.id === 'string' ? b.id : undefined,
              name: typeof b.name === 'string' ? b.name : 'tool',
              status: 'in_progress',
              input: b.input,
              timestamp: ts,
            });
          }
        }
        return {};
      }
      if (type === 'user' && msg.message && typeof msg.message === 'object') {
        const m = msg.message as Record<string, unknown>;
        const content = Array.isArray(m.content) ? m.content : [];
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'tool_result') {
            emit({
              type: 'tool_result',
              callId: typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined,
              output: b.content,
              timestamp: ts,
            });
          }
        }
        return {};
      }
      if (type === 'result') {
        const isError = msg.is_error === true || msg.subtype === 'error_during_execution';
        const resultText = typeof msg.result === 'string' ? msg.result : '';
        const authRequired = isError && isAuthFailureSignal(resultText, []);
        if (authRequired) {
          emit({ type: 'status', state: 'auth_required', timestamp: ts });
        }
        return { done: true, isError, resultText, authRequired };
      }
      return {};
    };

    const finalizeSuccess = (resultText: string): AgentTurnResult => {
      const streamedText = messageChunks.join('').trim();
      const terminalText = resultText.trim();
      const combinedText = streamedText || terminalText;
      const extractedRuns = resolveProposalEnvelope(undefined, undefined, streamedText, terminalText);
      const { accepted: limitedRuns, excess: excessRuns } = partitionProposedRuns(
        extractedRuns,
        request.maxProposedRuns,
      );
      const deniedPerm = events.find(
        (e): e is Extract<AgentTurnEvent, { type: 'permission' }> => e.type === 'permission' && !e.allowed,
      );
      const emptyFallback = deniedPerm
        ? `Claude Code stopped after MLStack host policy blocked a tool request (${deniedPerm.reason}).`
        : 'Claude Code turn finished without a text response.';
      return {
        summary: combinedText || emptyFallback,
        ...(limitedRuns[0] ? { proposedRunSpec: limitedRuns[0] } : {}),
        ...(limitedRuns.length > 0 ? { proposedRuns: limitedRuns } : {}),
        ...(excessRuns.length > 0 ? { excessProposedRuns: excessRuns } : {}),
        status: limitedRuns.length > 0 ? 'proposed' : 'completed',
        transcriptRef: maybeSaveTranscript(),
        events,
      };
    };

    const timeoutMs = Math.max(1000, Math.floor(request.timeout * 1000));
    let timedOut = false;
    let cancelled = false;
    const controller = new AbortController();
    const onAbort = () => {
      cancelled = true;
      controller.abort();
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timeoutTimer.unref?.();

    try {
      // Path 1: Injected `@anthropic-ai/claude-agent-sdk` query runner
      if (this.options.sdkQuery) {
        const promptBlocks: Array<Record<string, unknown>> = [{ type: 'text', text: builtPrompt.text }];
        for (const att of imageAttachments) {
          const bytes = att.image_bytes!;
          promptBlocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: att.mime_type,
              data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
            },
          });
        }
        const promptInput: string | AsyncIterable<Record<string, unknown>> =
          imageAttachments.length > 0
            ? (async function* () {
                yield {
                  type: 'user',
                  message: { role: 'user', content: promptBlocks },
                };
              })()
            : builtPrompt.text;

        const stream = this.options.sdkQuery({
          prompt: promptInput,
          options: {
            cwd: request.worktreeDir,
            ...(requestedModel ? { model: requestedModel } : {}),
            ...(requestedEffort ? { effort: requestedEffort } : {}),
            permissionMode: request.permissions.mode === 'act' ? 'default' : 'plan',
            allowedTools,
            disallowedTools,
            settingSources: [],
            ...(mcpServersObj ? { mcpServers: mcpServersObj } : {}),
            abortController: controller,
            env,
            canUseTool: async (toolName, input) => {
              const dec = await reviewToolPermission(
                { toolCall: { kind: classifyClaudeToolKind(toolName), title: toolName, rawInput: input } },
                request,
                { cancelled: () => cancelled || timedOut || controller.signal.aborted },
              );
              emit({
                type: 'permission',
                action: dec.action,
                allowed: dec.allowed,
                reason: dec.reason,
                timestamp: new Date().toISOString(),
              });
              return dec.allowed
                ? { behavior: 'allow', updatedInput: input }
                : { behavior: 'deny', message: dec.reason };
            },
          },
        });

        let finalResultText = '';
        let finalIsError = false;
        let finalAuthRequired = false;
        let sawSdkResult = false;
        for await (const msg of stream) {
          if (controller.signal.aborted) break;
          const res = handleParsedMessage(msg);
          if (res.done) {
            sawSdkResult = true;
            finalResultText = res.resultText ?? '';
            finalIsError = Boolean(res.isError);
            finalAuthRequired = Boolean(res.authRequired);
            break;
          }
        }
        if (timedOut) {
          return { summary: `Claude turn timed out after ${request.timeout}s`, status: 'timeout', transcriptRef: maybeSaveTranscript(), events };
        }
        if (cancelled || request.signal?.aborted) {
          return { summary: 'Claude turn cancelled', status: 'cancelled', transcriptRef: maybeSaveTranscript(), events };
        }
        if (finalAuthRequired) {
          return {
            summary: 'Claude turn failed: subscription authentication required. Run `claude auth login` and retry.',
            status: 'failed',
            transcriptRef: maybeSaveTranscript(),
            events,
          };
        }
        if (finalIsError) {
          return {
            summary: `Claude turn failed: ${sanitizeDiagnosticText(finalResultText || 'execution error', 200)}`,
            status: 'failed',
            transcriptRef: maybeSaveTranscript(),
            events,
          };
        }
        if (!sawSdkResult) {
          return {
            summary: 'Claude turn failed: stream ended without a terminal result event.',
            status: 'failed',
            transcriptRef: maybeSaveTranscript(),
            events,
          };
        }
        return finalizeSuccess(finalResultText);
      }

      // Path 2: Local `claude` CLI over `stream-json` stdio control protocol
      // Verify subscription authentication before spawning a turn (never silently fall back to API key).
      const preflight = await probeClaudeAgent({
        executablePath: this.options.executablePath,
        args: this.options.args,
        env,
        homeDir: this.options.homeDir,
        cwd: request.worktreeDir,
        timeoutMs: Math.min(5000, timeoutMs),
        allowApiKeyAuth: this.options.allowApiKeyAuth,
      });
      if (!preflight.ok) {
        if (preflight.state === 'auth_required') {
          emit({ type: 'status', state: 'auth_required', timestamp: new Date().toISOString() });
        }
        return {
          summary: `Claude turn failed: ${preflight.summary}${preflight.action ? ` ${preflight.action}` : ''}`,
          status: 'failed',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }

      const discovery = preflight.discovery;
      if (!discovery.found || !discovery.executable) {
        throw new Error(discovery.error ?? 'Claude Code CLI not found');
      }

      const cliArgs = [
        '--print',
        '--output-format',
        'stream-json',
        '--input-format',
        'stream-json',
        '--verbose',
        '--no-session-persistence',
        '--include-partial-messages',
        '--permission-prompts',
        'host',
        '--permission-mode',
        request.permissions.mode === 'act' ? 'default' : 'plan',
        ...(allowedTools.length > 0 ? ['--allowedTools', ...allowedTools] : []),
        ...(disallowedTools.length > 0 ? ['--disallowedTools', ...disallowedTools] : []),
        ...(requestedModel ? ['--model', requestedModel] : []),
        ...(requestedEffort ? ['--effort', requestedEffort] : []),
        ...(mcpServersObj ? ['--mcp-config', JSON.stringify({ mcpServers: mcpServersObj })] : []),
        ...discovery.args,
      ];

      const child = spawn(discovery.executable, cliArgs, {
        cwd: request.worktreeDir,
        env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdin.on('error', () => {
        /* Handled via exit */
      });

      const killGroup = () => {
        const pgid = child.pid;
        if (!pgid) return;
        try {
          process.kill(-pgid, 'SIGTERM');
          const killTimer = setTimeout(() => {
            try {
              process.kill(-pgid, 'SIGKILL');
            } catch {
              /* ignore */
            }
          }, 400);
          killTimer.unref?.();
        } catch {
          /* ignore */
        }
      };

      const onControllerAbort = () => killGroup();
      controller.signal.addEventListener('abort', onControllerAbort, { once: true });

      const stderrLines: string[] = [];
      const stderrRl = createInterface({ input: child.stderr, crlfDelay: Infinity });
      stderrRl.on('line', line => {
        stderrLines.push(line.slice(0, 400));
        if (stderrLines.length > 30) stderrLines.shift();
      });

      const stdoutRl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      let finalResultText = '';
      let finalIsError = false;
      let finalAuthRequired = false;
      let sawResult = false;

      // Send user message as stream-json NDJSON envelope
      const contentBlocks: Array<Record<string, unknown>> = [{ type: 'text', text: builtPrompt.text }];
      for (const att of imageAttachments) {
        const bytes = att.image_bytes!;
        contentBlocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: att.mime_type,
            data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
          },
        });
      }
      const userEnvelope = {
        type: 'user',
        message: { role: 'user', content: contentBlocks },
      };
      child.stdin.write(`${JSON.stringify(userEnvelope)}\n`);

      let childExited = false;
      const pendingControls = new Map<string, AbortController>();
      const pendingControlPromises = new Set<Promise<void>>();
      const abortAllPendingControls = () => {
        for (const ctrl of pendingControls.values()) ctrl.abort();
        pendingControls.clear();
      };

      const donePromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnErr?: Error }>(
        resolveExit => {
          child.once('error', err => {
            childExited = true;
            abortAllPendingControls();
            resolveExit({ code: null, signal: null, spawnErr: err });
          });
          child.once('exit', (code, signal) => {
            childExited = true;
            abortAllPendingControls();
            resolveExit({ code, signal });
          });
        },
      );
      controller.signal.addEventListener('abort', abortAllPendingControls, { once: true });

      stdoutRl.on('line', line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        const msg = parsed as Record<string, unknown>;

        if (msg.type === 'control_cancel_request') {
          const cancelId = typeof msg.request_id === 'string' ? msg.request_id : '';
          if (cancelId) {
            pendingControls.get(cancelId)?.abort();
            pendingControls.delete(cancelId);
          }
          return;
        }

        // Handle host permission control requests from Claude CLI
        if (msg.type === 'control_request') {
          const reqId = typeof msg.request_id === 'string' ? msg.request_id : '';
          const ctrlReq =
            msg.request && typeof msg.request === 'object' ? (msg.request as Record<string, unknown>) : {};
          if (ctrlReq.subtype === 'can_use_tool') {
            const toolName = typeof ctrlReq.tool_name === 'string' ? ctrlReq.tool_name : 'unknown';
            const toolInput =
              ctrlReq.input && typeof ctrlReq.input === 'object' && !Array.isArray(ctrlReq.input)
                ? (ctrlReq.input as Record<string, unknown>)
                : {};
            const toolUseId =
              typeof ctrlReq.tool_use_id === 'string'
                ? ctrlReq.tool_use_id
                : typeof ctrlReq.call_id === 'string'
                  ? ctrlReq.call_id
                  : undefined;

            const writeControlResponse = (allowed: boolean, reason: string) => {
              if (
                cancelled ||
                timedOut ||
                childExited ||
                sawResult ||
                controller.signal.aborted ||
                !child.stdin.writable ||
                child.stdin.destroyed
              ) {
                return;
              }
              const response = {
                type: 'control_response',
                response: {
                  subtype: 'success',
                  request_id: reqId,
                  response: allowed
                    ? { behavior: 'allow', updatedInput: toolInput }
                    : { behavior: 'deny', message: reason },
                },
              };
              try {
                child.stdin.write(`${JSON.stringify(response)}\n`);
              } catch {
                /* stdin closed while writing response */
              }
            };

            if (!reqId || pendingControls.has(reqId) || childExited || sawResult || controller.signal.aborted) {
              const reason = !reqId
                ? 'Control request omitted request_id; refusing fail-closed'
                : pendingControls.has(reqId)
                  ? `Duplicate control_request id "${reqId}"; refusing fail-closed`
                  : 'Turn already ending before permission review';
              try {
                emit({
                  type: 'permission',
                  requestId: reqId || undefined,
                  ...(toolUseId ? { callId: toolUseId } : {}),
                  action: `edit:${toolName}`,
                  allowed: false,
                  reason,
                  timestamp: new Date().toISOString(),
                });
              } catch {
                /* ignore emit failure */
              }
              writeControlResponse(false, reason);
              return;
            }

            const reqController = new AbortController();
            pendingControls.set(reqId, reqController);
            const task = (async () => {
              try {
                const dec = await reviewToolPermission(
                  { toolCall: { kind: classifyClaudeToolKind(toolName), title: toolName, rawInput: toolInput } },
                  { ...request, signal: reqController.signal },
                  {
                    cancelled: () =>
                      cancelled ||
                      timedOut ||
                      childExited ||
                      sawResult ||
                      controller.signal.aborted ||
                      reqController.signal.aborted,
                  },
                );
                if (reqController.signal.aborted || childExited || sawResult) return;
                try {
                  emit({
                    type: 'permission',
                    requestId: reqId,
                    ...(toolUseId ? { callId: toolUseId } : {}),
                    action: dec.action,
                    allowed: dec.allowed,
                    reason: dec.reason,
                    timestamp: new Date().toISOString(),
                  });
                } catch {
                  /* ignore emit failure */
                }
                writeControlResponse(dec.allowed, dec.reason);
              } catch {
                writeControlResponse(false, 'Could not verify the permission decision');
              } finally {
                if (pendingControls.get(reqId) === reqController) pendingControls.delete(reqId);
              }
            })();
            pendingControlPromises.add(task);
            void task.finally(() => {
              pendingControlPromises.delete(task);
            });
          }
          return;
        }

        const res = handleParsedMessage(msg);
        if (res.done) {
          sawResult = true;
          abortAllPendingControls();
          finalResultText = res.resultText ?? '';
          finalIsError = Boolean(res.isError);
          finalAuthRequired = Boolean(res.authRequired);
          try {
            child.stdin.end();
          } catch {
            /* ignore */
          }
        }
      });

      const exitInfo = await donePromise;
      abortAllPendingControls();
      if (pendingControlPromises.size > 0) {
        await Promise.allSettled([...pendingControlPromises]);
      }
      stdoutRl.close();
      stderrRl.close();
      controller.signal.removeEventListener('abort', onControllerAbort);
      controller.signal.removeEventListener('abort', abortAllPendingControls);

      if (timedOut) {
        return { summary: `Claude turn timed out after ${request.timeout}s`, status: 'timeout', transcriptRef: maybeSaveTranscript(), events };
      }
      if (cancelled || request.signal?.aborted) {
        return { summary: 'Claude turn cancelled', status: 'cancelled', transcriptRef: maybeSaveTranscript(), events };
      }
      if (exitInfo.spawnErr) {
        return {
          summary: `Claude turn failed: ${sanitizeDiagnosticText(exitInfo.spawnErr.message, 180)}`,
          status: 'failed',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (finalAuthRequired || isAuthFailureSignal(finalResultText, stderrLines)) {
        emit({ type: 'status', state: 'auth_required', timestamp: new Date().toISOString() });
        return {
          summary: 'Claude turn failed: subscription authentication required. Run `claude auth login` and retry.',
          status: 'failed',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (finalIsError || !sawResult || exitInfo.code !== 0) {
        const errDetail =
          finalResultText ||
          stderrLines.slice(-3).join(' | ') ||
          (!sawResult ? 'stream ended without a terminal result event' : `exit code ${exitInfo.code}`);
        return {
          summary: `Claude turn failed: ${sanitizeDiagnosticText(errDetail, 200)}`,
          status: 'failed',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }

      return finalizeSuccess(finalResultText);
    } catch (error) {
      if (error instanceof UnsupportedAttachmentError) throw error;
      if (timedOut) {
        return { summary: `Claude turn timed out after ${request.timeout}s`, status: 'timeout', transcriptRef: maybeSaveTranscript(), events };
      }
      if (cancelled || request.signal?.aborted) {
        return { summary: 'Claude turn cancelled', status: 'cancelled', transcriptRef: maybeSaveTranscript(), events };
      }
      return {
        summary: `Claude turn failed: ${sanitizeDiagnosticText(error instanceof Error ? error.message : String(error), 200)}`,
        status: 'failed',
        transcriptRef: maybeSaveTranscript(),
        events,
      };
    } finally {
      clearTimeout(timeoutTimer);
      request.signal?.removeEventListener('abort', onAbort);
    }
  }
}
