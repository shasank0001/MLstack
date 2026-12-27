import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

interface FixtureRun {
  id: string;
  study_id: string;
  status: 'proposed' | 'approved' | 'active' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  attempt_id?: string;
  parent_run_id?: string | null;
  protocol_epoch?: number;
  seed?: number;
  timeout_seconds?: number;
  split_role?: string;
  split_digest?: string;
  wall_time_sec?: number | null;
  ingestion?: string;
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
  sandbox?: { requested_mode: string; effective_mode: string; network_isolated: boolean; cgroups_applied: boolean } | null;
  watchdog_trigger?: unknown;
  finalization?: { recovered_at?: string | null } | null;
}

interface FixtureStudy {
  id: string;
  title: string;
  config?: {
    sandbox?: { mode: string; allow_network: boolean };
    max_wall_time_sec?: number;
  } | null;
}

function buildLedger(
  root: string,
  options: {
    studies?: FixtureStudy[];
    runs?: FixtureRun[];
    jobs?: FixtureJob[];
    events?: Array<{ type: string; aggregate_id: string; payload: unknown; created_at?: string }>;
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
      protocol_epoch: 1,
      config: study.config ?? null,
    }));
  }

  for (const run of options.runs ?? []) {
    const runData = {
      id: run.id,
      study_id: run.study_id,
      kind: 'managed',
      spec: {
        name: run.id,
        command: ['train.py'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'test-v1', split: 'val', evaluation: 'acc' },
        timeout_seconds: run.timeout_seconds ?? 60,
        seed: run.seed,
        split_role: run.split_role,
        split_digest: run.split_digest,
      },
      provenance: null,
      status: run.status,
      ingestion: run.ingestion ?? (run.status === 'completed' ? 'complete' : 'pending'),
      ingestion_error: null,
      created_at: run.created_at ?? '2026-01-01T00:00:00.000Z',
      parent_run_id: run.parent_run_id ?? null,
      protocol_epoch: run.protocol_epoch ?? 1,
      attempt_id: run.attempt_id,
      summary_metrics: run.wall_time_sec != null ? {
        primary_final: 0.5,
        primary_best: 0.5,
        wall_time_sec: run.wall_time_sec,
      } : null,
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

  db.close();
}

function buildRegister(root: string, entries: Array<Record<string, unknown>>, filename = 'setup-register.json'): string {
  const registerPath = join(root, filename);
  writeFileSync(registerPath, JSON.stringify(entries, null, 2));
  return registerPath;
}

function exportJson(args: string[]) {
  const result = spawnSync(process.execPath, [EXPORTER_CLI, ...args], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.ifError(result.error);
  // Exit code 0 = all checks pass, 1 = some verification failed (still valid JSON output)
  assert.ok(result.status === 0 || result.status === 1, `unexpected exit ${result.status}: ${result.stderr}`);
  return JSON.parse(result.stdout) as any;
}

function makeRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-export-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// ---------------------------------------------------------------------------
// Positive control: clean study + setup register -> all checks pass
// ---------------------------------------------------------------------------

test('R6 export positive control: clean study + register passes all checks and feeds scorecard', t => {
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
        id: 'run-001',
        study_id: 'study-arm-a',
        status: 'completed',
        attempt_id: 'attempt-001',
        seed: 1,
        timeout_seconds: 300,
        split_role: 'validation',
        split_digest: 'abc123',
        wall_time_sec: 45.5,
        ingestion: 'complete',
        diff_stats: { lines_added: 10, lines_removed: 2, files_changed: 1 },
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-002',
        study_id: 'study-arm-a',
        status: 'failed',
        attempt_id: 'attempt-002',
        seed: 2,
        timeout_seconds: 300,
        split_role: 'validation',
        split_digest: 'abc123',
        wall_time_sec: 10.0,
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-001',
        run_id: 'run-001',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:45.500Z',
        final_wall_time_sec: 45.5,
        sandbox: { requested_mode: 'required', effective_mode: 'bwrap', network_isolated: true, cgroups_applied: true },
      },
      {
        id: 'job-002',
        run_id: 'run-002',
        status: 'failed',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:10.000Z',
        final_wall_time_sec: 10.0,
        sandbox: { requested_mode: 'required', effective_mode: 'bwrap', network_isolated: true, cgroups_applied: true },
      },
    ],
    events: [
      { type: 'run.proposed', aggregate_id: 'run-001', payload: { intended_changes: 1 } },
      { type: 'run.proposed', aggregate_id: 'run-002', payload: { intended_changes: 1 } },
    ],
  });

  const registerPath = buildRegister(root, [
    {
      attempt_id: 'setup-fail-001',
      run_id: null,
      started_at: '2025-12-31T23:00:00.000Z',
      ended_at: '2025-12-31T23:00:30.000Z',
      outcome: 'failed',
      reason: 'CUDA out of memory during setup',
    },
  ]);

  const output = exportJson(['--ledger', root, '--register', registerPath]);

  // Completeness: all 3 attempts (2 ledger + 1 register) accounted for
  assert.equal(output.verification.completeness.ok, true, JSON.stringify(output.verification.completeness.discrepancies));
  assert.equal(output.verification.completeness.ledger_attempt_count, 2);
  assert.equal(output.verification.completeness.register_attempt_count, 1);
  assert.equal(output.verification.completeness.exported_attempt_count, 3);

  // Comparability: same isolation, same timeout across attempts
  assert.equal(output.verification.comparability.ok, true, JSON.stringify(output.verification.comparability.discrepancies));

  // GPU time: both ledger attempts have measured compute, register attempt is null
  assert.equal(output.verification.gpu_time.measured_count, 2);
  assert.equal(output.verification.gpu_time.unmeasured_count, 1);

  // Sanitization: no leaks
  assert.equal(output.verification.sanitization.ok, true, JSON.stringify(output.verification.sanitization.leaks));

  // Scorecard input is valid and has 3 attempts
  assert.equal(output.scorecard_input.schema_version, 1);
  assert.equal(output.scorecard_input.attempts.length, 3);

  // Verify no _internal fields leaked into scorecard_input
  for (const attempt of output.scorecard_input.attempts) {
    assert.equal(attempt._internal, undefined);
    assert.equal(attempt.worktree_path, undefined);
    assert.equal(attempt.command, undefined);
    assert.equal(attempt.prompt, undefined);
  }

  // Pipe scorecard_input into r6-scorecard.mjs -- must validate cleanly
  const scoreResult = spawnSync(process.execPath, [SCORECARD_CLI, '-'], {
    encoding: 'utf8',
    input: JSON.stringify(output.scorecard_input),
    timeout: 10000,
  });
  assert.ifError(scoreResult.error);
  assert.equal(scoreResult.status, 0, scoreResult.stderr);
  const scorecard = JSON.parse(scoreResult.stdout);
  assert.equal(scorecard.attempt_count, 3);
  assert.equal(scorecard.metrics.verified_attempts, 1);
  assert.equal(scorecard.metrics.failed_attempts, 2); // 1 ledger failed + 1 register failed
});

// ---------------------------------------------------------------------------
// Negative control 1: register run_id colliding with ledger run blocks completeness
// ---------------------------------------------------------------------------

test('R6 export negative control 1: register entry colliding with ledger run blocks completeness', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [{ id: 'study-a', title: 'A', config: null }],
    runs: [
      {
        id: 'run-001',
        study_id: 'study-a',
        status: 'completed',
        attempt_id: 'attempt-001',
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
      },
    ],
  });

  // Register entry references run-001 which already exists in the ledger -- double-count
  const registerPath = buildRegister(root, [
    { attempt_id: 'setup-fail-001', run_id: 'run-001', started_at: '2025-12-31T23:00:00Z', ended_at: '2025-12-31T23:00:30Z', outcome: 'failed', reason: 'OOM' },
  ]);

  const output = exportJson(['--ledger', root, '--register', registerPath]);
  assert.equal(output.verification.completeness.ok, false);
  assert.ok(
    output.verification.completeness.discrepancies.some((d: any) => d.kind === 'register_run_id_collides_with_ledger'),
    JSON.stringify(output.verification.completeness.discrepancies),
  );
});

// ---------------------------------------------------------------------------
// Negative control 2: double-counting a retried run blocks completeness
// ---------------------------------------------------------------------------

test('R6 export negative control 2: same attempt_id on multiple runs blocks completeness', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [{ id: 'study-a', title: 'A', config: null }],
    runs: [
      {
        id: 'run-001',
        study_id: 'study-a',
        status: 'failed',
        attempt_id: 'attempt-retry',
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-002',
        study_id: 'study-a',
        status: 'completed',
        attempt_id: 'attempt-retry', // Same attempt_id -- double count!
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
  });

  const output = exportJson(['--ledger', root]);

  assert.equal(output.verification.completeness.ok, false);
  assert.ok(
    output.verification.completeness.discrepancies.some((d: any) => d.kind === 'attempt_id_spans_multiple_runs'),
    JSON.stringify(output.verification.completeness.discrepancies),
  );
});

// ---------------------------------------------------------------------------
// Negative control 3: Study 1's 180 vs 600 steps blocks comparability
// ---------------------------------------------------------------------------

test('R6 export negative control 3: mismatched timeout budgets (180 vs 600) block comparability even with matched seeds', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [
      {
        id: 'study-1',
        title: 'Study 1',
        config: {
          sandbox: { mode: 'auto', allow_network: false },
          max_wall_time_sec: 600,
        },
      },
    ],
    runs: [
      {
        id: 'run-baseline',
        study_id: 'study-1',
        status: 'completed',
        attempt_id: 'baseline-seed-1',
        seed: 1,
        timeout_seconds: 180,
        wall_time_sec: 30,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-candidate',
        study_id: 'study-1',
        status: 'completed',
        attempt_id: 'candidate-seed-1',
        seed: 1, // Same seed!
        timeout_seconds: 600, // Different budget!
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
        sandbox: { requested_mode: 'auto', effective_mode: 'bwrap', network_isolated: true, cgroups_applied: true },
      },
      {
        id: 'job-candidate',
        run_id: 'run-candidate',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:02:05.000Z',
        final_wall_time_sec: 65,
        sandbox: { requested_mode: 'auto', effective_mode: 'bwrap', network_isolated: true, cgroups_applied: true },
      },
    ],
  });

  const output = exportJson(['--ledger', root]);

  assert.equal(output.verification.comparability.ok, false);
  assert.equal(output.verification.comparability.equal_budget_comparable, false);
  assert.ok(
    output.verification.comparability.discrepancies.some((d: any) => d.kind === 'timeout_mismatch'),
    JSON.stringify(output.verification.comparability.discrepancies),
  );
});

// ---------------------------------------------------------------------------
// Negative control 4: unmeasured GPU time stays null (distinct from measured 0)
// ---------------------------------------------------------------------------

test('R6 export negative control 4: unmeasured GPU time stays null, distinct from measured zero', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [{ id: 'study-a', title: 'A', config: null }],
    runs: [
      {
        id: 'run-measured-zero',
        study_id: 'study-a',
        status: 'completed',
        attempt_id: 'measured-zero',
        wall_time_sec: 0,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-unmeasured',
        study_id: 'study-a',
        status: 'completed',
        attempt_id: 'unmeasured',
        wall_time_sec: null,
        created_at: '2026-01-01T00:01:00.000Z',
      },
      {
        id: 'run-no-job',
        study_id: 'study-a',
        status: 'failed',
        attempt_id: 'no-job',
        wall_time_sec: null,
        created_at: '2026-01-01T00:02:00.000Z',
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
      },
      {
        id: 'job-unmeasured',
        run_id: 'run-unmeasured',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:30.000Z',
        final_wall_time_sec: null,
      },
    ],
  });

  const output = exportJson(['--ledger', root]);

  const attempts = output.scorecard_input.attempts;
  const measuredZero = attempts.find((a: any) => a.attempt_id === 'measured-zero');
  const unmeasured = attempts.find((a: any) => a.attempt_id === 'unmeasured');
  const noJob = attempts.find((a: any) => a.attempt_id === 'no-job');

  // Measured zero must be 0 (not null)
  assert.equal(measuredZero.compute_seconds, 0);

  // Unmeasured must be null (not 0)
  assert.equal(unmeasured.compute_seconds, null);
  assert.equal(noJob.compute_seconds, null);

  // GPU time verification report must distinguish them
  assert.equal(output.verification.gpu_time.measured_count, 1);
  assert.equal(output.verification.gpu_time.unmeasured_count, 2);
  assert.ok(output.verification.gpu_time.note.includes('null'));
  assert.ok(output.verification.gpu_time.note.includes('never coerced to 0'));
});

// ---------------------------------------------------------------------------
// Negative control 5: missing checkpoint reference or modified bytes
// ---------------------------------------------------------------------------

test('R6 export negative control 5a: missing checkpoint reference blocks checkpoint integrity', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [{ id: 'study-a', title: 'A', config: null }],
    runs: [
      {
        id: 'run-001',
        study_id: 'study-a',
        status: 'completed',
        attempt_id: 'attempt-001',
        wall_time_sec: 30,
        split_role: 'validation',
        split_digest: 'abc123',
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
      },
    ],
  });

  const output = exportJson(['--ledger', root, '--require-checkpoints']);

  assert.equal(output.verification.checkpoint_integrity.ok, false);
  assert.equal(output.verification.checkpoint_integrity.outcome_resolved, false);
  assert.ok(
    output.verification.checkpoint_integrity.discrepancies.some((d: any) => d.kind === 'missing_checkpoint_reference'),
    JSON.stringify(output.verification.checkpoint_integrity.discrepancies),
  );
});

test('R6 export negative control 5b: modified checkpoint bytes block checkpoint integrity', t => {
  const root = makeRoot(t);

  // Create a checkpoint file with known content
  const checkpointDir = join(root, '.mlstack', 'runs', 'run-001', 'checkpoints');
  mkdirSync(checkpointDir, { recursive: true });
  const checkpointPath = join(checkpointDir, 'step-10.pt');
  const originalContent = Buffer.from('original checkpoint bytes');
  writeFileSync(checkpointPath, originalContent);
  const originalHash = createHash('sha256').update(originalContent).digest('hex');

  buildLedger(root, {
    studies: [{ id: 'study-a', title: 'A', config: null }],
    runs: [
      {
        id: 'run-001',
        study_id: 'study-a',
        status: 'completed',
        attempt_id: 'attempt-001',
        wall_time_sec: 30,
        split_role: 'validation',
        split_digest: 'abc123',
        checkpoints: [
          {
            run_id: 'run-001',
            step: 10,
            path: '.mlstack/runs/run-001/checkpoints/step-10.pt',
            sha256: originalHash,
          },
        ],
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
      },
    ],
  });

  // First, verify with intact bytes -- should pass
  const intactOutput = exportJson(['--ledger', root, '--require-checkpoints']);
  assert.equal(intactOutput.verification.checkpoint_integrity.ok, true);

  // Now modify the checkpoint bytes
  writeFileSync(checkpointPath, Buffer.from('MODIFIED checkpoint bytes -- tampered!'));

  const tamperedOutput = exportJson(['--ledger', root, '--require-checkpoints']);
  assert.equal(tamperedOutput.verification.checkpoint_integrity.ok, false);
  assert.equal(tamperedOutput.verification.checkpoint_integrity.outcome_resolved, false);
  assert.ok(
    tamperedOutput.verification.checkpoint_integrity.discrepancies.some((d: any) => d.kind === 'checkpoint_hash_mismatch'),
    JSON.stringify(tamperedOutput.verification.checkpoint_integrity.discrepancies),
  );
});

test('R6 export negative control 5c: missing split-use record blocks checkpoint-based claim', t => {
  const root = makeRoot(t);

  const checkpointDir = join(root, '.mlstack', 'runs', 'run-001', 'checkpoints');
  mkdirSync(checkpointDir, { recursive: true });
  const checkpointPath = join(checkpointDir, 'step-10.pt');
  const content = Buffer.from('checkpoint bytes');
  writeFileSync(checkpointPath, content);
  const hash = createHash('sha256').update(content).digest('hex');

  buildLedger(root, {
    studies: [{ id: 'study-a', title: 'A', config: null }],
    runs: [
      {
        id: 'run-001',
        study_id: 'study-a',
        status: 'completed',
        attempt_id: 'attempt-001',
        wall_time_sec: 30,
        // No split_role or split_digest -- missing split-use record
        checkpoints: [
          {
            run_id: 'run-001',
            step: 10,
            path: '.mlstack/runs/run-001/checkpoints/step-10.pt',
            sha256: hash,
          },
        ],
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
      },
    ],
  });

  const output = exportJson(['--ledger', root, '--require-checkpoints']);

  assert.equal(output.verification.checkpoint_integrity.ok, false);
  assert.ok(
    output.verification.checkpoint_integrity.discrepancies.some((d: any) => d.kind === 'missing_split_use_record'),
    JSON.stringify(output.verification.checkpoint_integrity.discrepancies),
  );
});

// ---------------------------------------------------------------------------
// Read-only guarantee: exporting leaves ledger.db bytes unchanged
// ---------------------------------------------------------------------------

test('R6 export read-only guarantee: ledger bytes unchanged after export', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [{ id: 'study-a', title: 'A', config: null }],
    runs: [
      {
        id: 'run-001',
        study_id: 'study-a',
        status: 'completed',
        attempt_id: 'attempt-001',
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
      },
    ],
    events: [
      { type: 'run.proposed', aggregate_id: 'run-001', payload: { intended_changes: 1 } },
      { type: 'run.completed', aggregate_id: 'run-001', payload: {} },
    ],
  });

  const dbPath = join(root, '.mlstack', 'ledger.db');

  // Read ledger bytes before export
  const bytesBefore = readFileSync(dbPath);
  const hashBefore = createHash('sha256').update(bytesBefore).digest('hex');

  // Also check for WAL/SHM sidecar files
  const walBefore = existsSync(dbPath + '-wal');
  const shmBefore = existsSync(dbPath + '-shm');

  // Run export
  const output = exportJson(['--ledger', root]);
  assert.equal(output.verification.completeness.ok, true);

  // Read ledger bytes after export
  const bytesAfter = readFileSync(dbPath);
  const hashAfter = createHash('sha256').update(bytesAfter).digest('hex');

  assert.equal(hashBefore, hashAfter, 'Ledger bytes changed after export!');
  assert.deepEqual(bytesBefore, bytesAfter, 'Ledger content changed after export!');

  // No new sidecar files should have been created
  assert.equal(existsSync(dbPath + '-wal'), walBefore, 'WAL file appeared after export');
  assert.equal(existsSync(dbPath + '-shm'), shmBefore, 'SHM file appeared after export');
});

// ---------------------------------------------------------------------------
// High-water mark pagination: more than 500 events
// ---------------------------------------------------------------------------

test('R6 export pages through high-water mark beyond 500 events', t => {
  const root = makeRoot(t);

  // Create 600+ events to ensure pagination works
  const events: Array<{ type: string; aggregate_id: string; payload: unknown }> = [];
  for (let i = 0; i < 600; i++) {
    events.push({
      type: 'run.heartbeat',
      aggregate_id: 'run-001',
      payload: { seq: i },
    });
  }

  buildLedger(root, {
    studies: [{ id: 'study-a', title: 'A', config: null }],
    runs: [
      {
        id: 'run-001',
        study_id: 'study-a',
        status: 'completed',
        attempt_id: 'attempt-001',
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
      },
    ],
    events,
  });

  const output = exportJson(['--ledger', root]);

  // Should have processed all events (high water mark > 500)
  assert.ok(output.verification.high_water_seq >= 600, `high_water_seq=${output.verification.high_water_seq}`);
  assert.equal(output.verification.completeness.ok, true);
  assert.equal(output.scorecard_input.attempts.length, 1);
});

// ---------------------------------------------------------------------------
// Isolation mismatch blocks comparability
// ---------------------------------------------------------------------------

test('R6 export: mixed isolation modes across attempts block comparability', t => {
  const root = makeRoot(t);

  buildLedger(root, {
    studies: [
      {
        id: 'study-a',
        title: 'A',
        config: { sandbox: { mode: 'required', allow_network: false } },
      },
    ],
    runs: [
      {
        id: 'run-sandboxed',
        study_id: 'study-a',
        status: 'completed',
        attempt_id: 'sandboxed',
        timeout_seconds: 60,
        wall_time_sec: 30,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'run-unsandboxed',
        study_id: 'study-a',
        status: 'completed',
        attempt_id: 'unsandboxed',
        timeout_seconds: 60,
        wall_time_sec: 30,
        created_at: '2026-01-01T00:01:00.000Z',
      },
    ],
    jobs: [
      {
        id: 'job-sandboxed',
        run_id: 'run-sandboxed',
        status: 'exited',
        started_at: '2026-01-01T00:00:00.000Z',
        finished_at: '2026-01-01T00:00:30.000Z',
        final_wall_time_sec: 30,
        sandbox: { requested_mode: 'required', effective_mode: 'bwrap', network_isolated: true, cgroups_applied: true },
      },
      {
        id: 'job-unsandboxed',
        run_id: 'run-unsandboxed',
        status: 'exited',
        started_at: '2026-01-01T00:01:00.000Z',
        finished_at: '2026-01-01T00:01:30.000Z',
        final_wall_time_sec: 30,
        sandbox: { requested_mode: 'required', effective_mode: 'none', network_isolated: false, cgroups_applied: false },
      },
    ],
  });

  const output = exportJson(['--ledger', root]);

  assert.equal(output.verification.comparability.ok, false);
  const kinds = output.verification.comparability.discrepancies.map((d: any) => d.kind);
  assert.ok(
    kinds.includes('isolation_mode_mismatch') || kinds.includes('declared_isolation_not_enforced') || kinds.includes('declared_network_isolation_violated'),
    JSON.stringify(output.verification.comparability.discrepancies),
  );
});

// ---------------------------------------------------------------------------
// CLI help and error handling
// ---------------------------------------------------------------------------

test('R6 export CLI: help and error handling', () => {
  // Help
  const help = spawnSync(process.execPath, [EXPORTER_CLI, '--help'], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(help.error);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--ledger/);
  assert.match(help.stdout, /--register/);
  assert.match(help.stdout, /--require-checkpoints/);
  assert.match(help.stdout, /read-only/i);

  // Missing --ledger
  const noLedger = spawnSync(process.execPath, [EXPORTER_CLI], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(noLedger.error);
  assert.notEqual(noLedger.status, 0);
  assert.match(noLedger.stderr, /--ledger is required/);

  // Nonexistent ledger
  const badLedger = spawnSync(process.execPath, [EXPORTER_CLI, '--ledger', '/nonexistent/path'], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(badLedger.error);
  assert.notEqual(badLedger.status, 0);
});
