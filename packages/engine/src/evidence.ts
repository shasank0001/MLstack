import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CheckpointRef, EvidenceRef } from '@mlstack/contracts';
import { now, type Store } from './store.js';
import { projectPath } from './provenance.js';
import type { Run } from './types.js';

const STREAM_CHUNK_BYTES = 1024 * 1024; // 1 MiB chunks for streaming checkpoint copy/hash

export function readTail(path: string, maxBytes = 6000): { text: string; truncated: boolean; bytes: number; error?: string } {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (realpathSync('/proc/self/fd/' + fd) !== resolve(path)) throw new Error('Linked evidence path');
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error('Log is not a regular file');
    const bytes = info.size;
    maxBytes = Math.max(0, Math.min(262144, Math.floor(maxBytes) || 0));
    const buffer = Buffer.alloc(Math.min(maxBytes, bytes));
    const length = readSync(fd, buffer, 0, buffer.length, Math.max(0, bytes - buffer.length));
    return { text: buffer.subarray(0, length).toString('utf8'), truncated: bytes > maxBytes, bytes };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: '', truncated: false, bytes: 0 };
    return { text: '', truncated: false, bytes: 0, error: error instanceof Error ? error.message : String(error) };
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function readHead(
  path: string,
  maxBytes = 262144,
  hardCapBytes = 16 * 1024 * 1024,
): { text: string; truncated: boolean; bytes: number; returnedBytes: number; error?: string } {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (realpathSync('/proc/self/fd/' + fd) !== resolve(path)) throw new Error('Linked evidence path');
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new Error('File is not a regular file');
    const bytes = info.size;
    const cap = Math.max(0, Math.floor(hardCapBytes) || 0);
    const limit = Math.max(0, Math.min(cap, Math.floor(maxBytes) || 0));
    const targetLen = Math.min(limit, bytes);
    const buffer = Buffer.alloc(targetLen);
    let offset = 0;
    while (offset < targetLen) {
      const n = readSync(fd, buffer, offset, targetLen - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return {
      text: buffer.subarray(0, offset).toString('utf8'),
      truncated: bytes > limit,
      bytes,
      returnedBytes: offset,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { text: '', truncated: false, bytes: 0, returnedBytes: 0 };
    }
    return {
      text: '',
      truncated: false,
      bytes: 0,
      returnedBytes: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function saveEvidence(store: Store, runId: string, kind: EvidenceRef['kind'], value: unknown): EvidenceRef {
  const content = JSON.stringify(value, null, 2);
  const sha256 = createHash('sha256').update(content).digest('hex');
  const dir = join(store.state, 'evidence'); mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sha256}.json`);
  if (existsSync(path)) {
    if (createHash('sha256').update(readFileSync(path)).digest('hex') !== sha256) throw new Error('Existing evidence artifact has been modified');
  } else {
    const temporary = join(dir, `.${randomUUID()}.tmp`);
    writeFileSync(temporary, content, { mode: 0o600 });
    renameSync(temporary, path);
  }
  return { run_id: runId, kind, artifact: relative(store.root, path), sha256, captured_at: now() };
}

export function evidenceState(store: Store, ref: EvidenceRef): 'verified' | 'missing' | 'changed' {
  try {
    const path = projectPath(store.root, ref.artifact);
    if (!existsSync(path)) return 'missing';
    return createHash('sha256').update(readFileSync(path)).digest('hex') === ref.sha256 ? 'verified' : 'changed';
  } catch { return 'changed'; }
}

export function readEvidence(store: Store, ref: EvidenceRef): unknown {
  if (evidenceState(store, ref) !== 'verified') throw new Error(`Evidence is missing or changed: ${ref.artifact}`);
  return JSON.parse(readFileSync(projectPath(store.root, ref.artifact), 'utf8')) as unknown;
}

/** Stream-hash a regular file (O_NOFOLLOW) without loading multi-GB files into memory. */
export function sha256RegularFileStream(absPath: string): { sha256: string; sizeBytes: number } {
  const fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`Path is not a regular file: ${absPath}`);
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let total = 0;
    while (true) {
      const read = readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(buf.subarray(0, read));
      total += read;
    }
    return { sha256: hash.digest('hex'), sizeBytes: total };
  } finally {
    closeSync(fd);
  }
}

function streamCopyAndHashRegularFile(absSource: string, absDestTmp: string, mode: number): { sha256: string; sizeBytes: number } {
  const srcFd = openSync(absSource, constants.O_RDONLY | constants.O_NOFOLLOW);
  let dstFd: number | undefined;
  try {
    const info = fstatSync(srcFd);
    if (!info.isFile()) throw new Error(`Checkpoint source is not a regular file: ${absSource}`);
    dstFd = openSync(absDestTmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let total = 0;
    while (true) {
      const read = readSync(srcFd, buf, 0, buf.length, null);
      if (read <= 0) break;
      const slice = buf.subarray(0, read);
      hash.update(slice);
      let written = 0;
      while (written < read) {
        written += writeSync(dstFd, slice, written, read - written);
      }
      total += read;
    }
    return { sha256: hash.digest('hex'), sizeBytes: total };
  } catch (err) {
    if (dstFd !== undefined) {
      try { closeSync(dstFd); } catch { /* Ignore. */ }
      dstFd = undefined;
    }
    try { rmSync(absDestTmp, { force: true }); } catch { /* Ignore. */ }
    throw err;
  } finally {
    closeSync(srcFd);
    if (dstFd !== undefined) closeSync(dstFd);
  }
}

function assertSafeRunId(runId: string): void {
  if (!runId || runId === '.' || runId === '..' || !/^[a-zA-Z0-9._-]+$/.test(runId)) {
    throw new Error(`Invalid run_id for checkpoint: ${runId}`);
  }
}

function resolveContainedCheckpointSource(store: Store, sourcePath: string): string {
  const realRoot = realpathSync(store.root);
  const absSource = isAbsolute(sourcePath) ? resolve(sourcePath) : resolve(realRoot, sourcePath);
  const rel = relative(realRoot, absSource);
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
    throw new Error(`Checkpoint source path escapes project root: ${sourcePath}`);
  }
  // Reject any symlink along the path from project root to source file.
  let cur = realRoot;
  for (const part of rel.split(sep).filter(Boolean)) {
    cur = join(cur, part);
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Checkpoint source path must not traverse symlinks: ${sourcePath}`);
    }
  }
  const realSource = realpathSync(absSource);
  const realRel = relative(realRoot, realSource);
  if (!realRel || realRel.startsWith(`..${sep}`) || realRel === '..' || isAbsolute(realRel)) {
    throw new Error(`Canonical checkpoint source escapes project root: ${sourcePath}`);
  }
  return realSource;
}

export interface SaveCheckpointHooks {
  onAfterStage?: (tmpPath: string, targetPath: string) => void;
}

/**
 * Save a first-class immutable checkpoint artifact using streaming copy + atomic rename,
 * restricted to project-contained non-symlink files, with owner-only read permissions (0o400).
 * Serializes target placement and ledger registration inside a single SQLite write transaction.
 */
export function saveCheckpoint(
  store: Store,
  runId: string,
  step: number,
  sourcePath: string,
  hooks?: SaveCheckpointHooks,
): CheckpointRef {
  assertSafeRunId(runId);
  if (!Number.isSafeInteger(step) || step < 0) {
    throw new Error('Checkpoint step must be a nonnegative safe integer');
  }
  store.run(runId); // Ensure run exists
  const absSource = resolveContainedCheckpointSource(store, sourcePath);

  const rawExt = extname(absSource);
  const safeExt = /^[.][a-zA-Z0-9_-]{1,16}$/.test(rawExt) ? rawExt : '.ckpt';
  const dir = join(store.state, 'runs', runId, 'checkpoints');
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpPath = join(dir, `.${randomUUID()}.tmp`);
  const { sha256 } = streamCopyAndHashRegularFile(absSource, tmpPath, 0o400);
  const targetPath = join(dir, `step-${step}-${sha256.slice(0, 12)}${safeExt}`);

  const ref: CheckpointRef = {
    run_id: runId,
    step,
    path: relative(store.root, targetPath),
    sha256,
  };

  let createdTarget = false;
  try {
    hooks?.onAfterStage?.(tmpPath, targetPath);
    store.transaction(() => {
      const current = store.run(runId) as Run;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (existsSync(targetPath)) {
        const existing = sha256RegularFileStream(targetPath);
        if (existing.sha256 !== sha256) {
          throw new Error(`Existing immutable checkpoint was modified: ${relative(store.root, targetPath)}`);
        }
        rmSync(tmpPath, { force: true });
      } else {
        renameSync(tmpPath, targetPath);
        createdTarget = true;
      }
      const list = current.checkpoints ?? [];
      if (!list.some(c => c.step === ref.step && c.sha256 === ref.sha256)) {
        current.checkpoints = [...list, ref];
        store.put('runs', current);
      }
      store.event('checkpoint_saved', runId, ref);
    });
  } catch (error) {
    if (createdTarget) {
      try { rmSync(targetPath, { force: true }); } catch { /* Ignore. */ }
    }
    try { rmSync(tmpPath, { force: true }); } catch { /* Ignore. */ }
    throw error;
  }

  return ref;
}

export function verifyCheckpointRef(store: Store, ref: CheckpointRef): 'verified' | 'missing' | 'changed' {
  try {
    assertSafeRunId(ref.run_id);
    if (!ref.path || isAbsolute(ref.path) || ref.path.includes('\0') || ref.path.includes('\\')) return 'changed';
    if (ref.path.split('/').some(p => !p || p === '.' || p === '..')) return 'changed';
    const expectedDir = resolve(store.state, 'runs', ref.run_id, 'checkpoints');
    const abs = resolve(store.root, ref.path);
    if (!abs.startsWith(expectedDir + sep)) return 'changed';
    if (!existsSync(abs)) return 'missing';
    if (lstatSync(abs).isSymbolicLink()) return 'changed';
    const realExpectedDir = realpathSync(expectedDir);
    const realAbs = realpathSync(abs);
    if (!realAbs.startsWith(realExpectedDir + sep)) return 'changed';
    const { sha256: actualSha } = sha256RegularFileStream(realAbs);
    return actualSha === ref.sha256 ? 'verified' : 'changed';
  } catch {
    return 'changed';
  }
}

export function listRunCheckpoints(store: Store, runId: string): CheckpointRef[] {
  return [...(store.run(runId).checkpoints ?? [])];
}
