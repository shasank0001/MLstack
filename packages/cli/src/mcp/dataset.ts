import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from 'node:fs';
import { basename, extname, join } from 'node:path';
import { assertSafeProjectPath, isForbiddenSecretSegment } from '@mlstack/engine';

const ALLOWED_DATASET_EXTS = new Set([
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.ndjson',
  '.txt',
  '.parquet',
  '.arrow',
  '.feather',
  '.npy',
  '.npz',
  '.h5',
  '.hdf5',
  '.pt',
  '.bin',
]);

export function inspectProjectDataset(
  projectRoot: string,
  rawPath: string,
  sampleRows = 5,
): Record<string, unknown> {
  const { abs, rel } = assertSafeProjectPath(projectRoot, rawPath, {
    label: 'Dataset',
    requireExisting: true,
  });
  const lst = lstatSync(abs);
  if (lst.isSymbolicLink()) {
    throw new Error('Symlinks are forbidden in dataset inspection');
  }
  if (lst.isDirectory()) {
    const entries = readdirSync(abs, { withFileTypes: true }).slice(0, 100);
    const files: Array<{ name: string; size_bytes: number }> = [];
    const dirs: string[] = [];
    for (const entry of entries) {
      if (isForbiddenSecretSegment(entry.name)) continue;
      const childPath = join(abs, entry.name);
      let childStat;
      try {
        childStat = lstatSync(childPath);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) continue;
      if (childStat.isFile()) {
        files.push({ name: entry.name, size_bytes: childStat.size });
      } else if (childStat.isDirectory()) {
        dirs.push(entry.name);
      }
    }
    return {
      path: rel,
      kind: 'directory',
      file_count: files.length,
      subdirectory_count: dirs.length,
      total_listed_bytes: files.reduce((sum, f) => sum + f.size_bytes, 0),
      files: files.slice(0, 30),
      subdirectories: dirs.slice(0, 30),
    };
  }

  if (!lst.isFile()) {
    throw new Error('Dataset target must be a regular file or directory (special files/FIFOs are forbidden)');
  }
  const ext = extname(basename(abs)).toLowerCase();
  if (!ALLOWED_DATASET_EXTS.has(ext)) {
    throw new Error(
      `Unsupported dataset file extension "${ext || '(none)'}". Allowed dataset formats: ${[...ALLOWED_DATASET_EXTS].join(', ')}`,
    );
  }

  // Open non-blocking with O_NOFOLLOW and re-verify regular file on the open fd to prevent TOCTOU/FIFO hangs.
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(abs, openFlags);
  let bytesRead = 0;
  let fileSize = 0;
  let buf: Buffer;
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error('Dataset target is not a regular file');
    }
    fileSize = fst.size;
    const maxRead = Math.min(fileSize, 64 * 1024);
    buf = Buffer.alloc(maxRead);
    bytesRead = maxRead > 0 ? readSync(fd, buf, 0, maxRead, 0) : 0;
  } finally {
    closeSync(fd);
  }

  const slice = buf.subarray(0, bytesRead);
  const isTextFormat =
    ext === '.csv' || ext === '.tsv' || ext === '.json' || ext === '.jsonl' || ext === '.ndjson' || ext === '.txt';
  const format = ext.replace(/^\./, '') || 'unknown';
  let columns: string[] | null = null;
  let sampleLines: string[] = [];
  let sampledLineCount = 0;

  if (isTextFormat) {
    const text = slice.toString('utf8');
    const lines = text.split(/\r?\n/).filter(l => l.length > 0);
    sampledLineCount = lines.length;
    const previewRows = Math.max(1, Math.min(20, Math.floor(sampleRows)));
    sampleLines = lines.slice(0, previewRows).map(l => l.slice(0, 240));
    if (ext === '.csv' || ext === '.tsv') {
      const sepChar = ext === '.tsv' ? '\t' : ',';
      if (lines[0]) {
        columns = lines[0].split(sepChar).map(c => c.trim()).slice(0, 64);
      }
    } else if (ext === '.jsonl' || ext === '.ndjson') {
      if (lines[0]) {
        try {
          const first = JSON.parse(lines[0]);
          if (first && typeof first === 'object' && !Array.isArray(first)) {
            columns = Object.keys(first as Record<string, unknown>).slice(0, 64);
          }
        } catch {
          /* ignore malformed preview row */
        }
      }
    }
  }

  return {
    path: rel,
    kind: 'file',
    format: ext === '.ndjson' ? 'jsonl' : format,
    size_bytes: fileSize,
    truncated_preview: fileSize > 64 * 1024,
    prefix_sha256: createHash('sha256').update(slice).digest('hex'),
    sampled_line_count: sampledLineCount,
    ...(columns ? { columns } : {}),
    ...(isTextFormat ? { sample_lines: sampleLines } : {}),
  };
}
