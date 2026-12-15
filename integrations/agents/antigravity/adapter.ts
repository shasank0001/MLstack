import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type {
  AgentAdapter,
  AgentTurnEvent,
  AgentTurnRequest,
  AgentTurnResult,
  ProposedRunSpecInput,
} from '@mlstack/autonomy';
import {
  discoverAntigravityAcpBinary,
  type AntigravityBinaryDiscoveryOptions,
} from './discovery.js';
import {
  evaluateAcpPermission,
  type AcpPermissionDecision,
  type AcpPermissionRequestParams,
} from './permissions.js';
import { AcpStdioClient } from './protocol.js';

export interface AntigravityAcpAdapterOptions extends AntigravityBinaryDiscoveryOptions {
  /** Client metadata sent during ACP `initialize`. */
  clientInfo?: { name: string; version: string };
  /** Optional directory for JSONL turn transcripts (defaults to `<worktreeDir>/.mlstack/transcripts` when `.mlstack` exists). */
  transcriptDir?: string | null;
  /** Optional hook to further restrict (never widen) permission decisions. */
  onPermissionRequest?: (
    params: AcpPermissionRequestParams,
    hostDecision: AcpPermissionDecision,
  ) => Promise<boolean> | boolean;
}

function parseSessionUpdate(params: unknown): AgentTurnEvent | null {
  if (!params || typeof params !== 'object') return null;
  const obj = params as Record<string, unknown>;
  const update = (obj.update && typeof obj.update === 'object' ? obj.update : obj) as Record<string, unknown>;
  const ts = new Date().toISOString();
  const kind = String(update.sessionUpdate ?? update.type ?? '');

  if (kind === 'agent_thought_chunk' || kind === 'thought') {
    const content = update.content as Record<string, unknown> | undefined;
    const text = typeof content?.text === 'string' ? content.text : typeof update.text === 'string' ? update.text : '';
    if (text) return { type: 'thought', text, timestamp: ts };
  }
  if (kind === 'agent_message_chunk' || kind === 'message') {
    const content = update.content as Record<string, unknown> | undefined;
    const text = typeof content?.text === 'string' ? content.text : typeof update.text === 'string' ? update.text : '';
    if (text) return { type: 'message', text, timestamp: ts };
  }
  if (kind === 'tool_call') {
    return {
      type: 'tool_call',
      callId: typeof update.toolCallId === 'string' ? update.toolCallId : undefined,
      name: String(update.title ?? update.name ?? update.kind ?? 'tool'),
      status: typeof update.status === 'string' ? update.status : 'in_progress',
      input: update.rawInput,
      timestamp: ts,
    };
  }
  if (kind === 'tool_call_update' || kind === 'tool_result') {
    return {
      type: 'tool_result',
      callId: typeof update.toolCallId === 'string' ? update.toolCallId : undefined,
      name: typeof update.title === 'string' ? update.title : undefined,
      output: update.rawOutput ?? update.content ?? update.status,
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

function extractProposedRunsFromText(text: string): ProposedRunSpecInput[] {
  const match = /```mlstack-proposal\s*\n([\s\S]*?)```/i.exec(text);
  if (!match || !match[1]) return [];
  try {
    const parsed = JSON.parse(match[1].trim()) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is ProposedRunSpecInput => Boolean(x && typeof x === 'object'));
    }
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.runs)) {
        return obj.runs.filter((x): x is ProposedRunSpecInput => Boolean(x && typeof x === 'object'));
      }
      return [parsed as ProposedRunSpecInput];
    }
  } catch {
    /* Ignore malformed proposal block. */
  }
  return [];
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

/**
 * Antigravity ACP (`Agent Client Protocol`) adapter implementing `@mlstack/autonomy`'s `AgentAdapter`.
 * Spawns a fresh ACP subprocess & `session/new` per turn (strict context reset), streams thoughts/tool calls,
 * enforces MLStack host permissions on `session/request_permission`, and supports cancellation & timeouts.
 */
export class AntigravityAcpAdapter implements AgentAdapter {
  readonly name = 'antigravity-acp';

  constructor(private readonly options: AntigravityAcpAdapterOptions = {}) {}

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    if (request.permissions.mode !== 'act' && request.permissions.allow_execution) {
      throw new Error(
        `Invalid adapter permissions: allow_execution=true is forbidden in ${request.permissions.mode} mode`,
      );
    }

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

    const client = new AcpStdioClient({
      executable: bin.executable,
      args: bin.args,
      cwd: request.worktreeDir,
      env: this.options.env ?? process.env,
      onNotification: (method, params) => {
        if (method !== 'session/update') return;
        const ev = parseSessionUpdate(params);
        if (!ev) return;
        if (ev.type === 'message') messageChunks.push(ev.text);
        emit(ev);
      },
      onServerRequest: async (method, params, reqId) => {
        if (method !== 'session/request_permission') {
          throw new Error(`Unsupported ACP client request: ${method}`);
        }
        const permParams = (params ?? {}) as AcpPermissionRequestParams;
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
          : (permParams.options?.find(o => o.kind === 'reject_once' || o.kind === 'reject_always')?.optionId ?? null);

        if (selectedId) {
          return { outcome: { outcome: 'selected', optionId: selectedId } };
        }
        return { outcome: { outcome: 'cancelled' } };
      },
    });

    let sessionId: string | null = null;
    let cancelled = false;
    let timedOut = false;

    const triggerCancel = () => {
      if (cancelled) return;
      cancelled = true;
      if (sessionId) {
        client.notify('session/cancel', { sessionId });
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
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      triggerCancel();
    }, timeoutMs);

    try {
      await client.request(
        'initialize',
        {
          protocolVersion: 1,
          // Advertise only client capabilities actually implemented by onServerRequest.
          clientCapabilities: {
            fs: {
              readTextFile: false,
              writeTextFile: false,
            },
            terminal: false,
          },
          clientInfo: this.options.clientInfo ?? { name: 'mlstack', version: '1.2.0' },
        },
        Math.min(15_000, timeoutMs),
      );

      const sessionRes = await client.request<{ sessionId: string }>(
        'session/new',
        {
          cwd: request.worktreeDir,
          mcpServers: [],
        },
        Math.min(15_000, timeoutMs),
      );
      sessionId = sessionRes.sessionId;
      emit({
        type: 'status',
        state: 'session_started',
        detail: sessionId,
        timestamp: new Date().toISOString(),
      });

      const promptRes = await client.request<{
        stopReason?: string;
        summary?: string;
        proposedRunSpec?: ProposedRunSpecInput;
        proposedRuns?: ProposedRunSpecInput[];
      }>(
        'session/prompt',
        {
          sessionId,
          prompt: [{ type: 'text', text: request.prompt }],
        },
        timeoutMs,
      );

      const combinedText = messageChunks.join('').trim() || promptRes?.summary || '';
      const extractedRuns =
        promptRes?.proposedRuns ??
        (promptRes?.proposedRunSpec ? [promptRes.proposedRunSpec] : extractProposedRunsFromText(combinedText));
      const limitedRuns =
        request.maxProposedRuns && request.maxProposedRuns > 0
          ? extractedRuns.slice(0, request.maxProposedRuns)
          : extractedRuns;

      let status: AgentTurnResult['status'] = limitedRuns.length > 0 ? 'proposed' : 'completed';
      if (promptRes?.stopReason === 'cancelled') status = 'cancelled';
      else if (promptRes?.stopReason === 'max_tokens' || promptRes?.stopReason === 'paused') status = 'paused';

      return {
        summary: combinedText || `Antigravity ACP turn finished (${promptRes?.stopReason ?? 'end_turn'})`,
        ...(limitedRuns[0] ? { proposedRunSpec: limitedRuns[0] } : {}),
        ...(limitedRuns.length > 0 ? { proposedRuns: limitedRuns } : {}),
        status,
        transcriptRef: maybeSaveTranscript(),
        events,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (timedOut) {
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
      return {
        summary: `Antigravity ACP turn failed: ${msg}`,
        status: 'failed',
        transcriptRef: maybeSaveTranscript(),
        events,
      };
    } finally {
      clearTimeout(timeoutTimer);
      request.signal?.removeEventListener('abort', onAbort);
      await client.close();
    }
  }
}
