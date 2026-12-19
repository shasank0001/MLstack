import { test } from 'node:test';
import { settled } from './fixtures.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Store,
  approveAutonomousStudy,
  createAutonomousStudy,
  launch,
  prepareAutonomousRun,
  reconcile,
  runDirectory,
  saveCheckpoint,
  steerStudy,
} from '@mlstack/engine';
import {
  runAutoModeStudy,
  type AgentAdapter,
  type AutoModeEvent,
} from '@mlstack/autonomy';
import { runMlctl } from '@mlstack/cli';
import { AntigravityAcpAdapter } from '../integrations/agents/antigravity/index.js';

function initGit(root: string): string {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['config', 'user.name', 'Sprint10 Test'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['config', 'user.email', 'sprint10@local'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}

function writeAcpAutoModeMock(dir: string): string {
  const scriptPath = join(dir, 'mock-acp-automode.mjs');
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

let prompt;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'mock-acp', version: '1.0' } } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_' + process.pid } });
    return;
  }
  if (msg.method === 'session/prompt') {
    prompt = msg;
    send({
      jsonrpc: '2.0', id: 'exec', method: 'session/request_permission',
      params: {
        sessionId: msg.params.sessionId,
        toolCall: { kind: 'execute', title: 'Run command', rawInput: { command: ['unrelated'] } },
        options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
      },
    });
    return;
  }
  if (msg.id === 'exec') {
    if (msg.result?.outcome?.optionId !== 'no') process.exit(1);
    const sid = prompt.params.sessionId;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Dispatching train run on GPU 0.' } } },
    });
    const payload = '\`\`\`mlstack-proposal\\n' + (process.env.TEST_FENCED ?? JSON.stringify([{ name: 'acp-train-gpu0', seed: 101 }])) + '\\n\`\`\`';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: payload } } },
    });
    const result = process.env.TEST_TERMINAL ? JSON.parse(process.env.TEST_TERMINAL) : { stopReason: 'end_turn' };
    send({ jsonrpc: '2.0', id: prompt.id, result });
  }
});
`,
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test('Sprint 10 E2E: Antigravity ACP adapter drives multi-GPU Auto Mode with mid-training standalone checkpoint eval', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-s10-acp-auto-'));
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = '0,1';

  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(
      join(root, 'train.mjs'),
      `import { existsSync, writeFileSync } from 'node:fs';
const ckpt = process.env.MLSTACK_CHECKPOINT_DIR + '/mid.ckpt';
writeFileSync(ckpt, JSON.stringify({ step: 1, score: 0.77 }));
writeFileSync(process.env.MLSTACK_OUTPUT_DIR + '/train_cuda.txt', String(process.env.CUDA_VISIBLE_DEVICES ?? 'none'));
const deadline = Date.now() + 2000;
while (Date.now() < deadline) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
  if (existsSync(process.env.MLSTACK_OUTPUT_DIR + '/release.flag')) break;
}
writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({
  schema_version: 1,
  metrics: [{ name: 'val_acc', value: 0.81, step: 2 }],
}));
`,
    );
    writeFileSync(
      join(root, 'eval.mjs'),
      `import { readFileSync, writeFileSync } from 'node:fs';
const ckptPath = process.env.MLSTACK_CHECKPOINT_PATH || (process.env.MLSTACK_CHECKPOINT_DIR + '/mid.ckpt');
const data = JSON.parse(readFileSync(ckptPath, 'utf8'));
writeFileSync(process.env.MLSTACK_OUTPUT_DIR + '/eval_cuda.txt', String(process.env.CUDA_VISIBLE_DEVICES ?? 'none'));
writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({
  schema_version: 1,
  metrics: [{ name: 'val_acc', value: data.score, step: Number(process.env.MLSTACK_CHECKPOINT_STEP || 1) }],
}));
`,
    );
    initGit(root);

    const acpBinDir = mkdtempSync(join(tmpdir(), 'mlstack-s10-acp-bin-'));
    try {
      const mockAcp = writeAcpAutoModeMock(acpBinDir);
      const adapter = new AntigravityAcpAdapter({
        executablePath: process.execPath,
        args: [mockAcp],
      });

      const store = new Store(root);
      try {
        const study = createAutonomousStudy(store, {
          title: 'Sprint 10 Multi-GPU ACP Auto Study',
          hypothesis: 'Run training on GPU 0 and standalone mid-training eval on GPU 1 via ACP Auto Mode',
          command_template: [process.execPath, 'train.mjs'],
          eval_command_template: [process.execPath, 'eval.mjs'],
          metric: 'val_acc',
          direction: 'maximize',
          protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'acc' },
          immutable_paths: ['eval.mjs'],
          mutable_paths: ['train.mjs'],
          max_runs: 2,
          max_wall_time_sec: 30,
          max_total_wall_time_sec: 120,
          max_concurrent_runs: 2,
          sandbox: { mode: 'off' },
        });
        approveAutonomousStudy(store, study.id);

        await assert.rejects(runAutoModeStudy(store, study.id, adapter, {
          maxTurns: 1, permissions: { mode: 'act', allow_execution: true },
        }), /allow_execution=true is forbidden in act mode/);

        // The fixture streams a valid proposal before the terminal response.
        // Even a simultaneous structured proposal cannot authorize a refused turn.
        const proposal = { proposedRuns: [{ name: 'acp-train-gpu0', seed: 101 }] };
        steerStudy(store, study.id, 'Keep this until successful completion');
        for (const terminal of [
          { ...proposal, stopReason: 'refusal' }, { ...proposal, stopReason: 'max_tokens' },
          { ...proposal, stopReason: 'max_turn_requests' }, { ...proposal, stopReason: 'unknown' },
          { ...proposal, stopReason: 'cancelled' }, proposal, null, { stopReason: 'end_turn', proposedRuns: 'invalid' },
          { stopReason: 'end_turn', proposedRuns: [{}] },
          { stopReason: 'end_turn', proposedRunSpec: { name: 'bad', seed: 'invalid' } },
          'invalid-json', '[{"name":"valid"},null]', '{"runs":[[]]}',
        ]) {
          const fixture = typeof terminal === 'string'
            ? { TEST_FENCED: terminal }
            : { TEST_TERMINAL: JSON.stringify(terminal) };
          const refused = await runAutoModeStudy(store, study.id, new AntigravityAcpAdapter({
            executablePath: process.execPath, args: [mockAcp],
            env: { ...process.env, ...fixture },
          }), { maxTurns: 1 });
          assert.equal(refused.turns.length, 1);
          assert.ok(['failed', 'paused', 'cancelled'].includes(refused.turns[0]!.status));
          assert.equal(refused.turns[0]?.proposedRuns, undefined);
          assert.equal(refused.turns[0]?.proposedRunSpec, undefined);
          assert.deepEqual(refused.dispatched_runs, []);
          assert.equal(store.runsForStudy(study.id).length, 0);
          assert.equal(store.study(study.id).steering_notes?.[0]?.consumed_at, null);
        }

        const events: AutoModeEvent[] = [];
        let savedMidCkpt = false;

        // Background trigger: once the train run writes its raw checkpoint while live, save immutable checkpoint
        const ckptWatcher = setInterval(() => {
          if (savedMidCkpt) return;
          const activeTrain = store.runsForStudy(study.id).find(r => r.status === 'active' && r.spec.name === 'acp-train-gpu0');
          if (!activeTrain) return;
          const rawCkpt = join(runDirectory(store, activeTrain.id), 'checkpoints', 'mid.ckpt');
          if (existsSync(rawCkpt)) {
            savedMidCkpt = true;
            saveCheckpoint(store, activeTrain.id, 1, rawCkpt);
          }
        }, 40);

        try {
          const result = await runAutoModeStudy(store, study.id, adapter, {
            maxTurns: 1,
            pollIntervalMs: 40,
            maxWaitMs: 12_000,
            waitForDrain: true,
            onEvent: ev => {
              events.push(ev);
              if (ev.type === 'checkpoint_eval_dispatched') {
                // Once mid-training eval has been dispatched onto GPU 1, allow training on GPU 0 to finish cleanly
                const trainDir = runDirectory(store, ev.checkpoint.run_id);
                writeFileSync(join(trainDir, 'outputs', 'release.flag'), '1');
              }
            },
            onCheckpointSaved: (ckpt) => ({
              name: `mid-eval-step-${ckpt.step}`,
              parent_run_id: ckpt.run_id,
              job_kind: 'eval',
              checkpoint_ref: ckpt,
              split_digest: 'sha256:val-split-v1',
              split_role: 'validation',
            }),
          });

          assert.equal(result.adapter_name, 'antigravity-acp');
          assert.equal(result.turns_executed, 1);
          assert.ok(store.study(study.id).steering_notes?.[0]?.consumed_at);
          assert.ok(result.turns[0]?.events?.some(ev => ev.type === 'permission' && !ev.allowed));
          assert.equal(result.checkpoint_evals_dispatched.length, 1);
          assert.ok(result.dispatched_runs.length >= 2);

          const trainDispatch = result.dispatched_runs.find(d => d.job_kind !== 'eval');
          const evalDispatch = result.checkpoint_evals_dispatched[0]!;
          assert.ok(trainDispatch);
          assert.deepEqual(trainDispatch.device_ids, ['0']);
          assert.deepEqual(evalDispatch.device_ids, ['1']);

          // Job exit precedes final artifact capture and diagnostics. Keep the fixture until both workers exit.
          await Promise.all([settled(store, trainDispatch.run_id), settled(store, evalDispatch.run_id)]);
          // Verify both runs completed with distinct CUDA_VISIBLE_DEVICES and eval_peeks tracked
          assert.equal(store.run(trainDispatch.run_id).status, 'completed');
          assert.equal(store.run(evalDispatch.run_id).status, 'completed');
          assert.equal(readFileSync(join(runDirectory(store, trainDispatch.run_id), 'outputs', 'train_cuda.txt'), 'utf8'), '0');
          assert.equal(readFileSync(join(runDirectory(store, evalDispatch.run_id), 'outputs', 'eval_cuda.txt'), 'utf8'), '1');
          assert.ok(store.listEvalPeeks().length >= 1);
          assert.ok(events.some(e => e.type === 'checkpoint_eval_dispatched'));
        } finally {
          clearInterval(ckptWatcher);
        }
      } finally {
        store.close();
      }
    } finally {
      rmSync(acpBinDir, { recursive: true, force: true });
    }
  } finally {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Sprint 10 E2E: Pause -> Steer -> Resume, morning-after decision report, and safe branch-only mlctl study apply', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-s10-steer-apply-'));
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = '';

  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    const originalTrainCode = `import { writeFileSync } from 'node:fs';
const LR = 0.01;
const score = LR === 0.05 ? 0.91 : 0.70;
writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({
  schema_version: 1,
  metrics: [{ name: 'val_acc', value: score, step: 1 }],
}));
`;
    writeFileSync(join(root, 'train.mjs'), originalTrainCode);
    writeFileSync(join(root, 'eval.mjs'), '// locked immutable evaluator\n');
    const mainHeadBefore = initGit(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Sprint 10 Pause/Steer/Apply Study',
        hypothesis: 'Tune LR with user steering and apply winning diff safely onto a new branch',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'acc' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 4,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
        max_concurrent_runs: 2,
        sandbox: { mode: 'off' },
      });
      approveAutonomousStudy(store, study.id);

      // Baseline run at LR=0.01 (score=0.70)
      const baseRun = prepareAutonomousRun(store, study.id, { name: 'baseline-lr001', seed: 1 });
      launch(store, baseRun.id);
      const waitBase = Date.now() + 8000;
      while (Date.now() < waitBase) {
        reconcile(store);
        const r = store.run(baseRun.id);
        if (r.status !== 'active' && r.ingestion !== 'pending') break;
        await new Promise(res => setTimeout(res, 40));
      }
      assert.equal(store.run(baseRun.id).status, 'completed');
      await runMlctl(['study', 'adopt-baseline', study.id, '--run', baseRun.id, '--project', root]);

      // 1. Pause study via CLI -> Auto Mode halts cleanly with stopped_reason='paused'
      const pauseRes = await runMlctl(['study', 'pause', study.id, '--reason', 'Wait for user guidance', '--project', root]);
      assert.equal(pauseRes.code, 0);

      let seenSteeringPrompt = '';
      let winningRunId = '';
      const steeringAdapter: AgentAdapter = {
        name: 'mock-steering-agent',
        async runTurn(req) {
          seenSteeringPrompt = req.prompt;
          // Prepare a candidate run, edit mutable train.mjs to LR = 0.05 in its worktree, and launch it
          const cand = prepareAutonomousRun(store, study.id, {
            name: 'steered-lr005',
            parent_run_id: baseRun.id,
            seed: 2,
          });
          winningRunId = cand.id;
          const wtTrain = join(root, cand.worktree_path!, 'train.mjs');
          writeFileSync(wtTrain, originalTrainCode.replace('const LR = 0.01;', 'const LR = 0.05;'));
          launch(store, cand.id);
          return {
            summary: 'Applied user steering (LR=0.05) and launched steered-lr005',
            status: 'completed',
            transcriptRef: null,
          };
        },
      };

      const pausedResult = await runAutoModeStudy(store, study.id, steeringAdapter, {
        maxTurns: 1,
        autoDispatchProposals: false,
      });
      assert.equal(pausedResult.stopped_reason, 'paused');
      assert.equal(pausedResult.turns_executed, 0);

      // 2. Steer + Resume via CLI
      const steerRes = await runMlctl([
        'study',
        'steer',
        study.id,
        '--note',
        'Try LR = 0.05 to improve val_acc',
        '--project',
        root,
      ]);
      assert.equal(steerRes.code, 0);
      await runMlctl(['study', 'resume', study.id, '--project', root]);

      const resumedResult = await runAutoModeStudy(store, study.id, steeringAdapter, {
        maxTurns: 1,
        autoDispatchProposals: false,
        waitForDrain: true,
        pollIntervalMs: 40,
      });
      assert.equal(resumedResult.turns_executed, 1);
      assert.match(seenSteeringPrompt, /## User Steering Guidance/);
      assert.match(seenSteeringPrompt, /Try LR = 0\.05 to improve val_acc/);
      assert.ok(winningRunId);
      assert.equal(store.run(winningRunId).status, 'completed');

      // Steering note must now be marked consumed
      const studyAfterTurn = store.study(study.id);
      assert.ok(studyAfterTurn.steering_notes?.[0]?.consumed_at);

      // 3. Morning-after decision report + reviewable Git patch via CLI
      const decisionRes = await runMlctl(['study', 'decision', study.id, '--project', root]);
      assert.equal(decisionRes.code, 0);
      const decisionOut = decisionRes.output as {
        report: {
          recommended_run: { id: string; value: number; delta_vs_baseline: number } | null;
          review_patch_path: string | null;
          apply_command: string | null;
          markdown: string;
        };
        markdown_path: string;
        patch_path: string | null;
      };
      assert.equal(decisionOut.report.recommended_run?.id, winningRunId);
      assert.equal(decisionOut.report.recommended_run?.value, 0.91);
      assert.equal(decisionOut.report.recommended_run?.delta_vs_baseline, 0.21);
      assert.ok(decisionOut.patch_path && existsSync(join(root, decisionOut.patch_path)));
      assert.ok(existsSync(join(root, decisionOut.markdown_path)));
      assert.equal(decisionOut.report.apply_command, `mlctl study apply ${study.id} --run ${winningRunId} --dialog`);
      assert.match(readFileSync(join(root, decisionOut.patch_path), 'utf8'), /const LR = 0\.05;/);

      // 4. Safe `mlctl study apply`: fails closed without TTY/confirm, rejects protected branch `main`
      await assert.rejects(
        () => runMlctl(['study', 'apply', study.id, '--run', winningRunId, '--project', root]),
        /Human approval requires an interactive terminal/,
      );
      await assert.rejects(
        () =>
          runMlctl(['study', 'apply', study.id, '--run', winningRunId, '--branch', 'main', '--project', root], {
            confirm: async () => true,
          }),
        /Refusing to apply directly onto protected branch/,
      );

      // 5. Approved `mlctl study apply`: creates new branch `mlstack/apply-<run_id>`, leaves `main` untouched
      let confirmPrompt = '';
      const applyRes = await runMlctl(['study', 'apply', study.id, '--run', winningRunId, '--project', root], {
        confirm: async msg => {
          confirmPrompt = msg;
          return true;
        },
      });
      assert.equal(applyRes.code, 0);
      assert.match(confirmPrompt, /main.*untouched/i);
      const applied = applyRes.output as {
        branch: string;
        commit: string;
        main_untouched: boolean;
        modified_files: string[];
        patch_path: string;
      };
      assert.equal(applied.branch, `mlstack/apply-${winningRunId}`);
      assert.equal(applied.main_untouched, true);
      assert.deepEqual(applied.modified_files, ['train.mjs']);
      assert.ok(existsSync(join(root, applied.patch_path)));

      // Verify `main` HEAD and working tree are 100% untouched
      const mainHeadAfter = execFileSync('git', ['rev-parse', 'main'], { cwd: root, encoding: 'utf8' }).trim();
      assert.equal(mainHeadAfter, mainHeadBefore);
      assert.equal(readFileSync(join(root, 'train.mjs'), 'utf8'), originalTrainCode);

      // Verify new branch contains the winning LR=0.05 change
      const appliedTrainContent = execFileSync('git', ['show', `${applied.branch}:train.mjs`], {
        cwd: root,
        encoding: 'utf8',
      });
      assert.match(appliedTrainContent, /const LR = 0\.05;/);
    } finally {
      store.close();
    }
  } finally {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
