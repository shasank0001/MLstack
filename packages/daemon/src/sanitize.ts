import { createHash } from 'node:crypto';
import type { AgentTurnEvent, AgentTurnResult, AutoModeEvent } from '@mlstack/autonomy';
import { sanitizePublicLogText, sanitizePublicSecrets } from '@mlstack/cli';

/**
 * Sanitized turn event safe to expose to the local Web UI API and SSE streams.
 * Excludes hidden reasoning (`thought`), raw tool payloads (`input`/`output`), and raw status `detail`.
 */
export type SafeUiTurnEvent = { textOffset?: number } & (
  | { type: 'message'; text: string; timestamp: string }
  | { type: 'tool_call'; callId?: string; name: string; status?: string; timestamp: string }
  | { type: 'tool_result'; callId?: string; name?: string; timestamp: string }
  | { type: 'permission'; requestId?: string | number; action: string; allowed: boolean; reason: string; timestamp: string }
  | { type: 'status'; state: string; timestamp: string }
);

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
  if (event.type === 'provider_boundary_violation') {
    return {
      ...event,
      summary: boundSingleLineText(event.summary, 'Provider boundary violation detected.'),
      remedy: event.remedy ? boundSingleLineText(event.remedy, 'Verify provider permissions before resuming.') : null,
    };
  }
  if (event.type === 'isolation_degraded') {
    return {
      ...event,
      fallback_reason: boundSingleLineText(event.fallback_reason, 'Worker isolation unavailable.'),
      remedy: boundSingleLineText(event.remedy, 'Enable Linux bwrap isolation.'),
    };
  }
  return event;
}

// ACP titles can contain command lines. Preserve only simple operation labels.
function toolLabel(name: string): string {
  return /^(?:inspect [\w.-]{1,48}|inspect_workspace|read_file|write_file|read|edit|search|execute|fetch|tool)$/i.test(name)
    ? name : 'Tool';
}

export function publicText(text: string): string {
  if (containsRawAcpFailure(text)) return '[Agent diagnostic withheld]';
  return sanitizePublicSecrets(text);
}

/**
 * Browser-safe text redaction for run diagnostics, errors, diffs, logs, and event payloads.
 * Unified with `@mlstack/cli`'s `sanitizePublicLogText` (PEM, provider tokens, JWTs, URL/DB userinfo, host paths).
 */
export function sanitizeBrowserText(text: string): string {
  if (containsRawAcpFailure(text)) return '[Agent diagnostic withheld]';
  return sanitizePublicLogText(text);
}

function publicId(id: string): string {
  return createHash('sha256').update(String(id)).digest('hex').slice(0, 16);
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
        text: publicText(event.text),
        timestamp: event.timestamp,
      };
    case 'tool_call':
      return {
        type: 'tool_call',
        ...(event.callId !== undefined ? { callId: publicId(event.callId) } : {}),
        name: toolLabel(event.name),
        ...(event.status && ['pending', 'in_progress', 'completed', 'failed'].includes(event.status) ? { status: event.status } : {}),
        timestamp: event.timestamp,
      };
    case 'tool_result':
      return {
        type: 'tool_result',
        ...(event.callId !== undefined ? { callId: publicId(event.callId) } : {}),
        ...(event.name !== undefined ? { name: toolLabel(event.name) } : {}),
        timestamp: event.timestamp,
      };
    case 'permission':
      return {
        type: 'permission',
        action: /^(read|write|edit|execute|unknown|read workspace state|edit repository files)(?:$|:)/i.exec(event.action)?.[1] ?? 'tool request',
        allowed: Boolean(event.allowed),
        reason: event.allowed ? 'Permitted by host policy' : 'Blocked by host policy',
        timestamp: event.timestamp,
      };
    case 'status':
      return {
        type: 'status',
        state: ['session_started', 'auth_required', 'initialization_failed'].includes(event.state) ? event.state : 'update',
        timestamp: event.timestamp,
      };
    default:
      return null;
  }
}

// Keep unfinished tokens and credential prefixes across ACP chunk boundaries.
// The HTTP summary is authoritative for the last (possibly unterminated) token.
export function createUiEventStream() {
  let pending = '';
  return (event: AgentTurnEvent, final = false): SafeUiTurnEvent | null => {
    if (event.type !== 'message') return sanitizeUiTurnEvent(event);
    pending += event.text;
    let boundary = pending.length;
    while (!final && boundary && !/\s/.test(pending[boundary - 1]!)) boundary--;
    if (!boundary) return null;
    const prefix = pending.slice(0, boundary);
    if (/(?:bearer|api[_-]?key|password|secret|token)\s*[:=]?\s*$/i.test(prefix)) return null;
    pending = pending.slice(boundary);
    return sanitizeUiTurnEvent({ ...event, text: prefix });
  };
}

// One closure per adapter invocation. After an error, abort or normal return,
// even a provider that retained its callback cannot publish into a later turn.
export async function streamAutoModeTurn(
  run: (emit: (event: AgentTurnEvent) => void) => Promise<AgentTurnResult>,
  publish: (event: SafeUiTurnEvent) => void,
  signal?: AbortSignal,
): Promise<AgentTurnResult> {
  let project: ReturnType<typeof createUiEventStream> | undefined = createUiEventStream();
  try {
    const result = await run(event => {
      if (!project || signal?.aborted) return;
      if (event.type === 'tool_call' || event.type === 'tool_result' || event.type === 'permission') {
        const flushed = project({ type: 'message', text: '', timestamp: event.timestamp }, true);
        if (flushed) publish(flushed);
      }
      const safe = project(event);
      if (safe) publish(safe);
    });
    if (!signal?.aborted && (result.status === 'completed' || result.status === 'proposed')) {
      const tail = project({ type: 'message', text: '', timestamp: new Date().toISOString() }, true);
      if (tail) publish(tail);
    }
    return result;
  } finally {
    project = undefined;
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
  const events = result.events ?? fallbackEvents;
  // Never return a second, chunk-split copy of the visible text.
  const safeSummary =
    result.status === 'failed' || result.status === 'timeout' || result.status === 'cancelled'
      ? SAFE_TURN_FAILURE_SUMMARIES[result.status]
      : publicText(result.summary);
  // Only index a stream that matches the authoritative, already redacted answer.
  // Missing or rewritten streams keep the legacy grouped display.
  const stream = events.map(e => e.type === 'message' ? e.text : '').join('');
  const aligned = stream.length > 0 && stream.trim() === safeSummary;
  let offset = stream.trimStart().length - stream.length;
  const safeEvents: SafeUiTurnEvent[] = [];
  for (const event of events) {
    if (event.type === 'message') {
      offset += event.text.length;
      continue;
    }
    const safe = sanitizeUiTurnEvent(event);
    if (!safe) continue;
    if (aligned && safe.type !== 'status') safe.textOffset = Math.min(safeSummary.length, Math.max(0, offset));
    safeEvents.push(safe);
  }
  return {
    result: {
      summary: safeSummary,
      status: result.status,
      events: safeEvents,
    },
    events: safeEvents,
  };
}
