import { accessSync, constants, existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';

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
  /** `'agy-acp'` when spawning `agy acp`; `'direct'` for dedicated ACP binaries or custom overrides. */
  invocation: 'direct' | 'agy-acp';
}

export interface AntigravitySkippedCandidate {
  path: string;
  kind: 'snap_ide' | 'desktop_ide' | 'not_runnable';
  reason: string;
}

export type AntigravityDiscoveryCode =
  | 'ok'
  | 'not_installed'
  | 'snap_ide_blocked'
  | 'invalid_executable';

export interface AntigravityDiscoveryReport {
  found: boolean;
  resolution: AntigravityBinaryResolution | null;
  code: AntigravityDiscoveryCode;
  error: string | null;
  action: string | null;
  skippedCandidates: AntigravitySkippedCandidate[];
}

const SETUP_ACTION =
  'Install the Antigravity CLI so `agy acp` is available on PATH, set MLSTACK_ANTIGRAVITY_ACP_BIN to an ACP stdio executable, or launch with `--mock-acp` for offline mode.';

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

function safeRealpath(filePath: string): string | null {
  try {
    return realpathSync(filePath);
  } catch {
    return null;
  }
}

function safeReadlink(filePath: string): string | null {
  try {
    if (!lstatSync(filePath).isSymbolicLink()) return null;
    return readlinkSync(filePath);
  } catch {
    return null;
  }
}

function hasElectronDesktopMarkers(dirPath: string): boolean {
  return (
    existsSync(join(dirPath, 'resources', 'app.asar')) ||
    existsSync(join(dirPath, 'LICENSE.electron.txt')) ||
    existsSync(join(dirPath, 'chrome-sandbox'))
  );
}

/**
 * Detect Snap or Electron desktop IDE launchers that must never be spawned as stdio ACP servers.
 * Inspects path metadata and sibling bundle markers without executing the binary.
 */
export function detectSnapOrDesktopIde(
  filePath: string,
): { kind: 'snap_ide' | 'desktop_ide'; reason: string } | null {
  const lexical = resolve(filePath);
  const base = basename(lexical);
  const linkTarget = safeReadlink(lexical);
  const real = safeRealpath(lexical);

  if (
    lexical === '/snap/bin/antigravity' ||
    lexical.startsWith('/snap/antigravity/') ||
    (real !== null && real.startsWith('/snap/antigravity/'))
  ) {
    return {
      kind: 'snap_ide',
      reason: `Refusing to launch Antigravity Snap desktop IDE (${lexical}); MLStack requires a stdio ACP CLI such as \`agy acp\` or \`antigravity-acp\`.`,
    };
  }

  if (
    base === 'antigravity' &&
    (real === '/usr/bin/snap' || linkTarget === '/usr/bin/snap' || linkTarget?.endsWith('/snap'))
  ) {
    return {
      kind: 'snap_ide',
      reason: `Refusing to launch Snap-wrapped Antigravity IDE (${lexical} -> ${real ?? linkTarget}); MLStack requires a stdio ACP CLI such as \`agy acp\` or \`antigravity-acp\`.`,
    };
  }

  const checkDir = real ? dirname(real) : dirname(lexical);
  const realBase = real ? basename(real) : base;
  if (
    (base === 'antigravity' || realBase === 'antigravity') &&
    (lexical.endsWith('/opt/antigravity/antigravity') ||
      (real !== null && real.endsWith('/opt/antigravity/antigravity')) ||
      hasElectronDesktopMarkers(checkDir))
  ) {
    return {
      kind: 'desktop_ide',
      reason: `Refusing to launch Antigravity desktop Electron IDE (${lexical}); MLStack requires a stdio ACP CLI such as \`agy acp\` or \`antigravity-acp\`.`,
    };
  }

  return null;
}

function normalizeInvocationArgs(
  executable: string,
  extraArgs: string[],
  forceAgyCli = false,
): { args: string[]; invocation: 'direct' | 'agy-acp' } {
  const isAgy = forceAgyCli || basename(executable) === 'agy';
  if (!isAgy) {
    return { args: [...extraArgs], invocation: 'direct' };
  }
  if (extraArgs[0] === 'acp') {
    return { args: [...extraArgs], invocation: 'agy-acp' };
  }
  return { args: ['acp', ...extraArgs], invocation: 'agy-acp' };
}

function findInPath(
  names: ReadonlyArray<{ name: string; isAgyCli: boolean }>,
  pathEnv: string | undefined,
  skipped: AntigravitySkippedCandidate[],
): { executable: string; isAgyCli: boolean } | null {
  if (!pathEnv) return null;
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  // Check dedicated ACP binaries across PATH before falling back to `agy acp`.
  for (const spec of names) {
    for (const dir of dirs) {
      const candidate = join(dir, spec.name);
      if (!existsSync(candidate)) continue;
      const blocked = detectSnapOrDesktopIde(candidate);
      if (blocked) {
        skipped.push({ path: resolve(candidate), kind: blocked.kind, reason: blocked.reason });
        continue;
      }
      if (isRunnableFile(candidate)) {
        return { executable: candidate, isAgyCli: spec.isAgyCli };
      }
    }
  }
  return null;
}

function scanSkippedDesktopIdeInPath(pathEnv: string | undefined, skipped: AntigravitySkippedCandidate[]): void {
  if (!pathEnv) return;
  const seen = new Set(skipped.map(s => s.path));
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'antigravity');
    if (!existsSync(candidate)) continue;
    const resolved = resolve(candidate);
    if (seen.has(resolved)) continue;
    const blocked = detectSnapOrDesktopIde(candidate);
    if (blocked) {
      seen.add(resolved);
      skipped.push({ path: resolved, kind: blocked.kind, reason: blocked.reason });
    }
  }
}

function findInKnownLocations(
  home: string,
  skipped: AntigravitySkippedCandidate[],
): { executable: string; isAgyCli: boolean } | null {
  const directCandidates: Array<{ path: string; isAgyCli: boolean }> = [
    { path: join(home, '.antigravity', 'bin', 'antigravity-acp'), isAgyCli: false },
    { path: join(home, '.local', 'bin', 'antigravity-acp'), isAgyCli: false },
    { path: join(home, '.local', 'bin', 'agy-acp'), isAgyCli: false },
    { path: '/usr/local/bin/antigravity-acp', isAgyCli: false },
    { path: '/usr/bin/antigravity-acp', isAgyCli: false },
  ];

  // Check T3/Antigravity provider cache layout if present: ~/.t3/userdata/providers/antigravity/<hash>/...
  const t3ProvidersDir = join(home, '.t3', 'userdata', 'providers', 'antigravity');
  const t3AgyCandidates: Array<{ path: string; isAgyCli: boolean }> = [];
  if (existsSync(t3ProvidersDir)) {
    try {
      for (const entry of readdirSync(t3ProvidersDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const rel of ['antigravity-acp/antigravity-acp', 'antigravity-acp/bin/antigravity-acp']) {
          directCandidates.push({ path: join(t3ProvidersDir, entry.name, rel), isAgyCli: false });
        }
        for (const rel of ['antigravity-cli/agy', 'antigravity-cli/bin/agy']) {
          t3AgyCandidates.push({ path: join(t3ProvidersDir, entry.name, rel), isAgyCli: true });
        }
      }
    } catch {
      /* Ignore unreadable provider directory. */
    }
  }

  const agyCandidates: Array<{ path: string; isAgyCli: boolean }> = [
    { path: join(home, '.antigravity', 'bin', 'agy'), isAgyCli: true },
    { path: join(home, '.local', 'bin', 'agy'), isAgyCli: true },
    { path: '/usr/local/bin/agy', isAgyCli: true },
    { path: '/usr/bin/agy', isAgyCli: true },
    ...t3AgyCandidates,
  ];

  for (const candidate of [...directCandidates, ...agyCandidates]) {
    if (!existsSync(candidate.path)) continue;
    const blocked = detectSnapOrDesktopIde(candidate.path);
    if (blocked) {
      skipped.push({ path: resolve(candidate.path), kind: blocked.kind, reason: blocked.reason });
      continue;
    }
    if (isRunnableFile(candidate.path)) {
      return { executable: candidate.path, isAgyCli: candidate.isAgyCli };
    }
  }

  return null;
}

/**
 * Inspect Antigravity ACP binary discovery without throwing, returning a structured
 * diagnostic report including any skipped Snap/desktop IDE launchers and actionable setup steps.
 *
 * Precedence:
 * 1. Explicit `options.executablePath`
 * 2. `MLSTACK_ANTIGRAVITY_ACP_BIN` or `ANTIGRAVITY_ACP_BIN` environment variable
 * 3. `PATH` lookup (`antigravity-acp`, `agy-acp`, then `agy` invoked as `agy acp`; never bare `antigravity`)
 * 4. Standard local installation directories
 */
export function inspectAntigravityAcpDiscovery(
  options: AntigravityBinaryDiscoveryOptions = {},
): AntigravityDiscoveryReport {
  const env = options.env ?? process.env;
  const extraArgs = options.args ? [...options.args] : [];
  const skippedCandidates: AntigravitySkippedCandidate[] = [];

  if (options.executablePath && options.executablePath.trim()) {
    const resolved = resolve(options.executablePath.trim());
    const blocked = detectSnapOrDesktopIde(resolved);
    if (blocked) {
      skippedCandidates.push({ path: resolved, kind: blocked.kind, reason: blocked.reason });
      return {
        found: false,
        resolution: null,
        code: 'snap_ide_blocked',
        error: blocked.reason,
        action: SETUP_ACTION,
        skippedCandidates,
      };
    }
    if (!isRunnableFile(resolved)) {
      return {
        found: false,
        resolution: null,
        code: 'invalid_executable',
        error: `Explicit Antigravity ACP executable not found or not executable: ${resolved}`,
        action: SETUP_ACTION,
        skippedCandidates,
      };
    }
    const { args, invocation } = normalizeInvocationArgs(resolved, extraArgs);
    return {
      found: true,
      resolution: { executable: resolved, args, source: 'explicit', invocation },
      code: 'ok',
      error: null,
      action: null,
      skippedCandidates,
    };
  }

  const envBin = env.MLSTACK_ANTIGRAVITY_ACP_BIN?.trim() || env.ANTIGRAVITY_ACP_BIN?.trim();
  if (envBin) {
    const resolved = resolve(envBin);
    const blocked = detectSnapOrDesktopIde(resolved);
    if (blocked) {
      skippedCandidates.push({ path: resolved, kind: blocked.kind, reason: blocked.reason });
      return {
        found: false,
        resolution: null,
        code: 'snap_ide_blocked',
        error: blocked.reason,
        action: SETUP_ACTION,
        skippedCandidates,
      };
    }
    if (!isRunnableFile(resolved)) {
      return {
        found: false,
        resolution: null,
        code: 'invalid_executable',
        error: `Antigravity ACP binary from env (${envBin}) not found or not executable: ${resolved}`,
        action: SETUP_ACTION,
        skippedCandidates,
      };
    }
    const { args, invocation } = normalizeInvocationArgs(resolved, extraArgs);
    return {
      found: true,
      resolution: { executable: resolved, args, source: 'env', invocation },
      code: 'ok',
      error: null,
      action: null,
      skippedCandidates,
    };
  }

  const fromPath = findInPath(
    [
      { name: 'antigravity-acp', isAgyCli: false },
      { name: 'agy-acp', isAgyCli: false },
      { name: 'agy', isAgyCli: true },
    ],
    env.PATH,
    skippedCandidates,
  );
  if (fromPath) {
    const { args, invocation } = normalizeInvocationArgs(fromPath.executable, extraArgs, fromPath.isAgyCli);
    return {
      found: true,
      resolution: { executable: fromPath.executable, args, source: 'path', invocation },
      code: 'ok',
      error: null,
      action: null,
      skippedCandidates,
    };
  }

  const home = options.homeDir ?? homedir();
  const fromKnown = findInKnownLocations(home, skippedCandidates);
  if (fromKnown) {
    const { args, invocation } = normalizeInvocationArgs(fromKnown.executable, extraArgs, fromKnown.isAgyCli);
    return {
      found: true,
      resolution: { executable: fromKnown.executable, args, source: 'known_location', invocation },
      code: 'ok',
      error: null,
      action: null,
      skippedCandidates,
    };
  }

  // Record any Snap/desktop `antigravity` on PATH so diagnostics explain why it was intentionally skipped.
  scanSkippedDesktopIdeInPath(env.PATH, skippedCandidates);
  const skippedIde = skippedCandidates.find(c => c.kind === 'snap_ide' || c.kind === 'desktop_ide');
  if (skippedIde) {
    return {
      found: false,
      resolution: null,
      code: 'snap_ide_blocked',
      error:
        `Antigravity ACP binary not found on PATH or standard install locations ` +
        `(skipped desktop/Snap IDE launcher at ${skippedIde.path} to avoid opening the GUI IDE). ` +
        `Install the \`agy\` CLI (\`agy acp\`), pass \`executablePath\`, or set MLSTACK_ANTIGRAVITY_ACP_BIN.`,
      action: SETUP_ACTION,
      skippedCandidates,
    };
  }

  return {
    found: false,
    resolution: null,
    code: 'not_installed',
    error:
      'Antigravity ACP binary not found on PATH or standard install locations (`antigravity-acp`, `agy-acp`, or `agy`). ' +
      'Pass `executablePath` to AntigravityAcpAdapter or set MLSTACK_ANTIGRAVITY_ACP_BIN.',
    action: SETUP_ACTION,
    skippedCandidates,
  };
}

/**
 * Discover the Antigravity ACP binary/entrypoint with deterministic precedence:
 * 1. Explicit `options.executablePath`
 * 2. `MLSTACK_ANTIGRAVITY_ACP_BIN` or `ANTIGRAVITY_ACP_BIN` environment variable
 * 3. `PATH` lookup (`antigravity-acp`, `agy-acp`, `agy` -> `agy acp`; never Snap/desktop `antigravity`)
 * 4. Standard local installation directories
 */
export function discoverAntigravityAcpBinary(
  options: AntigravityBinaryDiscoveryOptions = {},
): AntigravityBinaryResolution {
  const report = inspectAntigravityAcpDiscovery(options);
  if (report.resolution) return report.resolution;
  throw new Error(report.error ?? 'Antigravity ACP binary not found');
}
