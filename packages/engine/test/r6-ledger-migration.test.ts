import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  Store,
  createStudy,
  evaluatePromotionGate,
  resolveStudyBaselineAndPromotedGroups,
  verifyStudyGrantAuthority,
  type Job,
  type Run,
  type Study,
} from '@mlstack/engine';

/**
 * R6 Section 4 item 4 — schema 2 & 3 ledger upgrades, interrupted migration, backup &
 * restore, newer-schema refusal (DELETE and live WAL) and offline replay.
 *
 * Acceptance sources: plan.md §4 item 4, docs/architecture/r6-r7-audit.md item 9
 * ("Release test"), docs/validation-v2.md "Ledger refusal and migration rehearsal".
 *
 * All fixtures are disposable copies under tmpdir(). The historical schema-2 DDL is
 * inlined deliberately: a migration fixture must stay frozen at the old schema instead
 * of tracking the current store.ts DDL.
 *
 * NOTE on open modes: Store exposes read-only and snapshot opens as constructor options
 * (`new Store(root, { readOnly: true })` / `new Store(root, { snapshot: true })`); there
 * are no static Store.openReadOnly / Store.openSnapshot methods.
 */

// ---------------------------------------------------------------------------
// Historical schema 2 DDL (frozen fixture shape, mirrors the R6 rehearsal ledger:
// meta/studies/runs/jobs/comparisons/events/eval_peeks plus an empty migrations table)
// ---------------------------------------------------------------------------
const SCHEMA_V2_FIXTURE = `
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
`;

const V3_INDEX_NAMES = [
  'idx_events_agg_seq',
  'idx_events_type_seq',
  'idx_jobs_status',
  'idx_runs_epoch',
  'idx_runs_parent',
  'idx_runs_source_digest',
  'idx_runs_status',
  'idx_runs_study_id',
].sort();

const T0 = '2026-12-20T00:00:00.000Z';

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------
function makeRoot(t: { after: (fn: () => void) => void }, prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Copy a fixture root to a NOT-yet-existing destination path. */
function copyRoot(src: string, dst: string): void {
  assert.ok(!existsSync(dst), `copy destination must not exist: ${dst}`);
  cpSync(src, dst, { recursive: true });
}

function dirBytes(dir: string): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  for (const name of readdirSync(dir).sort()) {
    out[name] = readFileSync(join(dir, name));
  }
  return out;
}

function assertDirBytesEqual(before: Record<string, Buffer>, after: Record<string, Buffer>, label: string): void {
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), `${label}: directory entries changed`);
  for (const name of Object.keys(before)) {
    assert.ok(before[name]!.equals(after[name]!), `${label}: ${name} bytes changed`);
  }
}

function closeQuietly(close: () => void): void {
  try {
    close();
  } catch {
    /* already closed */
  }
}

// ---------------------------------------------------------------------------
// Logical snapshot of a ledger, read through a read-only connection (a read-only
// connection can never checkpoint, so inspection itself cannot merge WAL frames).
// Tolerates missing tables so it can inspect populated DBs that lack `meta`.
// ---------------------------------------------------------------------------
interface LogicalSnapshot {
  journal_mode: string;
  schema_version: string | null;
  tables: string[];
  indexes: string[];
  triggers: string[];
  meta: Array<[string, string]>;
  studies: Array<[string, string]>;
  runs: Array<[string, string]>;
  jobs: Array<[string, string, string]>;
  comparisons: Array<[string, string]>;
  events: Array<[number, string, string, string, string, string]>;
  eval_peeks: Array<[string, string, string, string, number, string, string, string]>;
  migrations: Array<[number, string, string]>;
}

function snapshotLogical(dbPath: string): LogicalSnapshot {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all() as { name: string }[]).map(r => r.name);
    const has = (name: string) => tables.includes(name);
    const rows = <T>(sql: string): T[] => db.prepare(sql).all() as T[];
    const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    const versionRow = has('meta')
      ? (db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | undefined)
      : undefined;
    return {
      journal_mode: journal.journal_mode,
      schema_version: versionRow?.value ?? null,
      tables,
      indexes: rows<{ name: string }>("SELECT name FROM sqlite_schema WHERE type='index' ORDER BY name").map(r => r.name),
      triggers: rows<{ name: string }>("SELECT name FROM sqlite_schema WHERE type='trigger' ORDER BY name").map(r => r.name),
      meta: has('meta')
        ? rows<{ key: string; value: string }>('SELECT key, value FROM meta ORDER BY key').map(r => [r.key, r.value])
        : [],
      studies: has('studies')
        ? rows<{ id: string; data: string }>('SELECT id, data FROM studies ORDER BY rowid').map(r => [r.id, r.data])
        : [],
      runs: has('runs')
        ? rows<{ id: string; data: string }>('SELECT id, data FROM runs ORDER BY rowid').map(r => [r.id, r.data])
        : [],
      jobs: has('jobs')
        ? rows<{ id: string; run_id: string; data: string }>('SELECT id, run_id, data FROM jobs ORDER BY rowid').map(r => [r.id, r.run_id, r.data])
        : [],
      comparisons: has('comparisons')
        ? rows<{ id: string; data: string }>('SELECT id, data FROM comparisons ORDER BY rowid').map(r => [r.id, r.data])
        : [],
      events: has('events')
        ? rows<{ seq: number; id: string; type: string; aggregate_id: string; payload: string; created_at: string }>(
            'SELECT seq, id, type, aggregate_id, payload, created_at FROM events ORDER BY seq',
          ).map(r => [r.seq, r.id, r.type, r.aggregate_id, r.payload, r.created_at])
        : [],
      eval_peeks: has('eval_peeks')
        ? rows<{ split_key: string; dataset_version: string; split_digest: string; split_role: string; peek_count: number; first_peeked_at: string; last_peeked_at: string; run_ids: string }>(
            'SELECT split_key, dataset_version, split_digest, split_role, peek_count, first_peeked_at, last_peeked_at, run_ids FROM eval_peeks ORDER BY split_key',
          ).map(r => [r.split_key, r.dataset_version, r.split_digest, r.split_role, r.peek_count, r.first_peeked_at, r.last_peeked_at, r.run_ids])
        : [],
      migrations: has('migrations')
        ? rows<{ version: number; name: string; applied_at: string }>('SELECT version, name, applied_at FROM migrations ORDER BY version').map(r => [r.version, r.name, r.applied_at])
        : [],
    };
  } finally {
    db.close();
  }
}

/** Rows that a v2 -> v3 upgrade must preserve bit-for-bit (everything except version bookkeeping). */
function preservedRows(snap: LogicalSnapshot): unknown {
  return {
    studies: snap.studies,
    runs: snap.runs,
    jobs: snap.jobs,
    comparisons: snap.comparisons,
    events: snap.events,
    eval_peeks: snap.eval_peeks,
    meta: snap.meta.filter(([key]) => key !== 'schema_version'),
  };
}

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

/** Schema 4 ledger in DELETE journal mode (extends the ledger-version.test.ts fixture with logical rows). */
function buildSchema4DeleteFixture(root: string): void {
  const state = join(root, '.mlstack');
  mkdirSync(state, { recursive: true });
  const db = new DatabaseSync(join(state, 'ledger.db'));
  try {
    db.exec('PRAGMA journal_mode=DELETE;');
    db.exec(SCHEMA_V2_FIXTURE);
    db.exec("INSERT INTO meta VALUES('schema_version', '4');");
    db.exec("INSERT INTO meta VALUES('project', '{\"id\":\"project-future\",\"name\":\"future\"}');");
    db.exec("INSERT INTO studies VALUES('study-future', '{\"id\":\"study-future\",\"title\":\"Future study\"}');");
    db.exec("INSERT INTO events(id, type, aggregate_id, payload, created_at) VALUES('evt-future-1', 'study.created', 'study-future', '{\"title\":\"Future study\"}', '2026-12-27T00:00:00.000Z');");
  } finally {
    db.close();
  }
}

/**
 * Schema 4 ledger in WAL journal mode with LIVE, uncheckpointed -wal/-shm frames.
 * Built by copying db+wal+shm while the source connection is still open (the standard
 * file-level consistent snapshot), then closing the source.
 */
function buildSchema4WalFixture(root: string, scratch: string): void {
  const srcDir = join(scratch, 'wal-src');
  mkdirSync(srcDir, { recursive: true });
  const srcPath = join(srcDir, 'ledger.db');
  const src = new DatabaseSync(srcPath);
  const state = join(root, '.mlstack');
  try {
    src.exec('PRAGMA journal_mode=WAL;');
    src.exec(SCHEMA_V2_FIXTURE);
    src.exec("INSERT INTO meta VALUES('schema_version', '4');");
    src.exec("INSERT INTO meta VALUES('project', '{\"id\":\"project-future-wal\",\"name\":\"future-wal\"}');");
    src.exec("INSERT INTO studies VALUES('study-future-wal', '{\"id\":\"study-future-wal\",\"title\":\"Future WAL study\"}');");
    src.exec("INSERT INTO events(id, type, aggregate_id, payload, created_at) VALUES('evt-future-wal-1', 'study.created', 'study-future-wal', '{\"title\":\"Future WAL study\"}', '2026-12-27T00:00:00.000Z');");
    src.exec("INSERT INTO events(id, type, aggregate_id, payload, created_at) VALUES('evt-future-wal-2', 'run.completed', 'run-future-wal-1', '{\"value\":0.5}', '2026-12-27T00:00:01.000Z');");
    assert.equal((src.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
    assert.ok(existsSync(srcPath + '-wal'), 'fixture must have live WAL frames before copy');
    mkdirSync(state, { recursive: true });
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(srcPath + suffix)) cpSync(srcPath + suffix, join(state, 'ledger.db' + suffix));
    }
  } finally {
    src.close();
  }
}

interface Schema2Fixture {
  projectId: string;
  studyId: string;
  baselineRunIds: string[];
  candidateRunIds: string[];
  approvalDigest: string;
  immutableDigest: string;
  baselineSourceDigest: string;
  candidateSourceDigest: string;
  eventTypes: string[];
}

/**
 * Realistic schema 2 ledger: one project, one autonomous study (config with
 * approved_at/approval_digest, post-promotion baseline pointers), four completed runs
 * (two baseline seeds, two candidate seeds) with provenance + summary metrics, two jobs,
 * one comparison, one eval_peek, and seven events including study.comparison_decided and
 * study.candidate_promoted. Metrics snapshot files sit beside the ledger so offline
 * replay (defaultPromotionComparison -> metricPoints) reads real evidence from disk.
 */
function buildSchema2Fixture(root: string): Schema2Fixture {
  const state = join(root, '.mlstack');
  mkdirSync(state, { recursive: true });

  const projectId = 'project-mig-001';
  const studyId = 'study-mig-001';
  const baselineRunIds = ['run-base-1', 'run-base-2'];
  const candidateRunIds = ['run-cand-1', 'run-cand-2'];
  const approvalDigest = 'b'.repeat(64);
  const immutableDigest = 'a'.repeat(64);
  const baselineSourceDigest = '1'.repeat(64);
  const candidateSourceDigest = '2'.repeat(64);
  const splitDigest = 'split-digest-bench-v1-val';

  const study: Study = {
    id: studyId,
    title: 'Migration rehearsal study',
    hypothesis: 'A tuned candidate beats the baseline across matched seeds',
    created_at: T0,
    mode: 'autonomous',
    status: 'active',
    protocol_epoch: 1,
    base_ref: null,
    // Post-promotion pointers, exactly as promoteCandidate leaves them.
    root_run_id: candidateRunIds[0]!,
    baseline_run_ids: [...candidateRunIds],
    original_baseline_run_ids: [...baselineRunIds],
    config: {
      command_template: ['python3', 'train.py'],
      metric: 'val_loss',
      direction: 'minimize',
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.py'],
      immutable_digest: immutableDigest,
      max_runs: 50,
      max_wall_time_sec: 300,
      max_total_wall_time_sec: 3600,
      promote_after_seeds: 2,
      promote_require_ci: false,
      auto_promote: false,
      approved_at: T0,
      approval_digest: approvalDigest,
    },
  };

  const makeRun = (id: string, seed: number, value: number, sourceDigest: string, lr: number): Run => ({
    id,
    study_id: studyId,
    kind: 'managed',
    spec: {
      name: id,
      command: ['python3', 'train.py', '--lr', String(lr)],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'cross_entropy' },
      timeout_seconds: 300,
      metrics_file: 'metrics.jsonl',
      source_files: ['train.py'],
      seed,
      parameters: { lr },
      split_digest: splitDigest,
    },
    provenance: {
      source_digest: sourceDigest,
      files: ['train.py'],
      git_commit: '1111111',
      git_dirty: false,
      platform: 'linux',
      captured_at: T0,
    },
    status: 'completed',
    ingestion: 'complete',
    ingestion_error: null,
    approval_digest: `appr-${id}`,
    approved_at: T0,
    created_at: T0,
    parent_run_id: null,
    protocol_epoch: 1,
    summary_metrics: { primary_final: value, primary_best: value, wall_time_sec: 10 },
    mlflow: null,
    mlflow_error: null,
  });

  const runs = [
    makeRun(baselineRunIds[0]!, 1, 0.70, baselineSourceDigest, 0.01),
    makeRun(baselineRunIds[1]!, 2, 0.72, baselineSourceDigest, 0.01),
    makeRun(candidateRunIds[0]!, 1, 0.40, candidateSourceDigest, 0.001),
    makeRun(candidateRunIds[1]!, 2, 0.42, candidateSourceDigest, 0.001),
  ];

  const jobs: Job[] = [
    {
      id: 'job-base-1', run_id: baselineRunIds[0]!, status: 'exited', worker: null, child: null,
      created_at: T0, started_at: T0, finished_at: T0, heartbeat_at: null, exit_code: 0,
      signal: null, reason: null, cancel_requested: false,
    },
    {
      id: 'job-cand-1', run_id: candidateRunIds[0]!, status: 'exited', worker: null, child: null,
      created_at: T0, started_at: T0, finished_at: T0, heartbeat_at: null, exit_code: 0,
      signal: null, reason: null, cancel_requested: false,
    },
  ];

  const comparison = {
    id: 'cmp-1',
    created_at: T0,
    run_ids: [baselineRunIds[0]!, candidateRunIds[0]!],
    metric: 'val_loss',
    compatibility: 'comparable',
    comparability_tier: 'strict_matched',
    reasons: [],
    values: [
      { run_id: baselineRunIds[0]!, metric: 'val_loss', value: 0.70, step: 2 },
      { run_id: candidateRunIds[0]!, metric: 'val_loss', value: 0.40, step: 2 },
    ],
    delta: -0.30,
    interpretation: 'candidate improved over baseline',
  };

  const events: Array<[string, string, string, unknown]> = [
    ['evt-1', 'study.created', studyId, { title: 'Migration rehearsal study' }],
    ['evt-2', 'run.completed', baselineRunIds[0]!, { value: 0.70 }],
    ['evt-3', 'run.completed', baselineRunIds[1]!, { value: 0.72 }],
    ['evt-4', 'study.comparison_decided', studyId, {
      version: 1,
      protocol_epoch: 1,
      gate: {
        eligible: true,
        promotion_kind: 'competitive_promotion',
        candidate_run_ids: candidateRunIds,
        baseline_run_ids: baselineRunIds,
        delta: -0.30,
      },
    }],
    ['evt-5', 'study.candidate_promoted', studyId, {
      protocol_epoch: 1,
      promotion_kind: 'competitive_promotion',
      readiness: 'ready_with_warnings',
      previous_root_run_id: baselineRunIds[0]!,
      previous_baseline_run_ids: baselineRunIds,
      promoted_run_id: candidateRunIds[0]!,
      candidate_run_ids: candidateRunIds,
      observed_distinct_seeds: 2,
      required_seeds: 2,
      delta: -0.30,
    }],
    ['evt-6', 'run.completed', candidateRunIds[0]!, { value: 0.40 }],
    ['evt-7', 'run.completed', candidateRunIds[1]!, { value: 0.42 }],
  ];

  const db = new DatabaseSync(join(state, 'ledger.db'));
  try {
    db.exec('PRAGMA journal_mode=DELETE;');
    db.exec(SCHEMA_V2_FIXTURE);
    db.exec("INSERT INTO meta VALUES('schema_version', '2');");
    db.prepare('INSERT INTO meta VALUES(?, ?)').run('project', JSON.stringify({
      id: projectId, name: 'migration-rehearsal', root_at_creation: root, created_at: T0,
    }));
    db.prepare('INSERT INTO meta VALUES(?, ?)').run('research_note', 'keep-me-through-migration');
    db.prepare('INSERT INTO studies(id, data) VALUES(?, ?)').run(study.id, JSON.stringify(study));
    for (const run of runs) {
      db.prepare('INSERT INTO runs(id, data) VALUES(?, ?)').run(run.id, JSON.stringify(run));
    }
    for (const job of jobs) {
      db.prepare('INSERT INTO jobs(id, run_id, data) VALUES(?, ?, ?)').run(job.id, job.run_id, JSON.stringify(job));
    }
    db.prepare('INSERT INTO comparisons(id, data) VALUES(?, ?)').run(comparison.id, JSON.stringify(comparison));
    for (const [eventId, type, aggregateId, payload] of events) {
      db.prepare('INSERT INTO events(id, type, aggregate_id, payload, created_at) VALUES(?, ?, ?, ?, ?)')
        .run(eventId, type, aggregateId, JSON.stringify(payload), T0);
    }
    db.prepare('INSERT INTO eval_peeks(split_key, dataset_version, split_digest, split_role, peek_count, first_peeked_at, last_peeked_at, run_ids) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
      .run('peek-key-1', 'bench-v1', splitDigest, 'validation', 4, T0, T0, JSON.stringify(runs.map(r => r.id)));
  } finally {
    db.close();
  }

  // Metrics evidence on disk, consumed by offline replay (metricPoints/finalPrimaryMetric).
  for (const run of runs) {
    const runDir = join(state, 'runs', run.id);
    mkdirSync(runDir, { recursive: true });
    const value = run.summary_metrics!.primary_final!;
    writeFileSync(join(runDir, 'metrics.snapshot.json'), JSON.stringify({
      schema_version: 1,
      metrics: [
        { name: 'val_loss', step: 1, value: value + 0.5 },
        { name: 'val_loss', step: 2, value },
      ],
    }));
  }

  return {
    projectId,
    studyId,
    baselineRunIds,
    candidateRunIds,
    approvalDigest,
    immutableDigest,
    baselineSourceDigest,
    candidateSourceDigest,
    eventTypes: events.map(([, type]) => type),
  };
}

// ---------------------------------------------------------------------------
// 1. Newer-schema (v4) refusal — DELETE journal mode, all three open modes
// ---------------------------------------------------------------------------
test('R6-4: schema 4 refusal under DELETE journal mode preserves bytes, rows and directory in all three open modes', t => {
  const root = makeRoot(t, 'mlstack-r6-refuse-delete-');
  buildSchema4DeleteFixture(root);
  const state = join(root, '.mlstack');
  const dbPath = join(state, 'ledger.db');

  const before = snapshotLogical(dbPath);
  assert.equal(before.schema_version, '4');
  const filesBefore = dirBytes(state);

  for (const [label, options] of [['writable', {}], ['readOnly', { readOnly: true }], ['snapshot', { snapshot: true }]] as const) {
    assert.throws(() => new Store(root, options), /Unsupported ledger schema version 4/, `${label} open must refuse`);
    assertDirBytesEqual(filesBefore, dirBytes(state), `${label} refusal`);
    const after = snapshotLogical(dbPath);
    assert.equal(after.schema_version, '4', `${label}: version must stay 4`);
    assert.equal(after.journal_mode, 'delete', `${label}: journal mode must stay DELETE`);
    assert.deepEqual(preservedRows(after), preservedRows(before), `${label}: logical rows must be intact`);
    assert.deepEqual(after.tables, before.tables, `${label}: schema tables must be unchanged`);
  }
});

// ---------------------------------------------------------------------------
// 2. Newer-schema (v4) refusal — live WAL mode, read-only and snapshot opens
// ---------------------------------------------------------------------------
test('R6-4: schema 4 refusal under live WAL mode — read-only and snapshot opens preserve every byte', t => {
  const root = makeRoot(t, 'mlstack-r6-refuse-wal-ro-');
  const scratch = makeRoot(t, 'mlstack-r6-refuse-wal-ro-scratch-');
  buildSchema4WalFixture(root, scratch);
  const state = join(root, '.mlstack');
  const dbPath = join(state, 'ledger.db');
  assert.ok(existsSync(dbPath + '-wal') && existsSync(dbPath + '-shm'), 'fixture must have live WAL sidecars');

  const before = snapshotLogical(dbPath);
  assert.equal(before.schema_version, '4');
  assert.equal(before.journal_mode, 'wal');
  const filesBefore = dirBytes(state);

  for (const [label, options] of [['readOnly', { readOnly: true }], ['snapshot', { snapshot: true }]] as const) {
    assert.throws(() => new Store(root, options), /Unsupported ledger schema version 4/, `${label} open must refuse`);
    assertDirBytesEqual(filesBefore, dirBytes(state), `${label} refusal over live WAL`);
    const after = snapshotLogical(dbPath);
    assert.equal(after.schema_version, '4');
    assert.equal(after.journal_mode, 'wal', `${label}: journal mode must stay WAL`);
    assert.deepEqual(preservedRows(after), preservedRows(before), `${label}: logical rows (including WAL-resident events) must be intact`);
  }
});

// ---------------------------------------------------------------------------
// 3. Newer-schema (v4) refusal — live WAL mode, writable open
// ---------------------------------------------------------------------------
test('R6-4: schema 4 refusal under live WAL mode — writable open refuses with version error and preserves logical rows and journal mode', t => {
  const root = makeRoot(t, 'mlstack-r6-refuse-wal-rw-');
  const scratch = makeRoot(t, 'mlstack-r6-refuse-wal-rw-scratch-');
  buildSchema4WalFixture(root, scratch);
  const state = join(root, '.mlstack');
  const dbPath = join(state, 'ledger.db');

  const before = snapshotLogical(dbPath);
  const filesBefore = dirBytes(state);

  assert.throws(() => new Store(root), /Unsupported ledger schema version 4/);

  const after = snapshotLogical(dbPath);
  assert.equal(after.schema_version, '4', 'version must stay 4');
  assert.equal(after.journal_mode, 'wal', 'journal mode must stay WAL');
  assert.deepEqual(preservedRows(after), preservedRows(before), 'logical rows (including WAL-resident events) must be intact');
  assert.deepEqual(after.tables, before.tables, 'schema tables must be unchanged');
  assert.deepEqual(after.triggers, before.triggers, 'triggers must be unchanged');

  // Record the file-level outcome (see the TODO bug test below).
  const filesAfter = dirBytes(state);
  for (const name of [...new Set([...Object.keys(filesBefore), ...Object.keys(filesAfter)])].sort()) {
    const b = filesBefore[name];
    const a = filesAfter[name];
    if (!b) t.diagnostic(`file ${name}: created (${a!.length} bytes) by refused writable open`);
    else if (!a) t.diagnostic(`file ${name}: DELETED (was ${b.length} bytes) by refused writable open`);
    else if (!b.equals(a)) t.diagnostic(`file ${name}: changed ${b.length} -> ${a.length} bytes by refused writable open`);
    else t.diagnostic(`file ${name}: identical (${b.length} bytes)`);
  }
});

// ---------------------------------------------------------------------------
// 4. Reproduced bug tripwire — refused writable open of a live-WAL ledger
// ---------------------------------------------------------------------------
test('R6-4: a refused writable open of a live-WAL ledger leaves all database and sidecar files byte-identical', t => {
  const root = makeRoot(t, 'mlstack-r6-refuse-wal-rw-bug-');
  const scratch = makeRoot(t, 'mlstack-r6-refuse-wal-rw-bug-scratch-');
  buildSchema4WalFixture(root, scratch);
  const state = join(root, '.mlstack');
  const dbPath = join(state, 'ledger.db');

  const filesBefore = dirBytes(state);
  assert.throws(() => new Store(root), /Unsupported ledger schema version 4/);
  assertDirBytesEqual(filesBefore, dirBytes(state), 'refused writable open over live WAL must not modify any file');
  assert.ok(existsSync(dbPath + '-wal'), 'WAL sidecar must survive a refused open');
});

// ---------------------------------------------------------------------------
// 5. Genuinely empty database vs populated database missing the meta table
// ---------------------------------------------------------------------------
test('R6-4: a genuinely empty database initializes schema 3 cleanly', t => {
  const root = makeRoot(t, 'mlstack-r6-empty-');
  const store = new Store(root);
  t.after(() => closeQuietly(() => store.close()));
  assert.equal(store.getMeta('schema_version'), '3');
  const indexes = (store.db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name LIKE 'idx_%' ORDER BY name").all() as { name: string }[]).map(r => r.name);
  assert.deepEqual(indexes, V3_INDEX_NAMES);
  const migrations = (store.db.prepare('SELECT version, name FROM migrations ORDER BY version').all() as { version: number; name: string }[]).map(r => ({ version: r.version, name: r.name }));
  assert.deepEqual(migrations, [{ version: 3, name: 'v3_json_indexes_and_migrations_table' }]);
  assert.ok(store.project.id.startsWith('project-'), 'fresh project identity must be created');
  store.close();

  for (const [label, options] of [['readOnly', { readOnly: true }], ['snapshot', { snapshot: true }]] as const) {
    const reopened = new Store(root, options);
    assert.equal(reopened.getMeta('schema_version'), '3', `${label} reopen must see schema 3`);
    reopened.close();
  }
});

test('R6-4: a populated database missing the meta table is refused without mutating files', t => {
  const root = makeRoot(t, 'mlstack-r6-no-meta-');
  const state = join(root, '.mlstack');
  mkdirSync(state, { recursive: true });
  const dbPath = join(state, 'ledger.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=DELETE;');
    db.exec('CREATE TABLE studies(id TEXT PRIMARY KEY, data TEXT NOT NULL);');
    db.exec("INSERT INTO studies VALUES('study-legacy', '{\"id\":\"study-legacy\",\"title\":\"Legacy\"}');");
    db.exec('CREATE TABLE runs(id TEXT PRIMARY KEY, data TEXT NOT NULL);');
    db.exec("INSERT INTO runs VALUES('run-legacy', '{\"id\":\"run-legacy\"}');");
  } finally {
    db.close();
  }
  const before = snapshotLogical(dbPath);
  assert.equal(before.schema_version, null, 'fixture has no meta table');
  const filesBefore = dirBytes(state);

  assert.throws(() => new Store(root), /missing MLStack metadata table/i);
  assertDirBytesEqual(filesBefore, dirBytes(state), 'refused populated-missing-meta open must leave files unchanged');
  const after = snapshotLogical(dbPath);
  assert.deepEqual(after.studies, before.studies, 'study rows preserved bit-for-bit');
  assert.deepEqual(after.runs, before.runs, 'run rows preserved bit-for-bit');
});

// ---------------------------------------------------------------------------
// 6. Schema 2 -> 3 upgrade on a copy + offline replay (no grant inference)
// ---------------------------------------------------------------------------
test('R6-4: schema 2 -> 3 upgrade on a copy preserves IDs, decisions, digests and event order; offline replay succeeds without inferring external grants', t => {
  const originRoot = makeRoot(t, 'mlstack-r6-migrate-origin-');
  const workRoot = join(makeRoot(t, 'mlstack-r6-migrate-work-'), 'copy');
  const grantDir = makeRoot(t, 'mlstack-r6-grants-');
  const fixture = buildSchema2Fixture(originRoot);
  copyRoot(originRoot, workRoot);

  const originBefore = snapshotLogical(join(originRoot, '.mlstack', 'ledger.db'));
  assert.equal(originBefore.schema_version, '2');
  const workBefore = snapshotLogical(join(workRoot, '.mlstack', 'ledger.db'));
  assert.deepEqual(preservedRows(workBefore), preservedRows(originBefore), 'copy must start identical to origin');

  // Trigger the upgrade on the COPY only.
  const store = new Store(workRoot);
  t.after(() => closeQuietly(() => store.close()));
  assert.equal(store.getMeta('schema_version'), '3');

  const workAfter = snapshotLogical(join(workRoot, '.mlstack', 'ledger.db'));
  assert.equal(workAfter.schema_version, '3');
  assert.deepEqual(preservedRows(workAfter), preservedRows(workBefore), 'all rows, decisions, digests and event payloads must survive bit-for-bit');
  assert.deepEqual(workAfter.events.map(e => e[0]), workBefore.events.map(e => e[0]), 'event seq values must be preserved');
  assert.deepEqual(workAfter.events.map(e => e[2]), fixture.eventTypes, 'event type ordering must be preserved');
  assert.deepEqual(workAfter.migrations.map(m => [m[0], m[1]]), [[3, 'v3_json_indexes_and_migrations_table']], 'exactly one v3 migration record');
  assert.deepEqual(workAfter.indexes.filter(n => n.startsWith('idx_')).sort(), V3_INDEX_NAMES, 'v3 JSON indexes must exist');

  // Explicit digest / ID spot checks (bit-for-bit equality is asserted above).
  const study = store.study(fixture.studyId);
  assert.equal(study.config!.approval_digest, fixture.approvalDigest);
  assert.equal(study.config!.immutable_digest, fixture.immutableDigest);
  assert.equal(study.config!.approved_at, T0);
  assert.equal(store.project.id, fixture.projectId, 'project ID must be preserved, not re-minted');
  assert.equal(store.getMeta('research_note'), 'keep-me-through-migration', 'unrelated meta keys must survive');
  for (const runId of [...fixture.baselineRunIds, ...fixture.candidateRunIds]) {
    assert.equal(store.run(runId).approval_digest, `appr-${runId}`);
  }
  assert.equal(store.run(fixture.baselineRunIds[0]!).provenance!.source_digest, fixture.baselineSourceDigest);
  assert.equal(store.run(fixture.candidateRunIds[0]!).provenance!.source_digest, fixture.candidateSourceDigest);
  store.close();

  // The origin copy must be untouched.
  const originAfter = snapshotLogical(join(originRoot, '.mlstack', 'ledger.db'));
  assert.equal(originAfter.schema_version, '2', 'origin ledger must remain schema 2 (upgrade ran on a copy)');
  assert.deepEqual(preservedRows(originAfter), preservedRows(originBefore));

  // Offline replay through a READ-ONLY store on the migrated copy.
  const ro = new Store(workRoot, { readOnly: true });
  t.after(() => closeQuietly(() => ro.close()));

  const groups = resolveStudyBaselineAndPromotedGroups(ro, fixture.studyId);
  assert.deepEqual(groups, {
    epoch: 1,
    baselineRunIds: fixture.baselineRunIds,
    promotedRunIds: fixture.candidateRunIds,
    promotedRepresentativeRunId: fixture.candidateRunIds[0]!,
  });

  const gate = evaluatePromotionGate(ro, fixture.studyId, fixture.candidateRunIds, fixture.baselineRunIds);
  assert.equal(gate.eligible, true, `gate must replay as eligible; reasons: ${gate.reasons.join('; ')}`);
  assert.equal(gate.promoted_run_id, fixture.candidateRunIds[0]!);
  assert.equal(gate.promotion_kind, 'competitive_promotion');
  assert.equal(gate.observed_distinct_seeds, 2);
  assert.ok(gate.delta !== null && Math.abs(gate.delta - -0.30) < 1e-9, `delta must replay as -0.30, got ${gate.delta}`);
  ro.close();

  // Never infer an external study grant from legacy ledger fields: the study config
  // carries approved_at/approval_digest, but with no external grant file the verification
  // must fail closed with missing_external_grant.
  const grantStore = new Store(workRoot, { readOnly: true });
  t.after(() => closeQuietly(() => grantStore.close()));
  const grantStudy = grantStore.study(fixture.studyId);
  grantStore.close();
  const verification = verifyStudyGrantAuthority(workRoot, grantStudy, {
    expectedApprovalDigest: fixture.approvalDigest,
    overrideDir: grantDir,
  });
  assert.equal(verification.ok, false);
  assert.equal(verification.status, 'missing_external_grant');
  assert.equal(verification.external_grant_verified, false);
  assert.equal(verification.external_record, null);
});

// ---------------------------------------------------------------------------
// 7. Interrupted migration, backup & restore, clean retry
// ---------------------------------------------------------------------------
test('R6-4: interrupted migration rolls back cleanly; backup restore retries to a clean v3 upgrade', t => {
  const root = makeRoot(t, 'mlstack-r6-interrupt-');
  const backupRoot = join(makeRoot(t, 'mlstack-r6-interrupt-backup-'), 'backup');
  const fixture = buildSchema2Fixture(root);
  const dbPath = join(root, '.mlstack', 'ledger.db');

  // Clean backup copy of the schema 2 ledger BEFORE any upgrade attempt.
  copyRoot(root, backupRoot);
  const pristine = snapshotLogical(dbPath);
  assert.equal(pristine.schema_version, '2');

  // Inject a deterministic mid-migration failure: abort the v3 migration-record insert.
  const injector = new DatabaseSync(dbPath);
  try {
    injector.exec(`CREATE TRIGGER fail_v3_migration BEFORE INSERT ON migrations
      WHEN NEW.version = 3 BEGIN SELECT RAISE(ABORT, 'injected v3 migration failure'); END;`);
  } finally {
    injector.close();
  }
  const preFailure = snapshotLogical(dbPath);
  assert.deepEqual(preFailure.triggers, ['fail_v3_migration']);

  // The interrupted open must throw and roll back the whole migration transaction.
  assert.throws(() => new Store(root), /injected v3 migration failure/);

  const afterFailure = snapshotLogical(dbPath);
  assert.equal(afterFailure.schema_version, '2', 'schema version must stay 2 after interrupted migration');
  assert.deepEqual(afterFailure.migrations, [], 'zero partial migration records may survive');
  assert.deepEqual(afterFailure.indexes.filter(n => n.startsWith('idx_')), [], 'no v3 indexes may survive');
  assert.deepEqual(preservedRows(afterFailure), preservedRows(preFailure), 'all existing rows/events must be untouched');
  assert.deepEqual(afterFailure.triggers, ['fail_v3_migration'], 'the injected trigger itself persists');
  t.diagnostic(`journal_mode across interrupted migration: ${pristine.journal_mode} -> ${afterFailure.journal_mode} (logical content is unchanged)`);

  // Restore the clean backup and retry: the upgrade must complete cleanly.
  rmSync(root, { recursive: true, force: true });
  copyRoot(backupRoot, root);
  const restored = snapshotLogical(dbPath);
  assert.equal(restored.schema_version, '2');
  assert.deepEqual(restored.triggers, [], 'restored backup must not contain the injected trigger');
  assert.deepEqual(preservedRows(restored), preservedRows(pristine), 'restored backup must match the pristine fixture');

  const store = new Store(root);
  t.after(() => closeQuietly(() => store.close()));
  assert.equal(store.getMeta('schema_version'), '3', 'retry must upgrade cleanly to v3');
  const afterRetry = snapshotLogical(dbPath);
  assert.deepEqual(afterRetry.migrations.map(m => [m[0], m[1]]), [[3, 'v3_json_indexes_and_migrations_table']], 'exactly one v3 migration record after retry');
  assert.deepEqual(afterRetry.indexes.filter(n => n.startsWith('idx_')).sort(), V3_INDEX_NAMES);
  assert.deepEqual(preservedRows(afterRetry), preservedRows(pristine), 'IDs, decisions, digests and events must survive the restore + retry');
  assert.deepEqual(afterRetry.events.map(e => e[2]), fixture.eventTypes, 'event ordering must survive');
  assert.equal(store.project.id, fixture.projectId);
  assert.equal(store.study(fixture.studyId).config!.approval_digest, fixture.approvalDigest);
  store.close();

  // Clean reopen in read-only and snapshot modes.
  for (const [label, options] of [['readOnly', { readOnly: true }], ['snapshot', { snapshot: true }]] as const) {
    const reopened = new Store(root, options);
    assert.equal(reopened.getMeta('schema_version'), '3', `${label} reopen must see schema 3`);
    assert.equal(reopened.project.id, fixture.projectId, `${label} reopen must preserve the project ID`);
    assert.equal(reopened.study(fixture.studyId).config!.approval_digest, fixture.approvalDigest);
    const seqs = reopened.events({ limit: 500 }).map(e => e.seq);
    assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7], `${label} reopen must preserve event sequence integrity`);
    reopened.close();
  }

  // The backup itself must remain an untouched schema 2 ledger.
  const backupAfter = snapshotLogical(join(backupRoot, '.mlstack', 'ledger.db'));
  assert.equal(backupAfter.schema_version, '2');
  assert.deepEqual(preservedRows(backupAfter), preservedRows(pristine));
});

// ---------------------------------------------------------------------------
// 8. Active reader during migration (WAL) + post-migration read-only/snapshot inspection
// ---------------------------------------------------------------------------
test('R6-4: an active reader during WAL migration keeps its snapshot; post-migration read-only and snapshot inspection preserve IDs, digests and event sequence', t => {
  const root = makeRoot(t, 'mlstack-r6-active-reader-');
  const fixture = buildSchema2Fixture(root);
  const dbPath = join(root, '.mlstack', 'ledger.db');
  const pristine = snapshotLogical(dbPath);

  // Put the fixture into WAL mode WITHOUT migrating (raw pragma; clean close checkpoints
  // and removes the -wal file but the WAL journal mode persists in the DB header).
  const walConverter = new DatabaseSync(dbPath);
  try {
    walConverter.exec('PRAGMA journal_mode=WAL;');
    assert.equal((walConverter.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
  } finally {
    walConverter.close();
  }

  // Active reader: a second connection holding an open read transaction (pinned snapshot).
  const reader = new DatabaseSync(dbPath);
  t.after(() => closeQuietly(() => reader.close()));
  reader.exec('BEGIN');
  const readerVersion = () => (reader.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }).value;
  assert.equal(readerVersion(), '2', 'reader snapshot starts at schema 2');

  // The writable open migrates while the reader holds its snapshot (WAL allows this).
  const store = new Store(root);
  t.after(() => closeQuietly(() => store.close()));
  assert.equal(store.getMeta('schema_version'), '3', 'migration must succeed with an active reader');
  assert.equal(readerVersion(), '2', 'active reader must keep its pre-migration snapshot');
  const readerEventCount = (reader.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
  assert.equal(readerEventCount, 7, 'reader snapshot must keep the pre-migration event count');
  reader.exec('ROLLBACK');
  reader.close();
  store.close();

  // Post-migration inspection through read-only and snapshot opens.
  for (const [label, options] of [['readOnly', { readOnly: true }], ['snapshot', { snapshot: true }]] as const) {
    const inspect = new Store(root, options);
    assert.equal(inspect.getMeta('schema_version'), '3', `${label}: schema 3 expected`);
    assert.equal(inspect.project.id, fixture.projectId, `${label}: project ID preserved`);
    const study = inspect.study(fixture.studyId);
    assert.equal(study.config!.approval_digest, fixture.approvalDigest, `${label}: approval digest preserved`);
    assert.equal(study.config!.immutable_digest, fixture.immutableDigest, `${label}: immutable digest preserved`);
    assert.deepEqual(study.baseline_run_ids, fixture.candidateRunIds, `${label}: baseline pointers preserved`);
    assert.deepEqual(study.original_baseline_run_ids, fixture.baselineRunIds, `${label}: original baseline preserved`);
    for (const runId of [...fixture.baselineRunIds, ...fixture.candidateRunIds]) {
      const run = inspect.run(runId);
      assert.equal(run.approval_digest, `appr-${runId}`, `${label}: run ${runId} digest preserved`);
      assert.ok(run.provenance?.source_digest, `${label}: run ${runId} provenance preserved`);
    }
    const events = inspect.events({ limit: 500 });
    assert.deepEqual(events.map(e => e.seq), [1, 2, 3, 4, 5, 6, 7], `${label}: event sequence integrity`);
    assert.deepEqual(events.map(e => e.type), fixture.eventTypes, `${label}: event type order preserved`);
    inspect.close();
  }

  // Full logical comparison against the pristine pre-migration fixture.
  const final = snapshotLogical(dbPath);
  assert.equal(final.schema_version, '3');
  assert.deepEqual(preservedRows(final), preservedRows(pristine), 'all rows must match the pristine fixture bit-for-bit');
  assert.deepEqual(final.migrations.map(m => [m[0], m[1]]), [[3, 'v3_json_indexes_and_migrations_table']]);
});

// ---------------------------------------------------------------------------
// 9. H13 / Neon #4: sqliteX foreign table refused (GLOB vs LIKE wildcard bypass)
//    and -wal / -shm symlinks refused across all open modes
// ---------------------------------------------------------------------------
test('H13: foreign table named sqliteX without meta table is refused without mutating files', t => {
  const root = makeRoot(t, 'mlstack-h13-sqlitex-');
  const state = join(root, '.mlstack');
  mkdirSync(state, { recursive: true });
  const dbPath = join(state, 'ledger.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=DELETE;');
    db.exec('CREATE TABLE sqliteX(id INTEGER PRIMARY KEY, note TEXT NOT NULL);');
    db.exec("INSERT INTO sqliteX VALUES(1, 'foreign-user-data');");
  } finally {
    db.close();
  }
  const filesBefore = dirBytes(state);

  assert.throws(() => new Store(root), /missing MLStack metadata table/i);
  assertDirBytesEqual(filesBefore, dirBytes(state), 'writable refusal on sqliteX table must not mutate files');

  for (const [label, options] of [['readOnly', { readOnly: true }], ['snapshot', { snapshot: true }]] as const) {
    assert.throws(() => new Store(root, options), /metadata table is missing/i, `${label} must refuse foreign sqliteX DB`);
    assertDirBytesEqual(filesBefore, dirBytes(state), `${label} refusal on sqliteX table must not mutate files`);
  }
});

test('H13: symlinks at ledger.db-wal or ledger.db-shm are refused in writable, readOnly, and snapshot opens', t => {
  const root = makeRoot(t, 'mlstack-h13-sidecar-symlink-');
  const decoyDir = makeRoot(t, 'mlstack-h13-decoy-');
  const decoyFile = join(decoyDir, 'decoy.bin');
  writeFileSync(decoyFile, 'do-not-follow');

  const initStore = new Store(root);
  initStore.close();
  const dbPath = join(root, '.mlstack', 'ledger.db');
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);

  // Symlink at ledger.db-wal
  symlinkSync(decoyFile, `${dbPath}-wal`);
  for (const [label, options] of [['writable', {}], ['readOnly', { readOnly: true }], ['snapshot', { snapshot: true }]] as const) {
    assert.throws(
      () => new Store(root, options),
      /ledger\.db-wal must be a regular file, not a symlink/i,
      `${label} must refuse -wal symlink`,
    );
  }
  rmSync(`${dbPath}-wal`, { force: true });

  // Dangling symlink at ledger.db-shm
  symlinkSync(join(decoyDir, 'missing-target.shm'), `${dbPath}-shm`);
  for (const [label, options] of [['writable', {}], ['readOnly', { readOnly: true }], ['snapshot', { snapshot: true }]] as const) {
    assert.throws(
      () => new Store(root, options),
      /ledger\.db-shm must be a regular file, not a symlink/i,
      `${label} must refuse -shm symlink`,
    );
  }
  rmSync(`${dbPath}-shm`, { force: true });
});

// ---------------------------------------------------------------------------
// 10. M2: read-only / snapshot v4 WAL refusal with absent -shm NEVER creates -shm
// ---------------------------------------------------------------------------
test('M2: read-only and snapshot refusal of a schema 4 WAL ledger with absent -shm never creates -shm', t => {
  const root = makeRoot(t, 'mlstack-m2-v4-wal-no-shm-');
  const scratch = makeRoot(t, 'mlstack-m2-v4-wal-no-shm-scratch-');
  buildSchema4WalFixture(root, scratch);
  const state = join(root, '.mlstack');
  const dbPath = join(state, 'ledger.db');

  // Remove -shm so only ledger.db and live ledger.db-wal remain.
  rmSync(`${dbPath}-shm`, { force: true });
  assert.equal(existsSync(dbPath), true);
  assert.equal(existsSync(`${dbPath}-wal`), true);
  assert.equal(existsSync(`${dbPath}-shm`), false);

  const filesBefore = dirBytes(state);

  for (const [label, options] of [['readOnly', { readOnly: true }], ['snapshot', { snapshot: true }], ['writable', {}]] as const) {
    assert.throws(() => new Store(root, options), /Unsupported ledger schema version 4/, `${label} must refuse v4 WAL`);
    assert.equal(existsSync(`${dbPath}-shm`), false, `${label} refusal must NOT create ledger.db-shm`);
    assertDirBytesEqual(filesBefore, dirBytes(state), `${label} refusal with absent -shm must preserve all bytes`);
  }
});

// ---------------------------------------------------------------------------
// 11. H13 re-review: serialized BEGIN IMMEDIATE init closes TOCTOU race with concurrent writers
// ---------------------------------------------------------------------------
test('H13 re-review: writable Store open serializes schema compatibility check and init inside BEGIN IMMEDIATE against concurrent foreign writer', async t => {
  const root = makeRoot(t, 'mlstack-h13-concurrent-race-');
  const state = join(root, '.mlstack');
  mkdirSync(state, { recursive: true });
  const dbPath = join(state, 'ledger.db');

  // Create an empty DELETE-mode database, then hold an uncommitted BEGIN IMMEDIATE
  // transaction that creates a foreign table without MLStack's meta table.
  // While uncommitted, probeExistingLedger sees an empty DB, forcing the real check to happen
  // inside Store's serialized BEGIN IMMEDIATE transaction after our foreign writer commits.
  const foreignWriter = new DatabaseSync(dbPath);
  t.after(() => closeQuietly(() => foreignWriter.close()));
  foreignWriter.exec('PRAGMA journal_mode=DELETE;');
  foreignWriter.exec('BEGIN IMMEDIATE;');
  foreignWriter.exec('CREATE TABLE foreign_app_data(id INTEGER PRIMARY KEY, val TEXT NOT NULL);');
  foreignWriter.exec("INSERT INTO foreign_app_data VALUES (1, 'must-not-be-adopted');");

  const storeModuleUrl = pathToFileURL(join(import.meta.dirname, '..', 'store.js')).href;
  const childScript = [
    `import { Store } from ${JSON.stringify(storeModuleUrl)};`,
    `const s = new Store(${JSON.stringify(root)});`,
    's.close();',
  ].join('\n');

  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr += String(chunk);
  });

  // Give the child process time to pass probeExistingLedger and block on BEGIN IMMEDIATE.
  await new Promise(resolve => setTimeout(resolve, 250));
  foreignWriter.exec('COMMIT;');
  foreignWriter.close();

  const exitCode = await new Promise<number | null>(resolve => {
    child.once('close', code => resolve(code));
  });
  assert.notEqual(exitCode, 0, 'Store open must fail after concurrent foreign table commits');
  assert.match(stderr, /missing MLStack metadata table/i);

  // Verify foreign DB was NEVER adopted, has no MLStack meta table, and stayed in DELETE journal mode.
  const after = snapshotLogical(dbPath);
  assert.equal(after.schema_version, null);
  assert.equal(after.journal_mode, 'delete');
  assert.deepEqual(after.tables, ['foreign_app_data']);

  // Also verify two concurrent legitimate Store opens on a fresh DB serialize cleanly with identical project ID.
  const freshRoot = makeRoot(t, 'mlstack-h13-concurrent-valid-');
  const openScript = [
    `import { Store } from ${JSON.stringify(storeModuleUrl)};`,
    `const s = new Store(${JSON.stringify(freshRoot)});`,
    'console.log(JSON.stringify({ projectId: s.project.id, version: s.getMeta("schema_version") }));',
    's.close();',
  ].join('\n');

  const runOpen = () =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>(resolve => {
      const proc = spawn(process.execPath, ['--input-type=module', '-e', openScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      proc.stdout.on('data', c => { out += String(c); });
      proc.stderr.on('data', c => { err += String(c); });
      proc.once('close', code => resolve({ code, stdout: out.trim(), stderr: err }));
    });

  const [res1, res2] = await Promise.all([runOpen(), runOpen()]);
  assert.equal(res1.code, 0, `concurrent open 1 failed: ${res1.stderr}`);
  assert.equal(res2.code, 0, `concurrent open 2 failed: ${res2.stderr}`);
  const parsed1 = JSON.parse(res1.stdout) as { projectId: string; version: string };
  const parsed2 = JSON.parse(res2.stdout) as { projectId: string; version: string };
  assert.equal(parsed1.version, '3');
  assert.equal(parsed2.version, '3');
  assert.equal(parsed1.projectId, parsed2.projectId, 'concurrent initializers must agree on project ID');
});

// ---------------------------------------------------------------------------
// 12. M2 re-review: valid live-WAL ledger with absent -shm opened with { snapshot: true }
//     reads WAL-resident rows, NEVER creates .mlstack/ledger.db-shm, and cleans up snapshotDir idempotently
// ---------------------------------------------------------------------------
test('M2 re-review: snapshot open on valid live-WAL ledger with absent -shm reads WAL rows and never creates -shm in .mlstack', t => {
  const srcRoot = makeRoot(t, 'mlstack-m2-valid-wal-src-');
  const dstRoot = makeRoot(t, 'mlstack-m2-valid-wal-dst-');
  const dstState = join(dstRoot, '.mlstack');
  mkdirSync(dstState, { recursive: true });

  // Build a live-WAL v3 ledger with uncheckpointed WAL frames (keep writer open while copying db + -wal).
  const writer = new Store(srcRoot);
  t.after(() => closeQuietly(() => writer.close()));
  const createdStudy = createStudy(writer, 'WAL Snapshot Study', 'Ensure WAL frames are visible without -shm');
  const srcDbPath = writer.dbPath;
  assert.equal(existsSync(`${srcDbPath}-wal`), true, 'live writer must produce -wal sidecar');

  // Copy ONLY ledger.db and ledger.db-wal (deliberately omitting -shm) into dstRoot/.mlstack.
  cpSync(srcDbPath, join(dstState, 'ledger.db'));
  cpSync(`${srcDbPath}-wal`, join(dstState, 'ledger.db-wal'));
  writer.close();

  const dstDbPath = join(dstState, 'ledger.db');
  assert.equal(existsSync(dstDbPath), true);
  assert.equal(existsSync(`${dstDbPath}-wal`), true);
  assert.equal(existsSync(`${dstDbPath}-shm`), false);

  const filesBefore = dirBytes(dstState);

  // Open snapshot Store: must read WAL-resident study without creating .mlstack/ledger.db-shm!
  const snap = new Store(dstRoot, { snapshot: true });
  t.after(() => closeQuietly(() => snap.close()));

  assert.equal(existsSync(`${dstDbPath}-shm`), false, 'open snapshot Store must NOT create .mlstack/ledger.db-shm');
  assertDirBytesEqual(filesBefore, dirBytes(dstState), 'open snapshot Store must leave .mlstack byte-identical');
  assert.equal(snap.getMeta('schema_version'), '3');
  assert.equal(snap.study(createdStudy.id).title, 'WAL Snapshot Study');
  assert.throws(() => snap.setMeta('mutated', 'no'), /read-only/i);

  // Close snapshot Store twice to verify idempotent cleanup and zero sidecar creation.
  snap.close();
  snap.close();
  assert.equal(existsSync(`${dstDbPath}-shm`), false, 'closing snapshot Store must NOT create .mlstack/ledger.db-shm');
  assertDirBytesEqual(filesBefore, dirBytes(dstState), 'closing snapshot Store must leave .mlstack byte-identical');
});

for (const phase of ['before', 'after'] as const) {
  test(`R6-4: SIGKILL ${phase} migration commit preserves WAL evidence and permits one upgrade`, t => {
    const root = makeRoot(t, 'mlstack-r6-crash-');
    const fixture = buildSchema2Fixture(root);
    const path = join(root, '.mlstack', 'ledger.db');
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode=WAL');
    db.close();
    const original = snapshotLogical(path);
    assert.equal(original.schema_version, '2');
    assert.equal(original.journal_mode, 'wal');

    // Intercept only in the disposable process. Force dirty pages into the WAL
    // so the pre-commit crash exercises recovery of actual uncommitted frames.
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      import { Store } from ${JSON.stringify(new URL('../store.js', import.meta.url).href)};
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function(sql) {
        if (sql === 'BEGIN IMMEDIATE') exec.call(this, 'PRAGMA cache_size=1');
        if (sql !== 'COMMIT') return exec.call(this, sql);
        if (!this.prepare('SELECT 1 FROM migrations WHERE version=3').get()) {
          throw new Error('Did not reach the v3 migration');
        }
        if (process.argv[2] === 'after') exec.call(this, sql);
        process.kill(process.pid, 'SIGKILL');
      };
      new Store(process.argv[1]);
    `, root, phase], { encoding: 'utf8', timeout: 15000 });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.ok(readFileSync(path + '-wal').length > 32, 'expected WAL frames after crash');
    const recovered = snapshotLogical(path);
    assert.equal(recovered.schema_version, phase === 'before' ? '2' : '3');
    assert.deepEqual(recovered.migrations.map(row => row[0]), phase === 'before' ? [] : [3]);
    assert.deepEqual(recovered.indexes.filter(n => n.startsWith('idx_')), phase === 'before' ? [] : V3_INDEX_NAMES);
    assert.deepEqual(preservedRows(recovered), preservedRows(original));

    const retry = new Store(root);
    try {
      assert.equal(retry.project.id, fixture.projectId);
      assert.equal(retry.getMeta('schema_version'), '3');
    } finally { retry.close(); }
    const final = snapshotLogical(path);
    assert.deepEqual(final.migrations.map(row => row[0]), [3]);
    assert.deepEqual(preservedRows(final), preservedRows(original));
  });
}
