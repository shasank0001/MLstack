import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { helperPython } from './helper-python.js';
import { Store, now } from './store.js';
import { metricPoints } from './core.js';
import { syncMlflow } from './mlflow.js';

const execFileAsync = promisify(execFile);

export interface SinkPublishResult {
  sink: string;
  ok: boolean;
  error?: string;
  details?: Record<string, unknown>;
}

/** Pluggable non-blocking telemetry sink interface (ships async MLflow and Hugging Face Trackio). */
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

export class MlflowTelemetrySink implements TelemetrySink {
  readonly name = 'mlflow';
  async publish(store: Store, runId: string): Promise<SinkPublishResult> {
    const run = await syncMlflow(store, runId);
    const ok = !run.mlflow_error && !!run.mlflow;
    return {
      sink: this.name,
      ok,
      error: run.mlflow_error ?? undefined,
      details: run.mlflow ? { ...run.mlflow } : undefined,
    };
  }
}

export class TrackioTelemetrySink implements TelemetrySink {
  readonly name = 'trackio';
  constructor(private readonly options: { project?: string; space_id?: string | null; python?: string } = {}) {}

  async publish(store: Store, runId: string): Promise<SinkPublishResult> {
    const run = store.run(runId);
    const study = store.study(run.study_id);
    const py = helperPython({ kind: 'trackio', root: store.root, python: this.options.python });
    const helper = fileURLToPath(new URL('../../python/trackio_helper.py', import.meta.url));
    const points = run.ingestion === 'complete' ? (() => {
      try { return metricPoints(store, run); } catch { return []; }
    })() : [];
    const payload = {
      project: this.options.project ?? store.project.name ?? 'mlstack',
      run_id: run.id,
      run_name: `${run.spec.name} (${run.id})`,
      space_id: this.options.space_id ?? null,
      config: {
        study_id: study.id,
        study_title: study.title,
        protocol_epoch: run.protocol_epoch ?? 1,
        metric: run.spec.metric,
        direction: run.spec.direction,
        seed: run.spec.seed ?? null,
        parent_run_id: run.parent_run_id ?? null,
        status: run.status,
      },
      metrics: points,
    };
    try {
      const child = execFileAsync(py, [helper], {
        cwd: store.root,
        timeout: 30_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      child.child.stdin?.end(JSON.stringify(payload));
      const { stdout } = await child;
      const parsed = JSON.parse(stdout.trim() || '{}') as { ok?: boolean; error?: string; [k: string]: unknown };
      if (!parsed.ok) {
        return { sink: this.name, ok: false, error: parsed.error ?? 'Trackio helper reported failure' };
      }
      return { sink: this.name, ok: true, details: parsed };
    } catch (error) {
      const errObj = error as { stdout?: string; stderr?: string; message?: string };
      if (errObj.stdout) {
        try {
          const parsed = JSON.parse(errObj.stdout.trim()) as { error?: string };
          if (parsed.error) return { sink: this.name, ok: false, error: parsed.error };
        } catch { /* Fall through to error message. */ }
      }
      return { sink: this.name, ok: false, error: errObj.message ?? String(error) };
    }
  }
}

const defaultSinks: TelemetrySink[] = [new MlflowTelemetrySink()];

export function registerTelemetrySink(sink: TelemetrySink): void {
  const idx = defaultSinks.findIndex(s => s.name === sink.name);
  if (idx >= 0) defaultSinks[idx] = sink;
  else defaultSinks.push(sink);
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
      const registered = defaultSinks.find(s => s.name === name);
      if (registered) {
        add(registered);
      } else if (name === 'mlflow') {
        add(new MlflowTelemetrySink());
      } else if (name === 'trackio') {
        add(new TrackioTelemetrySink(fileCfg.trackio ?? {}));
      }
    }
    // Preserve custom in-memory test sinks registered in the current process.
    for (const s of defaultSinks) {
      if (s.name !== 'mlflow' && s.name !== 'trackio') add(s);
    }
  } else {
    for (const s of defaultSinks) add(s);
  }
  return resolved;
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
  const builtinNames = new Set(['mlflow', 'trackio']);
  const customSinks = activeSinks.filter(s => !builtinNames.has(s.name));
  const builtinSinks = activeSinks.filter(s => builtinNames.has(s.name));
  const mlflowMissing = builtinSinks.some(s => s.name === 'mlflow') && !!(process.env.MLSTACK_PYTHON && !existsSync(process.env.MLSTACK_PYTHON));

  store.transaction(() => {
    const run = store.run(runId);
    const pending: NonNullable<typeof run.sink_status> = { ...(run.sink_status ?? {}) };
    for (const sink of activeSinks) {
      if (sink.name === 'mlflow' && mlflowMissing) {
        const msg = `MLflow Python interpreter not found: ${process.env.MLSTACK_PYTHON}`;
        run.mlflow_error = msg;
        pending[sink.name] = { status: 'error', updated_at: now(), error: msg };
      } else {
        pending[sink.name] = { status: 'pending', updated_at: now(), error: null };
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

  const spawnableBuiltins = builtinSinks.filter(s => !(s.name === 'mlflow' && mlflowMissing));
  if (spawnableBuiltins.length === 0) return;

  const runnerScript = fileURLToPath(new URL('./telemetry-sink.js', import.meta.url));
  const child = spawn(process.execPath, [runnerScript, store.root, runId, spawnableBuiltins.map(s => s.name).join(',')], {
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
        for (const s of spawnableBuiltins) {
          nextStatus[s.name] = { status: 'error', updated_at: now(), error: msg };
        }
        run.sink_status = nextStatus;
        store.put('runs', run);
      });
    } catch { /* Store may already be closed. */ }
  });
  child.unref();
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
