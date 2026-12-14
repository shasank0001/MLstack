import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  dispatchAsyncSinks,
  getAsyncSinkRunnerScript,
  loadProjectSinksConfig,
  metricPoints,
  publishToSinks,
  registerBuiltinSinkFactory,
  registerTelemetrySink,
  resolveConfiguredSinks,
  setAsyncSinkRunnerScript,
  Store,
  type ProjectSinksFile,
  type SinkPublishResult,
  type TelemetrySink,
} from '@mlstack/engine';
import { helperPython } from './helper-python.js';
import { syncMlflow } from './mlflow.js';

export {
  dispatchAsyncSinks,
  loadProjectSinksConfig,
  publishToSinks,
  registerTelemetrySink,
  resolveConfiguredSinks,
  type ProjectSinksFile,
  type SinkPublishResult,
  type TelemetrySink,
};

const execFileAsync = promisify(execFile);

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

registerTelemetrySink(new MlflowTelemetrySink());
registerBuiltinSinkFactory('mlflow', () => new MlflowTelemetrySink());
registerBuiltinSinkFactory('trackio', cfg => new TrackioTelemetrySink(cfg.trackio ?? {}));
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
