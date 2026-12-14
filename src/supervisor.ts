import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getWorkerScript, setWorkerScript } from '@mlstack/engine/supervisor';
import { getAsyncSinkRunnerScript, setAsyncSinkRunnerScript } from '@mlstack/engine/telemetry-sink';

// Preserve root detached worker wiring (statistical promotion comparator + MLflow/Trackio sinks)
// when launching detached workers from root callers.
if (!getWorkerScript()) {
  const defaultWorker = fileURLToPath(new URL('./worker.js', import.meta.url));
  if (existsSync(defaultWorker)) {
    setWorkerScript(defaultWorker);
  }
}

if (!getAsyncSinkRunnerScript()) {
  const defaultSinkRunner = fileURLToPath(new URL('./telemetry-sink.js', import.meta.url));
  if (existsSync(defaultSinkRunner)) {
    setAsyncSinkRunnerScript(defaultSinkRunner);
  }
}

export * from '@mlstack/engine/supervisor';
