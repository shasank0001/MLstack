import { readFileSync } from 'node:fs';
import type { ProcessIdentity } from './types.js';

export function readProcessStat(pid: number) {
  const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
  // Linux encloses the process name in parentheses, and the name itself may contain spaces or parentheses.
  const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/);
  return {
    state: fields[0],
    parent: Number(fields[1]),
    group: Number(fields[2]),
    session: Number(fields[3]),
    userTicks: Number(fields[11]),
    systemTicks: Number(fields[12]),
    childUserTicks: Number(fields[13] ?? 0),
    childSystemTicks: Number(fields[14] ?? 0),
    start: fields[19],
  };
}

export function identity(pid: number): ProcessIdentity | null {
  try {
    const { state, start } = readProcessStat(pid);
    if (state === 'Z' || !start) return null;
    return { pid, start, boot: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() };
  } catch { return null; }
}

export function alive(ref: ProcessIdentity | null): boolean {
  if (!ref) return false;
  const current = identity(ref.pid);
  return !!current && current.start === ref.start && current.boot === ref.boot;
}
