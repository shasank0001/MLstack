import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export interface CodexDiscoveryOptions {
  /** Explicit path to the `codex` CLI binary (highest priority). */
  executablePath?: string;
  /** Additional CLI arguments appended after `app-server -c thread_unload_delay_secs=0`. */
  args?: readonly string[];
  /** Environment override (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Home directory override for known-location lookup. */
  homeDir?: string;
}

export interface CodexDiscoveryReport {
  found: boolean;
  executable: string | null;
  args: string[];
  source: 'explicit' | 'env' | 'path' | 'known_location' | null;
  code: 'ok' | 'not_installed' | 'invalid_executable';
  error: string | null;
  action: string | null;
}

const CODEX_INSTALL_ACTION =
  'Install the Codex CLI (`codex`) on PATH and run `codex login` with your ChatGPT Plus/Pro subscription, or set MLSTACK_CODEX_BIN.';

export const DEFAULT_CODEX_APP_SERVER_ARGS = [
  'app-server',
  '-c',
  'thread_unload_delay_secs=0',
] as const;

function isRunnableFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(name: string, pathEnv: string | undefined): string | null {
  if (!pathEnv) return null;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isRunnableFile(candidate)) return candidate;
  }
  return null;
}

function buildCodexArgs(extraArgs: readonly string[], isExplicitCustomScript: boolean): string[] {
  if (isExplicitCustomScript) return [...extraArgs];
  if (extraArgs[0] === 'app-server') return [...extraArgs];
  return [...DEFAULT_CODEX_APP_SERVER_ARGS, ...extraArgs];
}

/**
 * Discover the `codex` CLI binary deterministically without shell expansion.
 * Precedence:
 * 1. Explicit `options.executablePath`
 * 2. `MLSTACK_CODEX_BIN` or `CODEX_BIN`
 * 3. `codex` on `PATH`
 * 4. Known local install directories
 */
export function inspectCodexDiscovery(options: CodexDiscoveryOptions = {}): CodexDiscoveryReport {
  const env = options.env ?? process.env;
  const extraArgs = options.args ? [...options.args] : [];

  if (options.executablePath && options.executablePath.trim()) {
    const raw = options.executablePath.trim();
    const resolved = isAbsolute(raw) ? resolve(raw) : findInPath(raw, env.PATH);
    if (!resolved || !isRunnableFile(resolved)) {
      return {
        found: false,
        executable: null,
        args: [],
        source: null,
        code: 'invalid_executable',
        error: `Explicit Codex executable not found or not executable: ${raw}`,
        action: CODEX_INSTALL_ACTION,
      };
    }
    const isCodexBinary = /(?:^|\/)codex(?:\.exe)?$/i.test(resolved);
    return {
      found: true,
      executable: resolved,
      args: buildCodexArgs(extraArgs, !isCodexBinary),
      source: 'explicit',
      code: 'ok',
      error: null,
      action: null,
    };
  }

  const envBin = env.MLSTACK_CODEX_BIN?.trim() || env.CODEX_BIN?.trim();
  if (envBin) {
    const resolved = isAbsolute(envBin) ? resolve(envBin) : findInPath(envBin, env.PATH);
    if (!resolved || !isRunnableFile(resolved)) {
      return {
        found: false,
        executable: null,
        args: [],
        source: null,
        code: 'invalid_executable',
        error: `Codex binary from env (${envBin}) not found or not executable.`,
        action: CODEX_INSTALL_ACTION,
      };
    }
    const isCodexBinary = /(?:^|\/)codex(?:\.exe)?$/i.test(resolved);
    return {
      found: true,
      executable: resolved,
      args: buildCodexArgs(extraArgs, !isCodexBinary),
      source: 'env',
      code: 'ok',
      error: null,
      action: null,
    };
  }

  const fromPath = findInPath('codex', env.PATH);
  if (fromPath) {
    return {
      found: true,
      executable: fromPath,
      args: buildCodexArgs(extraArgs, false),
      source: 'path',
      code: 'ok',
      error: null,
      action: null,
    };
  }

  const home = options.homeDir ?? homedir();
  const known = [
    join(home, '.local', 'bin', 'codex'),
    join(home, '.codex', 'bin', 'codex'),
    '/usr/local/bin/codex',
    '/usr/bin/codex',
  ];
  for (const candidate of known) {
    if (isRunnableFile(candidate)) {
      return {
        found: true,
        executable: candidate,
        args: buildCodexArgs(extraArgs, false),
        source: 'known_location',
        code: 'ok',
        error: null,
        action: null,
      };
    }
  }

  return {
    found: false,
    executable: null,
    args: [],
    source: null,
    code: 'not_installed',
    error: 'Codex CLI (`codex`) not found on PATH or standard install locations.',
    action: CODEX_INSTALL_ACTION,
  };
}
