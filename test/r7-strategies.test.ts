import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import type { SearchGuidance } from '@mlstack/autonomy/strategy';

const cli = resolve(import.meta.dirname, '../../benchmarks/r7-strategies.mjs');
interface Trial { id: string; parent: string | null; params: Record<string, number>; value: number }
function replay(seed: number, budget: number) {
  const output = execFileSync(process.execPath, [cli, '--seed', String(seed), '--budget', String(budget), '--json']);
  return JSON.parse(output.toString()) as {
    guidance_on_matched_history: Record<'default' | 'disabled', SearchGuidance>;
    searches: Record<'default' | 'disabled' | 'grid', { trace: Trial[]; best_value: number }>;
  };
}

test('R7 replay identifies regression, repeat and stagnation only with guidance enabled', () => {
  const { default: active, disabled } = replay(42, 1).guidance_on_matched_history;
  assert.equal(active.stagnation_count, 2);
  assert.deepEqual(active.dead_branches, [{ parent_run_id: 'run-1', failed_or_regressed_children: 2 }]);
  assert.equal(active.pareto_frontier[0]?.run_id, 'run-2');
  assert.ok(active.duplicate_digest_warning);
  assert.equal(disabled.duplicate_digest_warning, null);
  assert.deepEqual(disabled.dead_branches, []);
  assert.equal(disabled.stagnation_count, 0);
});

test('R7 seed controls the shared starting point and the selector responds to guidance', () => {
  const { searches } = replay(42, 10);
  assert.deepEqual(searches, replay(42, 10).searches);
  assert.notDeepEqual(searches.grid.trace[0]?.params, replay(43, 10).searches.grid.trace[0]?.params);
  assert.deepEqual(searches.disabled, searches.grid);
  assert.deepEqual(searches.default.trace[0], searches.grid.trace[0]);
  assert.notDeepEqual(searches.default.trace, searches.grid.trace);
});

test('R7 charges the initial point once, preserves parentage and exhausts the same grid', () => {
  for (const budget of [1, 10, 125]) {
    const { searches } = replay(0, budget);
    for (const { trace, best_value } of Object.values(searches)) {
      assert.equal(trace.length, budget);
      assert.equal(new Set(trace.map(t => JSON.stringify(t.params))).size, budget);
      let best: Trial | undefined;
      for (const trial of trace) {
        assert.equal(trial.parent, best?.id ?? null);
        if (!best || trial.value > best.value) best = trial;
      }
      assert.equal(best_value, best?.value);
      if (budget === 125) assert.equal(best_value, 1);
    }
  }
});

test('R7 rejects invalid or unsatisfiable budgets and malformed seeds', () => {
  for (const args of [['--budget','0'], ['--budget','126'], ['--budget','2x'], ['--seed','1.5'], ['--typo']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
});
