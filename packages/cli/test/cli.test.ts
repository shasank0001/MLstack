import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { opCancelRun, opProposeRun, renderStudyReportHtmlFromData, runMlctl } from '@mlstack/cli';
import { buildReportData } from '@mlstack/evaluate';
import { approveAutonomousStudy, createAutonomousStudy, Store } from '@mlstack/engine';

function initGitRepo(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack Test'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

test('@mlstack/cli runMlctl executes canonical operational commands using only public package APIs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-cli-standalone-'));
  const cfgDir = mkdtempSync(join(tmpdir(), 'mlstack-cli-cfg-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(
      join(root, 'train.mjs'),
      [
        "import { writeFileSync } from 'node:fs';",
        'const lr = 0.01;',
        "writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'val_acc', value: lr === 0.05 ? 0.88 : 0.71, step: 1 }) + '\\n');",
      ].join('\n') + '\n',
    );
    writeFileSync(join(root, 'eval.mjs'), '// locked eval\n');
    initGitRepo(root);

    const cfgFile = join(cfgDir, 'study.json');
    writeFileSync(
      cfgFile,
      JSON.stringify({
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 4,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
      }),
    );

    // Help & init
    const helpRes = await runMlctl(['--help']);
    assert.equal(helpRes.code, 0);
    assert.match((helpRes.output as { help: string }).help, /mlctl study step/);

    const initRes = await runMlctl(['init', '--project', root]);
    assert.equal(initRes.code, 0);

    // Create & approve autonomous study with explicit host confirmation callback
    const created = (
      await runMlctl(['study', 'create', '--project', root, '--title', 'CLI Test', '--hypothesis', 'LR sweep', '--mode', 'autonomous', '--config', cfgFile])
    ).output as { study: { id: string } };
    const studyId = created.study.id;

    // Declined approval throws cleanly
    await assert.rejects(
      runMlctl(['study', 'approve', studyId, '--project', root], { confirm: async () => false }),
      /Human approval declined/,
    );

    const approved = await runMlctl(['study', 'approve', studyId, '--project', root], { confirm: async () => true });
    assert.equal(approved.code, 0);

    // Propose, launch, wait baseline run
    const spec1 = JSON.stringify({
      name: 'base',
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
      seed: 1,
    });
    const r1 = (await runMlctl(['run', 'propose', '--project', root, '--study', studyId, '--spec-json', spec1])).output as { run: { id: string } };
    await runMlctl(['run', 'launch', r1.run.id, '--project', root]);
    const w1 = await runMlctl(['run', 'wait', r1.run.id, '--project', root, '--timeout', '15']);
    assert.equal(w1.code, 0);

    // Propose, edit worktree, launch, wait candidate run
    const spec2 = JSON.stringify({
      name: 'cand-lr-005',
      parent_run_id: r1.run.id,
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
      seed: 2,
    });
    const r2 = (await runMlctl(['run', 'propose', '--project', root, '--study', studyId, '--spec-json', spec2])).output as {
      run: { id: string; worktree_path: string };
    };
    const wtTrain = join(resolve(root, r2.run.worktree_path), 'train.mjs');
    writeFileSync(wtTrain, readFileSync(wtTrain, 'utf8').replace('const lr = 0.01;', 'const lr = 0.05;'));
    await runMlctl(['run', 'launch', r2.run.id, '--project', root]);
    const w2 = await runMlctl(['run', 'wait', r2.run.id, '--project', root, '--timeout', '15']);
    assert.equal(w2.code, 0);

    // Read-only WAL inspection commands: status, runs, tree, diff, compare, step, report, logs, events
    const status = (await runMlctl(['status', '--project', root])).output as { read_only_wal: boolean; runs_count: number };
    assert.equal(status.read_only_wal, true);
    assert.equal(status.runs_count, 2);

    const cmp = (await runMlctl(['compare', r1.run.id, r2.run.id, '--project', root])).output as { delta: number };
    assert.ok(Math.abs(cmp.delta - 0.17) < 1e-6);

    const step = (await runMlctl(['study', 'step', studyId, '--project', root])).output as {
      best_run: { id: string; value: number };
      can_continue: boolean;
    };
    assert.equal(step.can_continue, true);
    assert.equal(step.best_run.id, r2.run.id);
    assert.equal(step.best_run.value, 0.88);

    const reportPath = join(cfgDir, 'report.html');
    const report = (await runMlctl(['study', 'report', studyId, '--project', root, '--out', reportPath])).output as {
      out_path: string;
      runs_included: number;
    };
    assert.equal(report.out_path, reportPath);
    assert.equal(report.runs_included, 2);
    assert.equal(existsSync(reportPath), true);
    assert.match(readFileSync(reportPath, 'utf8'), /MLStack Study Report/);

    const logs = (await runMlctl(['logs', r2.run.id, '--project', root])).output as { run_id: string; status: string };
    assert.equal(logs.run_id, r2.run.id);
    assert.equal(logs.status, 'completed');

    const events = (await runMlctl(['events', '--project', root, '--limit', '10'])).output as { count: number };
    assert.ok(events.count > 0);
  } finally {
    rmSync(cfgDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('@mlstack/cli supports pluggable profile and dataset-inspect extensions without hard dependencies', async () => {
  await assert.rejects(runMlctl(['profile', 'list']), /not registered/);
  await assert.rejects(runMlctl(['inspect', 'data.csv']), /not registered/);

  const profRes = await runMlctl(['profile', 'list'], {
    extensions: {
      listProfiles: () => [{ name: 'mock-profile', directory: '/tmp/mock' }],
    },
  });
  assert.deepEqual(profRes.output, { profiles: [{ name: 'mock-profile', directory: '/tmp/mock' }] });

  const dsRes = await runMlctl(['inspect', 'data.csv', '--label', 'y'], {
    extensions: {
      inspectDataset: (targetPath, opts) => ({ format: 'csv', path: targetPath, label: opts?.labelColumn }),
    },
  });
  assert.deepEqual(dsRes.output, { format: 'csv', path: 'data.csv', label: 'y' });
});

test('@mlstack/cli opProposeRun preserves legacy non-autonomous propose and opCancelRun fails closed without confirm', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-cli-guards-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), 'console.log("ok");\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    initGitRepo(root);

    const store = new Store(root);
    try {
      const study = createAutonomousStudy(store, {
        title: 'Legacy Guard',
        hypothesis: 'Preserve legacy propose & fail-closed orphan cancel',
        command_template: [process.execPath, 'train.mjs'],
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 3,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
      });
      approveAutonomousStudy(store, study.id);

      const legacyRun = opProposeRun(
        store,
        study.id,
        {
          name: 'legacy-propose',
          command: [process.execPath, 'train.mjs'],
          metric: 'val_acc',
          direction: 'maximize',
          protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
          timeout_seconds: 30,
        },
        { autonomousMode: false },
      );
      assert.equal(legacyRun.status, 'proposed');
      assert.equal(legacyRun.worktree_path ?? null, null);

      await assert.rejects(
        opCancelRun(store, legacyRun.id, { orphan: true }),
        /Orphan cancellation requires an explicit confirmation callback/,
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R1: HTML report separates trajectory and Pareto charts by protocol_epoch', () => {
  const mk = (id: string, name: string, epoch: number, val: number, wall: number) => ({
    run: {
      id,
      study_id: 'study-r1',
      kind: 'managed' as const,
      spec: {
        name,
        command: ['python3', 'train.py'],
        metric: 'val_loss',
        direction: 'minimize' as const,
        protocol: { dataset: 'd', split: 'val', evaluation: 'e' },
        timeout_seconds: 60,
      },
      provenance: null,
      status: 'completed' as const,
      ingestion: 'complete' as const,
      ingestion_error: null,
      created_at: '2026-12-14T00:00:00.000Z',
      protocol_epoch: epoch,
      summary_metrics: { primary_final: val, primary_best: val, wall_time_sec: wall },
    },
  });

  const data = buildReportData({
    study: {
      id: 'study-r1',
      title: 'Cross-Epoch Report',
      hypothesis: 'Separate plots by epoch',
      created_at: '2026-12-14T00:00:00.000Z',
      protocol_epoch: 2,
      config: { metric: 'val_loss', direction: 'minimize' },
    },
    results: [
      mk('run-e1-a', 'e1-a', 1, 2.5, 10),
      mk('run-e1-b', 'e1-b', 1, 2.1, 12),
      mk('run-e2-a', 'e2-a', 2, 0.9, 11),
      mk('run-e2-b', 'e2-b', 2, 0.7, 13),
    ],
  });

  assert.equal(data.epochs.length, 2);
  assert.deepEqual(data.epochs.map(e => e.protocol_epoch), [1, 2]);
  assert.deepEqual(data.epochs[0]!.trajectory_points.map(p => p.runId), ['run-e1-a', 'run-e1-b']);
  assert.deepEqual(data.epochs[1]!.trajectory_points.map(p => p.runId), ['run-e2-a', 'run-e2-b']);

  const html = renderStudyReportHtmlFromData(data);
  assert.match(html, /data-protocol-epoch="1"/);
  assert.match(html, /data-protocol-epoch="2"/);
  assert.match(html, /Metric Trajectory — Protocol Epoch 1/);
  assert.match(html, /Metric Trajectory — Protocol Epoch 2/);

  // Verify epoch 1 chart block does not contain epoch 2 runs and vice versa
  const e1Start = html.indexOf('data-protocol-epoch="1"');
  const e2Start = html.indexOf('data-protocol-epoch="2"');
  const tableStart = html.indexOf('Run Lineage');
  assert.ok(e1Start > 0 && e2Start > e1Start && tableStart > e2Start);
  const e1Block = html.slice(e1Start, e2Start);
  const e2Block = html.slice(e2Start, tableStart);
  assert.ok(e1Block.includes('run-e1-a') && e1Block.includes('run-e1-b'));
  assert.ok(!e1Block.includes('run-e2-a') && !e1Block.includes('run-e2-b'));
  assert.ok(e2Block.includes('run-e2-a') && e2Block.includes('run-e2-b'));
  assert.ok(!e2Block.includes('run-e1-a') && !e2Block.includes('run-e1-b'));
});

test('@mlstack/cli run import persists external experiments with explicit provenance and supports compare', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-cli-import-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    initGitRepo(root);

    const initRes = await runMlctl(['init', '--project', root]);
    assert.equal(initRes.code, 0);
    const studyRes = await runMlctl([
      'study', 'create', '--project', root, '--title', 'External Import', '--hypothesis', 'Compare reported vs imported',
    ]);
    const studyId = (studyRes.output as { study: { id: string } }).study.id;

    const r1 = await runMlctl([
      'run', 'import', '--project', root, '--study', studyId, '--spec-json', JSON.stringify({
        schema_version: 1,
        name: 'paper-baseline',
        evidence_provenance: 'reported',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'bench', split: 'val', evaluation: 'top1' },
        metrics: [{ name: 'val_acc', step: 10, value: 0.72 }],
        seed: 1,
      }),
    ]);
    const r2 = await runMlctl([
      'run', 'import', '--project', root, '--study', studyId, '--spec-json', JSON.stringify({
        schema_version: 1,
        name: 'reproduced-cand',
        evidence_provenance: 'reproduced',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'bench', split: 'val', evaluation: 'top1' },
        metrics: [{ name: 'val_acc', step: 10, value: 0.81 }],
        seed: 1,
      }),
    ]);
    const run1 = (r1.output as { run: { id: string; kind: string; evidence_provenance: string } }).run;
    const run2 = (r2.output as { run: { id: string; kind: string; evidence_provenance: string } }).run;
    assert.equal(run1.kind, 'imported');
    assert.equal(run1.evidence_provenance, 'reported');
    assert.equal(run2.kind, 'imported');
    assert.equal(run2.evidence_provenance, 'reproduced');

    const cmpRes = await runMlctl(['compare', run1.id, run2.id, '--project', root]);
    const cmp = cmpRes.output as { compatibility: string; comparability_tier: string; warnings: string[]; delta: number };
    assert.equal(cmp.compatibility, 'comparable');
    assert.equal(cmp.comparability_tier, 'strict_matched');
    assert.equal(Number(cmp.delta.toFixed(6)), 0.09);
    assert.ok(cmp.warnings.some(w => /Unverified reported evidence/.test(w)));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('@mlstack/cli study readiness transitions blocked -> partially_ready -> ready via mlctl', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-cli-readiness-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'eval.py'), 'print("eval")\n');
    writeFileSync(
      join(root, 'train.mjs'),
      `import { writeFileSync } from 'node:fs';
if (process.env.MLSTACK_METRICS_JSONL_PATH) {
  writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'val_loss', value: 0.55, step: 1 }) + '\\n');
}
console.log('val_loss=0.55');
`,
    );
    initGitRepo(root);
    await runMlctl(['init', '--project', root]);

    // 1. Interactive study -> blocked
    const interRes = await runMlctl(['study', 'create', '--project', root, '--title', 'Onboard', '--hypothesis', 'H']);
    const interId = (interRes.output as { study: { id: string } }).study.id;
    const blockedRes = await runMlctl(['study', 'readiness', interId, '--project', root]);
    const blocked = blockedRes.output as { readiness: string; ready_for_auto_mode: boolean; summary: { fail: number } };
    assert.equal(blocked.readiness, 'blocked');
    assert.equal(blocked.ready_for_auto_mode, false);
    assert.ok(blocked.summary.fail > 0);

    // 2. Run a structured baseline via mlctl run propose --command-json
    const propRes = await runMlctl([
      'run', 'propose', '--project', root, '--study', interId,
      '--name', 'structured-baseline',
      '--command-json', JSON.stringify([process.execPath, 'train.mjs']),
      '--metric', 'val_loss',
      '--direction', 'minimize',
      '--dataset', 'bench-v1',
      '--split', 'val',
      '--evaluation', 'mse',
      '--split-digest', 'sha256:bench-v1-val',
    ]);
    const baseRunId = (propRes.output as { run: { id: string } }).run.id;
    await runMlctl(['run', 'approve', baseRunId, '--project', root], { confirm: async () => true });
    await runMlctl(['run', 'launch', baseRunId, '--project', root]);
    const waitRes = await runMlctl(['run', 'wait', baseRunId, '--project', root, '--timeout', '15']);
    assert.equal(waitRes.code, 0);

    // 3. Create autonomous study referencing the structured baseline -> partially_ready (awaiting study approve)
    const cfgPath = join(root, '.mlstack', 'contract.json');
    writeFileSync(cfgPath, JSON.stringify({
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'mse' },
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.mjs'],
      max_runs: 5,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 120,
    }));
    const autoRes = await runMlctl([
      'study', 'create', '--project', root,
      '--title', 'Auto Study', '--hypothesis', 'Minimize val_loss',
      '--mode', 'autonomous', '--config', cfgPath, '--root-run', baseRunId,
    ]);
    const autoId = (autoRes.output as { study: { id: string } }).study.id;
    const partialRes = await runMlctl(['study', 'readiness', autoId, '--project', root]);
    const partial = partialRes.output as { readiness: string; ready_for_auto_mode: boolean; effective_max_concurrent_runs: number };
    assert.equal(partial.readiness, 'partially_ready');
    assert.equal(partial.ready_for_auto_mode, true);
    assert.equal(partial.effective_max_concurrent_runs, 1);

    // 4. Approve study -> ready
    await runMlctl(['study', 'approve', autoId, '--project', root], { confirm: async () => true });
    const readyRes = await runMlctl(['study', 'readiness', autoId, '--project', root]);
    const ready = readyRes.output as { readiness: string; ready_for_auto_mode: boolean; summary: { fail: number; warn: number } };
    assert.equal(ready.readiness, 'ready');
    assert.equal(ready.ready_for_auto_mode, true);
    assert.equal(ready.summary.fail, 0);
    assert.equal(ready.summary.warn, 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
