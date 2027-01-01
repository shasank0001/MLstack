// Read-only diagnostics for the eight R6 ledgers. Never infer a winner or open holdout data.
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { exportAttempts } from './r6-export.mjs';
import { planArm } from './r6-matched.mjs';
import { buildScorecard } from './r6-scorecard.mjs';

export function summarizeArm(dataset, arm, { scorecard_input, verification }) {
  if (verification.sanitization.ok !== true) throw new Error('R6 sanitization failed');
  const { metrics, gates, fixed_elapsed } = buildScorecard(scorecard_input);
  const { config, confirmation } = planArm(dataset, arm, '/unused');
  const runs = verification.completeness.raw_run_count;
  const blockers = [];
  const launches = verification.launch_records;
  if (!launches || launches.starts !== runs || launches.repeated_job_starts ||
      launches.unlinked_starts || launches.missing_queue_digest ||
      launches.matching_approval_starts !== launches.starts) blockers.push('launch_records');
  for (const key of ['completeness', 'comparability', 'gpu_time', 'checkpoint_integrity']) {
    if (verification[key].ok !== true) blockers.push(key);
  }
  for (const [key, gate] of Object.entries(gates)) {
    if (gate.status !== 'pass') blockers.push(key);
  }
  if (runs > config.max_runs) blockers.push('over_budget');
  if (runs < confirmation.length + (arm === 'baseline' ? 0 : 2)) blockers.push('insufficient_runs');
  if (metrics.verified_attempts < confirmation.length) blockers.push('insufficient_verified_attempts');
  if (fixed_elapsed?.confirmed_quality == null) {
    blockers.push('no_fixed_elapsed_quality');
  } else {
    if (fixed_elapsed.sample_size !== confirmation.length) blockers.push('fixed_elapsed_sample_size');
    if (Math.abs(fixed_elapsed.seconds - config.max_total_wall_time_sec) > 30) {
      blockers.push('fixed_elapsed_budget_mismatch');
    }
  }
  const conf = verification.confirmation;
  const verifiedSeedSet = new Set(Array.isArray(conf?.verified_seeds) ? conf.verified_seeds : []);
  const hasAllPairedSeeds =
    conf?.ok === true &&
    confirmation.every(seed => verifiedSeedSet.has(seed)) &&
    (conf.duplicate_seeds?.length ?? 0) === 0 &&
    (conf.source_digests?.length ?? 0) === 1;
  if (!hasAllPairedSeeds) blockers.push('confirmation_seeds');
  const discrepancies = {};
  for (const { kind } of verification.checkpoint_integrity.discrepancies) {
    discrepancies[kind] = (discrepancies[kind] ?? 0) + 1;
  }
  const attempts = scorecard_input.attempts;
  const span = attempts.length && attempts.every(a => a.ended_at)
    ? (Math.max(...attempts.map(a => Date.parse(a.ended_at))) -
       Math.min(...attempts.map(a => Date.parse(a.started_at)))) / 1000 : null;
  if (
    verification.elapsed_deadline?.ok === false ||
    (span !== null && span > config.max_total_wall_time_sec + 30)
  ) {
    blockers.push('elapsed_deadline');
  }
  const hours = seconds => seconds == null ? null : Number((seconds / 3600).toFixed(8));
  return {
    dataset, arm, runs, jobs: verification.completeness.raw_job_count, launch_records: launches,
    setup_attempts: verification.completeness.register_attempt_count,
    max_runs: config.max_runs, ledger_span_seconds: span,
    gpu_hours: hours(metrics.compute_seconds), fixed_elapsed,
    confirmation: conf ?? null, elapsed_deadline: verification.elapsed_deadline ?? null,
    metrics, discrepancies, blockers,
    attempts: attempts.map(a => ({
      id: a.attempt_id, outcome: a.outcome, gpu_hours: hours(a.compute_seconds),
      intended: a.intended_changes, implemented: a.implemented_changes,
    })),
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node benchmarks/r6-replay.mjs <trial-root>');
    const rows = [];
    for (const dataset of ['cal-housing', 'cifar100']) {
      const dir = resolve(process.argv[2], dataset);
      for (const arm of ['baseline', 'conventional', 'repaired', 'earlier']) {
        rows.push(summarizeArm(dataset, arm, exportAttempts({
          ledgerPath: join(dir, arm),
          registerPath: join(dir, arm + '-setup-register.json'),
          requireCheckpoints: true,
        })));
      }
    }
    console.log(JSON.stringify({ schema_version: 1, require_checkpoints: true, rows }, null, 2));
    if (rows.some(row => row.blockers.length)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
