import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateStudyReadiness, Store } from '@mlstack/engine';
import type { StudyAutoLaunchOptions } from '@mlstack/cli';
import { isProcessAlive, readDaemonRuntimeFile, type DaemonRuntimeMetadata } from './runtime-file.js';
import { createDaemonServer } from './server.js';

async function fetchDaemonJson<T>(
  baseUrl: string,
  path: string,
  token: string | undefined,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers ?? {});
  if (token) headers.set('X-MLStack-Token', token);
  if (init.method && init.method !== 'GET' && init.method !== 'HEAD') {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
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

async function isDaemonHealthy(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return false;
    const json = (await res.json()) as { ok?: boolean };
    return json.ok === true;
  } catch {
    return false;
  }
}

/**
 * Read owner-only `daemon-runtime.json` and confirm the daemon PID is alive and reachable.
 */
export async function readDaemonRuntimeMetadata(): Promise<DaemonRuntimeMetadata | null> {
  const meta = readDaemonRuntimeFile();
  if (!meta) return null;
  if (!isProcessAlive(meta.pid)) return null;
  if (!(await isDaemonHealthy(meta.url))) return null;
  return meta;
}

async function resolveProjectId(
  baseUrl: string,
  token: string | undefined,
  projectRoot: string,
): Promise<string> {
  const registry = await fetchDaemonJson<{
    launch: string;
    projects: Array<{ id: string; root: string; online: boolean }>;
  }>(baseUrl, '/api/projects', token);
  const existing = registry.projects.find(p => p.root === projectRoot);
  if (existing) return existing.id;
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

async function spawnDetachedDaemon(options: StudyAutoLaunchOptions, projectRoot: string): Promise<DaemonRuntimeMetadata> {
  const entry = resolveDaemonEntrypoint();
  const args = [entry, '--project', projectRoot, '--host', options.host ?? '127.0.0.1', '--port', String(options.port ?? 0)];
  if (options.mockAcp) args.push('--mock-acp');
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const meta = await readDaemonRuntimeMetadata();
    if (meta && meta.pid === child.pid) return meta;
    await new Promise(resolveWait => setTimeout(resolveWait, 100));
  }
  throw new Error(`Timed out waiting for detached mlstackd (pid=${child.pid ?? 'unknown'}) to become healthy`);
}

function canonicalProjectRoot(input: string): string {
  const abs = resolve(input);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/**
 * Attach to or launch a headless `mlstackd` daemon for `mlctl study auto <study_id>`.
 * Runs strictly without UI windows; closing any browser/desktop window never stops detached jobs.
 */
export async function startHeadlessStudyAuto(options: StudyAutoLaunchOptions): Promise<unknown> {
  const projectRoot = canonicalProjectRoot(options.projectRoot);
  const studyId = options.studyId;

  const discovered = await readDaemonRuntimeMetadata();
  const requestedUrl = options.daemonUrl ? normalizeBaseUrl(options.daemonUrl) : null;
  const matchedDiscovered =
    requestedUrl && discovered && normalizeBaseUrl(discovered.url) === requestedUrl
      ? discovered
      : !requestedUrl
        ? discovered
        : null;
  const attachUrl = requestedUrl ?? matchedDiscovered?.url ?? null;
  const attachToken = options.daemonToken ?? matchedDiscovered?.coordinator_token;

  if (attachUrl) {
    if (!(await isDaemonHealthy(attachUrl))) {
      throw new Error(`Daemon at ${attachUrl} is unreachable`);
    }
    const projectId = await resolveProjectId(attachUrl, attachToken, projectRoot);
    const basePath = `/api/projects/${encodeURIComponent(projectId)}/studies/${encodeURIComponent(studyId)}/auto-mode`;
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
    if (options.stop) {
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
    const res = await fetchDaemonJson<{ auto_mode: unknown }>(attachUrl, `${basePath}/start`, attachToken, {
      method: 'POST',
      body: JSON.stringify({
        ...(options.maxTurns !== undefined ? { max_turns: options.maxTurns } : {}),
        wait_on_pause: options.waitOnPause ?? true,
        ...(options.model ? { model: options.model } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
      }),
    });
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

  if (options.detach) {
    const meta = await spawnDetachedDaemon(options, projectRoot);
    const projectId = await resolveProjectId(meta.url, meta.coordinator_token, projectRoot);
    const startPath = `/api/projects/${encodeURIComponent(projectId)}/studies/${encodeURIComponent(studyId)}/auto-mode/start`;
    const res = await fetchDaemonJson<{ auto_mode: unknown }>(meta.url, startPath, meta.coordinator_token, {
      method: 'POST',
      body: JSON.stringify({
        ...(options.maxTurns !== undefined ? { max_turns: options.maxTurns } : {}),
        wait_on_pause: options.waitOnPause ?? true,
        ...(options.model ? { model: options.model } : {}),
        ...(options.effort ? { effort: options.effort } : {}),
      }),
    });
    return {
      attached: false,
      spawned: true,
      detached: true,
      daemon_pid: meta.pid,
      daemon_url: meta.url,
      study_id: studyId,
      auto_mode: res.auto_mode,
    };
  }

  // Foreground headless daemon hosting Auto Mode until completion or SIGINT/SIGTERM.
  const handle = await createDaemonServer({
    projectRoot,
    host: options.host ?? '127.0.0.1',
    port: options.port ?? 0,
    mockAcp: options.mockAcp,
    browserLocal: false,
  });
  try {
    const projectId = await resolveProjectId(handle.url, handle.coordinatorToken, projectRoot);
    const basePath = `/api/projects/${encodeURIComponent(projectId)}/studies/${encodeURIComponent(studyId)}/auto-mode`;
    const started = await fetchDaemonJson<{ auto_mode: { loop_active?: boolean } }>(
      handle.url,
      `${basePath}/start`,
      handle.coordinatorToken,
      {
        method: 'POST',
        body: JSON.stringify({
          ...(options.maxTurns !== undefined ? { max_turns: options.maxTurns } : {}),
          wait_on_pause: options.waitOnPause ?? true,
          ...(options.model ? { model: options.model } : {}),
          ...(options.effort ? { effort: options.effort } : {}),
        }),
      },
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
