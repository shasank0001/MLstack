import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Run } from './types.js';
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
  publish(store: Store, runId: string, attemptId?: string): Promise<SinkPublishResult>;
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

/** Resolve the allowlist once. Only an absent list inherits the next level. */
function sinkPlan(store: Store, runId?: string, selected?: string[]) {
  const file = loadProjectSinksConfig(store);
  const studyNames = runId && selected === undefined ? store.study(store.run(runId).study_id).config?.sinks : undefined;
  const configured = selected ?? studyNames ?? file.sinks;
  const defaults = registeredSinks.map(sink => sink.name);
  if (getAsyncSinkRunnerScript()) defaults.push('mlflow');
  const names = [...new Set(configured === undefined ? defaults : Array.isArray(configured) ? configured : [])];
  const sinks: TelemetrySink[] = [];
  for (const name of names) {
    const sink = registeredSinks.find(item => item.name === name) ?? builtinSinkFactories.get(name)?.(file);
    if (sink) sinks.push(sink);
  }
  return { sinks, builtinNames: names.filter(name => detachedBuiltinNames.has(name)) };
}

export function resolveConfiguredSinks(store: Store, runId?: string, selected?: string[]): TelemetrySink[] {
  return sinkPlan(store, runId, selected).sinks;
}

// Allow both built-in helpers (45s and 30s) to run sequentially, plus startup and I/O.
const PUBLICATION_WINDOW_MS = 5 * 60_000;

function beginPublication(store: Store, runId: string, names: string[]): string {
  const attemptId = randomUUID();
  const deadline = new Date(Date.now() + PUBLICATION_WINDOW_MS).toISOString();
  store.transaction(() => {
    const run = store.run(runId);
    const statuses: NonNullable<Run['sink_status']> = Object.assign(Object.create(null), run.sink_status);
    for (const name of names) {
      statuses[name] = {
        status: 'pending', attempt_id: attemptId, deadline_at: deadline, updated_at: now(), error: null,
        metrics_sha256: run.metrics_evidence?.sha256 ?? null, capture_sha256: run.capture?.sha256 ?? null,
      };
    }
    run.sink_status = statuses;
    store.put('runs', run);
  });
  return attemptId;
}

function pendingError(run: Run, name: string, attemptId: string): string | null {
  const entry = run.sink_status?.[name];
  if (entry?.attempt_id !== attemptId || entry.status !== 'pending') return 'Publication superseded';
  if (entry.deadline_at && Date.parse(entry.deadline_at) <= Date.now()) return 'Publication deadline expired. External outcome unknown.';
  if (entry.metrics_sha256 !== (run.metrics_evidence?.sha256 ?? null) ||
      (entry.capture_sha256 && entry.capture_sha256 !== run.capture?.sha256)) {
    return 'Evidence changed during publication. Review before retrying.';
  }
  return null;
}

// Call inside a write transaction. Never let an earlier response settle a newer retry.
function settle(store: Store, run: Run, name: string, attemptId: string, result: SinkPublishResult): SinkPublishResult {
  const entry = run.sink_status?.[name];
  const error = pendingError(run, name, attemptId);
  if (error) result = { sink: name, ok: false, error };
  if (entry?.attempt_id !== attemptId || entry.status !== 'pending') return result;
  entry.status = result.ok ? 'synced' : 'error';
  entry.updated_at = now();
  entry.error = result.error ?? null;
  delete entry.deadline_at;
  if (name === 'mlflow' && !result.ok) run.mlflow_error = entry.error;
  store.put('runs', run);
  store.event(result.ok ? 'sink.published' : 'sink.error', run.id, { sink: name, attempt_id: attemptId, error: entry.error });
  return result;
}

/** Reconcile only bounded attempts. Legacy pending records have no known deadline. */
export function reconcileSinkDeadlines(store: Store): void {
  const rows = store.db.prepare(`SELECT id FROM runs WHERE instr(data, '"deadline_at"') > 0`).all();
  for (const row of rows) {
    const run = store.run(String(row.id));
    for (const [name, entry] of Object.entries(run.sink_status ?? {})) {
      if (entry.status === 'pending' && entry.attempt_id && entry.deadline_at && Date.parse(entry.deadline_at) <= Date.now()) {
        settle(store, run, name, entry.attempt_id, { sink: name, ok: false });
      }
    }
  }
}

export async function publishToSinks(
  store: Store,
  runId: string,
  sinks?: TelemetrySink[],
  dispatchedAttempt?: string,
): Promise<SinkPublishResult[]> {
  const activeSinks = sinks ?? resolveConfiguredSinks(store, runId);
  if (!activeSinks.length) return [];
  const attemptId = dispatchedAttempt ?? beginPublication(store, runId, activeSinks.map(s => s.name));
  const results: SinkPublishResult[] = [];
  for (const sink of activeSinks) {
    let result: SinkPublishResult;
    try {
      const error = pendingError(store.run(runId), sink.name, attemptId);
      result = error ? { sink: sink.name, ok: false, error } : await sink.publish(store, runId, attemptId);
    } catch (error) {
      result = { sink: sink.name, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    results.push(store.transaction(() => settle(store, store.run(runId), sink.name, attemptId, result)));
  }
  return results;
}

/**
 * Non-blocking detached dispatch of telemetry sinks so training/eval completion
 * and diagnostics settle immediately without blocking on external sink I/O.
 */
export function dispatchAsyncSinks(store: Store, runId: string): void {
  const { sinks: activeSinks, builtinNames } = sinkPlan(store, runId);
  const customSinks = activeSinks.filter(s => !detachedBuiltinNames.has(s.name));
  const runnerScript = getAsyncSinkRunnerScript();
  const runnerMissing = !!(runnerScript && !existsSync(runnerScript));
  const mlflowMissing = builtinNames.includes('mlflow') && !!(process.env.MLSTACK_PYTHON && !existsSync(process.env.MLSTACK_PYTHON));

  const allDispatchedNames = [
    ...customSinks.map(s => s.name),
    ...(runnerScript ? builtinNames : []),
  ];
  if (allDispatchedNames.length === 0) return;

  const attemptId = beginPublication(store, runId, allDispatchedNames);
  if (mlflowMissing || runnerMissing) {
    store.transaction(() => {
      const run = store.run(runId);
      for (const name of builtinNames) {
        const error = name === 'mlflow' && mlflowMissing
          ? `MLflow Python interpreter not found: ${process.env.MLSTACK_PYTHON}`
          : runnerMissing ? `Async sink runner script not found: ${runnerScript}` : null;
        if (error) settle(store, run, name, attemptId, { sink: name, ok: false, error });
      }
    });
  }

  // Dispatch custom in-memory sinks asynchronously using a fresh store connection so caller may close its store.
  if (customSinks.length > 0) {
    const root = store.root;
    queueMicrotask(() => {
      let asyncStore: Store | undefined;
      try {
        asyncStore = new Store(root);
        void publishToSinks(asyncStore, runId, customSinks, attemptId)
          .catch(() => { /* Recorded per-sink. */ })
          .finally(() => asyncStore?.close());
      } catch {
        asyncStore?.close();
      }
    });
  }

  const spawnableBuiltins = builtinNames.filter(name => !(name === 'mlflow' && mlflowMissing));
  if (spawnableBuiltins.length === 0 || !runnerScript || runnerMissing) return;

  const root = store.root;
  const runnerStopped = (error: string) => {
    // The originating worker normally closes its connection immediately after spawn.
    if (!existsSync(store.dbPath)) return;
    let fresh: Store | undefined;
    try {
      const db = new Store(root);
      fresh = db;
      db.transaction(() => {
        const run = db.run(runId);
        for (const name of spawnableBuiltins) {
          settle(db, run, name, attemptId, { sink: name, ok: false, error });
        }
      });
    } catch { /* A later reconcile can still expire the pending attempt. */ }
    finally { fresh?.close(); }
  };
  try {
    const child = spawn(process.execPath, [runnerScript, root, runId, spawnableBuiltins.join(','), attemptId], {
      detached: true, stdio: 'ignore', cwd: root,
    });
    child.once('error', error => runnerStopped(`Async sink spawn failed: ${error.message}`));
    child.once('exit', (code, signal) => runnerStopped(`Sink runner exited before acknowledgement (${signal ?? code})`));
    child.unref();
  } catch (error) {
    runnerStopped(`Async sink spawn failed: ${String(error)}`);
  }
}
