import type { AgentTurnEvent, AgentTurnResult, AutoModeEvent } from '@mlstack/autonomy';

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

const SAFE_TURN_FAILURE_SUMMARIES: Record<'failed' | 'timeout' | 'cancelled', string> = {
  failed: 'Agent turn failed due to an agent process or protocol error.',
  timeout: 'Agent turn timed out before completing.',
  cancelled: 'Agent turn was cancelled.',
};

const MAX_PUBLIC_REASON_CHARS = 240;

function boundSingleLineText(raw: string, fallback: string): string {
  const singleLine = raw.replace(/[\r\n]+/g, ' ').trim();
  if (!singleLine) return fallback;
  if (singleLine.length <= MAX_PUBLIC_REASON_CHARS) return singleLine;
  return `${singleLine.slice(0, MAX_PUBLIC_REASON_CHARS - 3)}...`;
}

function containsRawAcpFailure(text: string): boolean {
  return /ACP\s+(RPC|subprocess|process)\s+error|ACP\s+subprocess\s+exited|Antigravity\s+ACP\s+turn\s+failed/i.test(text);
}

export function sanitizePublicFailureMessage(context: 'chat_turn' | 'auto_mode' | 'proposal'): string {
  switch (context) {
    case 'chat_turn':
      return 'Interactive agent turn failed due to an internal adapter error.';
    case 'auto_mode':
      return 'Auto Mode stopped due to an internal execution error.';
    case 'proposal':
      return 'Proposal could not be dispatched due to an execution error.';
  }
}

export function sanitizeAutoModeError(_error: unknown): string {
  return sanitizePublicFailureMessage('auto_mode');
}

export function sanitizeAutoModeEvent(event: AutoModeEvent): AutoModeEvent {
  if (event.type === 'proposal_rejected') {
    const safeErr = containsRawAcpFailure(event.error)
      ? sanitizePublicFailureMessage('proposal')
      : boundSingleLineText(event.error, sanitizePublicFailureMessage('proposal'));
    return { ...event, error: safeErr };
  }
  if (event.type === 'paused' || event.type === 'stopped') {
    const safeReason = containsRawAcpFailure(event.reason)
      ? sanitizePublicFailureMessage('auto_mode')
      : boundSingleLineText(event.reason, event.type);
    return { ...event, reason: safeReason };
  }
  return event;
}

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
  const safeSummary =
    result.status === 'failed' || result.status === 'timeout' || result.status === 'cancelled'
      ? SAFE_TURN_FAILURE_SUMMARIES[result.status]
      : result.summary;
  return {
    result: {
      summary: safeSummary,
      status: result.status,
      events: safeEvents,
    },
    events: safeEvents,
  };
}
