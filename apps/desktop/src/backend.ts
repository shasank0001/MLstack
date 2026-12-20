import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DesktopRuntimePaths {
  daemonEntrypoint: string;
  staticDir: string;
}

export interface NodeRuntimeChoice {
  command: string;
  useElectronAsNode: boolean;
  version: string;
}

export interface DesktopBackendOptions {
  projectRoot?: string | null;
  staticDir?: string;
  daemonEntrypoint?: string;
  host?: string;
  port?: number;
  mockAcp?: boolean;
  nodeBin?: string;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  signal?: AbortSignal;
  onSpawned?: (stop: () => Promise<void>, pid: number) => void;
  onUnexpectedExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface DesktopBackendHandle {
  url: string;
  origin: string;
  port: number;
  token: string;
  pid: number;
  version: string;
  acpMode: 'antigravity' | 'mock';
  stop: () => Promise<void>;
}

const MAX_STDERR_BYTES = 8 * 1024;
const MAX_STDOUT_BYTES = 64 * 1024;
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 19;

function parseSemverTuple(raw: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isSupportedNodeVersion(raw: string): boolean {
  const parsed = parseSemverTuple(raw);
  if (!parsed) return false;
  const [major, minor] = parsed;
  return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
}

function isLoopbackUrl(raw: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    return null;
  }
  if (!parsed.port) return null;
  return parsed;
}

function redactSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join('[redacted]') : text;
}

function appendBounded(current: string, chunk: string, maxBytes: number): string {
  const combined = current + chunk;
  return combined.length > maxBytes ? combined.slice(combined.length - maxBytes) : combined;
}

/**
 * Resolve `mlstackd.js` and the built Workbench static directory for both
 * packaged Electron (`process.resourcesPath/mlstack`) and monorepo dev launches.
 */
export function resolveDesktopRuntimePaths(options: {
  isPackaged?: boolean;
  resourcesPath?: string;
  startDir?: string;
} = {}): DesktopRuntimePaths {
  if (options.isPackaged && options.resourcesPath) {
    return {
      daemonEntrypoint: join(options.resourcesPath, 'mlstack', 'dist', 'mlstackd.js'),
      staticDir: join(options.resourcesPath, 'mlstack', 'web'),
    };
  }
  let dir = resolve(options.startDir ?? dirname(fileURLToPath(import.meta.url)));
  for (let depth = 0; depth < 7; depth += 1) {
    const daemonEntrypoint = join(dir, 'dist', 'mlstackd.js');
    const staticDir = join(dir, 'apps', 'workbench', 'dist', 'web');
    if (existsSync(daemonEntrypoint) && existsSync(staticDir)) {
      return { daemonEntrypoint, staticDir };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('Could not locate dist/mlstackd.js and apps/workbench/dist/web. Run "npm run build" first.');
}

function probeNodeCandidate(command: string, useElectronAsNode: boolean): Promise<string | null> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (useElectronAsNode) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;

  return new Promise(resolveProbe => {
    execFile(
      command,
      ['-e', "import('node:sqlite').then(()=>process.stdout.write(process.versions.node)).catch(()=>process.exit(1))"],
      { timeout: 3000, maxBuffer: 4096, env },
      (error, stdout) => {
        if (error) {
          resolveProbe(null);
          return;
        }
        const version = String(stdout ?? '').trim();
        resolveProbe(isSupportedNodeVersion(version) ? version : null);
      },
    );
  });
}

/**
 * Prefer a verified system Node 22.19+ binary with `node:sqlite` so detached ML
 * training workers stay independent of Electron's binary or AppImage FUSE mounts.
 * Falls back to Electron's bundled Node (`ELECTRON_RUN_AS_NODE=1`) only if needed.
 */
export async function resolveNodeRuntime(override?: string): Promise<NodeRuntimeChoice> {
  const explicit = override ?? process.env.MLSTACK_NODE_BIN?.trim();
  if (explicit) {
    const version = await probeNodeCandidate(explicit, false);
    if (!version) {
      throw new Error(`Configured Node runtime "${explicit}" is unavailable, lacks node:sqlite, or is older than 22.19.0.`);
    }
    return { command: explicit, useElectronAsNode: false, version };
  }

  if (!process.versions.electron) {
    const version = await probeNodeCandidate(process.execPath, false);
    if (!version) {
      throw new Error(`Current Node runtime (${process.versions.node}) lacks node:sqlite or is older than 22.19.0.`);
    }
    return { command: process.execPath, useElectronAsNode: false, version };
  }

  for (const candidate of ['node', '/usr/local/bin/node', '/usr/bin/node']) {
    const version = await probeNodeCandidate(candidate, false);
    if (version) {
      return { command: candidate, useElectronAsNode: false, version };
    }
  }

  const electronVersion = await probeNodeCandidate(process.execPath, true);
  if (electronVersion) {
    return { command: process.execPath, useElectronAsNode: true, version: electronVersion };
  }

  throw new Error('Could not find Node.js >= 22.19.0 with node:sqlite (install Node 22.19+ or set MLSTACK_NODE_BIN).');
}

async function stopDaemonChild(child: ChildProcess, shutdownTimeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolveExit => {
    child.once('exit', () => resolveExit());
  });
  // PID-only SIGTERM (never -pid process group) so detached Engine training workers survive quit.
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already exited */
      }
    }
  }, Math.max(200, shutdownTimeoutMs));
  timer.unref();
  await exited;
  clearTimeout(timer);
}

/**
 * Spawn `mlstackd` as an independent loopback child process authenticated solely
 * with a fresh per-launch `desktop-admin` token piped over stdin.
 */
export async function startDesktopBackend(options: DesktopBackendOptions): Promise<DesktopBackendHandle> {
  const defaults = !options.daemonEntrypoint || !options.staticDir ? resolveDesktopRuntimePaths() : null;
  const daemonEntrypoint = resolve(options.daemonEntrypoint ?? defaults!.daemonEntrypoint);
  const staticDir = resolve(options.staticDir ?? defaults!.staticDir);
  const projectRoot = options.projectRoot ? resolve(options.projectRoot) : null;
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const startupTimeoutMs = Math.max(1000, options.startupTimeoutMs ?? 15_000);
  const shutdownTimeoutMs = Math.max(200, options.shutdownTimeoutMs ?? 5_000);

  if (!existsSync(daemonEntrypoint)) {
    throw new Error(`mlstackd entrypoint not found: ${daemonEntrypoint}`);
  }
  if (!existsSync(staticDir)) {
    throw new Error(`Workbench static bundle not found: ${staticDir}`);
  }

  if (options.signal?.aborted) {
    throw new Error('Desktop backend startup aborted.');
  }

  const runtime = await resolveNodeRuntime(options.nodeBin);
  if (options.signal?.aborted) {
    throw new Error('Desktop backend startup aborted.');
  }
  const token = randomBytes(32).toString('hex');

  const args = [
    daemonEntrypoint,
    ...(projectRoot ? ['--project', projectRoot] : ['--no-project']),
    '--host',
    host,
    '--port',
    String(port),
    '--static-dir',
    staticDir,
    '--admin-token-stdin',
    '--no-browser-local',
    '--require-auth-for-reads',
    '--json',
    ...(options.mockAcp ? ['--mock-acp'] : []),
  ];

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (runtime.useElectronAsNode) childEnv.ELECTRON_RUN_AS_NODE = '1';
  else delete childEnv.ELECTRON_RUN_AS_NODE;

  const child = spawn(runtime.command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: childEnv,
    detached: false,
  });

  if (!child.pid) {
    throw new Error('Failed to spawn mlstackd process.');
  }
  const pid = child.pid;

  let stderrBuf = '';
  let stdoutBuf = '';
  let stopped = false;
  let stopPromise: Promise<void> | null = null;

  const stop = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (!stopPromise) {
      stopPromise = stopDaemonChild(child, shutdownTimeoutMs).finally(() => {
        stopped = true;
      });
    }
    return stopPromise;
  };

  options.onSpawned?.(stop, pid);
  if (options.signal?.aborted) {
    await stop();
    throw new Error('Desktop backend startup aborted.');
  }

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderrBuf = appendBounded(stderrBuf, redactSecret(chunk, token), MAX_STDERR_BYTES);
  });

  // Pipe per-launch desktop-admin secret via stdin and close immediately.
  child.stdin?.on('error', () => {
    /* Handled via process exit / startup failure below. */
  });
  child.stdin?.end(`${token}\n`, 'utf8');

  try {
    const readyInfo = await new Promise<{ url: string; origin: string; port: number }>((resolveReady, rejectReady) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(deadline);
        child.removeListener('exit', onExit);
        child.removeListener('error', onError);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectReady(err);
      };
      const deadline = setTimeout(() => {
        fail(new Error(`Timed out waiting for mlstackd readiness. ${stderrBuf.trim()}`));
      }, startupTimeoutMs);

      const onAbort = () => {
        fail(new Error('Desktop backend startup aborted.'));
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        fail(
          new Error(`mlstackd exited during startup (code=${String(code)}, signal=${String(signal)}). ${stderrBuf.trim()}`),
        );
      };
      const onError = (err: Error) => {
        fail(new Error(`Failed to launch mlstackd: ${err.message}`));
      };

      child.once('exit', onExit);
      child.once('error', onError);
      options.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (settled) return;
        stdoutBuf = appendBounded(stdoutBuf, chunk, MAX_STDOUT_BYTES);
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('{')) continue;
          try {
            const parsed = JSON.parse(line) as { url?: unknown; port?: unknown };
            if (typeof parsed.url !== 'string') continue;
            const parsedUrl = isLoopbackUrl(parsed.url);
            if (!parsedUrl) {
              throw new Error(`mlstackd reported non-loopback URL: ${parsed.url}`);
            }
            settled = true;
            cleanup();
            resolveReady({
              url: parsedUrl.origin,
              origin: parsedUrl.origin,
              port: typeof parsed.port === 'number' && parsed.port > 0 ? parsed.port : Number(parsedUrl.port),
            });
            return;
          } catch (error) {
            if (error instanceof Error && error.message.includes('non-loopback')) {
              fail(error);
              return;
            }
          }
        }
      });
    });

    const healthDeadline = Date.now() + startupTimeoutMs;
    let version = '0.0.0';
    let acpMode: 'antigravity' | 'mock' = options.mockAcp ? 'mock' : 'antigravity';
    let healthy = false;

    while (Date.now() < healthDeadline) {
      if (options.signal?.aborted) {
        throw new Error('Desktop backend startup aborted.');
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`mlstackd exited before becoming healthy. ${stderrBuf.trim()}`);
      }
      try {
        const timeoutSignal = AbortSignal.timeout(1500);
        const fetchSignal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
        const res = await fetch(`${readyInfo.url}/api/health`, {
          headers: { 'X-MLStack-Token': token },
          signal: fetchSignal,
          redirect: 'error',
        });
        if (res.ok) {
          const json = (await res.json()) as { ok?: boolean; version?: string; acp_mode?: 'antigravity' | 'mock' };
          if (json.ok === true) {
            version = typeof json.version === 'string' ? json.version : version;
            acpMode = json.acp_mode === 'mock' ? 'mock' : 'antigravity';
            healthy = true;
            break;
          }
        }
      } catch {
        if (options.signal?.aborted) {
          throw new Error('Desktop backend startup aborted.');
        }
        /* Retry until deadline. */
      }
      await new Promise<void>(resolveWait => {
        const timer = setTimeout(() => {
          options.signal?.removeEventListener('abort', onAbortSleep);
          resolveWait();
        }, 100);
        const onAbortSleep = () => {
          clearTimeout(timer);
          resolveWait();
        };
        options.signal?.addEventListener('abort', onAbortSleep, { once: true });
      });
    }

    if (!healthy) {
      throw new Error(`Timed out polling /api/health on ${readyInfo.url}. ${stderrBuf.trim()}`);
    }
    if (options.mockAcp && acpMode !== 'mock') {
      throw new Error('Requested --mock-acp but mlstackd did not confirm mock mode.');
    }
    if (options.signal?.aborted) throw new Error('Desktop backend startup aborted.');
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`mlstackd exited before becoming healthy. ${stderrBuf.trim()}`);
    }
    child.once('exit', (code, signal) => {
      if (!stopPromise) options.onUnexpectedExit?.(code, signal);
    });

    return {
      url: readyInfo.url,
      origin: readyInfo.origin,
      port: readyInfo.port,
      token,
      pid,
      version,
      acpMode,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
