import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helperPython } from '../helper-python.js';

const EDGE_HASH_BYTES = 64 * 1024; // head 64 KB + tail 64 KB

export interface DatasetColumnSchema {
  col: string;
  dtype: string;
  nulls: number;
  card: number | string;
}

export interface DatasetInspectResult {
  format: string;
  file: string;
  path: string;
  size_bytes: number;
  rows: number | null;
  rows_estimated: boolean;
  mem_est_bytes: number;
  cols: number;
  omitted_cols?: number;
  schema: DatasetColumnSchema[];
  class_balance: { col: string; classes: number; top: [unknown, number, number][] } | null;
  samples: Record<string, unknown>[];
  cache_key: string;
  cached: boolean;
}

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Compute fast cache fingerprint: `realpath + size_bytes + mtime_ns + head 64 KB + tail 64 KB`.
 * O(1) disk I/O even on multi-GB datasets.
 */
export function computeDatasetCacheKey(filePath: string, labelColumn?: string | null, maxColumns?: number | null): {
  realPath: string;
  sizeBytes: number;
  mtimeNs: string;
  cacheKey: string;
} {
  const realPath = realpathSync(filePath);
  const st = statSync(realPath, { bigint: true });
  if (!st.isFile()) {
    throw new Error(`mlctl inspect requires a regular file: ${filePath}`);
  }
  const sizeBytes = Number(st.size);
  const mtimeNs = st.mtimeNs.toString();

  const fd = openSync(realPath, 'r');
  let headHash: string;
  let tailHash: string;
  try {
    const headLen = Math.min(EDGE_HASH_BYTES, sizeBytes);
    const headBuf = Buffer.alloc(headLen);
    const headRead = headLen > 0 ? readSync(fd, headBuf, 0, headLen, 0) : 0;
    headHash = sha256(headBuf.subarray(0, headRead));

    const tailLen = Math.min(EDGE_HASH_BYTES, sizeBytes);
    const tailOffset = Math.max(0, sizeBytes - tailLen);
    const tailBuf = Buffer.alloc(tailLen);
    const tailRead = tailLen > 0 ? readSync(fd, tailBuf, 0, tailLen, tailOffset) : 0;
    tailHash = sha256(tailBuf.subarray(0, tailRead));
  } finally {
    closeSync(fd);
  }

  const cacheKey = sha256(JSON.stringify([realPath, sizeBytes, mtimeNs, headHash, tailHash, labelColumn ?? null, maxColumns ?? 16]));
  return { realPath, sizeBytes, mtimeNs, cacheKey };
}

export interface InspectDatasetOptions {
  projectRoot?: string;
  labelColumn?: string;
  noCache?: boolean;
  maxColumns?: number;
}

/**
 * Fast-cached dataset inspection via MLStack's isolated Python environment.
 * Returns schema, nulls, cardinality, class balance, memory footprint, and 3 compact sample rows (<300 tokens).
 */
export function inspectDataset(targetPath: string, options: InspectDatasetOptions = {}): DatasetInspectResult {
  const root = options.projectRoot ? realpathSync(options.projectRoot) : realpathSync(process.cwd());
  const resolvedInput = resolve(root, targetPath);
  if (!existsSync(resolvedInput)) {
    throw new Error(`Dataset file not found: ${targetPath}`);
  }
  const mlstackDir = join(root, '.mlstack');
  const relToMlstack = relative(mlstackDir, resolvedInput);
  if (relToMlstack === '' || (!relToMlstack.startsWith(`..${sep}`) && relToMlstack !== '..')) {
    throw new Error('Cannot inspect internal .mlstack state files');
  }

  const { realPath, cacheKey } = computeDatasetCacheKey(resolvedInput, options.labelColumn, options.maxColumns);
  if (existsSync(mlstackDir)) {
    const realMlstackDir = realpathSync(mlstackDir);
    const relRealToMlstack = relative(realMlstackDir, realPath);
    if (relRealToMlstack === '' || (!relRealToMlstack.startsWith(`..${sep}`) && relRealToMlstack !== '..')) {
      throw new Error('Cannot inspect internal .mlstack state files');
    }
  }
  const cacheDir = join(mlstackDir, 'cache', 'inspect');
  const cacheFile = join(cacheDir, `${cacheKey}.json`);
  const canUseCache = !options.noCache && existsSync(mlstackDir) && !lstatSync(mlstackDir).isSymbolicLink();

  if (canUseCache && existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(readFileSync(cacheFile, 'utf8')) as Omit<DatasetInspectResult, 'cached' | 'cache_key'>;
      return { ...cached, path: targetPath, cache_key: cacheKey, cached: true };
    } catch { /* Corrupt cache entry; recompute below. */ }
  }

  const helper = fileURLToPath(new URL('../../../python/dataset_inspect.py', import.meta.url));
  const payload = JSON.stringify({
    path: realPath,
    ...(options.labelColumn ? { label_column: options.labelColumn } : {}),
    ...(options.maxColumns ? { max_columns: options.maxColumns } : {}),
  });

  let stdout: string;
  try {
    stdout = execFileSync(helperPython('inspect'), [helper], {
      input: payload,
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    let msg = err.stderr || err.stdout || err.message || 'Dataset inspection failed';
    try {
      const parsedErr = JSON.parse(err.stdout || '{}') as { error?: string };
      if (parsedErr.error) msg = parsedErr.error;
    } catch { /* Non-JSON error output. */ }
    throw new Error(`mlctl inspect failed: ${msg.trim()}`);
  }

  const parsed = JSON.parse(stdout) as Omit<DatasetInspectResult, 'path' | 'cached' | 'cache_key'> & { error?: string };
  if (parsed.error) throw new Error(`mlctl inspect failed: ${parsed.error}`);

  const result: DatasetInspectResult = {
    ...parsed,
    path: targetPath,
    cache_key: cacheKey,
    cached: false,
  };

  if (existsSync(mlstackDir) && !lstatSync(mlstackDir).isSymbolicLink()) {
    try {
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      const tmp = join(cacheDir, `.${randomUUID()}.tmp`);
      writeFileSync(tmp, JSON.stringify(result, null, 2), { mode: 0o600 });
      renameSync(tmp, cacheFile);
    } catch { /* Best-effort cache write. */ }
  }

  return result;
}
