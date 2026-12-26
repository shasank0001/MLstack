#!/usr/bin/env node
/**
 * R7 offline strategy benchmark.
 *
 * Compares `defaultSearchStrategy` and `nullSearchStrategy` from
 * `@mlstack/autonomy` on a matched, deterministic synthetic study history,
 * alongside a conventional deterministic parameter-search baseline (grid search).
 *
 * Design constraints (from plan.md R7):
 * - SearchStrategy only computes *guidance*; candidate selection is a separate
 *   deterministic rule that consumes (or ignores) that guidance.
 * - Fixed, comparable budgets and seeds across all approaches.
 * - No live models, no training, no external data, no claims of ML gains.
 *
 * Usage:
 *   node benchmarks/r7-strategies.mjs [--seed N] [--budget N] [--json]
 *
 * Output: JSON on stdout. Use --json for compact single-line output.
 */

import { defaultSearchStrategy, nullSearchStrategy } from '@mlstack/autonomy';

// ---------------------------------------------------------------------------
// Deterministic PRNG (mulberry32)
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Synthetic deterministic metric function
//
// A quadratic bowl with known optimum at lr=0.01, batch_size=64, wd=0.0005.
// Returns a "validation accuracy" in [0, 1]. No real training occurs; this is
// a deterministic stand-in so strategies can be compared on identical ground
// truth.
// ---------------------------------------------------------------------------

const OPTIMAL_PARAMS = Object.freeze({ lr: 0.01, batch_size: 64, weight_decay: 0.0005 });

function syntheticMetric(params) {
  const lrPenalty = Math.pow((params.lr - OPTIMAL_PARAMS.lr) / 0.01, 2) * 0.15;
  const bsPenalty = Math.pow((params.batch_size - OPTIMAL_PARAMS.batch_size) / 64, 2) * 0.10;
  const wdPenalty = Math.pow((params.weight_decay - OPTIMAL_PARAMS.weight_decay) / 0.001, 2) * 0.05;
  const raw = 0.92 - lrPenalty - bsPenalty - wdPenalty;
  return Math.max(0, Math.min(1, Math.round(raw * 1e6) / 1e6));
}

// ---------------------------------------------------------------------------
// Parameter space
// ---------------------------------------------------------------------------

const PARAMETER_SPACE = Object.freeze({
  lr: [0.001, 0.003, 0.01, 0.03, 0.1],
  batch_size: [16, 32, 64, 128, 256],
  weight_decay: [0, 0.0001, 0.0005, 0.001, 0.01],
});

function* gridSearchSpace() {
  for (const lr of PARAMETER_SPACE.lr) {
    for (const batch_size of PARAMETER_SPACE.batch_size) {
      for (const weight_decay of PARAMETER_SPACE.weight_decay) {
        yield { lr, batch_size, weight_decay };
      }
    }
  }
}

function paramDistance(a, b) {
  const dLr = Math.abs(a.lr - b.lr) / 0.1;
  const dBs = Math.abs(a.batch_size - b.batch_size) / 256;
  const dWd = Math.abs(a.weight_decay - b.weight_decay) / 0.01;
  return dLr + dBs + dWd;
}

// ---------------------------------------------------------------------------
// Synthetic study history builder
//
// Builds a deterministic tree of Run-like objects exercising defaultSearchStrategy
// code paths: improving/regressing children (stagnation, dead branches), varying
// wall_time and diff_lines (Pareto frontier), duplicate digest+seed (duplicate
// warning), and eval peeks above threshold (peek warning).
// ---------------------------------------------------------------------------

let runCounter = 0;

function makeRun(studyId, overrides) {
  const id = `run-${String(++runCounter).padStart(3, '0')}`;
  const params = overrides.params ?? { ...OPTIMAL_PARAMS };
  const value = overrides.value ?? syntheticMetric(params);
  const wallTime = overrides.wall_time_sec ?? 100;
  const diffLines = overrides.diff_lines ?? 10;
  return {
    id,
    study_id: studyId,
    kind: 'managed',
    spec: {
      name: overrides.name ?? id,
      command: ['node', 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'synthetic-v1', split: 'val', evaluation: 'top1' },
      seed: overrides.seed ?? 0,
      parameters: params,
      timeout_seconds: 300,
    },
    provenance: {
      source_digest: overrides.source_digest ?? `digest-${id}`,
      files: ['train.mjs'],
      git_commit: 'abc123',
      git_dirty: false,
      platform: 'linux',
      captured_at: '2026-01-01T00:00:00Z',
    },
    status: 'completed',
    ingestion: 'complete',
    ingestion_error: null,
    created_at: '2026-01-01T00:00:00Z',
    parent_run_id: overrides.parent_run_id ?? null,
    protocol_epoch: overrides.protocol_epoch ?? 1,
    diff_stats: { lines_added: diffLines, lines_removed: 0, files_changed: 1 },
    summary_metrics: { primary_final: value, primary_best: value, wall_time_sec: wallTime },
    diagnostics: { wall_time_sec: wallTime },
    mlflow: null,
    mlflow_error: null,
    approval_digest: null,
    approved_at: null,
  };
}

function buildSyntheticStudy(seed) {
  runCounter = 0;
  const studyId = 'study-synthetic-r7';

  const study = {
    id: studyId,
    title: 'R7 Synthetic Strategy Benchmark',
    hypothesis: 'Deterministic offline comparison of search guidance strategies',
    created_at: '2026-01-01T00:00:00Z',
    mode: 'autonomous',
    status: 'active',
    protocol_epoch: 1,
    root_run_id: null,
    config: {
      command_template: ['node', 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'synthetic-v1', split: 'val', evaluation: 'top1' },
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      immutable_digest: 'sha256:synthetic',
      max_runs: 50,
      max_wall_time_sec: 300,
      max_total_wall_time_sec: 3600,
      approved_at: '2026-01-01T00:00:00Z',
      approval_digest: 'sha256:synthetic-approval',
      warn_eval_peeks: 3,
    },
  };

  const runs = [];

  // Root baseline: mediocre starting point.
  const root = makeRun(studyId, {
    name: 'baseline',
    params: { lr: 0.1, batch_size: 256, weight_decay: 0.01 },
    wall_time_sec: 200,
    diff_lines: 0,
    seed: 0,
    source_digest: 'digest-baseline',
  });
  runs.push(root);
  study.root_run_id = root.id;

  // Epoch 1 children of root: mix of improvements and regressions.
  const epoch1Specs = [
    { name: 'e1-a', params: { lr: 0.03, batch_size: 128, weight_decay: 0.001 }, wall_time_sec: 180, diff_lines: 5 },
    { name: 'e1-b', params: { lr: 0.01, batch_size: 64, weight_decay: 0.0005 }, wall_time_sec: 120, diff_lines: 8 },
    { name: 'e1-c', params: { lr: 0.03, batch_size: 32, weight_decay: 0.001 }, wall_time_sec: 150, diff_lines: 3 },
    { name: 'e1-regress-a', params: { lr: 0.1, batch_size: 256, weight_decay: 0.01 }, wall_time_sec: 210, diff_lines: 12 },
    { name: 'e1-regress-b', params: { lr: 0.1, batch_size: 128, weight_decay: 0.01 }, wall_time_sec: 190, diff_lines: 15 },
  ];
  const epoch1Runs = [];
  for (const spec of epoch1Specs) {
    const r = makeRun(studyId, {
      ...spec,
      parent_run_id: root.id,
      protocol_epoch: 1,
      seed: 1,
      source_digest: `digest-${spec.name}`,
    });
    runs.push(r);
    epoch1Runs.push(r);
  }

  // Branch epoch 2 from the best epoch-1 run.
  const bestEpoch1 = epoch1Runs.reduce((a, b) =>
    (a.summary_metrics.primary_final ?? 0) >= (b.summary_metrics.primary_final ?? 0) ? a : b,
  );

  const epoch2Specs = [
    { name: 'e2-a', params: { lr: 0.01, batch_size: 64, weight_decay: 0.0001 }, wall_time_sec: 110, diff_lines: 4 },
    { name: 'e2-b', params: { lr: 0.003, batch_size: 64, weight_decay: 0.0005 }, wall_time_sec: 130, diff_lines: 6 },
    // Duplicate of e1-b (same digest + seed) to trigger duplicate warning.
    { name: 'e2-dup', params: { lr: 0.01, batch_size: 64, weight_decay: 0.0005 }, wall_time_sec: 125, diff_lines: 8, source_digest: 'digest-e1-b', seed: 1 },
    { name: 'e2-regress', params: { lr: 0.1, batch_size: 256, weight_decay: 0.01 }, wall_time_sec: 220, diff_lines: 20 },
  ];
  for (const spec of epoch2Specs) {
    const r = makeRun(studyId, {
      ...spec,
      parent_run_id: bestEpoch1.id,
      protocol_epoch: 1,
      seed: spec.seed ?? 2,
      source_digest: spec.source_digest ?? `digest-${spec.name}`,
    });
    runs.push(r);
  }

  // Eval peeks: one split peeked 5 times (above warn_eval_peeks=3).
  const evalPeeks = [
    {
      split_key: 'synthetic-v1:val',
      dataset_version: 'synthetic-v1',
      split_digest: 'sha256:val-split',
      split_role: 'validation',
      peek_count: 5,
      first_peeked_at: '2026-01-01T00:00:00Z',
      last_peeked_at: '2026-01-01T01:00:00Z',
      run_ids: runs.slice(0, 5).map(r => r.id),
    },
  ];

  return { study, runs, evalPeeks };
}

// ---------------------------------------------------------------------------
// Strategy context builder
//
// Mirrors how buildStudyStatePacket assembles SearchStrategyContext in
// packages/autonomy/src/packet.ts.
// ---------------------------------------------------------------------------

function buildStrategyContext(study, runs, evalPeeks, currentEpoch) {
  const runById = new Map(runs.map(r => [r.id, r]));
  const studyRuns = runs.filter(r => r.kind === 'managed' && r.spec.protocol.split === 'val');

  const getPrimaryMetric = (run) => {
    if (run.ingestion !== 'complete') return null;
    return run.summary_metrics?.primary_final ?? null;
  };

  const epochCompletedAll = studyRuns
    .filter(r => (r.protocol_epoch ?? 1) === currentEpoch && r.status === 'completed' && r.ingestion === 'complete')
    .map(r => ({ run: r, val: getPrimaryMetric(r) }))
    .filter(x => x.val !== null);

  let bestRun = null;
  if (epochCompletedAll.length > 0) {
    const targetMetric = study.config?.metric ?? epochCompletedAll.at(-1).run.spec.metric;
    const targetDir = study.config?.direction ?? epochCompletedAll.at(-1).run.spec.direction;
    const filtered = epochCompletedAll.filter(
      x => x.run.spec.metric === targetMetric && x.run.spec.direction === targetDir,
    );
    if (filtered.length > 0) {
      filtered.sort((a, b) => (targetDir === 'maximize' ? b.val - a.val : a.val - b.val));
      const top = filtered[0];
      bestRun = {
        id: top.run.id,
        name: top.run.spec.name,
        metric: top.run.spec.metric,
        value: top.val,
        protocol_epoch: top.run.protocol_epoch ?? 1,
      };
    }
  }

  const latest = studyRuns.at(-1) ?? null;

  return {
    study,
    currentEpoch,
    studyRuns,
    runById,
    epochCompletedAll,
    bestRun,
    latest,
    evalPeeks,
    getPrimaryMetric,
  };
}

// ---------------------------------------------------------------------------
// Conventional deterministic baseline: grid search
// ---------------------------------------------------------------------------

function runGridSearchBaseline(budget) {
  const trace = [];
  let best = { value: -Infinity, params: null, index: -1 };
  let index = 0;
  for (const params of gridSearchSpace()) {
    if (index >= budget) break;
    const value = syntheticMetric(params);
    trace.push({ index, params: { ...params }, value });
    if (value > best.value) best = { value, params: { ...params }, index };
    index++;
  }
  return {
    name: 'grid_search',
    description: 'Exhaustive deterministic grid search, fixed order, no guidance',
    budget,
    evaluations: trace.length,
    trace,
    best_value: best.value === -Infinity ? null : best.value,
    best_params: best.params,
    best_index: best.index,
  };
}

// ---------------------------------------------------------------------------
// Candidate selection (SEPARATE from guidance computation)
//
// SearchStrategy only computes guidance. This deterministic selector consumes
// guidance to pick the next parameter set. It uses only information available
// from the search history (evaluated params, best-so-far) plus the guidance
// signals. Rules (in priority order):
//   1. No guidance signals (null strategy) -> next unevaluated point in grid
//      order (identical to conventional baseline).
//   2. Stagnation >= 3 -> explore: pick the unevaluated point farthest from
//      the best-so-far (diversify away from a plateau).
//   3. Dead branches or Pareto frontier present -> exploit: pick the
//      unevaluated point nearest to the best-so-far.
//   4. Otherwise -> next in grid order.
// ---------------------------------------------------------------------------

function selectNextCandidate(guidance, evaluatedKeys, bestSoFar) {
  const allParams = [...gridSearchSpace()];
  const candidates = allParams.filter(p => !evaluatedKeys.has(JSON.stringify(p)));
  if (candidates.length === 0) return null;

  const hasNoSignals =
    guidance.stagnation_count === 0 &&
    guidance.dead_branches.length === 0 &&
    guidance.pareto_frontier.length === 0;

  if (hasNoSignals) return candidates[0];

  // Stagnation: explore away from the plateau by picking the unevaluated
  // candidate farthest from the best-so-far.
  if (guidance.stagnation_count >= 3 && bestSoFar) {
    const sorted = [...candidates].sort(
      (a, b) => paramDistance(b, bestSoFar.params) - paramDistance(a, bestSoFar.params),
    );
    return sorted[0];
  }

  // Dead branches or Pareto frontier present: exploit near the best-so-far.
  if ((guidance.dead_branches.length > 0 || guidance.pareto_frontier.length > 0) && bestSoFar) {
    const sorted = [...candidates].sort(
      (a, b) => paramDistance(a, bestSoFar.params) - paramDistance(b, bestSoFar.params),
    );
    return sorted[0];
  }

  return candidates[0];
}

// ---------------------------------------------------------------------------
// Guided search loop
//
// Each strategy starts from the same synthetic root baseline. At each step:
//   1. Strategy computes guidance on the current (evolving) history.
//   2. A SEPARATE selector consumes guidance to pick the next candidate.
//   3. The synthetic metric evaluates the candidate deterministically.
//   4. The result is appended to the history.
//
// Histories diverge across strategies because the selector reacts differently
// to different guidance. The strategy itself never selects candidates.
// ---------------------------------------------------------------------------

function runGuidedSearch(strategy, seed, budget) {
  const { study, runs, evalPeeks } = buildSyntheticStudy(seed);
  // Start guided search from just the root baseline; the pre-built epoch 1/2
  // runs are used only for the matched-history guidance comparison below.
  const searchRuns = [runs[0]];
  const searchStudy = { ...study, root_run_id: runs[0].id };

  const trace = [];
  const evaluatedKeys = new Set([JSON.stringify(runs[0].spec.parameters)]);
  let bestSoFar = {
    value: runs[0].summary_metrics.primary_final,
    params: { ...runs[0].spec.parameters },
  };

  for (let step = 0; step < budget; step++) {
    const context = buildStrategyContext(searchStudy, searchRuns, evalPeeks, 1);
    const guidance = strategy.computeGuidance(context);

    const nextParams = selectNextCandidate(guidance, evaluatedKeys, bestSoFar);
    if (nextParams === null) {
      trace.push({ step, guidance: summarizeGuidance(guidance), next_params: null, value: null, note: 'exhausted' });
      break;
    }

    const value = syntheticMetric(nextParams);
    evaluatedKeys.add(JSON.stringify(nextParams));
    if (value > bestSoFar.value) {
      bestSoFar = { value, params: { ...nextParams } };
    }

    const parent = searchRuns.find(
      r => JSON.stringify(r.spec.parameters) === JSON.stringify(bestSoFar.params),
    ) ?? searchRuns[0];

    const newRun = makeRun(searchStudy.id, {
      name: `g-${strategy.name}-s${step}`,
      params: nextParams,
      value,
      parent_run_id: parent.id,
      protocol_epoch: 1,
      seed: step + 100,
      source_digest: `digest-g-${strategy.name}-${step}`,
      wall_time_sec: 100 + step * 5,
      diff_lines: 5 + step,
    });
    searchRuns.push(newRun);

    trace.push({
      step,
      guidance: summarizeGuidance(guidance),
      next_params: { ...nextParams },
      value,
      running_best: bestSoFar.value,
    });
  }

  return {
    strategy: strategy.name,
    budget,
    evaluations: trace.filter(t => t.value !== null).length,
    trace,
    best_value: bestSoFar.value,
    best_params: bestSoFar.params,
  };
}

function summarizeGuidance(guidance) {
  return {
    stagnation_count: guidance.stagnation_count,
    pareto_frontier_size: guidance.pareto_frontier.length,
    dead_branches_count: guidance.dead_branches.length,
    recent_sibling_attempts_count: guidance.recent_sibling_attempts.length,
    eval_peeks_warning: guidance.eval_peeks_warning !== null,
    duplicate_digest_warning: guidance.duplicate_digest_warning !== null,
  };
}

// ---------------------------------------------------------------------------
// Guidance comparison on matched history
//
// Both strategies compute guidance on the SAME pre-built synthetic history.
// This directly compares what each strategy flags without any search loop.
// ---------------------------------------------------------------------------

function compareGuidanceOnMatchedHistory(seed) {
  const { study, runs, evalPeeks } = buildSyntheticStudy(seed);
  const context = buildStrategyContext(study, runs, evalPeeks, 1);

  const defaultGuidance = defaultSearchStrategy.computeGuidance(context);
  const nullGuidance = nullSearchStrategy.computeGuidance(context);

  return {
    description: 'Guidance computed by each strategy on the identical synthetic history',
    history: {
      total_runs: runs.length,
      completed_runs: runs.filter(r => r.status === 'completed').length,
      epochs: [...new Set(runs.map(r => r.protocol_epoch ?? 1))],
    },
    default: {
      stagnation_count: defaultGuidance.stagnation_count,
      pareto_frontier: defaultGuidance.pareto_frontier,
      dead_branches: defaultGuidance.dead_branches,
      recent_sibling_attempts: defaultGuidance.recent_sibling_attempts,
      eval_peeks_warning: defaultGuidance.eval_peeks_warning,
      duplicate_digest_warning: defaultGuidance.duplicate_digest_warning,
    },
    disabled: {
      stagnation_count: nullGuidance.stagnation_count,
      pareto_frontier: nullGuidance.pareto_frontier,
      dead_branches: nullGuidance.dead_branches,
      recent_sibling_attempts: nullGuidance.recent_sibling_attempts,
      eval_peeks_warning: nullGuidance.eval_peeks_warning,
      duplicate_digest_warning: nullGuidance.duplicate_digest_warning,
    },
  };
}

// ---------------------------------------------------------------------------
// Main benchmark runner
// ---------------------------------------------------------------------------

function runBenchmark(options = {}) {
  const seed = options.seed ?? 42;
  const budget = options.budget ?? 10;

  const guidanceComparison = compareGuidanceOnMatchedHistory(seed);
  const defaultResult = runGuidedSearch(defaultSearchStrategy, seed, budget);
  const nullResult = runGuidedSearch(nullSearchStrategy, seed, budget);
  const baselineResult = runGridSearchBaseline(budget);

  return {
    benchmark: 'r7-strategies',
    version: 1,
    description:
      'Offline comparison of search guidance strategies (default vs disabled) and a conventional grid-search baseline on a matched deterministic synthetic study history.',
    limitations: [
      'Synthetic deterministic metric function; no real model training or evaluation occurs.',
      'No claims of ML quality gains; this measures guidance computation and candidate-selection behavior only.',
      'Single fixed seed and budget; not statistically powered for generalizable conclusions.',
      'Candidate selection is a simple deterministic rule, not an ML model or learned policy.',
      'The synthetic history is hand-constructed to exercise strategy code paths; it does not reflect real training dynamics.',
    ],
    config: {
      seed,
      budget_runs: budget,
      metric: 'val_acc',
      direction: 'maximize',
      parameter_space: PARAMETER_SPACE,
      optimal_params: OPTIMAL_PARAMS,
    },
    guidance_on_matched_history: guidanceComparison,
    guided_search: {
      description:
        'Fixed-budget search from a common root baseline. Each strategy computes guidance; a separate deterministic selector picks candidates. SearchStrategy never selects candidates.',
      default: defaultResult,
      disabled: nullResult,
    },
    conventional_baseline: baselineResult,
    comparison: {
      guidance_differs:
        JSON.stringify(guidanceComparison.default) !== JSON.stringify(guidanceComparison.disabled),
      default_best_value: defaultResult.best_value,
      disabled_best_value: nullResult.best_value,
      baseline_best_value: baselineResult.best_value,
      optimal_value: syntheticMetric(OPTIMAL_PARAMS),
      notes:
        'All approaches use the same synthetic metric, seed, and budget. Differences in best_value reflect search trajectory only, not ML quality.',
    },
  };
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--seed' && i + 1 < argv.length) {
      options.seed = parseInt(argv[++i], 10);
    } else if (arg === '--budget' && i + 1 < argv.length) {
      options.budget = parseInt(argv[++i], 10);
    } else if (arg === '--json') {
      options.compact = true;
    } else if (arg === '--help') {
      options.help = true;
    }
  }
  return options;
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;

if (isMain) {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.error('Usage: node benchmarks/r7-strategies.mjs [--seed N] [--budget N] [--json]');
    process.exit(0);
  }
  const result = runBenchmark(options);
  if (options.compact) {
    process.stdout.write(JSON.stringify(result) + '\n');
  } else {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  }
}

export {
  runBenchmark,
  buildSyntheticStudy,
  buildStrategyContext,
  syntheticMetric,
  runGridSearchBaseline,
  selectNextCandidate,
  runGuidedSearch,
  compareGuidanceOnMatchedHistory,
  PARAMETER_SPACE,
  OPTIMAL_PARAMS,
};
