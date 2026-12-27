import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  metricPoints,
  registerBuiltinSinkFactory,
  Store,
  type SinkPublishResult,
  type TelemetrySink,
} from '@mlstack/engine';
import { helperPython } from '../helper-python.js';

const execFileAsync = promisify(execFile);

export class TrackioTelemetrySink implements TelemetrySink {
  readonly name = 'trackio';
  constructor(private readonly options: { project?: string; space_id?: string | null; python?: string } = {}) {}

  async publish(store: Store, runId: string): Promise<SinkPublishResult> {
    const run = store.run(runId);
    const study = store.study(run.study_id);
    let points: ReturnType<typeof metricPoints> = [];
    if (run.ingestion === 'complete') {
      try {
        points = metricPoints(store, run);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          sink: this.name,
          ok: false,
          error: `Trackio publication aborted: unreadable metric evidence for ${run.id}: ${message}`,
        };
      }
    }
    const py = helperPython({ kind: 'trackio', root: store.root, python: this.options.python });
    const helper = fileURLToPath(new URL('../../../python/trackio_helper.py', import.meta.url));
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

export function registerTrackioSink(): void {
  registerBuiltinSinkFactory('trackio', cfg => new TrackioTelemetrySink(cfg.trackio ?? {}));
}
