import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import type { CheckpointRef, EvidenceRef } from '@mlstack/contracts';
import { now, type Store } from './store.js';
import { projectPath } from './provenance.js';
import type { Run } from './types.js';

export function readTail(path: string, maxBytes = 6000): { text: string; truncated: boolean; bytes: number; error?: string } {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error('Log is not a regular file');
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

function readRegularFileBytes(absPath: string): Buffer {
  const fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`Checkpoint source is not a regular file: ${absPath}`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Save a first-class immutable checkpoint artifact using atomic write (temp file -> rename),
 * record it on `run.checkpoints`, and emit a `checkpoint_saved` event in SQLite.
 */
export function saveCheckpoint(store: Store, runId: string, step: number, sourcePath: string): CheckpointRef {
  if (!Number.isSafeInteger(step) || step < 0) {
    throw new Error('Checkpoint step must be a nonnegative safe integer');
  }
  store.run(runId); // Ensure run exists
  const absSource = resolve(sourcePath);
  const bytes = readRegularFileBytes(absSource);
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  const rawExt = extname(absSource);
  const safeExt = /^[.][a-zA-Z0-9_-]{1,16}$/.test(rawExt) ? rawExt : '.ckpt';
  const dir = join(store.state, 'runs', runId, 'checkpoints');
  mkdirSync(dir, { recursive: true });
  const targetPath = join(dir, `step-${step}-${sha256.slice(0, 12)}${safeExt}`);

  if (existsSync(targetPath)) {
    const existingSha = createHash('sha256').update(readRegularFileBytes(targetPath)).digest('hex');
    if (existingSha !== sha256) {
      throw new Error(`Existing immutable checkpoint was modified: ${relative(store.root, targetPath)}`);
    }
  } else {
    const tmpPath = join(dir, `.${randomUUID()}.tmp`);
    writeFileSync(tmpPath, bytes, { mode: 0o444 });
    renameSync(tmpPath, targetPath);
  }

  const ref: CheckpointRef = {
    run_id: runId,
    step,
    path: relative(store.root, targetPath),
    sha256,
  };

  store.transaction(() => {
    const current = store.run(runId) as Run;
    const list = current.checkpoints ?? [];
    if (!list.some(c => c.step === ref.step && c.sha256 === ref.sha256)) {
      current.checkpoints = [...list, ref];
      store.put('runs', current);
    }
    store.event('checkpoint_saved', runId, ref);
  });

  return ref;
}

export function verifyCheckpointRef(store: Store, ref: CheckpointRef): 'verified' | 'missing' | 'changed' {
  try {
    const abs = resolve(store.root, ref.path);
    const expectedDir = join(store.state, 'runs', ref.run_id, 'checkpoints') + sep;
    if (!abs.startsWith(expectedDir)) return 'changed';
    if (!existsSync(abs)) return 'missing';
    if (lstatSync(abs).isSymbolicLink()) return 'changed';
    const actualSha = createHash('sha256').update(readRegularFileBytes(abs)).digest('hex');
    return actualSha === ref.sha256 ? 'verified' : 'changed';
  } catch {
    return 'changed';
  }
}

export function listRunCheckpoints(store: Store, runId: string): CheckpointRef[] {
  return [...(store.run(runId).checkpoints ?? [])];
}
