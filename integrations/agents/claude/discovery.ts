import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export interface ClaudeDiscoveryOptions {
  /** Explicit path to the `claude` CLI binary (highest priority). */
  executablePath?: string;
  /** Additional CLI arguments appended to the `claude` command. */
  args?: readonly string[];
  /** Environment override (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Home directory override for known-location lookup. */
  homeDir?: string;
}

export interface ClaudeDiscoveryReport {
  found: boolean;
  executable: string | null;
  args: string[];
  source: 'explicit' | 'env' | 'path' | 'known_location' | null;
  code: 'ok' | 'not_installed' | 'invalid_executable';
  error: string | null;
  action: string | null;
}

const CLAUDE_INSTALL_ACTION =
  'Install Claude Code (`claude`) on PATH and run `claude auth login` with your Claude Pro/Max subscription, or set MLSTACK_CLAUDE_BIN.';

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

/**
 * Discover the `claude` CLI binary deterministically without shell expansion.
 * Precedence:
 * 1. Explicit `options.executablePath`
 * 2. `MLSTACK_CLAUDE_BIN` or `CLAUDE_BIN`
 * 3. `claude` on `PATH`
 * 4. Standard local install paths
 */
export function inspectClaudeDiscovery(options: ClaudeDiscoveryOptions = {}): ClaudeDiscoveryReport {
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
        error: `Explicit Claude executable not found or not executable: ${raw}`,
        action: CLAUDE_INSTALL_ACTION,
      };
    }
    return {
      found: true,
      executable: resolved,
      args: extraArgs,
      source: 'explicit',
      code: 'ok',
      error: null,
      action: null,
    };
  }

  const envBin = env.MLSTACK_CLAUDE_BIN?.trim() || env.CLAUDE_BIN?.trim();
  if (envBin) {
    const resolved = isAbsolute(envBin) ? resolve(envBin) : findInPath(envBin, env.PATH);
    if (!resolved || !isRunnableFile(resolved)) {
      return {
        found: false,
        executable: null,
        args: [],
        source: null,
        code: 'invalid_executable',
        error: `Claude binary from env (${envBin}) not found or not executable.`,
        action: CLAUDE_INSTALL_ACTION,
      };
    }
    return {
      found: true,
      executable: resolved,
      args: extraArgs,
      source: 'env',
      code: 'ok',
      error: null,
      action: null,
    };
  }

  const fromPath = findInPath('claude', env.PATH);
  if (fromPath) {
    return {
      found: true,
      executable: fromPath,
      args: extraArgs,
      source: 'path',
      code: 'ok',
      error: null,
      action: null,
    };
  }

  const home = options.homeDir ?? homedir();
  const known = [
    join(home, '.claude', 'local', 'claude'),
    join(home, '.local', 'bin', 'claude'),
    '/usr/local/bin/claude',
    '/usr/bin/claude',
  ];
  for (const candidate of known) {
    if (isRunnableFile(candidate)) {
      return {
        found: true,
        executable: candidate,
        args: extraArgs,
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
    error: 'Claude Code CLI (`claude`) not found on PATH or standard install locations.',
    action: CLAUDE_INSTALL_ACTION,
  };
}
