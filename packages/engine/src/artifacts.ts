import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, realpathSync, openSync, closeSync, fstatSync, readSync, constants } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { artifactLimits, type ArtifactCapture, type CaptureManifest, type CapturedFile } from '@mlstack/contracts';
import { now, type Store } from './store.js';
import { assertNoSymlinkStatePath, readEvidence, sha256RegularFileStream, verifyCheckpointRef } from './evidence.js';
import { isGpuCapableLauncher, isPythonExecutable, runWorkspaceRoot } from './provenance.js';
import { assertSafeProjectPath } from './path-safety.js';
import type { Run } from './types.js';

export { artifactLimits };
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

function readBoundedFd(fd: number, path: string): Buffer {
  const info = fstatSync(fd);
  if (!info.isFile()) throw new Error(`Artifact is not a regular file: ${path}`);
  if (info.size > artifactLimits.fileBytes) throw new Error(`Artifact exceeds 64 MiB: ${path}`);
  const chunks: Buffer[] = []; let length = 0;
  while (true) {
    const chunk = Buffer.alloc(Math.min(1024 * 1024, artifactLimits.fileBytes + 1 - length));
    const count = readSync(fd, chunk, 0, chunk.length, null);
    if (!count) break; length += count;
    if (length > artifactLimits.fileBytes) throw new Error(`Artifact exceeds 64 MiB: ${path}`);
    chunks.push(chunk.subarray(0, count));
  }
  return Buffer.concat(chunks, length);
}

function boundedFile(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readBoundedFd(fd, path);
  } finally { closeSync(fd); }
}

/**
 * Descriptor-based state file reader with O_NOFOLLOW and pre/post symlink & inode verification.
 * Returns null if the optional file does not exist; throws immediately on any symlink or containment violation.
 */
function readContainedStateFile(store: Store, filePath: string): Buffer | null {
  assertNoSymlinkStatePath(store, filePath);
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') {
      throw new Error(`State path must not traverse symlinks: ${filePath}`);
    }
    throw error;
  }
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new Error(`State path must be a regular file: ${filePath}`);
    }
    // Re-validate ancestor chain & canonical containment while holding fd open,
    // and verify the open descriptor matches the validated path's inode/device (zero TOCTOU).
    assertNoSymlinkStatePath(store, filePath, { requireExisting: true });
    const pathStat = lstatSync(filePath);
    if (pathStat.isSymbolicLink() || pathStat.ino !== fdStat.ino || pathStat.dev !== fdStat.dev) {
      throw new Error(`State path changed or traversed a symlink during read: ${filePath}`);
    }
    return readBoundedFd(fd, filePath);
  } finally {
    closeSync(fd);
  }
}

/**
 * Exclusive descriptor-based state file writer with O_CREAT | O_EXCL | O_NOFOLLOW.
 * Re-validates ancestor symlink containment & inode identity before writing any bytes,
 * falls back to descriptor-based readContainedStateFile on EEXIST, and verifies final digest.
 */
function writeContainedStateFileExclusive(
  store: Store,
  filePath: string,
  bytes: Buffer | string,
  expectedDigest: string,
  corruptMessage: string,
): void {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
  assertNoSymlinkStatePath(store, dirname(filePath), { requireExisting: true });
  assertNoSymlinkStatePath(store, filePath);

  const existing = readContainedStateFile(store, filePath);
  if (existing !== null) {
    if (sha(existing) !== expectedDigest) throw new Error(corruptMessage);
    return;
  }

  // Linux resolves this path relative to the pinned directory even if its name
  // is replaced between validation and creation. O_NOFOLLOW alone covers only the leaf.
  const parent = dirname(filePath);
  const parentFd = openSync(parent, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW);
  const pinned = `/proc/self/fd/${parentFd}`;
  const target = join(pinned, basename(filePath));
  let fd: number | null = null;
  try {
    if (realpathSync(pinned) !== parent) throw new Error('Capture directory changed before creation');
    fd = openSync(
      target,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    // Re-validate parent & file symlink containment and inode identity BEFORE writing any bytes.
    assertNoSymlinkStatePath(store, filePath, { requireExisting: true });
    const fdStat = fstatSync(fd);
    const pathStat = lstatSync(filePath);
    if (!fdStat.isFile() || pathStat.isSymbolicLink() || pathStat.ino !== fdStat.ino || pathStat.dev !== fdStat.dev) {
      throw new Error(`State path changed or traversed a symlink before write: ${filePath}`);
    }
    writeFileSync(fd, buf);
  } catch (error) {
    // A rename can move the pinned directory itself outside state. Roll back
    // only our exclusive creation through that same descriptor, never the replacement.
    if (fd !== null) {
      const created = fstatSync(fd);
      const current = lstatSync(target, { throwIfNoEntry: false });
      if (current?.dev === created.dev && current.ino === created.ino) unlinkSync(target);
      throw error;
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      const raced = readContainedStateFile(store, filePath);
      if (raced === null || sha(raced) !== expectedDigest) throw error;
      return;
    }
    if (code === 'ELOOP') {
      throw new Error(`State path must not traverse symlinks: ${filePath}`);
    }
    throw error;
  } finally {
    try { if (fd !== null) closeSync(fd); } finally { closeSync(parentFd); }
  }

  const verified = readContainedStateFile(store, filePath);
  if (verified === null || sha(verified) !== expectedDigest) {
    throw new Error(corruptMessage);
  }
}

const directory = (store: Store, id: string) => join(store.state, 'runs', id);

/** Selected outputs use exact project-relative spellings and may not traverse symlinks, secrets, or private state. */
export function selectedArtifactPath(root: string, file: string): string {
  return assertSafeProjectPath(root, file, { label: 'Artifact', requireExisting: false }).abs;
}

const LOCKFILE_CANDIDATES = [
  'uv.lock',
  'pyproject.toml',
  'requirements.txt',
  'requirements-dev.txt',
  'poetry.lock',
  'Pipfile.lock',
  'environment.yml',
  'conda-lock.yml',
];

function probeLockfiles(root: string): { path: string; size_bytes: number; sha256: string }[] {
  const found: { path: string; size_bytes: number; sha256: string }[] = [];
  for (const name of LOCKFILE_CANDIDATES) {
    const full = join(root, name);
    if (!existsSync(full)) continue;
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 8 * 1024 * 1024) continue;
      const bytes = readFileSync(full);
      found.push({ path: name, size_bytes: bytes.byteLength, sha256: sha(bytes) });
    } catch { /* Ignore unreadable candidate lockfiles. */ }
  }
  return found;
}

function probeGpu(timeoutMs: number): {
  available: boolean;
  driver_version: string | null;
  cuda_version: string | null;
  devices: { name: string; memory_total: string; uuid: string }[];
} {
  try {
    const csv = execFileSync(
      'nvidia-smi',
      ['--query-gpu=name,memory.total,driver_version,uuid', '--format=csv,noheader'],
      { encoding: 'utf8', timeout: Math.max(500, Math.min(timeoutMs, 5000)), maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    if (!csv) return { available: false, driver_version: null, cuda_version: null, devices: [] };
    let driverVersion: string | null = null;
    const devices = csv.split('\n').filter(Boolean).map(line => {
      const [name = '', memory = '', driver = '', uuid = ''] = line.split(',').map(s => s.trim());
      if (driver && !driverVersion) driverVersion = driver;
      return { name, memory_total: memory, uuid };
    });
    let cudaVersion: string | null = null;
    try {
      const summary = execFileSync('nvidia-smi', [], { encoding: 'utf8', timeout: 800, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      const match = summary.match(/CUDA Version:\s*([0-9.]+)/);
      if (match?.[1]) cudaVersion = match[1];
    } catch { /* Best-effort CUDA version extraction. */ }
    return { available: devices.length > 0, driver_version: driverVersion, cuda_version: cudaVersion, devices };
  } catch {
    return { available: false, driver_version: null, cuda_version: null, devices: [] };
  }
}

/** Probe GPU/CUDA/driver, workspace lockfiles, and directly approved Python interpreter distributions. */
export function captureTrainingEnvironment(command: string[], root: string, timeoutMs: number): Record<string, unknown> {
  const lockfiles = probeLockfiles(root);
  const executable = command[0] ?? '';
  const isPython = isPythonExecutable(executable);
  const gpu = isGpuCapableLauncher(executable) ? probeGpu(timeoutMs) : { available: false, driver_version: null, cuda_version: null, devices: [] };
  const base = {
    command,
    platform: process.platform,
    architecture: process.arch,
    captured_at: now(),
    interpreter: null,
    packages: null,
    installed_packages_count: null,
    installed_packages_sha256: null,
    gpu,
    lockfiles,
    limitations: ['Installed distribution versions and lockfile hashes are not proof that the training script imported those exact packages.'],
  };
  if (!isPython) {
    const fingerprint = sha(JSON.stringify({ platform: base.platform, architecture: base.architecture, lockfiles }));
    return {
      ...base,
      environment_digest: fingerprint,
      status: 'unknown',
      reason: 'Only direct Python commands support interpreter probing; shell/env launchers are not resolved.',
    };
  }
  const code = [
    'import sys,json,platform,hashlib,importlib.metadata as m',
    'dists=sorted({f"{(d.metadata[\'Name\'] or \'\').lower()}=={d.version}" for d in m.distributions() if d.metadata and d.metadata["Name"]})',
    'digest=hashlib.sha256("\\n".join(dists).encode()).hexdigest()',
    'key_names=["torch","torchvision","torchaudio","transformers","datasets","accelerate","triton","timm","scikit-learn","numpy","scipy","pandas","jax","tensorflow","mlflow"]',
    'p={}',
    'for name in key_names:',
    ' try:p[name]=m.version(name)',
    ' except m.PackageNotFoundError:pass',
    'print(json.dumps({"interpreter":sys.executable,"python_version":sys.version,"platform":platform.platform(),"packages":p,"installed_packages_count":len(dists),"installed_packages_sha256":digest}))',
  ].join('\n');
  try {
    const result = JSON.parse(execFileSync(executable, ['-c', code], { cwd: root, encoding: 'utf8', timeout: Math.max(1, Math.min(timeoutMs, 2000)), maxBuffer: 128 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
    const fingerprint = sha(JSON.stringify({
      interpreter: result.interpreter,
      python_version: result.python_version,
      installed_packages_sha256: result.installed_packages_sha256,
      gpu,
      lockfiles,
    }));
    return {
      ...base,
      ...result,
      environment_digest: fingerprint,
      status: 'captured',
      limitations: [
        ...base.limitations,
        'The probe uses the same executable and inherited environment, but does not execute the training code or reproduce its interpreter flags/runtime environment changes.',
      ],
    };
  } catch (error) {
    const fingerprint = sha(JSON.stringify({ platform: base.platform, architecture: base.architecture, gpu, lockfiles }));
    return { ...base, environment_digest: fingerprint, status: 'unknown', reason: `Interpreter probe unavailable: ${error instanceof Error ? error.message.slice(0, 500) : String(error)}` };
  }
}

export function readCaptureManifest(store: Store, run: Run): CaptureManifest | null {
  if (!run.capture) return null;
  const path = resolve(store.root, run.capture.manifest);
  const expected = join(directory(store, run.id), 'captures');
  if (!path.startsWith(expected + sep)) throw new Error('Capture manifest path is outside this run');
  const bytes = readContainedStateFile(store, path);
  if (bytes === null) throw new Error('Capture manifest is missing');
  if (sha(bytes) !== run.capture.sha256) throw new Error('Capture manifest integrity check failed');
  return JSON.parse(bytes.toString()) as CaptureManifest;
}

export function verifyCapture(store: Store, run: Run): CaptureManifest {
  const manifest = readCaptureManifest(store, run);
  if (!manifest) throw new Error('No artifact capture available');
  const blobsDir = join(directory(store, run.id), 'captures', 'blobs') + sep;
  const ckptsDir = join(directory(store, run.id), 'checkpoints') + sep;
  for (const file of manifest.files) {
    const path = resolve(store.root, file.captured_path);
    const allowedDir = file.role === 'checkpoint' ? ckptsDir : blobsDir;
    if (!path.startsWith(allowedDir)) throw new Error('Captured artifact path is outside this run');
    if (file.role === 'checkpoint') {
      assertNoSymlinkStatePath(store, path);
      const { sha256: actualSha, sizeBytes } = sha256RegularFileStream(path);
      if (sizeBytes !== file.size_bytes || actualSha !== file.sha256) {
        throw new Error(`Captured checkpoint integrity check failed: ${file.path}`);
      }
    } else {
      const bytes = readContainedStateFile(store, path);
      if (bytes === null || bytes.byteLength !== file.size_bytes || sha(bytes) !== file.sha256) {
        throw new Error(`Captured artifact integrity check failed: ${file.path}`);
      }
    }
  }
  return manifest;
}

export function captureRunArtifacts(store: Store, runId: string, options: { refresh?: boolean } = {}): ArtifactCapture {
  const run = store.run(runId);
  if (run.kind !== 'managed' || !['completed', 'failed', 'cancelled'].includes(run.status)) throw new Error('Artifact capture requires a finished managed run');
  const dir = directory(store, runId);
  const captures = join(dir, 'captures');
  const blobs = join(captures, 'blobs');
  assertNoSymlinkStatePath(store, dir);
  assertNoSymlinkStatePath(store, captures);
  assertNoSymlinkStatePath(store, blobs);
  if (run.capture && !options.refresh) { verifyCapture(store, run); return run.capture; }
  mkdirSync(blobs, { recursive: true });
  assertNoSymlinkStatePath(store, blobs, { requireExisting: true });
  const errors: string[] = []; const files: CapturedFile[] = []; let total = 0;
  const add = (path: string, role: CapturedFile['role'], bytes: Buffer) => {
    if (bytes.length > artifactLimits.fileBytes) throw new Error(`Artifact exceeds 64 MiB: ${path}`);
    if (total + bytes.length > artifactLimits.totalBytes) throw new Error('Capture exceeds 256 MiB');
    total += bytes.length; const digest = sha(bytes); const target = join(blobs, digest);
    assertNoSymlinkStatePath(store, target);
    writeContainedStateFileExclusive(store, target, bytes, digest, `Existing captured blob is corrupted: ${path}`);
    files.push({ path, role, size_bytes: bytes.length, sha256: digest, captured_path: relative(store.root, target) });
  };
  const addFile = (path: string, role: CapturedFile['role'], physical: string, required = true) => {
    try {
      if (!existsSync(physical)) { if (required) throw new Error(`Requested artifact is missing: ${path}`); return; }
      add(path, role, boundedFile(physical));
    } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  };
  const addStateFile = (path: string, role: CapturedFile['role'], physical: string, required = false) => {
    // Descriptor-based O_NOFOLLOW read with containment verification; never swallow symlink violations.
    const bytes = readContainedStateFile(store, physical);
    if (bytes === null) {
      if (required) errors.push(`Requested artifact is missing: ${path}`);
      return;
    }
    try {
      add(path, role, bytes);
    } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  };
  addStateFile('spec.json', 'specification', join(dir, 'spec.json'), false);
  if (!files.some(f => f.role === 'specification')) add('spec.json', 'specification', Buffer.from(JSON.stringify({ spec: run.spec, provenance: run.provenance, approved_at: run.approved_at }, null, 2)));
  for (const filename of ['stdout.log', 'stderr.log']) addStateFile(filename, 'log', join(dir, filename), false);
  if ((run.provenance?.files?.length ?? 0) > 0) {
    assertNoSymlinkStatePath(store, join(dir, 'source'));
  }
  for (const file of run.provenance?.files ?? []) addStateFile(`source/${file}`, 'source', join(dir, 'source', file), false);
  let environment: Record<string, unknown> = { status: 'unknown', interpreter: null, packages: null, gpu: 'unknown', reason: 'No execution-side environment probe is available for this run.' };
  const environmentBytes = readContainedStateFile(store, join(dir, 'environment.json'));
  if (environmentBytes !== null) {
    try { environment = JSON.parse(environmentBytes.toString('utf8')); } catch (error) { errors.push(`Environment capture unreadable: ${String(error)}`); }
  }
  add('environment.json', 'environment', Buffer.from(JSON.stringify(environment, null, 2)));
  if (run.ingestion === 'complete') {
    if (run.metrics_evidence) {
      try {
        const document = readEvidence(store, run.metrics_evidence);
        add('metrics.snapshot.json', 'metrics', Buffer.from(JSON.stringify(document, null, 2)));
      } catch (error) { errors.push(`Metrics evidence unavailable: ${String(error)}`); }
    } else {
      const metricsBytes = readContainedStateFile(store, join(dir, 'metrics.snapshot.json'));
      if (metricsBytes === null) {
        errors.push('Metrics evidence unavailable: metrics.snapshot.json is missing');
      } else {
        try {
          const document = JSON.parse(metricsBytes.toString('utf8'));
          add('metrics.snapshot.json', 'metrics', Buffer.from(JSON.stringify(document, null, 2)));
        } catch (error) { errors.push(`Metrics evidence unavailable: ${String(error)}`); }
      }
    }
  }
  const workspace = runWorkspaceRoot(store, run);
  for (const file of run.spec.artifacts ?? []) {
    try { addFile(`outputs/${file}`, 'output', selectedArtifactPath(workspace, file)); }
    catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  }
  appendCheckpoints(store, run, files, errors);
  const content = { schema_version: 1 as const, run_id: runId, command: run.spec.command, protocol: run.spec.protocol, source: run.provenance, environment, files, errors };
  return persistCapture(store, run, content, run.capture ? readCaptureManifest(store, run) : null);
}

function appendCheckpoints(store: Store, run: Run, files: CapturedFile[], errors: string[]): void {
  for (const ckpt of run.checkpoints ?? []) {
    const state = ckpt.run_id === run.id ? verifyCheckpointRef(store, ckpt) : 'changed';
    if (state !== 'verified') {
      errors.push(`Checkpoint integrity check failed (${state}): ${ckpt.path}`);
      continue;
    }
    const absCkpt = resolve(store.root, ckpt.path);
    const sizeBytes = lstatSync(absCkpt).size;
    // Reference immutable checkpoints directly in-place without duplicating multi-GB files into captures/blobs/.
    files.push({
      path: `checkpoints/step-${ckpt.step}-${ckpt.sha256.slice(0, 12)}`,
      role: 'checkpoint',
      size_bytes: sizeBytes,
      sha256: ckpt.sha256,
      captured_path: ckpt.path,
    });
  }
}

/** Attach registered checkpoints without re-reading mutable project files or logs. */
export function captureRegisteredCheckpoints(store: Store, runId: string): ArtifactCapture {
  const run = store.run(runId);
  if (run.kind !== 'managed' || run.status !== 'completed' || run.capture?.status !== 'complete') {
    throw new Error('Checkpoint capture requires a completed managed run with a complete artifact capture');
  }
  if (!run.checkpoints?.length) throw new Error('Register a checkpoint with mlctl checkpoint save first');
  const prior = verifyCapture(store, run);
  if (prior.run_id !== runId || prior.errors.length) throw new Error('Invalid prior capture for this run');
  const files = [...prior.files];
  const missing = run.checkpoints.filter(ref => !files.some(file =>
    file.role === 'checkpoint' && file.captured_path === ref.path && file.sha256 === ref.sha256 && ref.run_id === runId,
  ));
  if (!missing.length) return run.capture;
  const errors: string[] = [];
  appendCheckpoints(store, { ...run, checkpoints: missing }, files, errors);
  if (errors.length) throw new Error(errors.join('; '));
  const { captured_at, content_digest, ...content } = prior;
  return persistCapture(store, run, { ...content, files }, prior);
}

function persistCapture(
  store: Store, run: Run, content: Omit<CaptureManifest, 'captured_at' | 'content_digest'>,
  prior: CaptureManifest | null,
): ArtifactCapture {
  const runId = run.id;
  const captures = join(directory(store, runId), 'captures');
  const { errors } = content;
  const contentDigest = sha(JSON.stringify(content));
  let manifest: CaptureManifest;
  if (prior?.content_digest === contentDigest) manifest = prior;
  else manifest = { ...content, content_digest: contentDigest, captured_at: now() };
  const bytes = JSON.stringify(manifest, null, 2); const digest = sha(bytes); const path = join(captures, digest, 'manifest.json');
  assertNoSymlinkStatePath(store, dirname(path));
  assertNoSymlinkStatePath(store, path);
  mkdirSync(dirname(path), { recursive: true });
  writeContainedStateFileExclusive(store, path, bytes, digest, 'Existing capture manifest is corrupted');
  const capture: ArtifactCapture = { manifest: relative(store.root, path), sha256: digest, captured_at: manifest.captured_at, status: errors.length ? 'error' : 'complete', errors };
  store.transaction(() => {
    const current = store.run(runId);
    if (current.capture?.sha256 !== run.capture?.sha256) {
      throw new Error('Artifact capture changed during verification. Retry against the current capture.');
    }
    if (current.capture?.sha256 !== digest && current.mlflow) {
      current.mlflow_error = 'Artifact capture changed; sync MLflow to publish the latest revision';
    }
    current.capture = capture;
    current.capture_error = errors.length ? errors.join('; ') : null;
    store.put('runs', current);
    store.event('artifacts.captured', runId, capture);
  });
  return capture;
}
