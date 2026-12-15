import type { AgentTurnEvent, AgentTurnResult } from '@mlstack/autonomy';

/**
 * Sanitized turn event safe to expose to the local Web UI API and SSE streams.
 * Excludes hidden reasoning (`thought`), raw tool payloads (`input`/`output`), and raw status `detail`.
 */
export type SafeUiTurnEvent =
  | { type: 'message'; text: string; timestamp: string }
  | { type: 'tool_call'; callId?: string; name: string; status?: string; timestamp: string }
  | { type: 'tool_result'; callId?: string; name?: string; timestamp: string }
  | { type: 'permission'; requestId?: string | number; action: string; allowed: boolean; reason: string; timestamp: string }
  | { type: 'status'; state: string; timestamp: string };

export function sanitizeUiTurnEvent(event: AgentTurnEvent): SafeUiTurnEvent | null {
  if (!event || typeof event !== 'object') return null;
  switch (event.type) {
    case 'thought':
      // Never leak hidden reasoning chunks to the web UI API or SSE stream.
      return null;
    case 'message':
      return {
        type: 'message',
        text: event.text,
        timestamp: event.timestamp,
      };
    case 'tool_call':
      return {
        type: 'tool_call',
        ...(event.callId !== undefined ? { callId: event.callId } : {}),
        name: event.name,
        ...(event.status !== undefined ? { status: event.status } : {}),
        timestamp: event.timestamp,
      };
    case 'tool_result':
      return {
        type: 'tool_result',
        ...(event.callId !== undefined ? { callId: event.callId } : {}),
        ...(event.name !== undefined ? { name: event.name } : {}),
        timestamp: event.timestamp,
      };
    case 'permission':
      return {
        type: 'permission',
        ...(event.requestId !== undefined ? { requestId: event.requestId } : {}),
        action: event.action,
        allowed: Boolean(event.allowed),
        reason: event.reason,
        timestamp: event.timestamp,
      };
    case 'status':
      return {
        type: 'status',
        state: event.state,
        timestamp: event.timestamp,
      };
    default:
      return null;
  }
}

export function sanitizeUiTurnEvents(events: AgentTurnEvent[] | undefined): SafeUiTurnEvent[] {
  if (!Array.isArray(events)) return [];
  const out: SafeUiTurnEvent[] = [];
  for (const ev of events) {
    const safe = sanitizeUiTurnEvent(ev);
    if (safe) out.push(safe);
  }
  return out;
}

export function sanitizeInteractiveTurnResult(
  result: AgentTurnResult,
  fallbackEvents: AgentTurnEvent[],
): {
  result: { summary: string; status: AgentTurnResult['status']; events: SafeUiTurnEvent[] };
  events: SafeUiTurnEvent[];
} {
  const safeEvents = sanitizeUiTurnEvents(result.events ?? fallbackEvents);
  return {
    result: {
      summary: result.summary,
      status: result.status,
      events: safeEvents,
    },
    events: safeEvents,
  };
}
