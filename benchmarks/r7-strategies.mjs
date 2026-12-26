#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { defaultSearchStrategy, nullSearchStrategy } from '@mlstack/autonomy/strategy';

const strategies = [defaultSearchStrategy, nullSearchStrategy];
const grid = [];
for (const lr of [0.001, 0.003, 0.01, 0.03, 0.1]) {
  for (const batch_size of [16, 32, 64, 128, 256]) {
    for (const weight_decay of [0, 0.0001, 0.0005, 0.001, 0.01]) {
      grid.push({ lr, batch_size, weight_decay });
    }
  }
}

// Only the evaluator sees the response surface. The selector sees past observations.
function evaluate({ lr, batch_size, weight_decay }) {
  const penalty = Math.log10(lr / 0.01) ** 2 + Math.log2(batch_size / 64) ** 2
    + ((weight_decay - 0.0005) / 0.005) ** 2;
  return Number((1 / (1 + penalty)).toFixed(6));
}

function run(index, params, seed, parent = null, value = evaluate(params)) {
  return {
    id: 'run-' + index, parent_run_id: parent?.id ?? null, protocol_epoch: 1, status: 'completed',
    spec: { name: 'trial-' + index, parameters: params, seed, metric: 'synthetic', direction: 'maximize' },
    provenance: { source_digest: 'fixture-' + grid.indexOf(params) },
    summary_metrics: { primary_final: value, wall_time_sec: 1 },
  };
}

const score = r => r.summary_metrics.primary_final;
const best = runs => runs.reduce((a, b) => score(a) >= score(b) ? a : b);

function context(runs) {
  const winner = best(runs);
  return {
    study: { root_run_id: runs[0].id, config: { metric: 'synthetic', direction: 'maximize' } },
    currentEpoch: 1, studyRuns: runs, latest: runs.at(-1),
    runById: new Map(runs.map(r => [r.id, r])),
    epochCompletedAll: runs.map(r => ({ run: r, val: score(r) })),
    bestRun: { id: winner.id, name: winner.spec.name, metric: winner.spec.metric, value: score(winner), protocol_epoch: 1 },
    evalPeeks: [{ dataset_version: 'synthetic', split_role: 'validation', peek_count: runs.length }],
    getPrimaryMetric: score,
  };
}

// Fixed replay includes a regressing branch, a winner and an exact repeat.
function replay(seed) {
  const root = run(0, grid[0], seed, null, 0.4);
  const branch = run(1, grid[1], seed, root, 0.5);
  const runs = [root, branch, run(2, grid[2], seed, root, 0.8),
    run(3, grid[3], seed, branch, 0.3), run(4, grid[3], seed, branch, 0.3)];
  const history = context(runs);
  return Object.fromEntries(strategies.map(s => [s.name, s.computeGuidance(history)]));
}

function distance(a, b) {
  return Math.abs(Math.log10(a.lr / b.lr)) + Math.abs(Math.log2(a.batch_size / b.batch_size))
    + Math.abs(a.weight_decay - b.weight_decay) / 0.01;
}

// Use the same grid order for ties and for the disabled-guidance control.
function select(remaining, guidance, parent) {
  if (!guidance?.stagnation_count) return 0;
  const sign = guidance.stagnation_count >= 3 ? -1 : 1;
  const cost = p => sign * distance(p, parent.spec.parameters);
  let index = 0;
  for (let i = 1; i < remaining.length; i++) {
    if (cost(remaining[i]) < cost(remaining[index])) index = i;
  }
  return index;
}

function search(order, seed, budget, strategy) {
  const remaining = order.slice();
  const runs = [run(0, remaining.shift(), seed)];
  while (runs.length < budget) {
    const parent = best(runs);
    const guidance = strategy?.computeGuidance(context(runs));
    const [params] = remaining.splice(strategy ? select(remaining, guidance, parent) : 0, 1);
    runs.push(run(runs.length, params, seed, parent));
  }
  return {
    best_value: score(best(runs)),
    trace: runs.map(r => ({ id: r.id, parent: r.parent_run_id, params: r.spec.parameters, value: score(r) })),
  };
}

function integer(raw, min, max, name) {
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
    throw new Error(name + ' must be an integer from ' + min + ' to ' + max);
  }
  return Number(raw);
}

function main() {
  const { values } = parseArgs({ options: {
    seed: { type: 'string', default: '42' }, budget: { type: 'string', default: '10' },
    json: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log('Usage: node benchmarks/r7-strategies.mjs [--seed N] [--budget 1..125] [--json]');
  const seed = integer(values.seed, 0, 0xffffffff, 'seed');
  const budget = integer(values.budget, 1, grid.length, 'budget');
  const start = seed % grid.length;
  const order = grid.slice(start).concat(grid.slice(0, start));
  console.log(JSON.stringify({
    schema_version: 1, seed, budget,
    limitation: 'Synthetic replay only. The seed rotates grid order. Scores reflect the scripted selector and cannot establish ML or agent quality.',
    guidance_on_matched_history: replay(seed),
    searches: {
      grid: search(order, seed, budget),
      ...Object.fromEntries(strategies.map(s => [s.name, search(order, seed, budget, s)])),
    },
  }, null, values.json ? 0 : 2));
}

try { main(); } catch (error) {
  console.error('r7-strategies: ' + error.message);
  process.exitCode = 1;
}
