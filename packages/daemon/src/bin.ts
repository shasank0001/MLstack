#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readSecretFromFd } from './auth.js';
import { startDaemonServer } from './server.js';

function parseFdFlag(raw: string | undefined, flagName: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${flagName} must be a non-negative integer file descriptor (got ${String(raw)})`);
  }
  return n;
}

export async function runDaemonCli(argv = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      project: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      'mock-acp': { type: 'boolean', default: false },
      'admin-token-fd': { type: 'string' },
      'admin-token-stdin': { type: 'boolean', default: false },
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

  const port = values.port !== undefined ? Number(values.port) : 4173;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--port must be an integer in 0..65535 (got ${String(values.port)})`);
  }

  const browserLocal = values['no-browser-local']
    ? false
    : values['static-dir'] !== undefined || !adminToken;

  const projectRoot = resolve(values.project ?? process.env.MLSTACK_PROJECT ?? process.cwd());
  await startDaemonServer({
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
