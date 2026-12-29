import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

interface ProviderLoginSpec {
  label: string;
  envVars: readonly string[];
  pathCandidates: readonly string[];
  knownPaths: readonly string[];
  args: readonly string[];
  fallbackCommand: string;
}

// The renderer may select a built-in flow, never an executable or arguments.
const loginSpecs: Record<'codex' | 'claude' | 'antigravity' | 'mistral-vibe' | 'gemini-cli', ProviderLoginSpec> = {
  codex: {
    label: 'Codex',
    envVars: ['MLSTACK_CODEX_BIN', 'CODEX_BIN'],
    pathCandidates: ['codex'],
    knownPaths: ['~/.local/bin/codex', '/usr/local/bin/codex', '/usr/bin/codex'],
    args: ['login'],
    fallbackCommand: 'codex login',
  },
  claude: {
    label: 'Claude Code',
    envVars: ['MLSTACK_CLAUDE_BIN', 'CLAUDE_BIN'],
    pathCandidates: ['claude'],
    knownPaths: ['~/.claude/local/claude', '~/.local/bin/claude', '/usr/local/bin/claude', '/usr/bin/claude'],
    args: ['auth', 'login'],
    fallbackCommand: 'claude auth login',
  },
  antigravity: {
    label: 'Antigravity',
    envVars: ['MLSTACK_ANTIGRAVITY_ACP_BIN'],
    pathCandidates: ['agy'],
    knownPaths: ['~/.local/bin/agy', '/usr/local/bin/agy', '/usr/bin/agy'],
    args: ['login'],
    fallbackCommand: 'agy login',
  },
  'mistral-vibe': {
    label: 'Mistral Vibe',
    envVars: ['MLSTACK_MISTRAL_VIBE_ACP_BIN', 'MISTRAL_VIBE_ACP_BIN'],
    pathCandidates: ['vibe', 'vibe-acp'],
    knownPaths: [
      '~/.local/bin/vibe',
      '~/.local/bin/vibe-acp',
      '/usr/local/bin/vibe',
      '/usr/local/bin/vibe-acp',
    ],
    args: ['--setup'],
    fallbackCommand: 'vibe --setup',
  },
  'gemini-cli': {
    label: 'Gemini CLI',
    envVars: ['MLSTACK_GEMINI_ACP_BIN', 'GEMINI_ACP_BIN'],
    pathCandidates: ['gemini'],
    knownPaths: ['~/.local/bin/gemini', '/usr/local/bin/gemini', '/usr/bin/gemini'],
    args: [],
    fallbackCommand: 'gemini',
  },
};

export type LoginProvider = keyof typeof loginSpecs;

export function isLoginProvider(id: unknown): id is LoginProvider {
  return typeof id === 'string' && Object.hasOwn(loginSpecs, id);
}

const terminals: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['gnome-terminal', ['--']],
  ['konsole', ['-e']],
  ['xfce4-terminal', ['-x']],
  ['kitty', ['--']],
  ['alacritty', ['-e']],
  ['wezterm', ['start', '--']],
  ['foot', ['--']],
  ['tilix', ['-e']],
  ['terminator', ['-x']],
  ['x-terminal-emulator', ['-e']],
  ['xterm', ['-e']],
];

export interface LoginInvocationOptions {
  isExecutable?: (filePath: string) => boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

function defaultIsExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPath(
  name: string,
  pathEnv: string | undefined,
  isExec: (filePath: string) => boolean,
): string | null {
  if (!pathEnv || !name || name.includes('/') || name.includes('\\')) return null;
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExec(candidate)) return candidate;
  }
  return null;
}

function resolveProviderCli(
  id: LoginProvider,
  isExec: (filePath: string) => boolean,
  env: NodeJS.ProcessEnv,
  home: string,
): string {
  const spec = loginSpecs[id];
  for (const envKey of spec.envVars) {
    const raw = env[envKey]?.trim();
    if (!raw) continue;
    const resolved = isAbsolute(raw) ? resolve(raw) : findInPath(raw, env.PATH, isExec);
    if (resolved && isExec(resolved)) return resolved;
  }
  for (const name of spec.pathCandidates) {
    const found = findInPath(name, env.PATH, isExec);
    if (found) return found;
  }
  for (const known of spec.knownPaths) {
    const expanded = known.startsWith('~/') ? join(home, known.slice(2)) : known;
    if (isExec(expanded)) return expanded;
  }
  throw new Error(`${spec.label} CLI not found. Install it or run \`${spec.fallbackCommand}\` in your terminal.`);
}

function resolveTerminal(
  isExec: (filePath: string) => boolean,
  env: NodeJS.ProcessEnv,
): { executable: string; flagArgs: readonly string[] } {
  for (const [name, flagArgs] of terminals) {
    const fromPath = findInPath(name, env.PATH, isExec);
    if (fromPath) return { executable: fromPath, flagArgs };
    for (const prefix of ['/usr/bin', '/usr/local/bin']) {
      const candidate = join(prefix, name);
      if (isExec(candidate)) return { executable: candidate, flagArgs };
    }
  }
  throw new Error('No supported terminal found. Run the sign-in command in your own terminal.');
}

export function loginInvocation(
  id: LoginProvider,
  options: LoginInvocationOptions = {},
): { executable: string; args: string[]; cliPath: string } {
  const isExec = options.isExecutable ?? defaultIsExecutable;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const cliPath = resolveProviderCli(id, isExec, env, home);
  const terminal = resolveTerminal(isExec, env);
  return {
    executable: terminal.executable,
    args: [...terminal.flagArgs, cliPath, ...loginSpecs[id].args],
    cliPath,
  };
}

export async function openProviderLogin(id: LoginProvider): Promise<void> {
  const { executable, args, cliPath } = loginInvocation(id);
  const cliDir = dirname(cliPath);
  const currentPath = process.env.PATH ?? '';
  const pathParts = currentPath ? currentPath.split(delimiter) : [];
  const env: NodeJS.ProcessEnv = pathParts.includes(cliDir)
    ? process.env
    : { ...process.env, PATH: currentPath ? `${cliDir}${delimiter}${currentPath}` : cliDir };
  await new Promise<void>((resolveLaunch, rejectLaunch) => {
    const child = spawn(executable, args, {
      cwd: homedir(),
      env,
      stdio: 'ignore',
      detached: true,
      shell: false,
    });
    child.once('error', rejectLaunch);
    child.once('spawn', () => {
      child.unref();
      resolveLaunch();
    });
  });
}
