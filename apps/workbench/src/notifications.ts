import type { LedgerEvent, MlstackDesktopBridge } from './types.js';

export type NotificationKind = 'ok' | 'warn' | 'danger' | 'info';

export interface WorkbenchNotification {
  id: string;
  dedupeKey: string;
  kind: NotificationKind;
  title: string;
  body: string;
  studyId?: string | null;
  timestamp: string;
}

const STALE_EVENT_WINDOW_MS = 30_000;

export function stopTone(reason: string): NotificationKind {
  if (['budget_exhausted', 'max_turns_reached', 'idle'].includes(reason)) return 'ok';
  if (['aborted', 'returned_to_interactive', 'study_inactive'].includes(reason)) return 'info';
  return /error|fail|violation|unreconciled|isolation_unavailable/.test(reason) ? 'danger' : 'warn';
}

export function classifyAutoModeSseNotification(
  payload: {
    study_id?: string | null;
    event?: { type?: string; reason?: string; timestamp?: string } | null;
  },
  studyTitle?: string | null,
): WorkbenchNotification | null {
  const ev = payload?.event;
  if (!ev || typeof ev.type !== 'string') return null;
  const label = studyTitle?.trim() || payload.study_id || 'Study';
  const timestamp = typeof ev.timestamp === 'string' && ev.timestamp ? ev.timestamp : new Date().toISOString();
  if (ev.type === 'paused') {
    const reason = typeof ev.reason === 'string' && ev.reason.trim() ? ev.reason.trim() : 'Paused awaiting review or steering.';
    return {
      id: `auto-paused-${payload.study_id ?? 'x'}-${timestamp}`,
      dedupeKey: `auto:paused:${payload.study_id ?? 'x'}:${timestamp}`,
      kind: 'warn',
      title: 'Auto Mode Paused',
      body: `${label}: ${reason}`,
      studyId: payload.study_id ?? null,
      timestamp,
    };
  }
  if (ev.type === 'stopped') {
    const reason = typeof ev.reason === 'string' && ev.reason.trim() ? ev.reason.trim() : 'stopped';
    const kind = stopTone(reason);
    return {
      id: `auto-stopped-${payload.study_id ?? 'x'}-${timestamp}`,
      dedupeKey: `auto:stopped:${payload.study_id ?? 'x'}:${reason}:${timestamp}`,
      kind,
      title: kind === 'ok' ? 'Auto Mode Finished' : 'Auto Mode Stopped',
      body: `${label}: ${reason.replaceAll('_', ' ')}`,
      studyId: payload.study_id ?? null,
      timestamp,
    };
  }
  return null;
}

export function classifyLedgerSseNotification(
  ev: LedgerEvent,
  studyTitle?: string | null,
  nowMs = Date.now(),
): WorkbenchNotification | null {
  const rawTs = ev.created_at ?? ev.timestamp;
  if (rawTs) {
    const parsedMs = Date.parse(rawTs);
    if (Number.isFinite(parsedMs) && parsedMs < nowMs - STALE_EVENT_WINDOW_MS) {
      return null;
    }
  }
  const timestamp = typeof rawTs === 'string' && rawTs ? rawTs : new Date(nowMs).toISOString();
  const studyId = ev.study_id ?? (ev.type.startsWith('study.') ? ev.aggregate_id : null);
  const label = studyTitle?.trim() || studyId || 'Study';
  const payload =
    ev.payload && typeof ev.payload === 'object' && !Array.isArray(ev.payload)
      ? (ev.payload as Record<string, unknown>)
      : {};

  if (ev.type === 'job.failed' || ev.type === 'job.exited') {
    const failed = ev.type === 'job.failed';
    const run = ev.run_id ?? ev.aggregate_id;
    return {
      id: 'ledger-job-' + ev.seq,
      dedupeKey: 'ledger:' + ev.seq + ':job',
      kind: failed ? 'warn' : 'info',
      title: failed ? 'Job needs attention' : 'Job exited',
      body: label + ' · ' + run,
      studyId,
      timestamp,
    };
  }

  if (ev.type === 'study.unlock_proposed') {
    const reason = typeof payload.reason === 'string' && payload.reason.trim()
      ? payload.reason.trim()
      : 'An immutable-path unlock requires human review.';
    return {
      id: `ledger-unlock-${ev.seq}`,
      dedupeKey: `ledger:${ev.seq}:unlock_proposed`,
      kind: 'warn',
      title: 'Unlock Proposal Ready',
      body: `${label}: ${reason}`,
      studyId,
      timestamp,
    };
  }

  if (ev.type === 'study.status_changed') {
    const status = typeof payload.status === 'string' ? payload.status : '';
    const reason = typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason.trim() : '';
    if (status === 'paused_awaiting_approval') {
      return {
        id: `ledger-status-${ev.seq}`,
        dedupeKey: `ledger:${ev.seq}:status:${status}`,
        kind: 'warn',
        title: 'Unlock Approval Required',
        body: `${label}: ${reason || 'Paused awaiting human unlock approval.'}`,
        studyId,
        timestamp,
      };
    }
    if (status === 'paused') {
      return {
        id: `ledger-status-${ev.seq}`,
        dedupeKey: `ledger:${ev.seq}:status:${status}`,
        kind: 'warn',
        title: 'Study Paused',
        body: `${label}: ${reason || 'Study paused.'}`,
        studyId,
        timestamp,
      };
    }
    if (status === 'stopped' || status === 'completed') {
      return {
        id: `ledger-status-${ev.seq}`,
        dedupeKey: `ledger:${ev.seq}:status:${status}`,
        kind: status === 'completed' ? 'ok' : 'info',
        title: status === 'completed' ? 'Study Completed' : 'Study Stopped',
        body: `${label}: ${reason || status}`,
        studyId,
        timestamp,
      };
    }
  }

  return null;
}

export function getDesktopBridge(): MlstackDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as { mlstackDesktop?: MlstackDesktopBridge }).mlstackDesktop;
  return bridge && typeof bridge === 'object' ? bridge : null;
}

export function dispatchBrowserNotification(
  note: WorkbenchNotification,
  enabled: boolean,
): boolean {
  if (!enabled || typeof window === 'undefined') return false;
  const bridge = getDesktopBridge();
  if (bridge?.notify) {
    try {
      void bridge.notify({ title: note.title, body: note.body });
      return true;
    } catch {
      return false;
    }
  }
  const NotificationCtor = window.Notification;
  if (typeof NotificationCtor !== 'function') return false;
  if (NotificationCtor.permission !== 'granted') return false;
  try {
    new NotificationCtor(note.title, { body: note.body, tag: note.dedupeKey });
    return true;
  } catch {
    return false;
  }
}

export async function requestBrowserNotificationPermission(): Promise<'granted' | 'denied' | 'default' | 'unsupported'> {
  if (typeof window === 'undefined') return 'unsupported';
  if (getDesktopBridge()?.notify) return 'granted';
  const NotificationCtor = window.Notification;
  if (typeof NotificationCtor !== 'function') return 'unsupported';
  if (NotificationCtor.permission === 'granted' || NotificationCtor.permission === 'denied') {
    return NotificationCtor.permission;
  }
  if (typeof NotificationCtor.requestPermission !== 'function') {
    return NotificationCtor.permission ?? 'default';
  }
  try {
    return await NotificationCtor.requestPermission();
  } catch {
    return 'denied';
  }
}
