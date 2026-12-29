import type { ChatMessage } from './types.js';

type Call = { kind: 'tool'; name: string; running: boolean; result?: string };
type Decision = { kind: 'permission'; name: string; allowed: boolean };
export type ActivityGroup = { offset: number; rows: (Call | Decision)[] };

// A result updates its original call in place, even if narration has continued.
export function chatTimeline(message: ChatMessage): ActivityGroup[] {
  const calls = new Map<string, Call>();
  const groups: ActivityGroup[] = [];
  let streamed = 0;
  for (const event of message.events ?? []) {
    if (event.type === 'message') {
      streamed += event.text?.length ?? 0;
      continue;
    }
    if (event.type === 'status') continue;
    let row: Call | Decision;
    if (event.type === 'permission') {
      row = { kind: 'permission', name: event.action ?? 'tool request', allowed: Boolean(event.allowed) };
    } else {
      const existing = event.callId ? calls.get(event.callId) : undefined;
      row = existing ?? { kind: 'tool', name: event.name ?? 'Tool', running: message.status === 'running' };
      if (event.status === 'failed' || event.status === 'completed') row.result = event.status;
      if (event.type === 'tool_result') row.result ??= 'Result received';
      if (row.result) row.running = false;
      if (existing) continue;
      if (event.callId) calls.set(event.callId, row);
    }
    const previous = groups.at(-1);
    const offset = Math.max(previous?.offset ?? 0, Math.min(message.text.length, event.textOffset ?? streamed));
    if (previous && !message.text.slice(previous.offset, offset).trim()) previous.rows.push(row);
    else groups.push({ offset, rows: [row] });
  }
  return groups;
}
