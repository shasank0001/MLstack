import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { SandboxConfig, SandboxExecutionInfo, Study } from './types.js';

export interface SandboxCapabilities {
  bwrap: boolean;
  bwrapNet: boolean;
  systemdScope: boolean;
  bwrapError?: string;
  systemdError?: string;
}

const SANDBOX_PROBE_CACHE_TTL_MS = 5_000;
let cachedCaps: SandboxCapabilities | null = null;
let cachedCapsAtMs = 0;

export function resetSandboxProbeCache(): void {
  cachedCaps = null;
  cachedCapsAtMs = 0;
}

/** Probe whether unprivileged Linux `bwrap` (with `--unshare-net`) and `systemd-run --user --scope` work on this host. */
export function probeSandboxCapabilities(force = false): SandboxCapabilities {
  const nowMs = Date.now();
  if (cachedCaps && !force && nowMs - cachedCapsAtMs < SANDBOX_PROBE_CACHE_TTL_MS) {
    return cachedCaps;
  }
  let bwrap = false;
  let bwrapNet = false;
  let systemdScope = false;
  let bwrapError: string | undefined;
  let systemdError: string | undefined;

  try {
    execFileSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--die-with-parent', 'true'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
    });
    bwrap = true;
  } catch (error) {
    bwrapError = error instanceof Error ? error.message.split('\n')[0] : String(error);
  }

  if (bwrap) {
    try {
      execFileSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-net', '--die-with-parent', 'true'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 3000,
      });
      bwrapNet = true;
    } catch {
      bwrapNet = false;
    }
  }

  try {
    execFileSync('systemd-run', ['--user', '--scope', '--quiet', '--property=TasksMax=64', '--', 'true'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
    });
    systemdScope = true;
  } catch (error) {
    systemdError = error instanceof Error ? error.message.split('\n')[0] : String(error);
  }

  cachedCaps = { bwrap, bwrapNet, systemdScope, bwrapError, systemdError };
  cachedCapsAtMs = Date.now();
  return cachedCaps;
}

function gpuDeviceNodes(visibleDevicesEnv?: string): string[] {
  // Explicit empty string or "none"/"-1" means CPU-only allocation: do not expose /dev/nvidia* nodes.
  if (visibleDevicesEnv !== undefined) {
    const trimmed = visibleDevicesEnv.trim().toLowerCase();
    if (trimmed === '' || trimmed === 'none' || trimmed === '-1') return [];
  }
  const devices: string[] = [];
  if (existsSync('/dev/dri')) devices.push('/dev/dri');
  try {
    const devEntries = readdirSync('/dev');
    let allowedIdx: Set<string> | null = null;
    if (visibleDevicesEnv && visibleDevicesEnv.trim()) {
      const parts = visibleDevicesEnv.split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length > 0 && parts.every(p => /^\d+$/.test(p))) {
        allowedIdx = new Set(parts);
      }
    }
    for (const name of devEntries) {
      if (!name.startsWith('nvidia')) continue;
      const m = /^nvidia(\d+)$/.exec(name);
      if (m && allowedIdx && !allowedIdx.has(m[1]!)) continue;
      devices.push(`/dev/${name}`);
    }
  } catch { /* No /dev scan needed if absent. */ }
  return devices.sort();
}

export interface SandboxWrapInput {
  command: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  projectRoot: string;
  runDir: string;
  outputsDir: string;
  checkpointsDir: string;
  metricsOutputPath?: string;
  study: Study;
  phase: 'train' | 'eval';
  capabilities?: SandboxCapabilities;
}

export interface SandboxWrapResult {
  command: string[];
  env: NodeJS.ProcessEnv;
  info: SandboxExecutionInfo;
}

export interface WorkerIsolationCheckResult {
  requested_mode: 'auto' | 'required' | 'off';
  effective_mode: 'bwrap+systemd' | 'bwrap' | 'none';
  network_isolated: boolean;
  cgroups_requested: boolean;
  cgroups_applied: boolean;
  ok: boolean;
  degraded: boolean;
  fallback_reason: string | null;
  remedy: string | null;
  checked_at: string;
}

/**
 * Verify worker isolation capabilities inside the current launch environment.
 * - `required`: fails closed (`ok: false`) if `bwrap` (or `--unshare-net` when network is disallowed) cannot execute.
 * - `auto` (legacy default): explicitly surfaces degradation (`degraded: true`, `effective_mode: 'none'`) with an actionable remedy instead of silently ignoring fallback.
 * - `off`: explicitly disabled.
 */
export function verifyWorkerIsolation(
  study: Study,
  options: { capabilities?: SandboxCapabilities; forceProbe?: boolean } = {},
): WorkerIsolationCheckResult {
  const cfg: SandboxConfig = study.config?.sandbox ?? {};
  const requestedMode: 'auto' | 'required' | 'off' =
    cfg.mode ?? (study.mode === 'autonomous' || study.config ? 'auto' : 'off');
  const wantNetIsolation = !(cfg.allow_network ?? false);
  const cgroupsRequested = Boolean(cfg.memory_max || cfg.cpu_quota || cfg.tasks_max);
  const checkedAt = new Date().toISOString();

  if (requestedMode === 'off') {
    return {
      requested_mode: 'off',
      effective_mode: 'none',
      network_isolated: false,
      cgroups_requested: cgroupsRequested,
      cgroups_applied: false,
      ok: true,
      degraded: false,
      fallback_reason: null,
      remedy: 'Worker isolation is explicitly disabled (sandbox.mode="off"). Set sandbox.mode="required" for unattended execution.',
      checked_at: checkedAt,
    };
  }

  const caps = options.capabilities ?? probeSandboxCapabilities(Boolean(options.forceProbe));
  const canBwrap = caps.bwrap && (!wantNetIsolation || caps.bwrapNet);

  if (!canBwrap) {
    const reason = !caps.bwrap
      ? `bwrap unavailable (${caps.bwrapError ?? 'not installed or blocked by AppArmor/userns policy'})`
      : 'bwrap --unshare-net unavailable in this environment';
    const remedy =
      'Install bubblewrap (`bwrap`) and allow unprivileged Linux user namespaces (or configure an AppArmor profile for bwrap) on the execution host before running unattended jobs.';
    return {
      requested_mode: requestedMode,
      effective_mode: 'none',
      network_isolated: false,
      cgroups_requested: cgroupsRequested,
      cgroups_applied: false,
      ok: requestedMode !== 'required',
      degraded: requestedMode === 'auto',
      fallback_reason: reason,
      remedy,
      checked_at: checkedAt,
    };
  }

  const cgroupsApplied = cgroupsRequested && caps.systemdScope;
  return {
    requested_mode: requestedMode,
    effective_mode: cgroupsApplied ? 'bwrap+systemd' : 'bwrap',
    network_isolated: wantNetIsolation,
    cgroups_requested: cgroupsRequested,
    cgroups_applied: cgroupsApplied,
    ok: true,
    degraded: false,
    fallback_reason: cgroupsRequested && !caps.systemdScope
      ? `systemd-run --user --scope unavailable (${caps.systemdError ?? 'user bus unavailable'}); cgroup limits not applied`
      : null,
    remedy: cgroupsRequested && !caps.systemdScope
      ? 'Start a systemd user session (`systemd-run --user --scope`) to enforce memory_max/cpu_quota/tasks_max cgroup caps.'
      : null,
    checked_at: checkedAt,
  };
}

/**
 * Wrap a managed autonomous run command in Linux-native isolation (`bwrap` + optional `systemd-run --user --scope`).
 * - Kernel-enforces read-only `/` (protecting `.mlstack/ledger.db`, host home, `immutable_paths`, and `symlink_caches`).
 * - Blocks outbound network via `--unshare-net` unless `allow_network: true`.
 * - Passes through NVIDIA/DRI GPU device nodes with zero Docker daemon overhead.
 * - In `eval` phase, mounts the entire worktree read-only so mutable code cannot be altered during evaluation.
 */
export function wrapCommandWithSandbox(input: SandboxWrapInput): SandboxWrapResult {
  const cfg: SandboxConfig = input.study.config?.sandbox ?? {};
  const requestedMode: 'auto' | 'required' | 'off' =
    cfg.mode ?? (input.study.mode === 'autonomous' ? 'auto' : 'off');

  if (requestedMode === 'off') {
    return {
      command: input.command,
      env: input.env,
      info: {
        requested_mode: 'off',
        effective_mode: 'none',
        network_isolated: false,
        cgroups_applied: false,
        fallback_reason: null,
      },
    };
  }

  const caps = input.capabilities ?? probeSandboxCapabilities();
  const wantNetIsolation = !(cfg.allow_network ?? false);
  const canBwrap = caps.bwrap && (!wantNetIsolation || caps.bwrapNet);

  if (!canBwrap) {
    const reason = !caps.bwrap
      ? `bwrap unavailable (${caps.bwrapError ?? 'not installed or blocked by AppArmor'})`
      : 'bwrap --unshare-net unavailable in this environment';
    if (requestedMode === 'required') {
      throw new Error(`Autonomous study requires Linux sandbox (sandbox.mode="required"), but ${reason}`);
    }
    return {
      command: input.command,
      env: input.env,
      info: {
        requested_mode: requestedMode,
        effective_mode: 'none',
        network_isolated: false,
        cgroups_applied: false,
        fallback_reason: reason,
      },
    };
  }

  const realCwd = realpathSync(input.cwd);
  const realRoot = realpathSync(input.projectRoot);
  const realRunDir = realpathSync(input.runDir);
  const runTmpDir = join(realRunDir, 'tmp');
  mkdirSync(runTmpDir, { recursive: true, mode: 0o700 });

  const bwrapArgs: string[] = [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--die-with-parent',
  ];

  // Mount private /tmp when project/worktree/runDir are outside /tmp; otherwise keep host /tmp read-only
  // so temp-dir paths stay visible while routing TMPDIR into the writable per-run tmp dir.
  const nextEnv: NodeJS.ProcessEnv = { ...input.env };
  const insideHostTmp = realCwd.startsWith('/tmp/') || realRoot.startsWith('/tmp/') || realRunDir.startsWith('/tmp/');
  if (!insideHostTmp) {
    bwrapArgs.push('--tmpfs', '/tmp');
    nextEnv.TMPDIR = '/tmp';
  } else {
    nextEnv.TMPDIR = runTmpDir;
  }

  if (wantNetIsolation) {
    bwrapArgs.push('--unshare-net');
  }

  // GPU device passthrough (honoring numeric CUDA_VISIBLE_DEVICES when set).
  for (const dev of gpuDeviceNodes(nextEnv.CUDA_VISIBLE_DEVICES)) {
    bwrapArgs.push('--dev-bind', dev, dev);
  }

  // Writable run directory (metrics, outputs, checkpoints, logs, tmp).
  bwrapArgs.push('--bind', realRunDir, realRunDir);
  for (const extraDir of [input.outputsDir, input.checkpointsDir]) {
    if (existsSync(extraDir)) {
      const realExtra = realpathSync(extraDir);
      if (realExtra !== realRunDir && !realExtra.startsWith(`${realRunDir}/`)) {
        bwrapArgs.push('--bind', realExtra, realExtra);
      }
    }
  }

  // Train phase: writable worktree with kernel-enforced read-only overlays on immutable_paths and symlink_caches.
  // Eval phase: worktree stays read-only (from `--ro-bind / /`); only explicit external metrics_file dir is bound if needed.
  if (input.phase === 'train') {
    bwrapArgs.push('--bind', realCwd, realCwd);
    for (const rel of input.study.config?.immutable_paths ?? []) {
      const target = resolve(realCwd, rel);
      if (existsSync(target)) {
        bwrapArgs.push('--ro-bind', target, target);
      }
    }
  } else if (input.metricsOutputPath) {
    const metricsDir = dirname(resolve(input.metricsOutputPath));
    if (existsSync(metricsDir)) {
      const realMetricsDir = realpathSync(metricsDir);
      if (realMetricsDir !== realRunDir && !realMetricsDir.startsWith(`${realRunDir}/`) && realMetricsDir !== realCwd) {
        bwrapArgs.push('--bind', realMetricsDir, realMetricsDir);
      }
    }
  }

  // Ensure symlink_caches targets remain strictly read-only even if nested unexpectedly.
  for (const hostTarget of Object.values(input.study.config?.symlink_caches ?? {})) {
    const absTarget = resolve(realRoot, hostTarget);
    if (existsSync(absTarget)) {
      const realTarget = realpathSync(absTarget);
      bwrapArgs.push('--ro-bind', realTarget, realTarget);
    }
  }

  bwrapArgs.push('--chdir', realCwd, '--', ...input.command);

  let wrappedCmd = ['bwrap', ...bwrapArgs];
  let cgroupsApplied = false;

  // Apply cgroups v2 limits via systemd-run --user --scope when configured and available.
  const hasCgroupLimits = Boolean(cfg.memory_max || cfg.cpu_quota || cfg.tasks_max);
  if (hasCgroupLimits && caps.systemdScope) {
    const sysArgs = ['--user', '--scope', '--quiet'];
    if (cfg.memory_max) sysArgs.push(`--property=MemoryMax=${cfg.memory_max}`);
    if (cfg.cpu_quota) sysArgs.push(`--property=CPUQuota=${cfg.cpu_quota}`);
    if (cfg.tasks_max && Number.isInteger(cfg.tasks_max) && cfg.tasks_max > 0) {
      sysArgs.push(`--property=TasksMax=${cfg.tasks_max}`);
    }
    sysArgs.push('--', ...wrappedCmd);
    wrappedCmd = ['systemd-run', ...sysArgs];
    cgroupsApplied = true;
  }

  return {
    command: wrappedCmd,
    env: nextEnv,
    info: {
      requested_mode: requestedMode,
      effective_mode: cgroupsApplied ? 'bwrap+systemd' : 'bwrap',
      network_isolated: wantNetIsolation,
      cgroups_applied: cgroupsApplied,
      fallback_reason: null,
    },
  };
}
