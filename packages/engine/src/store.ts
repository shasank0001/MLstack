import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, constants as fsConstants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { CheckpointRef, EvalPeek, Project, SplitRole } from '@mlstack/contracts';
import { exportLegacyResearchFromRecords } from './legacy-export.js';
import { alive, identity } from './process.js';
import type { Job, Memory, ProcessIdentity, Run, Study } from './types.js';

export const now = () => new Date().toISOString();
export const id = (prefix: string) => `${prefix}-${randomUUID().slice(0, 12)}`;
type Table = 'studies' | 'runs' | 'jobs' | 'comparisons';

export interface StoreOptions {
  readOnly?: boolean;
  /** For synchronous, non-authorizing snapshots only. Avoid creating idle WAL sidecars. */
  snapshot?: boolean;
}

export interface EventRecord {
  seq: number;
  id: string;
  type: string;
  aggregate_id: string;
  payload: unknown;
  created_at: string;
}

export interface AutoModeCheckpointState {
  study_id: string;
  wakeup_cursor_seq: number;
  pending_checkpoints: CheckpointRef[];
  dispatched_keys: string[];
  updated_at: string;
}

const SCHEMA_V2 = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS studies (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE REFERENCES runs(id), data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS comparisons (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
    type TEXT NOT NULL, aggregate_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS eval_peeks (
    split_key TEXT PRIMARY KEY,
    dataset_version TEXT NOT NULL,
    split_digest TEXT NOT NULL,
    split_role TEXT NOT NULL,
    peek_count INTEGER NOT NULL DEFAULT 0,
    first_peeked_at TEXT NOT NULL,
    last_peeked_at TEXT NOT NULL,
    run_ids TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE IF NOT EXISTS migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  );
  INSERT OR IGNORE INTO meta VALUES ('schema_version', '2');
`;

const SCHEMA_V3_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_runs_study_id ON runs(json_extract(data, '$.study_id'));
  CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(json_extract(data, '$.status'));
  CREATE INDEX IF NOT EXISTS idx_runs_parent ON runs(json_extract(data, '$.parent_run_id'));
  CREATE INDEX IF NOT EXISTS idx_runs_epoch ON runs(json_extract(data, '$.protocol_epoch'));
  CREATE INDEX IF NOT EXISTS idx_runs_source_digest ON runs(json_extract(data, '$.provenance.source_digest'));
  CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(json_extract(data, '$.status'));
  CREATE INDEX IF NOT EXISTS idx_events_agg_seq ON events(aggregate_id, seq);
  CREATE INDEX IF NOT EXISTS idx_events_type_seq ON events(type, seq);
`;

function ledgerVersion(db: DatabaseSync): 2 | 3 {
  const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
  if (row?.value === '2') return 2;
  if (row?.value === '3') return 3;
  throw new Error(`Unsupported ledger schema version ${row?.value ?? 'unknown'}`);
}

function applyLedgerMigrations(db: DatabaseSync, options: { inTransaction?: boolean } = {}): void {
  const current = ledgerVersion(db);
  if (current < 3) {
    if (!options.inTransaction) {
      db.exec('BEGIN IMMEDIATE');
    }
    try {
      db.exec(SCHEMA_V3_INDEXES);
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '3')").run();
      db.prepare('INSERT OR IGNORE INTO migrations(version, name, applied_at) VALUES (3, ?, ?)').run('v3_json_indexes_and_migrations_table', now());
      if (!options.inTransaction) {
        db.exec('COMMIT');
      }
    } catch (error) {
      if (!options.inTransaction) {
        db.exec('ROLLBACK');
      }
      throw error;
    }
  } else {
    // Ensure indexes exist even if opened on an already-v3 ledger.
    db.exec(SCHEMA_V3_INDEXES);
  }
}

export function evalSplitKey(datasetVersion: string, splitDigest: string, splitRole: SplitRole): string {
  return createHash('sha256').update(JSON.stringify([datasetVersion, splitDigest, splitRole])).digest('hex');
}

function isSymlinkPath(filePath: string): boolean {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function assertNotSymlink(filePath: string, label: string): void {
  if (isSymlinkPath(filePath)) {
    throw new Error(`${label} must be a regular file, not a symlink`);
  }
}

function assertLedgerNotSymlink(dbPath: string): void {
  assertNotSymlink(dbPath, '.mlstack/ledger.db');
  assertNotSymlink(`${dbPath}-wal`, '.mlstack/ledger.db-wal');
  assertNotSymlink(`${dbPath}-shm`, '.mlstack/ledger.db-shm');
}

function assertLedgerSchemaCompatible(db: DatabaseSync, options: { requireMeta: boolean }): void {
  const hasMeta = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='meta'").get(),
  );
  if (hasMeta) {
    ledgerVersion(db);
    return;
  }
  if (options.requireMeta) {
    throw new Error('Ledger metadata table is missing; refusing to open unknown or corrupted ledger.');
  }
  const hasUserObjects = Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type IN ('table','index','view','trigger') AND name NOT GLOB 'sqlite_*' LIMIT 1",
      )
      .get(),
  );
  if (hasUserObjects) {
    throw new Error(
      'Existing database is populated but missing MLStack metadata table; refusing to adopt unknown or corrupted ledger.',
    );
  }
}

function isAuthoritativeLedgerError(msg: string): boolean {
  return /Unsupported ledger schema version|missing MLStack metadata table|Ledger metadata table is missing|Ledger project metadata is missing|must be a regular file, not a symlink/i.test(
    msg,
  );
}

interface SnapshotFileFingerprint {
  exists: boolean;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  sha256: string | null;
}

function captureSnapshotFingerprint(filePath: string, label: string): SnapshotFileFingerprint {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`${label} must be a regular file, not a symlink`);
    }
    const bytes = readFileSync(fd);
    return {
      exists: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      ino: st.ino,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { exists: false, size: 0, mtimeMs: 0, ctimeMs: 0, ino: 0, sha256: null };
    }
    if (code === 'ELOOP') {
      throw new Error(`${label} must be a regular file, not a symlink`);
    }
    throw err;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function snapshotFingerprintsMatch(a: SnapshotFileFingerprint, b: SnapshotFileFingerprint): boolean {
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

function openSnapshotCopy(dbPath: string): { db: DatabaseSync; snapshotDir: string; project: Project } {
  const MAX_SNAPSHOT_ATTEMPTS = 6;
  const walPath = `${dbPath}-wal`;
  let lastErr: unknown = null;
  let sawInconsistency = false;
  for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
    let snapshotDir: string | null = null;
    let db: DatabaseSync | null = null;
    try {
      assertLedgerNotSymlink(dbPath);
      snapshotDir = mkdtempSync(join(tmpdir(), 'mlstack-ledger-snapshot-'));
      const snapshotDb = join(snapshotDir, 'ledger.db');
      const snapshotWal = `${snapshotDb}-wal`;

      const beforeDb = captureSnapshotFingerprint(dbPath, '.mlstack/ledger.db');
      if (!beforeDb.exists) {
        throw new Error('MLStack ledger not found (.mlstack/ledger.db). Initialize the project first.');
      }
      const beforeWal = captureSnapshotFingerprint(walPath, '.mlstack/ledger.db-wal');

      cpSync(dbPath, snapshotDb);
      let walCopyMissing = false;
      if (beforeWal.exists) {
        try {
          cpSync(walPath, snapshotWal);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            walCopyMissing = true;
          } else {
            throw err;
          }
        }
      }

      const afterDb = captureSnapshotFingerprint(dbPath, '.mlstack/ledger.db');
      const afterWal = captureSnapshotFingerprint(walPath, '.mlstack/ledger.db-wal');
      const copiedDbSha = createHash('sha256').update(readFileSync(snapshotDb)).digest('hex');
      const copiedWalSha =
        beforeWal.exists && !walCopyMissing
          ? createHash('sha256').update(readFileSync(snapshotWal)).digest('hex')
          : null;

      const dbConsistent = snapshotFingerprintsMatch(beforeDb, afterDb) && copiedDbSha === beforeDb.sha256;
      const walConsistent =
        !walCopyMissing &&
        snapshotFingerprintsMatch(beforeWal, afterWal) &&
        (!beforeWal.exists || copiedWalSha === beforeWal.sha256);

      if (!dbConsistent || !walConsistent) {
        sawInconsistency = true;
        rmSync(snapshotDir, { recursive: true, force: true });
        snapshotDir = null;
        continue;
      }

      if (beforeWal.exists) {
        db = new DatabaseSync(snapshotDb);
        db.exec('PRAGMA busy_timeout=10000;');
        assertLedgerSchemaCompatible(db, { requireMeta: true });
        const proj = db.prepare("SELECT value FROM meta WHERE key='project'").get() as
          | { value: string }
          | undefined;
        if (!proj) {
          throw new Error('Ledger project metadata is missing');
        }
        db.exec('PRAGMA query_only=ON;');
        return { db, snapshotDir, project: JSON.parse(proj.value) as Project };
      } else {
        const immutableUrl = pathToFileURL(snapshotDb).href + '?immutable=1';
        db = new DatabaseSync(immutableUrl, { readOnly: true });
        db.exec('PRAGMA busy_timeout=10000;');
        assertLedgerSchemaCompatible(db, { requireMeta: true });
        const proj = db.prepare("SELECT value FROM meta WHERE key='project'").get() as
          | { value: string }
          | undefined;
        if (!proj) {
          throw new Error('Ledger project metadata is missing');
        }
        return { db, snapshotDir, project: JSON.parse(proj.value) as Project };
      }
    } catch (err) {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
      if (snapshotDir) rmSync(snapshotDir, { recursive: true, force: true });
      const code = (err as { code?: string; errcode?: number }).code;
      const msg = err instanceof Error ? err.message : String(err);
      if (isAuthoritativeLedgerError(msg)) {
        throw err;
      }
      lastErr = err;
      if (attempt === MAX_SNAPSHOT_ATTEMPTS - 1 || (code !== 'ERR_SQLITE_ERROR' && code !== 'ENOENT')) {
        throw err;
      }
    }
  }
  if (sawInconsistency) {
    throw new Error('Inconsistent live WAL snapshot; retry after writer quiesces');
  }
  throw lastErr;
}

function probeExistingLedger(dbPath: string, options: { requireMeta: boolean }): void {
  // Pre-check schema version and metadata without mutating ledger.db, -wal, or -shm.
  // When a live -wal exists, inspect a temporary copy (omitting -shm) so SQLite
  // never checkpoints the live WAL or creates/rewrites .mlstack/ledger.db-shm on a refused open.
  let probeErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    let probeDir: string | null = null;
    let probe: DatabaseSync | null = null;
    try {
      assertLedgerNotSymlink(dbPath);
      let probeSource = pathToFileURL(dbPath).href + '?immutable=1';
      let openReadOnly = true;
      if (existsSync(`${dbPath}-wal`)) {
        probeDir = mkdtempSync(join(tmpdir(), 'mlstack-ledger-probe-'));
        const probeDb = join(probeDir, 'ledger.db');
        cpSync(dbPath, probeDb);
        try {
          cpSync(`${dbPath}-wal`, `${probeDb}-wal`);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        probeSource = probeDb;
        openReadOnly = false;
      }
      probe = openReadOnly
        ? new DatabaseSync(probeSource, { readOnly: true })
        : new DatabaseSync(probeSource);
      probe.exec('PRAGMA busy_timeout=10000;');
      assertLedgerSchemaCompatible(probe, options);
      if (options.requireMeta) {
        const proj = probe.prepare("SELECT value FROM meta WHERE key='project'").get() as
          | { value: string }
          | undefined;
        if (!proj) {
          throw new Error('Ledger project metadata is missing');
        }
      }
      probeErr = null;
      break;
    } catch (err) {
      const code = (err as { code?: string; errcode?: number }).code;
      const msg = err instanceof Error ? err.message : String(err);
      // Version, missing-meta, missing-project, or symlink refusals are authoritative — throw immediately.
      if (isAuthoritativeLedgerError(msg)) {
        throw err;
      }
      // Transient copy race against a concurrent WAL writer: retry briefly.
      probeErr = err;
      if (attempt === 2 || (code !== 'ERR_SQLITE_ERROR' && code !== 'ENOENT')) {
        throw err;
      }
    } finally {
      try {
        probe?.close();
      } catch {
        /* ignore */
      }
      if (probeDir) rmSync(probeDir, { recursive: true, force: true });
    }
  }
  if (probeErr) throw probeErr;
}

function isStaleMigrationLock(lockPath: string): boolean {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (raw) {
      const parsed = JSON.parse(raw) as { owner?: ProcessIdentity | null; created_at?: string };
      if (parsed.owner && typeof parsed.owner.pid === 'number') {
        return !alive(parsed.owner);
      }
      if (parsed.created_at && Date.now() - Date.parse(parsed.created_at) > 60_000) {
        return true;
      }
      return false;
    }
    // Empty file could be mid-write by another process; treat as stale only after 5s.
    return Date.now() - statSync(lockPath).mtimeMs > 5_000;
  } catch {
    try {
      return Date.now() - statSync(lockPath).mtimeMs > 5_000;
    } catch {
      return false;
    }
  }
}

function migrateLegacyStateToLedger(root: string, stateDir: string, legacyPath: string, ledgerPath: string): void {
  const lockPath = join(stateDir, '.ledger-migrate.lock');
  let lockFd: number | null = null;
  const deadline = Date.now() + 10000;
  while (lockFd === null) {
    if (existsSync(ledgerPath)) return; // Another process completed migration.
    try {
      lockFd = openSync(lockPath, 'wx', 0o600);
      writeFileSync(lockFd, JSON.stringify({ owner: identity(process.pid), created_at: now() }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (isStaleMigrationLock(lockPath)) {
        rmSync(lockPath, { force: true });
        continue;
      }
      if (Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }

  const tempLedger = join(stateDir, `.ledger-migrate-${randomUUID()}.db`);
  try {
    if (existsSync(ledgerPath) || !existsSync(legacyPath)) return;
    assertNotSymlink(legacyPath, '.mlstack/state.sqlite');
    assertNotSymlink(`${legacyPath}-wal`, '.mlstack/state.sqlite-wal');
    assertNotSymlink(`${legacyPath}-shm`, '.mlstack/state.sqlite-shm');

    // Checkpoint any uncheckpointed v0.5 WAL frames into state.sqlite before reading & backing up.
    const legacy = new DatabaseSync(legacyPath);
    let exportedCount = 0;
    try {
      legacy.exec('PRAGMA busy_timeout=10000; PRAGMA wal_checkpoint(TRUNCATE);');
      const versionRow = legacy.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | undefined;
      if (versionRow && versionRow.value !== '1') {
        throw new Error(`Unsupported legacy state schema version ${versionRow.value}`);
      }
      const memTable = legacy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memories'").get() as { name: string } | undefined;
      const memories: Memory[] = memTable
        ? (legacy.prepare('SELECT data FROM memories ORDER BY rowid').all() as { data: string }[]).map(row => JSON.parse(row.data) as Memory)
        : [];
      // Always run one-time export-research before dropping legacy memories/memory_fts tables.
      if (memories.length > 0) {
        exportLegacyResearchFromRecords(root, stateDir, memories);
        exportedCount = memories.length;
      }

      const ledger = new DatabaseSync(tempLedger);
      try {
        ledger.exec('PRAGMA busy_timeout=10000; PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=ON;');
        ledger.exec(SCHEMA_V2);
        ledger.exec('BEGIN IMMEDIATE');
        try {
          const metaRows = legacy.prepare('SELECT key, value FROM meta').all() as { key: string; value: string }[];
          for (const row of metaRows) {
            if (row.key === 'schema_version') continue;
            ledger.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(row.key, row.value);
          }
          ledger.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '2')").run();

          const studyRows = legacy.prepare('SELECT id, data FROM studies ORDER BY rowid').all() as { id: string; data: string }[];
          for (const row of studyRows) {
            const study = JSON.parse(row.data) as Study;
            const normalized: Study = {
              mode: 'interactive',
              status: 'active',
              protocol_epoch: 1,
              base_ref: null,
              root_run_id: null,
              config: null,
              pending_unlock: null,
              ...study,
            };
            ledger.prepare('INSERT INTO studies(id, data) VALUES (?, ?)').run(row.id, JSON.stringify(normalized));
          }

          const runRows = legacy.prepare('SELECT id, data FROM runs ORDER BY rowid').all() as { id: string; data: string }[];
          for (const row of runRows) {
            const run = JSON.parse(row.data) as Run;
            const normalized: Run = {
              parent_run_id: run.parent_run_id ?? run.spec.baseline_run_id ?? null,
              worktree_branch: run.worktree_branch ?? null,
              protocol_epoch: run.protocol_epoch ?? 1,
              ...run,
            };
            ledger.prepare('INSERT INTO runs(id, data) VALUES (?, ?)').run(row.id, JSON.stringify(normalized));
          }

          const jobRows = legacy.prepare('SELECT id, run_id, data FROM jobs ORDER BY rowid').all() as { id: string; run_id: string; data: string }[];
          for (const row of jobRows) {
            ledger.prepare('INSERT INTO jobs(id, run_id, data) VALUES (?, ?, ?)').run(row.id, row.run_id, row.data);
          }

          const compRows = legacy.prepare('SELECT id, data FROM comparisons ORDER BY rowid').all() as { id: string; data: string }[];
          for (const row of compRows) {
            ledger.prepare('INSERT INTO comparisons(id, data) VALUES (?, ?)').run(row.id, row.data);
          }

          const eventRows = legacy.prepare('SELECT id, type, aggregate_id, payload, created_at FROM events ORDER BY seq').all() as {
            id: string; type: string; aggregate_id: string; payload: string; created_at: string;
          }[];
          for (const row of eventRows) {
            ledger.prepare('INSERT INTO events(id, type, aggregate_id, payload, created_at) VALUES (?, ?, ?, ?, ?)')
              .run(row.id, row.type, row.aggregate_id, row.payload, row.created_at);
          }

          ledger.prepare('INSERT INTO events(id, type, aggregate_id, payload, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(id('evt'), 'ledger.migrated', 'ledger', JSON.stringify({
              from: 'state.sqlite',
              to: 'ledger.db',
              schema_version: 2,
              legacy_memories_exported: exportedCount,
            }), now());

          ledger.exec('COMMIT');
        } catch (error) {
          ledger.exec('ROLLBACK');
          throw error;
        }
      } finally {
        ledger.close();
      }
    } finally {
      legacy.close();
    }

    // Atomically publish ledger.db, then archive checkpointed state.sqlite to state.sqlite.v05.bak.
    if (!existsSync(ledgerPath)) {
      renameSync(tempLedger, ledgerPath);
    }
    const backupPath = join(stateDir, 'state.sqlite.v05.bak');
    if (existsSync(legacyPath)) {
      renameSync(legacyPath, backupPath);
      for (const suffix of ['-wal', '-shm']) rmSync(`${legacyPath}${suffix}`, { force: true });
    }
  } catch (error) {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${tempLedger}${suffix}`, { force: true });
    throw error;
  } finally {
    if (lockFd !== null) closeSync(lockFd);
    rmSync(lockPath, { force: true });
  }
}

export class Store {
  readonly root: string;
  readonly state: string;
  readonly dbPath: string;
  readonly readOnly: boolean;
  readonly db: DatabaseSync;
  readonly project: Project;
  private snapshotDir: string | null = null;
  private closed = false;

  constructor(root: string, options: StoreOptions = {}) {
    this.root = realpathSync(root);
    this.state = join(this.root, '.mlstack');
    this.readOnly = !!(options.readOnly || options.snapshot);
    this.dbPath = join(this.state, 'ledger.db');

    if (this.readOnly) {
      if (!existsSync(this.state) || realpathSync(this.state) !== this.state) {
        throw new Error('.mlstack must be a real project-local directory');
      }
      if (!existsSync(this.dbPath)) {
        throw new Error('MLStack ledger not found (.mlstack/ledger.db). Initialize the project first.');
      }
      assertLedgerNotSymlink(this.dbPath);
      if (options.snapshot) {
        // Always route snapshot opens through the verified private-copy loop (even when -wal
        // initially appears absent) so a concurrent writer creating/checkpointing a WAL can never
        // race with an immutable=1 read of the live ledger, and .mlstack/ is never mutated.
        const opened = openSnapshotCopy(this.dbPath);
        this.db = opened.db;
        this.snapshotDir = opened.snapshotDir;
        this.project = opened.project;
        return;
      }
      probeExistingLedger(this.dbPath, { requireMeta: true });
      assertLedgerNotSymlink(this.dbPath);
      this.db = new DatabaseSync(this.dbPath, { readOnly: true });
      this.db.exec('PRAGMA busy_timeout=10000;');
      try {
        assertLedgerSchemaCompatible(this.db, { requireMeta: true });
      } catch (error) {
        this.db.close();
        throw error;
      }
      const proj = this.db.prepare("SELECT value FROM meta WHERE key='project'").get() as { value: string } | undefined;
      if (!proj) {
        this.db.close();
        throw new Error('Ledger project metadata is missing');
      }
      this.project = JSON.parse(proj.value) as Project;
      return;
    }

    mkdirSync(this.state, { recursive: true, mode: 0o700 });
    if (realpathSync(this.state) !== this.state) throw new Error('.mlstack must be a real project-local directory, not a symlink');
    assertLedgerNotSymlink(this.dbPath);

    const legacyPath = join(this.state, 'state.sqlite');
    if (!existsSync(this.dbPath) && existsSync(legacyPath)) {
      migrateLegacyStateToLedger(this.root, this.state, legacyPath, this.dbPath);
    }

    assertLedgerNotSymlink(this.dbPath);
    if (existsSync(this.dbPath)) {
      probeExistingLedger(this.dbPath, { requireMeta: false });
      assertLedgerNotSymlink(this.dbPath);
    }
    this.db = new DatabaseSync(this.dbPath);
    try {
      this.db.exec('PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON;');
      // Serialize schema compatibility verification, initial DDL, migration, and project metadata
      // inside a single BEGIN IMMEDIATE write transaction so no concurrent writer can interleave
      // between assertLedgerSchemaCompatible and SCHEMA_V2/migrations.
      this.db.exec('BEGIN IMMEDIATE');
      try {
        assertLedgerSchemaCompatible(this.db, { requireMeta: false });
        this.db.exec(SCHEMA_V2);
        applyLedgerMigrations(this.db, { inTransaction: true });
        this.db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES ('project',?)").run(
          JSON.stringify({ id: id('project'), name: basename(this.root), root_at_creation: this.root, created_at: now() }),
        );
        this.db.exec('COMMIT');
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* ignore if SQLite already rolled back */
        }
        throw error;
      }
      // PRAGMA journal_mode=WAL cannot run inside a transaction; enable only after verified schema commits.
      const jm = this.db.prepare('PRAGMA journal_mode;').get() as { journal_mode?: string } | undefined;
      if (jm?.journal_mode?.toLowerCase() !== 'wal') {
        this.db.exec('PRAGMA journal_mode=WAL;');
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.project = JSON.parse((this.db.prepare("SELECT value FROM meta WHERE key='project'").get() as { value: string }).value) as Project;
    if (!existsSync(join(this.state, '.gitignore'))) writeFileSync(join(this.state, '.gitignore'), '*\n!.gitignore\n');
    if (!existsSync(join(this.state, 'project.md'))) writeFileSync(join(this.state, 'project.md'), '# Project context\n\nAdd goals, constraints, and project instructions here.\n');
    if (!existsSync(join(this.state, 'research.md'))) writeFileSync(join(this.state, 'research.md'), '# Research notes\n\nEditable narrative notes. Structured findings are managed through MLStack commands.\n');
  }

  private assertWritable(): void {
    if (this.readOnly) throw new Error('Ledger is opened in read-only mode');
  }

  transaction<T>(fn: () => T): T {
    this.assertWritable();
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  get<T>(table: Table, key: string): T {
    const row = this.db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(key) as { data: string } | undefined;
    if (!row) throw new Error(`${table}: ${key} not found`);
    return JSON.parse(row.data) as T;
  }
  list<T>(table: Table): T[] {
    return (this.db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all() as { data: string }[]).map(row => JSON.parse(row.data) as T);
  }
  runsForStudy(studyId: string): Run[] {
    return (this.db.prepare("SELECT data FROM runs WHERE json_extract(data, '$.study_id') = ? ORDER BY rowid").all(studyId) as { data: string }[]).map(row => JSON.parse(row.data) as Run);
  }
  activeRunsForStudy(studyId: string): Run[] {
    return (this.db.prepare("SELECT data FROM runs WHERE json_extract(data, '$.study_id') = ? AND json_extract(data, '$.status') = 'active' ORDER BY rowid").all(studyId) as { data: string }[]).map(row => JSON.parse(row.data) as Run);
  }
  latestEventSeq(): number {
    const row = this.db.prepare('SELECT MAX(seq) AS max_seq FROM events').get() as { max_seq: number | null } | undefined;
    return row?.max_seq ?? 0;
  }
  put(table: Exclude<Table, 'jobs'>, record: { id: string }): void {
    this.assertWritable();
    this.db.prepare(`INSERT INTO ${table}(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`).run(record.id, JSON.stringify(record));
  }
  insertJob(job: Job): void {
    this.assertWritable();
    this.db.prepare('INSERT INTO jobs(id,run_id,data) VALUES (?,?,?)').run(job.id, job.run_id, JSON.stringify(job));
  }
  putJob(job: Job): void {
    this.assertWritable();
    this.db.prepare('UPDATE jobs SET data=? WHERE id=?').run(JSON.stringify(job), job.id);
  }
  jobFor(runId: string): Job | undefined {
    const row = this.db.prepare('SELECT data FROM jobs WHERE run_id=?').get(runId) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as Job : undefined;
  }
  event(type: string, aggregate: string, payload: unknown): void {
    this.assertWritable();
    this.db.prepare('INSERT INTO events(id,type,aggregate_id,payload,created_at) VALUES (?,?,?,?,?)').run(id('evt'), type, aggregate, JSON.stringify(payload), now());
  }
  events(options: { limit?: number; since_seq?: number; aggregate_id?: string; type?: string } = {}): EventRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (options.since_seq !== undefined) { clauses.push('seq > ?'); params.push(options.since_seq); }
    if (options.aggregate_id) { clauses.push('aggregate_id = ?'); params.push(options.aggregate_id); }
    if (options.type) { clauses.push('type = ?'); params.push(options.type); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, options.limit ?? 100));
    const ascending = options.since_seq !== undefined;
    const order = ascending ? 'ASC' : 'DESC';
    const rows = this.db.prepare(`SELECT seq, id, type, aggregate_id, payload, created_at FROM events ${where} ORDER BY seq ${order} LIMIT ?`).all(...params, limit) as {
      seq: number; id: string; type: string; aggregate_id: string; payload: string; created_at: string;
    }[];
    const ordered = ascending ? rows : rows.reverse();
    return ordered.map(row => ({ ...row, payload: JSON.parse(row.payload) }));
  }

  /**
   * Read study-wide events across a set of aggregate IDs (e.g. study + runs + jobs) with
   * accurate high-water sequence tracking and pagination indicator. Strictly read-only.
   */
  eventsForAggregates(
    aggregateIds: readonly string[],
    options: { limit?: number; since_seq?: number; type?: string } = {},
  ): { events: EventRecord[]; high_water_seq: number; has_more: boolean } {
    const unique = [...new Set(aggregateIds.filter(a => typeof a === 'string' && a.length > 0))];
    const maxRow = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events').get() as
      | { max_seq?: number }
      | undefined;
    const highWaterSeq = typeof maxRow?.max_seq === 'number' ? maxRow.max_seq : 0;
    if (unique.length === 0) {
      return { events: [], high_water_seq: highWaterSeq, has_more: false };
    }
    const placeholders = unique.map(() => '?').join(',');
    const clauses: string[] = [`aggregate_id IN (${placeholders})`];
    const params: (string | number)[] = [...unique];
    if (options.since_seq !== undefined) {
      clauses.push('seq > ?');
      params.push(options.since_seq);
    }
    if (options.type) {
      clauses.push('type = ?');
      params.push(options.type);
    }
    const where = `WHERE ${clauses.join(' AND ')}`;
    const limit = Math.max(1, Math.min(500, options.limit ?? 100));
    const ascending = options.since_seq !== undefined;
    const order = ascending ? 'ASC' : 'DESC';
    const rows = this.db
      .prepare(
        `SELECT seq, id, type, aggregate_id, payload, created_at FROM events ${where} ORDER BY seq ${order} LIMIT ?`,
      )
      .all(...params, limit + 1) as {
      seq: number;
      id: string;
      type: string;
      aggregate_id: string;
      payload: string;
      created_at: string;
    }[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const ordered = ascending ? page : page.reverse();
    return {
      events: ordered.map(row => ({ ...row, payload: JSON.parse(row.payload) })),
      high_water_seq: highWaterSeq,
      has_more: hasMore,
    };
  }

  /**
   * Track evaluation split peeks keyed to (dataset_version, split_digest, split_role).
   * Never reset on protocol_epoch bumps; tracks validation vs holdout/test separately.
   * Note: ad-hoc project_bash runs bypass this counter.
   */
  recordEvalPeek(datasetVersion: string, splitDigest: string, splitRole: SplitRole, runId: string): EvalPeek {
    this.assertWritable();
    const key = evalSplitKey(datasetVersion, splitDigest, splitRole);
    const timestamp = now();
    const existing = this.db.prepare('SELECT * FROM eval_peeks WHERE split_key=?').get(key) as {
      split_key: string; dataset_version: string; split_digest: string; split_role: SplitRole;
      peek_count: number; first_peeked_at: string; last_peeked_at: string; run_ids: string;
    } | undefined;
    if (!existing) {
      const runIds = [runId];
      this.db.prepare(
        'INSERT INTO eval_peeks(split_key, dataset_version, split_digest, split_role, peek_count, first_peeked_at, last_peeked_at, run_ids) VALUES (?,?,?,?,1,?,?,?)'
      ).run(key, datasetVersion, splitDigest, splitRole, timestamp, timestamp, JSON.stringify(runIds));
      return { split_key: key, dataset_version: datasetVersion, split_digest: splitDigest, split_role: splitRole, peek_count: 1, first_peeked_at: timestamp, last_peeked_at: timestamp, run_ids: runIds };
    }
    const runIds = JSON.parse(existing.run_ids) as string[];
    if (runIds.includes(runId)) {
      return { ...existing, run_ids: runIds };
    }
    runIds.push(runId);
    const nextCount = existing.peek_count + 1;
    this.db.prepare('UPDATE eval_peeks SET peek_count=?, last_peeked_at=?, run_ids=? WHERE split_key=?')
      .run(nextCount, timestamp, JSON.stringify(runIds), key);
    return { ...existing, peek_count: nextCount, last_peeked_at: timestamp, run_ids: runIds };
  }

  getEvalPeek(datasetVersion: string, splitDigest: string, splitRole: SplitRole): EvalPeek | null {
    const key = evalSplitKey(datasetVersion, splitDigest, splitRole);
    const row = this.db.prepare('SELECT * FROM eval_peeks WHERE split_key=?').get(key) as {
      split_key: string; dataset_version: string; split_digest: string; split_role: SplitRole;
      peek_count: number; first_peeked_at: string; last_peeked_at: string; run_ids: string;
    } | undefined;
    return row ? { ...row, run_ids: JSON.parse(row.run_ids) as string[] } : null;
  }

  listEvalPeeks(filter?: { dataset_version?: string; split_role?: SplitRole }): EvalPeek[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.dataset_version) { clauses.push('dataset_version = ?'); params.push(filter.dataset_version); }
    if (filter?.split_role) { clauses.push('split_role = ?'); params.push(filter.split_role); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM eval_peeks ${where} ORDER BY last_peeked_at DESC`).all(...params) as {
      split_key: string; dataset_version: string; split_digest: string; split_role: SplitRole;
      peek_count: number; first_peeked_at: string; last_peeked_at: string; run_ids: string;
    }[];
    return rows.map(row => ({ ...row, run_ids: JSON.parse(row.run_ids) as string[] }));
  }

  getAutoModeCheckpointState(studyId: string): AutoModeCheckpointState | null {
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(`auto_mode_checkpoint_state:${studyId}`) as { value: string } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value) as Partial<AutoModeCheckpointState>;
      if (
        parsed.study_id !== studyId ||
        typeof parsed.wakeup_cursor_seq !== 'number' ||
        !Number.isInteger(parsed.wakeup_cursor_seq) ||
        parsed.wakeup_cursor_seq < 0 ||
        !Array.isArray(parsed.pending_checkpoints) ||
        !Array.isArray(parsed.dispatched_keys)
      ) {
        return null;
      }
      return {
        study_id: studyId,
        wakeup_cursor_seq: parsed.wakeup_cursor_seq,
        pending_checkpoints: parsed.pending_checkpoints as CheckpointRef[],
        dispatched_keys: parsed.dispatched_keys.filter((k): k is string => typeof k === 'string'),
        updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : now(),
      };
    } catch {
      return null;
    }
  }

  putAutoModeCheckpointState(state: AutoModeCheckpointState): void {
    this.assertWritable();
    this.db
      .prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)')
      .run(`auto_mode_checkpoint_state:${state.study_id}`, JSON.stringify(state));
  }

  getMeta(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(key) as { value?: string } | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.assertWritable();
    this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(key, value);
  }

  deleteMeta(key: string): void {
    this.assertWritable();
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
  }

  listMetaByPrefix(prefix: string): Array<{ key: string; value: string }> {
    const escaped = prefix.replace(/[\\%_]/g, ch => `\\${ch}`);
    const rows = this.db
      .prepare(`SELECT key, value FROM meta WHERE key LIKE ? ESCAPE '\\' ORDER BY key ASC`)
      .all(`${escaped}%`) as Array<{ key: string; value: string }>;
    return rows;
  }

  study(key: string) { return this.get<Study>('studies', key); }
  run(key: string) { return this.get<Run>('runs', key); }
  job(key: string) { return this.get<Job>('jobs', key); }
  close() {
    if (this.closed) {
      if (this.snapshotDir) {
        const dir = this.snapshotDir;
        this.snapshotDir = null;
        rmSync(dir, { recursive: true, force: true });
      }
      return;
    }
    this.closed = true;
    try {
      this.db.close();
    } finally {
      if (this.snapshotDir) {
        const dir = this.snapshotDir;
        this.snapshotDir = null;
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
}
