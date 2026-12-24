import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateStudyReadiness, Store } from '@mlstack/engine';
import type {
  DaemonAutoModeStatusSnapshot,
  DaemonAutoModeStopResult,
  DaemonHealthProbe,
  StudyAutoLaunchOptions,
} from '@mlstack/cli';
import {
  isProcessAlive,
  readDaemonRuntimeFile,
  removeDaemonRuntimeMetadata,
  type DaemonRuntimeMetadata,
} from './runtime-file.js';
import { createDaemonServer } from './server.js';

function normalizeBaseUrl(url: string): string {
  const parsed = new URL(url.trim());
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Expected an HTTP(S) daemon URL without credentials, query, or fragment');
  }
  return parsed.href.replace(/\/+$/, '');
}

async function fetchDaemonJson<T>(
  baseUrl: string,
  path: string,
  token: string | undefined,
  init: RequestInit = {},
): Promise<T> {
  const normalized = normalizeBaseUrl(baseUrl);
  const headers = new Headers(init.headers ?? {});
  if (token) headers.set('X-MLStack-Token', token);
  if (init.method && init.method !== 'GET' && init.method !== 'HEAD') {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${normalized}${path}`, {
    ...init,
    headers,
    // Never follow redirects when sending daemon auth tokens.
    redirect: 'manual',
    signal: init.signal ?? AbortSignal.timeout(10_000),
  });
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => {});
    throw Object.assign(
      new Error(`Daemon request to ${path} returned unexpected redirect (${res.status}); refusing to follow redirects`),
      { statusCode: res.status },
    );
  }
  if (!res.ok && path === '/api/health') {
    await res.body?.cancel();
    throw new Error(`Daemon health check failed (HTTP ${res.status})`);
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    if (res.ok) throw new Error(`Invalid JSON response at ${path}`);
    parsed = { error: text || `HTTP ${res.status}` };
  }
  if (!res.ok) {
    const msg =
      parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : `Daemon request failed (${res.status})`;
    throw Object.assign(new Error(msg), { statusCode: res.status });
  }
  return parsed as T;
}

async function probeDaemonHealth(url: string, token?: string, timeoutMs = 2500) {
  const health = await fetchDaemonJson<{ ok?: boolean; acp_mode?: string }>(url, '/api/health', token, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (health?.ok !== true) throw new Error('Unhealthy daemon response from /api/health');
  return health;
}

function assertRequestedAcpMode(
  options: Pick<StudyAutoLaunchOptions, 'mockAcp'>,
  health: { acp_mode?: string },
  daemonUrl: string,
): void {
  if (!options.mockAcp) return;
  if (health.acp_mode !== 'mock') {
    const advertised = health.acp_mode ?? 'unknown';
    throw new Error(
      `Refusing to start Auto Mode with --mock-acp: daemon at ${daemonUrl} advertises acp_mode="${advertised}" instead of "mock" (no provider substitution).`,
    );
  }
}

/**
 * Read owner-only `daemon-runtime.json` and confirm the daemon PID is alive and reachable.
 * Authenticates `/api/health` with the discovered `coordinator_token` (required by strict-auth desktop daemons)
 * and never follows HTTP redirects.
 */
export async function readDaemonRuntimeMetadata(): Promise<DaemonRuntimeMetadata | null> {
  const meta = readDaemonRuntimeFile();
  if (!meta) return null;
  if (!isProcessAlive(meta.pid)) return null;
  try {
    await probeDaemonHealth(meta.url, meta.coordinator_token);
  } catch {
    return null;
  }
  return meta;
}

async function findRegisteredProjectId(
  baseUrl: string,
  token: string | undefined,
  projectRoot: string,
): Promise<string | null> {
  const registry = await fetchDaemonJson<{
    launch: string | null;
    projects: Array<{ id: string; root: string; online: boolean }>;
  }>(baseUrl, '/api/projects', token);
  const existing = registry.projects.find(p => p.root === projectRoot);
  return existing ? existing.id : null;
}

async function resolveProjectId(
  baseUrl: string,
  token: string | undefined,
  projectRoot: string,
): Promise<string> {
  const existing = await findRegisteredProjectId(baseUrl, token, projectRoot);
  if (existing) return existing;
  const created = await fetchDaemonJson<{ id: string }>(baseUrl, '/api/projects', token, {
    method: 'POST',
    body: JSON.stringify({ root: projectRoot, confirmed: true }),
  });
  return created.id;
}

function resolveDaemonEntrypoint(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // Compiled root wrapper: <repoRoot>/dist/mlstackd.js (registers Antigravity ACP + sinks + comparator)
  const rootWrapper = resolve(here, '../../../dist/mlstackd.js');
  if (existsSync(rootWrapper)) return rootWrapper;
  // Standalone workspace fallback: packages/daemon/dist/bin.js
  return resolve(here, './bin.js');
}

interface DetachedLaunchOptions {
  /** Override the wrapper and time limits for offline process tests. */
  daemonEntrypoint?: string;
  startupTimeoutMs?: number;
  startupPollIntervalMs?: number;
  shutdownGraceMs?: number;
  shutdownKillWaitMs?: number;
}

function hasExited(child: ChildProcess) {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child: ChildProcess, timeout: number): Promise<void> {
  if (hasExited(child)) return Promise.resolve();
  return new Promise(done => {
    const finish = () => {
      clearTimeout(timer);
      child.off('exit', finish);
      done();
    };
    const timer = setTimeout(finish, timeout);
    child.once('exit', finish);
  });
}

async function stopOwnedChild(child: ChildProcess, limits: DetachedLaunchOptions, instanceId?: string) {
  if (!child.pid) return;
  // Signal just our child. Managed workers and unrelated registered daemons have separate lifetimes.
  if (!hasExited(child)) {
    child.kill('SIGTERM');
    await waitForExit(child, limits.shutdownGraceMs ?? 2_000);
  }
  if (!hasExited(child)) {
    child.kill('SIGKILL');
    await waitForExit(child, limits.shutdownKillWaitMs ?? 1_000);
  }
  if (!hasExited(child)) throw new Error(`Failed to stop detached mlstackd (pid=${child.pid})`);
  const current = readDaemonRuntimeFile();
  if (current?.pid === child.pid && (!instanceId || current.instance_id === instanceId)) {
    removeDaemonRuntimeMetadata(current.instance_id);
  }
}

async function launchDetachedDaemon(
  options: StudyAutoLaunchOptions,
  projectRoot: string,
  limits: DetachedLaunchOptions,
) {
  const entry = limits.daemonEntrypoint ?? resolveDaemonEntrypoint();
  const args = [entry, '--project', projectRoot, '--host', options.host ?? '127.0.0.1', '--port', String(options.port ?? 0)];
  if (options.mockAcp) args.push('--mock-acp');
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
  let spawnError: Error | undefined;
  child.on('error', error => { spawnError = error; });
  let instanceId: string | undefined;
  try {
    const deadline = Date.now() + (limits.startupTimeoutMs ?? 10_000);
    let detail = 'daemon-runtime.json metadata was not published';
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (hasExited(child)) {
        throw new Error(`Detached mlstackd exited during startup (code=${child.exitCode}, signal=${child.signalCode})`);
      }
      const meta = readDaemonRuntimeFile();
      if (meta && meta.pid === child.pid) {
        instanceId = meta.instance_id;
        const timeout = Math.max(1, Math.min(1500, deadline - Date.now()));
        const health = await probeDaemonHealth(meta.url, meta.coordinator_token, timeout).catch(error => {
          if (error?.name !== 'TimeoutError') detail = String(error);
          return null;
        });
        if (health) {
          assertRequestedAcpMode(options, health, meta.url);
          const projectId = await resolveProjectId(meta.url, meta.coordinator_token, projectRoot);
          const path = `/api/projects/${encodeURIComponent(projectId)}/studies/${encodeURIComponent(options.studyId)}/auto-mode/start`;
          const res = await fetchDaemonJson<{ auto_mode: unknown }>(meta.url, path, meta.coordinator_token, startRequest(options));
          if (!res?.auto_mode || hasExited(child)) throw new Error('Detached daemon did not confirm Auto Mode startup');
          return {
            attached: false, spawned: true, detached: true, daemon_pid: meta.pid,
            daemon_url: meta.url, study_id: options.studyId, auto_mode: res.auto_mode,
          };
        }
      }
      await waitForExit(child, Math.min(limits.startupPollIntervalMs ?? 100, deadline - Date.now()));
    }
    throw new Error(`Timed out waiting for detached mlstackd (pid=${child.pid}) to become healthy: ${detail}`);
  } catch (error) {
    await stopOwnedChild(child, limits, instanceId);
    throw error;
  } finally {
    child.unref();
  }
}

function startRequest(options: StudyAutoLaunchOptions): RequestInit {
  return {
    method: 'POST',
    body: JSON.stringify({
      max_turns: options.maxTurns,
      wait_on_pause: options.waitOnPause ?? true,
      model: options.model || undefined,
      effort: options.effort || undefined,
    }),
  };
}

function canonicalProjectRoot(input: string): string {
  const abs = resolve(input);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Attach to or launch a headless `mlstackd` daemon for `mlctl study auto <study_id>`.
 * Runs strictly without UI windows; closing any browser/desktop window never stops detached jobs.
 */
export async function startHeadlessStudyAuto(options: StudyAutoLaunchOptions, limits: DetachedLaunchOptions = {}): Promise<unknown> {
  const projectRoot = canonicalProjectRoot(options.projectRoot);
  const studyId = options.studyId;

  const rawRuntime = readDaemonRuntimeFile();
  const liveRuntime = rawRuntime && isProcessAlive(rawRuntime.pid) ? rawRuntime : null;
  const requestedUrl = options.daemonUrl ? normalizeBaseUrl(options.daemonUrl) : null;

  const matchedDiscovered = liveRuntime && (!requestedUrl || normalizeBaseUrl(liveRuntime.url) === requestedUrl)
    ? liveRuntime : null;
  const attachUrl = requestedUrl ?? matchedDiscovered?.url;
  const attachToken = options.daemonToken ?? matchedDiscovered?.coordinator_token;
  if (attachUrl) {
    // A live registered PID with a failed health check must not trigger a second daemon.
    const health = await probeDaemonHealth(attachUrl, attachToken);
    if (!options.statusOnly && !options.stop) assertRequestedAcpMode(options, health, attachUrl);
    if (options.statusOnly || options.stop) {
      const existingProjectId = await findRegisteredProjectId(attachUrl, attachToken, projectRoot);
      if (!existingProjectId) {
        return {
          attached: true,
          spawned: false,
          running: false,
          ...(options.stop ? { stopped: false } : {}),
          project_registered: false,
          daemon_url: attachUrl,
          ...(matchedDiscovered ? { daemon_pid: matchedDiscovered.pid } : {}),
          study_id: studyId,
          auto_mode: null,
        };
      }
      const basePath = `/api/projects/${encodeURIComponent(existingProjectId)}/studies/${encodeURIComponent(studyId)}/auto-mode`;
      if (options.statusOnly) {
        const res = await fetchDaemonJson<{ auto_mode: unknown }>(attachUrl, basePath, attachToken);
        return {
          attached: true,
          spawned: false,
          daemon_url: attachUrl,
          ...(matchedDiscovered ? { daemon_pid: matchedDiscovered.pid } : {}),
          study_id: studyId,
          auto_mode: res.auto_mode,
        };
      }
      const res = await fetchDaemonJson<{ stopped: boolean; auto_mode: unknown }>(
        attachUrl,
        `${basePath}/stop`,
        attachToken,
        { method: 'POST', body: '{}' },
      );
      return {
        attached: true,
        spawned: false,
        stopped: res.stopped,
        daemon_url: attachUrl,
        ...(matchedDiscovered ? { daemon_pid: matchedDiscovered.pid } : {}),
        study_id: studyId,
        auto_mode: res.auto_mode,
      };
    }
    const projectId = await resolveProjectId(attachUrl, attachToken, projectRoot);
    const basePath = `/api/projects/${encodeURIComponent(projectId)}/studies/${encodeURIComponent(studyId)}/auto-mode`;
    const res = await fetchDaemonJson<{ auto_mode: unknown }>(attachUrl, `${basePath}/start`, attachToken, startRequest(options));
    return {
      attached: true,
      spawned: false,
      daemon_url: attachUrl,
      ...(matchedDiscovered ? { daemon_pid: matchedDiscovered.pid } : {}),
      study_id: studyId,
      auto_mode: res.auto_mode,
    };
  }

  if (options.statusOnly || options.stop) {
    return {
      attached: false,
      spawned: false,
      running: false,
      study_id: studyId,
    };
  }

  // Fail fast if study is not ready before spawning a detached daemon.
  const checkStore = new Store(projectRoot, { readOnly: true });
  try {
    const readiness = evaluateStudyReadiness(checkStore, studyId);
    if (!readiness.can_start_auto_mode) {
      throw new Error(
        `Study ${studyId} cannot start Auto Mode (readiness=${readiness.readiness}, approved=${readiness.approved}): ${readiness.next_steps[0] ?? 'resolve failing readiness checks'}`,
      );
    }
  } finally {
    checkStore.close();
  }

  if (options.detach) return launchDetachedDaemon(options, projectRoot, limits);

  // Foreground headless daemon hosting Auto Mode until completion or SIGINT/SIGTERM.
  const handle = await createDaemonServer({
    projectRoot,
    host: options.host ?? '127.0.0.1',
    port: options.port ?? 0,
    mockAcp: options.mockAcp,
    browserLocal: false,
  });
  try {
    if (options.mockAcp && handle.acpMode !== 'mock') {
      throw new Error(
        `Refusing to start Auto Mode with --mock-acp: foreground daemon initialized with acp_mode="${handle.acpMode}" instead of "mock" (no provider substitution).`,
      );
    }
    const projectId = await resolveProjectId(handle.url, handle.coordinatorToken, projectRoot);
    const basePath = `/api/projects/${encodeURIComponent(projectId)}/studies/${encodeURIComponent(studyId)}/auto-mode`;
    const started = await fetchDaemonJson<{ auto_mode: { loop_active?: boolean } }>(
      handle.url,
      `${basePath}/start`,
      handle.coordinatorToken,
      startRequest(options),
    );

    let shuttingDown = false;
    const onSignal = () => {
      shuttingDown = true;
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    let finalStatus = started.auto_mode;
    try {
      while (!shuttingDown) {
        const poll = await fetchDaemonJson<{ auto_mode: { loop_active?: boolean } }>(
          handle.url,
          basePath,
          handle.coordinatorToken,
        );
        finalStatus = poll.auto_mode;
        if (!poll.auto_mode.loop_active) break;
        await new Promise(resolveWait => setTimeout(resolveWait, 250));
      }
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }

    return {
      attached: false,
      spawned: true,
      detached: false,
      daemon_url: handle.url,
      study_id: studyId,
      auto_mode: finalStatus,
    };
  } finally {
    await handle.close();
  }
}

export function daemonRuntimeFileForDisplay(): string {
  return join(dirname(resolveDaemonEntrypoint()), 'mlstackd.js');
}

/**
 * Strictly read-only daemon probe (never spawns a daemon or registers unknown projects).
 */
export async function probeLiveDaemonHealth(): Promise<DaemonHealthProbe> {
  const meta = await readDaemonRuntimeMetadata();
  if (!meta) return { running: false, pid: null, url: null };
  return { running: true, pid: meta.pid, url: meta.url };
}

/**
 * Strictly side-effect-free Auto Mode controller status query against a running daemon.
 * Never spawns a daemon and never POSTs `/api/projects` for unknown projects.
 */
export async function queryDaemonAutoModeStatus(options: {
  projectRoot: string;
  studyId: string;
}): Promise<DaemonAutoModeStatusSnapshot> {
  const meta = await readDaemonRuntimeMetadata();
  if (!meta) {
    return {
      daemon_running: false,
      daemon_pid: null,
      daemon_url: null,
      project_registered: false,
      auto_mode: null,
    };
  }
  const projectRoot = canonicalProjectRoot(options.projectRoot);
  try {
    const projectId = await findRegisteredProjectId(meta.url, meta.coordinator_token, projectRoot);
    if (!projectId) {
      return {
        daemon_running: true,
        daemon_pid: meta.pid,
        daemon_url: meta.url,
        project_registered: false,
        auto_mode: null,
      };
    }
    const path = `/api/projects/${encodeURIComponent(projectId)}/studies/${encodeURIComponent(options.studyId)}/auto-mode`;
    const res = await fetchDaemonJson<{ auto_mode: Record<string, unknown> }>(
      meta.url,
      path,
      meta.coordinator_token,
    );
    return {
      daemon_running: true,
      daemon_pid: meta.pid,
      daemon_url: meta.url,
      project_registered: true,
      auto_mode: res.auto_mode ?? null,
    };
  } catch {
    return {
      daemon_running: true,
      daemon_pid: meta.pid,
      daemon_url: meta.url,
      project_registered: false,
      auto_mode: null,
    };
  }
}

/**
 * Daemon-aware stop for a study: if the daemon is running and knows the project, calls
 * `POST /api/projects/:id/studies/:studyId/stop` so `AutoModeController.stopAndWait()` runs.
 */
export async function stopDaemonAutoMode(options: {
  projectRoot: string;
  studyId: string;
  reason?: string;
}): Promise<DaemonAutoModeStopResult> {
  const meta = await readDaemonRuntimeMetadata();
  if (!meta) {
    return {
      daemon_running: false,
      project_registered: false,
      stopped: false,
      auto_mode: null,
    };
  }
  const projectRoot = canonicalProjectRoot(options.projectRoot);
  const projectId = await findRegisteredProjectId(meta.url, meta.coordinator_token, projectRoot);
  if (!projectId) {
    return {
      daemon_running: true,
      project_registered: false,
      stopped: false,
      auto_mode: null,
    };
  }
  const path = `/api/projects/${encodeURIComponent(projectId)}/studies/${encodeURIComponent(options.studyId)}/stop`;
  const res = await fetchDaemonJson<{ study: unknown; auto_mode: Record<string, unknown> }>(
    meta.url,
    path,
    meta.coordinator_token,
    {
      method: 'POST',
      body: JSON.stringify(options.reason ? { reason: options.reason } : {}),
    },
  );
  return {
    daemon_running: true,
    project_registered: true,
    stopped: true,
    auto_mode: res.auto_mode ?? null,
  };
}
