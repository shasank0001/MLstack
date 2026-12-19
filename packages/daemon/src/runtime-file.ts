import { randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface DaemonRuntimeMetadata {
  instance_id: string;
  pid: number;
  url: string;
  host: string;
  port: number;
  auth_version: 1;
  coordinator_token: string;
  started_at: string;
  project_root: string | null;
  headless: boolean;
}

const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });

export function daemonStateDir(): string {
  const base = process.env.XDG_STATE_HOME || join(homedir(), '.local/state');
  return join(base, 'mlstack');
}

export function daemonRuntimeFilePath(): string {
  return join(daemonStateDir(), 'daemon-runtime.json');
}

function validateOwnerOnlyStateDir(dir: string): boolean {
  if (!dir || dir === '/' || resolve(dir) !== dir || /[\p{Cc}\p{Cf}\p{Cs}\uFFFD]/u.test(dir)) {
    return false;
  }
  for (let path = dir; path !== '/'; path = dirname(path)) {
    const info = stat(path);
    if (info && (!info.isDirectory() || (info.uid !== 0n && Number(info.uid) !== process.getuid!()) || ((info.mode & 0o022n) && !(info.mode & 0o1000n)))) {
      return false;
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = stat(dir);
  if (!info || !info.isDirectory() || Number(info.uid) !== process.getuid!() || (info.mode & 0o777n) !== 0o700n) {
    return false;
  }
  return true;
}

/**
 * Atomically publish owner-only (0600) daemon discovery metadata outside the repository.
 * Carries ONLY the `coordinator` token (never `desktop-admin` or `browser-local`).
 */
export function writeDaemonRuntimeMetadata(meta: DaemonRuntimeMetadata): string | null {
  try {
    const dir = daemonStateDir();
    if (!validateOwnerOnlyStateDir(dir)) return null;
    const target = join(dir, 'daemon-runtime.json');
    const existing = stat(target);
    if (existing && (!existing.isFile() || existing.nlink !== 1n || Number(existing.uid) !== process.getuid!() || (existing.mode & 0o777n) !== 0o600n)) {
      return null;
    }
    const tmp = join(dir, `.daemon-runtime-${randomUUID()}.tmp`);
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(meta), 'utf8');
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
    return target;
  } catch {
    return null;
  }
}

export function readDaemonRuntimeFile(): DaemonRuntimeMetadata | null {
  try {
    const target = daemonRuntimeFilePath();
    const info = stat(target);
    if (!info || !info.isFile() || info.nlink !== 1n || Number(info.uid) !== process.getuid!() || (info.mode & 0o777n) !== 0o600n) {
      return null;
    }
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as Partial<DaemonRuntimeMetadata>;
    if (
      typeof parsed.instance_id !== 'string' ||
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.url !== 'string' ||
      typeof parsed.host !== 'string' ||
      typeof parsed.port !== 'number' ||
      parsed.auth_version !== 1 ||
      typeof parsed.coordinator_token !== 'string' ||
      parsed.coordinator_token.length < 16 ||
      (typeof parsed.project_root !== 'string' && parsed.project_root !== null)
    ) {
      return null;
    }
    return parsed as DaemonRuntimeMetadata;
  } catch {
    return null;
  }
}

export function removeDaemonRuntimeMetadata(instanceId: string): void {
  try {
    const current = readDaemonRuntimeFile();
    if (current && current.instance_id === instanceId) {
      rmSync(daemonRuntimeFilePath(), { force: true });
    }
  } catch {
    /* Best-effort cleanup. */
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
