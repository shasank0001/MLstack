import './workbench-state.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  adoptBaselineRun,
  approveAutonomousStudy,
  createAutonomousStudy,
  ingest,
  launch,
  prepareAutonomousRun,
  promoteCandidate,
  runDirectory,
  saveCheckpoint,
  Store,
} from '@mlstack/engine';
import {
  buildDecisionReportPreview,
  compareRunsStatistical,
  type AgentAdapter,
  type AgentTurnResult,
} from '@mlstack/autonomy';
import { AutoModeController, createDaemonServer, daemonRuntimeFilePath, readDaemonRuntimeFile } from '@mlstack/daemon';
import { commitGitFixture, settled } from './fixtures.js';

function makeIdleAdapter(): AgentAdapter {
  return {
    name: 'sprint19-idle-adapter',
    async runTurn(): Promise<AgentTurnResult> {
      return {
        summary: 'Idle turn completed',
        status: 'completed',
        transcriptRef: null,
        events: [],
      };
    },
  };
}

test('Sprint 19 P1: durable checkpoint-eval queue recovers across AutoModeController restart without double-dispatch', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s19-ckpt-'));
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = '0,1';
  t.after(() => {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  writeFileSync(join(dir, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(dir, 'eval_gate.mjs'), '// locked immutable gate\n');
  writeFileSync(
    join(dir, 'train.mjs'),
    `import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const out = process.env.MLSTACK_METRICS_PATH;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({
  schema_version: 1,
  metrics: [{ name: 'val_acc', value: 0.72, step: 1 }],
}));
`,
  );
  writeFileSync(
    join(dir, 'eval_ckpt.mjs'),
    `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const ckptPath = process.env.MLSTACK_CHECKPOINT_PATH;
const score = ckptPath ? (readFileSync(ckptPath, 'utf8').includes('ckpt-v1') ? 0.79 : 0.5) : 0.72;
const out = process.env.MLSTACK_METRICS_PATH;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({
  schema_version: 1,
  metrics: [{ name: 'val_acc', value: score, step: 1 }],
}));
`,
  );
  commitGitFixture(dir);

  const store = new Store(dir);
  const study = createAutonomousStudy(store, {
    title: 'Durable Checkpoint Eval Study',
    hypothesis: 'Queued checkpoint eval survives daemon coordinator restart',
    command_template: [process.execPath, 'train.mjs'],
    eval_command_template: [process.execPath, 'eval_ckpt.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'synth', split: 'val', evaluation: 'acc' },
    immutable_paths: ['eval_gate.mjs'],
    mutable_paths: ['train.mjs'],
    max_runs: 6,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 180,
    max_concurrent_runs: 2,
  });
  approveAutonomousStudy(store, study.id);

  const trainRun = prepareAutonomousRun(store, study.id, {
    name: 'train-source',
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'synth', split: 'val', evaluation: 'acc' },
    timeout_seconds: 30,
  });
  launch(store, trainRun.id);
  await settled(store, trainRun.id);
  adoptBaselineRun(store, study.id, trainRun.id);

  const ckptSrc = join(dir, 'step1.ckpt');
  writeFileSync(ckptSrc, 'ckpt-v1-weights\n');
  const ckptRef = saveCheckpoint(store, trainRun.id, 1, ckptSrc);
  const expectedKey = `${ckptRef.run_id}:${ckptRef.step}:${ckptRef.sha256}`;

  // Controller 1: aborts during awaited onCheckpointSaved so the eval is queued but NOT dispatched.
  const controller1 = new AutoModeController();
  let callbackEntered = false;
  controller1.start(dir, study.id, makeIdleAdapter(), {
    maxTurns: 1,
    pollIntervalMs: 30,
    onCheckpointSaved: async () => {
      callbackEntered = true;
      controller1.stop(study.id);
      return {
        name: `eval-${ckptRef.run_id}-step-${ckptRef.step}`,
        parent_run_id: ckptRef.run_id,
        job_kind: 'eval',
        checkpoint_ref: ckptRef,
      };
    },
  });
  const waitDeadline = Date.now() + 8000;
  while (Date.now() < waitDeadline && controller1.getStatus(study.id).loop_active) {
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(callbackEntered, true, 'first controller should observe checkpoint_saved');
  const stateAfterCrash = store.getAutoModeCheckpointState(study.id);
  assert.ok(stateAfterCrash, 'checkpoint state must be persisted in SQLite WAL meta table');
  assert.equal(stateAfterCrash.pending_checkpoints.length, 1, 'aborted checkpoint eval must remain queued');
  assert.equal(stateAfterCrash.dispatched_keys.includes(expectedKey), false);
  assert.equal(store.runsForStudy(study.id).filter(r => r.spec.job_kind === 'eval').length, 0);

  // Controller 2 (simulated daemon restart): uses defaultCheckpointEvalHandler (no custom callback!).
  const controller2 = new AutoModeController();
  controller2.start(dir, study.id, makeIdleAdapter(), {
    maxTurns: 1,
    pollIntervalMs: 30,
  });
  const wait2 = Date.now() + 10_000;
  while (Date.now() < wait2 && controller2.getStatus(study.id).loop_active) {
    await new Promise(r => setTimeout(r, 40));
  }

  const evalRunsAfterRestart = store.runsForStudy(study.id).filter(r => r.spec.job_kind === 'eval');
  assert.equal(evalRunsAfterRestart.length, 1, 'restarted controller must auto-dispatch queued checkpoint eval');
  const evalRun = evalRunsAfterRestart[0]!;
  await settled(store, evalRun.id);
  assert.equal(store.run(evalRun.id).status, 'completed');
  assert.equal(store.run(evalRun.id).summary_metrics?.primary_final, 0.79);

  const stateAfterRestart = store.getAutoModeCheckpointState(study.id);
  assert.ok(stateAfterRestart);
  assert.equal(stateAfterRestart.pending_checkpoints.length, 0);
  assert.equal(stateAfterRestart.dispatched_keys.includes(expectedKey), true);

  // Controller 3 (second restart): must NOT double-dispatch the already-evaluated checkpoint.
  const controller3 = new AutoModeController();
  controller3.start(dir, study.id, makeIdleAdapter(), {
    maxTurns: 1,
    pollIntervalMs: 30,
  });
  const wait3 = Date.now() + 8000;
  while (Date.now() < wait3 && controller3.getStatus(study.id).loop_active) {
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(
    store.runsForStudy(study.id).filter(r => r.spec.job_kind === 'eval').length,
    1,
    'subsequent restart must never double-dispatch an evaluated checkpoint',
  );
  store.close();
});

test('Sprint 19 P1: Morning Decision Report uses group-level stats across unpromoted, promoted, and regressed 5-seed groups', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s19-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  writeFileSync(join(dir, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(dir, 'eval.mjs'), '// locked\n');
  writeFileSync(join(dir, 'train.mjs'), 'export const variant = "base";\n');
  commitGitFixture(dir);

  const store = new Store(dir);
  t.after(() => store.close());

  function seedGroup(
    studyId: string,
    variant: string,
    values: number[],
    baseRef: string,
    parentId?: string,
  ): string[] {
    const ids: string[] = [];
    for (let i = 0; i < values.length; i++) {
      const seed = i + 1;
      const run = prepareAutonomousRun(store, studyId, {
        name: `${variant}-s${seed}`,
        ...(parentId ? { parent_run_id: parentId } : {}),
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'bench', split: 'val', evaluation: 'top1' },
        seed,
        timeout_seconds: 30,
      });
      const wtAbs = resolve(dir, run.worktree_path!);
      writeFileSync(join(wtAbs, 'train.mjs'), `export const variant = "${variant}";\n`);
      execFileSync('git', ['add', 'train.mjs'], { cwd: wtAbs, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', `variant ${variant}`], { cwd: wtAbs, stdio: 'pipe' });
      const updated = store.run(run.id);
      const modified = readFileSync(join(wtAbs, 'train.mjs'), 'utf8');
      assert.ok(modified.includes(variant));
      // Ensure all seeds in the same variant share the exact same valid 64-hex source_digest.
      updated.provenance = {
        ...updated.provenance!,
        source_digest: createHash('sha256').update(variant).digest('hex'),
      };
      updated.status = 'completed';
      store.put('runs', updated);
      const rDir = runDirectory(store, run.id);
      mkdirSync(rDir, { recursive: true });
      writeFileSync(
        join(rDir, 'metrics.json'),
        JSON.stringify({
          schema_version: 1,
          metrics: [{ name: 'val_acc', step: 1, value: values[i]! }],
        }),
      );
      ingest(store, run.id);
      ids.push(run.id);
      assert.ok(baseRef.length > 0);
    }
    return ids;
  }

  const baseVals = [0.70, 0.71, 0.69, 0.72, 0.70]; // mean = 0.704
  const candVals = [0.76, 0.78, 0.80, 0.76, 0.95]; // mean = 0.81 (strongest seed = 0.95!)
  const regVals = [0.85, 0.60, 0.61, 0.62, 0.60];  // mean = 0.656 (1 lucky seed 0.85 > 0.704!)

  // 1. Unpromoted 5-seed candidate group
  const s1 = createAutonomousStudy(store, {
    title: 'Unpromoted Group Parity',
    hypothesis: 'Group-level stats match compareRunsStatistical',
    command_template: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'bench', split: 'val', evaluation: 'top1' },
    immutable_paths: ['eval.mjs'],
    mutable_paths: ['train.mjs'],
    max_runs: 15,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 300,
    promote_after_seeds: 5,
    promote_require_ci: true,
    auto_promote: false,
  });
  approveAutonomousStudy(store, s1.id);
  const baseIds1 = seedGroup(s1.id, 'basea', baseVals, s1.base_ref!);
  promoteCandidate(store, s1.id, baseIds1, undefined, undefined, { allowBaselineEstablishment: true });
  const candIds1 = seedGroup(s1.id, 'canda', candVals, s1.base_ref!, baseIds1[0]);

  const expected1 = compareRunsStatistical(store, baseIds1, candIds1);
  const preview1 = buildDecisionReportPreview(store, s1.id);
  assert.ok(preview1.report.baseline_run);
  assert.ok(preview1.report.recommended_run);
  assert.ok(preview1.report.comparison);
  assert.equal(preview1.report.baseline_run.value, 0.704);
  assert.equal(preview1.report.recommended_run.value, 0.81, 'must report group mean 0.81, NOT single seed 0.95');
  assert.equal(preview1.report.recommended_run.representative_value, 0.95);
  assert.equal(preview1.report.recommended_run.run_ids?.length, 5);
  assert.deepEqual(preview1.report.comparison.bootstrap_ci, expected1.bootstrap_ci);
  assert.equal(preview1.report.comparison.n, 5);
  assert.equal(preview1.report.comparison.paired, true);
  assert.equal(preview1.report.comparison.baseline_mean, expected1.baseline_mean);
  assert.equal(preview1.report.comparison.candidate_mean, expected1.candidate_mean);
  assert.equal(preview1.report.comparison.delta, expected1.delta);
  assert.equal(preview1.report.comparison.probability_of_improvement, expected1.probability_of_improvement);
  assert.equal(preview1.report.comparison.paired_permutation_p_value, expected1.paired_permutation_p_value);
  assert.equal(preview1.report.recommended_run.delta_vs_baseline, Math.round(expected1.delta! * 1e6) / 1e6);
  assert.ok(preview1.report.apply_command);
  assert.match(preview1.report.markdown, /n=5/);
  assert.match(preview1.report.markdown, /P\(improve\)=/);

  // 2. Already-promoted 5-seed candidate group
  const s2 = createAutonomousStudy(store, {
    title: 'Promoted Group Parity',
    hypothesis: 'Promoted multi-seed winner compares against pre-promotion baseline group',
    command_template: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'bench', split: 'val', evaluation: 'top1' },
    immutable_paths: ['eval.mjs'],
    mutable_paths: ['train.mjs'],
    max_runs: 15,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 300,
    promote_after_seeds: 5,
    promote_require_ci: true,
    auto_promote: true,
  });
  approveAutonomousStudy(store, s2.id);
  const baseIds2 = seedGroup(s2.id, 'baseb', baseVals, s2.base_ref!);
  promoteCandidate(store, s2.id, baseIds2, undefined, undefined, { allowBaselineEstablishment: true });
  const candIds2 = seedGroup(s2.id, 'candb', candVals, s2.base_ref!, baseIds2[0]);
  promoteCandidate(store, s2.id, candIds2);

  const expected2 = compareRunsStatistical(store, baseIds2, candIds2);
  const preview2 = buildDecisionReportPreview(store, s2.id);
  assert.ok(preview2.report.baseline_run);
  assert.ok(preview2.report.recommended_run);
  assert.ok(preview2.report.comparison);
  assert.equal(preview2.report.baseline_run.value, 0.704);
  assert.equal(preview2.report.recommended_run.value, 0.81, 'promoted winner must report group mean 0.81, NOT 0.95');
  assert.deepEqual(preview2.report.comparison.bootstrap_ci, expected2.bootstrap_ci);
  assert.equal(preview2.report.comparison.delta, expected2.delta);
  assert.equal(preview2.report.comparison.probability_of_improvement, expected2.probability_of_improvement);
  assert.equal(preview2.report.comparison.paired_permutation_p_value, expected2.paired_permutation_p_value);
  assert.ok(preview2.report.apply_command);

  // 3. Regression guard: 1 lucky seed (0.85 > 0.704) but group mean regression (0.656 < 0.704) -> no apply_command
  const s3 = createAutonomousStudy(store, {
    title: 'Lucky Seed Regression Guard',
    hypothesis: 'Single lucky seed must not mask group-level mean regression',
    command_template: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'bench', split: 'val', evaluation: 'top1' },
    immutable_paths: ['eval.mjs'],
    mutable_paths: ['train.mjs'],
    max_runs: 15,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 300,
    promote_after_seeds: 5,
    promote_require_ci: true,
    auto_promote: false,
  });
  approveAutonomousStudy(store, s3.id);
  const baseIds3 = seedGroup(s3.id, 'basec', baseVals, s3.base_ref!);
  promoteCandidate(store, s3.id, baseIds3, undefined, undefined, { allowBaselineEstablishment: true });
  seedGroup(s3.id, 'candc', regVals, s3.base_ref!, baseIds3[0]);

  const preview3 = buildDecisionReportPreview(store, s3.id);
  assert.ok(preview3.report.recommended_run);
  assert.equal(preview3.report.recommended_run.value, 0.656);
  assert.equal(preview3.report.recommended_run.delta_vs_baseline! < 0, true);
  assert.equal(preview3.report.apply_command, null, 'group-level regression must omit apply_command');
  assert.ok(preview3.report.caveats.some(c => /did not beat baseline/i.test(c)));
  assert.equal(existsSync(join(dir, '.mlstack', 'studies', s3.id)), false, 'preview must remain read-only');
});

test('Sprint 19: mlctl study auto attaches to headless mlstackd, spawns detached daemon, and restricts coordinator token', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-s19-auto-cli-'));
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = '';
  t.after(() => {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  writeFileSync(join(dir, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(dir, 'eval.mjs'), '// locked\n');
  writeFileSync(
    join(dir, 'train.mjs'),
    `import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const out = process.env.MLSTACK_METRICS_PATH;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.75, step: 1 }] }));
`,
  );
  commitGitFixture(dir);

  const store = new Store(dir);
  const study = createAutonomousStudy(store, {
    title: 'Headless Auto CLI Study',
    hypothesis: 'mlctl study auto attaches to and spawns headless mlstackd',
    command_template: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'synth', split: 'val', evaluation: 'acc' },
    immutable_paths: ['eval.mjs'],
    mutable_paths: ['train.mjs'],
    max_runs: 4,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 120,
  });
  approveAutonomousStudy(store, study.id);
  const baseRun = prepareAutonomousRun(store, study.id, {
    name: 'baseline',
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'synth', split: 'val', evaluation: 'acc' },
    timeout_seconds: 30,
  });
  launch(store, baseRun.id);
  await settled(store, baseRun.id);
  adoptBaselineRun(store, study.id, baseRun.id);
  store.close();

  const mlctl = async (args: string[]) => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [resolve('dist/mlctl.js'), ...args, '--project', dir, '--json'],
      { encoding: 'utf8', env: process.env },
    );
    return JSON.parse(stdout.trim()) as Record<string, unknown>;
  };

  // 1. Attach mode against an already-running headless mlstackd
  const daemon = await createDaemonServer({
    projectRoot: dir,
    port: 0,
    mockAcp: true,
    browserLocal: false,
  });
  try {
    const rtFile = daemonRuntimeFilePath();
    assert.equal(existsSync(rtFile), true, 'mlstackd must publish daemon-runtime.json outside repo');
    assert.equal(rtFile.startsWith(dir), false, 'daemon-runtime.json must never live inside the repo');
    assert.equal(statSync(rtFile).mode & 0o777, 0o600, 'daemon-runtime.json must be owner-only 0600');

    const rtMeta = readDaemonRuntimeFile()!;
    assert.equal(rtMeta.url, daemon.url);
    assert.equal(rtMeta.headless, true);

    // coordinator_token from daemon-runtime.json MUST fail closed with 403 on approve/unlock/apply
    const projReg = (await (
      await fetch(`${daemon.url}/api/projects`, {
        headers: { 'X-MLStack-Token': rtMeta.coordinator_token },
      })
    ).json()) as { launch: string };
    for (const [path, body] of [
      [`/api/projects/${projReg.launch}/studies/${study.id}/approve/prepare`, {}],
      [`/api/projects/${projReg.launch}/studies/${study.id}/approve-unlock/prepare`, {}],
      [`/api/projects/${projReg.launch}/studies/${study.id}/apply/prepare`, { run_id: baseRun.id }],
    ] as const) {
      const r = await fetch(`${daemon.url}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': rtMeta.coordinator_token },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 403, `coordinator token MUST get 403 on ${path}`);
    }

    const statusBefore = await mlctl(['study', 'auto', study.id, '--show-status', '--daemon-url', daemon.url]);
    assert.equal(statusBefore.attached, true);
    assert.equal(statusBefore.spawned, false);

    const started = await mlctl(['study', 'auto', study.id, '--max-turns', '1', '--daemon-url', daemon.url]);
    assert.equal(started.attached, true);
    assert.equal(started.spawned, false);
    assert.equal(started.daemon_url, daemon.url);

    const stopped = await mlctl(['study', 'auto', study.id, '--stop', '--daemon-url', daemon.url]);
    assert.equal(stopped.attached, true);
  } finally {
    await daemon.close();
  }

  // 2. Detached spawn mode (`mlctl study auto <id> --detach --mock-acp`) with zero UI windows
  let spawnedPid: number | undefined;
  t.after(() => {
    if (spawnedPid) {
      try {
        process.kill(spawnedPid, 'SIGTERM');
      } catch { /* already exited */ }
    }
  });
  const detached = await mlctl(['study', 'auto', study.id, '--detach', '--max-turns', '1', '--mock-acp', '--port', '0']);
  assert.equal(detached.spawned, true);
  assert.equal(detached.detached, true);
  assert.equal(typeof detached.daemon_pid, 'number');
  spawnedPid = detached.daemon_pid as number;

  const rtAfterSpawn = readDaemonRuntimeFile();
  assert.ok(rtAfterSpawn && rtAfterSpawn.pid === spawnedPid);
  assert.equal(rtAfterSpawn.headless, true);

  const attachedStatus = await mlctl(['study', 'auto', study.id, '--show-status']);
  assert.equal(attachedStatus.attached, true);
  assert.equal(attachedStatus.daemon_pid, spawnedPid);

  const stoppedDetached = await mlctl(['study', 'auto', study.id, '--stop']);
  assert.equal(stoppedDetached.attached, true);
});
