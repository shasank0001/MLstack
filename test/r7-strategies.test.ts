import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const BENCHMARK_CLI = resolve(import.meta.dirname, '..', '..', 'benchmarks', 'r7-strategies.mjs');

interface BenchmarkOutput {
  benchmark: string;
  version: number;
  description: string;
  limitations: string[];
  config: {
    seed: number;
    budget_runs: number;
    metric: string;
    direction: string;
    parameter_space: Record<string, number[]>;
    optimal_params: Record<string, number>;
  };
  guidance_on_matched_history: {
    description: string;
    history: { total_runs: number; completed_runs: number; epochs: number[] };
    default: {
      stagnation_count: number;
      pareto_frontier: unknown[];
      dead_branches: unknown[];
      recent_sibling_attempts: unknown[];
      eval_peeks_warning: string | null;
      duplicate_digest_warning: string | null;
    };
    disabled: {
      stagnation_count: number;
      pareto_frontier: unknown[];
      dead_branches: unknown[];
      recent_sibling_attempts: unknown[];
      eval_peeks_warning: string | null;
      duplicate_digest_warning: string | null;
    };
  };
  guided_search: {
    description: string;
    default: GuidedSearchResult;
    disabled: GuidedSearchResult;
  };
  conventional_baseline: {
    name: string;
    description: string;
    budget: number;
    evaluations: number;
    trace: { index: number; params: Record<string, number>; value: number }[];
    best_value: number | null;
    best_params: Record<string, number> | null;
    best_index: number;
  };
  comparison: {
    guidance_differs: boolean;
    default_best_value: number | null;
    disabled_best_value: number | null;
    baseline_best_value: number | null;
    optimal_value: number;
    notes: string;
  };
}

interface GuidedSearchResult {
  strategy: string;
  budget: number;
  evaluations: number;
  trace: {
    step: number;
    guidance: {
      stagnation_count: number;
      pareto_frontier_size: number;
      dead_branches_count: number;
      recent_sibling_attempts_count: number;
      eval_peeks_warning: boolean;
      duplicate_digest_warning: boolean;
    };
    next_params: Record<string, number> | null;
    value: number | null;
    running_best?: number;
    note?: string;
  }[];
  best_value: number | null;
  best_params: Record<string, number> | null;
}

function runCli(args: string[] = []): BenchmarkOutput {
  const stdout = execFileSync(process.execPath, [BENCHMARK_CLI, '--json', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(stdout) as BenchmarkOutput;
}

// ---------------------------------------------------------------------------
// CLI contract tests
// ---------------------------------------------------------------------------

test('r7-strategies CLI outputs valid JSON with required top-level fields', () => {
  const out = runCli(['--budget', '5']);
  assert.equal(out.benchmark, 'r7-strategies');
  assert.equal(out.version, 1);
  assert.ok(typeof out.description === 'string' && out.description.length > 0);
  assert.ok(Array.isArray(out.limitations) && out.limitations.length > 0);
  assert.ok(out.config);
  assert.ok(out.guidance_on_matched_history);
  assert.ok(out.guided_search);
  assert.ok(out.conventional_baseline);
  assert.ok(out.comparison);
});

test('r7-strategies CLI is deterministic: same args produce identical output', () => {
  const a = runCli(['--seed', '42', '--budget', '6']);
  const b = runCli(['--seed', '42', '--budget', '6']);
  assert.deepEqual(a, b);
});

test('r7-strategies CLI respects --seed and --budget flags', () => {
  const out = runCli(['--seed', '123', '--budget', '3']);
  assert.equal(out.config.seed, 123);
  assert.equal(out.config.budget_runs, 3);
  assert.equal(out.guided_search.default.budget, 3);
  assert.equal(out.guided_search.disabled.budget, 3);
  assert.equal(out.conventional_baseline.budget, 3);
});

test('r7-strategies CLI includes explicit limitations disallowing ML gain claims', () => {
  const out = runCli(['--budget', '3']);
  const limitationsText = out.limitations.join(' ').toLowerCase();
  assert.ok(
    limitationsText.includes('no claims of ml') || limitationsText.includes('synthetic'),
    'limitations must state no ML gain claims and synthetic metric',
  );
});

// ---------------------------------------------------------------------------
// Guidance comparison on matched history
// ---------------------------------------------------------------------------

test('default and null strategies produce different guidance on matched history', () => {
  const out = runCli(['--budget', '3']);
  const { default: def, disabled: dis } = out.guidance_on_matched_history;

  // Null strategy always returns empty guidance.
  assert.equal(dis.stagnation_count, 0);
  assert.equal(dis.pareto_frontier.length, 0);
  assert.equal(dis.dead_branches.length, 0);
  assert.equal(dis.recent_sibling_attempts.length, 0);
  assert.equal(dis.eval_peeks_warning, null);
  assert.equal(dis.duplicate_digest_warning, null);

  // Default strategy flags signals on the synthetic history.
  assert.ok(def.stagnation_count > 0, 'default strategy should detect stagnation');
  assert.ok(def.pareto_frontier.length > 0, 'default strategy should compute a Pareto frontier');
  assert.ok(def.eval_peeks_warning !== null, 'default strategy should warn about eval peeks');

  // The comparison flag must reflect the difference.
  assert.equal(out.comparison.guidance_differs, true);
});

test('matched history is identical for both strategies', () => {
  const out = runCli(['--budget', '3']);
  const { history } = out.guidance_on_matched_history;
  assert.ok(history.total_runs > 0);
  assert.equal(history.total_runs, history.completed_runs);
  assert.deepEqual(history.epochs, [1]);
});

// ---------------------------------------------------------------------------
// Guided search: separation of guidance and candidate selection
// ---------------------------------------------------------------------------

test('null strategy guided search matches conventional grid baseline trajectory', () => {
  const out = runCli(['--budget', '6']);
  const disabledTrace = out.guided_search.disabled.trace;
  const baselineTrace = out.conventional_baseline.trace;

  assert.equal(disabledTrace.length, baselineTrace.length);
  for (let i = 0; i < disabledTrace.length; i++) {
    const d = disabledTrace[i]!;
    const b = baselineTrace[i]!;
    assert.deepEqual(
      d.next_params,
      b.params,
      `step ${i}: null-strategy selector should pick same candidate as grid baseline`,
    );
    assert.equal(
      d.value,
      b.value,
      `step ${i}: values must match`,
    );
  }
  assert.equal(out.guided_search.disabled.best_value, out.conventional_baseline.best_value);
});

test('default strategy guidance influences candidate selection differently from null', () => {
  const out = runCli(['--budget', '6']);
  const defaultTrace = out.guided_search.default.trace;
  const disabledTrace = out.guided_search.disabled.trace;

  // At least one step must differ in candidate selection because guidance differs.
  const anyDiff = defaultTrace.some((t, i) => {
    const d = disabledTrace[i];
    if (!d) return true;
    return JSON.stringify(t.next_params) !== JSON.stringify(d.next_params);
  });
  assert.ok(anyDiff, 'default guidance should lead to different candidate selection at some step');
});

test('guided search respects budget across all approaches', () => {
  const budget = 4;
  const out = runCli(['--budget', String(budget)]);
  assert.ok(out.guided_search.default.evaluations <= budget);
  assert.ok(out.guided_search.disabled.evaluations <= budget);
  assert.ok(out.conventional_baseline.evaluations <= budget);
});

test('guided search trace includes guidance summary at each step', () => {
  const out = runCli(['--budget', '3']);
  for (const t of out.guided_search.default.trace) {
    assert.ok(typeof t.guidance.stagnation_count === 'number');
    assert.ok(typeof t.guidance.pareto_frontier_size === 'number');
    assert.ok(typeof t.guidance.dead_branches_count === 'number');
    assert.ok(typeof t.guidance.eval_peeks_warning === 'boolean');
    assert.ok(typeof t.guidance.duplicate_digest_warning === 'boolean');
  }
});

// ---------------------------------------------------------------------------
// Conventional baseline
// ---------------------------------------------------------------------------

test('conventional baseline is deterministic grid search in fixed order', () => {
  const out = runCli(['--budget', '5']);
  const trace = out.conventional_baseline.trace;
  assert.equal(trace.length, 5);
  // Grid order: lr outermost, then batch_size, then weight_decay.
  assert.deepEqual(trace[0]!.params, { lr: 0.001, batch_size: 16, weight_decay: 0 });
  assert.deepEqual(trace[1]!.params, { lr: 0.001, batch_size: 16, weight_decay: 0.0001 });
  assert.deepEqual(trace[2]!.params, { lr: 0.001, batch_size: 16, weight_decay: 0.0005 });
});

test('conventional baseline best_value is the max over its trace', () => {
  const out = runCli(['--budget', '8']);
  const values = out.conventional_baseline.trace.map(t => t.value);
  const maxVal = Math.max(...values);
  assert.equal(out.conventional_baseline.best_value, maxVal);
});

// ---------------------------------------------------------------------------
// Comparison section
// ---------------------------------------------------------------------------

test('comparison section reports best values for all three approaches', () => {
  const out = runCli(['--budget', '5']);
  assert.ok(typeof out.comparison.default_best_value === 'number');
  assert.ok(typeof out.comparison.disabled_best_value === 'number');
  assert.ok(typeof out.comparison.baseline_best_value === 'number');
  assert.ok(typeof out.comparison.optimal_value === 'number');
  assert.ok(out.comparison.optimal_value > 0 && out.comparison.optimal_value <= 1);
});

test('optimal_value matches synthetic metric at optimal params', () => {
  const out = runCli(['--budget', '3']);
  // The synthetic metric at the known optimum should be the maximum achievable.
  assert.equal(out.comparison.optimal_value, 0.92);
});
