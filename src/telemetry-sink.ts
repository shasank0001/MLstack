import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dispatchAsyncSinks,
  getAsyncSinkRunnerScript,
  loadProjectSinksConfig,
  publishToSinks,
  registerTelemetrySink,
  resolveConfiguredSinks,
  setAsyncSinkRunnerScript,
  Store,
  type ProjectSinksFile,
  type SinkPublishResult,
  type TelemetrySink,
} from '@mlstack/engine';
import { MlflowTelemetrySink, registerMlflowSink } from '../integrations/mlflow/index.js';
import { registerTrackioSink, TrackioTelemetrySink } from '../integrations/trackio/index.js';

export {
  dispatchAsyncSinks,
  loadProjectSinksConfig,
  MlflowTelemetrySink,
  publishToSinks,
  registerTelemetrySink,
  resolveConfiguredSinks,
  TrackioTelemetrySink,
  type ProjectSinksFile,
  type SinkPublishResult,
  type TelemetrySink,
};

registerMlflowSink();
registerTrackioSink();
if (!getAsyncSinkRunnerScript()) {
  setAsyncSinkRunnerScript(fileURLToPath(import.meta.url));
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (isEntrypoint) {
  const [root, runId, sinkFilter] = process.argv.slice(2);
  if (root && runId && existsSync(join(root, '.mlstack', 'ledger.db'))) {
    const store = new Store(root);
    const configured = resolveConfiguredSinks(store, runId);
    const requested = sinkFilter ? new Set(sinkFilter.split(',').filter(Boolean)) : null;
    const toRun = requested ? configured.filter(s => requested.has(s.name)) : configured;
    publishToSinks(store, runId, toRun)
      .catch(() => { /* Errors are already recorded in sink_status/mlflow_error. */ })
      .finally(() => store.close());
  }
}
