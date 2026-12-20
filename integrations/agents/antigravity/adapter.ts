import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  UnsupportedAttachmentError,
  type AgentAdapter,
  type AgentTurnEvent,
  type AgentTurnRequest,
  type AgentTurnResult,
  type ProposedRunSpecInput,
} from '@mlstack/autonomy';
import { buildAcpTurnPrompt } from './context.js';
import {
  classifyAcpFailure,
  probeAntigravityAcp,
  type AntigravityAcpDiagnostics,
  type AntigravityProbeOptions,
} from './diagnostics.js';
import {
  discoverAntigravityAcpBinary,
  type AntigravityBinaryDiscoveryOptions,
} from './discovery.js';
import {
  evaluateAcpPermission,
  pickPermissionOptionId,
  type AcpPermissionDecision,
  type AcpPermissionRequestParams,
} from './permissions.js';
import {
  AcpProtocolError,
  AcpStdioClient,
  AcpTimeoutError,
  DEFAULT_ACP_CLIENT_CAPABILITIES,
  SUPPORTED_ACP_PROTOCOL_VERSION,
  parseAcpSessionConfig,
  validateAcpInitializeResult,
} from './protocol.js';

export interface AntigravityAcpAdapterOptions extends AntigravityBinaryDiscoveryOptions {
  /** Client metadata sent during ACP `initialize`. */
  clientInfo?: { name: string; version: string };
  /** Optional directory for JSONL turn transcripts (defaults to `<worktreeDir>/.mlstack/transcripts` when `.mlstack` exists). */
  transcriptDir?: string | null;
  /** Grace window in ms after sending `session/cancel` before force-closing the subprocess (default 75ms). */
  cancelGraceMs?: number;
  /**
   * Forward bounded interactive study/mode context when running interactive turns
   * (where `request.prompt` is distinct from `statePacket.prompt`). Default: true.
   */
  forwardInteractiveContext?: boolean;
  /** Maximum characters for the interactive context preamble (default 3200). */
  maxInteractiveContextChars?: number;
  /** Optional hook to further restrict (never widen) permission decisions. */
  onPermissionRequest?: (
    params: AcpPermissionRequestParams,
    hostDecision: AcpPermissionDecision,
  ) => Promise<boolean> | boolean;
}

function extractTextFromContent(content: unknown, fallbackText: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (block && typeof block === 'object') {
        const rec = block as Record<string, unknown>;
        if ((rec.type === undefined || rec.type === 'text') && typeof rec.text === 'string') parts.push(rec.text);
      }
    }
    if (parts.length > 0) return parts.join('');
  } else if (content && typeof content === 'object') {
    const rec = content as Record<string, unknown>;
    if ((rec.type === undefined || rec.type === 'text') && typeof rec.text === 'string') return rec.text;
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
  // Older autonomous clients use sid. Require an exact match for either spelling.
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
    // Agent-reported mode updates are informational only and can never widen host permissions.
    return {
      type: 'status',
      state: 'agent_mode_notice',
      timestamp: ts,
    };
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

function isProposal(value: unknown): value is ProposedRunSpecInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { name, seed } = value as Record<string, unknown>;
  if (name !== undefined && (typeof name !== 'string' || !name.trim())) return false;
  if (seed !== undefined && !Number.isSafeInteger(seed)) return false;
  return name !== undefined || seed !== undefined;
}

function extractProposedRunsFromText(text: string): ProposedRunSpecInput[] {
  if (!/```mlstack-proposal\b/i.test(text)) return [];
  const match = /```mlstack-proposal\s*\n([\s\S]*?)```/i.exec(text);
  const invalid = new AcpProtocolError('invalid_response', 'Invalid ACP proposal block');
  if (!match?.[1]) throw invalid;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    throw invalid;
  }
  const runs = Array.isArray(parsed) ? parsed
    : parsed && typeof parsed === 'object' && 'runs' in parsed ? parsed.runs : [parsed];
  if (!Array.isArray(runs) || !runs.every(isProposal)) throw invalid;
  return runs;
}

function saveTranscript(
  worktreeDir: string,
  transcriptDirOption: string | null | undefined,
  turnId: string,
  events: AgentTurnEvent[],
): string | null {
  if (transcriptDirOption === null) return null;
  const targetDir = transcriptDirOption
    ? resolve(transcriptDirOption)
    : existsSync(join(worktreeDir, '.mlstack'))
      ? join(worktreeDir, '.mlstack', 'transcripts')
      : null;
  if (!targetDir) return null;
  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const filePath = join(targetDir, `${turnId}.jsonl`);
    writeFileSync(filePath, `${events.map(e => JSON.stringify(e)).join('\n')}\n`, { mode: 0o600 });
    return relative(worktreeDir, filePath).startsWith('..') ? filePath : relative(worktreeDir, filePath);
  } catch {
    return null;
  }
}

const SUPPORTED_ACP_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

type AcpPromptContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

function extractValidatedImageAttachments(request: AgentTurnRequest) {
  const images = (request.attachments ?? []).filter(att => att.kind === 'image');
  for (const att of images) {
    if (
      !SUPPORTED_ACP_IMAGE_MIME_TYPES.has(att.mime_type) ||
      !(att.image_bytes instanceof Uint8Array) ||
      att.image_bytes.byteLength === 0 ||
      att.image_bytes.byteLength !== att.size_bytes ||
      createHash('sha256').update(att.image_bytes).digest('hex') !== att.sha256
    ) {
      throw new UnsupportedAttachmentError(
        'Image attachment is missing validated image bytes or failed integrity validation.',
      );
    }
  }
  return images;
}

/**
 * Antigravity ACP (`Agent Client Protocol`) adapter implementing `@mlstack/autonomy`'s `AgentAdapter`.
 * Spawns a fresh ACP subprocess & `session/new` per turn (strict context reset for autonomous turns,
 * bounded study/mode forwarding for interactive turns), validates protocol version and capabilities,
 * streams thoughts/tool calls, enforces MLStack host permissions on `session/request_permission`,
 * and supports graceful cancellation, timeouts, and sanitized auth diagnostics.
 */
export class AntigravityAcpAdapter implements AgentAdapter {
  readonly name = 'antigravity-acp';

  constructor(private readonly options: AntigravityAcpAdapterOptions = {}) {}

  /**
   * Check binary discovery and ACP `initialize` handshake (version, capabilities, and sanitized
   * auth diagnostics) without issuing a generation prompt.
   */
  checkConnection(overrides: Partial<AntigravityProbeOptions> = {}): Promise<AntigravityAcpDiagnostics> {
    return probeAntigravityAcp({
      executablePath: this.options.executablePath,
      args: this.options.args,
      env: this.options.env,
      homeDir: this.options.homeDir,
      clientInfo: this.options.clientInfo,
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
    const bin = discoverAntigravityAcpBinary(this.options);
    const turnId = `acp-${Date.now()}-${randomUUID().slice(0, 8)}`;
    // Never write transcripts into the repository in discuss (read-only) mode or when disabled (e.g. interactive chat).
    const shouldPersistTranscript =
      request.persistTranscript !== false && request.permissions.mode !== 'discuss';
    const maybeSaveTranscript = () =>
      shouldPersistTranscript
        ? saveTranscript(request.worktreeDir, this.options.transcriptDir, turnId, events)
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
    let initAuthMethods: Array<{ id: string; name: string | null }> = [];

    const client = new AcpStdioClient({
      executable: bin.executable,
      args: bin.args,
      cwd: request.worktreeDir,
      env: this.options.env ?? process.env,
      onNotification: (method, params) => {
        if (method !== 'session/update') return;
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
        // Re-check cancellation and host invariant after any async permission hook wait.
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

    if (request.signal?.aborted) {
      await client.close();
      return {
        summary: 'Turn cancelled before start',
        status: 'cancelled',
        transcriptRef: maybeSaveTranscript(),
        events,
      };
    }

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
          // Advertise only client capabilities actually implemented by onServerRequest.
          clientCapabilities: DEFAULT_ACP_CLIENT_CAPABILITIES,
          clientInfo: this.options.clientInfo ?? { name: 'mlstack', version: '2.0.0-rc.1' },
        },
        remainingMs(15_000),
      );

      const initResult = validateAcpInitializeResult(rawInit);
      initAuthMethods = initResult.authMethods;
      if (initResult.authRequired) {
        emit({
          type: 'status',
          state: 'auth_required',
          timestamp: new Date().toISOString(),
        });
        const methodIds = initResult.authMethods.map(m => m.id).slice(0, 4);
        const suffix = methodIds.length > 0 ? ` (methods: ${methodIds.join(', ')})` : '';
        return {
          summary: `Antigravity ACP turn failed: authentication is required before starting a session${suffix}. Run \`agy\` in your terminal to sign in and retry.`,
          status: 'failed',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }

      if (imageAttachments.length > 0 && !initResult.capabilities.promptCapabilities.image) {
        emit({
          type: 'status',
          state: 'unsupported_capability',
          timestamp: new Date().toISOString(),
        });
        throw new UnsupportedAttachmentError(
          'Connected ACP agent does not advertise image prompt capability (promptCapabilities.image).',
        );
      }

      const sessionRes = await client.request<{ sessionId?: unknown }>(
        'session/new',
        {
          cwd: request.worktreeDir,
          mcpServers: [],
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

      emit({
        type: 'status',
        state: 'session_started',
        detail: sessionId,
        timestamp: new Date().toISOString(),
      });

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
          summary: `Antigravity ACP turn timed out after ${request.timeout}s`,
          status: 'timeout',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (cancelled || request.signal?.aborted || promptRes?.stopReason === 'cancelled') {
        return {
          summary: 'Antigravity ACP turn cancelled',
          status: 'cancelled',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }

      // A streamed proposal is provisional until ACP explicitly ends the turn.
      const reason = promptRes?.stopReason;
      if (reason === 'max_tokens' || reason === 'max_turn_requests' || reason === 'paused') {
        return {
          summary: messageChunks.join('').trim() || 'Antigravity ACP paused before completing the turn.',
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
          (!Array.isArray(promptRes.proposedRuns) || !promptRes.proposedRuns.every(isProposal))) ||
        (promptRes.proposedRunSpec !== undefined && !isProposal(promptRes.proposedRunSpec))
      ) {
        throw new AcpProtocolError('invalid_response', 'Invalid ACP prompt result');
      }
      const combinedText = messageChunks.join('').trim() || promptRes.summary || '';
      const extractedRuns =
        promptRes.proposedRuns ??
        (promptRes.proposedRunSpec ? [promptRes.proposedRunSpec] : extractProposedRunsFromText(combinedText));
      const limitedRuns =
        request.maxProposedRuns && request.maxProposedRuns > 0
          ? extractedRuns.slice(0, request.maxProposedRuns)
          : extractedRuns;

      const deniedPerm = events.find(
        (e): e is Extract<AgentTurnEvent, { type: 'permission' }> => e.type === 'permission' && !e.allowed,
      );
      const emptyFallback = deniedPerm
        ? `Antigravity ACP stopped after MLStack host policy blocked a tool request (${deniedPerm.reason}).`
        : 'Antigravity ACP turn finished without a text response.';

      return {
        summary: combinedText || emptyFallback,
        ...(limitedRuns[0] ? { proposedRunSpec: limitedRuns[0] } : {}),
        ...(limitedRuns.length > 0 ? { proposedRuns: limitedRuns } : {}),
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
          summary: `Antigravity ACP turn timed out after ${request.timeout}s`,
          status: 'timeout',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      if (cancelled || request.signal?.aborted) {
        return {
          summary: 'Antigravity ACP turn cancelled',
          status: 'cancelled',
          transcriptRef: maybeSaveTranscript(),
          events,
        };
      }
      const failure = classifyAcpFailure(error, {
        stderrTail: client.getStderrTail(),
        authMethods: initAuthMethods,
      });
      if (failure.authRequired) {
        emit({
          type: 'status',
          state: 'auth_required',
          timestamp: new Date().toISOString(),
        });
      }
      return {
        summary: `Antigravity ACP turn failed: ${failure.summary}`,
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
