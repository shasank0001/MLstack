import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  approveAutonomousStudy,
  createAutonomousStudy,
  finalPrimaryMetric,
  ingest,
  launch,
  prepareAutonomousRun,
  previewExperimentProposal,
  runDirectory,
  Store,
} from '@mlstack/engine';
import {
  runAutoModeStudy,
  type AgentAdapter,
  type AutoModeEvent,
  type ProposedRunSpecInput,
} from '@mlstack/autonomy';
import {
  R0_BASELINE_CONFIG_JSON,
  R0_BASELINE_TRAIN_SOURCE,
  R0_BERU_COMMAND_TEMPLATE,
  R0_BERU_SEARCH_CASES,
  R0_FRESH_CASES,
  R0_IMMUTABLE_EVAL_SOURCE,
  R0_INTENTIONAL_CONFIRMATION_CASES,
  type R0ExperimentFixtureCase,
} from './r0-fixtures.js';

function initGitRepo(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r1@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R1'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

function createR1Project(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r1-intent-'));
  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(root, 'train.mjs'), R0_BASELINE_TRAIN_SOURCE);
  writeFileSync(join(root, 'config.json'), R0_BASELINE_CONFIG_JSON);
  writeFileSync(join(root, 'eval.mjs'), R0_IMMUTABLE_EVAL_SOURCE);
  initGitRepo(root);
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 }),
  };
}

function applyPatches(dir: string, fx: R0ExperimentFixtureCase): void {
  if (!fx.actual_patches) return;
  for (const patch of fx.actual_patches) {
    const abs = join(dir, patch.file);
    const before = readFileSync(abs, 'utf8');
    assert.ok(before.includes(patch.search), `Missing patch search string in ${patch.file} for ${fx.id}`);
    writeFileSync(abs, before.replace(patch.search, patch.replace));
  }
}

function resetDirToHead(dir: string): void {
  execFileSync('git', ['checkout', '--', '.'], { cwd: dir, stdio: 'ignore' });
}

test('R1 Exit Gate: classifies all 11 Beru search cases, intentional confirmations, and fresh unseen cases with 100% precision', () => {
  const { root, cleanup } = createR1Project();
  const prevGpu = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = 'none';
  try {
    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'R1 Beru + Fresh Matrix',
        hypothesis: 'Verify preview classifications across all 11 Beru cases, confirmations, and fresh unseen cases',
        command_template: R0_BERU_COMMAND_TEMPLATE,
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth-cifar100', split: 'val', evaluation: 'top1' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs', 'config.json'],
        max_runs: 30,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 900,
        sandbox: { mode: 'off' },
        proposal_enforcement: 'enforce',
      });
      approveAutonomousStudy(store, study.id);

      // Seed completed baseline at seed 101 (matching Beru baseline-s101).
      const baseline = prepareAutonomousRun(store, study.id, {
        name: 'baseline-s101',
        purpose: 'baseline',
        seed: 101,
      });
      const baseDir = runDirectory(store, baseline.id);
      mkdirSync(baseDir, { recursive: true });
      writeFileSync(join(baseDir, 'metrics.jsonl'), JSON.stringify({ name: 'val_acc', value: 0.72, step: 1 }) + '\n');
      baseline.status = 'completed';
      store.put('runs', baseline);
      ingest(store, baseline.id);
      const updatedStudy = store.study(study.id);
      updatedStudy.root_run_id = baseline.id;
      store.put('studies', updatedStudy);

      // Seed completed wide2x-s1 winner branch so non-root parent & confirmation fixtures can reference it.
      const winnerFx = R0_BERU_SEARCH_CASES.find(c => c.label === 'wide2x-s1')!;
      const winnerRun = prepareAutonomousRun(store, study.id, {
        name: 'wide2x-s1',
        purpose: 'exploration',
        parent_run_id: baseline.id,
        seed: 1,
        annotations: { hypothesis: winnerFx.proposal_fields.hypothesis, diff: winnerFx.proposal_fields.diff },
      });
      applyPatches(join(root, winnerRun.worktree_path!), winnerFx);
      launch(store, winnerRun.id);
      // Wait for winnerRun to finish so its worktree branch has the committed wide2x snapshot!
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && (store.run(winnerRun.id).status === 'active' || store.run(winnerRun.id).ingestion === 'pending')) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
      }
      assert.equal(store.run(winnerRun.id).status, 'completed');
      assert.equal(finalPrimaryMetric(store, store.run(winnerRun.id)), 0.77);

      // 1. Evaluate all 11 Beru search cases!
      let rejectedUnintendedCount = 0;
      let eligibleValidCount = 0;
      for (const fx of R0_BERU_SEARCH_CASES) {
        // Choose clean workspace matching the intended parent checkout (baseline vs wide2x-s1).
        const ws = fx.intended_parent === 'wide2x-s1' ? join(root, winnerRun.worktree_path!) : root;
        const baseDiffRef = fx.intended_parent === 'wide2x-s1' ? winnerRun.worktree_branch! : study.base_ref!;
        const parentId = fx.intended_parent === 'wide2x-s1' ? winnerRun.id : baseline.id;
        // For wide2x-s1 itself, test against a distinct seed (seed 2) or fresh check on root since winnerRun already completed seed 1.
        const rawInput = {
          ...fx.proposal_fields,
          ...(fx.label === 'wide2x-s1' ? { seed: 2 } : {}),
          ...(!('parent' in fx.proposal_fields) ? { parent_run_id: parentId } : {}),
        };

        try {
          applyPatches(ws, fx);
          const preview = previewExperimentProposal(store, study.id, rawInput, {
            workspaceDir: ws,
            baseDiffRef,
          });

          assert.equal(
            preview.eligible,
            fx.expected_outcome.eligible,
            `Beru case ${fx.id} (${fx.label}) eligibility mismatch: errors=${JSON.stringify(preview.errors)}`,
          );

          for (const expectedCode of fx.expected_outcome.expected_issue_codes) {
            assert.ok(
              preview.errors.some(e => e.code === expectedCode),
              `Beru case ${fx.id} missing expected issue code "${expectedCode}", got [${preview.errors.map(e => e.code).join(', ')}]`,
            );
          }
          for (const expectedWarn of fx.expected_outcome.expected_warning_codes ?? []) {
            assert.ok(
              preview.warnings.some(w => w.code === expectedWarn),
              `Beru case ${fx.id} missing expected warning "${expectedWarn}"`,
            );
          }

          if (fx.label === 'preact2x-s501') {
            assert.equal(preview.classification, 'partial_implementation');
            assert.ok(preview.corrections.length > 0);
          }
          if (fx.label === 'wide2x-s1') {
            assert.equal(preview.eligible, true);
            assert.equal(preview.annotations?.hypothesis, fx.proposal_fields.hypothesis);
          }
          if (preview.eligible) eligibleValidCount += 1;
          else rejectedUnintendedCount += 1;
        } finally {
          resetDirToHead(ws);
        }
      }
      assert.equal(eligibleValidCount, 4, 'all 4 valid Beru changes including wide2x-s1 winner remain eligible');
      assert.equal(rejectedUnintendedCount, 7, 'all 6 unchanged recipes + 1 partial width change receive actionable rejections');

      // 2. Intentional unchanged confirmations on wide2x-s1 parent remain ELIGIBLE!
      for (const confirmFx of R0_INTENTIONAL_CONFIRMATION_CASES) {
        const ws = join(root, winnerRun.worktree_path!);
        const preview = previewExperimentProposal(
          store,
          study.id,
          { ...confirmFx.proposal_fields, parent_run_id: winnerRun.id },
          { workspaceDir: ws, baseDiffRef: winnerRun.worktree_branch! },
        );
        assert.equal(preview.eligible, true, `confirmation ${confirmFx.label} must remain eligible`);
        assert.equal(preview.classification, 'intentional_repeat');
      }

      // 3. Fresh unseen cases: config-only change, non-root parent alias, valid negative result, and queued duplicate!
      for (const freshFx of R0_FRESH_CASES) {
        const ws = freshFx.intended_parent === 'wide2x-s1' ? join(root, winnerRun.worktree_path!) : root;
        const baseDiffRef = freshFx.intended_parent === 'wide2x-s1' ? winnerRun.worktree_branch! : study.base_ref!;
        try {
          applyPatches(ws, freshFx);
          const preview = previewExperimentProposal(store, study.id, freshFx.proposal_fields, {
            workspaceDir: ws,
            baseDiffRef,
          });
          assert.equal(preview.eligible, true, `fresh case ${freshFx.id} should pass static preview`);
          if (freshFx.id === 'fresh-01-config-only-change') {
            assert.equal(preview.classification, 'valid_config_change');
            assert.deepEqual(preview.source_changes.changed_config_files, ['config.json']);
            assert.deepEqual(preview.source_changes.changed_code_files, []);
          }
          if (freshFx.id === 'fresh-03-different-non-root-parent') {
            assert.equal(preview.resolved_parent.run_id, winnerRun.id, 'alias "wide2x-s1" must resolve to immutable run ID');
            assert.equal(preview.resolved_parent.resolved_from, 'run_name');
            assert.deepEqual(preview.source_changes.changed_files, ['train.mjs']);
          }
        } finally {
          resetDirToHead(ws);
        }
      }

      // 4. Queued/active duplicate detection!
      const queuedRun = prepareAutonomousRun(store, study.id, {
        name: 'queued-dup-target',
        purpose: 'confirmation',
        parent_run_id: baseline.id,
        seed: 777,
        repeat_reason: 'Queued confirmation run',
      });
      assert.equal(queuedRun.status, 'approved');
      const queuedDupPreview = previewExperimentProposal(
        store,
        study.id,
        {
          name: 'queued-dup-retry',
          purpose: 'confirmation',
          parent_run_id: baseline.id,
          seed: 777,
          repeat_reason: 'Accidental duplicate of queued seed 777',
        },
        { workspaceDir: root, baseDiffRef: study.base_ref! },
      );
      assert.equal(queuedDupPreview.eligible, false);
      assert.ok(queuedDupPreview.errors.some(e => e.code === 'duplicate_of_queued_run'));
      assert.ok(queuedDupPreview.duplicate_matches.some(d => d.run_id === queuedRun.id && d.bucket === 'queued_or_active'));
    } finally {
      store.close();
    }
  } finally {
    if (prevGpu === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpu;
    cleanup();
  }
});

test('R1 runAutoModeStudy in enforce mode branches from resolved non-root parent, rejects broken proposals, and reports excess proposals explicitly without launching them', async () => {
  const { root, cleanup } = createR1Project();
  const prevGpu = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = 'none';
  try {
    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'R1 AutoMode Enforcement & Overflow',
        hypothesis: 'Enforce preview checks, branch from non-root parent, and report excess proposals',
        command_template: R0_BERU_COMMAND_TEMPLATE,
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth-cifar100', split: 'val', evaluation: 'top1' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs', 'config.json'],
        max_runs: 10,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 300,
        max_concurrent_runs: 1,
        sandbox: { mode: 'off' },
        proposal_enforcement: 'enforce',
      });
      approveAutonomousStudy(store, study.id);

      // Seed baseline + wide2x-s1 parent.
      const baseline = prepareAutonomousRun(store, study.id, { name: 'baseline-s101', purpose: 'baseline', seed: 101 });
      launch(store, baseline.id);
      const d1 = Date.now() + 10_000;
      while (Date.now() < d1) {
        const cur = store.run(baseline.id);
        if (cur.status !== 'active' && cur.ingestion !== 'pending' && (cur.capture || cur.capture_error)) break;
        await new Promise(r => setTimeout(r, 40));
      }
      const s = store.study(study.id);
      s.root_run_id = baseline.id;
      store.put('studies', s);

      const winnerFx = R0_BERU_SEARCH_CASES.find(c => c.label === 'wide2x-s1')!;
      const winnerRun = prepareAutonomousRun(store, study.id, {
        name: 'wide2x-s1',
        purpose: 'exploration',
        parent_run_id: baseline.id,
        seed: 1,
      });
      applyPatches(join(root, winnerRun.worktree_path!), winnerFx);
      launch(store, winnerRun.id);
      const d2 = Date.now() + 10_000;
      while (Date.now() < d2) {
        const cur = store.run(winnerRun.id);
        if (cur.status !== 'active' && cur.ingestion !== 'pending' && (cur.capture || cur.capture_error)) break;
        await new Promise(r => setTimeout(r, 40));
      }
      assert.equal(finalPrimaryMetric(store, store.run(winnerRun.id)), 0.77);

      const events: AutoModeEvent[] = [];
      let turn = 0;
      const adapter: AgentAdapter = {
        name: 'r1-test-adapter',
        async runTurn(req) {
          turn += 1;
          if (turn === 1) {
            // Turn 1: return 1 broken proposal (unsupported args + unchanged) -> MUST be rejected, 0 dispatched!
            return {
              summary: 'Tried unsupported args without edits',
              proposedRuns: [
                {
                  name: 'broken-onecycle',
                  seed: 801,
                  args: ['--scheduler', 'onecycle'],
                } as ProposedRunSpecInput,
              ],
              status: 'proposed',
              transcriptRef: null,
            };
          }
          // Turn 2: edit DROPOUT=0.1 and emit 3 proposals (1 accepted + 2 excess) targeting parent alias "wide2x-s1"!
          const trainPath = join(req.worktreeDir, 'train.mjs');
          writeFileSync(
            trainPath,
            readFileSync(trainPath, 'utf8').replace('const DROPOUT = 0.0;', 'const DROPOUT = 0.1;'),
          );
          return {
            summary: 'Proposing dropout on wide2x-s1 plus two excess proposals',
            proposedRuns: [
              {
                name: 'wide2x-dropout01-s903',
                purpose: 'exploration',
                parent: 'wide2x-s1',
                seed: 903,
                hypothesis: 'Dropout on top of wide2x-s1',
              } as ProposedRunSpecInput,
            ],
            excessProposedRuns: [
              { name: 'excess-cand-2', seed: 904 },
              { name: 'excess-cand-3', seed: 905 },
            ],
            status: 'proposed',
            transcriptRef: null,
          };
        },
      };

      // Turn 1 rejects broken proposal -> stops idle with 0 dispatched and actionable proposal_rejected event!
      const res1 = await runAutoModeStudy(store, study.id, adapter, {
        maxTurns: 1,
        pollIntervalMs: 40,
        proposalEnforcement: 'enforce',
        onEvent: ev => events.push(ev),
      });
      assert.equal(res1.dispatched_runs.length, 0);
      const rejectedEv = events.find(e => e.type === 'proposal_rejected');
      assert.ok(rejectedEv && rejectedEv.type === 'proposal_rejected');
      assert.ok(rejectedEv.errors?.some(e => e.code === 'unsupported_execution_field'));
      assert.ok((rejectedEv.corrections?.length ?? 0) > 0);

      // Turn 2 branches from wide2x-s1 (resolved from alias), applies DROPOUT=0.1 patch on top of WIDTH_MULT=2.0,
      // gets 0.72 + 0.05 (wide2x) + 0.015 (dropout) = 0.785, and reports 2 excess proposals explicitly!
      const events2: AutoModeEvent[] = [];
      const res2 = await runAutoModeStudy(store, study.id, adapter, {
        maxTurns: 1,
        pollIntervalMs: 40,
        waitForDrain: true,
        proposalEnforcement: 'enforce',
        onEvent: ev => events2.push(ev),
      });
      assert.equal(res2.dispatched_runs.length, 1);
      const childRunId = res2.dispatched_runs[0]!.run_id;
      const d3 = Date.now() + 10_000;
      while (Date.now() < d3) {
        const cur = store.run(childRunId);
        if (cur.status === 'completed' && cur.ingestion === 'complete' && (cur.capture || cur.capture_error)) break;
        await new Promise(r => setTimeout(r, 40));
      }
      const childRun = store.run(childRunId);
      assert.equal(childRun.parent_run_id, winnerRun.id, 'child must branch from resolved wide2x-s1 parent');
      assert.equal(childRun.status, 'completed');
      assert.equal(finalPrimaryMetric(store, childRun), 0.785, 'child must combine wide2x parent (2.0) + dropout (0.1)');
      assert.equal(childRun.annotations?.hypothesis, 'Dropout on top of wide2x-s1');

      const overflowEv = events2.find(e => e.type === 'proposals_overflow');
      assert.ok(overflowEv && overflowEv.type === 'proposals_overflow');
      assert.deepEqual(overflowEv.accepted_names, ['wide2x-dropout01-s903']);
      assert.deepEqual(overflowEv.excess_names, ['excess-cand-2', 'excess-cand-3']);
      assert.equal(res2.excess_proposals?.length, 2);

      // Turn 3 (P1 #6 regression): patch conflict on diverged non-root parent must leave ZERO orphaned approved runs and zero budget leak!
      const runsBeforeConflict = store.runsForStudy(study.id).length;
      const conflictEvents: AutoModeEvent[] = [];
      const conflictAdapter: AgentAdapter = {
        name: 'r1-conflict-adapter',
        async runTurn(req) {
          // Scratch worktree is based on baseline (WIDTH_MULT=1.0); editing WIDTH_MULT line conflicts with wide2x-s1 (WIDTH_MULT=2.0).
          const trainPath = join(req.worktreeDir, 'train.mjs');
          writeFileSync(
            trainPath,
            readFileSync(trainPath, 'utf8').replace('const WIDTH_MULT = 1.0;', 'const WIDTH_MULT = 3.0;'),
          );
          return {
            summary: 'Conflicting patch against diverged parent wide2x-s1',
            proposedRuns: [
              {
                name: 'wide2x-conflict-s999',
                purpose: 'exploration',
                parent: 'wide2x-s1',
                seed: 999,
              } as ProposedRunSpecInput,
            ],
            status: 'proposed',
            transcriptRef: null,
          };
        },
      };
      const conflictRes = await runAutoModeStudy(store, study.id, conflictAdapter, {
        maxTurns: 1,
        pollIntervalMs: 40,
        proposalEnforcement: 'enforce',
        onEvent: ev => conflictEvents.push(ev),
      });
      assert.equal(conflictRes.dispatched_runs.length, 0);
      assert.equal(store.runsForStudy(study.id).length, runsBeforeConflict, 'patch conflict must not leave an orphaned run or burn max_runs');
      assert.ok(conflictEvents.some(e => e.type === 'proposal_rejected'));
    } finally {
      store.close();
    }
  } finally {
    if (prevGpu === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpu;
    cleanup();
  }
});
