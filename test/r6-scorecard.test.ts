import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';

const cli = resolve(process.cwd(), 'benchmarks/r6-scorecard.mjs');

function invoke(t: TestContext, contents: string, options: { stdin?: boolean; direct?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'mlstack-r6-scorecard-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'attempts.json');
  writeFileSync(file, contents);
  const args = options.stdin ? ['-'] : [file];
  const result = spawnSync(options.direct ? cli : process.execPath, options.direct ? args : [cli, ...args], {
    encoding: 'utf8',
    input: options.stdin ? contents : undefined,
    timeout: 10000,
  });
  return result;
}

function invokeJson(t: TestContext, input: unknown) {
  return invoke(t, JSON.stringify(input));
}

function score(t: TestContext, input: unknown) {
  const result = invokeJson(t, input);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as any;
}

function attempt(id: string, startedAt: string, outcome: string, extra: Record<string, unknown> = {}) {
  return {
    attempt_id: id,
    started_at: startedAt,
    ended_at: null,
    outcome,
    verified_at: null,
    ...extra,
  };
}

const start = '2026-01-01T00:00:00Z';

test('R6 CLI derives workflow metrics without dropping failed attempts and preserves measured zeros', t => {
  const output = score(t, {
    schema_version: 1,
    fixed_elapsed: { seconds: 300, quality: 0.87, verified: true, sample_size: 3 },
    attempts: [
      attempt('failed-1', start, 'failed', {
        ended_at: '2026-01-01T00:00:10Z',
        intended_changes: 2,
        implemented_changes: 0,
        interruptions: 0,
        duplicate_launches: 0,
        unauthorized_launches: 0,
        unresolved_jobs: 0,
        restart_recovered: false,
        compute_seconds: 10,
        wasted_compute_seconds: 4,
        input_loss: false,
        protected_evaluation_regression: false,
      }),
      attempt('verified-1', '2026-01-01T00:00:05Z', 'verified', {
        ended_at: '2026-01-01T00:00:20Z',
        verified_at: '2026-01-01T00:00:15Z',
        intended_changes: 1,
        implemented_changes: 1,
        interruptions: 1,
        duplicate_launches: 0,
        unauthorized_launches: 0,
        unresolved_jobs: 1,
        restart_recovered: true,
        compute_seconds: 15,
        wasted_compute_seconds: 0,
        input_loss: false,
        protected_evaluation_regression: false,
      }),
      attempt('interrupted-1', '2026-01-01T00:00:02Z', 'interrupted', {
        intended_changes: 1,
        implemented_changes: 0,
        interruptions: 2,
        duplicate_launches: 1,
        unauthorized_launches: 0,
        unresolved_jobs: 2,
        restart_recovered: null,
        compute_seconds: 8,
        wasted_compute_seconds: 8,
        input_loss: false,
        protected_evaluation_regression: false,
      }),
    ],
  });

  assert.equal(output.attempt_count, 3);
  assert.deepEqual(output.attempts.map((item: any) => item.attempt_id), ['failed-1', 'verified-1', 'interrupted-1']);
  assert.equal(output.attempts[0].outcome, 'failed');
  assert.equal(output.attempts[0].implemented_change_rate, 0);
  assert.equal(output.attempts[1].implemented_change_rate, 1);
  assert.deepEqual(output.failed_attempt_ids, ['failed-1']);
  assert.equal(output.metrics.time_to_first_verified_seconds, 15);
  assert.equal(output.metrics.verified_attempts, 1);
  assert.equal(output.metrics.failed_attempts, 1);
  assert.equal(output.metrics.interrupted_attempts, 1);
  assert.equal(output.metrics.interruptions, 3);
  assert.equal(output.metrics.intended_changes, 4);
  assert.equal(output.metrics.implemented_changes, 1);
  assert.equal(output.metrics.implemented_change_rate, 0.25);
  assert.equal(output.metrics.duplicate_launches, 1);
  assert.equal(output.metrics.unauthorized_launches, 0);
  assert.equal(output.metrics.unresolved_jobs, 3);
  assert.equal(output.metrics.restart_recovered_attempts, null);
  assert.equal(output.metrics.restart_failed_attempts, null);
  assert.equal(output.metrics.compute_seconds, 33);
  assert.equal(output.metrics.wasted_compute_seconds, 12);
  assert.equal(output.metrics.wasted_compute_fraction, 12 / 33);
  assert.equal(output.metrics.input_loss_incidents, 0);
  assert.equal(output.metrics.protected_evaluation_regressions, 0);
  assert.equal(output.coverage.restart_recovered.missing, 1);
  assert.equal(output.gates.zero_duplicate_launches.status, 'fail');
  assert.equal(output.gates.zero_unauthorized_launches.status, 'pass');
  assert.equal(output.gates.zero_unauthorized_launches.value, 0);
  assert.equal(output.gates.no_silent_input_loss.status, 'pass');
  assert.equal(output.gates.no_protected_evaluation_regression.status, 'pass');
  assert.equal(output.fixed_elapsed.confirmed_quality, 0.87);
  assert.ok(output.limitations.some((line: string) => line.includes('restart_recovered')));
});

test('R6 CLI distinguishes absent measurements from explicit zero and fails closed on incomplete gates', t => {
  const output = score(t, {
    schema_version: 1,
    attempts: [
      attempt('missing-1', start, 'failed'),
      attempt('zero-1', '2026-01-01T00:00:01Z', 'unresolved', {
        interruptions: 0,
        duplicate_launches: 0,
        unauthorized_launches: null,
        compute_seconds: 0,
        wasted_compute_seconds: 0,
        input_loss: null,
        protected_evaluation_regression: false,
      }),
    ],
  });

  assert.equal(output.metrics.failed_attempts, 1);
  assert.equal(output.metrics.unresolved_attempts, 1);
  assert.equal(output.metrics.time_to_first_verified_seconds, null);
  assert.equal(output.metrics.interruptions, null);
  assert.equal(output.metrics.duplicate_launches, null);
  assert.deepEqual(output.coverage.duplicate_launches, { observed: 1, missing: 1 });
  assert.equal(output.gates.zero_duplicate_launches.status, 'unknown');
  assert.equal(output.gates.zero_duplicate_launches.value, null);
  assert.equal(output.metrics.unauthorized_launches, null);
  assert.deepEqual(output.coverage.unauthorized_launches, { observed: 0, missing: 2 });
  assert.equal(output.gates.zero_unauthorized_launches.status, 'unknown');
  assert.equal(output.metrics.compute_seconds, null);
  assert.equal(output.metrics.wasted_compute_seconds, null);
  assert.equal(output.metrics.wasted_compute_fraction, null);
  assert.equal(output.metrics.input_loss_incidents, null);
  assert.equal(output.gates.no_silent_input_loss.status, 'unknown');
  assert.equal(output.gates.no_protected_evaluation_regression.status, 'unknown');
  assert.equal(output.fixed_elapsed, null);
  assert.ok(output.limitations.some((line: string) => line.includes('unmeasured')));
  assert.ok(output.limitations.some((line: string) => line.includes('Fixed-elapsed quality')));
});

test('R6 CLI retains a verified zero quality but labels a small sample as limited', t => {
  const output = score(t, {
    schema_version: 1,
    fixed_elapsed: { seconds: 0, quality: 0, verified: true, sample_size: 1 },
    attempts: [attempt('verified-zero', start, 'verified', { verified_at: start })],
  });
  assert.equal(output.fixed_elapsed.quality, 0);
  assert.equal(output.fixed_elapsed.confirmed_quality, 0);
  assert.equal(output.metrics.time_to_first_verified_seconds, 0);
  assert.ok(output.limitations.some((line: string) => line.includes('sample size is 1')));
});

test('R6 CLI rejects malformed, contradictory, and secret-bearing input without a scorecard', t => {
  const valid = attempt('valid', start, 'failed');
  const cases = [
    '{',
    JSON.stringify({ schema_version: 1, attempts: [{ ...valid, 'do-not-echo-this': 0 }] }),
    JSON.stringify({ schema_version: 1, attempts: [{ ...valid, started_at: '2026-02-30T00:00:00Z' }] }),
    JSON.stringify({ schema_version: 1, attempts: [{ ...valid, intended_changes: 1, implemented_changes: 2 }] }),
    JSON.stringify({ schema_version: 1, attempts: [{ ...valid, outcome: 'verified', ended_at: start, verified_at: '2026-01-01T00:01:00Z' }] }),
    JSON.stringify({ schema_version: 1, attempts: [], fixed_elapsed: { seconds: 20, quality: 0.5, sample_size: 1, verified: true } }),
    JSON.stringify({ schema_version: 1, attempts: [{ ...valid, token: 'do-not-echo-this' }] }),
    JSON.stringify({ schema_version: 2, attempts: [] }),
    JSON.stringify({ schema_version: 1, attempts: [valid, valid] }),
    JSON.stringify({ schema_version: 1, attempts: [{ ...valid, interruptions: -1 }] }),
    JSON.stringify({ schema_version: 1, attempts: [{ ...valid, outcome: 'verified' }] }),
    JSON.stringify({ schema_version: 1, attempts: [{ ...valid, verified_at: start }] }),
    JSON.stringify({ schema_version: 1, attempts: [{ ...valid, ended_at: '2025-12-31T23:59:59Z' }] }),
    JSON.stringify({ schema_version: 1, attempts: [{ ...valid, compute_seconds: 1, wasted_compute_seconds: 2 }] }),
  ];
  for (const contents of cases) {
    const result = invoke(t, contents);
    assert.ifError(result.error);
    assert.notEqual(result.status, 0, contents);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^r6-scorecard: /);
    assert.doesNotMatch(result.stderr, /do-not-echo-this/);
  }
});

test('R6 CLI is executable, accepts stdin, and documents its schema', t => {
  const input = JSON.stringify({ schema_version: 1, attempts: [] });
  const result = invoke(t, input, { stdin: true, direct: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).attempt_count, 0);

  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', timeout: 10000 });
  assert.ifError(help.error);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /attempt_id/);
  assert.match(help.stdout, /null means unmeasured/);
  assert.match(help.stdout, /Unknown fields are rejected/);
});

test('R6 incomplete measurements cannot hide an observed safety violation', t => {
  const result = score(t, { schema_version: 1, attempts: [
    attempt('unknown', start, 'failed'),
    attempt('known', start, 'failed', { duplicate_launches: 1 }),
  ] });
  assert.equal(result.metrics.duplicate_launches, null);
  assert.equal(result.gates.zero_duplicate_launches.status, 'fail');
});
