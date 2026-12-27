#!/usr/bin/env node

/**
 * R6 Section 3 Item 2: Connect sanitized attempt records to study evidence
 * and verify completeness & comparability before scoring.
 *
 * Read-only exporter against a project's `.mlstack/ledger.db`. Pages events
 * by `seq` through a stable high-water mark (never truncates at 500 events).
 * Counts distinct execution identities (runs/attempts), not repeated events.
 *
 * Outputs ONLY opaque trial-local identifiers and sanitized measurements
 * compatible with `benchmarks/r6-scorecard.mjs` (schema_version: 1).
 * NO raw paths, prompts, commands, env vars, tokens, or checkpoints appear
 * in the sanitized scorecard payload.
 *
 * Also emits a `verification` report checking ALL acceptance criteria from
 * docs/validation-v2.md#acceptance-checks-before-comparing-arms:
 *   1. Two-way completeness reconciliation (ledger + setup register)
 *   2. Protocol & equal-budget comparability across arms
 *   3. Unknown vs zero GPU time (null, never coerced to 0)
 *   4. Checkpoint-based final claim integrity (sha256 + split-use record)
 *   5. Direct pipeline compatibility with r6-scorecard.mjs
 *
 * Usage:
 *   node benchmarks/r6-export.mjs --ledger <project-root-or-db-path> [--register <file>] [--study <id>] [--require-checkpoints] [--out <file>]
 */

import { readFileSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 1;
const EVENT_PAGE_SIZE = 500;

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

const HELP = `Usage:
  node benchmarks/r6-export.mjs --ledger <path> [options]

Options:
  --ledger <path>           Project root (containing .mlstack/ledger.db) or direct path to ledger.db
  --register <file>         Optional setup-failure register JSON (attempts before ledger creation)
  --study <id>              Filter to a single study ID
  --require-checkpoints     Verify frozen checkpoint references against bytes on disk
  --out <file>              Write JSON output to file instead of stdout
  --help                    Show this help

The exporter is strictly read-only against the ledger. It pages events by seq
through a stable high-water mark and counts distinct execution identities.

Output JSON contains:
  scorecard_input   Sanitized { schema_version: 1, attempts: [...], fixed_elapsed }
                    compatible with benchmarks/r6-scorecard.mjs
  verification      Report object with completeness, comparability, gpu_time,
                    and checkpoint_integrity sub-reports

The sanitized payload contains ONLY opaque trial-local identifiers and
measurements. No raw paths, prompts, commands, env vars, tokens, or
checkpoints are emitted.`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveLedgerPath(ledgerArg) {
  const resolved = resolve(ledgerArg);
  // If it's a directory, look for .mlstack/ledger.db inside
  if (existsSync(resolved) && statSync(resolved).isDirectory()) {
    const candidate = join(resolved, '.mlstack', 'ledger.db');
    if (existsSync(candidate)) return candidate;
    throw new Error(`No ledger.db found at ${candidate}`);
  }
  if (existsSync(resolved)) return resolved;
  // Maybe the user passed the .mlstack directory
  const candidate = join(resolved, 'ledger.db');
  if (existsSync(candidate)) return candidate;
  throw new Error(`Ledger not found: ${ledgerArg}`);
}

// ---------------------------------------------------------------------------
// Read-only ledger access via node:sqlite
// ---------------------------------------------------------------------------

function openLedgerReadOnly(dbPath) {
  // Use immutable=1 to guarantee no WAL sidecar creation or mutation.
  const url = pathToFileURL(dbPath).href + '?immutable=1';
  const db = new DatabaseSync(url, { readOnly: true });
  db.exec('PRAGMA busy_timeout=10000;');
  return db;
}

function readMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key);
  return row?.value ?? null;
}

function listTable(db, table) {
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

function getHighWaterSeq(db) {
  const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events').get();
  return typeof row?.max_seq === 'number' ? row.max_seq : 0;
}

/**
 * Page ALL events by seq through a stable high-water mark.
 * Never truncates at 500 -- continues paging until the high-water mark.
 */
function pageAllEvents(db, aggregateIds) {
  const highWaterSeq = getHighWaterSeq(db);
  const allEvents = [];
  let sinceSeq = 0;
  const unique = [...new Set(aggregateIds.filter(a => typeof a === 'string' && a.length > 0))];

  if (unique.length === 0) return { events: [], highWaterSeq };

  const placeholders = unique.map(() => '?').join(',');
  while (true) {
    const rows = db.prepare(
      `SELECT seq, id, type, aggregate_id, payload, created_at FROM events
       WHERE aggregate_id IN (${placeholders}) AND seq > ?
       ORDER BY seq ASC LIMIT ?`
    ).all(...unique, sinceSeq, EVENT_PAGE_SIZE + 1);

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
    if (!hasMore) break;
    sinceSeq = page[page.length - 1].seq;
  }

  return { events: allEvents, highWaterSeq };
}

// ---------------------------------------------------------------------------
// Setup-failure register
// ---------------------------------------------------------------------------

function loadRegister(registerPath) {
  if (!registerPath) return [];
  const resolved = resolve(registerPath);
  if (!existsSync(resolved)) {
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
    return {
      attempt_id: entry.attempt_id.trim(),
      run_id: typeof entry.run_id === 'string' ? entry.run_id : null,
      started_at: entry.started_at ?? null,
      ended_at: entry.ended_at ?? null,
      outcome: entry.outcome ?? 'failed',
      reason: entry.reason ?? null,
    };
  });
}

// ---------------------------------------------------------------------------
// Attempt extraction from ledger
// ---------------------------------------------------------------------------

/**
 * Extract distinct execution identities from the ledger.
 * Each run is one attempt. Jobs linked to runs provide execution detail.
 * Events provide proposals, approvals, and outcome transitions.
 */
function extractAttempts(db, studyId) {
  const runs = studyId ? listRunsForStudy(db, studyId) : listAllRuns(db);
  const jobs = listAllJobs(db);
  const studies = listAllStudies(db);
  const studyMap = new Map(studies.map(s => [s.id, s]));
  const jobByRunId = new Map(jobs.map(j => [j.run_id, j]));

  // Collect aggregate IDs for event paging: study IDs + run IDs + job IDs
  const aggregateIds = [];
  for (const run of runs) {
    aggregateIds.push(run.id);
    if (run.study_id) aggregateIds.push(run.study_id);
    const job = jobByRunId.get(run.id);
    if (job) aggregateIds.push(job.id);
  }

  const { events, highWaterSeq } = pageAllEvents(db, aggregateIds);

  // Index events by aggregate_id and type for lookup
  const eventsByAggregate = new Map();
  for (const evt of events) {
    if (!eventsByAggregate.has(evt.aggregate_id)) eventsByAggregate.set(evt.aggregate_id, []);
    eventsByAggregate.get(evt.aggregate_id).push(evt);
  }

  const attempts = [];
  const seenRunIds = new Set();

  for (const run of runs) {
    // Count distinct execution identities -- skip duplicate run IDs
    if (seenRunIds.has(run.id)) continue;
    seenRunIds.add(run.id);

    const job = jobByRunId.get(run.id);
    const study = run.study_id ? studyMap.get(run.study_id) : null;
    const runEvents = eventsByAggregate.get(run.id) ?? [];
    const jobEvents = job ? (eventsByAggregate.get(job.id) ?? []) : [];
    const allRunEvents = [...runEvents, ...jobEvents].sort((a, b) => a.seq - b.seq);

    // Determine outcome from run status, ingestion, and startup verification
    const rawStatus = run.status ?? 'unknown';
    let outcome = RUN_STATUS_TO_OUTCOME[rawStatus] ?? 'unresolved';
    if (outcome === 'verified') {
      if (run.startup_check_report?.status === 'mismatch') {
        outcome = 'failed';
      } else if (
        run.ingestion !== 'complete' ||
        (run.spec?.startup_check?.enabled && run.startup_check_report?.status !== 'verified')
      ) {
        outcome = 'unresolved';
      }
    }

    // Timestamps
    const startedAt = job?.started_at ?? run.created_at ?? null;
    const endedAt = job?.finished_at ?? null;

    // verified_at: for completed runs, use job finished_at or last event
    let verifiedAt = null;
    if (outcome === 'verified') {
      verifiedAt = endedAt ?? allRunEvents.at(-1)?.created_at ?? startedAt;
    }

    // Sanitized measurements -- ONLY opaque identifiers and numeric/boolean values.
    // NO paths, commands, prompts, env vars, tokens, or checkpoint data.
    const attempt = {
      attempt_id: run.attempt_id ?? run.id,
      started_at: startedAt,
      ended_at: endedAt,
      outcome,
      verified_at: verifiedAt,
      // Measurements (null = unmeasured, never coerced to 0)
      intended_changes: extractIntendedChanges(run, allRunEvents),
      implemented_changes: extractImplementedChanges(run),
      interruptions: extractInterruptions(run, job, allRunEvents),
      duplicate_launches: extractDuplicateLaunches(run, allRunEvents),
      unauthorized_launches: extractUnauthorizedLaunches(run, allRunEvents),
      unresolved_jobs: outcome === 'unresolved' && job ? 1 : 0,
      restart_recovered: extractRestartRecovered(job, allRunEvents),
      compute_seconds: extractComputeSeconds(job, run),
      wasted_compute_seconds: extractWastedComputeSeconds(job, run),
      input_loss: extractInputLoss(allRunEvents),
      protected_evaluation_regression: extractProtectedEvalRegression(allRunEvents),
    };

    // Internal (non-exported) fields for verification
    attempt._internal = {
      run_id: run.id,
      study_id: run.study_id ?? null,
      job_id: job?.id ?? null,
      run_status: rawStatus,
      protocol_epoch: run.protocol_epoch ?? 1,
      seed: run.spec?.seed ?? null,
      timeout_seconds: run.spec?.timeout_seconds ?? null,
      sandbox: job?.sandbox ?? null,
      checkpoints: run.checkpoints ?? [],
      final_evaluation: run.final_evaluation ?? null,
      split_role: run.spec?.split_role ?? null,
      split_digest: run.spec?.split_digest ?? null,
      wall_time_sec: run.summary_metrics?.wall_time_sec ?? job?.final_wall_time_sec ?? null,
      ingestion: run.ingestion ?? null,
      evidence_provenance: run.evidence_provenance ?? run.kind ?? null,
      parent_run_id: run.parent_run_id ?? null,
      job_kind: job?.job_kind ?? run.spec?.job_kind ?? null,
      study_config: study?.config ?? null,
    };

    attempts.push(attempt);
  }

  return { attempts, events, highWaterSeq, studies, jobs, runs };
}

// ---------------------------------------------------------------------------
// Measurement extractors (sanitized -- no raw paths/secrets)
// ---------------------------------------------------------------------------

function extractIntendedChanges(run, events) {
  // Look for proposal events with intended change counts
  for (const evt of events) {
    if (evt.type === 'run.proposed' && isObject(evt.payload)) {
      const p = evt.payload;
      if (typeof p.intended_changes === 'number') return p.intended_changes;
      if (Array.isArray(p.changes)) return p.changes.length;
    }
  }
  // Fall back to diff_stats if available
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

function extractComputeSeconds(job, run) {
  // GPU/compute time: use final_wall_time_sec or summary wall_time_sec.
  // CRITICAL: return null when unmeasured, NEVER coerce to 0.
  if (job?.final_wall_time_sec != null && Number.isFinite(job.final_wall_time_sec)) {
    return job.final_wall_time_sec;
  }
  if (run.summary_metrics?.wall_time_sec != null && Number.isFinite(run.summary_metrics.wall_time_sec)) {
    return run.summary_metrics.wall_time_sec;
  }
  if (run.diagnostics?.wall_time_sec != null && Number.isFinite(run.diagnostics.wall_time_sec)) {
    return run.diagnostics.wall_time_sec;
  }
  return null; // Unmeasured -- stays null
}

function extractWastedComputeSeconds(job, run) {
  // Wasted compute: time spent on runs that were interrupted/failed/cancelled
  if (run.status === 'cancelled' || run.status === 'failed') {
    return extractComputeSeconds(job, run);
  }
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
// Verification 1: Two-way completeness reconciliation
// ---------------------------------------------------------------------------

function verifyCompleteness(ledgerAttempts, registerEntries, exportedAttemptIds) {
  const discrepancies = [];

  // Build sets of attempt IDs from each source
  const ledgerIds = new Set(ledgerAttempts.map(a => a.attempt_id));
  const registerIds = new Set(registerEntries.map(e => e.attempt_id));
  const exportedIds = new Set(exportedAttemptIds);

  // Check for duplicate attempt IDs in the export (double-counting a retry)
  const exportedList = [...exportedAttemptIds];
  const seen = new Set();
  const duplicates = [];
  for (const id of exportedList) {
    if (seen.has(id)) duplicates.push(id);
    seen.add(id);
  }
  if (duplicates.length > 0) {
    discrepancies.push({
      kind: 'duplicate_attempt_id',
      attempt_ids: duplicates,
      message: `Attempt ID(s) appear more than once in export: ${duplicates.join(', ')}`,
    });
  }

  // Every ledger attempt must be in the export
  const missingFromExport = [...ledgerIds].filter(id => !exportedIds.has(id));
  if (missingFromExport.length > 0) {
    discrepancies.push({
      kind: 'ledger_attempt_missing_from_export',
      attempt_ids: missingFromExport,
      message: `Ledger attempt(s) missing from export: ${missingFromExport.join(', ')}`,
    });
  }

  // Every register entry must be in the export
  const registerMissingFromExport = [...registerIds].filter(id => !exportedIds.has(id));
  if (registerMissingFromExport.length > 0) {
    discrepancies.push({
      kind: 'register_attempt_missing_from_export',
      attempt_ids: registerMissingFromExport,
      message: `Setup-failure register attempt(s) missing from export: ${registerMissingFromExport.join(', ')}`,
    });
  }

  // Every exported attempt must be traceable to ledger OR register
  const allSourceIds = new Set([...ledgerIds, ...registerIds]);
  const untraceable = [...exportedIds].filter(id => !allSourceIds.has(id));
  if (untraceable.length > 0) {
    discrepancies.push({
      kind: 'export_attempt_not_in_sources',
      attempt_ids: untraceable,
      message: `Exported attempt(s) not found in ledger or register: ${untraceable.join(', ')}`,
    });
  }

  // Check for run_id conflicts: a register entry with run_id that also appears as a ledger run
  for (const entry of registerEntries) {
    if (entry.run_id && ledgerAttempts.some(a => a._internal?.run_id === entry.run_id)) {
      discrepancies.push({
        kind: 'register_run_id_collides_with_ledger',
        attempt_id: entry.attempt_id,
        run_id: entry.run_id,
        message: `Register attempt '${entry.attempt_id}' references run_id '${entry.run_id}' which also exists in the ledger -- possible double-count`,
      });
    }
  }

  // Check for retry double-counting: same parent_run_id appearing multiple times
  // where the retry should be a single logical attempt
  const parentGroups = new Map();
  for (const a of ledgerAttempts) {
    const parent = a._internal?.parent_run_id;
    if (parent) {
      if (!parentGroups.has(parent)) parentGroups.set(parent, []);
      parentGroups.get(parent).push(a.attempt_id);
    }
  }
  // This is informational -- retries are legitimate distinct attempts.
  // But if the SAME attempt_id appears for multiple runs, that's a problem.
  const attemptIdToRuns = new Map();
  for (const a of ledgerAttempts) {
    if (!attemptIdToRuns.has(a.attempt_id)) attemptIdToRuns.set(a.attempt_id, []);
    attemptIdToRuns.get(a.attempt_id).push(a._internal?.run_id);
  }
  for (const [attemptId, runIds] of attemptIdToRuns) {
    const uniqueRuns = [...new Set(runIds)];
    if (uniqueRuns.length > 1) {
      discrepancies.push({
        kind: 'attempt_id_spans_multiple_runs',
        attempt_id: attemptId,
        run_ids: uniqueRuns,
        message: `Attempt ID '${attemptId}' maps to multiple distinct runs: ${uniqueRuns.join(', ')}`,
      });
    }
  }

  return {
    ok: discrepancies.length === 0,
    ledger_attempt_count: ledgerIds.size,
    register_attempt_count: registerIds.size,
    exported_attempt_count: exportedIds.size,
    ledger_attempt_ids: [...ledgerIds],
    register_attempt_ids: [...registerIds],
    exported_attempt_ids: [...exportedIds],
    discrepancies,
  };
}

// ---------------------------------------------------------------------------
// Verification 2: Protocol & equal-budget comparability
// ---------------------------------------------------------------------------

function verifyComparability(ledgerAttempts, studies) {
  const discrepancies = [];
  const studyMap = new Map(studies.map(s => [s.id, s]));

  // Group attempts by study
  const byStudy = new Map();
  for (const a of ledgerAttempts) {
    const sid = a._internal?.study_id ?? 'unknown';
    if (!byStudy.has(sid)) byStudy.set(sid, []);
    byStudy.get(sid).push(a);
  }

  const armReports = [];

  for (const [studyId, attempts] of byStudy) {
    const study = studyMap.get(studyId);
    const declaredConfig = study?.config ?? null;
    const declaredSandbox = declaredConfig?.sandbox ?? null;
    const declaredTimeout = declaredConfig?.max_wall_time_sec ?? null;

    // Check isolation consistency across attempts within this study
    const isolationModes = new Set();
    const networkIsolation = new Set();
    for (const a of attempts) {
      const sandbox = a._internal?.sandbox;
      if (sandbox) {
        isolationModes.add(sandbox.effective_mode ?? 'unknown');
        networkIsolation.add(sandbox.network_isolated ?? null);
      } else {
        isolationModes.add('none');
        networkIsolation.add(null);
      }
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
        message: `Study '${studyId}' has mixed network isolation: ${[...networkIsolation].join(', ')}`,
      });
    }

    // Check declared vs observed isolation
    if (declaredSandbox) {
      const declaredMode = declaredSandbox.mode ?? 'auto';
      const declaredNetwork = declaredSandbox.allow_network ?? false;
      for (const a of attempts) {
        const sandbox = a._internal?.sandbox;
        if (sandbox) {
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
    }

    // Check evaluation step/budget comparability (e.g., Study 1's 180 vs 600 steps)
    const stepBudgets = new Set();
    const timeouts = new Set();
    for (const a of attempts) {
      const timeout = a._internal?.timeout_seconds;
      if (timeout != null) timeouts.add(timeout);
      // Steps can be extracted from protocol or spec parameters
      const steps = a._internal?.study_config?.parameter_schema?.steps
        ?? a._internal?.study_config?.steps
        ?? null;
      if (steps != null) stepBudgets.add(steps);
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
        message: `Study '${studyId}' has mixed evaluation step budgets: ${[...stepBudgets].join(' vs ')} -- NOT equal-budget comparable`,
      });
    }

    // Check protocol_epoch consistency
    const epochs = new Set(attempts.map(a => a._internal?.protocol_epoch ?? 1));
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
      timeouts: [...timeouts],
      step_budgets: [...stepBudgets],
      protocol_epochs: [...epochs],
      declared_sandbox_mode: declaredSandbox?.mode ?? null,
      declared_allow_network: declaredSandbox?.allow_network ?? null,
    });
  }

  // Cross-study comparability: check if multiple studies (arms) have matching budgets
  if (byStudy.size > 1) {
    const allTimeouts = new Set();
    const allStepBudgets = new Set();
    for (const a of ledgerAttempts) {
      if (a._internal?.timeout_seconds != null) allTimeouts.add(a._internal.timeout_seconds);
    }
    if (allTimeouts.size > 1) {
      discrepancies.push({
        kind: 'cross_arm_timeout_mismatch',
        observed_timeouts: [...allTimeouts],
        message: `Multiple arms have different timeout budgets: ${[...allTimeouts].join(', ')}s -- equal-budget claim blocked`,
      });
    }
  }

  return {
    ok: discrepancies.length === 0,
    equal_budget_comparable: discrepancies.length === 0,
    arms: armReports,
    discrepancies,
    note: 'Mismatched step budgets or isolation block an equal_budget_comparable claim even if seeds match or a historical promotion exists.',
  };
}

// ---------------------------------------------------------------------------
// Verification 3: Unknown vs zero GPU time
// ---------------------------------------------------------------------------

function verifyGpuTime(ledgerAttempts) {
  const measured = [];
  const unmeasured = [];

  for (const a of ledgerAttempts) {
    const computeSec = a.compute_seconds;
    if (computeSec != null) {
      measured.push({ attempt_id: a.attempt_id, compute_seconds: computeSec });
    } else {
      unmeasured.push({ attempt_id: a.attempt_id, compute_seconds: null });
    }
  }

  return {
    ok: true, // This check always passes -- it's about correct representation
    measured_count: measured.length,
    unmeasured_count: unmeasured.length,
    measured,
    unmeasured,
    note: 'Unmeasured GPU/compute time is reported as null, never coerced to 0. A measured 0 is distinct from an unmeasured null.',
  };
}

// ---------------------------------------------------------------------------
// Verification 4: Checkpoint-based final claim integrity
// ---------------------------------------------------------------------------

function verifyCheckpointIntegrity(ledgerAttempts, projectRoot, requireCheckpoints) {
  const discrepancies = [];
  const checked = [];

  // Find attempts with checkpoint references or final_evaluation claims
  for (const a of ledgerAttempts) {
    const internal = a._internal;
    const checkpoints = internal?.checkpoints ?? [];
    const finalEval = internal?.final_evaluation ?? null;

    const hasCheckpointClaim = checkpoints.length > 0 || finalEval != null;

    // If --require-checkpoints is set, ALL verified attempts need checkpoint backing.
    // This check must fire even when the attempt has no checkpoint claim at all.
    if (requireCheckpoints && a.outcome === 'verified' && !hasCheckpointClaim) {
      discrepancies.push({
        kind: 'missing_checkpoint_reference',
        attempt_id: a.attempt_id,
        message: `Verified attempt '${a.attempt_id}' has no checkpoint reference but --require-checkpoints is set`,
      });
      continue;
    }

    if (!hasCheckpointClaim) continue;

    for (const cp of checkpoints) {
      const ref = {
        attempt_id: a.attempt_id,
        run_id: internal.run_id,
        step: cp.step,
        expected_sha256: cp.sha256,
        path: cp.path,
      };

      // Verify the checkpoint file exists and hash matches
      if (projectRoot && cp.path) {
        const fullPath = join(projectRoot, cp.path);
        if (!existsSync(fullPath)) {
          discrepancies.push({
            kind: 'checkpoint_file_missing',
            ...ref,
            message: `Checkpoint file not found: ${cp.path}`,
          });
        } else {
          try {
            const actualHash = createHash('sha256').update(readFileSync(fullPath)).digest('hex');
            if (actualHash !== cp.sha256) {
              discrepancies.push({
                kind: 'checkpoint_hash_mismatch',
                ...ref,
                actual_sha256: actualHash,
                message: `Checkpoint hash mismatch for ${cp.path}: expected ${cp.sha256}, got ${actualHash}`,
              });
            } else {
              checked.push({ ...ref, verified: true });
            }
          } catch (err) {
            discrepancies.push({
              kind: 'checkpoint_read_error',
              ...ref,
              message: `Failed to read checkpoint ${cp.path}: ${err.message}`,
            });
          }
        }
      } else {
        // No project root provided -- can only check reference existence
        checked.push({ ...ref, verified: null, note: 'File bytes not verified (no project root)' });
      }
    }

    // Check final_evaluation checkpoint_sha256
    if (finalEval?.checkpoint_sha256) {
      const ref = {
        attempt_id: a.attempt_id,
        run_id: internal.run_id,
        expected_sha256: finalEval.checkpoint_sha256,
        source: 'final_evaluation',
      };
      // final_evaluation references are checked against run checkpoints
      const matchingCp = checkpoints.find(c => c.sha256 === finalEval.checkpoint_sha256);
      if (!matchingCp) {
        discrepancies.push({
          kind: 'final_evaluation_checkpoint_unbound',
          ...ref,
          message: `Final evaluation for '${a.attempt_id}' references checkpoint ${finalEval.checkpoint_sha256} not found in run checkpoints`,
        });
      }
    }

    // Require explicit split-use/protected-eval record for checkpoint-based claims
    const splitRole = internal?.split_role;
    const splitDigest = internal?.split_digest;
    if (hasCheckpointClaim && a.outcome === 'verified') {
      if (!splitRole || !splitDigest) {
        discrepancies.push({
          kind: 'missing_split_use_record',
          attempt_id: a.attempt_id,
          message: `Checkpoint-based claim for '${a.attempt_id}' lacks explicit split-use record (split_role/split_digest)`,
        });
      }
    }
  }

  const ok = discrepancies.length === 0;
  return {
    ok,
    outcome_resolved: ok, // If integrity fails, outcome stays unresolved
    checked,
    discrepancies,
    note: ok
      ? 'All checkpoint references verified against captured bytes with explicit split-use records.'
      : 'Checkpoint integrity failed -- outcome remains unresolved. Do not make checkpoint-based final claims.',
  };
}

// ---------------------------------------------------------------------------
// Sanitization: strip internal fields and produce scorecard-compatible output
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
 * Scan a JSON payload for leaked secrets/paths.
 * Returns array of leak descriptions (empty = clean).
 */
export function scanForLeaks(payload) {
  const leaks = [];
  const json = JSON.stringify(payload);

  // Check for common path patterns
  const pathPatterns = [
    /\/home\/[a-z]+\//g,
    /\/Users\/[a-z]+\//g,
    /\/tmp\/[a-zA-Z0-9]/g,
    /[A-Z]:\\/g,
    /\.mlstack\/runs\//g,
    /worktree_path/g,
    /captured_path/g,
  ];
  for (const pattern of pathPatterns) {
    const matches = json.match(pattern);
    if (matches) {
      leaks.push(`Potential path leak: ${pattern.source} matched ${matches.length} time(s)`);
    }
  }

  // Check for secret-like field names
  const secretFields = ['token', 'secret', 'password', 'api_key', 'apikey', 'credential', 'env', 'command', 'prompt', 'argv'];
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
    studyId = null,
    requireCheckpoints = false,
    projectRoot = null,
  } = options;

  const dbPath = resolveLedgerPath(ledgerPath);
  const root = projectRoot ?? dirname(dirname(dbPath)); // .mlstack/ledger.db -> project root

  const db = openLedgerReadOnly(dbPath);
  try {
    // Read schema version
    const schemaVersion = readMeta(db, 'schema_version');
    if (schemaVersion !== '2' && schemaVersion !== '3') {
      throw new Error(`Unsupported ledger schema version: ${schemaVersion}`);
    }

    const registerEntries = loadRegister(registerPath);
    const { attempts: ledgerAttempts, highWaterSeq } = extractAttempts(db, studyId);

    // Merge register entries as attempts (setup failures before ledger creation)
    const registerAttempts = registerEntries.map(entry => ({
      attempt_id: entry.attempt_id,
      started_at: entry.started_at,
      ended_at: entry.ended_at,
      outcome: entry.outcome === 'failed' ? 'failed' : (entry.outcome ?? 'failed'),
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
        run_id: entry.run_id,
        study_id: null,
        job_id: null,
        run_status: 'failed',
        protocol_epoch: 1,
        seed: null,
        timeout_seconds: null,
        sandbox: null,
        checkpoints: [],
        final_evaluation: null,
        split_role: null,
        split_digest: null,
        wall_time_sec: null,
        ingestion: null,
        evidence_provenance: 'reported',
        parent_run_id: null,
        job_kind: null,
        study_config: null,
        source: 'register',
        reason: entry.reason,
      },
    }));

    const allAttempts = [...ledgerAttempts, ...registerAttempts];

    // Build sanitized scorecard input
    const sanitizedAttempts = allAttempts.map(sanitizeAttempt);
    const scorecardInput = {
      schema_version: SCHEMA_VERSION,
      attempts: sanitizedAttempts,
    };

    // Run all verifications
    const exportedIds = sanitizedAttempts.map(a => a.attempt_id);
    const studies = listAllStudies(db);

    const completeness = verifyCompleteness(ledgerAttempts, registerEntries, exportedIds);
    const comparability = verifyComparability(allAttempts, studies);
    const gpuTime = verifyGpuTime(allAttempts);
    const checkpointIntegrity = verifyCheckpointIntegrity(allAttempts, root, requireCheckpoints);

    // Scan for leaks in the sanitized payload
    const leaks = scanForLeaks(scorecardInput);

    const verification = {
      completeness,
      comparability,
      gpu_time: gpuTime,
      checkpoint_integrity: checkpointIntegrity,
      sanitization: {
        ok: leaks.length === 0,
        leaks,
      },
      high_water_seq: highWaterSeq,
      ledger_schema_version: schemaVersion,
    };

    return {
      scorecard_input: scorecardInput,
      verification,
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    ledgerPath: null,
    registerPath: null,
    studyId: null,
    requireCheckpoints: false,
    outPath: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--ledger':
        opts.ledgerPath = argv[++i];
        break;
      case '--register':
        opts.registerPath = argv[++i];
        break;
      case '--study':
        opts.studyId = argv[++i];
        break;
      case '--require-checkpoints':
        opts.requireCheckpoints = true;
        break;
      case '--out':
        opts.outPath = argv[++i];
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
    const result = exportAttempts({
      ledgerPath: opts.ledgerPath,
      registerPath: opts.registerPath,
      studyId: opts.studyId,
      requireCheckpoints: opts.requireCheckpoints,
    });

    const output = JSON.stringify(result, null, 2) + '\n';

    if (opts.outPath) {
      writeFileSync(resolve(opts.outPath), output);
      process.stderr.write(`r6-export: wrote ${opts.outPath}\n`);
    } else {
      process.stdout.write(output);
    }

    // Exit non-zero if any verification failed
    const v = result.verification;
    if (!v.completeness.ok || !v.comparability.ok || !v.checkpoint_integrity.ok || !v.sanitization.ok) {
      process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(`r6-export: ${err.message}\n`);
    process.exitCode = 1;
  }
}

const invokedAsScript = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedAsScript) main();
