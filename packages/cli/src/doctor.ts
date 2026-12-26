import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, hostname, platform, arch } from 'node:os';
import { join, resolve } from 'node:path';
import { probeSandboxCapabilities } from '@mlstack/engine';

export interface GpuDeviceInfo {
  index: number;
  name: string;
  memory_total_mib: number | null;
  memory_free_mib: number | null;
  utilization_pct: number | null;
}

export interface DoctorReport {
  machine: {
    hostname: string;
    platform: string;
    arch: string;
    node_version: string;
  };
  project: {
    project_root: string;
    initialized: boolean;
    ledger_path: string;
    ledger_exists: boolean;
  };
  git: {
    is_repo: boolean;
    branch: string | null;
    head_sha: string | null;
    dirty: boolean | null;
    worktree_of: string | null;
  };
  gpu: {
    available: boolean;
    devices: GpuDeviceInfo[];
    probe_error: string | null;
  };
  sandbox: ReturnType<typeof probeSandboxCapabilities>;
  isolation_assessment: {
    status: 'isolated' | 'net_isolation_unavailable' | 'degraded_legacy_auto';
    required_mode_supported: boolean;
    legacy_auto_degraded: boolean;
    remediation: string | null;
  };
  python: {
    executable: string | null;
    version: string | null;
    venv_detected: boolean;
  };
  remote_approval: {
    trust_store_path: string | null;
    trusted_keys_count: number;
    trust_store_writable_by_user: boolean;
    warning: string | null;
  };
  daemon: {
    checked: boolean;
    running: boolean;
    pid: number | null;
    url: string | null;
  };
}

function tryExec(cmd: string, args: string[], cwd?: string, timeout = 1500): string | null {
  try {
    return execFileSync(cmd, args, {
      cwd,
      timeout,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function probeGit(projectRoot: string): DoctorReport['git'] {
  const inside = tryExec('git', ['rev-parse', '--is-inside-work-tree'], projectRoot);
  if (inside !== 'true') {
    return { is_repo: false, branch: null, head_sha: null, dirty: null, worktree_of: null };
  }
  const branch = tryExec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], projectRoot);
  const headSha = tryExec('git', ['rev-parse', 'HEAD'], projectRoot);
  const porcelain = tryExec('git', ['status', '--porcelain'], projectRoot);
  let worktreeOf: string | null = null;
  try {
    const gitDir = tryExec('git', ['rev-parse', '--git-dir'], projectRoot);
    const commonDir = tryExec('git', ['rev-parse', '--git-common-dir'], projectRoot);
    if (gitDir && commonDir) {
      const absGit = realpathSync(resolve(projectRoot, gitDir));
      const absCommon = realpathSync(resolve(projectRoot, commonDir));
      if (absGit !== absCommon) {
        worktreeOf = resolve(absCommon, '..');
      }
    }
  } catch {
    /* ignore */
  }
  return {
    is_repo: true,
    branch,
    head_sha: headSha,
    dirty: porcelain !== null ? porcelain.length > 0 : null,
    worktree_of: worktreeOf,
  };
}

function probeGpu(): DoctorReport['gpu'] {
  try {
    const out = execFileSync(
      'nvidia-smi',
      [
        '--query-gpu=index,name,memory.total,memory.free,utilization.gpu',
        '--format=csv,noheader,nounits',
      ],
      { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    if (!out) return { available: false, devices: [], probe_error: null };
    const devices: GpuDeviceInfo[] = out
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => {
        const parts = line.split(',').map(p => p.trim());
        const num = (v: string | undefined) => {
          const n = Number(v);
          return Number.isFinite(n) ? n : null;
        };
        return {
          index: num(parts[0]) ?? 0,
          name: parts[1] ?? 'unknown',
          memory_total_mib: num(parts[2]),
          memory_free_mib: num(parts[3]),
          utilization_pct: num(parts[4]),
        };
      });
    return { available: devices.length > 0, devices, probe_error: null };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return {
      available: false,
      devices: [],
      probe_error: code === 'ENOENT' ? 'nvidia-smi not found' : 'nvidia-smi unavailable',
    };
  }
}

function probePython(projectRoot: string): DoctorReport['python'] {
  const venvPy = join(projectRoot, '.venv', 'bin', 'python');
  const candidates = [
    ...(process.env.MLSTACK_PYTHON ? [process.env.MLSTACK_PYTHON] : []),
    ...(existsSync(venvPy) ? [venvPy] : []),
    'python3',
  ];
  for (const exe of candidates) {
    const ver = tryExec(exe, ['--version'], projectRoot);
    if (ver) {
      return {
        executable: exe,
        version: ver,
        venv_detected: exe === venvPy || existsSync(venvPy),
      };
    }
  }
  return { executable: null, version: null, venv_detected: existsSync(venvPy) };
}

function probeRemoteTrustStore(): DoctorReport['remote_approval'] {
  const systemStore = '/etc/mlstack/trusted-approvers.pub';
  const userStore = join(homedir(), '.config', 'mlstack', 'trusted-approvers.pub');
  const chosen = existsSync(systemStore)
    ? systemStore
    : existsSync(userStore)
      ? userStore
      : null;
  if (!chosen) {
    return {
      trust_store_path: null,
      trusted_keys_count: 0,
      trust_store_writable_by_user: false,
      warning: null,
    };
  }
  let count = 0;
  try {
    const lines = readFileSync(chosen, 'utf8')
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.length > 0 && !l.startsWith('#'));
    count = lines.length;
  } catch {
    count = 0;
  }
  let writable = false;
  try {
    accessSync(chosen, constants.W_OK);
    writable = true;
  } catch {
    writable = false;
  }
  let warning: string | null = null;
  if (writable) {
    let isSystem = false;
    try {
      isSystem = statSync(chosen).uid === 0;
    } catch {
      isSystem = false;
    }
    if (!isSystem) {
      warning =
        'Trusted approver key file is writable by the current OS user. On shared or shell-capable remote hosts, prefer a root-owned /etc/mlstack/trusted-approvers.pub.';
    }
  }
  return {
    trust_store_path: chosen,
    trusted_keys_count: count,
    trust_store_writable_by_user: writable,
    warning,
  };
}

export async function inspectMachineDoctor(
  projectRoot: string,
  options: {
    probeDaemon?: () => Promise<{ running: boolean; pid: number | null; url: string | null } | null>;
  } = {},
): Promise<DoctorReport> {
  let canonical = resolve(projectRoot);
  try {
    canonical = realpathSync(canonical);
  } catch {
    /* keep resolved path */
  }
  const ledgerPath = join(canonical, '.mlstack', 'ledger.db');
  const ledgerExists = existsSync(ledgerPath);

  let daemon: DoctorReport['daemon'] = {
    checked: false,
    running: false,
    pid: null,
    url: null,
  };
  if (options.probeDaemon) {
    try {
      const info = await options.probeDaemon();
      daemon = {
        checked: true,
        running: info?.running ?? false,
        pid: info?.pid ?? null,
        url: info?.url ?? null,
      };
    } catch {
      daemon = { checked: true, running: false, pid: null, url: null };
    }
  }

  const sandbox = probeSandboxCapabilities(true);
  const isolationStatus =
    sandbox.bwrap && sandbox.bwrapNet
      ? 'isolated'
      : sandbox.bwrap
        ? 'net_isolation_unavailable'
        : 'degraded_legacy_auto';
  const isolationRemediation =
    isolationStatus === 'isolated'
      ? null
      : isolationStatus === 'net_isolation_unavailable'
        ? 'Linux bwrap works but --unshare-net failed; enable unprivileged network namespaces so required isolation can isolate network traffic.'
        : 'Linux bwrap is unavailable; legacy sandbox.mode="auto" will degrade to unisolated execution (effective_mode="none") and sandbox.mode="required" will block unattended runs. Install bubblewrap and permit unprivileged user namespaces.';

  return {
    machine: {
      hostname: hostname(),
      platform: platform(),
      arch: arch(),
      node_version: process.versions.node,
    },
    project: {
      project_root: canonical,
      initialized: ledgerExists,
      ledger_path: ledgerPath,
      ledger_exists: ledgerExists,
    },
    git: probeGit(canonical),
    gpu: probeGpu(),
    sandbox,
    isolation_assessment: {
      status: isolationStatus,
      required_mode_supported: sandbox.bwrap && sandbox.bwrapNet,
      legacy_auto_degraded: !(sandbox.bwrap && sandbox.bwrapNet),
      remediation: isolationRemediation,
    },
    python: probePython(canonical),
    remote_approval: probeRemoteTrustStore(),
    daemon,
  };
}
