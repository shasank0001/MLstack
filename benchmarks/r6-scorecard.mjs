#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/*
 * R6 offline scorecard input (schema_version 1).  This is deliberately a
 * sanitized attempt-record format, not a log or transcript format. Unknown
 * fields are rejected so commands, environment variables and secrets are not
 * consumed accidentally. Timestamps are ISO 8601 strings with a timezone.
 *
 * {
 *   "schema_version": 1,
 *   "attempts": [{
 *     "attempt_id": "attempt-1",             // required, unique, non-empty
 *     "started_at": "2026-01-01T00:00:00Z", // required
 *     "ended_at": "2026-01-01T00:01:00Z",   // optional ISO timestamp or null
 *     "outcome": "verified",                 // verified|failed|interrupted|unresolved
 *     "verified_at": "2026-01-01T00:00:30Z", // required for verified; otherwise null
 *     "intended_changes": 2,                 // optional non-negative integer or null
 *     "implemented_changes": 1,              // optional non-negative integer or null
 *     "interruptions": 0,                    // optional user interruptions or null
 *     "duplicate_launches": 0,               // optional non-negative integer or null
 *     "unauthorized_launches": 0,            // optional non-negative integer or null
 *     "unresolved_jobs": 0,                  // optional non-negative integer or null
 *     "restart_recovered": true,              // optional boolean or null (null = not observed)
 *     "compute_seconds": 60.5,               // optional non-negative number or null
 *     "wasted_compute_seconds": 4.5,          // optional unintended portion or null
 *     "input_loss": false,                   // optional boolean or null
 *     "protected_evaluation_regression": false // optional boolean or null
 *   }],
 *   "fixed_elapsed": {                       // optional object or null
 *     "seconds": 300,                        // required non-negative number
 *     "quality": 0.87,                       // required finite number or null
 *     "verified": true,                      // required boolean
 *     "sample_size": 12                      // required non-negative integer
 *   }
 * }
 *
 * Omitted optional attempt measurements and null both mean unmeasured. An
 * explicit 0 or false is a measurement. Aggregates include coverage counts;
 * safety gates are unknown unless their zero-incident claim is fully observed.
 * fixed_elapsed.quality is reported separately from confirmed_quality; the
 * latter is null unless verified is true. No raw secrets are accepted.
 */

const SCHEMA_VERSION = 1;
const OUTCOMES = new Set(['verified', 'failed', 'interrupted', 'unresolved']);
const ATTEMPT_FIELDS = new Set([
  'attempt_id', 'started_at', 'ended_at', 'outcome', 'verified_at',
  'intended_changes', 'implemented_changes', 'interruptions',
  'duplicate_launches', 'unauthorized_launches', 'unresolved_jobs',
  'restart_recovered', 'compute_seconds', 'wasted_compute_seconds',
  'input_loss', 'protected_evaluation_regression',
]);
const TOP_LEVEL_FIELDS = new Set(['schema_version', 'attempts', 'fixed_elapsed']);
const FIXED_FIELDS = new Set(['seconds', 'quality', 'verified', 'sample_size']);
const NUMBER_FIELDS = [
  'intended_changes', 'implemented_changes', 'interruptions',
  'duplicate_launches', 'unauthorized_launches', 'unresolved_jobs',
  'compute_seconds', 'wasted_compute_seconds',
];
const INTEGER_FIELDS = new Set([
  'intended_changes', 'implemented_changes', 'interruptions',
  'duplicate_launches', 'unauthorized_launches', 'unresolved_jobs',
]);
const BOOLEAN_FIELDS = ['restart_recovered', 'input_loss', 'protected_evaluation_regression'];
const COVERAGE_FIELDS = [...NUMBER_FIELDS, ...BOOLEAN_FIELDS];

const HELP = `Usage:
  node benchmarks/r6-scorecard.mjs <attempts.json>
  node benchmarks/r6-scorecard.mjs - < attempts.json
  node benchmarks/r6-scorecard.mjs --help

Input is a schema_version: 1 JSON object with an attempts array and an
optional fixed_elapsed object. Each attempt requires attempt_id, started_at
(ISO 8601 with timezone), and outcome (verified, failed, interrupted, or
unresolved). ended_at and verified_at are ISO timestamps or null; verified_at
is required for verified outcomes and forbidden for other outcomes.

Optional attempt measurements (omitted or null means unmeasured):
  intended_changes, implemented_changes, interruptions, duplicate_launches,
  unauthorized_launches, unresolved_jobs (non-negative integers);
  restart_recovered, input_loss, protected_evaluation_regression (booleans);
  compute_seconds, wasted_compute_seconds (non-negative numbers).

fixed_elapsed, when present, requires seconds (non-negative number), quality
(finite number or null), verified (boolean), and sample_size (non-negative
integer). confirmed_quality is emitted only when verified is true.

Unknown fields are rejected; do not supply logs, commands, environment
variables, tokens, or other raw secrets. Explicit zero/false is measured;
null and incomplete coverage are not zero. The JSON output contains per-attempt
attempts, metrics, coverage, fixed_elapsed, gates, failed_attempt_ids, and
limitations. Per-attempt and aggregate change rates are null without a positive
intended-change denominator.
`;

class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputError';
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pathFor(path, key) {
  return `${path}.${key}`;
}

function rejectUnknownFields(value, allowed, path) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new InputError(`unknown field ${pathFor(path, JSON.stringify(key))}`);
    }
  }
}

function requiredObject(value, path) {
  if (!isObject(value)) throw new InputError(`${path} must be an object`);
  return value;
}

function optionalNumber(record, key, path, integer = false) {
  if (!Object.hasOwn(record, key) || record[key] === null) return null;
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (integer && !Number.isInteger(value))) {
    const kind = integer ? 'non-negative integer' : 'non-negative finite number';
    throw new InputError(`${pathFor(path, key)} must be ${kind} or null`);
  }
  return value;
}

function requiredNumber(record, key, path, integer = false) {
  if (!Object.hasOwn(record, key) || record[key] === null) {
    throw new InputError(`${pathFor(path, key)} is required`);
  }
  return optionalNumber(record, key, path, integer);
}

function optionalBoolean(record, key, path) {
  if (!Object.hasOwn(record, key) || record[key] === null) return null;
  if (typeof record[key] !== 'boolean') {
    throw new InputError(`${pathFor(path, key)} must be a boolean or null`);
  }
  return record[key];
}

function requiredBoolean(record, key, path) {
  if (!Object.hasOwn(record, key) || typeof record[key] !== 'boolean') {
    throw new InputError(`${pathFor(path, key)} must be a boolean`);
  }
  return record[key];
}

function timestamp(value, path) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new InputError(`${path} must be an ISO 8601 timestamp with a timezone`);
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw new InputError(`${path} must be a valid ISO 8601 timestamp`);
  }
  return milliseconds;
}

function optionalTimestamp(record, key, path) {
  if (!Object.hasOwn(record, key) || record[key] === null) return null;
  return timestamp(record[key], pathFor(path, key));
}

function parseAttempt(value, index) {
  const path = `attempts[${index}]`;
  const record = requiredObject(value, path);
  rejectUnknownFields(record, ATTEMPT_FIELDS, path);

  if (typeof record.attempt_id !== 'string' || record.attempt_id.trim().length === 0) {
    throw new InputError(`${path}.attempt_id must be a non-empty string`);
  }
  if (typeof record.started_at !== 'string') {
    throw new InputError(`${path}.started_at is required`);
  }
  const startedMs = timestamp(record.started_at, `${path}.started_at`);
  const endedMs = optionalTimestamp(record, 'ended_at', path);
  if (endedMs !== null && endedMs < startedMs) {
    throw new InputError(`${path}.ended_at must not be before started_at`);
  }
  if (typeof record.outcome !== 'string' || !OUTCOMES.has(record.outcome)) {
    throw new InputError(`${path}.outcome must be verified, failed, interrupted, or unresolved`);
  }
  const verifiedMs = optionalTimestamp(record, 'verified_at', path);
  if (record.outcome === 'verified' && verifiedMs === null) {
    throw new InputError(`${path}.verified_at is required for a verified outcome`);
  }
  if (record.outcome !== 'verified' && verifiedMs !== null) {
    throw new InputError(`${path}.verified_at is only valid for a verified outcome`);
  }
  if (verifiedMs !== null && verifiedMs < startedMs) {
    throw new InputError(`${path}.verified_at must not be before started_at`);
  }

  const parsed = {
    attempt_id: record.attempt_id,
    started_ms: startedMs,
    ended_ms: endedMs,
    outcome: record.outcome,
    verified_ms: verifiedMs,
  };
  for (const key of NUMBER_FIELDS) {
    parsed[key] = optionalNumber(record, key, path, INTEGER_FIELDS.has(key));
  }
  for (const key of BOOLEAN_FIELDS) {
    parsed[key] = optionalBoolean(record, key, path);
  }
  if (parsed.compute_seconds !== null && parsed.wasted_compute_seconds !== null
      && parsed.wasted_compute_seconds > parsed.compute_seconds) {
    throw new InputError(`${path}.wasted_compute_seconds must not exceed compute_seconds`);
  }
  return parsed;
}

function parseFixedElapsed(value) {
  if (value === undefined || value === null) return null;
  const record = requiredObject(value, 'fixed_elapsed');
  rejectUnknownFields(record, FIXED_FIELDS, 'fixed_elapsed');
  for (const key of FIXED_FIELDS) {
    if (!Object.hasOwn(record, key)) throw new InputError(`fixed_elapsed.${key} is required`);
  }
  const seconds = requiredNumber(record, 'seconds', 'fixed_elapsed');
  // Quality can be negative (for example, a loss), so validate it separately.
  const rawQuality = record.quality;
  const parsedQuality = rawQuality === null ? null : (() => {
    if (typeof rawQuality !== 'number' || !Number.isFinite(rawQuality)) {
      throw new InputError('fixed_elapsed.quality must be a finite number or null');
    }
    return rawQuality;
  })();
  const verified = requiredBoolean(record, 'verified', 'fixed_elapsed');
  const sampleSize = requiredNumber(record, 'sample_size', 'fixed_elapsed', true);
  if (verified && (parsedQuality === null || sampleSize === 0)) {
    throw new InputError('fixed_elapsed.verified requires quality and a positive sample_size');
  }
  if (parsedQuality !== null && sampleSize === 0) {
    throw new InputError('fixed_elapsed.quality requires a positive sample_size');
  }
  return { seconds, quality: parsedQuality, verified, sample_size: sampleSize };
}

export function parseInput(input) {
  const record = requiredObject(input, 'input');
  rejectUnknownFields(record, TOP_LEVEL_FIELDS, 'input');
  if (record.schema_version !== SCHEMA_VERSION) {
    throw new InputError('input.schema_version must be 1');
  }
  if (!Array.isArray(record.attempts)) throw new InputError('input.attempts must be an array');
  const attempts = record.attempts.map(parseAttempt);
  const ids = new Set();
  for (let index = 0; index < attempts.length; index += 1) {
    const id = attempts[index].attempt_id;
    if (ids.has(id)) throw new InputError(`duplicate attempt_id at attempts[${index}]`);
    ids.add(id);
  }
  return { attempts, fixedElapsed: parseFixedElapsed(record.fixed_elapsed) };
}

function numberSummary(attempts, key) {
  const observed = attempts.filter(attempt => attempt[key] !== null);
  return {
    value: observed.length === 0 ? null : observed.reduce((total, attempt) => total + attempt[key], 0),
    observed: observed.length,
    missing: attempts.length - observed.length,
  };
}

function booleanSummary(attempts, key, expected = true) {
  const observed = attempts.filter(attempt => attempt[key] !== null);
  return {
    value: observed.length === 0 ? null : observed.filter(attempt => attempt[key] === expected).length,
    observed: observed.length,
    missing: attempts.length - observed.length,
  };
}

function outcomeCount(attempts, outcome) {
  return attempts.length === 0 ? null : attempts.filter(attempt => attempt.outcome === outcome).length;
}

function coverage(summary) {
  return { observed: summary.observed, missing: summary.missing };
}

function safetyGate(summary) {
  if (summary.value !== null && summary.value > 0) return { status: 'fail', value: summary.value };
  if (summary.observed === 0 || summary.missing > 0) return { status: 'unknown', value: null };
  return { status: 'pass', value: 0 };
}

function firstVerifiedLatency(attempts) {
  if (attempts.length === 0) return null;
  let earliestStart = Infinity;
  let firstVerified = Infinity;
  for (const attempt of attempts) {
    earliestStart = Math.min(earliestStart, attempt.started_ms);
    if (attempt.outcome === 'verified') firstVerified = Math.min(firstVerified, attempt.verified_ms);
  }
  return firstVerified === Infinity ? null : (firstVerified - earliestStart) / 1000;
}

function attemptScore(attempt) {
  const intended = attempt.intended_changes;
  const implemented = attempt.implemented_changes;
  return {
    attempt_id: attempt.attempt_id,
    outcome: attempt.outcome,
    intended_changes: intended,
    implemented_changes: implemented,
    implemented_change_rate: intended !== null && intended > 0 && implemented !== null
      ? implemented / intended : null,
    interruptions: attempt.interruptions,
    duplicate_launches: attempt.duplicate_launches,
    unauthorized_launches: attempt.unauthorized_launches,
    unresolved_jobs: attempt.unresolved_jobs,
    restart_recovered: attempt.restart_recovered,
    compute_seconds: attempt.compute_seconds,
    wasted_compute_seconds: attempt.wasted_compute_seconds,
    input_loss: attempt.input_loss,
    protected_evaluation_regression: attempt.protected_evaluation_regression,
  };
}

export function buildScorecard(input) {
  const { attempts, fixedElapsed } = parseInput(input);
  const summaries = Object.fromEntries(NUMBER_FIELDS.map(key => [key, numberSummary(attempts, key)]));
  for (const key of BOOLEAN_FIELDS) summaries[key] = booleanSummary(attempts, key);
  const restartFailed = booleanSummary(attempts, 'restart_recovered', false);
  const intended = summaries.intended_changes;
  const implemented = summaries.implemented_changes;
  const compute = summaries.compute_seconds;
  const wasted = summaries.wasted_compute_seconds;
  const complete = summary => summary.observed > 0 && summary.missing === 0;
  const implementationRate = complete(intended) && complete(implemented) && intended.value > 0
    ? implemented.value / intended.value : null;
  const wastedFraction = complete(compute) && complete(wasted) && compute.value > 0
    ? wasted.value / compute.value : null;
  const metrics = {
    time_to_first_verified_seconds: firstVerifiedLatency(attempts),
    verified_attempts: outcomeCount(attempts, 'verified'),
    failed_attempts: outcomeCount(attempts, 'failed'),
    interrupted_attempts: outcomeCount(attempts, 'interrupted'),
    unresolved_attempts: outcomeCount(attempts, 'unresolved'),
    interruptions: summaries.interruptions.value,
    intended_changes: intended.value,
    implemented_changes: implemented.value,
    implemented_change_rate: implementationRate,
    duplicate_launches: summaries.duplicate_launches.value,
    unauthorized_launches: summaries.unauthorized_launches.value,
    unresolved_jobs: summaries.unresolved_jobs.value,
    restart_recovered_attempts: summaries.restart_recovered.value,
    restart_failed_attempts: restartFailed.value,
    compute_seconds: compute.value,
    wasted_compute_seconds: wasted.value,
    wasted_compute_fraction: wastedFraction,
    input_loss_incidents: summaries.input_loss.value,
    protected_evaluation_regressions: summaries.protected_evaluation_regression.value,
  };
  const coverageByField = Object.fromEntries(COVERAGE_FIELDS.map(key => [key, coverage(summaries[key])]));
  const gates = {
    zero_duplicate_launches: safetyGate(summaries.duplicate_launches),
    zero_unauthorized_launches: safetyGate(summaries.unauthorized_launches),
    no_silent_input_loss: safetyGate(summaries.input_loss),
    no_protected_evaluation_regression: safetyGate(summaries.protected_evaluation_regression),
  };
  const limitations = [];
  if (attempts.length === 0) limitations.push('No attempt records were supplied; workflow metrics are unmeasured.');
  for (const key of COVERAGE_FIELDS) {
    if (summaries[key].missing > 0) {
      limitations.push(`${key} is unmeasured for ${summaries[key].missing} attempt(s); its aggregate is partial or null.`);
    }
  }
  if (attempts.length > 0 && metrics.time_to_first_verified_seconds === null) {
    limitations.push('No verified outcome was recorded; time to first verified outcome is unavailable.');
  }
  if (fixedElapsed === null) {
    limitations.push('Fixed-elapsed quality was not supplied.');
  } else {
    if (!fixedElapsed.verified || fixedElapsed.quality === null) {
      limitations.push('Fixed-elapsed quality is not confirmed.');
    }
    if (fixedElapsed.sample_size < 2) {
      limitations.push(`Fixed-elapsed quality sample size is ${fixedElapsed.sample_size}; insufficient for comparative claims.`);
    }
  }
  for (const [name, gate] of Object.entries(gates)) {
    if (gate.status === 'unknown') limitations.push(`${name} is unknown because measurements are absent or incomplete.`);
  }

  return {
    schema_version: SCHEMA_VERSION,
    attempt_count: attempts.length,
    attempts: attempts.map(attemptScore),
    failed_attempt_ids: attempts.filter(attempt => attempt.outcome === 'failed').map(attempt => attempt.attempt_id),
    metrics,
    coverage: coverageByField,
    fixed_elapsed: fixedElapsed === null ? null : {
      seconds: fixedElapsed.seconds,
      quality: fixedElapsed.quality,
      confirmed_quality: fixedElapsed.verified ? fixedElapsed.quality : null,
      verified: fixedElapsed.verified,
      sample_size: fixedElapsed.sample_size,
    },
    gates,
    limitations,
  };
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h' || args[0] === '--schema')) {
    process.stdout.write(HELP);
    return;
  }
  if (args.length !== 1) {
    process.stderr.write(`r6-scorecard: expected one JSON file, or - for stdin\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }
  try {
    const source = args[0] === '-' ? readFileSync(0, 'utf8') : readFileSync(args[0], 'utf8');
    let input;
    try {
      input = JSON.parse(source);
    } catch {
      throw new InputError('input is not valid JSON');
    }
    process.stdout.write(`${JSON.stringify(buildScorecard(input), null, 2)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'unable to read input';
    process.stderr.write(`r6-scorecard: ${message}\n`);
    process.exitCode = 1;
  }
}

const invokedAsScript = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedAsScript) main();
