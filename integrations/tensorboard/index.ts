import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluationRole,
  type MetricPoint,
  type OptimizationDirection,
  type Protocol,
  type SplitRole,
} from '@mlstack/contracts';
import {
  importExternalRun,
  now,
  runDirectory,
  Store,
  validateFinalistImportBinding,
  type Run,
} from '@mlstack/engine';
import { helperPython } from '../helper-python.js';

export interface TensorBoardHelperMetric {
  name: string;
  step: number;
  value: number;
  timestamp: number;
}

export interface TensorBoardRunMetadata {
  event_count: number;
  step_range: [number, number] | null;
  wall_time_start: number | null;
  wall_time_end: number | null;
  tags: string[];
}

export interface TensorBoardHelperResult {
  schema_version: 1;
  source: 'tensorboard';
  logdir: string;
  files: string[];
  metrics: TensorBoardHelperMetric[];
  run_metadata: TensorBoardRunMetadata;
}

export interface TensorBoardImportAttribution {
  schema_version: 1;
  source: 'tensorboard';
  source_uri: string;
  logdir: string;
  logdir_fingerprint: string;
  external_id: string;
  files: string[];
  event_count: number;
  step_range: [number, number] | null;
  wall_time_start: number | null;
  wall_time_end: number | null;
  tags: string[];
  raw_metric_count: number;
  deduplicated_metric_count: number;
  repeated_step_count: number;
  captured_at: string;
  previous_snapshot_id?: string;
  notes?: string;
}

export interface ImportTensorBoardOptions {
  logdir: string;
  name: string;
  metric: string;
  direction: OptimizationDirection;
  protocol: Protocol;
  /** Optional stable external identifier; defaults to `tb:<fingerprint-prefix>`. */
  external_id?: string;
  /** Optional mapping from TensorBoard tag names to MLStack metric names. */
  tag_map?: Record<string, string>;
  seed?: number;
  split_digest?: string;
  split_role?: SplitRole;
  parent_run_id?: string;
  protocol_epoch?: number;
  wall_time_sec?: number;
  source_digest?: string;
  checkpoint_sha256?: string;
  notes?: string;
  /** Force a new snapshot even when an identical (logdir_fingerprint, external_id) exists in this study. */
  refresh?: boolean;
  /**
   * Explicitly opt in to importing a historical pre-freeze holdout/test split.
   * Defaults to `false` so un-frozen protected-split imports fail closed.
   */
  allow_unfrozen_protected?: boolean;
  /** Optional Python 3 executable override (defaults to `helperPython('inspect')`). */
  python?: string;
  /** Optional helper runner override for deterministic tests. */
  readLogdir?: (logdir: string, pythonBin: string) => Promise<TensorBoardHelperResult>;
}

const HELPER_SCRIPT = fileURLToPath(new URL('../../../python/tensorboard_helper.py', import.meta.url));
const MAX_HELPER_STDOUT_BYTES = 32 * 1024 * 1024;
const HELPER_TIMEOUT_MS = 45_000;

function collectEventFiles(rootDir: string, currentDir = rootDir): { rel: string; full: string }[] {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const found: { rel: string; full: string }[] = [];
  for (const entry of entries) {
    if (entry.name === '.mlstack') continue;
    const full = join(currentDir, entry.name);
    const lstat = lstatSync(full);
    if (lstat.isSymbolicLink()) {
      if (entry.name.startsWith('events.out.tfevents.')) {
        throw new Error(`Refusing to read symlinked TensorBoard event file: ${full}`);
      }
      continue;
    }
    if (lstat.isDirectory()) {
      found.push(...collectEventFiles(rootDir, full));
    } else if (lstat.isFile() && entry.name.startsWith('events.out.tfevents.')) {
      const rel = relative(rootDir, full).split(sep).join('/');
      found.push({ rel, full });
    }
  }
  found.sort((a, b) => a.rel.localeCompare(b.rel));
  return found;
}

/**
 * Compute a deterministic SHA-256 fingerprint of all `events.out.tfevents.*`
 * files under `logdir` (relative path, size, and content digest).
 */
export function computeTensorBoardLogdirFingerprint(logdir: string): {
  realLogdir: string;
  files: string[];
  fingerprint: string;
} {
  if (!logdir || typeof logdir !== 'string' || !logdir.trim()) {
    throw new Error('TensorBoard logdir is required');
  }
  const abs = resolve(logdir);
  if (!existsSync(abs)) {
    throw new Error(`TensorBoard logdir does not exist: ${logdir}`);
  }
  if (lstatSync(abs).isSymbolicLink()) {
    throw new Error(`TensorBoard logdir must not be a symlink: ${logdir}`);
  }
  if (!statSync(abs).isDirectory()) {
    throw new Error(`TensorBoard logdir is not a directory: ${logdir}`);
  }
  const realLogdir = realpathSync(abs);
  const discovered = collectEventFiles(realLogdir);
  if (discovered.length === 0) {
    throw new Error(`No TensorBoard event files (events.out.tfevents.*) found in ${realLogdir}`);
  }
  const hasher = createHash('sha256');
  hasher.update('mlstack-tensorboard-logdir-v1\0');
  for (const item of discovered) {
    const bytes = readFileSync(item.full);
    const fileSha = createHash('sha256').update(bytes).digest('hex');
    hasher.update(`${item.rel}\0${bytes.length}\0${fileSha}\n`);
  }
  return {
    realLogdir,
    files: discovered.map(d => d.rel),
    fingerprint: hasher.digest('hex'),
  };
}

/**
 * Execute `python/tensorboard_helper.py --logdir <dir>` and parse its canonical JSON output.
 */
export function readTensorBoardLogdir(
  logdir: string,
  pythonBin: string = helperPython('inspect'),
): Promise<TensorBoardHelperResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(pythonBin, [HELPER_SCRIPT, '--logdir', logdir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let exceeded = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('TensorBoard reader timed out after 45 seconds'));
    }, HELPER_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      if (exceeded) return;
      stdout += chunk.toString('utf8');
      if (stdout.length > MAX_HELPER_STDOUT_BYTES) {
        exceeded = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8000);
    });
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (exceeded) {
        reject(new Error('TensorBoard helper output exceeds 32 MiB'));
        return;
      }
      if (code !== 0) {
        let errMessage = stderr.trim() || stdout.trim() || `TensorBoard helper exited ${code}`;
        for (const candidate of [stderr, stdout]) {
          try {
            const parsedErr = JSON.parse(candidate) as { error?: unknown };
            if (typeof parsedErr?.error === 'string' && parsedErr.error.trim()) {
              errMessage = parsedErr.error.trim();
              break;
            }
          } catch {
            // Non-JSON error output.
          }
        }
        reject(new Error(errMessage.slice(-8000)));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as TensorBoardHelperResult & { error?: unknown };
        if (parsed.error) {
          reject(new Error(String(parsed.error).slice(-8000)));
          return;
        }
        if (parsed.schema_version !== 1 || parsed.source !== 'tensorboard' || !Array.isArray(parsed.metrics)) {
          reject(new Error('TensorBoard helper returned an invalid response shape'));
          return;
        }
        resolvePromise(parsed);
      } catch (err) {
        reject(
          new Error(
            `Failed to parse TensorBoard helper output: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  });
}

function getTensorBoardAnnotation(run: Run): Partial<TensorBoardImportAttribution> | null {
  const ann = run.annotations;
  if (!ann || typeof ann !== 'object' || Array.isArray(ann)) return null;
  const tb = (ann as Record<string, unknown>).tensorboard_import;
  if (!tb || typeof tb !== 'object' || Array.isArray(tb)) return null;
  return tb as Partial<TensorBoardImportAttribution>;
}

function collapseRepeatedSteps(
  rawMetrics: TensorBoardHelperMetric[],
  tagMap?: Record<string, string>,
): MetricPoint[] {
  const deduped = new Map<string, MetricPoint>();
  for (const point of rawMetrics) {
    const mappedName = (tagMap && Object.prototype.hasOwnProperty.call(tagMap, point.name)
      ? tagMap[point.name]!
      : point.name
    ).trim();
    if (!mappedName) {
      throw new Error('TensorBoard metric tag must be nonempty');
    }
    if (typeof point.value !== 'number' || !Number.isFinite(point.value)) {
      throw new Error(`Non-finite TensorBoard metric ${mappedName} at step ${point.step}`);
    }
    if (typeof point.step !== 'number' || !Number.isSafeInteger(point.step) || point.step < 0) {
      throw new Error(`Invalid TensorBoard metric step for ${mappedName}: ${point.step}`);
    }
    const ts =
      typeof point.timestamp === 'number' && Number.isSafeInteger(point.timestamp) && point.timestamp >= 0
        ? point.timestamp
        : undefined;
    // Preserve deterministic last-write-wins semantics per (name, step) matching parseMetricsJsonl.
    deduped.set(JSON.stringify([mappedName, point.step]), {
      name: mappedName,
      step: point.step,
      value: point.value,
      ...(ts !== undefined ? { timestamp: ts } : {}),
    });
  }
  return [...deduped.values()];
}

/**
 * Import scalar metrics from a TensorBoard logdir into a study while preserving
 * strict `'imported'` provenance, Engine freeze/protected-split/eval-peek policies,
 * study-scoped idempotency, and source attribution metadata.
 */
export async function importTensorBoard(
  store: Store,
  studyId: string,
  options: ImportTensorBoardOptions,
): Promise<Run> {
  const study = store.study(studyId);
  for (const [field, value] of [
    ['source_digest', options.source_digest],
    ['checkpoint_sha256', options.checkpoint_sha256],
  ] as const) {
    if (value !== undefined && (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))) {
      throw new Error(`${field} must be a lowercase SHA-256 digest`);
    }
  }
  if (options.parent_run_id) store.run(options.parent_run_id);

  const effectiveRole = evaluationRole({
    protocol: options.protocol,
    split_role: options.split_role,
  });
  const protocolEpoch = options.protocol_epoch ?? study.protocol_epoch ?? 1;

  const assertProtectedSplitPolicy = (freshStudy: typeof study) => {
    if (effectiveRole !== 'validation' && !freshStudy.finalists && !options.allow_unfrozen_protected) {
      throw new Error(
        `Protected split (${options.protocol.split ?? effectiveRole}) cannot be imported via TensorBoard before freezing finalists`,
      );
    }
    validateFinalistImportBinding(store, {
      study: freshStudy,
      spec: {
        protocol: options.protocol,
        ...(options.split_role !== undefined ? { split_role: options.split_role } : {}),
        ...(options.split_digest !== undefined ? { split_digest: options.split_digest } : {}),
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
        ...(options.parent_run_id !== undefined ? { parent_run_id: options.parent_run_id } : {}),
      },
      protocol_epoch: protocolEpoch,
      source_digest: options.source_digest,
      checkpoint_sha256: options.checkpoint_sha256,
    });
  };

  assertProtectedSplitPolicy(study);

  // Guard against reading inside internal .mlstack state storage.
  const absLogdir = resolve(options.logdir);
  const mlstackDir = join(store.root, '.mlstack');
  const relToMlstack = relative(mlstackDir, absLogdir);
  if (relToMlstack === '' || (!relToMlstack.startsWith(`..${sep}`) && relToMlstack !== '..')) {
    throw new Error('Cannot import TensorBoard logs from internal .mlstack state directory');
  }

  let realLogdir: string;
  let logdirFingerprint: string;
  if (options.readLogdir && !existsSync(absLogdir)) {
    realLogdir = absLogdir;
    logdirFingerprint = '';
  } else {
    const fp = computeTensorBoardLogdirFingerprint(options.logdir);
    realLogdir = fp.realLogdir;
    logdirFingerprint = fp.fingerprint;
    if (existsSync(mlstackDir)) {
      const realMlstack = realpathSync(mlstackDir);
      const relReal = relative(realMlstack, realLogdir);
      if (relReal === '' || (!relReal.startsWith(`..${sep}`) && relReal !== '..')) {
        throw new Error('Cannot import TensorBoard logs from internal .mlstack state directory');
      }
    }
  }

  const resolvedExternalIdFor = (fp: string): string => {
    const explicit = options.external_id?.trim();
    return explicit ? explicit : `tb:${fp.slice(0, 24)}`;
  };

  const findStudyDuplicate = (fp: string, extId: string): Run | undefined =>
    store
      .runsForStudy(studyId)
      .reverse()
      .find(run => {
        if (run.kind !== 'imported') return false;
        const tb = getTensorBoardAnnotation(run);
        return tb?.logdir_fingerprint === fp && tb?.external_id === extId;
      });

  const findPreviousSnapshot = (sourceUri: string, extId: string): Run | undefined =>
    store
      .runsForStudy(studyId)
      .reverse()
      .find(run => {
        if (run.kind !== 'imported') return false;
        const tb = getTensorBoardAnnotation(run);
        return tb?.source_uri === sourceUri && tb?.external_id === extId;
      });

  if (logdirFingerprint && !options.refresh) {
    const existing = findStudyDuplicate(logdirFingerprint, resolvedExternalIdFor(logdirFingerprint));
    if (existing) return existing;
  }

  const pythonBin = options.python ?? helperPython('inspect');
  const readFn = options.readLogdir ?? readTensorBoardLogdir;
  const helperResult = await readFn(realLogdir, pythonBin);

  if (!logdirFingerprint) {
    logdirFingerprint = createHash('sha256')
      .update(JSON.stringify({ logdir: helperResult.logdir, files: helperResult.files, metrics: helperResult.metrics }))
      .digest('hex');
  }

  const resolvedExternalId = resolvedExternalIdFor(logdirFingerprint);
  const sourceUri = `tensorboard://${realLogdir}`;

  // Re-check deduplication & policy right before committing to handle concurrent callers safely.
  const latestDuplicate = findStudyDuplicate(logdirFingerprint, resolvedExternalId);
  if (latestDuplicate && !options.refresh) {
    return latestDuplicate;
  }
  const previousSnapshot = latestDuplicate ?? findPreviousSnapshot(sourceUri, resolvedExternalId);

  const freshStudy = store.study(studyId);
  assertProtectedSplitPolicy(freshStudy);

  const dedupedMetrics = collapseRepeatedSteps(helperResult.metrics, options.tag_map);
  if (dedupedMetrics.length === 0) {
    throw new Error(`TensorBoard logdir contains no scalar metrics: ${realLogdir}`);
  }

  let wallTimeSec = options.wall_time_sec;
  if (
    wallTimeSec === undefined &&
    typeof helperResult.run_metadata?.wall_time_start === 'number' &&
    typeof helperResult.run_metadata?.wall_time_end === 'number'
  ) {
    const delta = helperResult.run_metadata.wall_time_end - helperResult.run_metadata.wall_time_start;
    if (Number.isFinite(delta) && delta >= 0) {
      wallTimeSec = Math.round(delta * 100) / 100;
    }
  }

  const capturedAt = now();
  const imported = importExternalRun(store, studyId, {
    schema_version: 1,
    name: options.name,
    evidence_provenance: 'imported',
    metric: options.metric,
    direction: options.direction,
    protocol: options.protocol,
    metrics: dedupedMetrics,
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.split_digest !== undefined ? { split_digest: options.split_digest } : {}),
    ...(options.split_role !== undefined ? { split_role: options.split_role } : {}),
    ...(options.parent_run_id !== undefined ? { parent_run_id: options.parent_run_id } : {}),
    ...(options.protocol_epoch !== undefined ? { protocol_epoch: options.protocol_epoch } : {}),
    ...(wallTimeSec !== undefined ? { wall_time_sec: wallTimeSec } : {}),
    ...(options.source_digest !== undefined ? { source_digest: options.source_digest } : {}),
    ...(options.checkpoint_sha256 !== undefined ? { checkpoint_sha256: options.checkpoint_sha256 } : {}),
    source: {
      uri: sourceUri,
      external_run_id: resolvedExternalId,
      captured_at: capturedAt,
      ...(options.notes ? { notes: options.notes } : {}),
    },
  });

  const attribution: TensorBoardImportAttribution = {
    schema_version: 1,
    source: 'tensorboard',
    source_uri: sourceUri,
    logdir: realLogdir,
    logdir_fingerprint: logdirFingerprint,
    external_id: resolvedExternalId,
    files: helperResult.files,
    event_count: helperResult.run_metadata?.event_count ?? 0,
    step_range: helperResult.run_metadata?.step_range ?? null,
    wall_time_start: helperResult.run_metadata?.wall_time_start ?? null,
    wall_time_end: helperResult.run_metadata?.wall_time_end ?? null,
    tags: helperResult.run_metadata?.tags ?? [],
    raw_metric_count: helperResult.metrics.length,
    deduplicated_metric_count: dedupedMetrics.length,
    repeated_step_count: helperResult.metrics.length - dedupedMetrics.length,
    captured_at: capturedAt,
    ...(previousSnapshot ? { previous_snapshot_id: previousSnapshot.id } : {}),
    ...(options.notes ? { notes: options.notes } : {}),
  };

  writeFileSync(
    join(runDirectory(store, imported.id), 'tensorboard.snapshot.json'),
    JSON.stringify({ ...helperResult, attribution }, null, 2),
  );

  return store.transaction(() => {
    const current = store.run(imported.id);
    current.annotations = {
      ...(current.annotations ?? {}),
      tensorboard_import: attribution,
    };
    if (previousSnapshot && current.import_source) {
      current.import_source = {
        ...current.import_source,
        previous_snapshot_id: previousSnapshot.id,
      };
    }
    store.put('runs', current);
    return current;
  });
}
