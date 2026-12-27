import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluationRole, validateMetrics, type MetricsDocument, type RunSpec } from '@mlstack/contracts';
import {
  assertNoSymlinkStatePath,
  captureRunArtifacts,
  id,
  metricPoints,
  now,
  recordProtectedImportEvalPeek,
  registerBuiltinSinkFactory,
  registerTelemetrySink,
  runDirectory,
  saveEvidence,
  Store,
  validateFinalistImportBinding,
  verifyCapture,
  type Run,
  type SinkPublishResult,
  type Study,
  type TelemetrySink,
} from '@mlstack/engine';
import { helperPython } from '../helper-python.js';

export function helper(store: Store, request: unknown): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const child = spawn(helperPython('mlflow'), [fileURLToPath(new URL('../../../python/mlflow_helper.py', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let exceeded = false;
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('MLflow adapter timed out after 45 seconds')); }, 45000);
    child.stdout.on('data', (data: Buffer) => {
      if (exceeded) return;
      stdout += data.toString();
      if (stdout.length > 32 * 1024 * 1024) { exceeded = true; child.kill('SIGKILL'); }
    });
    child.stderr.on('data', (data: Buffer) => { stderr = (stderr + data.toString()).slice(-8000); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (exceeded) return reject(new Error('MLflow response exceeds 32 MiB'));
      try {
        const value = JSON.parse(stdout);
        if (code !== 0 || value.error) reject(new Error(String(value.error || stderr || 'MLflow adapter failed').slice(-8000)));
        else resolve(value);
      } catch { reject(new Error((stderr || stdout || `MLflow helper exited ${code}`).slice(-8000))); }
    });
    child.stdin.on('error', () => { /* Spawn failure is reported by the child error handler. */ });
    child.stdin.end(JSON.stringify({ ...(request as object), lock_path: join(store.state, 'mlflow.lock') }));
  });
}

export async function syncMlflow(store: Store, runId: string, attemptId?: string): Promise<Run> {
  const run = store.run(runId);
  if (run.kind !== 'managed' || !['completed', 'failed', 'cancelled'].includes(run.status)) throw new Error('Only finished managed runs can sync');
  const superseded = (current: Run) => attemptId !== undefined &&
    (current.sink_status?.mlflow?.attempt_id !== attemptId || current.sink_status.mlflow.status !== 'pending');
  const uri = `sqlite:///${join(store.state, 'mlflow.sqlite')}`;
  try {
    if (run.ingestion === 'pending') throw new Error('Wait for metrics ingestion before syncing MLflow');
    const runDir = runDirectory(store, runId);
    assertNoSymlinkStatePath(store, runDir);
    const artifactRoot = join(store.state, 'mlflow-artifacts');
    assertNoSymlinkStatePath(store, artifactRoot);
    captureRunArtifacts(store, runId);
    const captured = store.run(runId); const manifest = verifyCapture(store, captured);
    if (captured.capture?.status === 'error') throw new Error(`Artifact capture incomplete: ${captured.capture.errors.join('; ')}`);
    const document = { schema_version: 1, metrics: metricPoints(store, run) };
    assertNoSymlinkStatePath(store, runDir);
    assertNoSymlinkStatePath(store, artifactRoot);
    const value = await helper(store, { operation: 'sync', uri, local_id: run.id, study_id: run.study_id,
      spec: run.spec, source_digest: run.provenance?.source_digest ?? 'unknown',
      capture: captured.capture, manifest, project_root: store.root,
      document, previous_run_id: run.mlflow?.run_id,
      artifact_root: artifactRoot, run_dir: runDir,
      status: run.status === 'completed' ? 'FINISHED' : run.status === 'cancelled' ? 'KILLED' : 'FAILED' });
    return store.transaction(() => {
      const current = store.run(runId);
      if (superseded(current)) return current;
      const changed = current.capture?.sha256 !== captured.capture?.sha256 || JSON.stringify({ schema_version: 1, metrics: metricPoints(store, current) }) !== JSON.stringify(document);
      if (!changed) current.mlflow = { uri, run_id: value.run_id };
      current.mlflow_error = changed ? 'Metric evidence changed during synchronization; sync again to publish the latest revision' : null;
      store.put('runs', current); store.event('mlflow.synced', runId, { uri, run_id: value.run_id, revision_digest: value.revision_digest, current: !changed }); return current;
    });
  } catch (error) {
    return store.transaction(() => {
      const current = store.run(runId);
      if (superseded(current)) return current;
      current.mlflow_error = error instanceof Error ? error.message : String(error);
      store.put('runs', current); store.event('mlflow.error', runId, { error: current.mlflow_error }); return current;
    });
  }
}

export type MlflowImportDetails = Pick<RunSpec, 'name' | 'metric' | 'direction' | 'protocol'> &
  Partial<Pick<RunSpec, 'seed' | 'split_digest' | 'split_role' | 'parent_run_id'>>;

export interface MlflowImportOptions {
  refresh?: boolean;
  protocol_epoch?: number;
  source_digest?: string;
  checkpoint_sha256?: string;
  /** Optional helper transport override (defaults to `helper`). */
  fetchRun?: (store: Store, request: unknown) => Promise<Record<string, any>>;
}

function assertIdempotentImportCompatible(
  store: Store,
  study: Study,
  existing: Run,
  request: {
    spec: RunSpec;
    protocol_epoch: number;
    source_digest?: string;
    checkpoint_sha256?: string;
  },
): void {
  const mismatches: string[] = [];
  const existingRole = evaluationRole(existing.spec);
  const requestedRole = evaluationRole(request.spec);
  if (existingRole !== requestedRole) {
    mismatches.push(`evaluation_role (${existingRole} vs ${requestedRole})`);
  }
  if ((existing.spec.protocol?.split ?? null) !== (request.spec.protocol?.split ?? null)) {
    mismatches.push(`split (${existing.spec.protocol?.split ?? 'null'} vs ${request.spec.protocol?.split ?? 'null'})`);
  }
  if ((existing.spec.protocol?.dataset ?? null) !== (request.spec.protocol?.dataset ?? null)) {
    mismatches.push(`dataset (${existing.spec.protocol?.dataset ?? 'null'} vs ${request.spec.protocol?.dataset ?? 'null'})`);
  }
  if ((existing.spec.protocol?.evaluation ?? null) !== (request.spec.protocol?.evaluation ?? null)) {
    mismatches.push(`evaluation (${existing.spec.protocol?.evaluation ?? 'null'} vs ${request.spec.protocol?.evaluation ?? 'null'})`);
  }
  if ((existing.spec.split_digest ?? null) !== (request.spec.split_digest ?? null)) {
    mismatches.push(`split_digest (${existing.spec.split_digest ?? 'null'} vs ${request.spec.split_digest ?? 'null'})`);
  }
  const existingParent = existing.parent_run_id ?? existing.spec.parent_run_id ?? null;
  const requestedParent = request.spec.parent_run_id ?? null;
  if (existingParent !== requestedParent) {
    mismatches.push(`parent_run_id (${existingParent ?? 'null'} vs ${requestedParent ?? 'null'})`);
  }
  const existingEpoch = existing.protocol_epoch ?? 1;
  if (existingEpoch !== request.protocol_epoch) {
    mismatches.push(`protocol_epoch (${existingEpoch} vs ${request.protocol_epoch})`);
  }
  if ((existing.spec.seed ?? null) !== (request.spec.seed ?? null)) {
    mismatches.push(`seed (${existing.spec.seed ?? 'null'} vs ${request.spec.seed ?? 'null'})`);
  }
  const existingSourceDigest =
    existing.final_evaluation?.source_digest ??
    (typeof existing.annotations?.import_source_digest === 'string'
      ? existing.annotations.import_source_digest
      : null);
  const requestedSourceDigest = request.source_digest ?? null;
  if (existingSourceDigest !== requestedSourceDigest) {
    mismatches.push(`source_digest (${existingSourceDigest ?? 'null'} vs ${requestedSourceDigest ?? 'null'})`);
  }
  const existingCheckpointSha =
    existing.final_evaluation?.checkpoint_sha256 ??
    (typeof existing.annotations?.import_checkpoint_sha256 === 'string'
      ? existing.annotations.import_checkpoint_sha256
      : null);
  const requestedCheckpointSha = request.checkpoint_sha256 ?? null;
  if (existingCheckpointSha !== requestedCheckpointSha) {
    mismatches.push(`checkpoint_sha256 (${existingCheckpointSha ?? 'null'} vs ${requestedCheckpointSha ?? 'null'})`);
  }
  if (existing.spec.metric !== request.spec.metric) {
    mismatches.push(`metric (${existing.spec.metric} vs ${request.spec.metric})`);
  }
  if (existing.spec.direction !== request.spec.direction) {
    mismatches.push(`direction (${existing.spec.direction} vs ${request.spec.direction})`);
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Import conflict for existing MLflow run ${existing.id}: immutable metadata differs (${mismatches.join(', ')})`,
    );
  }
  if (requestedRole !== 'validation') {
    validateFinalistImportBinding(store, {
      study,
      spec: request.spec,
      protocol_epoch: request.protocol_epoch,
      source_digest: request.source_digest,
      checkpoint_sha256: request.checkpoint_sha256,
    });
  }
}

export async function importMlflow(
  store: Store,
  studyId: string,
  uri: string,
  externalId: string,
  details: MlflowImportDetails,
  options: MlflowImportOptions = {},
): Promise<Run> {
  const study = store.study(studyId);
  if (!uri || !externalId) throw new Error('Tracking URI and external run ID are required');
  for (const [field, value] of [
    ['source_digest', options.source_digest],
    ['checkpoint_sha256', options.checkpoint_sha256],
  ] as const) {
    if (value !== undefined && (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))) {
      throw new Error(`${field} must be a lowercase SHA-256 digest`);
    }
  }
  if (details.parent_run_id) store.run(details.parent_run_id);

  assertNoSymlinkStatePath(store, join(store.state, 'runs'));

  const spec: RunSpec = {
    name: details.name,
    metric: details.metric,
    direction: details.direction,
    protocol: details.protocol,
    command: ['<imported: command unknown>'],
    timeout_seconds: 1,
    ...(details.seed !== undefined ? { seed: details.seed } : {}),
    ...(details.split_digest !== undefined ? { split_digest: details.split_digest } : {}),
    ...(details.split_role !== undefined ? { split_role: details.split_role } : {}),
    ...(details.parent_run_id !== undefined ? { parent_run_id: details.parent_run_id } : {}),
  };
  const protocolEpoch = options.protocol_epoch ?? study.protocol_epoch ?? 1;

  const findStudyDuplicate = (): Run | undefined =>
    store
      .runsForStudy(studyId)
      .reverse()
      .find(run => run.kind === 'imported' && run.mlflow?.uri === uri && run.mlflow.run_id === externalId);

  const duplicate = findStudyDuplicate();
  if (duplicate && !options.refresh) {
    assertIdempotentImportCompatible(store, study, duplicate, {
      spec,
      protocol_epoch: protocolEpoch,
      source_digest: options.source_digest,
      checkpoint_sha256: options.checkpoint_sha256,
    });
    return duplicate;
  }

  validateFinalistImportBinding(store, {
    study,
    spec,
    protocol_epoch: protocolEpoch,
    source_digest: options.source_digest,
    checkpoint_sha256: options.checkpoint_sha256,
  });

  const fetchFn = options.fetchRun ?? helper;
  const result = await fetchFn(store, { operation: 'import', uri, run_id: externalId });
  const document = result.document as MetricsDocument;
  if (document.metrics.length) validateMetrics(document);

  const runId = id('run');
  const createdAt = now();
  const dir = runDirectory(store, runId);
  const primaryPts = document.metrics
    .filter(p => p.name === spec.metric)
    .sort((a, b) => a.step - b.step);
  const primaryFinal = primaryPts.at(-1)?.value ?? null;
  const primaryBest = primaryPts.length > 0
    ? (spec.direction === 'maximize'
      ? Math.max(...primaryPts.map(p => p.value))
      : Math.min(...primaryPts.map(p => p.value)))
    : null;

  let committed: Run | undefined;
  let returnedExisting = false;
  let createdDir = false;
  try {
    assertNoSymlinkStatePath(store, dir);
    mkdirSync(dir, { recursive: true });
    createdDir = true;
    const metricsSnapshotPath = join(dir, 'metrics.snapshot.json');
    const importSnapshotPath = join(dir, 'import.snapshot.json');
    assertNoSymlinkStatePath(store, metricsSnapshotPath);
    assertNoSymlinkStatePath(store, importSnapshotPath);
    writeFileSync(metricsSnapshotPath, JSON.stringify(document, null, 2));
    writeFileSync(importSnapshotPath, JSON.stringify({ ...result, source_uri: uri, captured_at: createdAt }, null, 2));
    const metricsEvidence = document.metrics.length ? saveEvidence(store, runId, 'metrics', document) : undefined;

    committed = store.transaction(() => {
      const freshStudy = store.study(studyId);
      const latestDuplicate = findStudyDuplicate();
      if (latestDuplicate && !options.refresh) {
        assertIdempotentImportCompatible(store, freshStudy, latestDuplicate, {
          spec,
          protocol_epoch: protocolEpoch,
          source_digest: options.source_digest,
          checkpoint_sha256: options.checkpoint_sha256,
        });
        returnedExisting = true;
        return latestDuplicate;
      }
      const binding = validateFinalistImportBinding(store, {
        study: freshStudy,
        spec,
        protocol_epoch: protocolEpoch,
        source_digest: options.source_digest,
        checkpoint_sha256: options.checkpoint_sha256,
      });
      const importAnnotations: Record<string, unknown> = {
        ...(options.source_digest ? { import_source_digest: options.source_digest } : {}),
        ...(options.checkpoint_sha256 ? { import_checkpoint_sha256: options.checkpoint_sha256 } : {}),
      };
      const run: Run = {
        id: runId,
        study_id: studyId,
        kind: 'imported',
        evidence_provenance: 'imported',
        spec,
        provenance: null,
        status:
          result.status === 'FINISHED'
            ? 'completed'
            : result.status === 'FAILED'
              ? 'failed'
              : result.status === 'KILLED'
                ? 'cancelled'
                : 'unknown',
        ingestion: document.metrics.length ? 'complete' : 'not_available',
        ingestion_error: null,
        parent_run_id: details.parent_run_id ?? null,
        protocol_epoch: protocolEpoch,
        ...(document.metrics.length
          ? { summary_metrics: { primary_final: primaryFinal, primary_best: primaryBest, wall_time_sec: null } }
          : {}),
        ...(metricsEvidence ? { metrics_evidence: metricsEvidence } : {}),
        ...(binding ? { final_evaluation: binding } : {}),
        ...(Object.keys(importAnnotations).length > 0 ? { annotations: importAnnotations } : {}),
        import_source: {
          uri,
          run_id: externalId,
          captured_at: createdAt,
          ...(latestDuplicate ? { previous_snapshot_id: latestDuplicate.id } : {}),
          ...(typeof result.artifact_uri === 'string' ? { artifact_uri: result.artifact_uri } : {}),
        },
        approval_digest: null,
        approved_at: null,
        created_at: createdAt,
        mlflow: { uri, run_id: externalId },
        mlflow_error: null,
      };
      store.put('runs', run);
      recordProtectedImportEvalPeek(store, run);
      const revisionDigest =
        result.tags &&
        typeof result.tags === 'object' &&
        typeof (result.tags as Record<string, unknown>)['mlstack.revision_digest'] === 'string'
          ? ((result.tags as Record<string, unknown>)['mlstack.revision_digest'] as string)
          : undefined;
      store.event('run.imported', run.id, {
        study_id: studyId,
        evidence_provenance: run.evidence_provenance,
        source_uri: uri,
        source_run_id: externalId,
        status: run.status,
        ...(revisionDigest ? { revision_digest: revisionDigest } : {}),
        refresh: !!options.refresh,
        previous_snapshot_id: latestDuplicate?.id,
      });
      return run;
    });
  } finally {
    if ((!committed || returnedExisting) && createdDir) {
      try {
        assertNoSymlinkStatePath(store, dir);
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* Refuse removing files through a symlinked state path. */
      }
    }
  }
  return committed;
}

export class MlflowTelemetrySink implements TelemetrySink {
  readonly name = 'mlflow';
  async publish(store: Store, runId: string, attemptId?: string): Promise<SinkPublishResult> {
    const run = await syncMlflow(store, runId, attemptId);
    const ok = !run.mlflow_error && !!run.mlflow;
    return {
      sink: this.name,
      ok,
      error: run.mlflow_error ?? undefined,
      details: run.mlflow ? { ...run.mlflow } : undefined,
    };
  }
}

export function registerMlflowSink(): void {
  registerTelemetrySink(new MlflowTelemetrySink());
  registerBuiltinSinkFactory('mlflow', () => new MlflowTelemetrySink());
}
