import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

export interface AntigravityBinaryDiscoveryOptions {
  /** Explicit path to the Antigravity ACP executable (highest priority). */
  executablePath?: string;
  /** Additional CLI arguments passed when spawning the ACP binary. */
  args?: string[];
  /** Environment override (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Home directory override for known-location lookup (defaults to `os.homedir()`). */
  homeDir?: string;
}

export interface AntigravityBinaryResolution {
  executable: string;
  args: string[];
  source: 'explicit' | 'env' | 'path' | 'known_location';
}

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

function findInPath(names: string[], pathEnv: string | undefined): string | null {
  if (!pathEnv) return null;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (isRunnableFile(candidate)) return candidate;
    }
  }
  return null;
}

function findInKnownLocations(home: string): string | null {
  const directCandidates = [
    join(home, '.antigravity', 'bin', 'antigravity-acp'),
    join(home, '.local', 'bin', 'antigravity-acp'),
    join(home, '.local', 'bin', 'agy-acp'),
    '/usr/local/bin/antigravity-acp',
    '/usr/bin/antigravity-acp',
  ];
  for (const candidate of directCandidates) {
    if (isRunnableFile(candidate)) return candidate;
  }

  // Check T3/Antigravity provider cache layout if present: ~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/...
  const t3ProvidersDir = join(home, '.t3', 'userdata', 'providers', 'antigravity');
  if (existsSync(t3ProvidersDir)) {
    try {
      for (const entry of readdirSync(t3ProvidersDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const rel of ['antigravity-acp/antigravity-acp', 'antigravity-acp/bin/antigravity-acp']) {
          const candidate = join(t3ProvidersDir, entry.name, rel);
          if (isRunnableFile(candidate)) return candidate;
        }
      }
    } catch {
      /* Ignore unreadable provider directory. */
    }
  }
  return null;
}

/**
 * Discover the Antigravity ACP binary/entrypoint with deterministic precedence:
 * 1. Explicit `options.executablePath`
 * 2. `MLSTACK_ANTIGRAVITY_ACP_BIN` or `ANTIGRAVITY_ACP_BIN` environment variable
 * 3. `PATH` lookup (`antigravity-acp`, `agy-acp`, `antigravity`)
 * 4. Standard local installation directories
 */
export function discoverAntigravityAcpBinary(
  options: AntigravityBinaryDiscoveryOptions = {},
): AntigravityBinaryResolution {
  const env = options.env ?? process.env;
  const extraArgs = options.args ? [...options.args] : [];

  if (options.executablePath && options.executablePath.trim()) {
    const resolved = resolve(options.executablePath.trim());
    if (!isRunnableFile(resolved)) {
      throw new Error(`Explicit Antigravity ACP executable not found or not executable: ${resolved}`);
    }
    return { executable: resolved, args: extraArgs, source: 'explicit' };
  }

  const envBin = env.MLSTACK_ANTIGRAVITY_ACP_BIN?.trim() || env.ANTIGRAVITY_ACP_BIN?.trim();
  if (envBin) {
    const resolved = resolve(envBin);
    if (!isRunnableFile(resolved)) {
      throw new Error(`Antigravity ACP binary from env (${envBin}) not found or not executable: ${resolved}`);
    }
    return { executable: resolved, args: extraArgs, source: 'env' };
  }

  const fromPath = findInPath(['antigravity-acp', 'agy-acp', 'antigravity'], env.PATH);
  if (fromPath) {
    return { executable: fromPath, args: extraArgs, source: 'path' };
  }

  const home = options.homeDir ?? homedir();
  const fromKnown = findInKnownLocations(home);
  if (fromKnown) {
    return { executable: fromKnown, args: extraArgs, source: 'known_location' };
  }

  throw new Error(
    'Antigravity ACP binary not found on PATH or standard install locations. ' +
    'Pass `executablePath` to AntigravityAcpAdapter or set MLSTACK_ANTIGRAVITY_ACP_BIN.',
  );
}
