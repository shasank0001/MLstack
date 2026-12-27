import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const EXPORTER_CLI = resolve(process.cwd(), 'benchmarks/r6-export.mjs');
const SCORECARD_CLI = resolve(process.cwd(), 'benchmarks/r6-scorecard.mjs');

// ---------------------------------------------------------------------------
// Ledger fixture builder -- creates a disposable SQLite ledger with the same
// schema as packages/engine/src/store.ts (SCHEMA_V2 + SCHEMA_V3_INDEXES)
// ---------------------------------------------------------------------------

const LEDGER_SCHEMA = `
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

const DEFAULT_SANDBOX = {
  requested_mode: 'required',
  effective_mode: 'bwrap',
  network_isolated: true,
  cgroups_applied: true,
};

const DEFAULT_GPU_TELEMETRY = {
  samples: 5,
  peak_vram_mib: 2048,
  total_vram_mib: 24576,
  mean_gpu_util_pct: 82,
  last_gpu_util_pct: 80,
  steps_per_sec: 12.5,
  wall_time_sec: 30,
  captured_at: '2026-01-01T00:00:30.000Z',
};

interface FixtureRun {
  id: string;
  study_id: string;
  kind?: 'managed' | 'imported';
  status: 'proposed' | 'approved' | 'active' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  attempt_id?: string;
  dispatch_id?: string;
  parent_run_id?: string | null;
  protocol_epoch?: number;
  protocol?: { dataset: string | null; split: string | null; evaluation: string | null };
  metric?: string;
  direction?: 'maximize' | 'minimize';
  seed?: number;
  timeout_seconds?: number;
  parameters?: Record<string, unknown>;
  job_kind?: 'train' | 'eval' | 'train_eval';
  split_role?: string;
  split_digest?: string;
  wall_time_sec?: number | null;
  gpu_compute_seconds?: number | null;
  summary_steps?: number | null;
  observed_steps?: number | null;
  metrics_evidence?: { run_id: string; kind: 'metrics'; artifact: string; sha256: string; captured_at: string } | null;
  diagnostics?: Record<string, unknown> | null;
  ingestion?: string;
  provenance?: { source_digest: string } | null;
  startup_check?: { enabled: boolean } | null;
  startup_check_report?: { status: 'verified' | 'mismatch' | 'skipped' | 'error' } | null;
  checkpoints?: Array<{ run_id: string; step: number; path: string; sha256: string }>;
  final_evaluation?: { source_digest: string; checkpoint_sha256: string | null; frozen_at: string } | null;
  diff_stats?: { lines_added: number; lines_removed: number; files_changed: number } | null;
  created_at?: string;
}

interface FixtureJob {
  id: string;
  run_id: string;
  status: string;
  started_at?: string | null;
  finished_at?: string | null;
  final_wall_time_sec?: number | null;
  gpu_compute_seconds?: number | null;
  device_ids?: string[] | null;
  telemetry?: Record<string, unknown> | null;
  telemetry_error?: string | null;
  sandbox?: { requested_mode: string; effective_mode: string; network_isolated: boolean; cgroups_applied: boolean } | null;
  watchdog_trigger?: unknown;
  finalization?: { recovered_at?: string | null } | null;
}

interface FixtureStudy {
  id: string;
  title: string;
  protocol_epoch?: number;
  config?: {
    sandbox?: { mode: string; allow_network: boolean };
    max_wall_time_sec?: number;
    startup_check?: { enabled: boolean };
  } | null;
  frozen_finalists?: Array<Record<string, unknown>> | Record<string, unknown> | null;
  finalists?: Record<string, unknown> | null;
}

interface FixtureEvalPeek {
  split_key: string;
  dataset_version?: string;
  split_digest: string;
  split_role: string;
  peek_count: number;
  run_ids: string[];
  first_peeked_at?: string;
  last_peeked_at?: string;
}

function buildLedger(
  root: string,
  options: {
    studies?: FixtureStudy[];
    runs?: FixtureRun[];
    jobs?: FixtureJob[];
    events?: Array<{ type: string; aggregate_id: string; payload: unknown; created_at?: string }>;
    evalPeeks?: FixtureEvalPeek[];
  } = {},
): void {
  const stateDir = join(root, '.mlstack');
  mkdirSync(stateDir, { recursive: true });
  const dbPath = join(stateDir, 'ledger.db');
  const db = new DatabaseSync(dbPath);

  db.exec(LEDGER_SCHEMA);
  db.prepare("INSERT OR IGNORE INTO meta VALUES ('schema_version', '3')").run();
  db.prepare("INSERT OR IGNORE INTO meta VALUES ('project', ?)").run(JSON.stringify({
    id: 'project-test',
    name: 'test',
    root_at_creation: root,
    created_at: '2026-01-01T00:00:00.000Z',
  }));

  for (const study of options.studies ?? []) {
    db.prepare('INSERT INTO studies(id, data) VALUES (?, ?)').run(study.id, JSON.stringify({
      id: study.id,
      title: study.title,
      hypothesis: 'test',
      created_at: '2026-01-01T00:00:00.000Z',
      mode: 'autonomous',
      status: 'active',
      protocol_epoch: study.protocol_epoch ?? 1,
      config: study.config ?? null,
      ...(study.frozen_finalists !== undefined ? { frozen_finalists: study.frozen_finalists } : {}),
      ...(study.finalists !== undefined ? { finalists: study.finalists } : {}),
    }));
  }

  for (const run of options.runs ?? []) {
    const metricName = run.metric ?? 'val_loss';
    const metricsEvidence =
      run.metrics_evidence !== undefined
        ? run.metrics_evidence
        : (run.observed_steps != null
          ? writeMetricsSnapshot(root, run.id, run.observed_steps, metricName)
          : undefined);

    const summaryMetrics =
      run.wall_time_sec != null || run.gpu_compute_seconds != null || run.summary_steps != null
        ? {
            primary_final: 0.5,
            primary_best: 0.5,
            wall_time_sec: run.wall_time_sec ?? null,
            ...(run.gpu_compute_seconds !== undefined ? { gpu_compute_seconds: run.gpu_compute_seconds } : {}),
            ...(run.summary_steps != null ? { total_steps: run.summary_steps } : {}),
          }
        : null;

    const runData = {
      id: run.id,
      study_id: run.study_id,
      kind: run.kind ?? 'managed',
      spec: {
        name: run.id,
        command: ['train.py'],
        metric: metricName,
        direction: run.direction ?? 'minimize',
        protocol: run.protocol ?? { dataset: 'test-v1', split: 'val', evaluation: 'acc' },
        timeout_seconds: run.timeout_seconds ?? 60,
        seed: run.seed,
        split_role: run.split_role,
        split_digest: run.split_digest,
        ...(run.parameters ? { parameters: run.parameters } : {}),
        ...(run.job_kind ? { job_kind: run.job_kind } : {}),
        ...(run.startup_check ? { startup_check: run.startup_check } : {}),
      },
      provenance: run.provenance ?? null,
      status: run.status,
      ingestion: run.ingestion ?? (run.status === 'completed' ? 'complete' : 'pending'),
      ingestion_error: null,
      created_at: run.created_at ?? '2026-01-01T00:00:00.000Z',
      parent_run_id: run.parent_run_id ?? null,
      protocol_epoch: run.protocol_epoch ?? 1,
      attempt_id: run.attempt_id,
      dispatch_id: run.dispatch_id,
      summary_metrics: summaryMetrics,
      diagnostics: run.diagnostics ?? null,
      ...(metricsEvidence !== undefined ? { metrics_evidence: metricsEvidence } : {}),
      ...(run.startup_check_report !== undefined ? { startup_check_report: run.startup_check_report } : {}),
      checkpoints: run.checkpoints ?? [],
      final_evaluation: run.final_evaluation ?? null,
      diff_stats: run.diff_stats ?? null,
      approval_digest: null,
      approved_at: null,
      mlflow: null,
      mlflow_error: null,
    };
    db.prepare('INSERT INTO runs(id, data) VALUES (?, ?)').run(run.id, JSON.stringify(runData));
  }

  for (const job of options.jobs ?? []) {
    const jobData = {
      id: job.id,
      run_id: job.run_id,
      status: job.status,
      worker: null,
      child: null,
      created_at: '2026-01-01T00:00:00.000Z',
      started_at: job.started_at ?? null,
      finished_at: job.finished_at ?? null,
      heartbeat_at: null,
      exit_code: job.status === 'exited' ? 0 : null,
      signal: null,
      reason: null,
      cancel_requested: false,
      final_wall_time_sec: job.final_wall_time_sec ?? null,
      ...(job.gpu_compute_seconds !== undefined ? { gpu_compute_seconds: job.gpu_compute_seconds } : {}),
      device_ids: job.device_ids ?? null,
      telemetry: job.telemetry ?? null,
      ...(job.telemetry_error ? { telemetry_error: job.telemetry_error } : {}),
      sandbox: job.sandbox ?? null,
      watchdog_trigger: job.watchdog_trigger ?? null,
      finalization: job.finalization ?? null,
    };
    db.prepare('INSERT INTO jobs(id, run_id, data) VALUES (?, ?, ?)').run(job.id, job.run_id, JSON.stringify(jobData));
  }

  for (const evt of options.events ?? []) {
    db.prepare('INSERT INTO events(id, type, aggregate_id, payload, created_at) VALUES (?, ?, ?, ?, ?)').run(
      `evt-${Math.random().toString(36).slice(2, 10)}`,
      evt.type,
      evt.aggregate_id,
      JSON.stringify(evt.payload),
      evt.created_at ?? '2026-01-01T00:00:00.000Z',
    );
  }

  for (const peek of options.evalPeeks ?? []) {
    db.prepare(
      'INSERT INTO eval_peeks(split_key, dataset_version, split_digest, split_role, peek_count, first_peeked_at, last_peeked_at, run_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      peek.split_key,
      peek.dataset_version ?? 'test-v1',
      peek.split_digest,
      peek.split_role,
      peek.peek_count,
      peek.first_peeked_at ?? '2026-01-01T00:05:00.000Z',
      peek.last_peeked_at ?? '2026-01-01T00:05:00.000Z',
      JSON.stringify(peek.run_ids),
    );
  }

  db.close();
}

function writeMetricsSnapshot(
  root: string,
  runId: string,
  maxStep: number,
  metricName = 'val_loss',
): { run_id: string; kind: 'metrics'; artifact: string; sha256: string; captured_at: string } {
  const dir = join(root, '.mlstack', 'runs', runId);
  mkdirSync(dir, { recursive: true });
  const content = JSON.stringify({
    schema_version: 1,
    metrics: [
      { name: metricName, value: 1.2, step: 0 },
      { name: metricName, value: 0.45, step: maxStep },
    ],
  });
  const filePath = join(dir, 'metrics.snapshot.json');
  writeFileSync(filePath, content);
  const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');
  return {
    run_id: runId,
    kind: 'metrics',
    artifact: `.mlstack/runs/${runId}/metrics.snapshot.json`,
    sha256,
    captured_at: '2026-01-01T00:00:30.000Z',
  };
}

function buildRegister(root: string, entries: Array<Record<string, unknown>>, filename = 'setup-register.json'): string {
  const registerPath = join(root, filename);
  writeFileSync(registerPath, JSON.stringify(entries, null, 2));
  return registerPath;
}

function runExporter(args: string[]) {
  const result = spawnSync(process.execPath, [EXPORTER_CLI, ...args], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.ifError(result.error);
  return result;
}

function exportJson(args: string[]) {
  const result = runExporter(args);
  assert.ok(result.status === 0 || result.status === 1, `unexpected exit ${result.status}: ${result.stderr}`);
  return { status: result.status, stderr: result.stderr, data: JSON.parse(result.stdout) as any };
}

function makeRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-export-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// ---------------------------------------------------------------------------
// Positive control: clean GPU study + setup register -> all checks pass (exit 0)
// ---------------------------------------------------------------------------

test('R6 export positive control: clean study + register passes all checks with opaque IDs and feeds scorecard', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [
      {
        id: 'study-arm-a',
        title: 'Arm A',
        config: {
          sandbox: { mode: 'required', allow_network: false },
          max_wall_time_sec: 300,
        },
      },
    ],
    runs: [
      {
        id: 'run-secret-internal-name-001',
        study_id: 'study-arm-a',
        status: 'completed',
        attempt_id: 'controller-attempt-alpha',
        dispatch_id: 'dispatch-001',
        seed: 1,
        timeout_seconds: 300,
        parameters: { steps: 600 },
        observed_steps: 600,
        split_role: 'validation',
        split_digest: 'abc123',
        wall_time_sec: 45.5,
        ingestion: 'complete',
        diff_stats: { lines_added: 10, lines_removed: 2, files_changed: 1 },
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-secret-internal-name-002',
        study_id: 'study-arm-a',
        status: 'failed',
        attempt_id: 'controller-attempt-beta',
        dispatch_id: 'dispatch-002',
        seed: 2,
        timeout_seconds: 300,
        parameters: { steps: 600 },
        observed_steps: 600,
        split_role: 'validation',
        split_digest: 'abc123',
        wall_time_sec: 10.0,
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-001',
        run_id: 'run-secret-internal-name-001',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:45.500Z',
        final_wall_time_sec: 45.5,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
      {
        id: 'job-002',
        run_id: 'run-secret-internal-name-002',
        status: 'failed',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:10.000Z',
        final_wall_time_sec: 10.0,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
    events: [
      { type: 'run.proposed', aggregate_id: 'run-secret-internal-name-001', payload: { intended_changes: 1 } },
      { type: 'run.proposed', aggregate_id: 'run-secret-internal-name-002', payload: { intended_changes: 1 } },
    ],
  });

  const registerPath = buildRegister(root, [
    {
      attempt_id: 'setup-fail-raw-name',
      run_id: null,
      started_at: '2025-12-31T23:00:00.000Z',
      ended_at: '2025-12-31T23:00:30.000Z',
      outcome: 'failed',
      reason: 'CUDA out of memory during setup',
    },
  ]);

  const { status, data: output } = exportJson(['--ledger', root, '--register', registerPath]);
  assert.equal(status, 0, JSON.stringify(output.verification, null, 2));

  // Completeness: all 3 attempts (2 ledger + 1 register) accounted for
  assert.equal(output.verification.completeness.ok, true);
  assert.equal(output.verification.completeness.ledger_attempt_count, 2);
  assert.equal(output.verification.completeness.register_attempt_count, 1);
  assert.equal(output.verification.completeness.exported_attempt_count, 3);

  // Comparability: same isolation, observed steps, protocol, timeout
  assert.equal(output.verification.comparability.ok, true);
  assert.equal(output.verification.comparability.equal_budget_comparable, true);

  // GPU time: both ledger GPU attempts measured, register setup failure is null
  assert.equal(output.verification.gpu_time.ok, true);
  assert.equal(output.verification.gpu_time.measured_count, 2);
  assert.equal(output.verification.gpu_time.unmeasured_count, 1);

  // Sanitization: no leaks across full output
  assert.equal(output.verification.sanitization.ok, true, JSON.stringify(output.verification.sanitization.leaks));

  // Strictly opaque trial-local attempt_ids (attempt-001, attempt-002, attempt-003)
  assert.deepEqual(
    output.scorecard_input.attempts.map((a: any) => a.attempt_id),
    ['attempt-001', 'attempt-002', 'attempt-003'],
  );

  // Raw internal names never appear in scorecard_input
  const scorecardJson = JSON.stringify(output.scorecard_input);
  assert.equal(scorecardJson.includes('run-secret-internal-name'), false);
  assert.equal(scorecardJson.includes('controller-attempt'), false);
  assert.equal(scorecardJson.includes('setup-fail-raw-name'), false);

  // Pipe scorecard_input into r6-scorecard.mjs -- must validate cleanly
  const scoreResult = spawnSync(process.execPath, [SCORECARD_CLI, '-'], {
    encoding: 'utf8',
    input: scorecardJson,
    timeout: 10000,
  });
  assert.ifError(scoreResult.error);
  assert.equal(scoreResult.status, 0, scoreResult.stderr);
  const scorecard = JSON.parse(scoreResult.stdout);
  assert.equal(scorecard.attempt_count, 3);
  assert.equal(scorecard.metrics.verified_attempts, 1);
  assert.equal(scorecard.metrics.failed_attempts, 2);
});

// ---------------------------------------------------------------------------
// C2: Refuse symlink --out pointing at ledger.db, .mlstack/, or --register
// ---------------------------------------------------------------------------

test('R6 export C2: symlink --out pointing at ledger.db is refused without modifying ledger', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [{ id: 'study-c2', title: 'C2', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-001',
        study_id: 'study-c2',
        status: 'completed',
        parameters: { steps: 100 },
        observed_steps: 100,
        timeout_seconds: 60,
        wall_time_sec: 12,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-001',
        run_id: 'run-001',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:12.000Z',
        final_wall_time_sec: 12,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  const dbPath = join(root, '.mlstack', 'ledger.db');
  const bytesBefore = readFileSync(dbPath);
  const hashBefore = createHash('sha256').update(bytesBefore).digest('hex');

  // 1. Symlink pointing directly at ledger.db
  const evilSymlink = join(root, 'report-link.json');
  symlinkSync(dbPath, evilSymlink);
  const symlinkRes = runExporter(['--ledger', root, '--out', evilSymlink]);
  assert.notEqual(symlinkRes.status, 0, 'symlink --out must be refused');
  assert.match(symlinkRes.stderr, /symlink/i);

  // 2. Direct path inside .mlstack/
  const insideMlstack = join(root, '.mlstack', 'report.json');
  const mlstackRes = runExporter(['--ledger', root, '--out', insideMlstack]);
  assert.notEqual(mlstackRes.status, 0, '--out inside .mlstack/ must be refused');
  assert.equal(existsSync(insideMlstack), false);

  // 3. Symlinked ancestor directory
  const realDir = join(root, 'real-dir');
  mkdirSync(realDir);
  const symDir = join(root, 'sym-dir');
  symlinkSync(realDir, symDir);
  const symAncestorRes = runExporter(['--ledger', root, '--out', join(symDir, 'report.json')]);
  assert.notEqual(symAncestorRes.status, 0, 'symlinked ancestor directory must be refused');

  // 4. Aliasing --register
  const regPath = buildRegister(root, [
    { attempt_id: 'reg-1', started_at: '2025-12-31T23:00:00.000Z', outcome: 'failed' },
  ]);
  const regAliasRes = runExporter(['--ledger', root, '--register', regPath, '--out', regPath]);
  assert.notEqual(regAliasRes.status, 0, '--out aliasing --register must be refused');

  // Verify ledger bytes remain 100% untouched
  const bytesAfter = readFileSync(dbPath);
  const hashAfter = createHash('sha256').update(bytesAfter).digest('hex');
  assert.equal(hashAfter, hashBefore, 'ledger.db was modified!');

  // 5. Legitimate --out succeeds atomically when all checks pass
  const safeOut = join(root, 'safe-report.json');
  const okRes = runExporter(['--ledger', root, '--out', safeOut]);
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.equal(existsSync(safeOut), true);
  const parsed = JSON.parse(readFileSync(safeOut, 'utf8'));
  assert.equal(parsed.verification.completeness.ok, true);
});

// ---------------------------------------------------------------------------
// H8: Uncheckpointed live WAL commits visible + bounded highWaterSeq
// ---------------------------------------------------------------------------

test('R6 export H8: uncheckpointed live WAL commits are visible without touching .mlstack/ and events are bounded by highWaterSeq', t => {
  const root = makeRoot(t);
  const stateDir = join(root, '.mlstack');
  mkdirSync(stateDir, { recursive: true });
  const dbPath = join(stateDir, 'ledger.db');

  // Open a live writer in WAL mode with autocheckpoint disabled
  const writer = new DatabaseSync(dbPath);
  t.after(() => {
    try { writer.close(); } catch { /* ignore */ }
  });
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  writer.exec(LEDGER_SCHEMA);
  writer.prepare("INSERT INTO meta VALUES ('schema_version', '3')").run();
  writer.prepare('INSERT INTO studies(id, data) VALUES (?, ?)').run(
    'study-wal',
    JSON.stringify({
      id: 'study-wal',
      title: 'WAL Study',
      hypothesis: 'test',
      created_at: '2026-01-01T00:00:00.000Z',
      mode: 'autonomous',
      status: 'active',
      protocol_epoch: 1,
      config: { sandbox: { mode: 'required', allow_network: false } },
    }),
  );
  // Checkpoint baseline schema/study to main DB file
  writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');

  // Now insert a run, job, and 600 events ONLY into the uncheckpointed WAL!
  const walMetricsEvidence = writeMetricsSnapshot(root, 'run-wal-live', 250);
  writer.prepare('INSERT INTO runs(id, data) VALUES (?, ?)').run(
    'run-wal-live',
    JSON.stringify({
      id: 'run-wal-live',
      study_id: 'study-wal',
      kind: 'managed',
      spec: {
        name: 'run-wal-live',
        command: ['train.py'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'test-v1', split: 'val', evaluation: 'acc' },
        timeout_seconds: 120,
        parameters: { steps: 250 },
      },
      provenance: null,
      status: 'completed',
      ingestion: 'complete',
      ingestion_error: null,
      created_at: '2026-01-01T00:00:00.000Z',
      protocol_epoch: 1,
      summary_metrics: { primary_final: 0.4, primary_best: 0.4, wall_time_sec: 20 },
      metrics_evidence: walMetricsEvidence,
      checkpoints: [],
    }),
  );
  writer.prepare('INSERT INTO jobs(id, run_id, data) VALUES (?, ?, ?)').run(
    'job-wal-live',
    'run-wal-live',
    JSON.stringify({
      id: 'job-wal-live',
      run_id: 'run-wal-live',
      status: 'exited',
      created_at: '2026-01-01T00:00:00.000Z',
      started_at: '2026-01-01T00:00:00.000Z',
      finished_at: '2026-01-01T00:00:20.000Z',
      final_wall_time_sec: 20,
      device_ids: ['0'],
      telemetry: DEFAULT_GPU_TELEMETRY,
      sandbox: DEFAULT_SANDBOX,
    }),
  );
  const insertEvt = writer.prepare(
    'INSERT INTO events(id, type, aggregate_id, payload, created_at) VALUES (?, ?, ?, ?, ?)'
  );
  for (let i = 0; i < 605; i++) {
    insertEvt.run(`evt-wal-${i}`, 'run.heartbeat', 'run-wal-live', JSON.stringify({ step: Math.min(i, 250) }), '2026-01-01T00:00:05.000Z');
  }

  assert.equal(existsSync(dbPath + '-wal'), true, 'WAL sidecar must exist');
  const dbBytesBefore = readFileSync(dbPath);
  const walBytesBefore = readFileSync(dbPath + '-wal');

  // Run exporter while WAL writer is still open with uncheckpointed commits
  const { status, data: output } = exportJson(['--ledger', root]);
  assert.equal(status, 0, JSON.stringify(output.verification, null, 2));
  assert.equal(output.verification.snapshot_mode, 'wal_snapshot');
  assert.equal(output.scorecard_input.attempts.length, 1);
  assert.equal(output.scorecard_input.attempts[0].outcome, 'verified');
  assert.equal(output.verification.high_water_seq, 605);
  assert.equal(output.verification.completeness.raw_event_count, 605);

  // Verify original ledger.db and ledger.db-wal are 100% byte-untouched
  assert.deepEqual(readFileSync(dbPath), dbBytesBefore, 'ledger.db was mutated');
  assert.deepEqual(readFileSync(dbPath + '-wal'), walBytesBefore, 'ledger.db-wal was mutated');
});

// ---------------------------------------------------------------------------
// H9: Shared controller attempt_id with distinct dispatch_ids passes;
//     duplicate dispatch_id & independent reconciliation discrepancies fail
// ---------------------------------------------------------------------------

test('R6 export H9: shared controller attempt_id with distinct dispatch_ids passes completeness', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [
      {
        id: 'study-h9',
        title: 'H9',
        config: { sandbox: { mode: 'required', allow_network: false } },
      },
    ],
    runs: [
      {
        id: 'run-seed-1',
        study_id: 'study-h9',
        status: 'completed',
        attempt_id: 'ctrl-attempt-shared',
        dispatch_id: 'dispatch-seed-1',
        seed: 1,
        timeout_seconds: 120,
        parameters: { steps: 300 },
        observed_steps: 300,
        wall_time_sec: 25,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-seed-2',
        study_id: 'study-h9',
        status: 'completed',
        attempt_id: 'ctrl-attempt-shared', // Same controller attempt_id, distinct dispatch_id!
        dispatch_id: 'dispatch-seed-2',
        seed: 2,
        timeout_seconds: 120,
        parameters: { steps: 300 },
        observed_steps: 300,
        wall_time_sec: 26,
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-seed-1',
        run_id: 'run-seed-1',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:25.000Z',
        final_wall_time_sec: 25,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
      {
        id: 'job-seed-2',
        run_id: 'run-seed-2',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:26.000Z',
        final_wall_time_sec: 26,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  const { status, data: output } = exportJson(['--ledger', root]);
  assert.equal(status, 0, JSON.stringify(output.verification, null, 2));
  assert.equal(output.verification.completeness.ok, true);
  assert.equal(output.scorecard_input.attempts.length, 2);
  assert.deepEqual(
    output.scorecard_input.attempts.map((a: any) => a.attempt_id),
    ['attempt-001', 'attempt-002'],
  );
});

test('R6 export H9 negative control: duplicate dispatch_id, missing event run, and register run_id collision fail completeness', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [{ id: 'study-a', title: 'A', config: null }],
    runs: [
      {
        id: 'run-001',
        study_id: 'study-a',
        status: 'failed',
        attempt_id: 'ctrl-1',
        dispatch_id: 'dispatch-dup',
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-002',
        study_id: 'study-a',
        status: 'completed',
        attempt_id: 'ctrl-1',
        dispatch_id: 'dispatch-dup', // Duplicate execution dispatch identity!
        parent_run_id: 'run-001',
        wall_time_sec: 30,
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-001',
        run_id: 'run-001',
        status: 'failed',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:10.000Z',
      },
      {
        id: 'job-002',
        run_id: 'run-002',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:30.000Z',
        final_wall_time_sec: 30,
      },
    ],
    events: [
      // Event referencing a dropped/missing run not in runs table!
      { type: 'run.proposed', aggregate_id: 'run-deleted-from-table', payload: { study_id: 'study-a' } },
    ],
  });

  const registerPath = buildRegister(root, [
    {
      attempt_id: 'setup-fail-001',
      run_id: 'run-001', // Collides with ledger run!
      started_at: '2025-12-31T23:00:00Z',
      ended_at: '2025-12-31T23:00:30Z',
      outcome: 'failed',
      reason: 'OOM',
    },
  ]);

  const { status, data: output } = exportJson(['--ledger', root, '--register', registerPath]);
  assert.equal(status, 1);
  assert.equal(output.verification.completeness.ok, false);
  const kinds = output.verification.completeness.discrepancies.map((d: any) => d.kind);
  assert.ok(kinds.includes('duplicate_execution_identity'), JSON.stringify(kinds));
  assert.ok(kinds.includes('event_run_missing_from_runs'), JSON.stringify(kinds));
  assert.ok(kinds.includes('register_run_id_collides_with_ledger'), JSON.stringify(kinds));
});

// ---------------------------------------------------------------------------
// H10 & F1: Per-run 180 vs 600 steps (within-study & cross-arm) + missing isolation
// ---------------------------------------------------------------------------

test('R6 export H10: per-run 180 vs 600 observed steps within-study blocks comparability even with matched seeds & same timeout', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [
      {
        id: 'study-1',
        title: 'Study 1',
        config: { sandbox: { mode: 'required', allow_network: false }, max_wall_time_sec: 600 },
      },
    ],
    runs: [
      {
        id: 'run-baseline',
        study_id: 'study-1',
        status: 'completed',
        seed: 1,
        timeout_seconds: 600, // Same timeout!
        observed_steps: 180, // Per-run verified observed steps: 180
        wall_time_sec: 30,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-candidate',
        study_id: 'study-1',
        status: 'completed',
        seed: 1, // Same seed!
        timeout_seconds: 600, // Same timeout!
        observed_steps: 600, // Per-run verified observed steps: 600
        wall_time_sec: 65,
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-baseline',
        run_id: 'run-baseline',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:30.000Z',
        final_wall_time_sec: 30,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
      {
        id: 'job-candidate',
        run_id: 'run-candidate',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:02:05.000Z',
        final_wall_time_sec: 65,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  const { status, data: output } = exportJson(['--ledger', root]);
  assert.equal(status, 1);
  assert.equal(output.verification.comparability.ok, false);
  assert.equal(output.verification.comparability.equal_budget_comparable, false);
  assert.ok(
    output.verification.comparability.discrepancies.some((d: any) => d.kind === 'step_budget_mismatch'),
    JSON.stringify(output.verification.comparability.discrepancies),
  );
});

test('R6 export H10 cross-arm: 180 vs 600 steps across two arms blocks equal_budget_comparable', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [
      { id: 'arm-a', title: 'Arm A', config: { sandbox: { mode: 'required', allow_network: false } } },
      { id: 'arm-b', title: 'Arm B', config: { sandbox: { mode: 'required', allow_network: false } } },
    ],
    runs: [
      {
        id: 'run-arm-a',
        study_id: 'arm-a',
        status: 'completed',
        seed: 1,
        timeout_seconds: 600,
        parameters: { steps: 180 },
        observed_steps: 180,
        wall_time_sec: 30,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-arm-b',
        study_id: 'arm-b',
        status: 'completed',
        seed: 1,
        timeout_seconds: 600,
        parameters: { steps: 600 },
        observed_steps: 600,
        wall_time_sec: 60,
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-a',
        run_id: 'run-arm-a',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:30.000Z',
        final_wall_time_sec: 30,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
      {
        id: 'job-b',
        run_id: 'run-arm-b',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:02:00.000Z',
        final_wall_time_sec: 60,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  const { status, data: output } = exportJson(['--ledger', root]);
  assert.equal(status, 1);
  assert.equal(output.verification.comparability.ok, false);
  assert.equal(output.verification.comparability.equal_budget_comparable, false);
  assert.ok(
    output.verification.comparability.discrepancies.some((d: any) => d.kind === 'cross_arm_step_budget_mismatch'),
    JSON.stringify(output.verification.comparability.discrepancies),
  );
});

test('R6 export F1: missing mandatory isolation evidence and missing step observations block comparability', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [{ id: 'study-no-iso', title: 'No Isolation', config: null }],
    runs: [
      {
        id: 'run-1',
        study_id: 'study-no-iso',
        status: 'completed',
        timeout_seconds: 60,
        wall_time_sec: 20,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-2',
        study_id: 'study-no-iso',
        status: 'completed',
        timeout_seconds: 60,
        wall_time_sec: 22,
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-1',
        run_id: 'run-1',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:20.000Z',
        final_wall_time_sec: 20,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: null, // Uniformly absent!
      },
      {
        id: 'job-2',
        run_id: 'run-2',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:22.000Z',
        final_wall_time_sec: 22,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: null, // Uniformly absent!
      },
    ],
  });

  const { status, data: output } = exportJson(['--ledger', root]);
  assert.equal(status, 1);
  assert.equal(output.verification.comparability.ok, false);
  assert.equal(output.verification.comparability.equal_budget_comparable, false);
  const kinds = output.verification.comparability.discrepancies.map((d: any) => d.kind);
  assert.ok(kinds.includes('missing_isolation_evidence'), JSON.stringify(kinds));
  assert.ok(kinds.includes('missing_step_budget_observation'), JSON.stringify(kinds));
});

// ---------------------------------------------------------------------------
// H11: Outside-project checkpoint rejected; tampered checkpoint downgrades to
//      unresolved BEFORE scorecard_input and exits nonzero; frozen finalists + eval_peeks
// ---------------------------------------------------------------------------

test('R6 export H11: outside-project and symlink checkpoints are rejected and downgrade outcome to unresolved', t => {
  const root = makeRoot(t);

  // Create a file OUTSIDE projectRoot/.mlstack/
  const outsideFile = join(root, 'outside-model.pt');
  const outsideBytes = Buffer.from('outside checkpoint bytes');
  writeFileSync(outsideFile, outsideBytes);
  const outsideHash = createHash('sha256').update(outsideBytes).digest('hex');

  // Create a symlink INSIDE .mlstack/ pointing outside .mlstack/
  const cpDir = join(root, '.mlstack', 'runs', 'run-sym', 'checkpoints');
  mkdirSync(cpDir, { recursive: true });
  const symCpPath = join(cpDir, 'step-10.pt');
  symlinkSync(outsideFile, symCpPath);

  buildLedger(root, {
    studies: [{ id: 'study-cp', title: 'CP', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-escape',
        study_id: 'study-cp',
        status: 'completed',
        timeout_seconds: 60,
        parameters: { steps: 100 },
        observed_steps: 100,
        wall_time_sec: 15,
        split_role: 'validation',
        split_digest: 'val-digest',
        checkpoints: [{ run_id: 'run-escape', step: 10, path: 'outside-model.pt', sha256: outsideHash }],
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-sym',
        study_id: 'study-cp',
        status: 'completed',
        timeout_seconds: 60,
        parameters: { steps: 100 },
        observed_steps: 100,
        wall_time_sec: 15,
        split_role: 'validation',
        split_digest: 'val-digest',
        checkpoints: [
          { run_id: 'run-sym', step: 10, path: '.mlstack/runs/run-sym/checkpoints/step-10.pt', sha256: outsideHash },
        ],
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-escape',
        run_id: 'run-escape',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:15.000Z',
        final_wall_time_sec: 15,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
      {
        id: 'job-sym',
        run_id: 'run-sym',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:15.000Z',
        final_wall_time_sec: 15,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  const { status, data: output } = exportJson(['--ledger', root, '--require-checkpoints']);
  assert.equal(status, 1);
  assert.equal(output.verification.checkpoint_integrity.ok, false);
  const kinds = output.verification.checkpoint_integrity.discrepancies.map((d: any) => d.kind);
  assert.equal(kinds.filter((k: string) => k === 'checkpoint_path_escape').length, 2, JSON.stringify(kinds));

  // BOTH affected runs MUST be downgraded to 'unresolved' with verified_at: null in scorecard_input!
  for (const a of output.scorecard_input.attempts) {
    assert.equal(a.outcome, 'unresolved');
    assert.equal(a.verified_at, null);
  }
});

test('R6 export H11: frozen finalist lineage + eval_peeks passes when intact, and tampered checkpoint downgrades to unresolved & exits nonzero', t => {
  const root = makeRoot(t);

  const cpDir = join(root, '.mlstack', 'runs', 'run-train-001', 'checkpoints');
  mkdirSync(cpDir, { recursive: true });
  const cpPath = join(cpDir, 'step-100.pt');
  const originalBytes = Buffer.from('frozen finalist model weights');
  writeFileSync(cpPath, originalBytes);
  const originalHash = createHash('sha256').update(originalBytes).digest('hex');

  buildLedger(root, {
    studies: [
      {
        id: 'study-final',
        title: 'Finalist Study',
        config: { sandbox: { mode: 'required', allow_network: false } },
        frozen_finalists: [
          {
            run_id: 'run-train-001',
            source_digest: 'src-digest-1',
            checkpoints: [
              {
                run_id: 'run-train-001',
                step: 100,
                path: '.mlstack/runs/run-train-001/checkpoints/step-100.pt',
                sha256: originalHash,
              },
            ],
          },
        ],
      },
    ],
    runs: [
      {
        id: 'run-train-001',
        study_id: 'study-final',
        status: 'completed',
        timeout_seconds: 120,
        parameters: { steps: 100 },
        observed_steps: 100,
        wall_time_sec: 30,
        provenance: { source_digest: 'src-digest-1' },
        split_role: 'validation',
        split_digest: 'val-digest-1',
        checkpoints: [
          {
            run_id: 'run-train-001',
            step: 100,
            path: '.mlstack/runs/run-train-001/checkpoints/step-100.pt',
            sha256: originalHash,
          },
        ],
        created_at: '2026-01-01T00:00:00.000Z',
      },
      // Imported final evaluation referencing frozen parent via parent_run_id
      {
        id: 'run-final-eval-001',
        study_id: 'study-final',
        kind: 'imported',
        status: 'completed',
        parent_run_id: 'run-train-001',
        protocol: { dataset: 'test-v1', split: 'test', evaluation: 'acc' },
        split_role: 'test',
        split_digest: 'test-digest-1',
        final_evaluation: {
          source_digest: 'src-digest-1',
          checkpoint_sha256: originalHash,
          frozen_at: '2026-01-01T00:02:00.000Z',
        },
        created_at: '2026-01-01T00:03:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-train-001',
        run_id: 'run-train-001',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:30.000Z',
        final_wall_time_sec: 30,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
    evalPeeks: [
      {
        split_key: 'test-v1:test-digest-1:test',
        split_digest: 'test-digest-1',
        split_role: 'test',
        peek_count: 1,
        run_ids: ['run-final-eval-001'],
      },
    ],
  });

  // Intact checkpoint + recorded eval_peeks -> passes with exit 0!
  const intact = exportJson(['--ledger', root, '--require-checkpoints']);
  assert.equal(intact.status, 0, JSON.stringify(intact.data.verification, null, 2));
  assert.equal(intact.data.verification.checkpoint_integrity.ok, true);
  assert.equal(intact.data.scorecard_input.attempts.length, 1); // imported test eval excluded from training denominator
  assert.equal(intact.data.scorecard_input.attempts[0].outcome, 'verified');

  // Verify no raw checkpoint path leaked into verification output (F3 & F5)
  assert.equal(intact.data.verification.sanitization.ok, true, JSON.stringify(intact.data.verification.sanitization.leaks));
  assert.equal(JSON.stringify(intact.data.verification).includes('.mlstack/runs/'), false);

  // Now tamper with the frozen checkpoint bytes!
  writeFileSync(cpPath, Buffer.from('TAMPERED weights'));

  const tampered = exportJson(['--ledger', root, '--require-checkpoints']);
  assert.equal(tampered.status, 1, 'tampered checkpoint must exit nonzero');
  assert.equal(tampered.data.verification.checkpoint_integrity.ok, false);
  assert.equal(tampered.data.verification.checkpoint_integrity.outcome_resolved, false);
  assert.ok(
    tampered.data.verification.checkpoint_integrity.discrepancies.some((d: any) => d.kind === 'checkpoint_hash_mismatch'),
  );
  // Affected training run MUST be downgraded to 'unresolved' BEFORE building scorecard_input!
  assert.equal(tampered.data.scorecard_input.attempts[0].outcome, 'unresolved');
  assert.equal(tampered.data.scorecard_input.attempts[0].verified_at, null);

  // Refuses to write --out when verification failed (C2 + H11)
  const blockedOut = join(root, 'should-not-exist.json');
  const blockedRes = runExporter(['--ledger', root, '--require-checkpoints', '--out', blockedOut]);
  assert.equal(blockedRes.status, 1);
  assert.equal(existsSync(blockedOut), false, '--out must not be written when verification fails');

  // --allow-failed-output permits writing the failed report atomically (still exits 1)
  const allowedRes = runExporter(['--ledger', root, '--require-checkpoints', '--out', blockedOut, '--allow-failed-output']);
  assert.equal(allowedRes.status, 1);
  assert.equal(existsSync(blockedOut), true);
});

test('R6 export H11: missing eval_peeks for protected split claim blocks checkpoint integrity', t => {
  const root = makeRoot(t);
  const cpDir = join(root, '.mlstack', 'runs', 'run-train-1', 'checkpoints');
  mkdirSync(cpDir, { recursive: true });
  const cpPath = join(cpDir, 'step-10.pt');
  const bytes = Buffer.from('intact weights');
  writeFileSync(cpPath, bytes);
  const hash = createHash('sha256').update(bytes).digest('hex');

  buildLedger(root, {
    studies: [
      {
        id: 'study-p',
        title: 'P',
        config: { sandbox: { mode: 'required', allow_network: false } },
        frozen_finalists: [
          {
            run_id: 'run-train-1',
            source_digest: 's1',
            checkpoints: [{ run_id: 'run-train-1', step: 10, path: '.mlstack/runs/run-train-1/checkpoints/step-10.pt', sha256: hash }],
          },
        ],
      },
    ],
    runs: [
      {
        id: 'run-train-1',
        study_id: 'study-p',
        status: 'completed',
        timeout_seconds: 60,
        parameters: { steps: 10 },
        observed_steps: 10,
        wall_time_sec: 10,
        provenance: { source_digest: 's1' },
        split_role: 'validation',
        split_digest: 'val-d',
        checkpoints: [{ run_id: 'run-train-1', step: 10, path: '.mlstack/runs/run-train-1/checkpoints/step-10.pt', sha256: hash }],
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-test-eval',
        study_id: 'study-p',
        kind: 'imported',
        status: 'completed',
        parent_run_id: 'run-train-1',
        protocol: { dataset: 'test-v1', split: 'test', evaluation: 'acc' },
        split_role: 'test',
        split_digest: 'test-d',
        final_evaluation: { source_digest: 's1', checkpoint_sha256: hash, frozen_at: '2026-01-01T00:01:00.000Z' },
        created_at: '2026-01-01T00:02:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-1',
        run_id: 'run-train-1',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:10.000Z',
        final_wall_time_sec: 10,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
    // Deliberately NO evalPeeks recorded!
  });

  const { status, data: output } = exportJson(['--ledger', root]);
  assert.equal(status, 1);
  assert.equal(output.verification.checkpoint_integrity.ok, false);
  assert.ok(
    output.verification.checkpoint_integrity.discrepancies.some((d: any) => d.kind === 'missing_eval_peek_record'),
    JSON.stringify(output.verification.checkpoint_integrity.discrepancies),
  );
  assert.equal(output.scorecard_input.attempts[0].outcome, 'unresolved');
});

// ---------------------------------------------------------------------------
// H12 & F4: Imported protected run & unlaunched test proposal excluded from
//           verified training count; CPU-only GPU time stays null; measured 0 != null
// ---------------------------------------------------------------------------

test('R6 export H12: imported protected run & unlaunched test proposal excluded from verified training count; CPU-only GPU time stays null', t => {
  const root = makeRoot(t);

  const cpDir = join(root, '.mlstack', 'runs', 'run-cpu-train', 'checkpoints');
  mkdirSync(cpDir, { recursive: true });
  const cpPath = join(cpDir, 'step-50.pt');
  const cpBytes = Buffer.from('weights');
  writeFileSync(cpPath, cpBytes);
  const cpHash = createHash('sha256').update(cpBytes).digest('hex');

  buildLedger(root, {
    studies: [
      {
        id: 'study-h12',
        title: 'H12',
        config: { sandbox: { mode: 'required', allow_network: false } },
        frozen_finalists: [
          {
            run_id: 'run-cpu-train',
            source_digest: 's',
            checkpoints: [{ run_id: 'run-cpu-train', step: 50, path: '.mlstack/runs/run-cpu-train/checkpoints/step-50.pt', sha256: cpHash }],
          },
        ],
      },
    ],
    runs: [
      // 1. CPU-only managed training run: wall_time_sec = 30, NO GPU device_ids or telemetry!
      {
        id: 'run-cpu-train',
        study_id: 'study-h12',
        status: 'completed',
        timeout_seconds: 120,
        parameters: { steps: 50 },
        observed_steps: 50,
        wall_time_sec: 30,
        provenance: { source_digest: 's' },
        split_role: 'validation',
        split_digest: 'val-1',
        checkpoints: [{ run_id: 'run-cpu-train', step: 50, path: '.mlstack/runs/run-cpu-train/checkpoints/step-50.pt', sha256: cpHash }],
        created_at: '2026-01-01T00:00:00.000Z',
      },
      // 2. Unlaunched proposed holdout/test evaluation -> MUST be excluded from training denominator
      {
        id: 'run-proposed-test',
        study_id: 'study-h12',
        status: 'proposed',
        protocol: { dataset: 'test-v1', split: 'test', evaluation: 'acc' },
        split_role: 'test',
        split_digest: 'test-1',
        job_kind: 'eval',
        created_at: '2026-01-01T00:01:00.000Z',
      },
      // 3. Imported protected test evaluation -> NEVER counted as training 'verified' outcome
      {
        id: 'run-imported-test',
        study_id: 'study-h12',
        kind: 'imported',
        status: 'completed',
        parent_run_id: 'run-cpu-train',
        protocol: { dataset: 'test-v1', split: 'test', evaluation: 'acc' },
        split_role: 'test',
        split_digest: 'test-1',
        final_evaluation: { source_digest: 's', checkpoint_sha256: cpHash, frozen_at: '2026-01-01T00:02:00.000Z' },
        created_at: '2026-01-01T00:02:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-cpu-train',
        run_id: 'run-cpu-train',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:30.000Z',
        final_wall_time_sec: 30, // CPU wall time only!
        device_ids: [], // No GPU!
        telemetry: null, // No GPU telemetry!
        sandbox: DEFAULT_SANDBOX,
      },
    ],
    evalPeeks: [
      {
        split_key: 'test-v1:test-1:test',
        split_digest: 'test-1',
        split_role: 'test',
        peek_count: 1,
        run_ids: ['run-imported-test'],
      },
    ],
  });

  const { status, data: output } = exportJson(['--ledger', root]);
  // Completeness passes and excludes both non-training runs
  assert.equal(output.verification.completeness.ok, true);
  assert.equal(output.verification.completeness.excluded_unlaunched_eval_count, 1);
  assert.equal(output.verification.completeness.protected_eval_run_count, 1);
  assert.equal(output.scorecard_input.attempts.length, 1);
  assert.equal(output.scorecard_input.attempts.filter((a: any) => a.outcome === 'verified').length, 1);

  // CPU-only run MUST keep compute_seconds === null (NOT 30, NOT 0!)
  assert.equal(output.scorecard_input.attempts[0].compute_seconds, null);
  assert.equal(output.verification.gpu_time.cpu_only_count, 1);
  assert.equal(output.verification.gpu_time.measured_count, 0);
  // Honest gpu_time.ok (F4): CPU-only executed job has unmeasured GPU compute -> false (and exit 1)
  assert.equal(output.verification.gpu_time.ok, false);
  assert.equal(status, 1);
});

test('R6 export negative control 4: GPU measured zero stays 0, distinct from unmeasured GPU null', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [{ id: 'study-gpu', title: 'GPU', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-measured-zero',
        study_id: 'study-gpu',
        status: 'completed',
        parameters: { steps: 10 },
        observed_steps: 10,
        wall_time_sec: 0,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-unmeasured',
        study_id: 'study-gpu',
        status: 'completed',
        parameters: { steps: 10 },
        observed_steps: 10,
        wall_time_sec: null,
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-measured-zero',
        run_id: 'run-measured-zero',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:00.000Z',
        final_wall_time_sec: 0,
        device_ids: ['0'],
        telemetry: { ...DEFAULT_GPU_TELEMETRY, wall_time_sec: 0 },
        sandbox: DEFAULT_SANDBOX,
      },
      {
        id: 'job-unmeasured',
        run_id: 'run-unmeasured',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:30.000Z',
        final_wall_time_sec: null,
        device_ids: ['0'],
        telemetry: { ...DEFAULT_GPU_TELEMETRY, wall_time_sec: null },
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  const { data: output } = exportJson(['--ledger', root]);
  assert.equal(output.scorecard_input.attempts[0].compute_seconds, 0);
  assert.equal(output.scorecard_input.attempts[1].compute_seconds, null);
  assert.equal(output.verification.gpu_time.measured_count, 1);
  assert.equal(output.verification.gpu_time.unmeasured_count, 1);
  assert.equal(output.verification.gpu_time.ok, false);
  assert.ok(
    output.verification.gpu_time.discrepancies.some((d: any) => d.kind === 'unmeasured_gpu_compute'),
    JSON.stringify(output.verification.gpu_time.discrepancies),
  );
});

// ---------------------------------------------------------------------------
// F2: Register entry missing started_at or invalid ISO timestamp rejected
// ---------------------------------------------------------------------------

test('R6 export F2: register entry missing started_at or with invalid timestamp is rejected', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [{ id: 'study-f2', title: 'F2', config: null }],
    runs: [],
    jobs: [],
  });

  // Missing started_at
  const missingReg = buildRegister(root, [
    { attempt_id: 'setup-1', outcome: 'failed', reason: 'missing timestamp' },
  ], 'missing-ts.json');
  const res1 = runExporter(['--ledger', root, '--register', missingReg]);
  assert.notEqual(res1.status, 0);
  assert.match(res1.stderr, /started_at/i);

  // Non-ISO started_at (no timezone)
  const badReg = buildRegister(root, [
    { attempt_id: 'setup-2', started_at: '2026-01-01 00:00:00', outcome: 'failed' },
  ], 'bad-ts.json');
  const res2 = runExporter(['--ledger', root, '--register', badReg]);
  assert.notEqual(res2.status, 0);
  assert.match(res2.stderr, /started_at/i);
});

// ---------------------------------------------------------------------------
// F3 & F5: Broadened leak scanner & verification path redaction
// ---------------------------------------------------------------------------

test('R6 export F3/F5: broadened scanForLeaks catches non-lowercase usernames and verification redacts raw paths', async t => {
  const exporterMod = (await import(pathToFileURL(EXPORTER_CLI).href)) as {
    scanForLeaks: (payload: unknown) => string[];
  };
  const { scanForLeaks } = exporterMod;

  // Broadened regexes catch uppercase/digits/underscores/hyphens in /home/ and /Users/
  assert.ok(scanForLeaks({ note: '/home/Alice_123/project/file.py' }).length > 0);
  assert.ok(scanForLeaks({ note: '/Users/Dev-01/repo/model.pt' }).length > 0);
  assert.ok(scanForLeaks({ note: '.mlstack/runs/r1/checkpoints/c.pt' }).length > 0);
  assert.ok(scanForLeaks({ note: 'ledger.db-wal' }).length > 0);
  assert.equal(scanForLeaks({ attempt_id: 'attempt-001', outcome: 'verified' }).length, 0);

  // Even if a study_id embeds a host path, verification redacts it so sanitization stays clean
  const root = makeRoot(t);
  buildLedger(root, {
    studies: [
      {
        id: '/home/Alice_123/secret-study',
        title: 'Redaction Test',
        config: { sandbox: { mode: 'required', allow_network: false } },
      },
    ],
    runs: [
      {
        id: 'run-1',
        study_id: '/home/Alice_123/secret-study',
        status: 'completed',
        parameters: { steps: 10 },
        observed_steps: 10,
        wall_time_sec: 5,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-1',
        run_id: 'run-1',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:05.000Z',
        final_wall_time_sec: 5,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  const { status, data: output } = exportJson(['--ledger', root]);
  assert.equal(status, 0, JSON.stringify(output.verification, null, 2));
  assert.equal(output.verification.sanitization.ok, true);
  assert.equal(JSON.stringify(output).includes('/home/Alice_123'), false);
});

// ---------------------------------------------------------------------------
// Read-only guarantee (no WAL sidecar -> immutable=1 mode, bytes untouched)
// ---------------------------------------------------------------------------

test('R6 export read-only guarantee: immutable mode leaves ledger bytes unchanged and creates no sidecars', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [{ id: 'study-ro', title: 'RO', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-001',
        study_id: 'study-ro',
        status: 'completed',
        parameters: { steps: 100 },
        observed_steps: 100,
        wall_time_sec: 30,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-001',
        run_id: 'run-001',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:30.000Z',
        final_wall_time_sec: 30,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
    events: [
      { type: 'run.proposed', aggregate_id: 'run-001', payload: { intended_changes: 1 } },
      { type: 'run.completed', aggregate_id: 'run-001', payload: {} },
    ],
  });

  const dbPath = join(root, '.mlstack', 'ledger.db');
  const bytesBefore = readFileSync(dbPath);
  const hashBefore = createHash('sha256').update(bytesBefore).digest('hex');
  const walBefore = existsSync(dbPath + '-wal');
  const shmBefore = existsSync(dbPath + '-shm');

  const { status, data: output } = exportJson(['--ledger', root]);
  assert.equal(status, 0);
  assert.equal(output.verification.snapshot_mode, 'verified_snapshot');
  assert.equal(output.verification.completeness.ok, true);

  const bytesAfter = readFileSync(dbPath);
  const hashAfter = createHash('sha256').update(bytesAfter).digest('hex');
  assert.equal(hashBefore, hashAfter, 'Ledger bytes changed after export!');
  assert.deepEqual(bytesBefore, bytesAfter);
  assert.equal(existsSync(dbPath + '-wal'), walBefore, 'WAL file appeared after export');
  assert.equal(existsSync(dbPath + '-shm'), shmBefore, 'SHM file appeared after export');
});

// ---------------------------------------------------------------------------
// CLI help and usage error handling
// ---------------------------------------------------------------------------

test('R6 export CLI: help and usage error handling', () => {
  const help = runExporter(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--ledger/);
  assert.match(help.stdout, /--register/);
  assert.match(help.stdout, /--require-checkpoints/);
  assert.match(help.stdout, /--allow-failed-output/);
  assert.match(help.stdout, /read-only/i);

  const noLedger = runExporter([]);
  assert.equal(noLedger.status, 2);
  assert.match(noLedger.stderr, /--ledger is required/);

  const badLedger = runExporter(['--ledger', '/nonexistent/path']);
  assert.notEqual(badLedger.status, 0);
});

// ---------------------------------------------------------------------------
// Re-review regression tests: C2, H8, H9, H10, H11, H12
// ---------------------------------------------------------------------------

test('R6 export C2 regression: --ledger alias.db --out real.db (symlinked input) rejected without overwriting real.db', async t => {
  const root = makeRoot(t);
  buildLedger(root, {
    studies: [{ id: 'study-c2-alias', title: 'C2 Alias', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-001',
        study_id: 'study-c2-alias',
        status: 'completed',
        observed_steps: 50,
        wall_time_sec: 10,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-001',
        run_id: 'run-001',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:10.000Z',
        final_wall_time_sec: 10,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  // Place real.db OUTSIDE .mlstack/ so only canonical realpathSync alias detection protects it
  const realDb = join(root, 'real.db');
  writeFileSync(realDb, readFileSync(join(root, '.mlstack', 'ledger.db')));
  const aliasDb = join(root, 'alias.db');
  symlinkSync(realDb, aliasDb);

  const bytesBefore = readFileSync(realDb);
  const hashBefore = createHash('sha256').update(bytesBefore).digest('hex');

  // 1. Direct validateOutPath resolves realpathSync of alias.db -> rejects real.db
  const exporterMod = (await import(pathToFileURL(EXPORTER_CLI).href)) as {
    validateOutPath: (outPath: string, ctx: Record<string, unknown>) => unknown;
  };
  assert.throws(
    () => exporterMod.validateOutPath(realDb, { dbPath: aliasDb }),
    /aliases ledger/i,
  );

  // 2. CLI invocation `--ledger alias.db --out real.db` refuses BEFORE writing and preserves real.db
  const cliRes = runExporter(['--ledger', aliasDb, '--out', realDb]);
  assert.notEqual(cliRes.status, 0, '--ledger alias.db --out real.db must be rejected');
  assert.equal(
    createHash('sha256').update(readFileSync(realDb)).digest('hex'),
    hashBefore,
    'real.db was overwritten!',
  );

  // 3. Symlinked --ledger alone is also rejected
  const symOnlyRes = runExporter(['--ledger', aliasDb]);
  assert.notEqual(symOnlyRes.status, 0, 'symlinked --ledger must be rejected');
  assert.match(symOnlyRes.stderr, /symlink/i);

  // 4. Symlinked --register aliasing real-register.json is rejected without overwriting real-register.json
  const realReg = buildRegister(root, [
    { attempt_id: 'reg-1', started_at: '2025-12-31T23:00:00.000Z', outcome: 'failed' },
  ], 'real-register.json');
  const aliasReg = join(root, 'alias-register.json');
  symlinkSync(realReg, aliasReg);
  const regBefore = readFileSync(realReg, 'utf8');
  const regAliasRes = runExporter(['--ledger', root, '--register', aliasReg, '--out', realReg]);
  assert.notEqual(regAliasRes.status, 0, '--register alias-register.json --out real-register.json must be rejected');
  assert.equal(readFileSync(realReg, 'utf8'), regBefore, 'real-register.json was overwritten!');
});

test('R6 export H8 regression: PRAGMA wal_checkpoint(TRUNCATE) mid-copy is caught, retried cleanly, and persistent churn refuses export', async t => {
  const root = makeRoot(t);
  const stateDir = join(root, '.mlstack');
  mkdirSync(stateDir, { recursive: true });
  const dbPath = join(stateDir, 'ledger.db');

  const writer = new DatabaseSync(dbPath);
  t.after(() => {
    try { writer.close(); } catch { /* ignore */ }
  });
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  writer.exec(LEDGER_SCHEMA);
  writer.prepare("INSERT INTO meta VALUES ('schema_version', '3')").run();
  writer.prepare('INSERT INTO studies(id, data) VALUES (?, ?)').run(
    'study-race',
    JSON.stringify({
      id: 'study-race',
      title: 'Race Study',
      hypothesis: 'test',
      created_at: '2026-01-01T00:00:00.000Z',
      mode: 'autonomous',
      status: 'active',
      protocol_epoch: 1,
      config: { sandbox: { mode: 'required', allow_network: false } },
    }),
  );

  // Baseline completed run checkpointed into ledger.db
  const okEvidence = writeMetricsSnapshot(root, 'run-ok', 100);
  writer.prepare('INSERT INTO runs(id, data) VALUES (?, ?)').run(
    'run-ok',
    JSON.stringify({
      id: 'run-ok',
      study_id: 'study-race',
      kind: 'managed',
      spec: {
        name: 'run-ok',
        command: ['train.py'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'test-v1', split: 'val', evaluation: 'acc' },
        timeout_seconds: 120,
      },
      provenance: null,
      status: 'completed',
      ingestion: 'complete',
      ingestion_error: null,
      created_at: '2026-01-01T00:00:00.000Z',
      protocol_epoch: 1,
      summary_metrics: { primary_final: 0.4, primary_best: 0.4, wall_time_sec: 15 },
      metrics_evidence: okEvidence,
      checkpoints: [],
    }),
  );
  writer.prepare('INSERT INTO jobs(id, run_id, data) VALUES (?, ?, ?)').run(
    'job-ok',
    'run-ok',
    JSON.stringify({
      id: 'job-ok',
      run_id: 'run-ok',
      status: 'exited',
      created_at: '2026-01-01T00:00:00.000Z',
      started_at: '2026-01-01T00:00:00.000Z',
      finished_at: '2026-01-01T00:00:15.000Z',
      final_wall_time_sec: 15,
      device_ids: ['0'],
      telemetry: DEFAULT_GPU_TELEMETRY,
      sandbox: DEFAULT_SANDBOX,
    }),
  );
  writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');

  // Now commit a FAILED run ONLY in the uncheckpointed WAL
  writer.prepare('INSERT INTO runs(id, data) VALUES (?, ?)').run(
    'run-failed-in-wal',
    JSON.stringify({
      id: 'run-failed-in-wal',
      study_id: 'study-race',
      kind: 'managed',
      spec: {
        name: 'run-failed-in-wal',
        command: ['train.py'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'test-v1', split: 'val', evaluation: 'acc' },
        timeout_seconds: 120,
      },
      provenance: null,
      status: 'failed',
      ingestion: 'pending',
      ingestion_error: null,
      created_at: '2026-01-01T00:01:00.000Z',
      protocol_epoch: 1,
      summary_metrics: { primary_final: null, primary_best: null, wall_time_sec: 5 },
      checkpoints: [],
    }),
  );
  writer.prepare('INSERT INTO jobs(id, run_id, data) VALUES (?, ?, ?)').run(
    'job-failed-in-wal',
    'run-failed-in-wal',
    JSON.stringify({
      id: 'job-failed-in-wal',
      run_id: 'run-failed-in-wal',
      status: 'failed',
      created_at: '2026-01-01T00:01:00.000Z',
      started_at: '2026-01-01T00:01:00.000Z',
      finished_at: '2026-01-01T00:01:05.000Z',
      final_wall_time_sec: 5,
      device_ids: ['0'],
      telemetry: DEFAULT_GPU_TELEMETRY,
      sandbox: DEFAULT_SANDBOX,
    }),
  );

  const exporterMod = (await import(pathToFileURL(EXPORTER_CLI).href)) as {
    exportAttempts: (opts: Record<string, unknown>) => any;
  };

  // Part 1: Inject PRAGMA wal_checkpoint(TRUNCATE) between ledger.db copy and ledger.db-wal copy on attempt 1
  // Without post-copy detection this would copy old ledger.db + truncated -wal and silently drop run-failed-in-wal!
  let hookCalls = 0;
  const retried = exporterMod.exportAttempts({
    ledgerPath: root,
    onAfterDbCopy: ({ attempt }: { attempt: number }) => {
      hookCalls++;
      if (attempt === 1) {
        writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    },
  });
  assert.equal(hookCalls, 2, 'must detect mid-copy checkpoint race on attempt 1 and retry on attempt 2');
  assert.equal(retried.scorecard_input.attempts.length, 2, 'failed WAL run must NEVER be silently dropped');
  assert.equal(
    retried.scorecard_input.attempts.filter((a: any) => a.outcome === 'failed').length,
    1,
    'failed WAL run must be preserved after retry',
  );

  // Part 2: Persistent writer mutation on EVERY attempt -> must refuse export with explicit error
  let seq = 0;
  assert.throws(
    () =>
      exporterMod.exportAttempts({
        ledgerPath: root,
        onAfterDbCopy: () => {
          seq++;
          writer.prepare(
            'INSERT INTO events(id, type, aggregate_id, payload, created_at) VALUES (?, ?, ?, ?, ?)'
          ).run(`evt-churn-${seq}`, 'run.heartbeat', 'run-ok', '{}', '2026-01-01T00:02:00.000Z');
          writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        },
      }),
    /Inconsistent live WAL snapshot; retry after writer quiesces/,
  );
});

test('R6 export H9 regression: auto_mode dispatch events referencing nonexistent run or job fail completeness', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [{ id: 'study-auto', title: 'Auto Study', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-real-1',
        study_id: 'study-auto',
        status: 'completed',
        observed_steps: 100,
        wall_time_sec: 20,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-real-1',
        run_id: 'run-real-1',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:20.000Z',
        final_wall_time_sec: 20,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
    events: [
      // Valid dispatch referencing real run & job
      {
        type: 'auto_mode.job_dispatched',
        aggregate_id: 'study-auto',
        payload: { type: 'job_dispatched', run_id: 'run-real-1', job_id: 'job-real-1', job_kind: 'train' },
      },
      // Missing run AND missing job in job_dispatched
      {
        type: 'auto_mode.job_dispatched',
        aggregate_id: 'study-auto',
        payload: { type: 'job_dispatched', run_id: 'run-ghost-1', job_id: 'job-ghost-1', job_kind: 'train' },
      },
      // Missing run in checkpoint_eval_dispatched
      {
        type: 'auto_mode.checkpoint_eval_dispatched',
        aggregate_id: 'study-auto',
        payload: { type: 'checkpoint_eval_dispatched', run_id: 'run-ghost-eval', job_id: 'job-ghost-eval' },
      },
      // Missing run in turn_completed dispatched_run_ids
      {
        type: 'auto_mode.turn_completed',
        aggregate_id: 'study-auto',
        payload: { type: 'turn_completed', iteration: 1, status: 'completed', dispatched_run_ids: ['run-real-1', 'run-ghost-turn'] },
      },
    ],
  });

  const { status, data: output } = exportJson(['--ledger', root]);
  assert.equal(status, 1);
  assert.equal(output.verification.completeness.ok, false);
  const kinds = output.verification.completeness.discrepancies.map((d: any) => d.kind);
  assert.ok(kinds.includes('dispatch_event_run_missing_from_runs'), JSON.stringify(kinds));
  assert.ok(kinds.includes('dispatch_event_job_missing_from_jobs'), JSON.stringify(kinds));
});

test('R6 export H10 regression: declared spec.parameters.steps=600 without verified metric evidence and mismatched split_digest fail comparability', t => {
  // Part 1: Completed run with spec.parameters.steps=600 and NO verified metric evidence
  const root1 = makeRoot(t);
  buildLedger(root1, {
    studies: [{ id: 'study-declared', title: 'Declared Only', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-declared-only',
        study_id: 'study-declared',
        status: 'completed',
        parameters: { steps: 600 }, // Declared only -- NO metrics_evidence!
        timeout_seconds: 120,
        wall_time_sec: 30,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-declared-only',
        run_id: 'run-declared-only',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:30.000Z',
        final_wall_time_sec: 30,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  const res1 = exportJson(['--ledger', root1]);
  assert.equal(res1.status, 1);
  assert.equal(res1.data.verification.comparability.ok, false);
  assert.equal(res1.data.verification.comparability.equal_budget_comparable, false);
  assert.ok(
    res1.data.verification.comparability.discrepancies.some((d: any) => d.kind === 'missing_step_budget_observation'),
    JSON.stringify(res1.data.verification.comparability.discrepancies),
  );
  // Also H12: missing metrics_evidence means managed run cannot be 'verified'
  assert.equal(res1.data.scorecard_input.attempts[0].outcome, 'unresolved');

  // Part 2: Mismatched split_digest across runs fails comparability even with identical dataset/split/steps
  const root2 = makeRoot(t);
  buildLedger(root2, {
    studies: [{ id: 'study-split-digest', title: 'Split Digest', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-sd-1',
        study_id: 'study-split-digest',
        status: 'completed',
        observed_steps: 200,
        timeout_seconds: 120,
        split_role: 'validation',
        split_digest: 'digest-alpha',
        wall_time_sec: 20,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-sd-2',
        study_id: 'study-split-digest',
        status: 'completed',
        observed_steps: 200,
        timeout_seconds: 120,
        split_role: 'validation',
        split_digest: 'digest-beta', // Different split_digest!
        wall_time_sec: 20,
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-sd-1',
        run_id: 'run-sd-1',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:20.000Z',
        final_wall_time_sec: 20,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
      {
        id: 'job-sd-2',
        run_id: 'run-sd-2',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:20.000Z',
        final_wall_time_sec: 20,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  const res2 = exportJson(['--ledger', root2]);
  assert.equal(res2.status, 1);
  assert.equal(res2.data.verification.comparability.ok, false);
  assert.ok(
    res2.data.verification.comparability.discrepancies.some((d: any) => d.kind === 'protocol_mismatch'),
    JSON.stringify(res2.data.verification.comparability.discrepancies),
  );
});

test('R6 export H11 regression: lower-step checkpoint, wrong source_digest, wrong dataset_version peek, and missing freeze all fail and downgrade to unresolved', t => {
  const scenarios: Array<{
    name: string;
    expectedKind: string;
    omitFreeze?: boolean;
    evalCheckpoint?: 'lower' | 'frozen';
    evalSourceDigest?: string;
    peekDatasetVersion?: string;
  }> = [
    { name: 'lower-step checkpoint', expectedKind: 'final_evaluation_checkpoint_unbound', evalCheckpoint: 'lower' },
    { name: 'wrong source_digest', expectedKind: 'final_eval_source_digest_mismatch', evalSourceDigest: 'src-wrong' },
    { name: 'wrong dataset_version peek', expectedKind: 'missing_eval_peek_record', peekDatasetVersion: 'other-dataset-v99' },
    { name: 'missing freeze record', expectedKind: 'frozen_finalists_missing', omitFreeze: true },
  ];

  for (const scenario of scenarios) {
    const root = makeRoot(t);
    const cpDir = join(root, '.mlstack', 'runs', 'run-parent', 'checkpoints');
    mkdirSync(cpDir, { recursive: true });

    const lowerBytes = Buffer.from('step-50-weights');
    const lowerPath = join(cpDir, 'step-50.pt');
    writeFileSync(lowerPath, lowerBytes);
    const lowerHash = createHash('sha256').update(lowerBytes).digest('hex');

    const frozenBytes = Buffer.from('step-200-frozen-weights');
    const frozenPath = join(cpDir, 'step-200.pt');
    writeFileSync(frozenPath, frozenBytes);
    const frozenHash = createHash('sha256').update(frozenBytes).digest('hex');

    const chosenSha = scenario.evalCheckpoint === 'lower' ? lowerHash : frozenHash;

    buildLedger(root, {
      studies: [
        {
          id: 'study-h11-strict',
          title: scenario.name,
          config: { sandbox: { mode: 'required', allow_network: false } },
          ...(scenario.omitFreeze
            ? {}
            : {
                frozen_finalists: [
                  {
                    run_id: 'run-parent',
                    source_digest: 'src-frozen-1',
                    seed: 7,
                    checkpoints: [
                      {
                        run_id: 'run-parent',
                        step: 200,
                        path: '.mlstack/runs/run-parent/checkpoints/step-200.pt',
                        sha256: frozenHash,
                      },
                    ],
                  },
                ],
              }),
        },
      ],
      runs: [
        {
          id: 'run-parent',
          study_id: 'study-h11-strict',
          status: 'completed',
          seed: 7,
          timeout_seconds: 120,
          observed_steps: 200,
          wall_time_sec: 30,
          provenance: { source_digest: 'src-frozen-1' },
          split_role: 'validation',
          split_digest: 'val-d-1',
          checkpoints: [
            {
              run_id: 'run-parent',
              step: 50,
              path: '.mlstack/runs/run-parent/checkpoints/step-50.pt',
              sha256: lowerHash,
            },
            {
              run_id: 'run-parent',
              step: 200,
              path: '.mlstack/runs/run-parent/checkpoints/step-200.pt',
              sha256: frozenHash,
            },
          ],
          created_at: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'run-protected-import',
          study_id: 'study-h11-strict',
          kind: 'imported',
          status: 'completed',
          parent_run_id: 'run-parent',
          seed: 7,
          protocol: { dataset: 'test-v1', split: 'test', evaluation: 'acc' },
          split_role: 'test',
          split_digest: 'test-d-1',
          checkpoints: [
            {
              run_id: 'run-parent',
              step: 50,
              path: '.mlstack/runs/run-parent/checkpoints/step-50.pt',
              sha256: lowerHash,
            },
          ],
          final_evaluation: {
            source_digest: scenario.evalSourceDigest ?? 'src-frozen-1',
            checkpoint_sha256: chosenSha,
            frozen_at: '2026-01-01T00:02:00.000Z',
          },
          created_at: '2026-01-01T00:03:00.000Z',
        },
      ],
      jobs: [
        {
          id: 'job-parent',
          run_id: 'run-parent',
          status: 'exited',
          started_at: '2026-01-01T00:00:00.000Z',
          finished_at: '2026-01-01T00:00:30.000Z',
          final_wall_time_sec: 30,
          device_ids: ['0'],
          telemetry: DEFAULT_GPU_TELEMETRY,
          sandbox: DEFAULT_SANDBOX,
        },
      ],
      evalPeeks: [
        {
          split_key: `${scenario.peekDatasetVersion ?? 'test-v1'}:test-d-1:test`,
          dataset_version: scenario.peekDatasetVersion ?? 'test-v1',
          split_digest: 'test-d-1',
          split_role: 'test',
          peek_count: 1,
          run_ids: ['run-protected-import'],
        },
      ],
    });

    const { status, data: output } = exportJson(['--ledger', root]);
    assert.equal(status, 1, `scenario '${scenario.name}' must fail`);
    assert.equal(output.verification.checkpoint_integrity.ok, false, `scenario '${scenario.name}' checkpoint_integrity must be false`);
    const kinds = output.verification.checkpoint_integrity.discrepancies.map((d: any) => d.kind);
    assert.ok(kinds.includes(scenario.expectedKind), `scenario '${scenario.name}' expected ${scenario.expectedKind}, got ${JSON.stringify(kinds)}`);
    assert.equal(output.scorecard_input.attempts[0].outcome, 'unresolved', `scenario '${scenario.name}' must downgrade parent to unresolved`);
    assert.equal(output.scorecard_input.attempts[0].verified_at, null);
  }
});

test('R6 export H12 regression: disguised split="test" with split_role="validation", study-level startup_check, and opaque protocol IDs', t => {
  // Part 1: Disguised split='test' with split_role='validation' is classified as protected (never verified training)
  const root1 = makeRoot(t);
  buildLedger(root1, {
    studies: [{ id: 'study-disguised', title: 'Disguised', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-managed-disguised',
        study_id: 'study-disguised',
        kind: 'managed',
        status: 'completed',
        protocol: { dataset: 'test-v1', split: 'test', evaluation: 'acc' },
        split_role: 'validation', // Disguised!
        split_digest: 'test-d',
        observed_steps: 100,
        wall_time_sec: 15,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-imported-disguised',
        study_id: 'study-disguised',
        kind: 'imported',
        status: 'completed',
        parent_run_id: 'run-managed-disguised',
        protocol: { dataset: 'test-v1', split: 'test', evaluation: 'acc' },
        split_role: 'validation', // Disguised!
        split_digest: 'test-d',
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-managed-disguised',
        run_id: 'run-managed-disguised',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:15.000Z',
        final_wall_time_sec: 15,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  const res1 = exportJson(['--ledger', root1]);
  assert.equal(res1.status, 1);
  // Imported disguised run classified as protected (excluded from training attempts)
  assert.equal(res1.data.verification.completeness.protected_eval_run_count, 1);
  assert.equal(res1.data.scorecard_input.attempts.length, 1);
  // Managed disguised run MUST NOT be marked 'verified' training!
  assert.equal(res1.data.scorecard_input.attempts[0].outcome, 'unresolved');
  assert.equal(res1.data.scorecard_input.attempts[0].verified_at, null);

  // Part 2: Study requiring startup_check.enabled rejects run without verified startup_check_report
  const root2 = makeRoot(t);
  buildLedger(root2, {
    studies: [
      {
        id: 'study-startup',
        title: 'Startup Check Required',
        config: {
          sandbox: { mode: 'required', allow_network: false },
          startup_check: { enabled: true },
        },
      },
    ],
    runs: [
      {
        id: 'run-no-startup-report',
        study_id: 'study-startup',
        status: 'completed',
        observed_steps: 100,
        wall_time_sec: 10,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-verified-startup',
        study_id: 'study-startup',
        status: 'completed',
        observed_steps: 100,
        wall_time_sec: 10,
        startup_check_report: { status: 'verified' },
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-no-startup',
        run_id: 'run-no-startup-report',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:10.000Z',
        final_wall_time_sec: 10,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
      {
        id: 'job-verified-startup',
        run_id: 'run-verified-startup',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:10.000Z',
        final_wall_time_sec: 10,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  const res2 = exportJson(['--ledger', root2]);
  assert.equal(res2.data.scorecard_input.attempts[0].outcome, 'unresolved');
  assert.equal(res2.data.scorecard_input.attempts[0].verified_at, null);
  assert.equal(res2.data.scorecard_input.attempts[1].outcome, 'verified');

  // Part 3: Opaque protocol IDs (proto-<sha256[:12]>) ensure s3://bucket/data?token=TEST_ONLY never appears verbatim
  const root3 = makeRoot(t);
  buildLedger(root3, {
    studies: [{ id: 'study-proto-opaque', title: 'Opaque Proto', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-secret-url',
        study_id: 'study-proto-opaque',
        status: 'completed',
        protocol: {
          dataset: 's3://bucket/data?token=TEST_ONLY',
          split: 'val',
          evaluation: 'https://eval.internal/run?token=TEST_ONLY',
        },
        observed_steps: 100,
        wall_time_sec: 12,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-secret-url',
        run_id: 'run-secret-url',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:12.000Z',
        final_wall_time_sec: 12,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });

  const res3 = exportJson(['--ledger', root3]);
  assert.equal(res3.status, 0, JSON.stringify(res3.data.verification, null, 2));
  assert.equal(res3.data.verification.sanitization.ok, true);
  const fullJson = JSON.stringify(res3.data);
  assert.equal(fullJson.includes('s3://bucket/data?token=TEST_ONLY'), false);
  assert.equal(fullJson.includes('TEST_ONLY'), false);
  const protos: string[] = res3.data.verification.comparability.arms[0].protocol_identities;
  assert.equal(protos.length, 1);
  assert.match(protos[0]!, /^proto-[a-f0-9]{12}$/);
});

test('R6 export Astra final regressions: H8 no-WAL race, H9 jobless/cross-study dispatch, H10/H12 aux-only evidence, and H11 training finalist lineage', async t => {
  const mod = await import(pathToFileURL(EXPORTER_CLI).href);

  // 1. H8: initially no-WAL ledger where a writer creates/checkpoints a WAL mid-copy retries cleanly
  const rootH8 = makeRoot(t);
  buildLedger(rootH8, {
    studies: [{ id: 'study-h8-nowal', title: 'H8 No WAL', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-h8-1',
        study_id: 'study-h8-nowal',
        status: 'completed',
        observed_steps: 50,
        wall_time_sec: 10,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-h8-1',
        run_id: 'run-h8-1',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:10.000Z',
        final_wall_time_sec: 10,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });
  const dbPathH8 = join(rootH8, '.mlstack', 'ledger.db');
  assert.equal(existsSync(dbPathH8 + '-wal'), false, 'fixture starts without a WAL sidecar');
  let injectedOnce = false;
  let attemptsSeen = 0;
  let extraWriter: DatabaseSync | null = null;
  t.after(() => {
    try { extraWriter?.close(); } catch { /* ignore */ }
  });
  const h8Res = mod.exportAttempts({
    ledgerPath: rootH8,
    onAfterDbCopy({ attempt }: { attempt: number }) {
      attemptsSeen = attempt;
      if (attempt === 1 && !injectedOnce) {
        injectedOnce = true;
        extraWriter = new DatabaseSync(dbPathH8);
        extraWriter.exec('PRAGMA journal_mode=WAL;');
        extraWriter.prepare('INSERT INTO events(id, type, aggregate_id, payload, created_at) VALUES (?, ?, ?, ?, ?)').run(
          'evt-h8-race',
          'study.noted',
          'study-h8-nowal',
          '{}',
          '2026-01-01T00:01:00.000Z',
        );
      }
    },
  });
  assert.equal(attemptsSeen >= 2, true, 'must detect WAL appearing mid-copy and retry');
  assert.equal(h8Res.verification.snapshot_mode, 'wal_snapshot');
  assert.equal(h8Res.verification.completeness.ok, true);

  // 2. H9: turn_completed referencing an approved run with 0 jobs OR a run from another study fails completeness
  const rootH9 = makeRoot(t);
  buildLedger(rootH9, {
    studies: [
      { id: 'study-h9-a', title: 'H9 A', config: { sandbox: { mode: 'required', allow_network: false } } },
      { id: 'study-h9-b', title: 'H9 B', config: { sandbox: { mode: 'required', allow_network: false } } },
    ],
    runs: [
      {
        id: 'run-h9-jobless',
        study_id: 'study-h9-a',
        status: 'approved',
        observed_steps: 50,
        wall_time_sec: 10,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-h9-other-study',
        study_id: 'study-h9-b',
        status: 'completed',
        observed_steps: 50,
        wall_time_sec: 10,
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-h9-other-study',
        run_id: 'run-h9-other-study',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:10.000Z',
        final_wall_time_sec: 10,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
    events: [
      {
        type: 'auto_mode.turn_completed',
        aggregate_id: 'study-h9-a',
        payload: { study_id: 'study-h9-a', dispatched_run_ids: ['run-h9-jobless', 'run-h9-other-study'] },
      },
    ],
  });
  const h9Res = exportJson(['--ledger', rootH9]);
  assert.equal(h9Res.status, 1);
  assert.equal(h9Res.data.verification.completeness.ok, false);
  assert.ok(
    h9Res.data.verification.completeness.discrepancies.some((d: any) => d.kind === 'dispatch_event_run_missing_job'),
    JSON.stringify(h9Res.data.verification.completeness.discrepancies),
  );
  assert.ok(
    h9Res.data.verification.completeness.discrepancies.some((d: any) => d.kind === 'dispatch_event_run_study_mismatch'),
    JSON.stringify(h9Res.data.verification.completeness.discrepancies),
  );

  // 3. H10/H12: auxiliary-only metrics_evidence + diagnostics.total_steps=600 MUST NOT qualify as verified or comparable
  const rootH10 = makeRoot(t);
  const auxSnapDir = join(rootH10, '.mlstack', 'runs', 'run-aux-only');
  mkdirSync(auxSnapDir, { recursive: true });
  const auxSnapPath = join(auxSnapDir, 'metrics.snapshot.json');
  const auxSnapBytes = Buffer.from(
    JSON.stringify({
      schema_version: 1,
      metrics: [{ name: 'train_loss', step: 600, value: 0.12 }],
    }),
  );
  writeFileSync(auxSnapPath, auxSnapBytes);
  const auxEvidence = {
    run_id: 'run-aux-only',
    kind: 'metrics' as const,
    artifact: '.mlstack/runs/run-aux-only/metrics.snapshot.json',
    sha256: createHash('sha256').update(auxSnapBytes).digest('hex'),
    captured_at: '2026-01-01T00:00:15.000Z',
  };
  buildLedger(rootH10, {
    studies: [{ id: 'study-h10-aux', title: 'H10 Aux Only', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-aux-only',
        study_id: 'study-h10-aux',
        status: 'completed',
        metric: 'val_loss',
        direction: 'minimize',
        metrics_evidence: auxEvidence,
        diagnostics: { total_steps: 600 },
        wall_time_sec: 15,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-aux-only',
        run_id: 'run-aux-only',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:15.000Z',
        final_wall_time_sec: 15,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });
  const h10Res = exportJson(['--ledger', rootH10]);
  assert.equal(h10Res.status, 1);
  assert.equal(h10Res.data.scorecard_input.attempts[0].outcome, 'unresolved');
  assert.equal(h10Res.data.scorecard_input.attempts[0].verified_at, null);
  assert.equal(h10Res.data.verification.comparability.ok, false);
  assert.ok(
    h10Res.data.verification.comparability.discrepancies.some((d: any) => d.kind === 'missing_step_budget_observation'),
    JSON.stringify(h10Res.data.verification.comparability.discrepancies),
  );

  // 4. H11: training finalist lineage (epoch, source_digest, seed, checkpoint membership) verified even with NO protected import
  const rootH11 = makeRoot(t);
  const cpDir = join(rootH11, '.mlstack', 'runs', 'run-fin-1', 'checkpoints');
  mkdirSync(cpDir, { recursive: true });
  const cpRunBytes = Buffer.from('run-ckpt');
  const cpOtherBytes = Buffer.from('unregistered-ckpt');
  writeFileSync(join(cpDir, 'step-10.pt'), cpRunBytes);
  writeFileSync(join(cpDir, 'step-99.pt'), cpOtherBytes);
  const cpRunHash = createHash('sha256').update(cpRunBytes).digest('hex');
  const cpOtherHash = createHash('sha256').update(cpOtherBytes).digest('hex');
  buildLedger(rootH11, {
    studies: [
      {
        id: 'study-h11-train',
        title: 'H11 Train Lineage',
        config: { sandbox: { mode: 'required', allow_network: false } },
        frozen_finalists: [
          {
            run_id: 'run-fin-1',
            protocol_epoch: 2,
            source_digest: 'wrong-source-digest',
            seed: 99,
            checkpoints: [
              {
                run_id: 'run-fin-1',
                step: 99,
                path: '.mlstack/runs/run-fin-1/checkpoints/step-99.pt',
                sha256: cpOtherHash,
              },
            ],
          },
        ],
      },
    ],
    runs: [
      {
        id: 'run-fin-1',
        study_id: 'study-h11-train',
        status: 'completed',
        protocol_epoch: 1,
        seed: 7,
        provenance: { source_digest: 'real-source-digest' },
        observed_steps: 100,
        wall_time_sec: 15,
        split_role: 'validation',
        split_digest: 'val-d-1',
        checkpoints: [
          {
            run_id: 'run-fin-1',
            step: 10,
            path: '.mlstack/runs/run-fin-1/checkpoints/step-10.pt',
            sha256: cpRunHash,
          },
        ],
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-fin-1',
        run_id: 'run-fin-1',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:15.000Z',
        final_wall_time_sec: 15,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });
  const h11Res = exportJson(['--ledger', rootH11]);
  assert.equal(h11Res.status, 1);
  assert.equal(h11Res.data.verification.checkpoint_integrity.ok, false);
  const h11Kinds = new Set(h11Res.data.verification.checkpoint_integrity.discrepancies.map((d: any) => d.kind));
  assert.ok(h11Kinds.has('frozen_finalist_protocol_epoch_mismatch'), [...h11Kinds].join(', '));
  assert.ok(h11Kinds.has('frozen_finalist_source_digest_mismatch'), [...h11Kinds].join(', '));
  assert.ok(h11Kinds.has('frozen_finalist_seed_mismatch'), [...h11Kinds].join(', '));
  assert.ok(h11Kinds.has('frozen_finalist_checkpoint_not_on_run'), [...h11Kinds].join(', '));
  assert.equal(h11Res.data.scorecard_input.attempts[0].outcome, 'unresolved');

  // 5. Astra final H9/H10/H11/H12 edge-case regressions:
  //    (a) H9: payload.study_id='study-b' on aggregate_id='study-a' with study-b's run/job MUST fail completeness
  const rootH9b = makeRoot(t);
  buildLedger(rootH9b, {
    studies: [
      { id: 'study-a', title: 'A', config: { sandbox: { mode: 'required', allow_network: false } } },
      { id: 'study-b', title: 'B', config: { sandbox: { mode: 'required', allow_network: false } } },
    ],
    runs: [
      {
        id: 'run-b-1',
        study_id: 'study-b',
        status: 'completed',
        observed_steps: 50,
        wall_time_sec: 10,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-b-1',
        run_id: 'run-b-1',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:10.000Z',
        final_wall_time_sec: 10,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
    events: [
      {
        type: 'auto_mode.job_dispatched',
        aggregate_id: 'study-a',
        payload: { study_id: 'study-b', run_id: 'run-b-1', job_id: 'job-b-1' },
      },
    ],
  });
  const h9bRes = exportJson(['--ledger', rootH9b]);
  assert.equal(h9bRes.status, 1);
  assert.equal(h9bRes.data.verification.completeness.ok, false);
  const h9bKinds = new Set(h9bRes.data.verification.completeness.discrepancies.map((d: any) => d.kind));
  assert.ok(h9bKinds.has('dispatch_event_study_id_conflict'), [...h9bKinds].join(', '));
  assert.ok(h9bKinds.has('dispatch_event_run_study_mismatch'), [...h9bKinds].join(', '));

  //    (b) H10 (step: 0.5 fractional step) & H12 (exact metric `"acc "` vs `"acc"`)
  const rootH10b = makeRoot(t);
  const fracDir = join(rootH10b, '.mlstack', 'runs', 'run-frac');
  mkdirSync(fracDir, { recursive: true });
  const fracBytes = Buffer.from(JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_loss', step: 0.5, value: 0.3 }] }));
  writeFileSync(join(fracDir, 'metrics.snapshot.json'), fracBytes);
  const padDir = join(rootH10b, '.mlstack', 'runs', 'run-pad-metric');
  mkdirSync(padDir, { recursive: true });
  const padBytes = Buffer.from(JSON.stringify({ schema_version: 1, metrics: [{ name: 'acc', step: 50, value: 0.8 }] }));
  writeFileSync(join(padDir, 'metrics.snapshot.json'), padBytes);
  buildLedger(rootH10b, {
    studies: [{ id: 'study-h10-h12', title: 'H10/H12', config: { sandbox: { mode: 'required', allow_network: false } } }],
    runs: [
      {
        id: 'run-frac',
        study_id: 'study-h10-h12',
        status: 'completed',
        metric: 'val_loss',
        direction: 'minimize',
        metrics_evidence: {
          run_id: 'run-frac',
          kind: 'metrics',
          artifact: '.mlstack/runs/run-frac/metrics.snapshot.json',
          sha256: createHash('sha256').update(fracBytes).digest('hex'),
          captured_at: '2026-01-01T00:00:10.000Z',
        },
        wall_time_sec: 10,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-pad-metric',
        study_id: 'study-h10-h12',
        status: 'completed',
        metric: 'acc ',
        direction: 'maximize',
        metrics_evidence: {
          run_id: 'run-pad-metric',
          kind: 'metrics',
          artifact: '.mlstack/runs/run-pad-metric/metrics.snapshot.json',
          sha256: createHash('sha256').update(padBytes).digest('hex'),
          captured_at: '2026-01-01T00:01:10.000Z',
        },
        wall_time_sec: 10,
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-frac',
        run_id: 'run-frac',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:10.000Z',
        final_wall_time_sec: 10,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
      {
        id: 'job-pad-metric',
        run_id: 'run-pad-metric',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:10.000Z',
        final_wall_time_sec: 10,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });
  const h10bRes = exportJson(['--ledger', rootH10b]);
  assert.equal(h10bRes.status, 1);
  assert.equal(h10bRes.data.scorecard_input.attempts[0].outcome, 'unresolved', 'fractional step 0.5 must not be verified');
  assert.equal(h10bRes.data.scorecard_input.attempts[1].outcome, 'unresolved', 'exact metric "acc " must not match "acc"');
  assert.equal(h10bRes.data.verification.comparability.ok, false);

  //    (c) H11: registered step-10 checkpoint relabeled as step-99 in frozen_finalists MUST fail
  const rootH11b = makeRoot(t);
  const cpDirB = join(rootH11b, '.mlstack', 'runs', 'run-relabel', 'checkpoints');
  mkdirSync(cpDirB, { recursive: true });
  const relabelBytes = Buffer.from('step-10-weights');
  writeFileSync(join(cpDirB, 'step-10.pt'), relabelBytes);
  const relabelHash = createHash('sha256').update(relabelBytes).digest('hex');
  buildLedger(rootH11b, {
    studies: [
      {
        id: 'study-h11-relabel',
        title: 'H11 Relabel',
        config: { sandbox: { mode: 'required', allow_network: false } },
        frozen_finalists: [
          {
            run_id: 'run-relabel',
            protocol_epoch: 1,
            source_digest: 'src-ok',
            seed: 1,
            checkpoints: [
              {
                run_id: 'run-relabel',
                step: 99,
                path: '.mlstack/runs/run-relabel/checkpoints/step-10.pt',
                sha256: relabelHash,
              },
            ],
          },
        ],
      },
    ],
    runs: [
      {
        id: 'run-relabel',
        study_id: 'study-h11-relabel',
        status: 'completed',
        protocol_epoch: 1,
        seed: 1,
        provenance: { source_digest: 'src-ok' },
        observed_steps: 10,
        wall_time_sec: 10,
        split_role: 'validation',
        split_digest: 'val-d',
        checkpoints: [
          {
            run_id: 'run-relabel',
            step: 10,
            path: '.mlstack/runs/run-relabel/checkpoints/step-10.pt',
            sha256: relabelHash,
          },
        ],
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-relabel',
        run_id: 'run-relabel',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:10.000Z',
        final_wall_time_sec: 10,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });
  const h11bRes = exportJson(['--ledger', rootH11b]);
  assert.equal(h11bRes.status, 1);
  assert.equal(h11bRes.data.verification.checkpoint_integrity.ok, false);
  assert.ok(
    h11bRes.data.verification.checkpoint_integrity.discrepancies.some((d: any) => d.kind === 'frozen_finalist_checkpoint_not_on_run'),
    JSON.stringify(h11bRes.data.verification.checkpoint_integrity.discrepancies),
  );
  assert.equal(h11bRes.data.scorecard_input.attempts[0].outcome, 'unresolved');

  //    (d) H9: aggregate_id="unknown" or "" with no payload.study_id MUST fail completeness
  for (const badAgg of ['unknown', '']) {
    const rootBadAgg = makeRoot(t);
    buildLedger(rootBadAgg, {
      studies: [{ id: 'study-real', title: 'Real', config: { sandbox: { mode: 'required', allow_network: false } } }],
      runs: [
        {
          id: 'run-real-1',
          study_id: 'study-real',
          status: 'completed',
          observed_steps: 50,
          wall_time_sec: 10,
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
      jobs: [
        {
          id: 'job-real-1',
          run_id: 'run-real-1',
          status: 'exited',
          started_at: '2026-01-01T00:00:00.000Z',
          finished_at: '2026-01-01T00:00:10.000Z',
          final_wall_time_sec: 10,
          device_ids: ['0'],
          telemetry: DEFAULT_GPU_TELEMETRY,
          sandbox: DEFAULT_SANDBOX,
        },
      ],
      events: [
        {
          type: 'auto_mode.job_dispatched',
          aggregate_id: badAgg,
          payload: { run_id: 'run-real-1', job_id: 'job-real-1' },
        },
      ],
    });
    const badAggRes = exportJson(['--ledger', rootBadAgg]);
    assert.equal(badAggRes.status, 1, `aggregate_id=${JSON.stringify(badAgg)} must fail export`);
    assert.equal(badAggRes.data.verification.completeness.ok, false);

    // Also under --study scoping: blank/"unknown" aggregate_id referencing study-real's run/job must NOT disappear!
    const badAggScoped = exportJson(['--ledger', rootBadAgg, '--study', 'study-real']);
    assert.equal(badAggScoped.status, 1, `--study study-real with aggregate_id=${JSON.stringify(badAgg)} must fail export`);
    assert.equal(badAggScoped.data.verification.completeness.ok, false);
  }

  //    (e) H11: frozen checkpoint with missing run_id OR trailing-space path MUST fail
  const rootH11c = makeRoot(t);
  const cpDirC = join(rootH11c, '.mlstack', 'runs', 'run-exact', 'checkpoints');
  mkdirSync(cpDirC, { recursive: true });
  const exactBytes = Buffer.from('same-bytes');
  writeFileSync(join(cpDirC, 'step-10.pt'), exactBytes);
  writeFileSync(join(cpDirC, 'step-10.pt '), exactBytes);
  const exactHash = createHash('sha256').update(exactBytes).digest('hex');
  buildLedger(rootH11c, {
    studies: [
      {
        id: 'study-h11-exact',
        title: 'H11 Exact',
        config: { sandbox: { mode: 'required', allow_network: false } },
        frozen_finalists: [
          {
            run_id: 'run-exact',
            protocol_epoch: 1,
            source_digest: 'src-exact',
            seed: 1,
            checkpoints: [
              {
                // Missing run_id
                step: 10,
                path: '.mlstack/runs/run-exact/checkpoints/step-10.pt',
                sha256: exactHash,
              },
              {
                run_id: 'run-exact',
                step: 10,
                // Trailing space path
                path: '.mlstack/runs/run-exact/checkpoints/step-10.pt ',
                sha256: exactHash,
              },
            ],
          },
        ],
      },
    ],
    runs: [
      {
        id: 'run-exact',
        study_id: 'study-h11-exact',
        status: 'completed',
        protocol_epoch: 1,
        seed: 1,
        provenance: { source_digest: 'src-exact' },
        observed_steps: 10,
        wall_time_sec: 10,
        split_role: 'validation',
        split_digest: 'val-d',
        checkpoints: [
          {
            run_id: 'run-exact',
            step: 10,
            path: '.mlstack/runs/run-exact/checkpoints/step-10.pt',
            sha256: exactHash,
          },
        ],
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-exact',
        run_id: 'run-exact',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:10.000Z',
        final_wall_time_sec: 10,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });
  const h11cRes = exportJson(['--ledger', rootH11c]);
  assert.equal(h11cRes.status, 1);
  assert.equal(h11cRes.data.verification.checkpoint_integrity.ok, false);
  const h11cKinds = new Set(h11cRes.data.verification.checkpoint_integrity.discrepancies.map((d: any) => d.kind));
  assert.ok(h11cKinds.has('frozen_finalist_checkpoint_run_mismatch'), [...h11cKinds].join(', '));
  assert.ok(h11cKinds.has('frozen_finalist_checkpoint_not_on_run'), [...h11cKinds].join(', '));
  assert.equal(h11cRes.data.scorecard_input.attempts[0].outcome, 'unresolved');

  //    (f) H11: malformed step-20 checkpoint on run (missing run_id) must NOT be silently dropped to let step-10 pass
  const rootH11d = makeRoot(t);
  const cpDirD = join(rootH11d, '.mlstack', 'runs', 'run-malformed-hi', 'checkpoints');
  mkdirSync(cpDirD, { recursive: true });
  const cp10Bytes = Buffer.from('ckpt-step-10');
  const cp20Bytes = Buffer.from('ckpt-step-20');
  writeFileSync(join(cpDirD, 'step-10.pt'), cp10Bytes);
  writeFileSync(join(cpDirD, 'step-20.pt'), cp20Bytes);
  const cp10Hash = createHash('sha256').update(cp10Bytes).digest('hex');
  const cp20Hash = createHash('sha256').update(cp20Bytes).digest('hex');
  buildLedger(rootH11d, {
    studies: [
      {
        id: 'study-h11-malformed',
        title: 'H11 Malformed High Step',
        config: { sandbox: { mode: 'required', allow_network: false } },
        frozen_finalists: [
          {
            run_id: 'run-malformed-hi',
            protocol_epoch: 1,
            source_digest: 'src-m',
            seed: 1,
            checkpoints: [
              {
                run_id: 'run-malformed-hi',
                step: 10,
                path: '.mlstack/runs/run-malformed-hi/checkpoints/step-10.pt',
                sha256: cp10Hash,
              },
            ],
          },
        ],
      },
    ],
    runs: [
      {
        id: 'run-malformed-hi',
        study_id: 'study-h11-malformed',
        status: 'completed',
        protocol_epoch: 1,
        seed: 1,
        provenance: { source_digest: 'src-m' },
        observed_steps: 20,
        wall_time_sec: 10,
        split_role: 'validation',
        split_digest: 'val-d',
        checkpoints: [
          {
            run_id: 'run-malformed-hi',
            step: 10,
            path: '.mlstack/runs/run-malformed-hi/checkpoints/step-10.pt',
            sha256: cp10Hash,
          },
          {
            // Malformed higher-step checkpoint missing run_id
            step: 20,
            path: '.mlstack/runs/run-malformed-hi/checkpoints/step-20.pt',
            sha256: cp20Hash,
          } as any,
        ],
        created_at: '2026-01-01T00:00:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-malformed-hi',
        run_id: 'run-malformed-hi',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:10.000Z',
        final_wall_time_sec: 10,
        device_ids: ['0'],
        telemetry: DEFAULT_GPU_TELEMETRY,
        sandbox: DEFAULT_SANDBOX,
      },
    ],
  });
  const h11dRes = exportJson(['--ledger', rootH11d]);
  assert.equal(h11dRes.status, 1);
  assert.equal(h11dRes.data.verification.checkpoint_integrity.ok, false);
  assert.ok(
    h11dRes.data.verification.checkpoint_integrity.discrepancies.some((d: any) => d.kind === 'run_checkpoint_malformed'),
    JSON.stringify(h11dRes.data.verification.checkpoint_integrity.discrepancies),
  );
  assert.equal(h11dRes.data.scorecard_input.attempts[0].outcome, 'unresolved');
});
