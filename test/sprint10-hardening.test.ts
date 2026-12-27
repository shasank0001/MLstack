import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateCheckpointRef, validateSpec } from '@mlstack/contracts';
import {
  Store,
  approveAutonomousStudy,
  approveStudyUnlock,
  createAutonomousStudy,
  evaluatePromotionGate,
  evaluateStudyReadiness,
  findPromotableCandidates,
  launch,
  metricsJsonlPath,
  prepareAutonomousRun,
  proposeStudyUnlock,
  readLiveMetrics,
  metricPoints,
  runDirectory,
  saveCheckpoint,
  steerStudy,
  verifyCheckpointRef,
} from '@mlstack/engine';
import {
  buildDecisionReport,
  runAutoModeStudy,
  type AgentAdapter,
} from '@mlstack/autonomy';
import { settled } from './fixtures.js';
import { runMlctl } from '@mlstack/cli';
import { evaluateAcpPermission } from '../integrations/agents/antigravity/index.js';

function initGit(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['config', 'user.name', 'Hardening Test'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['config', 'user.email', 'hardening@local'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
}

test('Sprint 10.1 P0: ACP permissions block symlink traversal, destination bypasses, title-precedence attacks, fetch, and allow_always', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s101-acp-perm-'));
  try {
    writeFileSync(join(dir, 'eval.py'), '# locked\n');
    writeFileSync(join(dir, 'train.py'), '# mutable\n');
    mkdirSync(join(dir, 'models'), { recursive: true });
    symlinkSync(join(dir, 'eval.py'), join(dir, 'models', 'sneaky_link.py'));

    const actPerms = {
      mode: 'act' as const,
      mutable_paths: ['train.py', 'models/'],
      immutable_paths: ['eval.py'],
      allow_execution: true,
    };
    const discussPerms = { ...actPerms, mode: 'discuss' as const, allow_execution: false };
    const planPerms = { ...actPerms, mode: 'plan' as const, immutable_paths: ['eval.py', 'plan.md'], allow_execution: false };

    // Symlink inside mutable_paths pointing to immutable eval.py -> DENIED
    const symRes = evaluateAcpPermission(
      { toolCall: { kind: 'edit', locations: [{ path: 'models/sneaky_link.py' }] } },
      actPerms,
      dir,
    );
    assert.equal(symRes.allowed, false);
    assert.match(symRes.reason, /Symlink/);

    // Rename/move with destination=eval.py -> DENIED
    const moveRes = evaluateAcpPermission(
      { toolCall: { kind: 'move', locations: [{ path: 'train.py' }], rawInput: { destination: 'eval.py' } } },
      actPerms,
      dir,
    );
    assert.equal(moveRes.allowed, false);
    assert.match(moveRes.reason, /immutable_paths/);

    // Title-precedence attack: execute tool titled "List files via bash" -> DENIED in discuss
    const titleAttack = evaluateAcpPermission(
      { toolCall: { kind: 'execute', title: 'List files via bash' } },
      discussPerms,
      dir,
    );
    assert.equal(titleAttack.allowed, false);

    // Fetch tool in discuss mode -> DENIED
    const fetchAttack = evaluateAcpPermission(
      { toolCall: { kind: 'fetch', title: 'Fetch remote URL' } },
      discussPerms,
      dir,
    );
    assert.equal(fetchAttack.allowed, false);

    // Plan mode cannot override immutable_paths on plan.md
    const planImmutable = evaluateAcpPermission(
      { toolCall: { kind: 'edit', locations: [{ path: 'plan.md' }] } },
      planPerms,
      dir,
    );
    assert.equal(planImmutable.allowed, false);
    assert.match(planImmutable.reason, /immutable_paths/);

    // Persistent allow_always-only option -> DENIED fail-closed
    const alwaysOnly = evaluateAcpPermission(
      {
        toolCall: { kind: 'edit', locations: [{ path: 'train.py' }] },
        options: [
          { optionId: 'allow_always', kind: 'allow_always' },
          { optionId: 'reject_once', kind: 'reject_once' },
        ],
      },
      actPerms,
      dir,
    );
    assert.equal(alwaysOnly.allowed, false);
    assert.equal(alwaysOnly.optionId, 'reject_once');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sprint 10.1 P0/P1: checkpoint containment, run_id traversal, ReDoS/capture regex validation, and live regex metrics', () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-s101-ckpt-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("val_loss=0.42");\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    initGit(root);

    // 1. validateCheckpointRef rejects path traversal in run_id
    assert.throws(
      () =>
        validateCheckpointRef({
          run_id: '../..',
          step: 1,
          path: 'checkpoints/fake.pt',
          sha256: 'a'.repeat(64),
        }),
      /safe identifier/,
    );

    // 2. validateSpec rejects ReDoS nested quantifiers and capture-less metrics_regex
    assert.throws(
      () =>
        validateSpec({
          name: 'redos',
          command: ['node', 'train.mjs'],
          metric: 'val_loss',
          direction: 'minimize',
          protocol: { dataset: 'd', split: 'val', evaluation: 'mse' },
          timeout_seconds: 10,
          metrics_regex: { val_loss: '(a+)+([0-9.]+)' },
        }),
      /ReDoS/,
    );
    assert.throws(
      () =>
        validateSpec({
          name: 'nocap',
          command: ['node', 'train.mjs'],
          metric: 'val_loss',
          direction: 'minimize',
          protocol: { dataset: 'd', split: 'val', evaluation: 'mse' },
          timeout_seconds: 10,
          metrics_regex: { val_loss: 'val_loss=[0-9.]+' },
        }),
      /capturing group/,
    );

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Checkpoint Hardening',
        hypothesis: 'Enforce containment and live regex',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'd', split: 'val', evaluation: 'mse' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 3,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 90,
        sandbox: { mode: 'off' },
      });
      approveAutonomousStudy(store, study.id);
      const run = prepareAutonomousRun(store, study.id, {
        name: 'regex-live-run',
        metrics_regex: { val_loss: 'val_loss=([0-9.]+)' },
      });

      // 3. saveCheckpoint rejects external paths outside project root
      assert.throws(() => saveCheckpoint(store, run.id, 1, '/etc/hosts'), /escapes project root/);

      // 4. saveCheckpoint writes owner-only 0o400 and verifies cleanly
      const rawCkpt = join(runDirectory(store, run.id), 'checkpoints', 'raw.pt');
      mkdirSync(join(runDirectory(store, run.id), 'checkpoints'), { recursive: true });
      writeFileSync(rawCkpt, 'weights-v1');
      const ref = saveCheckpoint(store, run.id, 1, rawCkpt);
      assert.equal(verifyCheckpointRef(store, ref), 'verified');
      assert.equal(statSync(join(root, ref.path)).mode & 0o777, 0o400);

      // verifyCheckpointRef rejects traversal run_id even if constructed directly
      assert.equal(
        verifyCheckpointRef(store, { ...ref, run_id: '../..' }),
        'changed',
      );

      // 5. readLiveMetrics falls back to metrics_regex even when overridePath === metricsJsonlPath
      writeFileSync(join(runDirectory(store, run.id), 'stdout.log'), 'step=1 val_loss=0.42\n');
      const live = readLiveMetrics(store, run, metricsJsonlPath(store, run));
      assert.equal(live.length, 1);
      assert.equal(live[0]?.value, 0.42);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Sprint 10.1 P0/P1: Auto Mode isolated turn worktree preserves main, retains steering on failure, and stops cleanly on idle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-s101-automode-'));
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = '';

  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    const origCode = `import { writeFileSync } from 'node:fs';
const VAL = 0.50;
writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({
  schema_version: 1,
  metrics: [{ name: 'val_acc', value: VAL, step: 1 }],
}));
`;
    writeFileSync(join(root, 'train.mjs'), origCode);
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    initGit(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Isolated Turn Worktree Study',
        hypothesis: 'Edits in scratch turn worktree propagate to candidate without dirtying main',
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'd', split: 'val', evaluation: 'acc' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 4,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
        max_concurrent_runs: 2,
        sandbox: { mode: 'off' },
      });
      approveAutonomousStudy(store, study.id);
      steerStudy(store, study.id, 'Set VAL to 0.95');

      // 1. Failed turn must NOT consume steering notes
      const failingAdapter: AgentAdapter = {
        name: 'failing-agent',
        async runTurn() {
          return { summary: 'transient error', status: 'failed', transcriptRef: null };
        },
      };
      const failRes = await runAutoModeStudy(store, study.id, failingAdapter, { maxTurns: 1 });
      assert.equal(failRes.stopped_reason, 'adapter_stopped');
      assert.equal(store.study(study.id).steering_notes?.[0]?.consumed_at, null);

      // 2. Adapter edits train.mjs directly inside req.worktreeDir (isolated scratch worktree)
      let observedWorktreeDir = '';
      const editingAdapter: AgentAdapter = {
        name: 'direct-edit-agent',
        async runTurn(req) {
          observedWorktreeDir = req.worktreeDir;
          writeFileSync(
            join(req.worktreeDir, 'train.mjs'),
            origCode.replace('const VAL = 0.50;', 'const VAL = 0.95;'),
          );
          return {
            summary: 'Updated VAL=0.95 inside isolated turn worktree',
            proposedRuns: [{ name: 'cand-edited', seed: 7 }],
            status: 'proposed',
            transcriptRef: null,
          };
        },
      };
      const editRes = await runAutoModeStudy(store, study.id, editingAdapter, {
        maxTurns: 1,
        pollIntervalMs: 40,
        waitForDrain: true,
      });
      assert.notEqual(observedWorktreeDir, root);
      assert.equal(editRes.dispatched_runs.length, 1);
      const candId = editRes.dispatched_runs[0]!.run_id;
      assert.equal(store.run(candId).status, 'completed');
      assert.equal(store.run(candId).summary_metrics?.primary_final, 0.95);
      // Main checkout must remain 100% untouched!
      assert.equal(readFileSync(join(root, 'train.mjs'), 'utf8'), origCode);
      // Steering note is now consumed
      assert.ok(store.study(study.id).steering_notes?.[0]?.consumed_at);

      // A shared patch-capture failure rejects every proposal before clearing the batch.
      const patchRejections: Array<{ name: string; error: string }> = [];
      const brokenPatchAdapter: AgentAdapter = {
        name: 'broken-patch-agent',
        async runTurn(req) {
          rmSync(req.worktreeDir, { recursive: true, force: true });
          return {
            summary: 'Shared patch capture fails',
            proposedRuns: [{ name: 'patch-a', seed: 8 }, { name: 'patch-b', seed: 9 }],
            status: 'proposed',
            transcriptRef: null,
          };
        },
      };
      const runsBeforePatchFailure = store.runsForStudy(study.id).length;
      const patchFailureRes = await runAutoModeStudy(store, study.id, brokenPatchAdapter, {
        maxTurns: 1,
        waitForDrain: false,
        onEvent: ev => {
          if (ev.type === 'proposal_rejected') patchRejections.push({ name: ev.name, error: ev.error });
        },
      });
      assert.equal(patchFailureRes.dispatched_runs.length, 0);
      assert.equal(store.runsForStudy(study.id).length, runsBeforePatchFailure);
      assert.deepEqual(patchRejections.map(rejection => rejection.name), ['patch-a', 'patch-b']);
      assert.ok(patchRejections.every(rejection => rejection.error.length > 0));

      // 3. Idle adapter returning 0 proposals with 0 active runs stops immediately (no spin loop)
      let idleCalls = 0;
      const idleAdapter: AgentAdapter = {
        name: 'idle-agent',
        async runTurn() {
          idleCalls += 1;
          return { summary: 'nothing to propose', status: 'idle', transcriptRef: null };
        },
      };
      const idleRes = await runAutoModeStudy(store, study.id, idleAdapter, { maxTurns: 10 });
      assert.equal(idleRes.stopped_reason, 'idle');
      assert.equal(idleCalls, 1);
    } finally {
      store.close();
    }
  } finally {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Sprint 10.1 P1: readiness & decision report after approve-unlock, eval exclusion from promotion, and mlctl checkpoint save', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-s101-unlock-'));
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = '';

  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(
      join(root, 'train.mjs'),
      `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.MLSTACK_CHECKPOINT_DIR + '/w.pt', 'v1');
writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({
  schema_version: 1,
  metrics: [{ name: 'val_acc', value: 0.80, step: 1 }],
}));
`,
    );
    writeFileSync(
      join(root, 'eval.mjs'),
      `import { writeFileSync } from 'node:fs';
writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({
  schema_version: 1,
  metrics: [{ name: 'val_acc', value: 0.99, step: 1 }],
}));
`,
    );
    initGit(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Unlock Readiness & Eval Exclusion',
        hypothesis: 'Verify readiness after unlock and exclude eval jobs from promotion',
        command_template: [process.execPath, 'train.mjs'],
        eval_command_template: [process.execPath, 'eval.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'd', split: 'val', evaluation: 'acc' },
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 5,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
        sandbox: { mode: 'off' },
      });
      approveAutonomousStudy(store, study.id);

      // Run a baseline + save checkpoint via `mlctl checkpoint save` + run standalone eval (higher score 0.99)
      const baseRun = prepareAutonomousRun(store, study.id, { name: 'base-e1', seed: 1 });
      launch(store, baseRun.id);
      const baseResult = await settled(store, baseRun.id, 8000);
      assert.equal(baseResult.status, 'completed');
      assert.equal(baseResult.ingestion, 'complete');
      const ckptRes = await runMlctl([
        'checkpoint', 'save', baseRun.id,
        '--step', '1',
        '--file', join(runDirectory(store, baseRun.id), 'checkpoints', 'w.pt'),
        '--project', root,
      ]);
      assert.equal(ckptRes.code, 0);
      const ckptRef = (ckptRes.output as { checkpoint: { run_id: string; step: number; path: string; sha256: string } }).checkpoint;

      const evalRun = prepareAutonomousRun(store, study.id, {
        name: 'standalone-eval-high',
        parent_run_id: baseRun.id,
        job_kind: 'eval',
        checkpoint_ref: ckptRef,
      });
      launch(store, evalRun.id);
      const evalResult = await settled(store, evalRun.id, 8000);
      assert.equal(evalResult.status, 'completed');
      assert.equal(evalResult.ingestion, 'complete');
      assert.ok(metricPoints(store, evalResult).some(p => p.name === 'val_acc' && p.value === 0.99));

      // Standalone eval run MUST be excluded from promotion gate and promotable candidates
      const gate = evaluatePromotionGate(store, study.id, [evalRun.id]);
      assert.equal(gate.eligible, false);
      assert.match(gate.reasons.join('; '), /job_kind=eval/);
      assert.equal(findPromotableCandidates(store, study.id).some(c => c.run_ids.includes(evalRun.id)), false);

      // Unlock immutable_paths (eval.mjs) -> epoch bumps to 2, store.root untouched, study.base_ref updated
      const patchFile = join(root, 'unlock.patch');
      writeFileSync(
        patchFile,
        `--- a/eval.mjs
+++ b/eval.mjs
@@ -1,5 +1,6 @@
+// unlocked v2
 import { writeFileSync } from 'node:fs';
 writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({
   schema_version: 1,
   metrics: [{ name: 'val_acc', value: 0.99, step: 1 }],
 }));
`,
      );
      proposeStudyUnlock(store, study.id, 'unlock.patch', 'Fix eval metric');
      approveStudyUnlock(store, study.id);

      // After unlock, path_boundaries must PASS (hashes study.base_ref, not store.root)
      const readinessAfterUnlock = evaluateStudyReadiness(store, study.id);
      assert.equal(readinessAfterUnlock.checks.find(c => c.id === 'path_boundaries')?.status, 'pass');
      assert.equal(readinessAfterUnlock.approved, true);
      // Decision report must NOT leak cross-epoch delta from epoch 1
      const decisionAfterUnlock = buildDecisionReport(store, study.id);
      assert.equal(decisionAfterUnlock.baseline_run, null);
      assert.equal(decisionAfterUnlock.recommended_run, null);
    } finally {
      store.close();
    }
  } finally {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
