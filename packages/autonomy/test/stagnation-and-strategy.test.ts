import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  approveAutonomousStudy,
  createAutonomousStudy,
  ingest,
  prepareAutonomousRun,
  runDirectory,
  Store,
} from '@mlstack/engine';
import {
  defaultSearchStrategy,
  nullSearchStrategy,
  resolveSearchStrategy,
  readStudyAttempt,
  runAutoModeStudy,
  type AgentAdapter,
} from '@mlstack/autonomy';

test('resolveSearchStrategy selects default or disabled strategy and rejects unknown names', () => {
  assert.equal(resolveSearchStrategy(undefined), defaultSearchStrategy);
  assert.equal(resolveSearchStrategy('default'), defaultSearchStrategy);
  assert.equal(resolveSearchStrategy('none'), nullSearchStrategy);
  assert.equal(resolveSearchStrategy('disabled'), nullSearchStrategy);
  assert.throws(() => resolveSearchStrategy('bogus'), /Unknown search strategy/);
});

test('runAutoModeStudy stops cleanly with stagnation_limit_reached before starting another model turn', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-stagnation-'));
  const grantDir = mkdtempSync(join(tmpdir(), 'mlstack-stagnation-grants-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(grantDir, { recursive: true, force: true });
  });

  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(root, 'train.mjs'), 'console.log("ok");\n');
  writeFileSync(join(root, 'eval.mjs'), 'console.log("eval");\n');
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });

  const store = new Store(root);
  t.after(() => store.close());

  const study = createAutonomousStudy(store, {
    title: 'Stagnation guard',
    hypothesis: 'Test early stopping on stagnation',
    command_template: [process.execPath, 'train.mjs'],
    metric: 'val_loss',
    direction: 'minimize',
    protocol: { dataset: 'synth', split: 'val', evaluation: 'loss' },
    mutable_paths: ['train.mjs'],
    immutable_paths: ['eval.mjs'],
    max_runs: 10,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 3600,
    max_concurrent_runs: 1,
    sandbox: { mode: 'off' },
  });
  approveAutonomousStudy(store, study.id);

  // Seed baseline (val_loss=0.5) plus 2 non-improving completed runs (0.6, 0.7) -> stagnation_count = 2
  const completeWithLoss = (name: string, seed: number, loss: number) => {
    const run = prepareAutonomousRun(store, study.id, { name, seed });
    const dir = runDirectory(store, run.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'metrics.jsonl'), JSON.stringify({ name: 'val_loss', value: loss, step: 1 }) + '\n');
    run.status = 'completed';
    store.put('runs', run);
    ingest(store, run.id);
    return run;
  };

  completeWithLoss('baseline', 1, 0.5);
  completeWithLoss('reg-1', 2, 0.6);
  completeWithLoss('reg-2', 3, 0.7);

  let modelCalls = 0;
  const spyAdapter: AgentAdapter = {
    name: 'spy-stagnation',
    async runTurn() {
      modelCalls += 1;
      return { summary: 'should not run', status: 'completed', transcriptRef: null };
    },
  };

  const result = await runAutoModeStudy(store, study.id, spyAdapter, {
    maxTurns: 5,
    maxStagnation: 2,
    autoDispatchProposals: false,
  });

  assert.equal(result.stopped_reason, 'stagnation_limit_reached');
  assert.equal(result.turns_executed, 0);
  assert.equal(modelCalls, 0);
  assert.equal(result.final_packet.search_guidance.stagnation_count, 2);

  const prior = readStudyAttempt(store, study.id)!;
  await assert.rejects(runAutoModeStudy(store, study.id, spyAdapter, {
    expectedPriorAttemptId: null, maxTurns: 1,
  }), /attempt changed/);
  assert.deepEqual(readStudyAttempt(store, study.id), prior);
  assert.equal(modelCalls, 0);

  // H2 + M6: Disabling search guidance must NOT disable maxStagnation early-stop,
  // while computeStudySearchGuidance honors nullSearchStrategy for displayed guidance.
  const disabledResult = await runAutoModeStudy(store, study.id, spyAdapter, {
    maxTurns: 5,
    searchStrategy: nullSearchStrategy,
    expectedPriorAttemptId: prior.attempt_id,
    maxStagnation: 2,
    autoDispatchProposals: false,
  });
  assert.equal(disabledResult.stopped_reason, 'stagnation_limit_reached');
  assert.equal(disabledResult.turns_executed, 0);
  assert.equal(modelCalls, 0);
  assert.equal(disabledResult.final_packet.search_guidance.stagnation_count, 0);
  assert.deepEqual(disabledResult.final_packet.search_guidance.pareto_frontier, []);
});
