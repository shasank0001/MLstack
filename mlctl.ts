#!/usr/bin/env node
/**
 * mlctl — Agent-agnostic MLStack execution control plane CLI.
 * Thin compatibility entrypoint wiring optional integrations into `@mlstack/cli`.
 * Zero LLM / Pi dependencies; read-only commands read `.mlstack/ledger.db` directly in WAL mode.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  formatMlctlHelp,
  registerMlctlExtensions,
  runMlctl,
  runMlctlCli,
  type MlctlOptions,
} from '@mlstack/cli';
// Side-effect imports register the root detached worker (statistical promotion comparator + sinks)
// and built-in MLflow/Trackio sinks in @mlstack/engine.
import './src/supervisor.js';
import './src/telemetry-sink.js';
import { Store } from '@mlstack/engine';
import { listProfiles, loadProfile } from './workflows/profiles.js';
import { inspectDataset } from './integrations/dataset-inspect/index.js';
import { ContextMemory } from './integrations/memory/memory.js';
import {
  probeLiveDaemonHealth,
  queryDaemonAutoModeStatus,
  registerDaemonAdapterResolver,
  startHeadlessStudyAuto,
  stopDaemonAutoMode,
} from '@mlstack/daemon';
import { resolveAntigravityDefaultAdapter, startWorkbenchUi } from './apps/workbench/server/index.js';

registerDaemonAdapterResolver(resolveAntigravityDefaultAdapter);

const projectMemoryExtension = {
  async list(projectRoot: string) {
    const store = new Store(projectRoot, { readOnly: true });
    try {
      const records = await new ContextMemory(store).list('project');
      return records.filter(r => r.scope === 'project').map(r => ({ ...r, scope: 'project' as const }));
    } finally {
      store.close();
    }
  },
  async search(projectRoot: string, query: string) {
    const store = new Store(projectRoot, { readOnly: true });
    try {
      const records = await new ContextMemory(store).search(query, 'project');
      return records.filter(r => r.scope === 'project').map(r => ({ ...r, scope: 'project' as const }));
    } finally {
      store.close();
    }
  },
  async add(projectRoot: string, input: { key: string; text: string; source?: string }) {
    const store = new Store(projectRoot, { readOnly: true });
    try {
      const ack = await new ContextMemory(store).record({
        scope: 'project',
        key: input.key,
        text: input.text,
        source: input.source,
      });
      return {
        ok: ack.ok,
        ...(ack.record ? { record: { ...ack.record, scope: 'project' as const } } : {}),
        ...(ack.error ? { error: ack.error } : {}),
      };
    } finally {
      store.close();
    }
  },
};

registerMlctlExtensions({
  listProfiles,
  loadProfile,
  inspectDataset,
  launchWorkbenchUi: startWorkbenchUi,
  startHeadlessStudyAuto,
  queryDaemonAutoModeStatus,
  stopDaemonAutoMode,
  probeDaemonHealth: probeLiveDaemonHealth,
  projectMemory: projectMemoryExtension,
});

export { formatMlctlHelp, runMlctl, type MlctlOptions };

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();

if (isEntrypoint) {
  void runMlctlCli(process.argv.slice(2));
}
