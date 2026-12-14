import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store, now } from './store.js';

export interface SinkPublishResult {
  sink: string;
  ok: boolean;
  error?: string;
  details?: Record<string, unknown>;
}

/** Pluggable non-blocking telemetry sink interface (external sinks such as MLflow/Trackio register into Engine). */
export interface TelemetrySink {
  readonly name: string;
  publish(store: Store, runId: string): Promise<SinkPublishResult>;
}

export interface ProjectSinksFile {
  sinks?: string[];
  trackio?: {
    project?: string;
    space_id?: string | null;
    python?: string;
  };
}

export type SinkFactory = (config: ProjectSinksFile) => TelemetrySink;

const registeredSinks: TelemetrySink[] = [];
const builtinSinkFactories = new Map<string, SinkFactory>();
const detachedBuiltinNames = new Set<string>(['mlflow', 'trackio']);
let asyncSinkRunnerScript: string | null = null;

export function registerTelemetrySink(sink: TelemetrySink): void {
  const idx = registeredSinks.findIndex(s => s.name === sink.name);
  if (idx >= 0) registeredSinks[idx] = sink;
  else registeredSinks.push(sink);
}

export function registerBuiltinSinkFactory(name: string, factory: SinkFactory, detached = true): void {
  builtinSinkFactories.set(name, factory);
  if (detached) detachedBuiltinNames.add(name);
}

export function setAsyncSinkRunnerScript(scriptPath: string | null): void {
  asyncSinkRunnerScript = scriptPath;
}

export function getAsyncSinkRunnerScript(): string | null {
  return asyncSinkRunnerScript ?? process.env.MLSTACK_SINK_RUNNER ?? null;
}

export function loadProjectSinksConfig(store: Store): ProjectSinksFile {
  const cfgPath = join(store.state, 'sinks.json');
  if (!existsSync(cfgPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as ProjectSinksFile;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Resolve all active sinks for a run from in-memory registrations, `.mlstack/sinks.json`, and `study.config.sinks`. */
export function resolveConfiguredSinks(store: Store, runId?: string): TelemetrySink[] {
  const fileCfg = loadProjectSinksConfig(store);
  let studySinkNames: string[] | undefined;
  if (runId) {
    try {
      const run = store.run(runId);
      const study = store.study(run.study_id);
      if (study.config?.sinks && study.config.sinks.length > 0) {
        studySinkNames = study.config.sinks;
      }
    } catch { /* Run/study may not exist yet. */ }
  }

  const requestedNames = studySinkNames ?? fileCfg.sinks;
  const resolved: TelemetrySink[] = [];
  const seen = new Set<string>();
  const add = (sink: TelemetrySink) => {
    if (!seen.has(sink.name)) {
      seen.add(sink.name);
      resolved.push(sink);
    }
  };

  if (requestedNames && requestedNames.length > 0) {
    for (const name of requestedNames) {
      const registered = registeredSinks.find(s => s.name === name);
      if (registered) {
        add(registered);
      } else {
        const factory = builtinSinkFactories.get(name);
        if (factory) add(factory(fileCfg));
      }
    }
    // Preserve custom in-memory test sinks registered in the current process.
    for (const s of registeredSinks) {
      if (!detachedBuiltinNames.has(s.name)) add(s);
    }
  } else {
    for (const s of registeredSinks) add(s);
  }
  return resolved;
}

function resolveDetachedSinkNames(store: Store, runId: string, activeSinks: TelemetrySink[]): string[] {
  const names = new Set<string>();
  for (const sink of activeSinks) {
    if (detachedBuiltinNames.has(sink.name)) names.add(sink.name);
  }
  // When running in a detached Engine worker without in-process integration registrations,
  // honor study.config.sinks / sinks.json or default 'mlflow' whenever an external runner script is configured.
  if (names.size === 0 && getAsyncSinkRunnerScript()) {
    const fileCfg = loadProjectSinksConfig(store);
    let studySinkNames: string[] | undefined;
    try {
      const run = store.run(runId);
      const study = store.study(run.study_id);
      if (study.config?.sinks && study.config.sinks.length > 0) studySinkNames = study.config.sinks;
    } catch { /* Run/study may not exist yet. */ }
    const fileSinks = fileCfg.sinks && fileCfg.sinks.length > 0 ? fileCfg.sinks : undefined;
    const requested = studySinkNames ?? fileSinks ?? ['mlflow'];
    for (const name of requested) {
      if (detachedBuiltinNames.has(name)) names.add(name);
    }
  }
  return [...names];
}

/** Publish a run synchronously through all configured/provided sinks and record per-sink status. */
export async function publishToSinks(
  store: Store,
  runId: string,
  sinks?: TelemetrySink[],
): Promise<SinkPublishResult[]> {
  const activeSinks = sinks ?? resolveConfiguredSinks(store, runId);
  const results: SinkPublishResult[] = [];
  for (const sink of activeSinks) {
    let result: SinkPublishResult;
    try {
      result = await sink.publish(store, runId);
    } catch (error) {
      result = { sink: sink.name, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    results.push(result);
    store.transaction(() => {
      const run = store.run(runId);
      run.sink_status = {
        ...(run.sink_status ?? {}),
        [sink.name]: {
          status: result.ok ? 'synced' : 'error',
          updated_at: now(),
          error: result.error ?? null,
        },
      };
      store.put('runs', run);
      store.event(result.ok ? 'sink.published' : 'sink.error', runId, { sink: sink.name, error: result.error ?? null });
    });
  }
  return results;
}

/**
 * Non-blocking detached dispatch of telemetry sinks so training/eval completion
 * and diagnostics settle immediately without blocking on external sink I/O.
 */
export function dispatchAsyncSinks(store: Store, runId: string): void {
  const activeSinks = resolveConfiguredSinks(store, runId);
  const customSinks = activeSinks.filter(s => !detachedBuiltinNames.has(s.name));
  const builtinNames = resolveDetachedSinkNames(store, runId, activeSinks);
  const runnerScript = getAsyncSinkRunnerScript();
  const runnerMissing = !!(runnerScript && !existsSync(runnerScript));
  const mlflowMissing = builtinNames.includes('mlflow') && !!(process.env.MLSTACK_PYTHON && !existsSync(process.env.MLSTACK_PYTHON));

  const allDispatchedNames = [
    ...customSinks.map(s => s.name),
    ...(runnerScript ? builtinNames : []),
  ];
  if (allDispatchedNames.length === 0) return;

  store.transaction(() => {
    const run = store.run(runId);
    const pending: NonNullable<typeof run.sink_status> = { ...(run.sink_status ?? {}) };
    for (const name of allDispatchedNames) {
      if (name === 'mlflow' && mlflowMissing) {
        const msg = `MLflow Python interpreter not found: ${process.env.MLSTACK_PYTHON}`;
        run.mlflow_error = msg;
        pending[name] = { status: 'error', updated_at: now(), error: msg };
      } else if (builtinNames.includes(name) && runnerMissing) {
        const msg = `Async sink runner script not found: ${runnerScript}`;
        pending[name] = { status: 'error', updated_at: now(), error: msg };
      } else {
        pending[name] = { status: 'pending', updated_at: now(), error: null };
      }
    }
    run.sink_status = pending;
    store.put('runs', run);
  });

  // Dispatch custom in-memory sinks asynchronously using a fresh store connection so caller may close its store.
  if (customSinks.length > 0) {
    const root = store.root;
    queueMicrotask(() => {
      let asyncStore: Store | undefined;
      try {
        asyncStore = new Store(root);
        void publishToSinks(asyncStore, runId, customSinks)
          .catch(() => { /* Recorded per-sink. */ })
          .finally(() => asyncStore?.close());
      } catch {
        asyncStore?.close();
      }
    });
  }

  const spawnableBuiltins = builtinNames.filter(name => !(name === 'mlflow' && mlflowMissing));
  if (spawnableBuiltins.length === 0 || !runnerScript || runnerMissing) return;

  const child = spawn(process.execPath, [runnerScript, store.root, runId, spawnableBuiltins.join(',')], {
    detached: true,
    stdio: 'ignore',
    cwd: store.root,
  });
  child.on('error', error => {
    try {
      store.transaction(() => {
        const run = store.run(runId);
        const msg = `Async sink spawn failed: ${error.message}`;
        const nextStatus = { ...(run.sink_status ?? {}) };
        for (const name of spawnableBuiltins) {
          nextStatus[name] = { status: 'error', updated_at: now(), error: msg };
        }
        run.sink_status = nextStatus;
        store.put('runs', run);
      });
    } catch { /* Store may already be closed. */ }
  });
  child.unref();
}
