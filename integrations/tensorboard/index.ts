import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluationRole,
  externalImportToRunRecord,
  validateExternalExperimentImport,
  validateMetrics,
  type MetricPoint,
  type OptimizationDirection,
  type Protocol,
  type SplitRole,
} from '@mlstack/contracts';
import {
  id,
  now,
  recordProtectedImportEvalPeek,
  runDirectory,
  saveEvidence,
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
  file_sha256?: Record<string, string>;
  logdir_fingerprint?: string;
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
  metric_map: Record<string, string> | null;
  metrics_digest: string;
  captured_at: string;
  previous_snapshot_id?: string;
  source_digest?: string;
  checkpoint_sha256?: string;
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
  /** Optional snapshot file writer override for deterministic fault-injection tests (e.g. ENOSPC). */
  writeSnapshotFile?: (filePath: string, content: string) => void;
}

const HELPER_SCRIPT = fileURLToPath(new URL('../../../python/tensorboard_helper.py', import.meta.url));
const MAX_HELPER_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_TFEVENTS_FILE_BYTES = 64 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 1024 * 1024;
const HELPER_TIMEOUT_MS = 45_000;

function tryLstat(targetPath: string): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function assertNoSymlinkPathComponents(
  targetPath: string,
  label: string,
  options: { allowMissingLeaf?: boolean } = {},
): string {
  if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    throw new Error(`${label} is required`);
  }

  const checkWalkFrom = (base: string, segments: string[]) => {
    let cur = base;
    for (const part of segments) {
      if (!part || part === '.') continue;
      cur = join(cur, part);
      if (part === '..') continue;
      const st = tryLstat(cur);
      if (!st) {
        if (options.allowMissingLeaf) break;
        throw new Error(`${label} does not exist: ${targetPath}`);
      }
      if (st.isSymbolicLink()) {
        throw new Error(`${label} must not traverse a symlink: ${cur}`);
      }
    }
  };

  if (isAbsolute(targetPath)) {
    const parsed = parse(targetPath);
    const rawSegs = targetPath.slice(parsed.root.length).split(/[\\/]+/);
    checkWalkFrom(parsed.root, rawSegs);
  } else {
    const cwd = process.cwd();
    const parsedCwd = parse(cwd);
    checkWalkFrom(parsedCwd.root, cwd.slice(parsedCwd.root.length).split(/[\\/]+/));
    checkWalkFrom(cwd, targetPath.split(/[\\/]+/));
  }

  const abs = resolve(targetPath);
  const parsedAbs = parse(abs);
  checkWalkFrom(parsedAbs.root, abs.slice(parsedAbs.root.length).split(/[\\/]+/));
  return abs;
}

function assertSafeMlstackRunsState(store: Store): string {
  const stateDir = store.state;
  const stateStat = tryLstat(stateDir);
  if (stateStat) {
    if (stateStat.isSymbolicLink()) {
      throw new Error(`Refusing symlinked .mlstack state directory: ${stateDir}`);
    }
    if (!stateStat.isDirectory()) {
      throw new Error(`.mlstack state path is not a directory: ${stateDir}`);
    }
  }

  const evidenceDir = join(stateDir, 'evidence');
  const evidenceStat = tryLstat(evidenceDir);
  if (evidenceStat) {
    if (evidenceStat.isSymbolicLink()) {
      throw new Error(`Refusing symlinked .mlstack/evidence directory: ${evidenceDir}`);
    }
    if (!evidenceStat.isDirectory()) {
      throw new Error(`.mlstack/evidence is not a directory: ${evidenceDir}`);
    }
  }

  const runsDir = join(stateDir, 'runs');
  const runsStat = tryLstat(runsDir);
  if (runsStat) {
    if (runsStat.isSymbolicLink()) {
      throw new Error(`Refusing symlinked .mlstack/runs directory: ${runsDir}`);
    }
    if (!runsStat.isDirectory()) {
      throw new Error(`.mlstack/runs is not a directory: ${runsDir}`);
    }
    for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
      const entryPath = join(runsDir, entry.name);
      const entryStat = lstatSync(entryPath);
      if (entryStat.isSymbolicLink()) {
        throw new Error(`Refusing symlink inside .mlstack/runs: ${entryPath}`);
      }
    }
  }

  return runsDir;
}

function compareCodePoints(a: string, b: string): number {
  // UTF-8 byte order strictly matches Unicode code-point order (matching Python's sorted()),
  // unlike JS UTF-16 code-unit comparison which orders U+10000+ before U+E000..U+FFFF.
  return Buffer.from(a, 'utf8').compare(Buffer.from(b, 'utf8'));
}

function normalizeMetricMap(tagMap?: Record<string, string>): Record<string, string> | null {
  if (!tagMap) return null;
  const keys = Object.keys(tagMap).sort(compareCodePoints);
  if (keys.length === 0) return null;
  const normalized: Record<string, string> = {};
  for (const key of keys) {
    const raw = tagMap[key];
    if (typeof raw !== 'string') {
      throw new Error(`TensorBoard tag_map value for ${key} must be a string`);
    }
    normalized[key] = raw.trim();
  }
  return normalized;
}

function computeMetricsDigest(metrics: MetricPoint[]): string {
  const canonical = [...metrics]
    .sort((a, b) => compareCodePoints(a.name, b.name) || a.step - b.step)
    .map(point => ({
      name: point.name,
      step: point.step,
      value: Object.is(point.value, -0) ? 0 : point.value,
      ...(point.timestamp !== undefined ? { timestamp: point.timestamp } : {}),
    }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function collectEventFilesStrict(rootDir: string, currentDir = rootDir): { rel: string; full: string }[] {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => compareCodePoints(a.name, b.name));
  const found: { rel: string; full: string }[] = [];
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    const lstat = lstatSync(full);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Refusing to read symlink inside TensorBoard logdir: ${full}`);
    }
    if (lstat.isDirectory()) {
      if (entry.name === '.mlstack') continue;
      found.push(...collectEventFilesStrict(rootDir, full));
    } else if (entry.name.startsWith('events.out.tfevents.')) {
      const rel = relative(rootDir, full).split(sep).join('/');
      found.push({ rel, full });
    }
  }
  found.sort((a, b) => compareCodePoints(a.rel, b.rel));
  return found;
}

function streamRegularEventFile(
  sourcePath: string,
  relName: string,
  destPath?: string,
): { sizeBytes: number; sha256: string } {
  const openFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let srcFd: number | undefined;
  let dstFd: number | undefined;
  try {
    srcFd = openSync(sourcePath, openFlags);
    const st = fstatSync(srcFd);
    if (!st.isFile()) {
      throw new Error(`TensorBoard event file is not a regular file: ${sourcePath}`);
    }
    if (st.size > MAX_TFEVENTS_FILE_BYTES) {
      throw new Error(`TensorBoard event file exceeds ${MAX_TFEVENTS_FILE_BYTES} bytes: ${relName}`);
    }

    if (destPath !== undefined) {
      mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
      dstFd = openSync(destPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    }

    const fileHasher = createHash('sha256');
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let totalBytes = 0;

    while (true) {
      const n = readSync(srcFd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      totalBytes += n;
      if (totalBytes > MAX_TFEVENTS_FILE_BYTES) {
        throw new Error(`TensorBoard event file exceeds ${MAX_TFEVENTS_FILE_BYTES} bytes: ${relName}`);
      }
      const slice = chunk.subarray(0, n);
      fileHasher.update(slice);
      if (dstFd !== undefined) {
        let written = 0;
        while (written < n) {
          written += writeSync(dstFd, slice, written, n - written);
        }
      }
    }

    return { sizeBytes: totalBytes, sha256: fileHasher.digest('hex') };
  } finally {
    if (dstFd !== undefined) closeSync(dstFd);
    if (srcFd !== undefined) closeSync(srcFd);
  }
}

interface StagedLogdirSnapshot {
  realLogdir: string;
  stageDir: string;
  files: string[];
  fileSha256: Record<string, string>;
  fingerprint: string;
}

function stageTensorBoardLogdir(logdir: string): StagedLogdirSnapshot {
  const abs = assertNoSymlinkPathComponents(logdir, 'TensorBoard logdir');
  const rootStat = tryLstat(abs);
  if (!rootStat) {
    throw new Error(`TensorBoard logdir does not exist: ${logdir}`);
  }
  if (rootStat.isSymbolicLink()) {
    throw new Error(`TensorBoard logdir must not be a symlink: ${logdir}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`TensorBoard logdir is not a directory: ${logdir}`);
  }
  const realLogdir = realpathSync(abs);
  const discovered = collectEventFilesStrict(abs);
  if (discovered.length === 0) {
    throw new Error(`No TensorBoard event files (events.out.tfevents.*) found in ${realLogdir}`);
  }

  const stageDir = mkdtempSync(join(tmpdir(), 'mlstack-tb-stage-'));
  try {
    const dirHasher = createHash('sha256');
    dirHasher.update('mlstack-tensorboard-logdir-v1\0');
    const fileSha256: Record<string, string> = {};
    for (const item of discovered) {
      const destPath = join(stageDir, item.rel);
      const { sizeBytes, sha256 } = streamRegularEventFile(item.full, item.rel, destPath);
      fileSha256[item.rel] = sha256;
      dirHasher.update(`${item.rel}\0${sizeBytes}\0${sha256}\n`);
    }
    return {
      realLogdir,
      stageDir,
      files: discovered.map(d => d.rel),
      fileSha256,
      fingerprint: dirHasher.digest('hex'),
    };
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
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
  const abs = assertNoSymlinkPathComponents(logdir, 'TensorBoard logdir');
  const rootStat = tryLstat(abs);
  if (!rootStat) {
    throw new Error(`TensorBoard logdir does not exist: ${logdir}`);
  }
  if (rootStat.isSymbolicLink()) {
    throw new Error(`TensorBoard logdir must not be a symlink: ${logdir}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`TensorBoard logdir is not a directory: ${logdir}`);
  }
  const realLogdir = realpathSync(abs);
  const discovered = collectEventFilesStrict(abs);
  if (discovered.length === 0) {
    throw new Error(`No TensorBoard event files (events.out.tfevents.*) found in ${realLogdir}`);
  }
  const hasher = createHash('sha256');
  hasher.update('mlstack-tensorboard-logdir-v1\0');
  for (const item of discovered) {
    const { sizeBytes, sha256 } = streamRegularEventFile(item.full, item.rel);
    hasher.update(`${item.rel}\0${sizeBytes}\0${sha256}\n`);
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

interface ExpectedDuplicateBinding {
  metric: string;
  direction: OptimizationDirection;
  protocol: Protocol;
  split_role: SplitRole;
  split_digest?: string;
  parent_run_id?: string;
  seed?: number;
  protocol_epoch: number;
  source_digest?: string;
  checkpoint_sha256?: string;
  metric_map: Record<string, string> | null;
  metrics_digest: string;
}

function assertDuplicateBindingMatches(existing: Run, expected: ExpectedDuplicateBinding): void {
  const existingAttr = getTensorBoardAnnotation(existing);
  const existingRole = evaluationRole(existing.spec);
  const existingSourceDigest = existing.final_evaluation?.source_digest ?? existingAttr?.source_digest ?? null;
  const existingCheckpoint = existing.final_evaluation?.checkpoint_sha256 ?? existingAttr?.checkpoint_sha256 ?? null;
  const existingMetricMap =
    existingAttr?.metric_map && typeof existingAttr.metric_map === 'object' && !Array.isArray(existingAttr.metric_map)
      ? normalizeMetricMap(existingAttr.metric_map)
      : null;
  const existingMetricsDigest =
    typeof existingAttr?.metrics_digest === 'string' ? existingAttr.metrics_digest : null;
  const mismatches: string[] = [];

  if (existing.spec.metric !== expected.metric) mismatches.push('metric');
  if (existing.spec.direction !== expected.direction) mismatches.push('direction');
  if ((existing.spec.protocol.dataset ?? null) !== (expected.protocol.dataset ?? null)) mismatches.push('protocol.dataset');
  if ((existing.spec.protocol.split ?? null) !== (expected.protocol.split ?? null)) mismatches.push('protocol.split');
  if ((existing.spec.protocol.evaluation ?? null) !== (expected.protocol.evaluation ?? null)) mismatches.push('protocol.evaluation');
  if (existingRole !== expected.split_role) mismatches.push('split_role');
  if ((existing.spec.split_digest ?? null) !== (expected.split_digest ?? null)) mismatches.push('split_digest');
  if ((existing.parent_run_id ?? existing.spec.parent_run_id ?? null) !== (expected.parent_run_id ?? null)) {
    mismatches.push('parent_run_id');
  }
  if ((existing.spec.seed ?? null) !== (expected.seed ?? null)) mismatches.push('seed');
  if ((existing.protocol_epoch ?? 1) !== expected.protocol_epoch) mismatches.push('protocol_epoch');
  if (existingSourceDigest !== (expected.source_digest ?? null)) mismatches.push('source_digest');
  if (existingCheckpoint !== (expected.checkpoint_sha256 ?? null)) mismatches.push('checkpoint_sha256');
  if (JSON.stringify(existingMetricMap) !== JSON.stringify(expected.metric_map)) mismatches.push('metric_map');
  if (existingMetricsDigest !== expected.metrics_digest) mismatches.push('metrics_digest');

  if (mismatches.length > 0) {
    throw new Error(
      `Duplicate TensorBoard import (${existing.id}) conflicts with existing immutable binding: ${mismatches.join(', ')}`,
    );
  }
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

function assertOutsideMlstackState(store: Store, candidatePath: string): void {
  const mlstackDir = join(store.root, '.mlstack');
  const relToMlstack = relative(mlstackDir, candidatePath);
  if (relToMlstack === '' || (!relToMlstack.startsWith(`..${sep}`) && relToMlstack !== '..')) {
    throw new Error('Cannot import TensorBoard logs from internal .mlstack state directory');
  }
  const mlstackStat = tryLstat(mlstackDir);
  if (mlstackStat) {
    const realMlstack = realpathSync(mlstackDir);
    const candidateStat = tryLstat(candidatePath);
    const resolvedCandidate = candidateStat ? realpathSync(candidatePath) : candidatePath;
    const relReal = relative(realMlstack, resolvedCandidate);
    if (relReal === '' || (!relReal.startsWith(`..${sep}`) && relReal !== '..')) {
      throw new Error('Cannot import TensorBoard logs from internal .mlstack state directory');
    }
  }
}

/**
 * Import scalar metrics from a TensorBoard logdir into a study while preserving
 * strict `'imported'` provenance, Engine freeze/protected-split/eval-peek policies,
 * study-scoped idempotency, zero-TOCTOU staged parsing, and atomic ledger commits.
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
    return validateFinalistImportBinding(store, {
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
  assertSafeMlstackRunsState(store);

  const absLogdir = assertNoSymlinkPathComponents(options.logdir, 'TensorBoard logdir', {
    allowMissingLeaf: Boolean(options.readLogdir),
  });
  assertOutsideMlstackState(store, absLogdir);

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

  const pythonBin = options.python ?? helperPython('inspect');
  const readFn = options.readLogdir ?? readTensorBoardLogdir;

  let realLogdir: string;
  let logdirFingerprint: string;
  let helperResult: TensorBoardHelperResult;
  let stagedFileSha256: Record<string, string> | undefined;

  const logdirStat = tryLstat(absLogdir);
  if (options.readLogdir && !logdirStat) {
    realLogdir = absLogdir;
    helperResult = await readFn(realLogdir, pythonBin);
    logdirFingerprint =
      typeof helperResult.logdir_fingerprint === 'string' && /^[a-f0-9]{64}$/.test(helperResult.logdir_fingerprint)
        ? helperResult.logdir_fingerprint
        : createHash('sha256')
            .update(JSON.stringify({ logdir: helperResult.logdir, files: helperResult.files, metrics: helperResult.metrics }))
            .digest('hex');
  } else {
    // Stage an immutable copy of all regular non-symlink event files FIRST so the
    // parsed metrics and fingerprint bind to the exact same bytes (zero TOCTOU).
    const staged = stageTensorBoardLogdir(options.logdir);
    try {
      realLogdir = staged.realLogdir;
      assertOutsideMlstackState(store, realLogdir);
      logdirFingerprint = staged.fingerprint;
      stagedFileSha256 = staged.fileSha256;
      helperResult = await readFn(staged.stageDir, pythonBin);
      if (
        typeof helperResult.logdir_fingerprint === 'string' &&
        helperResult.logdir_fingerprint !== staged.fingerprint
      ) {
        throw new Error(
          `TensorBoard staged snapshot fingerprint mismatch: expected ${staged.fingerprint}, got ${helperResult.logdir_fingerprint}`,
        );
      }
    } finally {
      rmSync(staged.stageDir, { recursive: true, force: true });
    }
  }

  const resolvedExternalId = resolvedExternalIdFor(logdirFingerprint);
  const sourceUri = `tensorboard://${realLogdir}`;

  const normalizedMetricMap = normalizeMetricMap(options.tag_map);
  const dedupedMetrics = collapseRepeatedSteps(helperResult.metrics, normalizedMetricMap ?? undefined);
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

  const runId = id('run');
  const capturedAt = now();
  const validated = validateExternalExperimentImport({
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

  const { run: baseRecord, metrics: validatedMetrics } = externalImportToRunRecord(validated, {
    runId,
    studyId,
    createdAt: capturedAt,
    defaultProtocolEpoch: study.protocol_epoch ?? 1,
  });
  const doc = validateMetrics({ schema_version: 1, metrics: validatedMetrics });
  const metricsDigest = computeMetricsDigest(doc.metrics);

  const expectedBinding: ExpectedDuplicateBinding = {
    metric: baseRecord.spec.metric,
    direction: baseRecord.spec.direction,
    protocol: baseRecord.spec.protocol,
    split_role: evaluationRole(baseRecord.spec),
    ...(baseRecord.spec.split_digest !== undefined ? { split_digest: baseRecord.spec.split_digest } : {}),
    ...(baseRecord.spec.parent_run_id !== undefined ? { parent_run_id: baseRecord.spec.parent_run_id } : {}),
    ...(baseRecord.spec.seed !== undefined ? { seed: baseRecord.spec.seed } : {}),
    protocol_epoch: baseRecord.protocol_epoch ?? 1,
    ...(validated.source_digest !== undefined ? { source_digest: validated.source_digest } : {}),
    ...(validated.checkpoint_sha256 !== undefined ? { checkpoint_sha256: validated.checkpoint_sha256 } : {}),
    metric_map: normalizedMetricMap,
    metrics_digest: metricsDigest,
  };

  const prePreviousSnapshot =
    findStudyDuplicate(logdirFingerprint, resolvedExternalId) ??
    findPreviousSnapshot(sourceUri, resolvedExternalId);

  const buildAttribution = (previousSnapshotId?: string): TensorBoardImportAttribution => ({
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
    metric_map: normalizedMetricMap,
    metrics_digest: metricsDigest,
    captured_at: capturedAt,
    ...(previousSnapshotId ? { previous_snapshot_id: previousSnapshotId } : {}),
    ...(validated.source_digest ? { source_digest: validated.source_digest } : {}),
    ...(validated.checkpoint_sha256 ? { checkpoint_sha256: validated.checkpoint_sha256 } : {}),
    ...(options.notes ? { notes: options.notes } : {}),
  });

  const normalizedHelperSnapshot: TensorBoardHelperResult = {
    ...helperResult,
    logdir: realLogdir,
    logdir_fingerprint: logdirFingerprint,
    ...(stagedFileSha256 ? { file_sha256: stagedFileSha256 } : {}),
  };

  const writeSnap =
    options.writeSnapshotFile ??
    ((filePath: string, content: string) => writeFileSync(filePath, content, { flag: 'wx', mode: 0o600 }));

  const runsDir = assertSafeMlstackRunsState(store);
  const dir = runDirectory(store, runId);
  let stagedRunDirCreated = false;
  let committed: Run | undefined;
  let returnedExisting = false;

  try {
    mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    mkdirSync(dir, { mode: 0o700 });
    stagedRunDirCreated = true;

    const initialAttribution = buildAttribution(prePreviousSnapshot?.id);
    writeSnap(join(dir, 'metrics.snapshot.json'), JSON.stringify(doc, null, 2));
    writeSnap(
      join(dir, 'tensorboard.snapshot.json'),
      JSON.stringify({ ...normalizedHelperSnapshot, attribution: initialAttribution }, null, 2),
    );
    const metricsEvidence = saveEvidence(store, runId, 'metrics', doc);

    committed = store.transaction(() => {
      const freshStudy = store.study(studyId);
      const binding = assertProtectedSplitPolicy(freshStudy);
      const latestDuplicate = findStudyDuplicate(logdirFingerprint, resolvedExternalId);
      if (latestDuplicate && !options.refresh) {
        assertDuplicateBindingMatches(latestDuplicate, expectedBinding);
        returnedExisting = true;
        return latestDuplicate;
      }

      const latestPrevious = latestDuplicate ?? findPreviousSnapshot(sourceUri, resolvedExternalId);
      const finalAttribution = buildAttribution(latestPrevious?.id);
      if (latestPrevious?.id !== prePreviousSnapshot?.id) {
        const tmpSnap = join(dir, `.tensorboard.snapshot.${randomUUID()}.tmp`);
        writeFileSync(
          tmpSnap,
          JSON.stringify({ ...normalizedHelperSnapshot, attribution: finalAttribution }, null, 2),
          { flag: 'wx', mode: 0o600 },
        );
        renameSync(tmpSnap, join(dir, 'tensorboard.snapshot.json'));
      }

      const run: Run = {
        ...baseRecord,
        metrics_evidence: metricsEvidence,
        ...(binding ? { final_evaluation: binding } : {}),
        import_source: {
          uri: sourceUri,
          run_id: resolvedExternalId,
          captured_at: capturedAt,
          ...(latestPrevious ? { previous_snapshot_id: latestPrevious.id } : {}),
        },
        annotations: {
          tensorboard_import: finalAttribution,
        },
        approval_digest: null,
        approved_at: null,
        worktree_branch: null,
        worktree_path: null,
        diff_stats: null,
        mlflow: null,
        mlflow_error: null,
      };
      store.put('runs', run);
      recordProtectedImportEvalPeek(store, run);
      store.event('run.imported', run.id, {
        study_id: studyId,
        evidence_provenance: run.evidence_provenance,
        points: doc.metrics.length,
        import_source: run.import_source,
        tensorboard_fingerprint: logdirFingerprint,
        refresh: !!options.refresh,
        ...(latestPrevious ? { previous_snapshot_id: latestPrevious.id } : {}),
      });
      return run;
    });
  } finally {
    if ((!committed || returnedExisting) && stagedRunDirCreated) {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  return committed;
}
