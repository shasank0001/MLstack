import type { WakeupEvent } from '@mlstack/engine';

export {
  currentWakeupOffset,
  readEventWakeups,
  readNewWakeups,
  type EventWakeupReadResult,
  type WakeupEvent,
  type WakeupReadResult,
} from '@mlstack/engine';

export function formatWakeupNotification(ev: WakeupEvent): { text: string; level: 'info' | 'warning' } {
  if (ev.event === 'watchdog.triggered') {
    const tag = ev.code ?? 'watchdog';
    const run = ev.run_id ?? 'run';
    return {
      level: 'warning',
      text: `MLStack Tier ${ev.tier ?? 1} watchdog (${tag}) stopped ${run}: ${ev.reason ?? 'threshold exceeded'}`,
    };
  }
  if (ev.event === 'run.settled') {
    const run = ev.run_id ?? 'run';
    const status = ev.status ?? 'settled';
    const flags = ev.flags?.length ? ` [${ev.flags.join(', ')}]` : '';
    return {
      level: status === 'completed' ? 'info' : 'warning',
      text: `MLStack ${run} ${status}${flags}`,
    };
  }
  return {
    level: 'info',
    text: `MLStack event ${ev.event}${ev.run_id ? ` (${ev.run_id})` : ''}`,
  };
}
