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
import { getContextMemory } from './integrations/memory/memory.js';
import './src/supervisor.js';
import './src/telemetry-sink.js';
import { resolveAntigravityAdapter } from './integrations/agents/antigravity/index.js';
import { createDefaultProviderRegistry } from './integrations/agents/registry.js';

export { resolveAntigravityAdapter as resolveAntigravityDaemonAdapter };

registerDaemonAdapterResolver(resolveAntigravityAdapter);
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
  runDaemonCli(process.argv.slice(2), getContextMemory).catch(error => {
    console.error(`mlstackd: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
