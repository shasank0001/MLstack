/**
 * Normalized subagent session event extracted from provider-specific streaming payloads
 * (ACP `session/update`, Codex `collabToolCall` items, or Claude `parent_tool_use_id` / Task calls).
 * Modeled after MIT `pingdotgg/t3code` `subagentSessions.ts` extraction patterns.
 */
export interface SubagentSessionEvent {
  provider: 'acp' | 'codex' | 'claude';
  subagentId: string;
  parentCallId: string | null;
  role: string | null;
  state: 'started' | 'updated' | 'completed' | 'failed';
  summary: string | null;
  timestamp: string;
}

function nonEmptyString(value: unknown, maxLen = 120): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\x00-\x1F\x7F]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function mapStatusToState(status: string | null): SubagentSessionEvent['state'] {
  if (!status) return 'updated';
  const low = status.toLowerCase();
  if (low === 'completed' || low === 'done' || low === 'succeeded' || low === 'ok') return 'completed';
  if (low === 'failed' || low === 'error' || low === 'cancelled' || low === 'canceled') return 'failed';
  if (low === 'started' || low === 'pending' || low === 'queued') return 'started';
  return 'updated';
}

/**
 * Inspect an ACP `session/update` payload (or Codex/Claude streaming record) for subagent
 * delegation lifecycle events (`delegate_task`, `invoke_subagent`, `subagentSessionId`,
 * `collabToolCall`, `parent_tool_use_id`). Returns `null` for ordinary non-subagent updates.
 */
export function extractAcpSubagentSessionEvent(
  raw: unknown,
  provider: 'acp' | 'codex' | 'claude' = 'acp',
): SubagentSessionEvent | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const update = asRecord(obj.update) ?? obj;
  const ts = nonEmptyString(update.timestamp, 40) ?? new Date().toISOString();

  // 1. Direct ACP subagent / delegation tool call or update
  const kind = nonEmptyString(update.sessionUpdate ?? update.type ?? update.kind, 64) ?? '';
  const title = nonEmptyString(update.title ?? update.name, 120);
  const rawInput = asRecord(update.rawInput ?? update.input);
  const rawOutput = asRecord(update.rawOutput ?? update.output);
  const meta = asRecord(update._meta ?? update.meta ?? obj._meta);

  const explicitSubagentId =
    nonEmptyString(update.subagentSessionId ?? update.childSessionId ?? update.taskId, 120) ??
    nonEmptyString(meta?.subagentSessionId ?? meta?.childSessionId ?? meta?.taskId, 120) ??
    nonEmptyString(rawOutput?.taskId ?? rawOutput?.task_id ?? rawOutput?.conversationId, 120);

  const parentCallId =
    nonEmptyString(update.parentToolCallId ?? update.parent_tool_use_id ?? update.toolCallId ?? update.id, 120) ??
    nonEmptyString(meta?.parentToolCallId ?? meta?.parent_tool_use_id, 120);

  const isDelegationTool =
    Boolean(title && /^(?:delegate_task|invoke_subagent|spawn_agent|subagent|task|agent)\b/i.test(title)) ||
    kind === 'subagent_session' ||
    kind === 'collabToolCall' ||
    kind === 'collab_tool_call';

  if (explicitSubagentId || isDelegationTool) {
    const subagentId =
      explicitSubagentId ??
      nonEmptyString(update.toolCallId ?? update.id, 120) ??
      nonEmptyString(rawInput?.taskId ?? rawInput?.task_id, 120);
    if (!subagentId) return null;

    const statusStr =
      nonEmptyString(update.status ?? rawOutput?.status ?? rawOutput?.workState, 40) ??
      (kind === 'tool_call' || kind === 'item/started' ? 'started' : kind === 'tool_result' ? 'completed' : null);

    const role =
      nonEmptyString(rawInput?.role ?? update.role ?? meta?.role ?? rawInput?.provider, 80) ??
      title;

    const summary =
      nonEmptyString(rawOutput?.summary ?? update.summary ?? rawInput?.task ?? rawInput?.prompt, 200);

    return {
      provider,
      subagentId,
      parentCallId,
      role,
      state: mapStatusToState(statusStr),
      summary,
      timestamp: ts,
    };
  }

  // 2. Claude stream-json child message linked via parent_tool_use_id
  const claudeParent = nonEmptyString(obj.parent_tool_use_id ?? update.parent_tool_use_id, 120);
  if (claudeParent) {
    const msgType = nonEmptyString(obj.type ?? update.type, 40);
    return {
      provider: 'claude',
      subagentId: claudeParent,
      parentCallId: claudeParent,
      role: nonEmptyString(update.role ?? obj.role, 64),
      state: msgType === 'result' ? 'completed' : 'updated',
      summary: nonEmptyString(update.summary ?? obj.subtype, 200),
      timestamp: ts,
    };
  }

  return null;
}
