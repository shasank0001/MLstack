import { execFile, spawn } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export const EDITOR_IDS = ['vscode', 'cursor', 'antigravity', 'zed'] as const;
export type EditorId = (typeof EDITOR_IDS)[number];

export interface EditorInfo {
  id: EditorId;
  label: string;
  executable: string;
  available: boolean;
}

export interface VersionProbeResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type VersionProbeRunner = (executable: string) => Promise<VersionProbeResult>;
export type EditorLaunchRunner = (executable: string, targetDir: string) => Promise<void>;

export interface OpenInEditorResult {
  ok: boolean;
  error?: string;
}

interface EditorDefinition {
  id: EditorId;
  label: string;
  candidates: readonly string[];
  verify: (executable: string, stdout: string) => boolean;
}

const THREE_LINE_ARCH = /^(?:x64|arm64|ia32|arm|riscv64|ppc64le|s390x)$/i;
const SEMVER_LINE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const COMMIT_LINE = /^[0-9a-f]{40}$/i;

function isThreeLineElectronIdeVersion(stdout: string): boolean {
  const lines = stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  if (lines.length < 3) return false;
  return SEMVER_LINE.test(lines[0]!) && COMMIT_LINE.test(lines[1]!) && THREE_LINE_ARCH.test(lines[2]!);
}

const EDITOR_DEFS: readonly EditorDefinition[] = [
  {
    id: 'vscode',
    label: 'VS Code',
    candidates: ['code'],
    verify: (_exe, stdout) => isThreeLineElectronIdeVersion(stdout) || /visual studio code/i.test(stdout),
  },
  {
    id: 'cursor',
    label: 'Cursor',
    candidates: ['cursor'],
    verify: (_exe, stdout) => isThreeLineElectronIdeVersion(stdout) || /\bcursor\b/i.test(stdout),
  },
  {
    id: 'antigravity',
    label: 'Antigravity IDE',
    candidates: ['antigravity-ide', 'agy-ide', 'agy'],
    verify: (exe, stdout) => {
      const trimmed = stdout.trim();
      if (isThreeLineElectronIdeVersion(trimmed) || /antigravity/i.test(trimmed)) return true;
      // Local Antigravity CLI (`agy --version`) reports a single clean semver line (e.g. `1.6.1`).
      return exe === 'agy' && SEMVER_LINE.test(trimmed);
    },
  },
  {
    id: 'zed',
    label: 'Zed',
    candidates: ['zeditor', 'zed'],
    // Rejects ZFS Event Daemon (`/usr/sbin/zed`) and unrelated impostors.
    verify: (_exe, stdout) => /^zed\b.*\d+\.\d+/i.test(stdout.trim()),
  },
];

export function isEditorId(raw: unknown): raw is EditorId {
  return typeof raw === 'string' && (EDITOR_IDS as readonly string[]).includes(raw);
}

export const defaultVersionProbeRunner: VersionProbeRunner = executable =>
  new Promise(resolveProbe => {
    execFile(
      executable,
      ['--version'],
      { timeout: 2500, maxBuffer: 64 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolveProbe({ exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        const err = error as { code?: number | string };
        const exitCode = typeof err.code === 'number' ? err.code : null;
        resolveProbe({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });

export const defaultEditorLaunchRunner: EditorLaunchRunner = (executable, targetDir) =>
  new Promise((resolveLaunch, rejectLaunch) => {
    const child = spawn(executable, [targetDir], {
      detached: true,
      stdio: 'ignore',
    });
    const onError = (err: Error) => {
      child.removeListener('spawn', onSpawn);
      rejectLaunch(err);
    };
    const onSpawn = () => {
      child.removeListener('error', onError);
      child.unref();
      resolveLaunch();
    };
    child.once('error', onError);
    child.once('spawn', onSpawn);
  });

async function probeSingleEditor(def: EditorDefinition, probe: VersionProbeRunner): Promise<EditorInfo> {
  for (const candidate of def.candidates) {
    try {
      const result = await probe(candidate);
      if (result.exitCode === 0 && def.verify(candidate, result.stdout)) {
        return { id: def.id, label: def.label, executable: candidate, available: true };
      }
    } catch {
      /* Continue to next candidate. */
    }
  }
  return { id: def.id, label: def.label, executable: def.candidates[0]!, available: false };
}

/**
 * Probe supported Linux IDEs in parallel using argument-array `--version` checks
 * to reject missing binaries and impostors (e.g. ZFS `zed`).
 */
export async function probeEditors(options: { probeRunner?: VersionProbeRunner } = {}): Promise<EditorInfo[]> {
  const probe = options.probeRunner ?? defaultVersionProbeRunner;
  return Promise.all(EDITOR_DEFS.map(def => probeSingleEditor(def, probe)));
}

function validateDirectoryTarget(rawPath: string): { ok: true; canonicalPath: string } | { ok: false; error: string } {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.length > 4096) {
    return { ok: false, error: 'Editor target path must be a non-empty string.' };
  }
  if (/[\p{Cc}\p{Cf}]/u.test(rawPath)) {
    return { ok: false, error: 'Editor target path contains invalid control characters.' };
  }
  if (!isAbsolute(rawPath)) {
    return { ok: false, error: 'Editor target path must be absolute.' };
  }
  if (rawPath.split('/').includes('..')) {
    return { ok: false, error: 'Editor target path must not contain traversal segments.' };
  }
  if (!existsSync(rawPath)) {
    return { ok: false, error: `Directory does not exist: ${rawPath}` };
  }
  try {
    const canonical = realpathSync(rawPath);
    if (!statSync(canonical).isDirectory()) {
      return { ok: false, error: `Target path is not a directory: ${rawPath}` };
    }
    return { ok: true, canonicalPath: canonical };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Launch a verified Linux IDE detached with the canonical directory as an argument array item.
 */
export async function openInEditor(
  options: { editorId: string; path: string },
  deps: { probeRunner?: VersionProbeRunner; launchRunner?: EditorLaunchRunner } = {},
): Promise<OpenInEditorResult> {
  if (!isEditorId(options.editorId)) {
    return { ok: false, error: `Unsupported editor ID: ${String(options.editorId)}` };
  }
  const target = validateDirectoryTarget(options.path);
  if (!target.ok) return { ok: false, error: target.error };

  const def = EDITOR_DEFS.find(item => item.id === options.editorId)!;
  const info = await probeSingleEditor(def, deps.probeRunner ?? defaultVersionProbeRunner);
  if (!info.available) {
    return { ok: false, error: `${def.label} is not available on PATH.` };
  }

  try {
    await (deps.launchRunner ?? defaultEditorLaunchRunner)(info.executable, target.canonicalPath);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
