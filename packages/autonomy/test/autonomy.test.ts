import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  approveAutonomousStudy,
  createAutonomousStudy,
  evaluatePromotionGate,
  evaluateStudyReadiness,
  finalPrimaryMetric,
  getRegisteredPromotionEvaluator,
  ingest,
  launch,
  prepareAutonomousRun,
  proposeStudyUnlock,
  reconcile,
  registerPromotionComparator,
  registerPromotionEvaluator,
  runDirectory,
  saveCheckpoint,
  Store,
} from '@mlstack/engine';
import {
  buildStudyStatePacket,
  compareRunsStatistical,
  defaultCheckpointEvalHandler,
  defaultSearchStrategy,
  evaluateStudyPromotionGate,
  formatUnlockReviewPrompt,
  nullSearchStrategy,
  runAutoModeStudy,
  runAutonomousStudyWithAdapter,
  type AgentAdapter,
  type AgentTurnRequest,
  type SearchStrategy,
} from '@mlstack/autonomy';

function initGitRepo(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack Test'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

test('runAutonomousStudyWithAdapter runs full context-resetting loop with deterministic mock AgentAdapter', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-autonomy-loop-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(
      join(root, 'train.mjs'),
      [
        "import { writeFileSync } from 'node:fs';",
        'const lr = 0.01;',
        "const valAcc = lr === 0.05 ? 0.91 : 0.74;",
        "writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'val_acc', value: valAcc, step: 1 }) + '\\n');",
      ].join('\n') + '\n',
    );
    writeFileSync(join(root, 'eval.mjs'), '// immutable eval\n');
    mkdirSync(join(root, 'research'), { recursive: true });
    writeFileSync(join(root, 'research', 'summary.md'), '# Research Summary\nStarting baseline.\n');
    initGitRepo(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Mock Adapter Study',
        hypothesis: 'Higher LR improves val_acc',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 2,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
      });

      // Before approval, loop stops immediately without calling adapter.
      let calledBeforeApproval = false;
      const gatedAdapter: AgentAdapter = {
        name: 'mock-gated',
        async runTurn() {
          calledBeforeApproval = true;
          return { summary: 'should not run', status: 'idle', transcriptRef: null };
        },
      };
      const gatedRes = await runAutonomousStudyWithAdapter(store, study.id, gatedAdapter);
      assert.equal(calledBeforeApproval, false);
      assert.equal(gatedRes.iterations_executed, 0);
      assert.equal(gatedRes.stopped_reason, 'needs_approval');

      approveAutonomousStudy(store, study.id);

      const seenRequests: AgentTurnRequest[] = [];
      let turnIndex = 0;
      const mockAdapter: AgentAdapter = {
        name: 'deterministic-mock-agent',
        async runTurn(request) {
          seenRequests.push(request);
          turnIndex += 1;
          const isSecond = turnIndex === 2;
          const proposedRunSpec = {
            name: isSecond ? 'cand-lr-005' : 'baseline',
            ...(isSecond && request.statePacket.best_run ? { parent_run_id: request.statePacket.best_run.id } : {}),
            metric: 'val_acc',
            direction: 'maximize' as const,
            protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
            seed: turnIndex,
          };
          const run = prepareAutonomousRun(store, study.id, proposedRunSpec);
          if (isSecond && run.worktree_path) {
            const wtTrain = join(resolve(root, run.worktree_path), 'train.mjs');
            writeFileSync(wtTrain, readFileSync(wtTrain, 'utf8').replace('const lr = 0.01;', 'const lr = 0.05;'));
          }
          launch(store, run.id);
          return {
            summary: isSecond ? 'Tested lr=0.05' : 'Established baseline lr=0.01',
            proposedRunSpec,
            status: 'proposed',
            transcriptRef: `mock://turn/${turnIndex}`,
          };
        },
      };

      const result = await runAutonomousStudyWithAdapter(store, study.id, mockAdapter, {
        maxIterations: 5,
        waitForActiveRuns: async activeRunIds => {
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            reconcile(store);
            const stillRunning = activeRunIds.some(id => {
              const r = store.run(id);
              return r.status === 'active' || (r.ingestion === 'pending' && !['proposed', 'approved', 'unknown'].includes(r.status));
            });
            if (!stillRunning) return;
            await new Promise(res => setTimeout(res, 100));
          }
          throw new Error(`Timed out waiting for ${activeRunIds.join(', ')}`);
        },
      });

      assert.equal(result.adapter_name, 'deterministic-mock-agent');
      assert.equal(result.iterations_executed, 2);
      assert.equal(result.stopped_reason, 'budget_exhausted');
      assert.equal(result.turns.length, 2);
      assert.equal(result.turns[0]!.transcriptRef, 'mock://turn/1');
      assert.equal(result.turns[1]!.transcriptRef, 'mock://turn/2');
      assert.equal(result.turns[1]!.proposedRunSpec?.name, 'cand-lr-005');

      // Verify fresh state packet & permissions contract on each turn
      assert.equal(seenRequests.length, 2);
      assert.equal(seenRequests[0]!.worktreeDir, root);
      assert.deepEqual(seenRequests[0]!.permissions, {
        mode: 'act',
        mutable_paths: ['train.mjs'],
        immutable_paths: ['eval.mjs'],
        allow_execution: false,
      });
      for (const request of seenRequests) {
        assert.equal(request.prompt, request.statePacket.prompt);
        assert.match(request.prompt, /mlstack-proposal/);
        assert.doesNotMatch(request.prompt, /mlctl run (launch|propose)/);
      }
      assert.equal(seenRequests[0]!.timeout, 30);
      assert.equal(seenRequests[0]!.statePacket.iteration, 1);
      assert.equal(seenRequests[1]!.statePacket.iteration, 2);
      assert.equal(seenRequests[1]!.statePacket.best_run?.value, 0.74);

      assert.equal(result.final_packet.next_action, 'budget_exhausted');
      assert.equal(result.final_packet.best_run?.name, 'cand-lr-005');
      assert.equal(result.final_packet.best_run?.value, 0.91);
      // A2: budget_summary reconciles best_run and unpromoted candidates without silently promoting
      assert.ok(result.final_packet.budget_summary);
      assert.equal(result.final_packet.budget_summary.best_run?.name, 'cand-lr-005');
      assert.equal(result.final_packet.budget_summary.root_run_id, null);
      assert.ok(result.final_packet.budget_summary.recommended_next_command.startsWith('mlctl '));
      assert.match(result.final_packet.prompt, /BUDGET SUMMARY:/);
      assert.equal(store.study(study.id).root_run_id, null);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('pluggable SearchStrategy isolates A1 dead-branch heuristics and supports disabling or custom strategies', () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-autonomy-strategy-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("train");\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    initGitRepo(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Strategy Isolation',
        hypothesis: 'Isolate search heuristics',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_loss',
        direction: 'minimize',
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 10,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 300,
      });
      approveAutonomousStudy(store, study.id);

      const finishRun = (name: string, valLoss: number, parentId?: string) => {
        const run = prepareAutonomousRun(store, study.id, {
          name,
          ...(parentId ? { parent_run_id: parentId } : {}),
          metric: 'val_loss',
          direction: 'minimize',
          protocol: { dataset: 'synth', split: 'val', evaluation: 'loss' },
        });
        const dir = runDirectory(store, run.id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'metrics.jsonl'), JSON.stringify({ name: 'val_loss', value: valLoss, step: 1 }) + '\n');
        run.status = 'completed';
        store.put('runs', run);
        ingest(store, run.id);
        return store.run(run.id);
      };

      const base = finishRun('base', 2.0);
      // Mixed-success lineage (A1): 2 regressed children + 1 improved child under base -> NOT a dead branch
      const reg1 = finishRun('regressed-1', 2.3, base.id);
      finishRun('regressed-2', 2.5, base.id);
      const improved = finishRun('improved-1', 1.6, base.id);
      // True dead branch: 2 regressed children, 0 improved children, not an ancestor of best_run
      finishRun('dead-child-1', 2.4, reg1.id);
      finishRun('dead-child-2', 2.6, reg1.id);

      const defaultPacket = buildStudyStatePacket(store, study.id, { searchStrategy: defaultSearchStrategy });
      assert.equal(defaultPacket.search_guidance.dead_branches.length, 1);
      assert.equal(defaultPacket.search_guidance.dead_branches[0]!.parent_run_id, reg1.id);
      assert.equal(defaultPacket.search_guidance.dead_branches[0]!.failed_or_regressed_children, 2);
      assert.match(defaultPacket.prompt, /Dead branches \(avoid repeating\):/);

      const disabledPacket = buildStudyStatePacket(store, study.id, { searchStrategy: nullSearchStrategy });
      assert.deepEqual(disabledPacket.search_guidance.dead_branches, []);
      assert.deepEqual(disabledPacket.search_guidance.pareto_frontier, []);
      assert.equal(disabledPacket.search_guidance.stagnation_count, 0);
      assert.doesNotMatch(disabledPacket.prompt, /Dead branches/);
      // Core execution/evaluation state remains identical regardless of strategy
      assert.equal(disabledPacket.best_run?.id, improved.id);
      assert.equal(disabledPacket.next_action, defaultPacket.next_action);

      const customStrategy: SearchStrategy = {
        name: 'custom-noop-warning',
        computeGuidance: () => ({
          stagnation_count: 0,
          pareto_frontier: [],
          dead_branches: [],
          recent_sibling_attempts: [],
          eval_peeks_warning: 'Custom strategy warning',
          duplicate_digest_warning: null,
        }),
      };
      const customPacket = buildStudyStatePacket(store, study.id, { searchStrategy: customStrategy });
      assert.equal(customPacket.search_guidance.eval_peeks_warning, 'Custom strategy warning');
      assert.match(customPacket.prompt, /EVAL PEEK WARNING: Custom strategy warning/);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('runAutonomousStudyWithAdapter halts cleanly on adapter pause and unlock proposals', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-autonomy-pause-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("train");\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    initGitRepo(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Pause & Unlock',
        hypothesis: 'Verify clean stops',
        command_template: [process.execPath, 'train.mjs'],
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 5,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
      });
      approveAutonomousStudy(store, study.id);

      const pauseAdapter: AgentAdapter = {
        name: 'pausing-mock',
        async runTurn() {
          return { summary: 'Waiting for user steer', status: 'paused', transcriptRef: 'mock://pause/1' };
        },
      };
      const pausedRes = await runAutonomousStudyWithAdapter(store, study.id, pauseAdapter);
      assert.equal(pausedRes.iterations_executed, 1);
      assert.equal(pausedRes.stopped_reason, 'adapter_stopped');
      assert.equal(pausedRes.turns[0]!.status, 'paused');

      // Unlock proposal pauses study and formats review prompt
      const patchFile = join(root, 'unlock.patch');
      writeFileSync(patchFile, 'diff --git a/eval.mjs b/eval.mjs\n+ // fix\n');
      proposeStudyUnlock(store, study.id, patchFile, 'Fix metric bug', 'mock-agent');
      const reviewPrompt = formatUnlockReviewPrompt(store, store.study(study.id));
      assert.match(reviewPrompt, /Protocol epoch bump: 1 -> 2/);
      assert.match(reviewPrompt, /Fix metric bug/);

      const unlockRes = await runAutonomousStudyWithAdapter(store, study.id, pauseAdapter);
      assert.equal(unlockRes.iterations_executed, 0);
      assert.equal(unlockRes.stopped_reason, 'paused_awaiting_unlock');
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('runAutonomousStudyWithAdapter derives safe permissions from mode and rejects contradictory combinations', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-autonomy-perms-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("train");\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    initGitRepo(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Permissions Guard',
        hypothesis: 'Enforce mode-derived permissions',
        command_template: [process.execPath, 'train.mjs'],
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 5,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
      });
      approveAutonomousStudy(store, study.id);

      const captured: AgentTurnRequest[] = [];
      const inspectAdapter: AgentAdapter = {
        name: 'inspect-perms',
        async runTurn(req) {
          captured.push(req);
          return { summary: 'done', status: 'paused', transcriptRef: null };
        },
      };

      // discuss mode defaults allow_execution=false and clears mutable_paths
      await runAutonomousStudyWithAdapter(store, study.id, inspectAdapter, { permissions: { mode: 'discuss' } });
      assert.equal(captured.at(-1)!.permissions.mode, 'discuss');
      assert.equal(captured.at(-1)!.permissions.allow_execution, false);
      assert.deepEqual(captured.at(-1)!.permissions.mutable_paths, []);

      // plan mode defaults allow_execution=false
      await runAutonomousStudyWithAdapter(store, study.id, inspectAdapter, { permissions: { mode: 'plan' } });
      assert.equal(captured.at(-1)!.permissions.mode, 'plan');
      assert.equal(captured.at(-1)!.permissions.allow_execution, false);

      await assert.rejects(
        runAutonomousStudyWithAdapter(store, study.id, inspectAdapter, {
          permissions: { mode: 'act', allow_execution: true },
        }),
        /allow_execution=true is forbidden in act mode/,
      );

      // Contradictory combinations fail closed
      await assert.rejects(
        runAutonomousStudyWithAdapter(store, study.id, inspectAdapter, {
          permissions: { mode: 'discuss', allow_execution: true },
        }),
        /allow_execution=true is forbidden in discuss mode/,
      );
      await assert.rejects(
        runAutonomousStudyWithAdapter(store, study.id, inspectAdapter, {
          permissions: { mode: 'plan', allow_execution: true },
        }),
        /allow_execution=true is forbidden in plan mode/,
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('evaluatePromotionGate delegates to canonical @mlstack/evaluate evaluator with parity against Engine fallback', () => {
  assert.equal(getRegisteredPromotionEvaluator(), evaluateStudyPromotionGate);

  const root = mkdtempSync(join(tmpdir(), 'mlstack-promo-parity-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("train");\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    initGitRepo(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Promotion Parity',
        hypothesis: 'Evaluate and Engine fallback match',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 30,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 300,
        promote_after_seeds: 5,
        promote_require_ci: true,
      });
      approveAutonomousStudy(store, study.id);

      const finish = (name: string, seed: number, digest: string, val: number, step = 1) => {
        const run = prepareAutonomousRun(store, study.id, {
          name,
          metric: 'val_acc',
          direction: 'maximize',
          protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
          seed,
        });
        run.provenance = { ...run.provenance!, source_digest: digest };
        run.status = 'completed';
        store.put('runs', run);
        const dir = runDirectory(store, run.id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'metrics.jsonl'), JSON.stringify({ name: 'val_acc', value: val, step }) + '\n');
        ingest(store, run.id);
        return run.id;
      };

      const bases = [0.60, 0.61, 0.59, 0.62, 0.60].map((v, i) => finish(`b-${i + 1}`, i + 1, 'd-base', v, 100));
      const winners = [0.80, 0.82, 0.79, 0.81, 0.80].map((v, i) => finish(`w-${i + 1}`, i + 1, 'd-win', v, 100));
      const noisy = [0.62, 0.58, 0.64, 0.57, 0.65].map((v, i) => finish(`n-${i + 1}`, i + 1, 'd-noisy', v, 100));
      const unpaired = [0.85, 0.86, 0.84, 0.87, 0.85].map((v, i) => finish(`u-${i + 1}`, i + 51, 'd-unpaired', v, 100));
      const mismatchedBudget = [0.88, 0.89, 0.87, 0.90, 0.88].map((v, i) => finish(`m-${i + 1}`, i + 1, 'd-budget', v, 600));

      const evalWinner = evaluatePromotionGate(store, study.id, winners, bases);
      const evalNoisy = evaluatePromotionGate(store, study.id, noisy, bases);
      const evalUnpaired = evaluatePromotionGate(store, study.id, unpaired, bases);
      const evalNoBase = evaluatePromotionGate(store, study.id, winners, []);
      const evalBudgetAgent = evaluatePromotionGate(store, study.id, mismatchedBudget, bases);
      const evalBudgetAuto = evaluatePromotionGate(store, study.id, mismatchedBudget, bases, undefined, { strictAuto: true });
      assert.equal(evalWinner.eligible, true);
      assert.equal(evalWinner.readiness, 'ready_with_warnings');
      assert.ok(evalWinner.warning_codes.includes('low_n_exact_p_floor'));
      assert.equal(evalNoisy.eligible, false);
      assert.equal(evalUnpaired.eligible, false);
      assert.equal(evalNoBase.eligible, false);
      assert.equal(evalBudgetAgent.eligible, true);
      assert.ok(evalBudgetAgent.warning_codes.includes('budget_mismatch'));
      assert.equal(evalBudgetAuto.eligible, false);

      // Verify exact parity with standalone Engine fallback + compareRunsStatistical
      registerPromotionEvaluator(null);
      try {
        const fallbackWinner = evaluatePromotionGate(store, study.id, winners, bases, compareRunsStatistical);
        const fallbackNoisy = evaluatePromotionGate(store, study.id, noisy, bases, compareRunsStatistical);
        const fallbackUnpaired = evaluatePromotionGate(store, study.id, unpaired, bases, compareRunsStatistical);
        const fallbackNoBase = evaluatePromotionGate(store, study.id, winners, [], compareRunsStatistical);
        const fallbackBudgetAgent = evaluatePromotionGate(store, study.id, mismatchedBudget, bases, compareRunsStatistical);
        const fallbackBudgetAuto = evaluatePromotionGate(store, study.id, mismatchedBudget, bases, compareRunsStatistical, { strictAuto: true });
        assert.deepEqual(evalWinner, fallbackWinner);
        assert.deepEqual(evalNoisy, fallbackNoisy);
        assert.deepEqual(evalUnpaired, fallbackUnpaired);
        assert.deepEqual(evalNoBase, fallbackNoBase);
        assert.deepEqual(evalBudgetAgent, fallbackBudgetAgent);
        assert.deepEqual(evalBudgetAuto, fallbackBudgetAuto);

        // N3: Exercise standalone Engine defaultPromotionComparison (no injected statistical comparator)
        registerPromotionComparator(null);
        try {
          const defaultStandalone = evaluatePromotionGate(store, study.id, winners, bases);
          assert.equal(defaultStandalone.eligible, false);
          assert.ok(defaultStandalone.reasons.some(r => /Bootstrap 95% CI unavailable/i.test(r)));
        } finally {
          registerPromotionComparator(compareRunsStatistical);
        }
      } finally {
        registerPromotionEvaluator(evaluateStudyPromotionGate);
      }
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('C1: max_concurrent_runs validates integer >= 1 and reflects active GPU/CPU slot capacity', () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-autonomy-c1-'));
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("ok");\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    initGitRepo(root);

    const store = new Store(root);
    try {
      const baseInput = {
        title: 'Concurrency Study',
        hypothesis: 'Validate max_concurrent_runs',
        command_template: [process.execPath, 'train.mjs'],
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 4,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
      };
      assert.throws(() => createAutonomousStudy(store, { ...baseInput, max_concurrent_runs: 0 }), /max_concurrent_runs must be an integer >= 1/);
      assert.throws(() => createAutonomousStudy(store, { ...baseInput, max_concurrent_runs: -2 }), /max_concurrent_runs must be an integer >= 1/);
      assert.throws(() => createAutonomousStudy(store, { ...baseInput, max_concurrent_runs: 1.5 }), /max_concurrent_runs must be an integer >= 1/);

      process.env.MLSTACK_GPU_IDS = '0,1';
      const sDefault = createAutonomousStudy(store, baseInput);
      const pDefault = buildStudyStatePacket(store, sDefault.id);
      assert.equal(pDefault.locks_and_budget?.max_concurrent_runs, 1);
      assert.equal(pDefault.locks_and_budget?.effective_max_concurrent_runs, 1);
      assert.equal(pDefault.locks_and_budget?.concurrency_note, undefined);

      // Configured 4 on a 2-GPU host -> clamped to 2 with explicit note
      const sMulti = createAutonomousStudy(store, { ...baseInput, max_concurrent_runs: 4 });
      const pMulti = buildStudyStatePacket(store, sMulti.id);
      assert.equal(pMulti.locks_and_budget?.max_concurrent_runs, 4);
      assert.equal(pMulti.locks_and_budget?.effective_max_concurrent_runs, 2);
      assert.match(pMulti.locks_and_budget?.concurrency_note ?? '', /effective_max_concurrent_runs=2/);
      assert.match(pMulti.prompt, /Concurrency note:/);

      // CPU-only host -> allows up to configured max_concurrent_runs CPU slots
      process.env.MLSTACK_GPU_IDS = '';
      const pCpu = buildStudyStatePacket(store, sMulti.id);
      assert.equal(pCpu.locks_and_budget?.effective_max_concurrent_runs, 4);
      assert.equal(pCpu.locks_and_budget?.concurrency_note, undefined);
    } finally {
      store.close();
    }
  } finally {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('checkpoint eval recovery launches an existing allocation at the run cap without exceeding the wall cap', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-autonomy-ckpt-resume-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\nresults/\n');
    writeFileSync(
      join(root, 'train.mjs'),
      [
        "import { writeFileSync, mkdirSync } from 'node:fs';",
        "import { dirname } from 'node:path';",
        'const out = process.env.MLSTACK_METRICS_PATH;',
        'mkdirSync(dirname(out), { recursive: true });',
        "writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_loss', step: 1, value: 0.42 }] }));",
      ].join('\n') + '\n',
    );
    writeFileSync(join(root, 'eval.mjs'), '// immutable eval\n');
    initGitRepo(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Checkpoint Resume Study',
        hypothesis: 'Prepared unlaunched eval run resumes across restart',
        command_template: [process.execPath, 'train.mjs'],
        eval_command_template: [process.execPath, 'train.mjs'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'loss' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        allowed_output_paths: ['results'],
        max_runs: 2,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 150,
      });
      approveAutonomousStudy(store, study.id);

      const trainRun = prepareAutonomousRun(store, study.id, {
        name: 'train-parent',
        command: [process.execPath, 'train.mjs'],
        eval_command: [process.execPath, 'train.mjs'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'loss' },
        timeout_seconds: 30,
        metrics_file: 'results/train.json',
        artifacts: [],
        source_files: ['train.mjs'],
        seed: 1,
      });
      launch(store, trainRun.id);
      const trainDeadline = Date.now() + 10_000;
      while (Date.now() < trainDeadline && store.run(trainRun.id).status === 'active') {
        await new Promise(r => setTimeout(r, 60));
      }
      assert.equal(store.run(trainRun.id).status, 'completed');
      // A study-managed baseline still counts against the run budget.
      const studyWithBaseline = store.study(study.id);
      studyWithBaseline.root_run_id = trainRun.id;
      store.put('studies', studyWithBaseline);

      const ckptSrc = join(root, '.mlstack', 'tmp-model.ckpt');
      writeFileSync(ckptSrc, 'weights-v1');
      const unallocated = saveCheckpoint(store, trainRun.id, 1, ckptSrc);
      const ckpt = saveCheckpoint(store, trainRun.id, 2, ckptSrc);

      // Simulate crash AFTER prepareAutonomousRun persisted the approved eval run, BEFORE launch().
      const evalSpec = defaultCheckpointEvalHandler(ckpt, store, study.id)!;
      const preparedEval = prepareAutonomousRun(store, study.id, {
        ...evalSpec,
        name: evalSpec.name ?? `eval-${ckpt.run_id}-step-${ckpt.step}`,
        parent_run_id: ckpt.run_id,
        job_kind: 'eval',
        checkpoint_ref: ckpt,
      });
      assert.equal(store.jobFor(preparedEval.id), undefined);
      assert.equal(store.run(preparedEval.id).status, 'approved');
      store.putAutoModeCheckpointState({
        study_id: study.id,
        wakeup_cursor_seq: store.latestEventSeq(),
        pending_checkpoints: [unallocated, ckpt],
        dispatched_keys: [],
        updated_at: new Date().toISOString(),
      });
      assert.equal(evaluateStudyReadiness(store, study.id).can_start_auto_mode, true);

      const idleAdapter: AgentAdapter = {
        name: 'checkpoint-recovery-mock',
        async runTurn() {
          assert.fail('the closed run budget must prevent agent turns');
        },
      };
      const options = {
        maxTurns: 1,
        pollIntervalMs: 40,
        onCheckpointSaved() {
          assert.fail('the closed run budget must prevent new checkpoint allocations');
        },
      };

      const completedJob = store.jobFor(trainRun.id)!;
      store.putJob({ ...completedJob, started_at: '2026-01-01T00:00:00Z', finished_at: '2026-01-01T00:02:30Z' });
      assert.equal(evaluateStudyReadiness(store, study.id).can_start_auto_mode, false);
      const blocked = await runAutoModeStudy(store, study.id, idleAdapter, options);
      assert.deepEqual(blocked.checkpoint_evals_dispatched, []);
      assert.equal(store.jobFor(preparedEval.id), undefined);
      assert.deepEqual(store.getAutoModeCheckpointState(study.id)?.pending_checkpoints, [unallocated, ckpt]);
      store.putJob(completedJob);

      const res1 = await runAutoModeStudy(store, study.id, idleAdapter, options);
      assert.equal(res1.checkpoint_evals_dispatched.length, 1);
      assert.equal(res1.checkpoint_evals_dispatched[0]!.run_id, preparedEval.id);
      assert.ok(store.jobFor(preparedEval.id), 'prepared eval run must now have a job');
      assert.equal(store.run(preparedEval.id).status, 'completed');

      const evalRunsAfter1 = store.runsForStudy(study.id).filter(r => r.spec.job_kind === 'eval');
      assert.equal(evalRunsAfter1.length, 1, 'must reuse prepared eval run without duplicating it');
      assert.deepEqual(store.getAutoModeCheckpointState(study.id)?.pending_checkpoints, [unallocated]);
      assert.equal(evaluateStudyReadiness(store, study.id).can_start_auto_mode, false);

      // Second restart must NOT re-dispatch the already launched checkpoint eval.
      const res2 = await runAutoModeStudy(store, study.id, idleAdapter, options);
      assert.equal(res2.checkpoint_evals_dispatched.length, 0);
      assert.equal(store.runsForStudy(study.id).filter(r => r.spec.job_kind === 'eval').length, 1);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('initial checkpoint recovery pages past >500 checkpoint_saved events without truncating older checkpoints', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-autonomy-ckpt-pages-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\nresults/\n');
    writeFileSync(
      join(root, 'train.mjs'),
      [
        "import { writeFileSync, mkdirSync } from 'node:fs';",
        "import { dirname } from 'node:path';",
        'const out = process.env.MLSTACK_METRICS_PATH;',
        'mkdirSync(dirname(out), { recursive: true });',
        "writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_loss', step: 1, value: 0.33 }] }));",
      ].join('\n') + '\n',
    );
    writeFileSync(join(root, 'eval.mjs'), '// immutable eval\n');
    initGitRepo(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Checkpoint Backlog Pagination Study',
        hypothesis: 'Older checkpoint beyond 500 events is still recovered on first scan',
        command_template: [process.execPath, 'train.mjs'],
        eval_command_template: [process.execPath, 'train.mjs'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'loss' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        allowed_output_paths: ['results'],
        max_runs: 5,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 150,
      });
      approveAutonomousStudy(store, study.id);

      const trainRun = prepareAutonomousRun(store, study.id, {
        name: 'train-early',
        command: [process.execPath, 'train.mjs'],
        eval_command: [process.execPath, 'train.mjs'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'loss' },
        timeout_seconds: 30,
        metrics_file: 'results/train.json',
        artifacts: [],
        source_files: ['train.mjs'],
        seed: 1,
      });
      launch(store, trainRun.id);
      const trainDeadline = Date.now() + 10_000;
      while (Date.now() < trainDeadline && store.run(trainRun.id).status === 'active') {
        await new Promise(r => setTimeout(r, 60));
      }
      assert.equal(store.run(trainRun.id).status, 'completed');

      const ckptSrc = join(root, '.mlstack', 'early.ckpt');
      writeFileSync(ckptSrc, 'weights-early');
      const earlyCkpt = saveCheckpoint(store, trainRun.id, 1, ckptSrc);

      // Push the study's checkpoint event >500 checkpoint_saved events behind MAX(seq).
      store.transaction(() => {
        for (let i = 0; i < 520; i += 1) {
          store.event('checkpoint_saved', `other-run-${i}`, {
            run_id: `other-run-${i}`,
            step: 1,
            path: `.mlstack/runs/other-run-${i}/checkpoints/step-1.ckpt`,
            sha256: '0'.repeat(64),
          });
        }
      });
      const seqBeforeStart = store.latestEventSeq();
      assert.equal(store.getAutoModeCheckpointState(study.id), null);

      const idleAdapter: AgentAdapter = {
        name: 'idle-mock',
        async runTurn() {
          return { summary: 'done', status: 'idle', transcriptRef: null };
        },
      };

      const res = await runAutoModeStudy(store, study.id, idleAdapter, {
        maxTurns: 1,
        pollIntervalMs: 40,
        onCheckpointSaved: defaultCheckpointEvalHandler,
      });
      assert.equal(res.checkpoint_evals_dispatched.length, 1);
      assert.equal(res.checkpoint_evals_dispatched[0]!.checkpoint.sha256, earlyCkpt.sha256);
      assert.ok(store.getAutoModeCheckpointState(study.id)!.wakeup_cursor_seq >= seqBeforeStart);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('runAutoModeStudy links relative symlink_caches into isolated turn worktrees and still fails closed on tamper', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-autonomy-symlink-'));
  const savedCwd = process.cwd();
  try {
    mkdirSync(join(root, 'datasets'), { recursive: true });
    writeFileSync(join(root, 'datasets', 'data.json'), JSON.stringify({ value: 0.42 }));
    writeFileSync(join(root, '.gitignore'), 'datasets/\n.mlstack/\n');
    writeFileSync(
      join(root, 'train.mjs'),
      `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const data = JSON.parse(readFileSync('datasets/data.json', 'utf8'));
const boost = 0.0;
const out = process.env.MLSTACK_METRICS_PATH;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: data.value + boost, step: 1 }] }));
`,
    );
    writeFileSync(join(root, 'eval.mjs'), 'export const LOCKED = 1;\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@mlstack.local'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });

    // Run from a different cwd than store.root to ensure relative symlink_caches resolve against store.root.
    process.chdir(tmpdir());
    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Symlink Cache Turn Worktree',
        hypothesis: 'Relative symlink_caches stay accessible inside isolated turn worktrees',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'ds-v1', split: 'val', evaluation: 'acc' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        symlink_caches: { datasets: 'datasets' },
        max_runs: 3,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
        sandbox: { mode: 'off' },
        sinks: [],
      });
      approveAutonomousStudy(store, study.id);

      let turnNum = 0;
      const events: string[] = [];
      const adapter: AgentAdapter = {
        name: 'symlink-test-agent',
        async runTurn(req) {
          turnNum += 1;
          const dsPath = join(req.worktreeDir, 'datasets');
          assert.ok(lstatSync(dsPath).isSymbolicLink(), 'scratch worktree must link symlink_caches');
          assert.equal(realpathSync(dsPath), realpathSync(join(root, 'datasets')));
          if (turnNum === 1) {
            const orig = readFileSync(join(req.worktreeDir, 'train.mjs'), 'utf8');
            writeFileSync(join(req.worktreeDir, 'train.mjs'), orig.replace('const boost = 0.0;', 'const boost = 0.25;'));
            return {
              summary: 'edited train.mjs with datasets symlink intact',
              status: 'proposed',
              proposedRuns: [{ name: 'cand-symlink-ok', seed: 1 }],
              transcriptRef: null,
            };
          }
          // Turn 2 deliberately removes the datasets symlink — must be rejected fail-closed.
          unlinkSync(dsPath);
          return {
            summary: 'removed symlink cache',
            status: 'proposed',
            proposedRuns: [{ name: 'cand-symlink-removed', seed: 2 }],
            transcriptRef: null,
          };
        },
      };

      const res = await runAutoModeStudy(store, study.id, adapter, {
        maxTurns: 2,
        pollIntervalMs: 40,
        onEvent(ev) {
          if (ev.type === 'proposal_rejected') events.push(ev.error);
        },
      });
      assert.equal(res.dispatched_runs.length, 1);
      assert.equal(store.run(res.dispatched_runs[0]!.run_id).status, 'completed');
      assert.equal(finalPrimaryMetric(store, store.run(res.dispatched_runs[0]!.run_id)), 0.42 + 0.25);
      assert.equal(events.length, 1);
      assert.match(events[0]!, /Symlink cache was removed/);
    } finally {
      store.close();
    }
  } finally {
    process.chdir(savedCwd);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('buildStudyStatePacket Pareto frontier prevents untimed runs from dominating timed runs', () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-autonomy-pareto-untimed-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("train");\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    initGitRepo(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Untimed Pareto Regression',
        hypothesis: 'Untimed higher-scoring run must not knock timed run off Pareto frontier',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 10,
        max_wall_time_sec: 60,
        max_total_wall_time_sec: 300,
      });
      approveAutonomousStudy(store, study.id);

      const recordCompleted = (name: string, valAcc: number, wallSec: number | null) => {
        const run = prepareAutonomousRun(store, study.id, {
          name,
          metric: 'val_acc',
          direction: 'maximize',
          protocol: { dataset: 'synth', split: 'val', evaluation: 'acc' },
        });
        const dir = runDirectory(store, run.id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'metrics.jsonl'), JSON.stringify({ name: 'val_acc', value: valAcc, step: 1 }) + '\n');
        run.status = 'completed';
        store.put('runs', run);
        ingest(store, run.id);
        const saved = store.run(run.id);
        if (wallSec !== null) {
          saved.summary_metrics = {
            primary_final: valAcc,
            primary_best: valAcc,
            wall_time_sec: wallSec,
          };
          store.put('runs', saved);
        }
        return store.run(run.id);
      };

      const timedFast = recordCompleted('timed-fast', 0.80, 10);
      const timedDominated = recordCompleted('timed-slow-worse', 0.70, 25);
      const untimedBest = recordCompleted('untimed-best', 0.95, null);

      const packet = buildStudyStatePacket(store, study.id, { searchStrategy: defaultSearchStrategy });
      const frontierIds = new Set(packet.search_guidance.pareto_frontier.map(p => p.run_id));
      assert.equal(frontierIds.has(timedFast.id), true, 'timed run must not be dominated by untimed run');
      assert.equal(frontierIds.has(untimedBest.id), true, 'best untimed run remains non-dominated');
      assert.equal(frontierIds.has(timedDominated.id), false, 'slower worse timed run is still dominated');

      // Under compute_at_quality, Pareto frontier labels elapsed seconds as wall_time_sec (not the quality metric).
      const liveStudy = store.study(study.id);
      liveStudy.config!.objective = { kind: 'compute_at_quality', threshold: 0.75 };
      store.put('studies', liveStudy);
      const computePacket = buildStudyStatePacket(store, study.id, { searchStrategy: defaultSearchStrategy });
      assert.equal(computePacket.search_guidance.pareto_frontier.length, 1);
      assert.equal(computePacket.search_guidance.pareto_frontier[0]?.run_id, timedFast.id);
      assert.equal(computePacket.search_guidance.pareto_frontier[0]?.metric, 'wall_time_sec');
      assert.equal(computePacket.search_guidance.pareto_frontier[0]?.value, 10);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
