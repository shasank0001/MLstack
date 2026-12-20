#!/usr/bin/env node
/**
 * mlstackd — Headless MLStack control-plane daemon entrypoint.
 * Wires detached worker statistical comparator, built-in sinks, and Antigravity ACP discovery
 * into `@mlstack/daemon`.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  registerDaemonAdapterResolver,
  registerDaemonProviderRegistryResolver,
  runDaemonCli,
} from '@mlstack/daemon';
import './src/supervisor.js';
import './src/telemetry-sink.js';
import { AntigravityAcpAdapter, discoverAntigravityAcpBinary } from './integrations/agents/antigravity/index.js';
import { createDefaultProviderRegistry } from './integrations/agents/registry.js';

export function resolveAntigravityDaemonAdapter() {
  try {
    const found = discoverAntigravityAcpBinary();
    return {
      adapter: new AntigravityAcpAdapter({ executablePath: found.executable, args: found.args }),
      acpMode: 'antigravity' as const,
      acpDetail: `CLI found via ${found.source}. Each turn opens a fresh ACP session. Run \`agy login\` to sign in before use.`,
    };
  } catch {
    return {
      adapter: null,
      acpMode: 'antigravity' as const,
      acpDetail: 'ACP unavailable. Install agy on PATH, sign in and restart, or explicitly launch with --mock-acp.',
    };
  }
}

registerDaemonAdapterResolver(resolveAntigravityDaemonAdapter);
registerDaemonProviderRegistryResolver(() => createDefaultProviderRegistry());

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
