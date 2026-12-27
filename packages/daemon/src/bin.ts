#!/usr/bin/env node
import { lstatSync, realpathSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readSecretFromFd } from './auth.js';
import type { DaemonServerOptions } from './types.js';
import { startDaemonServer } from './server.js';

function canonicalOrAbsolute(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function containsPath(directory: string, path: string): boolean {
  return path === directory || path.startsWith(directory === '/' ? '/' : directory + '/');
}

/** Use the implicit working directory only when it identifies an existing project. */
export function resolveImplicitProjectRoot(cwd: string): string | null {
  const root = resolve(cwd);
  if (root === '/' || root.trim() !== root || /[\\\p{Cc}\p{Cf}\p{Cs}\uFFFD]/u.test(root) || root.normalize('NFKC') !== root) {
    return null;
  }

  try {
    if (realpathSync.native(root) !== root || !lstatSync(root).isDirectory()) return null;
    if ([homedir(), userInfo().homedir].some(home => containsPath(root, canonicalOrAbsolute(home)))) return null;
    if (root === canonicalOrAbsolute(tmpdir())) return null;

    const stateBase = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
    const stateDir = canonicalOrAbsolute(join(stateBase, 'mlstack'));
    if (containsPath(root, stateDir) || containsPath(stateDir, root)) return null;
    const git = lstatSync(join(root, '.git'), { throwIfNoEntry: false });
    const state = lstatSync(join(root, '.mlstack'), { throwIfNoEntry: false });
    if (git?.isSymbolicLink() || state?.isSymbolicLink()) return null;
    return git?.isDirectory() || git?.isFile() || state?.isDirectory() ? root : null;
  } catch {
    return null;
  }
}

function parseFdFlag(raw: string | undefined, flagName: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${flagName} must be a non-negative integer file descriptor (got ${String(raw)})`);
  }
  return n;
}

export async function runDaemonCli(argv = process.argv.slice(2), memory?: DaemonServerOptions['memory']): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      project: { type: 'string' },
      'recover-study': { type: 'string' },
      'no-project': { type: 'boolean', default: false },
      host: { type: 'string' },
      port: { type: 'string' },
      'mock-acp': { type: 'boolean', default: false },
      'admin-token-fd': { type: 'string' },
      'admin-token-stdin': { type: 'boolean', default: false },
      'parent-lifeline-fd': { type: 'string' },
      'remote-monitor-token-fd': { type: 'string' },
      'allow-private-network': { type: 'boolean', default: false },
      'allowed-host': { type: 'string', multiple: true },
      'static-dir': { type: 'string' },
      'no-browser-local': { type: 'boolean', default: false },
      'require-auth-for-reads': { type: 'boolean', default: false },
      'no-wait': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  if (values['admin-token-fd'] !== undefined && values['admin-token-stdin']) {
    throw new Error('Specify only one of --admin-token-fd or --admin-token-stdin');
  }
  if (values['no-project'] && values.project !== undefined) {
    throw new Error('Specify only one of --project or --no-project');
  }

  let adminToken: string | undefined;
  if (values['admin-token-stdin']) {
    adminToken = readSecretFromFd(0, 'admin-token-stdin');
  } else if (values['admin-token-fd'] !== undefined) {
    adminToken = readSecretFromFd(parseFdFlag(values['admin-token-fd'], '--admin-token-fd'), 'admin-token-fd');
  }

  const remoteMonitorTokens: string[] = [];
  if (values['remote-monitor-token-fd'] !== undefined) {
    remoteMonitorTokens.push(
      readSecretFromFd(
        parseFdFlag(values['remote-monitor-token-fd'], '--remote-monitor-token-fd'),
        'remote-monitor-token-fd',
      ),
    );
  }

  const parentLifelineFd =
    values['parent-lifeline-fd'] !== undefined
      ? parseFdFlag(values['parent-lifeline-fd'], '--parent-lifeline-fd')
      : undefined;

  const port = values.port !== undefined ? Number(values.port) : 4173;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--port must be an integer in 0..65535 (got ${String(values.port)})`);
  }

  const browserLocal = values['no-browser-local']
    ? false
    : values['static-dir'] !== undefined || !adminToken;

  const explicitEnvProject = process.env.MLSTACK_PROJECT?.trim();
  const projectRoot: string | null = values['no-project']
    ? null
    : values.project !== undefined
      ? resolve(values.project)
      : explicitEnvProject
        ? resolve(explicitEnvProject)
        : resolveImplicitProjectRoot(process.cwd());
  if (values['recover-study'] !== undefined && (!values.project || !values['recover-study'].trim())) {
    throw new Error('--recover-study requires an explicit --project and study ID');
  }
  await startDaemonServer({
    memory,
    recoverStudyId: values['recover-study'],
    projectRoot,
    host: values.host,
    port,
    mockAcp: values['mock-acp'],
    adminToken,
    remoteMonitorTokens,
    browserLocal,
    allowPrivateNetwork: values['allow-private-network'],
    allowedHosts: values['allowed-host'],
    staticDir: values['static-dir'],
    requireAuthForReads: values['require-auth-for-reads'],
    noWait: values['no-wait'],
    ...(parentLifelineFd !== undefined ? { parentLifelineFd } : {}),
    onReady: values.json
      ? info => {
          process.stdout.write(`${JSON.stringify(info)}\n`);
        }
      : undefined,
  });
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  runDaemonCli().catch(error => {
    console.error(`mlstackd: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
