import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { inspectAntigravityAcpDiscovery } from '../antigravity/discovery.js';

export interface AcpMcpServerConfig {
  name: string;
  transport?: 'http' | 'sse' | 'stdio';
  url?: string;
  headers?: Array<{ name: string; value: string }>;
  command?: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
}

export interface AcpProviderSpec {
  /** Stable identifier (e.g. 'antigravity', 'mistral-vibe', 'gemini-cli', or custom ACP registry id). */
  id: string;
  /** Human-readable provider label for UI and diagnostics. */
  label: string;
  /** Primary command or executable path (e.g. 'vibe-acp', 'gemini', 'npx', 'uvx', '/abs/path'). */
  command?: string;
  /** Alternative executable names checked on PATH in precedence order. */
  pathCandidates?: ReadonlyArray<{ executable: string; args?: readonly string[] }>;
  /** Known installation paths checked after PATH. */
  knownPaths?: ReadonlyArray<{ path: string; args?: readonly string[] }>;
  /** Environment variable names checked before PATH (highest precedence after explicit `executablePath`). */
  envVars?: readonly string[];
  /** Default CLI arguments passed to the ACP binary. */
  args?: readonly string[];
  /** Extra environment variables merged into the subprocess env. */
  env?: NodeJS.ProcessEnv;
  /** Exact verified CLI command users can copy to sign in. */
  signInCommand?: string;
  /** Actionable sign-in instruction shown when authentication is required. */
  signInHint?: string;
  /** Actionable install instruction shown when the executable is missing. */
  installHint?: string;
  /** Optional MCP servers forwarded in ACP `session/new`. */
  mcpServers?: readonly AcpMcpServerConfig[];
  /** Whether this spec uses Antigravity's specialized Snap/IDE-blocking discovery. */
  useAntigravityDiscovery?: boolean;
}

export interface AcpBinaryDiscoveryResult {
  found: boolean;
  executable: string | null;
  args: string[];
  source: 'explicit' | 'env' | 'path' | 'known_location' | null;
  code: 'ok' | 'not_installed' | 'snap_ide_blocked' | 'invalid_executable';
  error: string | null;
  action: string | null;
}

export interface AcpBinaryDiscoveryOptions {
  executablePath?: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

const SAFE_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,48}$/;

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

function findExecutableInPath(name: string, pathEnv: string | undefined): string | null {
  if (!pathEnv || !name || name.includes('/') || name.includes('\\')) return null;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isRunnableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve any ACP CLI executable deterministically without using a shell.
 * Precedence:
 * 1. Explicit `options.executablePath`
 * 2. Configured `spec.envVars`
 * 3. `spec.command` (absolute path or PATH lookup) & `spec.pathCandidates` on PATH
 * 4. `spec.knownPaths` under `homeDir` / standard prefixes
 */
export function discoverAcpProviderBinary(
  spec: AcpProviderSpec,
  options: AcpBinaryDiscoveryOptions = {},
): AcpBinaryDiscoveryResult {
  const env = options.env ?? process.env;
  const extraArgs = options.args ? [...options.args] : [];
  const defaultArgs = spec.args ? [...spec.args] : [];
  const installAction =
    spec.installHint ??
    `Install the ${spec.label} ACP CLI so it is available on PATH, or configure its executable path.`;

  if (spec.useAntigravityDiscovery) {
    const report = inspectAntigravityAcpDiscovery({
      executablePath: options.executablePath,
      args: [...defaultArgs, ...extraArgs],
      env,
      homeDir: options.homeDir,
    });
    return {
      found: report.found,
      executable: report.resolution?.executable ?? null,
      args: report.resolution?.args ?? [],
      source: report.resolution?.source ?? null,
      code: report.code,
      error: report.error,
      action: report.action,
    };
  }

  // 1. Explicit executablePath
  if (options.executablePath && options.executablePath.trim()) {
    const raw = options.executablePath.trim();
    const resolved = isAbsolute(raw) ? resolve(raw) : findExecutableInPath(raw, env.PATH);
    if (!resolved || !isRunnableFile(resolved)) {
      return {
        found: false,
        executable: null,
        args: [],
        source: null,
        code: 'invalid_executable',
        error: `Explicit ${spec.label} ACP executable not found or not executable: ${raw}`,
        action: installAction,
      };
    }
    return {
      found: true,
      executable: resolved,
      args: [...defaultArgs, ...extraArgs],
      source: 'explicit',
      code: 'ok',
      error: null,
      action: null,
    };
  }

  // 2. Environment variables
  for (const envKey of spec.envVars ?? []) {
    const val = env[envKey]?.trim();
    if (!val) continue;
    const resolved = isAbsolute(val) ? resolve(val) : findExecutableInPath(val, env.PATH);
    if (!resolved || !isRunnableFile(resolved)) {
      return {
        found: false,
        executable: null,
        args: [],
        source: null,
        code: 'invalid_executable',
        error: `${spec.label} ACP binary from ${envKey} (${val}) not found or not executable.`,
        action: installAction,
      };
    }
    return {
      found: true,
      executable: resolved,
      args: [...defaultArgs, ...extraArgs],
      source: 'env',
      code: 'ok',
      error: null,
      action: null,
    };
  }

  // 3. Explicit spec.command (supports absolute paths, npx, uvx, or named binaries on PATH)
  if (spec.command && spec.command.trim()) {
    const cmd = spec.command.trim();
    const resolved = isAbsolute(cmd) ? resolve(cmd) : findExecutableInPath(cmd, env.PATH);
    if (resolved && isRunnableFile(resolved)) {
      return {
        found: true,
        executable: resolved,
        args: [...defaultArgs, ...extraArgs],
        source: isAbsolute(cmd) ? 'explicit' : 'path',
        code: 'ok',
        error: null,
        action: null,
      };
    }
  }

  // 4. PATH candidates
  for (const cand of spec.pathCandidates ?? []) {
    const found = findExecutableInPath(cand.executable, env.PATH);
    if (found) {
      return {
        found: true,
        executable: found,
        args: [...(cand.args ?? defaultArgs), ...extraArgs],
        source: 'path',
        code: 'ok',
        error: null,
        action: null,
      };
    }
  }

  // 5. Known locations
  const home = options.homeDir ?? homedir();
  for (const known of spec.knownPaths ?? []) {
    const expanded = known.path.startsWith('~/') ? join(home, known.path.slice(2)) : known.path;
    if (isRunnableFile(expanded)) {
      return {
        found: true,
        executable: expanded,
        args: [...(known.args ?? defaultArgs), ...extraArgs],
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
    error: `${spec.label} ACP CLI not found on PATH or standard install locations.`,
    action: installAction,
  };
}

export const ANTIGRAVITY_ACP_PRESET: AcpProviderSpec = {
  id: 'antigravity',
  label: 'Antigravity',
  useAntigravityDiscovery: true,
  signInCommand: 'agy login',
  signInHint: 'Run `agy login` in your terminal to sign in to your Antigravity account, then retry.',
  installHint:
    'Install the Antigravity CLI so `agy acp` is available on PATH, or set MLSTACK_ANTIGRAVITY_ACP_BIN.',
};

export const MISTRAL_VIBE_ACP_PRESET: AcpProviderSpec = {
  id: 'mistral-vibe',
  label: 'Mistral Vibe',
  envVars: ['MLSTACK_MISTRAL_VIBE_ACP_BIN', 'MISTRAL_VIBE_ACP_BIN'],
  pathCandidates: [
    { executable: 'vibe-acp', args: [] },
    { executable: 'mistral-vibe-acp', args: [] },
    { executable: 'vibe', args: ['--acp'] },
  ],
  knownPaths: [
    { path: '~/.local/bin/vibe-acp', args: [] },
    { path: '~/.local/bin/vibe', args: ['--acp'] },
    { path: '/usr/local/bin/vibe-acp', args: [] },
  ],
  signInCommand: 'vibe --setup',
  signInHint: 'Run `vibe --setup` in your terminal to authenticate your Mistral Vibe account, then retry.',
  installHint: 'Install Mistral Vibe CLI (`vibe-acp` or `vibe`) on PATH, or set MLSTACK_MISTRAL_VIBE_ACP_BIN.',
};

export const GEMINI_CLI_ACP_PRESET: AcpProviderSpec = {
  id: 'gemini-cli',
  label: 'Gemini CLI',
  envVars: ['MLSTACK_GEMINI_ACP_BIN', 'GEMINI_ACP_BIN'],
  pathCandidates: [{ executable: 'gemini', args: ['--experimental-acp'] }],
  knownPaths: [
    { path: '~/.local/bin/gemini', args: ['--experimental-acp'] },
    { path: '/usr/local/bin/gemini', args: ['--experimental-acp'] },
    { path: '/usr/bin/gemini', args: ['--experimental-acp'] },
  ],
  signInCommand: 'gemini',
  signInHint: 'Run `gemini` in your terminal to sign in with your Google account, then retry.',
  installHint: 'Install Gemini CLI (`gemini`) on PATH, or set MLSTACK_GEMINI_ACP_BIN.',
};

export const BUILTIN_ACP_PRESETS: readonly AcpProviderSpec[] = [
  ANTIGRAVITY_ACP_PRESET,
  MISTRAL_VIBE_ACP_PRESET,
  GEMINI_CLI_ACP_PRESET,
];

/**
 * Validate and create a custom ACP Registry provider spec (`{ id, command, args, env }`),
 * supporting direct binaries, `npx`, or `uvx` without shell interpolation.
 */
export function createCustomAcpProviderSpec(input: {
  id: string;
  label?: string;
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  signInCommand?: string;
  signInHint?: string;
  installHint?: string;
  mcpServers?: readonly AcpMcpServerConfig[];
}): AcpProviderSpec {
  const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : '';
  if (!SAFE_PROVIDER_ID_RE.test(id)) {
    throw new Error(`Invalid ACP provider id "${String(input.id)}"`);
  }
  const command = typeof input.command === 'string' ? input.command.trim() : '';
  if (!command || /[\x00-\x1F\x7F]/.test(command)) {
    throw new Error(`Invalid ACP command for provider "${id}"`);
  }
  const args = Array.isArray(input.args)
    ? input.args.map(a => {
        if (typeof a !== 'string' || /[\x00-\x1F\x7F]/.test(a)) {
          throw new Error(`Invalid ACP arg for provider "${id}"`);
        }
        return a;
      })
    : [];
  const label = (typeof input.label === 'string' && input.label.trim()) ? input.label.trim().slice(0, 64) : id;
  return {
    id,
    label,
    command,
    args,
    ...(input.env ? { env: { ...input.env } } : {}),
    ...(input.signInCommand ? { signInCommand: input.signInCommand } : {}),
    ...(input.signInHint ? { signInHint: input.signInHint } : {}),
    ...(input.installHint ? { installHint: input.installHint } : {}),
    ...(input.mcpServers ? { mcpServers: [...input.mcpServers] } : {}),
  };
}

/**
 * Parse optional JSON array of custom ACP Registry agents from `MLSTACK_ACP_PROVIDERS_JSON`.
 * Ignores malformed env entries safely rather than crashing startup.
 */
export function parseCustomAcpProvidersEnv(env: NodeJS.ProcessEnv = process.env): AcpProviderSpec[] {
  const raw = env.MLSTACK_ACP_PROVIDERS_JSON?.trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const specs: AcpProviderSpec[] = [];
    const seen = new Set<string>();
    for (const item of parsed.slice(0, 16)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id !== 'string' || typeof rec.command !== 'string') continue;
      const spec = createCustomAcpProviderSpec({
        id: rec.id,
        label: typeof rec.label === 'string' ? rec.label : undefined,
        command: rec.command,
        args: Array.isArray(rec.args) ? rec.args.filter((a): a is string => typeof a === 'string') : [],
        env:
          rec.env && typeof rec.env === 'object' && !Array.isArray(rec.env)
            ? Object.fromEntries(
                Object.entries(rec.env as Record<string, unknown>).filter(
                  (entry): entry is [string, string] => typeof entry[1] === 'string',
                ),
              )
            : undefined,
        signInCommand: typeof rec.signInCommand === 'string' ? rec.signInCommand : undefined,
        signInHint: typeof rec.signInHint === 'string' ? rec.signInHint : undefined,
      });
      if (seen.has(spec.id)) continue;
      seen.add(spec.id);
      specs.push(spec);
    }
    return specs;
  } catch {
    return [];
  }
}
