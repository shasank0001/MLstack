#!/usr/bin/env node

/**
 * R6 Section 3 Item 2: Connect sanitized attempt records to study evidence
 * and verify completeness & comparability before scoring.
 *
 * Read-only exporter against a project's `.mlstack/ledger.db`.
 * - When a WAL sidecar exists, copies ledger.db + ledger.db-wal (omitting -shm)
 *   into a private temp directory and reads inside one consistent BEGIN transaction
 *   so uncheckpointed WAL commits are visible while `.mlstack/` stays byte-untouched.
 * - When no WAL sidecar exists, opens with `immutable=1` + `readOnly: true`.
 * - Captures `highWaterSeq` inside the read transaction and bounds every event
 *   page with `seq > ? AND seq <= ?`.
 * - Counts distinct execution identities (`run.dispatch_id ?? run.id`), never
 *   conflating controller `attempt_id` with execution identity.
 * - Emits strictly opaque trial-local `attempt_id`s (`attempt-001`, ...) and
 *   validates `scorecard_input` directly via `parseInput` from `./r6-scorecard.mjs`.
 *
 * Usage:
 *   node benchmarks/r6-export.mjs --ledger <project-root-or-db-path> [--register <file>] [--study <id>] [--require-checkpoints] [--out <file>] [--allow-failed-output]
 */

import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { parseInput } from './r6-scorecard.mjs';

const SCHEMA_VERSION = 1;
const EVENT_PAGE_SIZE = 500;

const ALLOWED_LIST_TABLES = new Set(['studies', 'runs', 'comparisons']);

// ---------------------------------------------------------------------------
// Outcome mapping: ledger run.status -> scorecard outcome
// ---------------------------------------------------------------------------
const RUN_STATUS_TO_OUTCOME = {
  completed: 'verified',
  failed: 'failed',
  cancelled: 'interrupted',
  proposed: 'unresolved',
  approved: 'unresolved',
  active: 'unresolved',
  unknown: 'unresolved',
};

const VALID_REGISTER_OUTCOMES = new Set(['failed', 'interrupted', 'unresolved']);

const HELP = `Usage:
  node benchmarks/r6-export.mjs --ledger <path> [options]

Options:
  --ledger <path>           Project root (containing .mlstack/ledger.db) or direct path to ledger.db
  --register <file>         Optional setup-failure register JSON (attempts before ledger creation)
  --study <id>              Filter to a single study ID
  --require-checkpoints     Verify frozen checkpoint references against bytes on disk
  --out <file>              Atomically write JSON output to file instead of stdout (refuses failed output by default)
  --allow-failed-output     Allow --out to be written even when verification fails (still refuses unsafe targets)
  --help                    Show this help

The exporter is strictly read-only against the ledger. When a WAL sidecar exists
it snapshots ledger.db + ledger.db-wal into a private temp directory so live
committed rows are visible without touching .mlstack/. Events are paged inside
one consistent transaction bounded by highWaterSeq.

Output JSON contains:
  scorecard_input   Sanitized { schema_version: 1, attempts: [...] } validated
                    via r6-scorecard.mjs parseInput with strictly opaque IDs
  verification      Report object with completeness, comparability, gpu_time,
                    checkpoint_integrity, and sanitization sub-reports

Neither scorecard_input nor verification emits raw paths, prompts, commands,
env vars, tokens, or checkpoint file paths.`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidIsoTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return false;
  }
  const milliseconds = Date.parse(value);
  const day = value.slice(0, 10);
  const midnight = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(milliseconds) || !Number.isFinite(midnight.getTime())
      || midnight.toISOString().slice(0, 10) !== day || Number(value.slice(11, 13)) > 23) {
    return false;
  }
  return true;
}

function inferSplitRoleFromName(split) {
  if (typeof split !== 'string') return 'validation';
  const trimmed = split.trim();
  if (!trimmed) return 'validation';
  if (
    /^(?:test|holdout|heldout|final|eval_final|blind|private)/i.test(trimmed) ||
    /(?:^|[^a-zA-Z0-9])(test|holdout|heldout|final|eval_final|blind|private)(?:$|[^a-zA-Z0-9])/i.test(trimmed) ||
    /(?:holdout|test)/i.test(trimmed)
  ) {
    return 'holdout';
  }
  return 'validation';
}

/**
 * Engine-equivalent split role resolution (H12): explicit metadata can protect
 * an additional split, but NEVER downgrade a named protected/final split to 'validation'.
 */
function inferSplitRole(split, explicit) {
  const normalizedExplicit =
    typeof explicit === 'string' && explicit.trim().length > 0
      ? explicit.trim().toLowerCase()
      : null;
  if (normalizedExplicit === 'test') return 'test';
  if (inferSplitRoleFromName(split) === 'holdout') return 'holdout';
  if (normalizedExplicit === 'holdout') return 'holdout';
  return normalizedExplicit ?? 'validation';
}

function isProtectedSplit(splitRole, protocolSplit) {
  const role = inferSplitRole(protocolSplit, splitRole);
  return role === 'holdout' || role === 'test';
}

function isUnlaunchedFinalEvalProposal(run, job) {
  if (run.status !== 'proposed' || job != null) return false;
  return (
    isProtectedSplit(run.spec?.split_role, run.spec?.protocol?.split) ||
    run.spec?.job_kind === 'eval' ||
    run.final_evaluation != null
  );
}

function isImportedProtectedRun(run) {
  if (run.kind !== 'imported') return false;
  return (
    isProtectedSplit(run.spec?.split_role, run.spec?.protocol?.split) ||
    run.final_evaluation != null ||
    run.spec?.job_kind === 'eval'
  );
}

function assertNotSymlinkInput(filePath, label) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlinked ${label} input`);
  }
  return st;
}

function resolveLedgerPath(ledgerArg) {
  const resolved = resolve(ledgerArg);
  const st = assertNotSymlinkInput(resolved, '--ledger');
  if (st && st.isDirectory()) {
    const mlstackDir = join(resolved, '.mlstack');
    assertNotSymlinkInput(mlstackDir, '--ledger .mlstack');
    const candidate = join(mlstackDir, 'ledger.db');
    const candidateSt = assertNotSymlinkInput(candidate, '--ledger');
    if (candidateSt && candidateSt.isFile()) return candidate;
    const directCandidate = join(resolved, 'ledger.db');
    const directSt = assertNotSymlinkInput(directCandidate, '--ledger');
    if (directSt && directSt.isFile()) return directCandidate;
    throw new Error(`No ledger.db found at ${candidate}`);
  }
  if (st && st.isFile()) return resolved;
  const candidate = join(resolved, 'ledger.db');
  const candidateSt = assertNotSymlinkInput(candidate, '--ledger');
  if (candidateSt && candidateSt.isFile()) return candidate;
  throw new Error(`Ledger not found: ${ledgerArg}`);
}

function resolveProjectRootFromDb(dbPath, explicitRoot) {
  if (explicitRoot) return resolve(explicitRoot);
  const parent = dirname(dbPath);
  if (basename(parent) === '.mlstack') {
    return dirname(parent);
  }
  return parent;
}

// ---------------------------------------------------------------------------
// Path redaction for verification output (F3)
// ---------------------------------------------------------------------------

const REDACT_PATTERNS = [
  /file:\/\/[^\s"'`<>]+/gi,
  /\/home\/[^/\s"'`<>]+(?:\/[^\s"'`<>]*)?/g,
  /\/Users\/[^/\s"'`<>]+(?:\/[^\s"'`<>]*)?/g,
  /\/root\/[^\s"'`<>]+/g,
  /\/tmp\/[^\s"'`<>]+/g,
  /\/var\/[^/\s"'`<>]+(?:\/[^\s"'`<>]*)?/g,
  /\/etc\/[^\s"'`<>]+/g,
  /\/opt\/[^/\s"'`<>]+(?:\/[^\s"'`<>]*)?/g,
  /\/mnt\/[^/\s"'`<>]+(?:\/[^\s"'`<>]*)?/g,
  /\/srv\/[^/\s"'`<>]+(?:\/[^\s"'`<>]*)?/g,
  /[A-Za-z]:\\[^\s"'`<>]+/g,
  /(?:^|[\s"'`(])\.mlstack\/[^\s"'`<>)]*/g,
  /\bledger\.db(?:-wal|-shm|-journal)?\b/g,
];

function redactString(value) {
  if (typeof value !== 'string') return value;
  let out = value;
  for (const pattern of REDACT_PATTERNS) {
    out = out.replace(pattern, match => {
      // Preserve leading whitespace/delimiter if captured by lookbehind-free pattern
      const leading = /^[\s"'`(]/.test(match) ? match[0] : '';
      return `${leading}[REDACTED_PATH]`;
    });
  }
  return out;
}

function redactVerificationDeep(value) {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(redactVerificationDeep);
  if (isObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactVerificationDeep(v);
    }
    return out;
  }
  return value;
}

// ---------------------------------------------------------------------------
// C2: Safe --out validation and atomic exclusive write
// ---------------------------------------------------------------------------

function checkNoSymlinkAncestorsAndTarget(targetPath) {
  const resolved = resolve(targetPath);

  // Collect path and all ancestors from target up to root
  const chain = [];
  let cur = resolved;
  while (true) {
    chain.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  for (let i = 0; i < chain.length; i++) {
    const p = chain[i];
    let st;
    try {
      st = lstatSync(p);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        if (i === 0) continue; // target itself does not need to exist yet
        throw new Error(`Parent directory does not exist for --out`);
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing --out: target or ancestor path is a symlink`);
    }
    if (i === 0) {
      if (!st.isFile()) {
        throw new Error(`Refusing --out: existing target is not a regular file`);
      }
    } else if (!st.isDirectory()) {
      throw new Error(`Refusing --out: ancestor path is not a directory`);
    }
  }
}

function canonicalPathForExistingParent(filePath) {
  const resolved = resolve(filePath);
  const parent = dirname(resolved);
  const realParent = realpathSync(parent);
  return join(realParent, basename(resolved));
}

function pathHasSegment(filePath, segmentName) {
  return filePath.split(/[\\/]+/).includes(segmentName);
}

export function validateOutPath(outPath, context = {}) {
  if (typeof outPath !== 'string' || !outPath.trim() || outPath.includes('\0')) {
    throw new Error('Invalid --out path');
  }
  const resolvedOut = resolve(outPath);

  // 1. Reject symlinks on target and all ancestors, and reject non-regular existing targets
  checkNoSymlinkAncestorsAndTarget(resolvedOut);

  const canonicalOut = canonicalPathForExistingParent(resolvedOut);

  // 2. Reject any path inside any .mlstack directory
  if (pathHasSegment(resolvedOut, '.mlstack') || pathHasSegment(canonicalOut, '.mlstack')) {
    throw new Error('Refusing --out: cannot write inside .mlstack/ directory');
  }

  const { dbPath, registerPath, projectRoot, evidencePaths = [] } = context;

  if (projectRoot) {
    const mlstackDir = join(resolve(projectRoot), '.mlstack');
    if (existsSync(mlstackDir)) {
      try {
        const realMlstack = realpathSync(mlstackDir);
        if (canonicalOut === realMlstack || canonicalOut.startsWith(realMlstack + sep)) {
          throw new Error('Refusing --out: cannot write inside project .mlstack/ directory');
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Refusing --out:')) throw err;
      }
    }
  }

  // 3. Reject aliasing ledger.db and its sidecars (-wal, -shm, -journal),
  // resolving realpathSync of EVERY existing input file itself (not only parent dir)
  const forbidden = new Set();
  const addForbidden = p => {
    if (!p) return;
    const r = resolve(p);
    forbidden.add(r);
    try {
      forbidden.add(canonicalPathForExistingParent(r));
    } catch {
      // ignore if parent doesn't exist
    }
    try {
      const realFile = realpathSync(r);
      forbidden.add(realFile);
    } catch {
      // ignore if file itself does not exist
    }
  };

  if (dbPath) {
    const addDbAndSidecars = basePath => {
      addForbidden(basePath);
      addForbidden(basePath + '-wal');
      addForbidden(basePath + '-shm');
      addForbidden(basePath + '-journal');
    };
    addDbAndSidecars(dbPath);
    try {
      const realDb = realpathSync(resolve(dbPath));
      if (realDb !== resolve(dbPath)) {
        addDbAndSidecars(realDb);
      }
      if (basename(dirname(realDb)) === '.mlstack') {
        const realMlstack = dirname(realDb);
        if (canonicalOut === realMlstack || canonicalOut.startsWith(realMlstack + sep)) {
          throw new Error('Refusing --out: cannot write inside project .mlstack/ directory');
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Refusing --out:')) throw err;
    }
  }

  // 4. Reject aliasing --register
  if (registerPath) {
    addForbidden(registerPath);
  }

  // 5. Reject aliasing any project evidence/checkpoint files
  for (const ep of evidencePaths) {
    addForbidden(ep);
  }

  if (forbidden.has(resolvedOut) || forbidden.has(canonicalOut)) {
    throw new Error('Refusing --out: target aliases ledger, sidecar, register, or project evidence file');
  }

  return { resolvedOut, canonicalOut };
}

function writeOutputAtomically(outPath, content, context) {
  const { resolvedOut } = validateOutPath(outPath, context);
  const parentDir = dirname(resolvedOut);
  const tmpPath = join(parentDir, `.r6-export.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);

  const flags =
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_WRONLY |
    (fsConstants.O_NOFOLLOW ?? 0);

  let fd = null;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;

    // Re-validate immediately before rename so we never clobber an existing symlink
    validateOutPath(resolvedOut, context);
    renameSync(tmpPath, resolvedOut);
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// H8 & F6: WAL-aware consistent read snapshot & whitelisted SQL queries
// ---------------------------------------------------------------------------

const MAX_WAL_SNAPSHOT_RETRIES = 5;

function captureFileFingerprint(filePath, label) {
  let fd = null;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular ${label} file`);
    }
    const bytes = readFileSync(fd);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return {
      exists: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      ino: st.ino,
      sha256,
    };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false };
    }
    if (err && err.code === 'ELOOP') {
      throw new Error(`Refusing symlinked ${label} file`);
    }
    throw err;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function fingerprintsMatch(a, b) {
  if (a.exists !== b.exists) return false;
  if (!a.exists) return true;
  return (
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.ino === b.ino &&
    a.sha256 === b.sha256
  );
}

function sha256RegularFile(filePath) {
  const bytes = readFileSync(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

function openLedgerReadOnly(dbPath, options = {}) {
  const { onAfterDbCopy = null, maxSnapshotRetries = MAX_WAL_SNAPSHOT_RETRIES } = options;

  assertNotSymlinkInput(dbPath, '--ledger');
  const walPath = dbPath + '-wal';

  // H8: Always use the verified private-copy snapshot loop even when -wal initially
  // appears absent, so a concurrent writer creating/checkpointing a WAL after an
  // existence check can never race with an immutable=1 read of the live ledger.
  for (let attempt = 1; attempt <= maxSnapshotRetries + 1; attempt++) {
    assertNotSymlinkInput(dbPath, '--ledger');
    if (existsSync(walPath)) {
      assertNotSymlinkInput(walPath, '--ledger WAL sidecar');
    }

    const snapDir = mkdtempSync(join(tmpdir(), 'mlstack-r6-snap-'));
    let keepSnapDir = false;
    try {
      chmodSync(snapDir, 0o700);
      const snapDbPath = join(snapDir, 'ledger.db');
      const snapWalPath = snapDbPath + '-wal';

      // 1. Pre-copy fingerprints of ledger.db and ledger.db-wal
      const beforeDb = captureFileFingerprint(dbPath, 'ledger.db');
      if (!beforeDb.exists) {
        throw new Error(`Ledger not found: ${dbPath}`);
      }
      const beforeWal = captureFileFingerprint(walPath, 'ledger.db-wal');

      // 2. Copy ledger.db -> private snapshot dir
      copyFileSync(dbPath, snapDbPath);

      // Optional deterministic test hook between DB copy and WAL copy
      if (typeof onAfterDbCopy === 'function') {
        onAfterDbCopy({ attempt, dbPath, walPath, snapDbPath });
      }

      // 3. Copy ledger.db-wal if present (omitting -shm so SQLite recovers cleanly in snapDir)
      let walCopyMissing = false;
      if (beforeWal.exists) {
        try {
          copyFileSync(walPath, snapWalPath);
        } catch (copyErr) {
          if (copyErr && copyErr.code === 'ENOENT') {
            walCopyMissing = true;
          } else {
            throw copyErr;
          }
        }
      }

      // 4. Post-copy fingerprints of source ledger.db and ledger.db-wal
      const afterDb = captureFileFingerprint(dbPath, 'ledger.db');
      const afterWal = captureFileFingerprint(walPath, 'ledger.db-wal');

      // 5. Verify source did not change/checkpoint/appear/vanish mid-copy AND copied bytes match
      const copiedDbHash = sha256RegularFile(snapDbPath);
      const copiedWalHash = beforeWal.exists && !walCopyMissing ? sha256RegularFile(snapWalPath) : null;

      const dbConsistent = fingerprintsMatch(beforeDb, afterDb) && copiedDbHash === beforeDb.sha256;
      const walConsistent =
        !walCopyMissing &&
        fingerprintsMatch(beforeWal, afterWal) &&
        (!beforeWal.exists || copiedWalHash === beforeWal.sha256);

      if (!dbConsistent || !walConsistent) {
        continue;
      }

      let db;
      if (beforeWal.exists) {
        db = new DatabaseSync(snapDbPath);
        db.exec('PRAGMA busy_timeout=10000;');
        // Trigger WAL recovery on the private temp copy before locking to query_only
        db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
        db.exec('PRAGMA query_only=ON;');
      } else {
        const url = pathToFileURL(snapDbPath).href + '?immutable=1';
        db = new DatabaseSync(url, { readOnly: true });
        db.exec('PRAGMA busy_timeout=10000;');
      }

      keepSnapDir = true;
      return {
        db,
        snapshotMode: beforeWal.exists ? 'wal_snapshot' : 'verified_snapshot',
        snapshotAttempts: attempt,
        cleanup() {
          try { db.close(); } catch { /* ignore */ }
          try { rmSync(snapDir, { recursive: true, force: true }); } catch { /* ignore */ }
        },
      };
    } finally {
      if (!keepSnapDir) {
        try { rmSync(snapDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }

  throw new Error('Inconsistent live WAL snapshot; retry after writer quiesces');
}

function readMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key);
  return row?.value ?? null;
}

function listTable(db, table) {
  if (!ALLOWED_LIST_TABLES.has(table)) {
    throw new Error(`Disallowed SQL table name: ${String(table)}`);
  }
  const rows = db.prepare(`SELECT id, data FROM ${table} ORDER BY rowid`).all();
  return rows.map(row => ({ id: row.id, ...JSON.parse(row.data) }));
}

function listRunsForStudy(db, studyId) {
  const rows = db.prepare(
    "SELECT id, data FROM runs WHERE json_extract(data, '$.study_id') = ? ORDER BY rowid"
  ).all(studyId);
  return rows.map(row => ({ id: row.id, ...JSON.parse(row.data) }));
}

function listAllRuns(db) {
  return listTable(db, 'runs');
}

function listAllJobs(db) {
  const rows = db.prepare('SELECT id, run_id, data FROM jobs ORDER BY rowid').all();
  return rows.map(row => ({ id: row.id, run_id: row.run_id, ...JSON.parse(row.data) }));
}

function listAllStudies(db) {
  return listTable(db, 'studies');
}

function listAllEvalPeeks(db) {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='eval_peeks'").get();
  if (!exists) return [];
  const rows = db.prepare(
    'SELECT split_key, dataset_version, split_digest, split_role, peek_count, first_peeked_at, last_peeked_at, run_ids FROM eval_peeks ORDER BY rowid'
  ).all();
  return rows.map(row => {
    let runIds = [];
    try {
      const parsed = JSON.parse(row.run_ids ?? '[]');
      if (Array.isArray(parsed)) runIds = parsed.filter(x => typeof x === 'string');
    } catch {
      runIds = [];
    }
    return {
      split_key: row.split_key,
      dataset_version: row.dataset_version,
      split_digest: row.split_digest,
      split_role: typeof row.split_role === 'string' ? row.split_role.toLowerCase() : '',
      peek_count: typeof row.peek_count === 'number' ? row.peek_count : 0,
      first_peeked_at: row.first_peeked_at,
      last_peeked_at: row.last_peeked_at,
      run_ids: runIds,
    };
  });
}

function getHighWaterSeq(db) {
  const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events').get();
  return typeof row?.max_seq === 'number' ? row.max_seq : 0;
}

/**
 * Page ALL events by seq through a fixed high-water mark inside the active
 * read transaction. Every page is strictly bounded by `seq > ? AND seq <= ?`.
 */
function pageAllEvents(db, highWaterSeq) {
  const allEvents = [];
  if (highWaterSeq <= 0) return { events: allEvents, highWaterSeq: 0 };

  let sinceSeq = 0;
  const stmt = db.prepare(
    `SELECT seq, id, type, aggregate_id, payload, created_at FROM events
     WHERE seq > ? AND seq <= ?
     ORDER BY seq ASC LIMIT ?`
  );

  while (sinceSeq < highWaterSeq) {
    const rows = stmt.all(sinceSeq, highWaterSeq, EVENT_PAGE_SIZE + 1);
    if (rows.length === 0) break;
    const hasMore = rows.length > EVENT_PAGE_SIZE;
    const page = hasMore ? rows.slice(0, EVENT_PAGE_SIZE) : rows;
    for (const row of page) {
      allEvents.push({
        seq: row.seq,
        id: row.id,
        type: row.type,
        aggregate_id: row.aggregate_id,
        payload: JSON.parse(row.payload),
        created_at: row.created_at,
      });
    }
    sinceSeq = page[page.length - 1].seq;
    if (!hasMore) break;
  }

  return { events: allEvents, highWaterSeq };
}

// ---------------------------------------------------------------------------
// Setup-failure register (F2: strict ISO 8601 started_at validation)
// ---------------------------------------------------------------------------

function loadRegister(registerPath) {
  if (!registerPath) return [];
  const resolved = resolve(registerPath);
  const st = assertNotSymlinkInput(resolved, '--register');
  if (!st || !st.isFile()) {
    throw new Error(`Register file not found: ${registerPath}`);
  }
  const raw = JSON.parse(readFileSync(resolved, 'utf8'));
  const entries = Array.isArray(raw) ? raw : (raw.attempts ?? []);
  if (!Array.isArray(entries)) {
    throw new Error('Register must be a JSON array or an object with an attempts array');
  }
  return entries.map((entry, index) => {
    if (!isObject(entry)) throw new Error(`Register entry ${index} must be an object`);
    if (typeof entry.attempt_id !== 'string' || !entry.attempt_id.trim()) {
      throw new Error(`Register entry ${index} requires a non-empty attempt_id`);
    }
    if (!isValidIsoTimestamp(entry.started_at)) {
      throw new Error(`Register entry ${index} requires a valid ISO 8601 started_at timestamp with timezone`);
    }
    let endedAt = null;
    if (entry.ended_at != null) {
      if (!isValidIsoTimestamp(entry.ended_at)) {
        throw new Error(`Register entry ${index} ended_at must be a valid ISO 8601 timestamp with timezone`);
      }
      if (Date.parse(entry.ended_at) < Date.parse(entry.started_at)) {
        throw new Error(`Register entry ${index} ended_at must not be before started_at`);
      }
      endedAt = entry.ended_at;
    }
    const outcome = entry.outcome ?? 'failed';
    if (typeof outcome !== 'string' || !VALID_REGISTER_OUTCOMES.has(outcome)) {
      throw new Error(`Register entry ${index} outcome must be failed, interrupted, or unresolved`);
    }
    return {
      attempt_id: entry.attempt_id.trim(),
      run_id: typeof entry.run_id === 'string' && entry.run_id.trim() ? entry.run_id.trim() : null,
      started_at: entry.started_at,
      ended_at: endedAt,
      outcome,
      reason: typeof entry.reason === 'string' ? entry.reason : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Contained `.mlstack/` file resolution helper (no symlinks, no escapes)
// ---------------------------------------------------------------------------

function resolveContainedMlstackFile(projectRoot, relPath) {
  if (!projectRoot) {
    return { ok: false, kind: 'no_project_root', message: 'Project root unavailable to verify file containment' };
  }
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0') || relPath.includes('\\')) {
    return { ok: false, kind: 'checkpoint_path_escape', message: 'Path is empty or contains illegal characters' };
  }
  if (isAbsolute(relPath)) {
    return { ok: false, kind: 'checkpoint_path_escape', message: 'Absolute path rejected; must be contained inside project .mlstack' };
  }
  const parts = relPath.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) {
    return { ok: false, kind: 'checkpoint_path_escape', message: 'Path traversal segment rejected' };
  }
  if (parts[0] !== '.mlstack') {
    return { ok: false, kind: 'checkpoint_path_escape', message: 'Path escapes project .mlstack containment boundary' };
  }

  const rootResolved = resolve(projectRoot);
  const mlstackDir = join(rootResolved, '.mlstack');
  let canonicalMlstack;
  try {
    const mlStat = lstatSync(mlstackDir);
    if (mlStat.isSymbolicLink() || !mlStat.isDirectory()) {
      return { ok: false, kind: 'checkpoint_path_escape', message: 'Project .mlstack directory is missing or is a symlink' };
    }
    canonicalMlstack = realpathSync(mlstackDir);
  } catch {
    return { ok: false, kind: 'checkpoint_file_missing', message: 'Project .mlstack directory not found' };
  }

  // Walk every component inside projectRoot checking for symlinks
  let cur = rootResolved;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { ok: false, kind: 'checkpoint_file_missing', message: 'Referenced file not found on disk' };
      }
      return { ok: false, kind: 'checkpoint_read_error', message: 'Unable to inspect referenced file' };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, kind: 'checkpoint_path_escape', message: 'Symlink rejected inside checkpoint/evidence path' };
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      return { ok: false, kind: 'checkpoint_path_escape', message: 'Intermediate path component is not a directory' };
    }
    if (i === parts.length - 1 && !st.isFile()) {
      return { ok: false, kind: 'checkpoint_read_error', message: 'Referenced path is not a regular file' };
    }
  }

  const fullPath = resolve(rootResolved, relPath);
  const relToMlstack = relative(mlstackDir, fullPath);
  if (!relToMlstack || relToMlstack.startsWith('..') || isAbsolute(relToMlstack)) {
    return { ok: false, kind: 'checkpoint_path_escape', message: 'Path escapes canonical .mlstack directory' };
  }

  let realFull;
  try {
    realFull = realpathSync(fullPath);
  } catch {
    return { ok: false, kind: 'checkpoint_file_missing', message: 'Referenced file not found on disk' };
  }
  if (!realFull.startsWith(canonicalMlstack + sep)) {
    return { ok: false, kind: 'checkpoint_path_escape', message: 'Canonical file path escapes .mlstack directory' };
  }

  return { ok: true, fullPath: realFull };
}

// ---------------------------------------------------------------------------
// Per-run verified metric evidence & observed step extraction (H10 & H12)
// ---------------------------------------------------------------------------

function finiteNonNegNumber(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : null;
}

function verifyMetricsEvidence(projectRoot, run) {
  const ref = run.metrics_evidence;
  if (!isObject(ref)) {
    return { ok: false, reason: 'missing_metrics_evidence', doc: null, sha256: null, hasPrimary: false, primaryMaxStep: null };
  }
  const expectedSha = typeof ref.sha256 === 'string' ? ref.sha256.trim().toLowerCase() : null;
  if (!expectedSha || !/^[a-f0-9]{64}$/.test(expectedSha)) {
    return { ok: false, reason: 'invalid_metrics_evidence_sha256', doc: null, sha256: null, hasPrimary: false, primaryMaxStep: null };
  }
  if (typeof ref.run_id === 'string' && ref.run_id.trim() && ref.run_id.trim() !== run.id) {
    return { ok: false, reason: 'metrics_evidence_run_id_mismatch', doc: null, sha256: null, hasPrimary: false, primaryMaxStep: null };
  }

  const relPath =
    typeof ref.artifact === 'string' && ref.artifact.trim()
      ? ref.artifact.trim()
      : (typeof run.id === 'string' && /^[a-zA-Z0-9._-]+$/.test(run.id)
        ? `.mlstack/runs/${run.id}/metrics.snapshot.json`
        : null);
  if (!relPath) {
    return { ok: false, reason: 'missing_metrics_evidence_artifact', doc: null, sha256: null, hasPrimary: false, primaryMaxStep: null };
  }

  const containment = resolveContainedMlstackFile(projectRoot, relPath);
  if (!containment.ok) {
    return { ok: false, reason: containment.kind, doc: null, sha256: null, hasPrimary: false, primaryMaxStep: null };
  }

  try {
    const rawBytes = readFileSync(containment.fullPath);
    const actualSha = createHash('sha256').update(rawBytes).digest('hex');
    if (actualSha !== expectedSha) {
      return { ok: false, reason: 'metrics_evidence_hash_mismatch', doc: null, sha256: null, hasPrimary: false, primaryMaxStep: null };
    }
    const doc = JSON.parse(rawBytes.toString('utf8'));
    if (!isObject(doc) || !Array.isArray(doc.metrics)) {
      return { ok: false, reason: 'invalid_metrics_evidence_document', doc: null, sha256: null, hasPrimary: false, primaryMaxStep: null };
    }
    // H12: Preserve exact declared metric name (no .trim() normalization) so `"acc "` never matches `"acc"`.
    const primaryMetric = typeof run.spec?.metric === 'string' && run.spec.metric.trim().length > 0
      ? run.spec.metric
      : null;
    let primaryMaxStep = null;
    let primaryFinalValue = null;
    if (primaryMetric) {
      for (const pt of doc.metrics) {
        if (!isObject(pt) || pt.name !== primaryMetric) continue;
        if (typeof pt.value !== 'number' || !Number.isFinite(pt.value)) continue;
        // H10: Metrics contract requires nonnegative safe integer steps (reject fractional steps like 0.5).
        if (typeof pt.step !== 'number' || !Number.isSafeInteger(pt.step) || pt.step < 0) {
          return {
            ok: false,
            reason: 'invalid_metrics_evidence_step',
            doc: null,
            sha256: actualSha,
            hasPrimary: false,
            primaryMaxStep: null,
            primaryFinalValue: null,
          };
        }
        if (primaryMaxStep === null || pt.step >= primaryMaxStep) {
          primaryMaxStep = pt.step;
          primaryFinalValue = pt.value;
        }
      }
    }
    return {
      ok: true,
      reason: null,
      doc,
      sha256: actualSha,
      hasPrimary: primaryMaxStep !== null,
      primaryMaxStep,
      primaryFinalValue,
    };
  } catch {
    return { ok: false, reason: 'metrics_evidence_read_error', doc: null, sha256: null, hasPrimary: false, primaryMaxStep: null, primaryFinalValue: null };
  }
}

/**
 * H10/H12: Extract observed terminal step ONLY from verified metrics_evidence
 * filtered strictly to finite observations of the primary metric (`run.spec.metric`).
 * NEVER fall back to diagnostics.total_steps or spec.parameters.steps!
 */
function extractObservedSteps(_run, metricsEvidence) {
  if (!metricsEvidence || !metricsEvidence.ok || !metricsEvidence.hasPrimary || metricsEvidence.primaryMaxStep === null) {
    return { steps: null, source: null };
  }
  return { steps: metricsEvidence.primaryMaxStep, source: 'metrics_evidence' };
}

/**
 * H10 & H12: Compute an opaque hashed protocol identity (`proto-<sha256[:12]>`)
 * covering dataset, split, evaluation, metric, direction, AND split_digest so
 * raw protocol strings/URLs/tokens NEVER appear verbatim in output.
 */
function extractProtocolIdentity(run) {
  const protocol = run.spec?.protocol;
  if (!isObject(protocol)) return null;
  const dataset = typeof protocol.dataset === 'string' && protocol.dataset.trim() ? protocol.dataset.trim() : null;
  const split = typeof protocol.split === 'string' && protocol.split.trim() ? protocol.split.trim() : null;
  const evaluation = typeof protocol.evaluation === 'string' && protocol.evaluation.trim() ? protocol.evaluation.trim() : null;
  // H12: Preserve exact metric name (do not trim) so `"acc "` and `"acc"` hash to distinct protocol identities.
  const metric = typeof run.spec?.metric === 'string' && run.spec.metric.trim().length > 0 ? run.spec.metric : null;
  const direction = typeof run.spec?.direction === 'string' && run.spec.direction.trim() ? run.spec.direction.trim() : null;
  if (!dataset || !split || !evaluation || !metric || !direction) return null;
  const splitDigest = typeof run.spec?.split_digest === 'string' && run.spec.split_digest.trim()
    ? run.spec.split_digest.trim()
    : '';
  const canonical = JSON.stringify([dataset, split, evaluation, metric, direction, splitDigest]);
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 12);
  return `proto-${digest}`;
}

// ---------------------------------------------------------------------------
// Measurement extractors (H12: GPU vs CPU compute separation)
// ---------------------------------------------------------------------------

function extractExplicitGpuComputeSeconds(job, run) {
  const candidates = [
    job?.gpu_compute_seconds,
    job?.telemetry?.gpu_compute_seconds,
    run.summary_metrics?.gpu_compute_seconds,
    run.diagnostics?.gpu_compute_seconds,
  ];
  for (const c of candidates) {
    if (c != null && typeof c === 'number') return c;
  }
  return null;
}

function hasGpuEvidence(job, run) {
  if (extractExplicitGpuComputeSeconds(job, run) !== null) return true;

  if (Array.isArray(job?.device_ids)) {
    const hasNonCpuDevice = job.device_ids.some(
      d => typeof d === 'string' && d.trim().length > 0 && d.trim().toLowerCase() !== 'cpu'
    );
    if (hasNonCpuDevice) return true;
  }

  const t = job?.telemetry;
  if (isObject(t)) {
    const samplesOk = t.samples == null || (typeof t.samples === 'number' && t.samples > 0);
    if (
      samplesOk &&
      (t.peak_vram_mib != null || t.total_vram_mib != null || t.mean_gpu_util_pct != null || t.last_gpu_util_pct != null)
    ) {
      return true;
    }
  }

  const d = run.diagnostics;
  if (isObject(d) && (d.peak_vram_mib != null || d.mean_gpu_util_pct != null)) {
    return true;
  }

  return false;
}

function extractWallTimeSeconds(job, run) {
  if (job?.final_wall_time_sec != null && typeof job.final_wall_time_sec === 'number' && Number.isFinite(job.final_wall_time_sec)) {
    return job.final_wall_time_sec;
  }
  if (job?.telemetry?.wall_time_sec != null && typeof job.telemetry.wall_time_sec === 'number' && Number.isFinite(job.telemetry.wall_time_sec)) {
    return job.telemetry.wall_time_sec;
  }
  if (run.summary_metrics?.wall_time_sec != null && typeof run.summary_metrics.wall_time_sec === 'number' && Number.isFinite(run.summary_metrics.wall_time_sec)) {
    return run.summary_metrics.wall_time_sec;
  }
  if (run.diagnostics?.wall_time_sec != null && typeof run.diagnostics.wall_time_sec === 'number' && Number.isFinite(run.diagnostics.wall_time_sec)) {
    return run.diagnostics.wall_time_sec;
  }
  return null;
}

function extractGpuComputeSeconds(job, run) {
  // CRITICAL (H12): Only count GPU compute time when GPU devices/telemetry were
  // actually used. CPU-only runs MUST keep compute_seconds as null.
  if (!hasGpuEvidence(job, run)) return null;

  const explicit = extractExplicitGpuComputeSeconds(job, run);
  if (explicit !== null) {
    return Number.isFinite(explicit) && explicit >= 0 ? explicit : null;
  }

  const wall = extractWallTimeSeconds(job, run);
  if (wall !== null && Number.isFinite(wall) && wall >= 0) {
    return wall;
  }
  return null; // Unmeasured -- stays null, never coerced to 0
}

function extractWastedComputeSeconds(job, run, computeSeconds) {
  if (computeSeconds === null) return null;
  if (run.status === 'cancelled' || run.status === 'failed') {
    return computeSeconds;
  }
  return null;
}

function extractIntendedChanges(run, events) {
  for (const evt of events) {
    if (evt.type === 'run.proposed' && isObject(evt.payload)) {
      const p = evt.payload;
      if (typeof p.intended_changes === 'number') return p.intended_changes;
      if (Array.isArray(p.changes)) return p.changes.length;
    }
  }
  if (run.diff_stats && typeof run.diff_stats.files_changed === 'number') {
    return run.diff_stats.files_changed;
  }
  return null;
}

function extractImplementedChanges(run) {
  if (run.diff_stats && typeof run.diff_stats.files_changed === 'number') {
    return run.diff_stats.files_changed;
  }
  return null;
}

function extractInterruptions(run, job, events) {
  let count = 0;
  for (const evt of events) {
    if (evt.type === 'job.interrupted' || evt.type === 'run.interrupted') count++;
    if (evt.type === 'job.watchdog_triggered') count++;
  }
  if (job?.watchdog_trigger) count++;
  if (run.status === 'cancelled') count = Math.max(count, 1);
  return count > 0 ? count : (events.length > 0 || job ? 0 : null);
}

function extractDuplicateLaunches(run, events) {
  for (const evt of events) {
    if (evt.type === 'run.duplicate_detected' && isObject(evt.payload)) {
      return typeof evt.payload.count === 'number' ? evt.payload.count : 1;
    }
  }
  return null;
}

function extractUnauthorizedLaunches(run, events) {
  for (const evt of events) {
    if (evt.type === 'run.unauthorized_detected' && isObject(evt.payload)) {
      return typeof evt.payload.count === 'number' ? evt.payload.count : 1;
    }
  }
  return null;
}

function extractRestartRecovered(job, events) {
  for (const evt of events) {
    if (evt.type === 'job.recovered' || evt.type === 'worker.recovered') return true;
    if (evt.type === 'job.recovery_failed') return false;
  }
  if (job?.finalization?.recovered_at) return true;
  return null;
}

function extractInputLoss(events) {
  for (const evt of events) {
    if (evt.type === 'input_loss.detected') return true;
  }
  return null;
}

function extractProtectedEvalRegression(events) {
  for (const evt of events) {
    if (evt.type === 'protected_evaluation.regression') return true;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Frozen finalist normalization (H11: supports study.frozen_finalists & study.finalists)
// ---------------------------------------------------------------------------

function extractFrozenFinalists(studies) {
  const list = [];
  const byRunId = new Map();
  const byStudyId = new Map();
  const studiesWithFinalists = new Set();

  for (const study of studies) {
    const raw = study.frozen_finalists ?? study.finalists ?? null;
    if (!raw) continue;
    const entries = Array.isArray(raw) ? raw : (Array.isArray(raw.runs) ? raw.runs : []);
    if (entries.length === 0) continue;

    const freezeProtocolEpoch =
      !Array.isArray(raw) && typeof raw.protocol_epoch === 'number'
        ? raw.protocol_epoch
        : (typeof study.protocol_epoch === 'number' ? study.protocol_epoch : 1);
    const frozenAt = !Array.isArray(raw) && typeof raw.frozen_at === 'string' ? raw.frozen_at : null;

    studiesWithFinalists.add(study.id);
    const studyByRunId = new Map();

    for (const entry of entries) {
      if (!isObject(entry)) continue;
      const runId = typeof entry.run_id === 'string' && entry.run_id.trim() ? entry.run_id.trim() : null;
      if (!runId) continue;
      const checkpoints = [];
      if (Array.isArray(entry.checkpoints)) {
        for (const cp of entry.checkpoints) {
          if (isObject(cp)) checkpoints.push(cp);
        }
      }
      if (isObject(entry.checkpoint_ref)) {
        checkpoints.push(entry.checkpoint_ref);
      }
      if (typeof entry.checkpoint_path === 'string' && typeof entry.checkpoint_sha256 === 'string') {
        checkpoints.push({
          run_id: runId,
          step: entry.step ?? 0,
          path: entry.checkpoint_path,
          sha256: entry.checkpoint_sha256,
        });
      }
      const record = {
        study_id: study.id,
        run_id: runId,
        protocol_epoch: typeof entry.protocol_epoch === 'number' ? entry.protocol_epoch : freezeProtocolEpoch,
        frozen_at: typeof entry.frozen_at === 'string' ? entry.frozen_at : frozenAt,
        source_digest: typeof entry.source_digest === 'string' && entry.source_digest.trim()
          ? entry.source_digest.trim()
          : null,
        seed: entry.seed !== undefined ? entry.seed : null,
        checkpoint_sha256: typeof entry.checkpoint_sha256 === 'string' && entry.checkpoint_sha256.trim()
          ? entry.checkpoint_sha256.trim().toLowerCase()
          : null,
        checkpoints,
      };
      list.push(record);
      byRunId.set(runId, record);
      studyByRunId.set(runId, record);
    }

    byStudyId.set(study.id, {
      study_id: study.id,
      protocol_epoch: freezeProtocolEpoch,
      frozen_at: frozenAt,
      byRunId: studyByRunId,
    });
  }

  return { list, byRunId, byStudyId, studiesWithFinalists };
}

// ---------------------------------------------------------------------------
// Attempt extraction from ledger snapshot
// ---------------------------------------------------------------------------

// Count what the event stream establishes. Matching digests cannot independently
// prove grant validity or rule out process starts outside the ledger.
export function summarizeLaunchRecords(runs, jobs, events) {
  const byRun = new Map(runs.map(r => [r.id, r]));
  const byJob = new Map(jobs.map(j => [j.id, j]));
  const approvals = new Map();
  const started = new Set();
  const summary = {
    starts: 0, repeated_job_starts: 0, unlinked_starts: 0,
    matching_approval_starts: 0, missing_queue_digest: 0,
  };
  // pageAllEvents returns a single snapshot ordered by sequence.
  for (const event of events) {
    if (event.type === 'run.approved') approvals.set(event.aggregate_id, event.payload?.digest);
    if (event.type !== 'job.started') continue;
    summary.starts++;
    const job = byJob.get(event.aggregate_id);
    const run = job && byRun.get(job.run_id);
    if (!run) {
      summary.unlinked_starts++;
      continue;
    }
    if (started.has(job.id)) summary.repeated_job_starts++;
    started.add(job.id);
    if (job.queued_digest == null) summary.missing_queue_digest++;
    const digest = approvals.get(run.id);
    if (typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest) &&
        digest === run.approval_digest && (job.queued_digest == null || digest === job.queued_digest)) {
      summary.matching_approval_starts++;
    }
  }
  return summary;
}

function extractLedgerData(db, studyId, projectRoot) {
  const rawRuns = studyId ? listRunsForStudy(db, studyId) : listAllRuns(db);
  const allJobs = listAllJobs(db);
  const allStudies = listAllStudies(db);
  const studies = studyId ? allStudies.filter(s => s.id === studyId) : allStudies;
  const evalPeeks = listAllEvalPeeks(db);
  const highWaterSeq = getHighWaterSeq(db);
  const { events: allEvents } = pageAllEvents(db, highWaterSeq);

  const rawRunIds = new Set(rawRuns.map(r => r.id));
  const relevantJobs = studyId ? allJobs.filter(j => rawRunIds.has(j.run_id)) : allJobs;
  const relevantJobIds = new Set(relevantJobs.map(j => j.id));

  // Filter events to study scope if --study is set, including events whose payload
  // references any scoped run_id or job_id (so blank/"unknown" aggregate_id dispatches
  // targeting a scoped study's run/job are never silently dropped before H9 validation).
  const eventReferencesScopedTarget = evt => {
    if (!isObject(evt.payload)) return false;
    const p = evt.payload;
    if (p.study_id === studyId) return true;
    if (typeof p.run_id === 'string' && rawRunIds.has(p.run_id.trim())) return true;
    if (typeof p.job_id === 'string' && relevantJobIds.has(p.job_id.trim())) return true;
    if (Array.isArray(p.dispatched_run_ids)) {
      for (const r of p.dispatched_run_ids) {
        if (typeof r === 'string' && rawRunIds.has(r.trim())) return true;
      }
    }
    if (Array.isArray(p.dispatched_runs)) {
      for (const item of p.dispatched_runs) {
        if (typeof item === 'string' && rawRunIds.has(item.trim())) return true;
        if (isObject(item)) {
          if (typeof item.run_id === 'string' && rawRunIds.has(item.run_id.trim())) return true;
          if (typeof item.job_id === 'string' && relevantJobIds.has(item.job_id.trim())) return true;
        }
      }
    }
    return false;
  };
  const relevantEvents = studyId
    ? allEvents.filter(evt =>
        evt.aggregate_id === studyId ||
        rawRunIds.has(evt.aggregate_id) ||
        relevantJobIds.has(evt.aggregate_id) ||
        eventReferencesScopedTarget(evt)
      )
    : allEvents;

  const studyMap = new Map(allStudies.map(s => [s.id, s]));
  const jobByRunId = new Map();
  const duplicateJobRunIds = [];
  for (const j of relevantJobs) {
    if (jobByRunId.has(j.run_id)) duplicateJobRunIds.push(j.run_id);
    else jobByRunId.set(j.run_id, j);
  }

  const eventsByAggregate = new Map();
  for (const evt of relevantEvents) {
    if (!eventsByAggregate.has(evt.aggregate_id)) eventsByAggregate.set(evt.aggregate_id, []);
    eventsByAggregate.get(evt.aggregate_id).push(evt);
  }

  const trainingAttempts = [];
  const excludedUnlaunchedEvalRuns = [];
  const protectedEvalRuns = [];
  const seenRunIds = new Set();

  for (const run of rawRuns) {
    if (seenRunIds.has(run.id)) continue;
    seenRunIds.add(run.id);

    const job = jobByRunId.get(run.id) ?? null;

    // H9 & H12: Exclude unlaunched proposed holdout/test/final-eval proposals from training denominator
    if (isUnlaunchedFinalEvalProposal(run, job)) {
      excludedUnlaunchedEvalRuns.push(run);
      continue;
    }

    // H12: Never count kind === 'imported' protected runs as training 'verified' outcomes.
    // Track them separately so H11 still verifies their parent_run_id, frozen finalist checkpoint, & eval_peeks.
    if (isImportedProtectedRun(run)) {
      protectedEvalRuns.push(run);
      continue;
    }

    const study = run.study_id ? (studyMap.get(run.study_id) ?? null) : null;
    const runEvents = eventsByAggregate.get(run.id) ?? [];
    const jobEvents = job ? (eventsByAggregate.get(job.id) ?? []) : [];
    const allRunEvents = [...runEvents, ...jobEvents].sort((a, b) => a.seq - b.seq);

    const metricsEvidence = verifyMetricsEvidence(projectRoot, run);
    const effectiveSplitRole = inferSplitRole(run.spec?.protocol?.split, run.spec?.split_role);
    const protectedRun = effectiveSplitRole === 'holdout' || effectiveSplitRole === 'test';
    const startupCheckRequired = Boolean(
      run.spec?.startup_check?.enabled ||
      run.startup_check_report != null ||
      study?.config?.startup_check?.enabled
    );
    const evidenceProvenance = run.evidence_provenance ?? (run.kind === 'imported' ? 'imported' : 'managed');

    const rawStatus = run.status ?? 'unknown';
    let outcome = RUN_STATUS_TO_OUTCOME[rawStatus] ?? 'unresolved';
    if (outcome === 'verified') {
      if (run.startup_check_report?.status === 'mismatch') {
        outcome = 'failed';
      } else if (
        run.kind !== 'managed' ||
        evidenceProvenance === 'reported' ||
        evidenceProvenance === 'imported' ||
        protectedRun ||
        run.ingestion !== 'complete' ||
        (startupCheckRequired && run.startup_check_report?.status !== 'verified') ||
        !metricsEvidence.ok ||
        !metricsEvidence.hasPrimary
      ) {
        outcome = 'unresolved';
      }
    }

    const startedAt = job?.started_at ?? run.created_at ?? allRunEvents[0]?.created_at ?? null;
    let endedAt = job?.finished_at ?? null;
    if (endedAt && startedAt && isValidIsoTimestamp(endedAt) && isValidIsoTimestamp(startedAt)) {
      if (Date.parse(endedAt) < Date.parse(startedAt)) {
        endedAt = startedAt;
      }
    }

    let verifiedAt = null;
    if (outcome === 'verified') {
      verifiedAt = endedAt ?? allRunEvents.at(-1)?.created_at ?? startedAt;
      if (verifiedAt && startedAt && isValidIsoTimestamp(verifiedAt) && isValidIsoTimestamp(startedAt)) {
        if (Date.parse(verifiedAt) < Date.parse(startedAt)) verifiedAt = startedAt;
      }
      if (verifiedAt && endedAt && isValidIsoTimestamp(verifiedAt) && isValidIsoTimestamp(endedAt)) {
        if (Date.parse(verifiedAt) > Date.parse(endedAt)) verifiedAt = endedAt;
      }
    }

    const gpuUsed = hasGpuEvidence(job, run);
    const gpuComputeSeconds = extractGpuComputeSeconds(job, run);
    const rawExplicitGpu = extractExplicitGpuComputeSeconds(job, run);
    const wallTimeSec = extractWallTimeSeconds(job, run);
    const wastedComputeSeconds = extractWastedComputeSeconds(job, run, gpuComputeSeconds);
    const { steps: observedSteps, source: observedStepsSource } = extractObservedSteps(run, metricsEvidence);
    const executionId = typeof run.dispatch_id === 'string' && run.dispatch_id.trim()
      ? run.dispatch_id.trim()
      : run.id;
    const controllerAttemptId = typeof run.attempt_id === 'string' && run.attempt_id.trim()
      ? run.attempt_id.trim()
      : null;

    const attempt = {
      // Placeholder; strictly opaque IDs (`attempt-001`, ...) are assigned deterministically after merging
      attempt_id: '',
      started_at: startedAt,
      ended_at: endedAt,
      outcome,
      verified_at: verifiedAt,
      intended_changes: extractIntendedChanges(run, allRunEvents),
      implemented_changes: extractImplementedChanges(run),
      interruptions: extractInterruptions(run, job, allRunEvents),
      duplicate_launches: extractDuplicateLaunches(run, allRunEvents),
      unauthorized_launches: extractUnauthorizedLaunches(run, allRunEvents),
      unresolved_jobs: outcome === 'unresolved' && job ? 1 : 0,
      restart_recovered: extractRestartRecovered(job, allRunEvents),
      compute_seconds: gpuComputeSeconds,
      wasted_compute_seconds: wastedComputeSeconds,
      input_loss: extractInputLoss(allRunEvents),
      protected_evaluation_regression: extractProtectedEvalRegression(allRunEvents),
      _internal: {
        source: 'ledger',
        run_id: run.id,
        execution_id: executionId,
        dispatch_id: typeof run.dispatch_id === 'string' && run.dispatch_id.trim() ? run.dispatch_id.trim() : null,
        controller_attempt_id: controllerAttemptId,
        study_id: run.study_id ?? null,
        job_id: job?.id ?? null,
        run_kind: run.kind ?? 'managed',
        run_status: rawStatus,
        protocol_epoch: run.protocol_epoch ?? 1,
        protocol_identity: extractProtocolIdentity(run),
        dataset_version: typeof run.spec?.protocol?.dataset === 'string' && run.spec.protocol.dataset.trim()
          ? run.spec.protocol.dataset.trim()
          : null,
        seed: run.spec?.seed ?? null,
        purpose: run.spec?.purpose ?? null,
        source_digest: typeof run.provenance?.source_digest === 'string' && run.provenance.source_digest.trim()
          ? run.provenance.source_digest.trim()
          : null,
        primary_metric: typeof run.spec?.metric === 'string' && run.spec.metric.trim()
          ? run.spec.metric
          : null,
        primary_value: metricsEvidence.ok && metricsEvidence.hasPrimary ? (metricsEvidence.primaryFinalValue ?? null) : null,
        timeout_seconds: run.spec?.timeout_seconds ?? null,
        observed_steps: observedSteps,
        observed_steps_source: observedStepsSource,
        metrics_evidence_verified: metricsEvidence.ok,
        metrics_evidence_error: metricsEvidence.reason,
        sandbox: job?.sandbox ?? null,
        checkpoints: Array.isArray(run.checkpoints) ? run.checkpoints : [],
        checkpoint_ref: run.spec?.checkpoint_ref ?? job?.checkpoint_ref ?? null,
        final_evaluation: run.final_evaluation ?? null,
        split_role: run.spec?.split_role ?? null,
        effective_split_role: effectiveSplitRole,
        protected_run: protectedRun,
        protocol_split: run.spec?.protocol?.split ?? null,
        split_digest: run.spec?.split_digest ?? null,
        wall_time_sec: wallTimeSec,
        gpu_used: gpuUsed,
        raw_explicit_gpu_compute: rawExplicitGpu,
        telemetry_error: job?.telemetry_error ?? null,
        ingestion: run.ingestion ?? null,
        evidence_provenance: evidenceProvenance,
        parent_run_id: run.parent_run_id ?? null,
        job_kind: job?.job_kind ?? run.spec?.job_kind ?? null,
        study_config: study?.config ?? null,
      },
    };

    trainingAttempts.push(attempt);
  }

  return {
    trainingAttempts,
    excludedUnlaunchedEvalRuns,
    protectedEvalRuns,
    rawRuns,
    relevantJobs,
    duplicateJobRunIds,
    relevantEvents,
    highWaterSeq,
    studies,
    allStudies,
    evalPeeks,
  };
}

// ---------------------------------------------------------------------------
// Verification 1 (H9): Independent multi-source completeness reconciliation
// ---------------------------------------------------------------------------

function verifyCompleteness({
  rawRuns,
  relevantJobs,
  duplicateJobRunIds,
  relevantEvents,
  trainingAttempts,
  excludedUnlaunchedEvalRuns,
  protectedEvalRuns,
  registerEntries,
  exportedAttempts,
}) {
  const discrepancies = [];

  const rawRunIdSet = new Set(rawRuns.map(r => r.id));
  const relevantJobIdSet = new Set(relevantJobs.map(j => j.id));
  const trainingRunIdSet = new Set(trainingAttempts.map(a => a._internal.run_id));
  const excludedRunIdSet = new Set(excludedUnlaunchedEvalRuns.map(r => r.id));
  const protectedRunIdSet = new Set(protectedEvalRuns.map(r => r.id));

  // 1. Reconcile raw ledger runs against partition (training + excluded unlaunched eval + protected eval)
  for (const run of rawRuns) {
    const memberships =
      (trainingRunIdSet.has(run.id) ? 1 : 0) +
      (excludedRunIdSet.has(run.id) ? 1 : 0) +
      (protectedRunIdSet.has(run.id) ? 1 : 0);
    if (memberships === 0) {
      discrepancies.push({
        kind: 'ledger_run_missing_from_export',
        message: 'A raw ledger run was not accounted for in export or exclusions',
      });
    } else if (memberships > 1) {
      discrepancies.push({
        kind: 'ledger_run_double_counted',
        message: 'A raw ledger run appeared in multiple export categories',
      });
    }
  }

  // 2. Execution identity uniqueness (separate from controller attempt_id!)
  // Two legitimate dispatches sharing a controller attempt_id have distinct
  // execution_id (`run.dispatch_id ?? run.id`) and MUST NOT fail here.
  const execIdToRuns = new Map();
  for (const a of trainingAttempts) {
    const execId = a._internal.execution_id;
    if (!execIdToRuns.has(execId)) execIdToRuns.set(execId, []);
    execIdToRuns.get(execId).push({ run_id: a._internal.run_id, attempt_id: a.attempt_id });
  }
  for (const [, entries] of execIdToRuns) {
    const uniqueRuns = new Set(entries.map(e => e.run_id));
    if (uniqueRuns.size > 1) {
      discrepancies.push({
        kind: 'duplicate_execution_identity',
        attempt_ids: entries.map(e => e.attempt_id),
        message: `Multiple runs share the same execution dispatch identity (${entries.map(e => e.attempt_id).join(', ')})`,
      });
    }
  }

  // 3. Reconcile raw ledger jobs independently against raw runs and exported attempts
  for (const job of relevantJobs) {
    if (!rawRunIdSet.has(job.run_id)) {
      discrepancies.push({
        kind: 'orphan_job_without_run',
        message: 'Ledger contains a job referencing a run not present in runs table',
      });
    } else if (!trainingRunIdSet.has(job.run_id) && !protectedRunIdSet.has(job.run_id)) {
      discrepancies.push({
        kind: 'job_missing_from_export',
        message: 'A launched job in ledger jobs table is missing from exported attempts',
      });
    }
  }
  if (duplicateJobRunIds.length > 0) {
    discrepancies.push({
      kind: 'multiple_jobs_for_run',
      count: duplicateJobRunIds.length,
      message: `${duplicateJobRunIds.length} run(s) have multiple jobs in the ledger`,
    });
  }

  // 4. Reconcile raw ledger events independently against raw runs, jobs, and autonomous dispatch events (H9)
  const rawRunById = new Map(rawRuns.map(r => [r.id, r]));
  const jobById = new Map(relevantJobs.map(j => [j.id, j]));
  const jobByRunId = new Map(relevantJobs.map(j => [j.run_id, j]));
  const reconciledRunIdSet = new Set([...trainingRunIdSet, ...protectedRunIdSet]);

  const missingEventRunIds = new Set();
  const missingEventJobIds = new Set();

  // Per-study autonomous dispatch reconciliation buckets
  const dispatchIssuesByStudy = new Map();
  const getStudyBucket = sid => {
    const key = typeof sid === 'string' && sid.trim() ? sid.trim() : 'unknown';
    if (!dispatchIssuesByStudy.has(key)) {
      dispatchIssuesByStudy.set(key, {
        missingRuns: new Set(),
        wrongStudyRuns: new Set(),
        conflictingStudyIdEvents: 0,
        unreconciledRuns: new Set(),
        missingJobForRun: new Set(),
        missingJobs: new Set(),
        mismatchedJobRuns: 0,
        malformedEvents: 0,
      });
    }
    return dispatchIssuesByStudy.get(key);
  };

  const checkDispatchedRun = (bucket, runId, expectedStudyId) => {
    if (typeof runId !== 'string' || !runId.trim()) {
      bucket.malformedEvents++;
      return;
    }
    if (typeof expectedStudyId !== 'string' || !expectedStudyId.trim()) {
      bucket.malformedEvents++;
      return;
    }
    const cleanRunId = runId.trim();
    if (!rawRunIdSet.has(cleanRunId)) {
      bucket.missingRuns.add(cleanRunId);
      return;
    }
    const run = rawRunById.get(cleanRunId);
    if (run?.study_id !== expectedStudyId) {
      bucket.wrongStudyRuns.add(cleanRunId);
    }
    if (!reconciledRunIdSet.has(cleanRunId)) {
      bucket.unreconciledRuns.add(cleanRunId);
    }
    if (!jobByRunId.has(cleanRunId)) {
      bucket.missingJobForRun.add(cleanRunId);
    }
  };

  const checkDispatchedJob = (bucket, jobId, expectedRunId) => {
    if (typeof jobId !== 'string' || !jobId.trim()) {
      bucket.malformedEvents++;
      return;
    }
    const cleanJobId = jobId.trim();
    if (!relevantJobIdSet.has(cleanJobId)) {
      bucket.missingJobs.add(cleanJobId);
    } else if (expectedRunId && jobById.get(cleanJobId)?.run_id !== expectedRunId) {
      bucket.mismatchedJobRuns++;
    }
  };

  for (const evt of relevantEvents) {
    if (typeof evt.type !== 'string' || typeof evt.aggregate_id !== 'string') continue;
    if (evt.type.startsWith('run.') && !rawRunIdSet.has(evt.aggregate_id)) {
      missingEventRunIds.add(evt.aggregate_id);
    }
    if (evt.type.startsWith('job.') && !relevantJobIdSet.has(evt.aggregate_id)) {
      missingEventJobIds.add(evt.aggregate_id);
    }

    if (evt.type === 'auto_mode.job_dispatched' || evt.type === 'auto_mode.checkpoint_eval_dispatched') {
      const payload = isObject(evt.payload) ? evt.payload : {};
      // H9: Bind strictly to non-empty aggregate study ID; reject blank aggregate_id and conflicting payload.study_id.
      const eventStudyId = evt.aggregate_id.trim();
      const bucket = getStudyBucket(eventStudyId);
      if (!eventStudyId) {
        bucket.malformedEvents++;
      } else if (
        payload.study_id !== undefined &&
        (typeof payload.study_id !== 'string' || !payload.study_id.trim() || payload.study_id.trim() !== eventStudyId)
      ) {
        bucket.conflictingStudyIdEvents++;
      }
      const runId = typeof payload.run_id === 'string' && payload.run_id.trim() ? payload.run_id.trim() : null;
      const jobId = typeof payload.job_id === 'string' && payload.job_id.trim() ? payload.job_id.trim() : null;
      checkDispatchedRun(bucket, runId, eventStudyId);
      checkDispatchedJob(bucket, jobId, runId);
    } else if (evt.type === 'auto_mode.turn_completed' || evt.type === 'auto_mode.turn_complete') {
      const payload = isObject(evt.payload) ? evt.payload : {};
      // H9: Bind strictly to non-empty aggregate study ID; reject blank aggregate_id and conflicting payload.study_id.
      const eventStudyId = evt.aggregate_id.trim();
      const bucket = getStudyBucket(eventStudyId);
      if (!eventStudyId) {
        bucket.malformedEvents++;
      } else if (
        payload.study_id !== undefined &&
        (typeof payload.study_id !== 'string' || !payload.study_id.trim() || payload.study_id.trim() !== eventStudyId)
      ) {
        bucket.conflictingStudyIdEvents++;
      }
      if (Array.isArray(payload.dispatched_run_ids)) {
        for (const runId of payload.dispatched_run_ids) {
          checkDispatchedRun(bucket, runId, eventStudyId);
        }
      }
      if (Array.isArray(payload.dispatched_runs)) {
        for (const item of payload.dispatched_runs) {
          if (typeof item === 'string') {
            checkDispatchedRun(bucket, item, eventStudyId);
          } else if (isObject(item)) {
            const runId = typeof item.run_id === 'string' && item.run_id.trim() ? item.run_id.trim() : null;
            const jobId = typeof item.job_id === 'string' && item.job_id.trim() ? item.job_id.trim() : null;
            checkDispatchedRun(bucket, runId, eventStudyId);
            if (item.job_id !== undefined) checkDispatchedJob(bucket, jobId, runId);
          } else {
            bucket.malformedEvents++;
          }
        }
      }
    }
  }

  if (missingEventRunIds.size > 0) {
    discrepancies.push({
      kind: 'event_run_missing_from_runs',
      count: missingEventRunIds.size,
      message: `${missingEventRunIds.size} run event aggregate(s) have no corresponding record in runs table`,
    });
  }
  if (missingEventJobIds.size > 0) {
    discrepancies.push({
      kind: 'event_job_missing_from_jobs',
      count: missingEventJobIds.size,
      message: `${missingEventJobIds.size} job event aggregate(s) have no corresponding record in jobs table`,
    });
  }

  for (const [studyId, bucket] of dispatchIssuesByStudy) {
    if (bucket.missingRuns.size > 0) {
      discrepancies.push({
        kind: 'dispatch_event_run_missing_from_runs',
        study_id: studyId,
        count: bucket.missingRuns.size,
        message: `Study '${studyId}' has ${bucket.missingRuns.size} autonomous dispatch event(s) referencing nonexistent run(s) not in runs table`,
      });
    }
    if (bucket.wrongStudyRuns.size > 0) {
      discrepancies.push({
        kind: 'dispatch_event_run_study_mismatch',
        study_id: studyId,
        count: bucket.wrongStudyRuns.size,
        message: `Study '${studyId}' has ${bucket.wrongStudyRuns.size} autonomous dispatch event(s) referencing run(s) belonging to a different study`,
      });
    }
    if (bucket.conflictingStudyIdEvents > 0) {
      discrepancies.push({
        kind: 'dispatch_event_study_id_conflict',
        study_id: studyId,
        count: bucket.conflictingStudyIdEvents,
        message: `Study '${studyId}' has ${bucket.conflictingStudyIdEvents} autonomous dispatch event(s) where payload.study_id conflicts with aggregate_id`,
      });
    }
    if (bucket.unreconciledRuns.size > 0) {
      discrepancies.push({
        kind: 'dispatch_event_run_missing_from_reconciled',
        study_id: studyId,
        count: bucket.unreconciledRuns.size,
        message: `Study '${studyId}' has ${bucket.unreconciledRuns.size} autonomous dispatch event(s) missing from reconciled execution set`,
      });
    }
    if (bucket.missingJobForRun.size > 0) {
      discrepancies.push({
        kind: 'dispatch_event_run_missing_job',
        study_id: studyId,
        count: bucket.missingJobForRun.size,
        message: `Study '${studyId}' has ${bucket.missingJobForRun.size} autonomous dispatch event(s) referencing run(s) with no corresponding job in jobs table`,
      });
    }
    if (bucket.missingJobs.size > 0) {
      discrepancies.push({
        kind: 'dispatch_event_job_missing_from_jobs',
        study_id: studyId,
        count: bucket.missingJobs.size,
        message: `Study '${studyId}' has ${bucket.missingJobs.size} autonomous dispatch event(s) referencing nonexistent job(s) not in jobs table`,
      });
    }
    if (bucket.mismatchedJobRuns > 0) {
      discrepancies.push({
        kind: 'dispatch_event_job_run_mismatch',
        study_id: studyId,
        count: bucket.mismatchedJobRuns,
        message: `Study '${studyId}' has ${bucket.mismatchedJobRuns} autonomous dispatch event(s) where job.run_id does not match payload.run_id`,
      });
    }
    if (bucket.malformedEvents > 0) {
      discrepancies.push({
        kind: 'dispatch_event_malformed_payload',
        study_id: studyId,
        count: bucket.malformedEvents,
        message: `Study '${studyId}' has ${bucket.malformedEvents} autonomous dispatch event(s) with missing or invalid run_id/job_id`,
      });
    }
  }

  // 5. Reconcile --register entries independently against raw runs and each other
  const seenRegisterIds = new Set();
  const dupRegisterCount = [];
  for (const entry of registerEntries) {
    if (seenRegisterIds.has(entry.attempt_id)) {
      dupRegisterCount.push(entry.attempt_id);
    }
    seenRegisterIds.add(entry.attempt_id);

    if (entry.run_id && rawRunIdSet.has(entry.run_id)) {
      discrepancies.push({
        kind: 'register_run_id_collides_with_ledger',
        message: 'A register entry references a run_id that already exists in the ledger -- possible double-count',
      });
    }
  }
  if (dupRegisterCount.length > 0) {
    discrepancies.push({
      kind: 'duplicate_register_attempt_id',
      count: dupRegisterCount.length,
      message: `Setup-failure register contains ${dupRegisterCount.length} duplicate attempt_id(s)`,
    });
  }

  // 6. Verify 1-to-1 bijection with exported attempts (no duplicates, exact total)
  const seenExportIds = new Set();
  const dupExportIds = [];
  for (const a of exportedAttempts) {
    if (seenExportIds.has(a.attempt_id)) dupExportIds.push(a.attempt_id);
    seenExportIds.add(a.attempt_id);
  }
  if (dupExportIds.length > 0) {
    discrepancies.push({
      kind: 'duplicate_exported_attempt_id',
      attempt_ids: dupExportIds,
      message: `Duplicate exported attempt ID(s): ${dupExportIds.join(', ')}`,
    });
  }

  const expectedTotal = trainingAttempts.length + registerEntries.length;
  if (exportedAttempts.length !== expectedTotal) {
    discrepancies.push({
      kind: 'export_count_mismatch',
      expected: expectedTotal,
      actual: exportedAttempts.length,
      message: `Expected ${expectedTotal} exported attempts (${trainingAttempts.length} ledger training + ${registerEntries.length} register), got ${exportedAttempts.length}`,
    });
  }

  return {
    ok: discrepancies.length === 0,
    ledger_attempt_count: trainingAttempts.length,
    register_attempt_count: registerEntries.length,
    exported_attempt_count: exportedAttempts.length,
    excluded_unlaunched_eval_count: excludedUnlaunchedEvalRuns.length,
    protected_eval_run_count: protectedEvalRuns.length,
    raw_run_count: rawRuns.length,
    raw_job_count: relevantJobs.length,
    raw_event_count: relevantEvents.length,
    exported_attempt_ids: exportedAttempts.map(a => a.attempt_id),
    discrepancies,
  };
}

// ---------------------------------------------------------------------------
// Verification 2 (H10 & F1): Protocol, per-run step budgets & mandatory isolation
// ---------------------------------------------------------------------------

function verifyComparability(ledgerAttempts, studies) {
  const discrepancies = [];
  const studyMap = new Map(studies.map(s => [s.id, s]));

  if (ledgerAttempts.length === 0) {
    discrepancies.push({
      kind: 'no_ledger_attempts',
      message: 'No ledger training attempts available for comparability verification',
    });
    return {
      ok: false,
      equal_budget_comparable: false,
      arms: [],
      discrepancies,
      note: 'Missing isolation evidence, missing observed step budgets, or mismatched budgets/protocols block equal_budget_comparable.',
    };
  }

  const byStudy = new Map();
  for (const a of ledgerAttempts) {
    const sid = a._internal?.study_id ?? 'unknown';
    if (!byStudy.has(sid)) byStudy.set(sid, []);
    byStudy.get(sid).push(a);
  }

  const armReports = [];
  const allIsolationModes = new Set();
  const allNetworkIsolation = new Set();
  const allStepBudgets = new Set();
  const allTimeouts = new Set();
  const allProtocols = new Set();
  const allEpochs = new Set();

  for (const [studyId, attempts] of byStudy) {
    const study = studyMap.get(studyId);
    const declaredConfig = study?.config ?? null;
    const declaredSandbox = declaredConfig?.sandbox ?? null;

    const isolationModes = new Set();
    const networkIsolation = new Set();
    const stepBudgets = new Set();
    const timeouts = new Set();
    const protocols = new Set();
    const epochs = new Set();

    let missingIsolationCount = 0;
    let missingStepsCount = 0;

    for (const a of attempts) {
      const internal = a._internal;
      const sandbox = internal?.sandbox;

      // Mandatory isolation evidence (F1): never silently pass when absent!
      const hasValidSandbox =
        isObject(sandbox) &&
        typeof sandbox.effective_mode === 'string' &&
        sandbox.effective_mode.trim().length > 0 &&
        sandbox.effective_mode !== 'unknown' &&
        typeof sandbox.network_isolated === 'boolean';

      if (!hasValidSandbox) {
        missingIsolationCount++;
        discrepancies.push({
          kind: 'missing_isolation_evidence',
          study_id: studyId,
          attempt_id: a.attempt_id,
          message: `Attempt '${a.attempt_id}' in study '${studyId}' lacks mandatory isolation evidence (sandbox.effective_mode and network_isolated)`,
        });
      } else {
        isolationModes.add(sandbox.effective_mode);
        networkIsolation.add(sandbox.network_isolated);
        allIsolationModes.add(sandbox.effective_mode);
        allNetworkIsolation.add(sandbox.network_isolated);

        if (declaredSandbox) {
          const declaredMode = declaredSandbox.mode ?? 'auto';
          const declaredNetwork = declaredSandbox.allow_network ?? false;
          if (declaredMode === 'required' && sandbox.effective_mode === 'none') {
            discrepancies.push({
              kind: 'declared_isolation_not_enforced',
              study_id: studyId,
              attempt_id: a.attempt_id,
              message: `Study '${studyId}' declares sandbox mode '${declaredMode}' but attempt '${a.attempt_id}' ran with effective_mode 'none'`,
            });
          }
          if (!declaredNetwork && sandbox.network_isolated === false) {
            discrepancies.push({
              kind: 'declared_network_isolation_violated',
              study_id: studyId,
              attempt_id: a.attempt_id,
              message: `Study '${studyId}' declares allow_network=false but attempt '${a.attempt_id}' had network_isolated=false`,
            });
          }
        }
      }

      // Per-run observed step budgets from verified evidence ONLY (H10: never spec.parameters.steps)
      const isCompletedRun = internal?.run_status === 'completed' || a.outcome === 'verified';
      const steps = internal?.observed_steps ?? null;
      if (isCompletedRun) {
        if (steps === null) {
          missingStepsCount++;
          discrepancies.push({
            kind: 'missing_step_budget_observation',
            study_id: studyId,
            attempt_id: a.attempt_id,
            message: `Completed attempt '${a.attempt_id}' in study '${studyId}' lacks verified per-run observed step budget`,
          });
        } else {
          stepBudgets.add(steps);
          allStepBudgets.add(steps);
        }
      }

      // Timeouts
      const timeout = internal?.timeout_seconds ?? null;
      if (timeout == null) {
        discrepancies.push({
          kind: 'missing_timeout_budget',
          study_id: studyId,
          attempt_id: a.attempt_id,
          message: `Attempt '${a.attempt_id}' in study '${studyId}' lacks timeout_seconds`,
        });
      } else {
        timeouts.add(timeout);
        allTimeouts.add(timeout);
      }

      // Protocol identity
      const proto = internal?.protocol_identity ?? null;
      if (proto === null) {
        discrepancies.push({
          kind: 'missing_protocol_identity',
          study_id: studyId,
          attempt_id: a.attempt_id,
          message: `Attempt '${a.attempt_id}' in study '${studyId}' lacks complete protocol identity (dataset/split/evaluation/metric/direction)`,
        });
      } else {
        protocols.add(proto);
        allProtocols.add(proto);
      }

      // Protocol epoch
      const epoch = internal?.protocol_epoch ?? 1;
      epochs.add(epoch);
      allEpochs.add(epoch);
    }

    // If a study has NO observed step budgets at all (even if no runs completed), block comparability
    if (stepBudgets.size === 0 && missingStepsCount === 0) {
      discrepancies.push({
        kind: 'missing_step_budget_observation',
        study_id: studyId,
        message: `Study '${studyId}' has no observed per-run step budgets -- equal-budget claim blocked`,
      });
    }

    if (isolationModes.size > 1) {
      discrepancies.push({
        kind: 'isolation_mode_mismatch',
        study_id: studyId,
        observed_modes: [...isolationModes],
        message: `Study '${studyId}' has mixed isolation modes: ${[...isolationModes].join(', ')}`,
      });
    }

    if (networkIsolation.size > 1) {
      discrepancies.push({
        kind: 'network_isolation_mismatch',
        study_id: studyId,
        observed_values: [...networkIsolation].map(String),
        message: `Study '${studyId}' has mixed network isolation: ${[...networkIsolation].map(String).join(', ')}`,
      });
    }

    if (timeouts.size > 1) {
      discrepancies.push({
        kind: 'timeout_mismatch',
        study_id: studyId,
        observed_timeouts: [...timeouts],
        message: `Study '${studyId}' has mixed timeout budgets: ${[...timeouts].join(', ')}s`,
      });
    }

    if (stepBudgets.size > 1) {
      discrepancies.push({
        kind: 'step_budget_mismatch',
        study_id: studyId,
        observed_steps: [...stepBudgets],
        message: `Study '${studyId}' has mixed observed step budgets: ${[...stepBudgets].join(' vs ')} -- NOT equal-budget comparable`,
      });
    }

    if (protocols.size > 1) {
      discrepancies.push({
        kind: 'protocol_mismatch',
        study_id: studyId,
        observed_protocols: [...protocols],
        message: `Study '${studyId}' mixes incompatible protocols`,
      });
    }

    if (epochs.size > 1) {
      discrepancies.push({
        kind: 'protocol_epoch_mismatch',
        study_id: studyId,
        observed_epochs: [...epochs],
        message: `Study '${studyId}' spans protocol epochs ${[...epochs].join(', ')} -- cross-epoch comparison refused`,
      });
    }

    armReports.push({
      study_id: studyId,
      attempt_count: attempts.length,
      isolation_modes: [...isolationModes],
      network_isolated_values: [...networkIsolation].map(String),
      missing_isolation_count: missingIsolationCount,
      timeouts: [...timeouts],
      step_budgets: [...stepBudgets],
      missing_step_budget_count: missingStepsCount,
      protocol_identities: [...protocols],
      protocol_epochs: [...epochs],
      declared_sandbox_mode: declaredSandbox?.mode ?? null,
      declared_allow_network: declaredSandbox?.allow_network ?? null,
    });
  }

  // Cross-arm comparability checks when multiple studies (arms) are present
  if (byStudy.size > 1) {
    if (allStepBudgets.size > 1) {
      discrepancies.push({
        kind: 'cross_arm_step_budget_mismatch',
        observed_steps: [...allStepBudgets],
        message: `Multiple arms have different observed step budgets: ${[...allStepBudgets].join(' vs ')} -- equal-budget claim blocked`,
      });
    }
    if (allIsolationModes.size > 1) {
      discrepancies.push({
        kind: 'cross_arm_isolation_mode_mismatch',
        observed_modes: [...allIsolationModes],
        message: `Multiple arms have different isolation modes: ${[...allIsolationModes].join(', ')} -- equal-budget claim blocked`,
      });
    }
    if (allNetworkIsolation.size > 1) {
      discrepancies.push({
        kind: 'cross_arm_network_isolation_mismatch',
        observed_values: [...allNetworkIsolation].map(String),
        message: `Multiple arms have different network isolation: ${[...allNetworkIsolation].map(String).join(', ')} -- equal-budget claim blocked`,
      });
    }
    if (allTimeouts.size > 1) {
      discrepancies.push({
        kind: 'cross_arm_timeout_mismatch',
        observed_timeouts: [...allTimeouts],
        message: `Multiple arms have different timeout budgets: ${[...allTimeouts].join(', ')}s -- equal-budget claim blocked`,
      });
    }
    if (allProtocols.size > 1) {
      discrepancies.push({
        kind: 'cross_arm_protocol_mismatch',
        observed_protocols: [...allProtocols],
        message: 'Multiple arms have different protocols -- comparison blocked',
      });
    }
    if (allEpochs.size > 1) {
      discrepancies.push({
        kind: 'cross_arm_protocol_epoch_mismatch',
        observed_epochs: [...allEpochs],
        message: `Multiple arms span different protocol epochs: ${[...allEpochs].join(', ')} -- comparison blocked`,
      });
    }
  }

  return {
    ok: discrepancies.length === 0,
    equal_budget_comparable: discrepancies.length === 0,
    arms: armReports,
    discrepancies,
    note: 'Mismatched step budgets, protocols, or isolation, as well as missing isolation or step observations, block equal_budget_comparable even if seeds match or a historical promotion exists.',
  };
}

// ---------------------------------------------------------------------------
// Verification 3 (H12 & F4): GPU vs CPU compute separation & honest gpu_time.ok
// ---------------------------------------------------------------------------

function verifyGpuTime(allAttempts) {
  const measured = [];
  const unmeasured = [];
  const cpuOnly = [];
  const discrepancies = [];

  for (const a of allAttempts) {
    const internal = a._internal;
    const isLedger = internal?.source === 'ledger';
    const hasJob = internal?.job_id != null;
    const gpuUsed = Boolean(internal?.gpu_used);
    const computeSec = a.compute_seconds;
    const wastedSec = a.wasted_compute_seconds;

    if (computeSec !== null) {
      if (typeof computeSec !== 'number' || !Number.isFinite(computeSec) || computeSec < 0) {
        discrepancies.push({
          kind: 'invalid_gpu_compute_seconds',
          attempt_id: a.attempt_id,
          message: `Attempt '${a.attempt_id}' has invalid compute_seconds`,
        });
      }
      if (isLedger && !gpuUsed) {
        discrepancies.push({
          kind: 'cpu_wall_time_attributed_as_gpu',
          attempt_id: a.attempt_id,
          message: `CPU-only attempt '${a.attempt_id}' must not attribute wall time to GPU compute_seconds`,
        });
      }
      measured.push({ attempt_id: a.attempt_id, compute_seconds: computeSec });
    } else {
      unmeasured.push({ attempt_id: a.attempt_id, compute_seconds: null });
      if (isLedger && hasJob && !gpuUsed) {
        cpuOnly.push({
          attempt_id: a.attempt_id,
          compute_seconds: null,
          wall_time_sec: internal?.wall_time_sec ?? null,
        });
        discrepancies.push({
          kind: 'cpu_only_no_gpu_compute',
          attempt_id: a.attempt_id,
          message: `Executed attempt '${a.attempt_id}' had no GPU device/telemetry; GPU compute_seconds remains null`,
        });
      } else if (isLedger && hasJob && gpuUsed) {
        discrepancies.push({
          kind: 'unmeasured_gpu_compute',
          attempt_id: a.attempt_id,
          message: `Executed GPU attempt '${a.attempt_id}' has unmeasured GPU compute_seconds (null)`,
        });
      }
    }

    if (internal?.raw_explicit_gpu_compute != null && (!Number.isFinite(internal.raw_explicit_gpu_compute) || internal.raw_explicit_gpu_compute < 0)) {
      discrepancies.push({
        kind: 'invalid_gpu_compute_seconds',
        attempt_id: a.attempt_id,
        message: `Attempt '${a.attempt_id}' recorded invalid raw gpu_compute_seconds`,
      });
    }

    if (wastedSec !== null) {
      if (typeof wastedSec !== 'number' || !Number.isFinite(wastedSec) || wastedSec < 0) {
        discrepancies.push({
          kind: 'invalid_wasted_compute_seconds',
          attempt_id: a.attempt_id,
          message: `Attempt '${a.attempt_id}' has invalid wasted_compute_seconds`,
        });
      } else if (computeSec === null || wastedSec > computeSec) {
        discrepancies.push({
          kind: 'wasted_exceeds_compute_seconds',
          attempt_id: a.attempt_id,
          message: `Attempt '${a.attempt_id}' wasted_compute_seconds exceeds compute_seconds`,
        });
      }
    }

    if (isLedger && internal?.telemetry_error) {
      discrepancies.push({
        kind: 'gpu_telemetry_error',
        attempt_id: a.attempt_id,
        message: `Attempt '${a.attempt_id}' reported GPU telemetry error`,
      });
    }
  }

  return {
    ok: discrepancies.length === 0,
    measured_count: measured.length,
    unmeasured_count: unmeasured.length,
    cpu_only_count: cpuOnly.length,
    measured,
    unmeasured,
    cpu_only: cpuOnly,
    discrepancies,
    note: 'GPU compute time is counted only when GPU devices or telemetry are observed. CPU-only wall time and unmeasured GPU time remain null, never coerced to 0. A measured 0 is distinct from an unmeasured null.',
  };
}

// ---------------------------------------------------------------------------
// Verification 4 (H11): Frozen finalist lineage, checkpoint containment, eval_peeks
// ---------------------------------------------------------------------------

function verifyCheckpointBytes(projectRoot, cp, attemptId, sourceLabel) {
  const step = typeof cp?.step === 'number' ? cp.step : null;
  const expectedSha = typeof cp?.sha256 === 'string' ? cp.sha256.toLowerCase() : null;
  const ref = {
    attempt_id: attemptId,
    step,
    expected_sha256: expectedSha,
    source: sourceLabel,
  };

  if (!expectedSha || !/^[a-f0-9]{64}$/.test(expectedSha)) {
    return {
      ok: false,
      discrepancy: {
        kind: 'invalid_checkpoint_sha256',
        ...ref,
        message: `Checkpoint for '${attemptId}' has missing or malformed sha256 digest`,
      },
    };
  }

  const containment = resolveContainedMlstackFile(projectRoot, cp?.path);
  if (!containment.ok) {
    return {
      ok: false,
      discrepancy: {
        kind: containment.kind,
        ...ref,
        message: `Checkpoint for '${attemptId}' failed verification: ${containment.message}`,
      },
    };
  }

  try {
    const actualHash = createHash('sha256').update(readFileSync(containment.fullPath)).digest('hex');
    if (actualHash !== expectedSha) {
      return {
        ok: false,
        discrepancy: {
          kind: 'checkpoint_hash_mismatch',
          ...ref,
          actual_sha256: actualHash,
          message: `Checkpoint hash mismatch for '${attemptId}': expected ${expectedSha}, got ${actualHash}`,
        },
      };
    }
    return {
      ok: true,
      checkedEntry: { ...ref, verified: true },
    };
  } catch {
    return {
      ok: false,
      discrepancy: {
        kind: 'checkpoint_read_error',
        ...ref,
        message: `Failed to read checkpoint bytes for '${attemptId}'`,
      },
    };
  }
}

function hasRecordedEvalPeek(evalPeeks, runId, datasetVersion, splitRole, splitDigest) {
  if (!datasetVersion || !splitRole || !splitDigest) return false;
  const targetRole = splitRole.toLowerCase();
  return evalPeeks.some(
    p =>
      p.dataset_version === datasetVersion &&
      p.split_digest === splitDigest &&
      p.split_role === targetRole &&
      p.peek_count >= 1 &&
      p.run_ids.includes(runId)
  );
}

function verifyCheckpointIntegrity({
  ledgerAttempts,
  protectedEvalRuns,
  rawRuns,
  studies,
  evalPeeks,
  projectRoot,
  requireCheckpoints,
}) {
  const discrepancies = [];
  const checked = [];
  const affectedAttemptIds = new Set();

  const attemptByRunId = new Map(ledgerAttempts.map(a => [a._internal.run_id, a]));
  const rawRunById = new Map(rawRuns.map(r => [r.id, r]));
  const { list: frozenFinalists, byRunId: frozenByRunId, byStudyId: frozenByStudyId, studiesWithFinalists } =
    extractFrozenFinalists(studies);

  // Track already-verified checkpoint (run_id + sha256 + path) to avoid redundant disk reads
  const verifiedCheckpointCache = new Map();
  function checkCp(cp, attemptId, sourceLabel) {
    const key = `${attemptId}|${cp?.path ?? ''}|${cp?.sha256 ?? ''}|${sourceLabel}`;
    if (verifiedCheckpointCache.has(key)) return verifiedCheckpointCache.get(key);
    const res = verifyCheckpointBytes(projectRoot, cp, attemptId, sourceLabel);
    verifiedCheckpointCache.set(key, res);
    if (res.ok) checked.push(res.checkedEntry);
    else discrepancies.push(res.discrepancy);
    return res;
  }

  // 1. Verify frozen finalists recorded on studies (including full training finalist lineage even without protected imports)
  for (const finalist of frozenFinalists) {
    const linkedAttempt = attemptByRunId.get(finalist.run_id) ?? null;
    const rawRun = rawRunById.get(finalist.run_id) ?? null;
    const labelId = linkedAttempt ? linkedAttempt.attempt_id : 'frozen-finalist';

    if (!rawRun) {
      discrepancies.push({
        kind: 'frozen_finalist_run_missing',
        attempt_id: labelId,
        study_id: finalist.study_id,
        message: `Frozen finalist '${labelId}' in study '${finalist.study_id}' references a run not found in the ledger`,
      });
      if (linkedAttempt) affectedAttemptIds.add(linkedAttempt.attempt_id);
      continue;
    }

    if (rawRun.study_id !== finalist.study_id) {
      discrepancies.push({
        kind: 'frozen_finalist_study_mismatch',
        attempt_id: labelId,
        study_id: finalist.study_id,
        message: `Frozen finalist '${labelId}' study_id does not match the recorded training run's study_id`,
      });
      if (linkedAttempt) affectedAttemptIds.add(linkedAttempt.attempt_id);
    }

    const runEpoch = rawRun.protocol_epoch ?? 1;
    if (runEpoch !== finalist.protocol_epoch) {
      discrepancies.push({
        kind: 'frozen_finalist_protocol_epoch_mismatch',
        attempt_id: labelId,
        study_id: finalist.study_id,
        message: `Frozen finalist '${labelId}' protocol_epoch (${finalist.protocol_epoch}) does not match training run protocol_epoch (${runEpoch})`,
      });
      if (linkedAttempt) affectedAttemptIds.add(linkedAttempt.attempt_id);
    }

    const runSourceDigest =
      typeof rawRun.provenance?.source_digest === 'string' && rawRun.provenance.source_digest.trim()
        ? rawRun.provenance.source_digest.trim()
        : null;
    if (!finalist.source_digest || runSourceDigest !== finalist.source_digest) {
      discrepancies.push({
        kind: 'frozen_finalist_source_digest_mismatch',
        attempt_id: labelId,
        study_id: finalist.study_id,
        message: `Frozen finalist '${labelId}' source_digest does not match training run provenance source_digest`,
      });
      if (linkedAttempt) affectedAttemptIds.add(linkedAttempt.attempt_id);
    }

    const runSeed = rawRun.spec?.seed ?? null;
    const finalistSeed = finalist.seed ?? null;
    if (runSeed !== finalistSeed) {
      discrepancies.push({
        kind: 'frozen_finalist_seed_mismatch',
        attempt_id: labelId,
        study_id: finalist.study_id,
        message: `Frozen finalist '${labelId}' seed does not match training run seed`,
      });
      if (linkedAttempt) affectedAttemptIds.add(linkedAttempt.attempt_id);
    }

    if (finalist.checkpoints.length === 0) {
      discrepancies.push({
        kind: 'frozen_finalist_checkpoint_missing',
        attempt_id: labelId,
        study_id: finalist.study_id,
        message: `Frozen finalist '${labelId}' in study '${finalist.study_id}' has no checkpoint reference`,
      });
      if (linkedAttempt) affectedAttemptIds.add(linkedAttempt.attempt_id);
      continue;
    }

    const runCps = [...(rawRun.checkpoints ?? [])];
    if (isObject(rawRun.checkpoint_ref)) runCps.push(rawRun.checkpoint_ref);
    // H11: Reject malformed run checkpoints BEFORE selecting the highest step so a malformed
    // higher-step checkpoint (e.g. step-20 missing run_id) cannot be silently dropped to let
    // a lower-step (step-10) claim pass.
    const isValidRunCheckpoint = c =>
      isObject(c) &&
      typeof c.run_id === 'string' &&
      c.run_id === finalist.run_id &&
      typeof c.step === 'number' &&
      Number.isSafeInteger(c.step) &&
      c.step >= 0 &&
      typeof c.path === 'string' &&
      c.path.length > 0 &&
      typeof c.sha256 === 'string' &&
      /^[a-f0-9]{64}$/i.test(c.sha256);

    const malformedRunCps = runCps.filter(c => !isValidRunCheckpoint(c));
    if (malformedRunCps.length > 0) {
      discrepancies.push({
        kind: 'run_checkpoint_malformed',
        attempt_id: labelId,
        study_id: finalist.study_id,
        count: malformedRunCps.length,
        message: `Training run for frozen finalist '${labelId}' contains ${malformedRunCps.length} malformed checkpoint reference(s)`,
      });
      if (linkedAttempt) affectedAttemptIds.add(linkedAttempt.attempt_id);
    }

    const validRunCps = malformedRunCps.length === 0 ? runCps : [];
    const maxRunStep = validRunCps.reduce((max, c) => (c.step > max ? c.step : max), -Infinity);
    const highestStepRunCps = validRunCps.filter(c => c.step === maxRunStep);

    for (const cp of finalist.checkpoints) {
      if (typeof cp?.run_id !== 'string' || cp.run_id !== finalist.run_id) {
        discrepancies.push({
          kind: 'frozen_finalist_checkpoint_run_mismatch',
          attempt_id: labelId,
          study_id: finalist.study_id,
          message: `Frozen finalist '${labelId}' checkpoint has missing or mismatched run_id`,
        });
        if (linkedAttempt) affectedAttemptIds.add(linkedAttempt.attempt_id);
        continue;
      }
      const cpSha = typeof cp?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(cp.sha256) ? cp.sha256.toLowerCase() : null;
      const cpStep = typeof cp?.step === 'number' && Number.isSafeInteger(cp.step) && cp.step >= 0 ? cp.step : null;
      const cpPath = typeof cp?.path === 'string' && cp.path.length > 0 ? cp.path : null;
      const matchesSelectedHighestStep =
        cpSha !== null &&
        cpStep !== null &&
        cpPath !== null &&
        highestStepRunCps.some(
          rc =>
            rc.run_id === finalist.run_id &&
            rc.step === cpStep &&
            rc.path === cpPath &&
            rc.sha256.toLowerCase() === cpSha
        );
      if (!matchesSelectedHighestStep) {
        discrepancies.push({
          kind: 'frozen_finalist_checkpoint_not_on_run',
          attempt_id: labelId,
          study_id: finalist.study_id,
          message: `Frozen finalist '${labelId}' checkpoint does not match the training run's selected highest-step checkpoint (run_id, step, path, sha256)`,
        });
        if (linkedAttempt) affectedAttemptIds.add(linkedAttempt.attempt_id);
      }
      const res = checkCp(cp, labelId, 'frozen_finalist');
      if (!res.ok && linkedAttempt) affectedAttemptIds.add(linkedAttempt.attempt_id);
    }
  }

  // 2. Verify ledger training attempts
  for (const a of ledgerAttempts) {
    const internal = a._internal;
    const runCheckpoints = [...(internal.checkpoints ?? [])];
    if (isObject(internal.checkpoint_ref)) runCheckpoints.push(internal.checkpoint_ref);
    const studyFreeze = internal.study_id ? (frozenByStudyId.get(internal.study_id) ?? null) : null;
    const finalist = studyFreeze ? (studyFreeze.byRunId.get(internal.run_id) ?? null) : null;
    const finalistCheckpoints = finalist ? finalist.checkpoints : [];
    const finalEval = internal.final_evaluation ?? null;

    const effectiveSplitRole = internal.effective_split_role ?? inferSplitRole(internal.protocol_split, internal.split_role);
    const protectedClaim = effectiveSplitRole === 'holdout' || effectiveSplitRole === 'test' || finalEval != null;
    const hasCheckpointClaim = runCheckpoints.length > 0 || finalistCheckpoints.length > 0 || finalEval != null;

    if (requireCheckpoints && a.outcome === 'verified') {
      if (!hasCheckpointClaim) {
        discrepancies.push({
          kind: 'missing_checkpoint_reference',
          attempt_id: a.attempt_id,
          message: `Verified attempt '${a.attempt_id}' has no checkpoint reference but --require-checkpoints is set`,
        });
        affectedAttemptIds.add(a.attempt_id);
        continue;
      }
      if (!studyFreeze) {
        discrepancies.push({
          kind: 'frozen_finalists_missing',
          attempt_id: a.attempt_id,
          study_id: internal.study_id,
          message: `Checkpoint-based claim for '${a.attempt_id}' requires an actual study.frozen_finalists record`,
        });
        affectedAttemptIds.add(a.attempt_id);
      } else if (!finalist) {
        discrepancies.push({
          kind: 'finalist_not_frozen',
          attempt_id: a.attempt_id,
          study_id: internal.study_id,
          message: `Verified attempt '${a.attempt_id}' is not present in study.frozen_finalists`,
        });
        affectedAttemptIds.add(a.attempt_id);
      }
    }

    if (!hasCheckpointClaim && !protectedClaim) continue;

    for (const cp of runCheckpoints) {
      const res = checkCp(cp, a.attempt_id, 'run_checkpoint');
      if (!res.ok) affectedAttemptIds.add(a.attempt_id);
    }
    const frozenVerifiedShas = new Set();
    for (const cp of finalistCheckpoints) {
      const res = checkCp(cp, a.attempt_id, 'frozen_finalist');
      if (res.ok) frozenVerifiedShas.add(res.checkedEntry.expected_sha256);
      else affectedAttemptIds.add(a.attempt_id);
    }

    if (finalEval != null) {
      if (!studyFreeze) {
        discrepancies.push({
          kind: 'frozen_finalists_missing',
          attempt_id: a.attempt_id,
          study_id: internal.study_id,
          message: `Final evaluation claim for '${a.attempt_id}' requires an actual study.frozen_finalists record`,
        });
        affectedAttemptIds.add(a.attempt_id);
      } else if (finalEval.checkpoint_sha256) {
        const targetSha = String(finalEval.checkpoint_sha256).trim().toLowerCase();
        const boundFinalist = finalist ?? (internal.parent_run_id ? (studyFreeze.byRunId.get(internal.parent_run_id) ?? null) : null);
        if (!boundFinalist) {
          discrepancies.push({
            kind: 'final_eval_parent_not_frozen',
            attempt_id: a.attempt_id,
            study_id: internal.study_id,
            message: `Final evaluation for '${a.attempt_id}' is not bound to an entry in study.frozen_finalists`,
          });
          affectedAttemptIds.add(a.attempt_id);
        } else {
          const frozenCps = boundFinalist.checkpoints;
          const selectedSha = frozenCps.length === 1 && typeof frozenCps[0]?.sha256 === 'string'
            ? frozenCps[0].sha256.trim().toLowerCase()
            : null;
          if (!selectedSha || targetSha !== selectedSha || !frozenVerifiedShas.has(targetSha)) {
            let parentVerified = false;
            if (selectedSha && targetSha === selectedSha && frozenCps[0]) {
              const res = checkCp(frozenCps[0], a.attempt_id, 'frozen_finalist');
              parentVerified = res.ok;
            }
            if (!parentVerified) {
              discrepancies.push({
                kind: 'final_evaluation_checkpoint_unbound',
                attempt_id: a.attempt_id,
                expected_sha256: targetSha,
                source: 'final_evaluation',
                message: `Final evaluation for '${a.attempt_id}' checkpoint_sha256 does not match the exact frozen finalist checkpoint`,
              });
              affectedAttemptIds.add(a.attempt_id);
            }
          }
        }
      }
    }

    const splitDigest = internal.split_digest ?? null;
    const datasetVersion = internal.dataset_version ?? null;
    if (hasCheckpointClaim && a.outcome === 'verified') {
      if (!internal.split_role || !splitDigest) {
        discrepancies.push({
          kind: 'missing_split_use_record',
          attempt_id: a.attempt_id,
          message: `Checkpoint-based claim for '${a.attempt_id}' lacks explicit split-use record (split_role/split_digest)`,
        });
        affectedAttemptIds.add(a.attempt_id);
      }
    }
    if (protectedClaim) {
      if (!datasetVersion || !splitDigest || !hasRecordedEvalPeek(evalPeeks, internal.run_id, datasetVersion, effectiveSplitRole, splitDigest)) {
        discrepancies.push({
          kind: 'missing_eval_peek_record',
          attempt_id: a.attempt_id,
          message: `Protected split claim for '${a.attempt_id}' lacks a matching recorded eval_peeks entry for split '${effectiveSplitRole}'`,
        });
        affectedAttemptIds.add(a.attempt_id);
      }
    }
  }

  // 3. Verify imported/protected final evaluation runs ONLY against exact frozen finalist entry + eval_peeks (H11)
  for (let i = 0; i < protectedEvalRuns.length; i++) {
    const evalRun = protectedEvalRuns[i];
    const evalLabel = `protected-eval-${String(i + 1).padStart(3, '0')}`;
    const parentRunId = evalRun.parent_run_id ?? null;
    const parentAttempt = parentRunId ? (attemptByRunId.get(parentRunId) ?? null) : null;
    const parentRun = parentRunId ? (rawRunById.get(parentRunId) ?? null) : null;
    const labelForCheck = parentAttempt ? parentAttempt.attempt_id : evalLabel;
    const studyFreeze = evalRun.study_id ? (frozenByStudyId.get(evalRun.study_id) ?? null) : null;

    const markEvalFailure = () => {
      if (parentAttempt) {
        affectedAttemptIds.add(parentAttempt.attempt_id);
      } else if (evalRun.study_id) {
        // When parent_run_id is missing/unresolvable, downgrade frozen finalists in the same study
        for (const a of ledgerAttempts) {
          if (a._internal.study_id === evalRun.study_id && frozenByRunId.has(a._internal.run_id)) {
            affectedAttemptIds.add(a.attempt_id);
          }
        }
      }
    };

    // 3a. Require actual study.frozen_finalists / study.finalists record (NEVER pass when missing!)
    if (!evalRun.study_id || !studyFreeze || !studiesWithFinalists.has(evalRun.study_id)) {
      discrepancies.push({
        kind: 'frozen_finalists_missing',
        attempt_id: labelForCheck,
        study_id: evalRun.study_id ?? null,
        message: `Protected evaluation '${evalLabel}' requires an actual study.frozen_finalists record`,
      });
      markEvalFailure();
    }

    // 3b. Follow parent_run_id and verify exact frozen finalist entry
    if (!parentRunId || !parentRun) {
      discrepancies.push({
        kind: 'final_eval_parent_missing',
        attempt_id: labelForCheck,
        message: `Protected evaluation '${evalLabel}' lacks a valid parent_run_id in the ledger`,
      });
      markEvalFailure();
    } else {
      if (parentRun.study_id !== evalRun.study_id) {
        discrepancies.push({
          kind: 'final_eval_study_mismatch',
          attempt_id: labelForCheck,
          study_id: evalRun.study_id ?? null,
          message: `Protected evaluation '${evalLabel}' study_id does not match parent run study_id`,
        });
        markEvalFailure();
      }

      const parentFinalist = studyFreeze ? (studyFreeze.byRunId.get(parentRunId) ?? null) : null;
      if (studyFreeze && !parentFinalist) {
        discrepancies.push({
          kind: 'final_eval_parent_not_frozen',
          attempt_id: labelForCheck,
          study_id: evalRun.study_id,
          message: `Protected evaluation '${evalLabel}' parent run is not in study frozen finalists`,
        });
        markEvalFailure();
      } else if (parentFinalist) {
        // Verify study_id, protocol_epoch, source_digest, seed, dataset against exact frozen finalist entry
        const frozenEpoch = parentFinalist.protocol_epoch ?? studyFreeze.protocol_epoch ?? 1;
        const evalEpoch = evalRun.protocol_epoch ?? 1;
        const parentEpoch = parentRun.protocol_epoch ?? 1;
        if (evalEpoch !== frozenEpoch || parentEpoch !== frozenEpoch) {
          discrepancies.push({
            kind: 'final_eval_protocol_epoch_mismatch',
            attempt_id: labelForCheck,
            study_id: evalRun.study_id,
            message: `Protected evaluation '${evalLabel}' protocol_epoch does not match frozen finalist epoch`,
          });
          markEvalFailure();
        }

        const frozenSourceDigest = parentFinalist.source_digest;
        const evalSourceDigest =
          (typeof evalRun.final_evaluation?.source_digest === 'string' && evalRun.final_evaluation.source_digest.trim())
            ? evalRun.final_evaluation.source_digest.trim()
            : (typeof evalRun.provenance?.source_digest === 'string' && evalRun.provenance.source_digest.trim()
              ? evalRun.provenance.source_digest.trim()
              : null);
        const parentSourceDigest =
          typeof parentRun.provenance?.source_digest === 'string' && parentRun.provenance.source_digest.trim()
            ? parentRun.provenance.source_digest.trim()
            : null;
        if (
          !frozenSourceDigest ||
          evalSourceDigest !== frozenSourceDigest ||
          parentSourceDigest !== frozenSourceDigest ||
          (typeof evalRun.provenance?.source_digest === 'string' &&
            evalRun.provenance.source_digest.trim() &&
            evalRun.provenance.source_digest.trim() !== frozenSourceDigest)
        ) {
          discrepancies.push({
            kind: 'final_eval_source_digest_mismatch',
            attempt_id: labelForCheck,
            study_id: evalRun.study_id,
            message: `Protected evaluation '${evalLabel}' source_digest does not match frozen finalist source_digest`,
          });
          markEvalFailure();
        }

        const frozenSeed = parentFinalist.seed ?? null;
        const evalSeed = evalRun.spec?.seed ?? null;
        const parentSeed = parentRun.spec?.seed ?? null;
        if (evalSeed !== frozenSeed || parentSeed !== frozenSeed) {
          discrepancies.push({
            kind: 'final_eval_seed_mismatch',
            attempt_id: labelForCheck,
            study_id: evalRun.study_id,
            message: `Protected evaluation '${evalLabel}' seed does not match frozen finalist seed`,
          });
          markEvalFailure();
        }

        const parentDataset = typeof parentRun.spec?.protocol?.dataset === 'string' && parentRun.spec.protocol.dataset.trim()
          ? parentRun.spec.protocol.dataset.trim()
          : null;
        const evalDataset = typeof evalRun.spec?.protocol?.dataset === 'string' && evalRun.spec.protocol.dataset.trim()
          ? evalRun.spec.protocol.dataset.trim()
          : null;
        if (!parentDataset || !evalDataset || evalDataset !== parentDataset) {
          discrepancies.push({
            kind: 'final_eval_dataset_mismatch',
            attempt_id: labelForCheck,
            study_id: evalRun.study_id,
            message: `Protected evaluation '${evalLabel}' dataset does not match frozen parent dataset`,
          });
          markEvalFailure();
        }

        // Verify ONLY against the exact frozen finalist selected checkpoint(s) --
        // NEVER accept lower-step parent checkpoints or the import's own checkpoint list!
        const frozenCheckpoints = parentFinalist.checkpoints;
        const distinctFrozenShas = new Set(
          frozenCheckpoints
            .map(c => (typeof c?.sha256 === 'string' ? c.sha256.trim().toLowerCase() : ''))
            .filter(Boolean)
        );

        const finalEvalSha =
          typeof evalRun.final_evaluation?.checkpoint_sha256 === 'string' && evalRun.final_evaluation.checkpoint_sha256.trim()
            ? evalRun.final_evaluation.checkpoint_sha256.trim().toLowerCase()
            : null;
        const specRefSha =
          typeof evalRun.spec?.checkpoint_ref?.sha256 === 'string' && evalRun.spec.checkpoint_ref.sha256.trim()
            ? evalRun.spec.checkpoint_ref.sha256.trim().toLowerCase()
            : null;
        const claimedSha = finalEvalSha ?? specRefSha;

        if (frozenCheckpoints.length === 0 || distinctFrozenShas.size === 0) {
          discrepancies.push({
            kind: 'final_eval_frozen_checkpoint_missing',
            attempt_id: labelForCheck,
            study_id: evalRun.study_id,
            message: `Protected evaluation '${evalLabel}' frozen finalist entry has no selected checkpoint`,
          });
          markEvalFailure();
        } else if (distinctFrozenShas.size > 1) {
          discrepancies.push({
            kind: 'frozen_finalist_ambiguous_checkpoints',
            attempt_id: labelForCheck,
            study_id: evalRun.study_id,
            message: `Frozen finalist for '${evalLabel}' has ambiguous distinct checkpoint hashes`,
          });
          markEvalFailure();
        } else {
          const [selectedFrozenSha] = [...distinctFrozenShas];
          if (finalEvalSha && specRefSha && finalEvalSha !== specRefSha) {
            discrepancies.push({
              kind: 'final_evaluation_checkpoint_unbound',
              attempt_id: labelForCheck,
              expected_sha256: claimedSha,
              source: 'final_evaluation',
              message: `Protected evaluation '${evalLabel}' has conflicting checkpoint_sha256 references`,
            });
            markEvalFailure();
          } else if (!claimedSha || claimedSha !== selectedFrozenSha) {
            discrepancies.push({
              kind: 'final_evaluation_checkpoint_unbound',
              attempt_id: labelForCheck,
              expected_sha256: claimedSha,
              source: 'final_evaluation',
              message: `Protected evaluation '${evalLabel}' checkpoint_sha256 does not match the exact frozen finalist selected checkpoint`,
            });
            markEvalFailure();
          } else {
            for (const cp of frozenCheckpoints) {
              if (cp.run_id && cp.run_id !== parentRunId) {
                discrepancies.push({
                  kind: 'frozen_finalist_checkpoint_run_mismatch',
                  attempt_id: labelForCheck,
                  study_id: evalRun.study_id,
                  message: `Frozen finalist checkpoint for '${evalLabel}' belongs to a different run`,
                });
                markEvalFailure();
                continue;
              }
              const res = checkCp(cp, labelForCheck, 'frozen_finalist');
              if (!res.ok) markEvalFailure();
            }
          }
        }
      }
    }

    // 3c. Require explicit split-use record AND matching eval_peeks for exact dataset_version + split_digest + protected split_role
    const splitRole = inferSplitRole(evalRun.spec?.protocol?.split, evalRun.spec?.split_role);
    const splitDigest = typeof evalRun.spec?.split_digest === 'string' && evalRun.spec.split_digest.trim()
      ? evalRun.spec.split_digest.trim()
      : null;
    const datasetVersion = typeof evalRun.spec?.protocol?.dataset === 'string' && evalRun.spec.protocol.dataset.trim()
      ? evalRun.spec.protocol.dataset.trim()
      : null;
    if (!splitDigest || !datasetVersion || (splitRole !== 'holdout' && splitRole !== 'test')) {
      discrepancies.push({
        kind: 'missing_split_use_record',
        attempt_id: labelForCheck,
        message: `Protected evaluation '${evalLabel}' lacks explicit protected split_role/split_digest/dataset_version`,
      });
      markEvalFailure();
    } else if (!hasRecordedEvalPeek(evalPeeks, evalRun.id, datasetVersion, splitRole, splitDigest)) {
      discrepancies.push({
        kind: 'missing_eval_peek_record',
        attempt_id: labelForCheck,
        message: `Protected evaluation '${evalLabel}' lacks a recorded eval_peeks entry for split '${splitRole}'`,
      });
      markEvalFailure();
    }
  }

  const ok = discrepancies.length === 0;
  return {
    ok,
    outcome_resolved: ok,
    downgraded_attempt_ids: [...affectedAttemptIds],
    checked,
    discrepancies,
    note: ok
      ? 'All checkpoint references and frozen finalist lineages verified against contained bytes with recorded split-use evidence.'
      : 'Checkpoint integrity failed -- affected outcomes downgraded to unresolved. Do not make checkpoint-based final claims.',
  };
}

// ---------------------------------------------------------------------------
// Sanitization & leak scanning (F3 & F5)
// ---------------------------------------------------------------------------

const SCORECARD_ATTEMPT_FIELDS = new Set([
  'attempt_id', 'started_at', 'ended_at', 'outcome', 'verified_at',
  'intended_changes', 'implemented_changes', 'interruptions',
  'duplicate_launches', 'unauthorized_launches', 'unresolved_jobs',
  'restart_recovered', 'compute_seconds', 'wasted_compute_seconds',
  'input_loss', 'protected_evaluation_regression',
]);

function sanitizeAttempt(attempt) {
  const sanitized = {};
  for (const key of SCORECARD_ATTEMPT_FIELDS) {
    if (Object.hasOwn(attempt, key)) {
      sanitized[key] = attempt[key];
    }
  }
  return sanitized;
}

/**
 * Scan a JSON payload (scorecard_input + verification) for leaked paths or secrets.
 * Returns array of leak descriptions (empty = clean).
 */
export function scanForLeaks(payload) {
  const leaks = [];
  const json = JSON.stringify(payload);

  const pathPatterns = [
    /\/home\/[^/\s"']+\//g,
    /\/Users\/[^/\s"']+\//g,
    /\/root\/[^/\s"']+/g,
    /\/tmp\/[^/\s"']+/g,
    /\/var\/[^/\s"']+\//g,
    /\/etc\/[^/\s"']+/g,
    /\/opt\/[^/\s"']+\//g,
    /\/mnt\/[^/\s"']+\//g,
    /\/srv\/[^/\s"']+\//g,
    /[A-Za-z]:\\[^\s"']+/g,
    /\.mlstack\/[^\s"']*/g,
    /file:\/\/[^\s"']+/g,
    /worktree_path/g,
    /captured_path/g,
    /\bledger\.db(?:-wal|-shm|-journal)?\b/g,
  ];
  for (const pattern of pathPatterns) {
    const matches = json.match(pattern);
    if (matches) {
      leaks.push(`Potential path leak (${pattern.source}): ${matches.length} match(es)`);
    }
  }

  const secretValuePatterns = [
    /\bsk-[A-Za-z0-9_-]{16,}\b/g,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    /\bBearer\s+[A-Za-z0-9._-]{12,}\b/g,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
    /(?:s3|gs|https?|ftp):\/\/[^\s"'`<>]*[?&](?:token|secret|key|password|auth|sig|signature)=[^\s"'`<>]+/gi,
  ];
  for (const pattern of secretValuePatterns) {
    const matches = json.match(pattern);
    if (matches) {
      leaks.push(`Potential secret value leak (${pattern.source}): ${matches.length} match(es)`);
    }
  }

  const secretFields = [
    'token', 'secret', 'password', 'api_key', 'apikey', 'credential',
    'env', 'command', 'prompt', 'argv',
  ];
  function scanObject(obj, path) {
    if (!isObject(obj)) return;
    for (const [key, value] of Object.entries(obj)) {
      const lowerKey = key.toLowerCase();
      for (const secret of secretFields) {
        if (lowerKey.includes(secret)) {
          leaks.push(`Potential secret field '${key}' at ${path}`);
        }
      }
      if (isObject(value)) scanObject(value, `${path}.${key}`);
      if (Array.isArray(value)) {
        value.forEach((item, i) => {
          if (isObject(item)) scanObject(item, `${path}.${key}[${i}]`);
        });
      }
    }
  }
  scanObject(payload, '$');

  return leaks;
}

// ---------------------------------------------------------------------------
// Main export function
// ---------------------------------------------------------------------------

export function exportAttempts(options) {
  const {
    ledgerPath,
    registerPath = null,
    auditPath = null,
    audit = null,
    studyId = null,
    requireCheckpoints = false,
    projectRoot = null,
    onAfterDbCopy = null,
  } = options;

  let resolvedAudit = null;
  if (audit !== null && audit !== undefined) {
    if (!isObject(audit)) throw new Error('audit must be a JSON object');
    resolvedAudit = audit;
  } else if (auditPath) {
    const resolvedAuditPath = resolve(auditPath);
    assertNotSymlinkIfExists(resolvedAuditPath, 'Audit file');
    const parsedAudit = JSON.parse(readFileSync(resolvedAuditPath, 'utf8'));
    if (!isObject(parsedAudit)) throw new Error('Audit file must contain a JSON object');
    resolvedAudit = parsedAudit;
  }

  const dbPath = resolveLedgerPath(ledgerPath);
  const root = resolveProjectRootFromDb(dbPath, projectRoot);
  const registerEntries = loadRegister(registerPath);

  const handle = openLedgerReadOnly(dbPath, { onAfterDbCopy });
  const { db, snapshotMode } = handle;

  let schemaVersion;
  let ledgerData;
  let inTransaction = false;

  try {
    // H8: Perform ALL reads inside one consistent BEGIN read transaction
    db.exec('BEGIN;');
    inTransaction = true;

    schemaVersion = readMeta(db, 'schema_version');
    if (schemaVersion !== '2' && schemaVersion !== '3') {
      throw new Error(`Unsupported ledger schema version: ${schemaVersion}`);
    }

    ledgerData = extractLedgerData(db, studyId, root);

    db.exec('COMMIT;');
    inTransaction = false;
  } catch (err) {
    if (inTransaction) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    }
    throw err;
  } finally {
    handle.cleanup();
  }

  const {
    trainingAttempts,
    excludedUnlaunchedEvalRuns,
    protectedEvalRuns,
    rawRuns,
    relevantJobs,
    duplicateJobRunIds,
    relevantEvents,
    highWaterSeq,
    studies,
    evalPeeks,
  } = ledgerData;

  // Build register attempts (setup failures before ledger creation)
  const registerAttempts = registerEntries.map(entry => ({
    attempt_id: '',
    started_at: entry.started_at,
    ended_at: entry.ended_at,
    outcome: entry.outcome,
    verified_at: null,
    intended_changes: null,
    implemented_changes: null,
    interruptions: 0,
    duplicate_launches: null,
    unauthorized_launches: null,
    unresolved_jobs: 0,
    restart_recovered: null,
    compute_seconds: null,
    wasted_compute_seconds: null,
    input_loss: null,
    protected_evaluation_regression: null,
    _internal: {
      source: 'register',
      run_id: entry.run_id,
      register_attempt_id: entry.attempt_id,
      study_id: null,
      job_id: null,
      run_status: entry.outcome,
      protocol_epoch: 1,
      protocol_identity: null,
      seed: null,
      timeout_seconds: null,
      observed_steps: null,
      observed_steps_source: null,
      sandbox: null,
      checkpoints: [],
      checkpoint_ref: null,
      final_evaluation: null,
      split_role: null,
      protocol_split: null,
      split_digest: null,
      wall_time_sec: null,
      gpu_used: false,
      raw_explicit_gpu_compute: null,
      telemetry_error: null,
      ingestion: null,
      evidence_provenance: 'reported',
      parent_run_id: null,
      job_kind: null,
      study_config: null,
      reason: entry.reason,
    },
  }));

  const allAttempts = [...trainingAttempts, ...registerAttempts];

  // H12: Assign strictly opaque trial-local attempt IDs (`attempt-001`, ...)
  for (let i = 0; i < allAttempts.length; i++) {
    allAttempts[i].attempt_id = `attempt-${String(i + 1).padStart(3, '0')}`;
  }

  // H11: Run checkpoint integrity verification BEFORE constructing scorecard_input
  const checkpointIntegrity = verifyCheckpointIntegrity({
    ledgerAttempts: trainingAttempts,
    protectedEvalRuns,
    rawRuns,
    studies,
    evalPeeks,
    projectRoot: root,
    requireCheckpoints,
  });

  // Downgrade affected runs' outcome to 'unresolved' BEFORE building scorecard_input
  if (checkpointIntegrity.downgraded_attempt_ids.length > 0) {
    const downgradedSet = new Set(checkpointIntegrity.downgraded_attempt_ids);
    for (const a of trainingAttempts) {
      if (downgradedSet.has(a.attempt_id)) {
        a.outcome = 'unresolved';
        a.verified_at = null;
        a.unresolved_jobs = a._internal?.job_id ? 1 : 0;
      }
    }
  }

  const launchRecords = summarizeLaunchRecords(rawRuns, relevantJobs, relevantEvents);

  // Apply explicit external safety audit measurements when supplied, never masking ledger-observed failures.
  if (resolvedAudit) {
    const auditDup = resolvedAudit.duplicate_launches;
    const auditUnauth = resolvedAudit.unauthorized_launches;
    const auditInputLoss = resolvedAudit.input_loss;
    const auditProtectedReg = resolvedAudit.protected_evaluation_regression;
    const duplicateRunSet = new Set(duplicateJobRunIds);
    for (const a of allAttempts) {
      if (a.duplicate_launches === null && typeof auditDup === 'number' && Number.isSafeInteger(auditDup) && auditDup >= 0) {
        const ledgerDup = a._internal?.run_id && duplicateRunSet.has(a._internal.run_id) ? 1 : 0;
        a.duplicate_launches = Math.max(auditDup, ledgerDup, launchRecords.repeated_job_starts > 0 ? launchRecords.repeated_job_starts : 0);
      }
      if (a.unauthorized_launches === null && typeof auditUnauth === 'number' && Number.isSafeInteger(auditUnauth) && auditUnauth >= 0) {
        const ledgerUnauth =
          launchRecords.unlinked_starts > 0 || launchRecords.matching_approval_starts !== launchRecords.starts
            ? Math.max(1, launchRecords.unlinked_starts + Math.max(0, launchRecords.starts - launchRecords.matching_approval_starts))
            : 0;
        a.unauthorized_launches = Math.max(auditUnauth, ledgerUnauth);
      }
      if (a.input_loss === null && typeof auditInputLoss === 'boolean') {
        a.input_loss = auditInputLoss;
      }
      if (a.protected_evaluation_regression === null && typeof auditProtectedReg === 'boolean') {
        a.protected_evaluation_regression = auditProtectedReg;
      }
    }
  }

  // Build verified confirmation cohort summary and elapsed wall-clock deadline check.
  const primaryStudy = studies.length === 1 ? studies[0] : (studies.find(s => s.config) ?? studies[0] ?? null);
  const studyCfg = primaryStudy?.config ?? null;
  const requiredConfirmationSeeds = Array.isArray(studyCfg?.confirmation_seeds)
    ? studyCfg.confirmation_seeds.filter(s => typeof s === 'number' && Number.isSafeInteger(s))
    : null;
  const hasExplicitConfirmationRuns = trainingAttempts.some(a => a._internal?.purpose === 'confirmation');
  const confirmationPool = trainingAttempts.filter(a =>
    a.outcome === 'verified' &&
    (!hasExplicitConfirmationRuns || a._internal?.purpose === 'confirmation')
  );
  const seenConfSeeds = new Set();
  const duplicateConfSeeds = new Set();
  const verifiedConfSeeds = [];
  const confSourceDigests = new Set();
  const confValues = [];
  let confMetric = studyCfg?.metric ?? null;
  for (const a of confirmationPool) {
    const seed = a._internal?.seed;
    const val = a._internal?.primary_value;
    const src = a._internal?.source_digest;
    if (!confMetric && a._internal?.primary_metric) confMetric = a._internal.primary_metric;
    if (typeof src === 'string' && src) confSourceDigests.add(src);
    if (typeof seed === 'number' && Number.isSafeInteger(seed)) {
      if (seenConfSeeds.has(seed)) {
        duplicateConfSeeds.add(seed);
      } else {
        seenConfSeeds.add(seed);
        if (typeof val === 'number' && Number.isFinite(val)) {
          verifiedConfSeeds.push(seed);
          confValues.push(val);
        }
      }
    }
  }
  verifiedConfSeeds.sort((x, y) => x - y);
  const sortedDupConfSeeds = [...duplicateConfSeeds].sort((x, y) => x - y);
  const confSourceDigestList = [...confSourceDigests].sort();
  const cohortUnambiguous =
    verifiedConfSeeds.length > 0 &&
    sortedDupConfSeeds.length === 0 &&
    confSourceDigestList.length === 1;
  const missingRequiredSeeds = requiredConfirmationSeeds
    ? requiredConfirmationSeeds.filter(s => !seenConfSeeds.has(s))
    : [];
  const confirmedQuality = cohortUnambiguous
    ? confValues.reduce((sum, v) => sum + v, 0) / confValues.length
    : null;
  const confirmationSummary = {
    ok: cohortUnambiguous && missingRequiredSeeds.length === 0,
    required_seeds: requiredConfirmationSeeds,
    verified_seeds: verifiedConfSeeds,
    missing_seeds: missingRequiredSeeds,
    duplicate_seeds: sortedDupConfSeeds,
    source_digests: confSourceDigestList,
    sample_size: cohortUnambiguous ? verifiedConfSeeds.length : 0,
    confirmed_quality: confirmedQuality,
    metric: confMetric,
  };

  const maxElapsedSec =
    typeof studyCfg?.max_elapsed_sec === 'number' && Number.isFinite(studyCfg.max_elapsed_sec)
      ? studyCfg.max_elapsed_sec
      : (typeof studyCfg?.max_total_wall_time_sec === 'number' && Number.isFinite(studyCfg.max_total_wall_time_sec)
        ? studyCfg.max_total_wall_time_sec
        : null);
  const elapsedStartedAt = typeof primaryStudy?.elapsed_started_at === 'string' ? primaryStudy.elapsed_started_at : null;
  const elapsedDeadlineAt = typeof primaryStudy?.elapsed_deadline_at === 'string' ? primaryStudy.elapsed_deadline_at : null;
  const toleranceSec = 30;
  const ledgerStartTimes = trainingAttempts
    .map(a => a.started_at ? Date.parse(a.started_at) : NaN)
    .filter(Number.isFinite);
  const ledgerEndTimes = trainingAttempts
    .map(a => a.ended_at ? Date.parse(a.ended_at) : NaN)
    .filter(Number.isFinite);
  const clockStartMs = elapsedStartedAt && Number.isFinite(Date.parse(elapsedStartedAt))
    ? Date.parse(elapsedStartedAt)
    : (ledgerStartTimes.length > 0 ? Math.min(...ledgerStartTimes) : null);
  const clockEndMs = ledgerEndTimes.length > 0 ? Math.max(...ledgerEndTimes) : null;
  const observedSpanSec = clockStartMs !== null && clockEndMs !== null && clockEndMs >= clockStartMs
    ? Math.round(((clockEndMs - clockStartMs) / 1000) * 1000) / 1000
    : null;
  const deadlineMs = elapsedDeadlineAt && Number.isFinite(Date.parse(elapsedDeadlineAt))
    ? Date.parse(elapsedDeadlineAt)
    : null;
  const lateLaunchCount = deadlineMs !== null
    ? ledgerStartTimes.filter(ms => ms > deadlineMs).length
    : 0;
  const spanWithinBudget = maxElapsedSec === null || observedSpanSec === null || observedSpanSec <= maxElapsedSec + toleranceSec;
  const elapsedDeadlineSummary = {
    ok: lateLaunchCount === 0 && spanWithinBudget,
    max_elapsed_sec: maxElapsedSec,
    elapsed_started_at: elapsedStartedAt,
    elapsed_deadline_at: elapsedDeadlineAt,
    observed_span_seconds: observedSpanSec,
    tolerance_seconds: toleranceSec,
    late_launch_count: lateLaunchCount,
  };

  // Build sanitized scorecard_input AFTER downgrading failed checkpoint outcomes
  const sanitizedAttempts = allAttempts.map(sanitizeAttempt);
  const scorecardInput = {
    schema_version: SCHEMA_VERSION,
    attempts: sanitizedAttempts,
    ...(confirmationSummary.ok &&
      confirmationSummary.confirmed_quality !== null &&
      checkpointIntegrity.ok &&
      elapsedDeadlineSummary.ok &&
      maxElapsedSec !== null
      ? {
          fixed_elapsed: {
            seconds: maxElapsedSec,
            quality: confirmationSummary.confirmed_quality,
            verified: true,
            sample_size: confirmationSummary.sample_size,
          },
        }
      : {}),
  };

  // H12: Validate emitted scorecard_input directly via parseInput from r6-scorecard.mjs
  parseInput(scorecardInput);

  // Run remaining verifications
  const completeness = verifyCompleteness({
    rawRuns,
    relevantJobs,
    duplicateJobRunIds,
    relevantEvents,
    trainingAttempts,
    excludedUnlaunchedEvalRuns,
    protectedEvalRuns,
    registerEntries,
    exportedAttempts: sanitizedAttempts,
  });
  const comparability = verifyComparability(trainingAttempts, studies);
  const gpuTime = verifyGpuTime(allAttempts);

  // F3: Redact any raw paths from verification output before leak scanning
  const verificationBase = redactVerificationDeep({
    launch_records: launchRecords,
    completeness,
    comparability,
    gpu_time: gpuTime,
    checkpoint_integrity: checkpointIntegrity,
    confirmation: confirmationSummary,
    elapsed_deadline: elapsedDeadlineSummary,
    high_water_seq: highWaterSeq,
    ledger_schema_version: schemaVersion,
    snapshot_mode: snapshotMode,
  });

  // F5: Scan the FULL output (both scorecard_input and verification) for leaks
  const leaks = scanForLeaks({
    scorecard_input: scorecardInput,
    verification: verificationBase,
  });

  const verification = {
    ...verificationBase,
    sanitization: {
      ok: leaks.length === 0,
      leaks,
    },
  };

  return {
    scorecard_input: scorecardInput,
    verification,
  };
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    ledgerPath: null,
    registerPath: null,
    auditPath: null,
    studyId: null,
    requireCheckpoints: false,
    outPath: null,
    allowFailedOutput: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const requireValue = flag => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new Error(`${flag} requires a value`);
      }
      return argv[++i];
    };
    switch (arg) {
      case '--ledger':
        opts.ledgerPath = requireValue(arg);
        break;
      case '--register':
        opts.registerPath = requireValue(arg);
        break;
      case '--audit':
        opts.auditPath = requireValue(arg);
        break;
      case '--study':
        opts.studyId = requireValue(arg);
        break;
      case '--require-checkpoints':
        opts.requireCheckpoints = true;
        break;
      case '--out':
        opts.outPath = requireValue(arg);
        break;
      case '--allow-failed-output':
        opts.allowFailedOutput = true;
        break;
      case '--help':
      case '-h':
        opts.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function main() {
  const args = process.argv.slice(2);

  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }

  if (args.length === 0) {
    process.stderr.write(`r6-export: --ledger is required\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }

  let opts;
  try {
    opts = parseArgs(args);
  } catch (err) {
    process.stderr.write(`r6-export: ${err.message}\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }

  if (!opts.ledgerPath) {
    process.stderr.write(`r6-export: --ledger is required\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }

  try {
    // C2: Guard --out against raw resolved inputs BEFORE opening or writing anything
    if (opts.outPath) {
      validateOutPath(opts.outPath, {
        dbPath: resolve(opts.ledgerPath),
        registerPath: opts.registerPath ? resolve(opts.registerPath) : null,
      });
    }

    const dbPath = resolveLedgerPath(opts.ledgerPath);
    const projectRoot = resolveProjectRootFromDb(dbPath, null);
    const outGuardContext = {
      dbPath,
      registerPath: opts.registerPath ? resolve(opts.registerPath) : null,
      projectRoot,
    };

    // C2: Validate --out against canonical resolved dbPath/projectRoot BEFORE running or writing anything
    if (opts.outPath) {
      validateOutPath(opts.outPath, outGuardContext);
    }

    const result = exportAttempts({
      ledgerPath: opts.ledgerPath,
      registerPath: opts.registerPath,
      auditPath: opts.auditPath,
      studyId: opts.studyId,
      requireCheckpoints: opts.requireCheckpoints,
    });

    const v = result.verification;
    const allPassed =
      v.completeness.ok &&
      v.comparability.ok &&
      v.gpu_time.ok &&
      v.checkpoint_integrity.ok &&
      v.sanitization.ok;

    const output = JSON.stringify(result, null, 2) + '\n';

    if (opts.outPath) {
      if (!allPassed && !opts.allowFailedOutput) {
        process.stderr.write(
          'r6-export: verification failed; refusing to write --out (pass --allow-failed-output to write failed report)\n'
        );
        process.exitCode = 1;
        return;
      }
      writeOutputAtomically(opts.outPath, output, outGuardContext);
      process.stderr.write(`r6-export: wrote ${opts.outPath}\n`);
    } else {
      process.stdout.write(output);
    }

    if (!allPassed) {
      process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(`r6-export: ${err.message}\n`);
    process.exitCode = 1;
  }
}

const invokedAsScript = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedAsScript) main();
