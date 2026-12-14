import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getAsyncSinkRunnerScript, setAsyncSinkRunnerScript } from '@mlstack/engine/telemetry-sink';

// Preserve root async MLflow/Trackio sink dispatch when launching detached workers from root callers.
if (!getAsyncSinkRunnerScript()) {
  const defaultSinkRunner = fileURLToPath(new URL('./telemetry-sink.js', import.meta.url));
  if (existsSync(defaultSinkRunner)) {
    setAsyncSinkRunnerScript(defaultSinkRunner);
  }
}

export * from '@mlstack/engine/supervisor';
