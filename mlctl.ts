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
import { listProfiles, loadProfile } from './workflows/profiles.js';
import { inspectDataset } from './integrations/dataset-inspect/index.js';
import {
  probeLiveDaemonHealth,
  queryDaemonAutoModeStatus,
  registerDaemonAdapterResolver,
  startHeadlessStudyAuto,
  stopDaemonAutoMode,
} from '@mlstack/daemon';
import { resolveAntigravityDefaultAdapter, startWorkbenchUi } from './apps/workbench/server/index.js';

registerDaemonAdapterResolver(resolveAntigravityDefaultAdapter);

registerMlctlExtensions({
  listProfiles,
  loadProfile,
  inspectDataset,
  launchWorkbenchUi: startWorkbenchUi,
  startHeadlessStudyAuto,
  queryDaemonAutoModeStatus,
  stopDaemonAutoMode,
  probeDaemonHealth: probeLiveDaemonHealth,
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
