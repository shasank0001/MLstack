import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { EventRecord, Store } from './store.js';

export interface WakeupEvent {
  seq?: number;
  timestamp: string;
  event: string;
  run_id?: string;
  study_id?: string;
  job_id?: string;
  status?: string;
  tier?: 1 | 2;
  code?: string;
  reason?: string;
  flags?: string[];
}

export interface EventWakeupReadResult {
  events: WakeupEvent[];
  nextSeq: number;
}

/**
 * Multi-consumer, SQLite-backed wakeup cursor over `events.seq`.
 * Enables concurrent local/remote watchers in v1.1+/v2 without byte-offset file contention.
 */
export function readEventWakeups(store: Store, sinceSeq: number, limit = 100): EventWakeupReadResult {
  const rows: EventRecord[] = store.events({ since_seq: sinceSeq, limit });
  if (rows.length === 0) return { events: [], nextSeq: sinceSeq };
  const events: WakeupEvent[] = [];
  for (const row of rows) {
    const p = (row.payload && typeof row.payload === 'object' ? row.payload : {}) as Record<string, unknown>;
    if (row.type === 'watchdog.triggered') {
      events.push({
        seq: row.seq,
        timestamp: row.created_at,
        event: 'watchdog.triggered',
        run_id: typeof p.run_id === 'string' ? p.run_id : row.aggregate_id,
        tier: p.tier === 1 || p.tier === 2 ? p.tier : 1,
        code: typeof p.code === 'string' ? p.code : undefined,
        reason: typeof p.reason === 'string' ? p.reason : undefined,
      });
    } else if (row.type === 'job.exited' || row.type === 'job.failed') {
      const wd = p.watchdog_trigger as { tier?: 1 | 2; code?: string; reason?: string } | null | undefined;
      events.push({
        seq: row.seq,
        timestamp: row.created_at,
        event: 'run.settled',
        job_id: row.aggregate_id,
        run_id: typeof p.run_id === 'string' ? p.run_id : undefined,
        status: row.type === 'job.failed' ? 'failed' : (p.code === 0 ? 'completed' : 'failed'),
        reason: typeof p.reason === 'string' ? p.reason : undefined,
        flags: wd?.code ? [`watchdog:${wd.code}`] : undefined,
      });
    } else if (row.type === 'study.candidate_promoted' || row.type === 'study.unlock_proposed' || row.type === 'study.status_changed') {
      events.push({
        seq: row.seq,
        timestamp: row.created_at,
        event: row.type,
        study_id: row.aggregate_id,
        run_id: typeof p.promoted_run_id === 'string' ? p.promoted_run_id : undefined,
        reason: typeof p.reason === 'string' ? p.reason : undefined,
      });
    }
  }
  return { events, nextSeq: rows.at(-1)!.seq };
}

export interface WakeupReadResult {
  events: WakeupEvent[];
  nextOffset: number;
}

/**
 * Tail `.mlstack/wakeups.jsonl` from a byte offset without re-reading earlier notifications.
 * Tolerates partial trailing writes and file truncation/rotation safely.
 */
export function readNewWakeups(stateDir: string | undefined, fromOffset: number, maxBytes = 65536): WakeupReadResult {
  if (!stateDir) return { events: [], nextOffset: fromOffset };
  const filePath = join(stateDir, 'wakeups.jsonl');
  if (!existsSync(filePath)) return { events: [], nextOffset: 0 };
  let size: number;
  try {
    size = statSync(filePath).size;
  } catch {
    return { events: [], nextOffset: fromOffset };
  }
  const offset = size < fromOffset ? 0 : fromOffset;
  if (size <= offset) return { events: [], nextOffset: offset };

  const toRead = Math.min(size - offset, maxBytes);
  const buf = Buffer.alloc(toRead);
  const fd = openSync(filePath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = readSync(fd, buf, 0, toRead, offset);
  } finally {
    closeSync(fd);
  }
  if (bytesRead <= 0) return { events: [], nextOffset: offset };

  const slice = buf.subarray(0, bytesRead);
  const lastNewlineByte = slice.lastIndexOf(0x0a);
  if (lastNewlineByte === -1) {
    // If the buffer filled up with no newline at all, advance past the oversized corrupt/long chunk
    // so wakeup delivery never stalls permanently.
    if (bytesRead >= maxBytes) {
      return { events: [], nextOffset: offset + bytesRead };
    }
    // Wait for trailing newline to complete the JSONL line.
    return { events: [], nextOffset: offset };
  }
  const complete = slice.subarray(0, lastNewlineByte).toString('utf8');
  const consumedBytes = lastNewlineByte + 1;
  const events: WakeupEvent[] = [];
  for (const line of complete.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as WakeupEvent;
      if (parsed && typeof parsed === 'object' && typeof parsed.event === 'string') {
        events.push(parsed);
      }
    } catch { /* Skip malformed line. */ }
  }
  return { events, nextOffset: offset + consumedBytes };
}

export function currentWakeupOffset(stateDir: string | undefined): number {
  if (!stateDir) return 0;
  const filePath = join(stateDir, 'wakeups.jsonl');
  if (!existsSync(filePath)) return 0;
  try { return statSync(filePath).size; } catch { return 0; }
}
