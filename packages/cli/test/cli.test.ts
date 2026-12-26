import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildSanitizedGuiEnv,
  opCancelRun,
  opProposeRun,
  renderStudyReportHtmlFromData,
  requireHumanApproval,
  runMlctl,
  validateHumanApprovalMessage,
} from '@mlstack/cli';
import { buildReportData } from '@mlstack/evaluate';
import { approveAutonomousStudy, createAutonomousStudy, importExternalRun, proposeStudyUnlock, Store } from '@mlstack/engine';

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
    const contractArgs = [interId, '--project', root, '--config', cfgPath, '--root-run', baseRunId];
    const preview = (await runMlctl(['study', 'contract', 'preview', ...contractArgs])).output as {
      preview: { proposed_approval_digest: string; budget_usage: { runs_used: number } };
    };
    assert.equal(preview.preview.budget_usage.runs_used, 0);
    await runMlctl(['study', 'contract', 'attach', ...contractArgs]);
    const approved = (await runMlctl(['study', 'approve', interId, '--project', root], { confirm: async () => true })).output as {
      study: { config: { approval_digest: string } };
    };
    assert.equal(approved.study.config.approval_digest, preview.preview.proposed_approval_digest);
    await runMlctl(['study', 'handoff', interId, '--project', root, '--to', 'interactive']);
    const detail = (await runMlctl(['study', 'show', interId, '--project', root, '--json'])).output as {
      handoff: { workflow_mode: string; last_transition: { reason_code: string } };
    };
    assert.equal(detail.handoff.workflow_mode, 'interactive');
    assert.equal(detail.handoff.last_transition.reason_code, 'returned_to_interactive');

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

test('CLI approval requires an explicit dialog and strips caller executable and GUI overrides', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-approval-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const xauth = join(dir, '.Xauthority');
  writeFileSync(xauth, 'cookie', { mode: 0o600 });
  const sanitized = buildSanitizedGuiEnv({
    DISPLAY: ':98',
    XAUTHORITY: xauth,
    PATH: dir,
    LD_PRELOAD: '/tmp/override.so',
    GTK_MODULES: '/tmp/override-gtk.so',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/override-bus',
  });
  assert.equal(sanitized.DISPLAY, ':98');
  assert.equal(sanitized.XAUTHORITY, xauth);
  assert.equal(sanitized.PATH, '/usr/bin:/bin');
  for (const name of ['LD_PRELOAD', 'GTK_MODULES', 'DBUS_SESSION_BUS_ADDRESS']) {
    assert.equal(sanitized[name], undefined);
  }
  assert.throws(() => buildSanitizedGuiEnv({ DISPLAY: 'host.example:0' }), /local DISPLAY/);
  assert.throws(() => validateHumanApprovalMessage('ok\x1b[31mspoof'), /disallowed control/);
  assert.throws(() => validateHumanApprovalMessage('ok\u202Ereverse'), /disallowed control/);
  assert.throws(() => validateHumanApprovalMessage('x'.repeat(5 * 1024 * 1024)), /exceeds the display limit/);

  const unexpectedConfirmation = async () => assert.fail('confirmation must not run');
  await assert.rejects(requireHumanApproval('Approve?', { dialogRunner: unexpectedConfirmation }), /explicit --dialog/);
  await assert.rejects(requireHumanApproval('Approve?', { yes: true }, unexpectedConfirmation), /disabled for security/);

  const fakeZenity = join(dir, 'zenity');
  const sentinel = join(dir, 'fake-zenity-ran');
  writeFileSync(fakeZenity, `#!/bin/sh\n: > "${sentinel}"\nexit 0\n`, { mode: 0o755 });
  const cliModule = import.meta.resolve('@mlstack/cli');
  const childSource = `
    import { requireHumanApproval } from ${JSON.stringify(cliModule)};
    import assert from 'node:assert/strict';
    await assert.rejects(requireHumanApproval('Approve?', { dialog: true }),
      /trusted system executable|approval declined|approval dialog|approval cancelled/i);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', childSource], {
    env: { ...process.env, PATH: dir, DISPLAY: ':99999', WAYLAND_DISPLAY: '', XDG_RUNTIME_DIR: '' },
    timeout: 3000,
    stdio: 'pipe',
  });
  assert.equal(existsSync(sentinel), false);
});

test('CLI unlock and apply confirmation receives the complete patch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-cli-patch-review-'));
  try {
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, '.gitignore'), '.mlstack/\n*.patch\n');
    writeFileSync(join(repo, 'train.mjs'), 'export const lr = 0.01;\n');
    writeFileSync(join(repo, 'eval.mjs'), '// locked eval\n');
    initGitRepo(repo);

    const store = new Store(repo);
    let studyId: string;
    let candRunId: string;
    const tailMarker = 'TAIL_PAYLOAD_BEYOND_4000_CHARS_MUST_BE_VISIBLE';
    try {
      const study = createAutonomousStudy(store, {
        title: 'Untruncated Review Test',
        hypothesis: 'Verify full >4000-byte unlock and apply patches',
        command_template: [process.execPath, 'train.mjs'],
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 3,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 90,
      });
      approveAutonomousStudy(store, study.id);
      studyId = study.id;

      // Create >5000-byte candidate diff on worktree branch before unlocking.
      const imported = importExternalRun(store, study.id, {
        schema_version: 1,
        name: 'big-cand',
        evidence_provenance: 'imported',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
        metrics: [{ name: 'val_acc', step: 1, value: 0.9 }],
        seed: 1,
      });
      const candBranch = `mlstack/run-${imported.id}`;
      const wtDir = join(dir, `wt-${imported.id}`);
      execFileSync('git', ['worktree', 'add', '-b', candBranch, wtDir, study.base_ref!], { cwd: repo, stdio: 'pipe' });
      const paddingLines = Array.from({ length: 120 }, (_, i) => `// apply padding line ${i}: ${'x'.repeat(40)}`).join('\n');
      writeFileSync(join(wtDir, 'train.mjs'), `export const lr = 0.05;\n${paddingLines}\n// ${tailMarker}\n`);
      execFileSync('git', ['add', 'train.mjs'], { cwd: wtDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'large mutable diff'], { cwd: wtDir, stdio: 'pipe' });
      execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repo, stdio: 'pipe' });
      const withBranch = store.run(imported.id);
      withBranch.worktree_branch = candBranch;
      store.put('runs', withBranch);
      candRunId = imported.id;
    } finally {
      store.close();
    }

    // Apply: decline first (branch not created), then approve and assert full >4000-byte patch is visible.
    let seenApplyPrompt = '';
    await assert.rejects(
      runMlctl(['study', 'apply', studyId, '--run', candRunId, '--project', repo], {
        confirm: async msg => {
          seenApplyPrompt = msg;
          return false;
        },
      }),
      /declined/i,
    );
    assert.ok(seenApplyPrompt.length > 5000, 'apply review must not truncate at 4000 chars');
    assert.ok(seenApplyPrompt.includes(tailMarker), 'apply review must include tail beyond 4000 chars');

    const applied = await runMlctl(['study', 'apply', studyId, '--run', candRunId, '--project', repo], {
      confirm: async () => true,
    });
    assert.equal(applied.code, 0);

    // Unlock: create >5000-byte unlock patch, decline approval, review the full diff, then reject the proposal.
    const unlockPadding = Array.from({ length: 120 }, (_, i) => `+// unlock padding line ${i}: ${'y'.repeat(40)}`).join('\n');
    const bigUnlockPatch = [
      'diff --git a/eval.mjs b/eval.mjs',
      '--- a/eval.mjs',
      '+++ b/eval.mjs',
      '@@ -1 +1,122 @@',
      '-// locked eval',
      '+// unlocked eval',
      unlockPadding,
      `+// ${tailMarker}`,
      '',
    ].join('\n');
    const patchFile = join(repo, 'big-unlock.patch');
    writeFileSync(patchFile, bigUnlockPatch);
    const s2 = new Store(repo);
    try {
      proposeStudyUnlock(s2, studyId, 'big-unlock.patch', 'Large patch full-review check', 'tester');
    } finally {
      s2.close();
    }

    let seenUnlockPrompt = '';
    await assert.rejects(
      runMlctl(['study', 'approve-unlock', studyId, '--project', repo], {
        confirm: async msg => {
          seenUnlockPrompt = msg;
          return false;
        },
      }),
      /declined/i,
    );
    assert.ok(seenUnlockPrompt.length > 5000, 'unlock review must not truncate at 4000 chars');
    assert.ok(seenUnlockPrompt.includes(bigUnlockPatch), 'review must include the entire frozen patch');
    assert.ok(seenUnlockPrompt.includes(tailMarker), 'unlock review must include tail beyond 4000 chars');

    await assert.rejects(runMlctl(['study', 'reject-unlock', studyId, '--project', repo]), /explicit --dialog/);
    const rejected = await runMlctl(['study', 'reject-unlock', studyId, '--project', repo, '--dialog'], {
      dialogRunner: async msg => msg.includes('Reject unlock'),
    });
    assert.equal(rejected.code, 0);
    const readBack = new Store(repo);
    try {
      assert.equal(readBack.study(studyId).pending_unlock, null);
    } finally {
      readBack.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('opRunDiff and mlctl diff preserve Git headers, surface truncation metadata, and support --full retrieval', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-cli-large-diff-'));
  try {
    writeFileSync(join(dir, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(dir, 'train.py'), 'x = 1\n');
    initGitRepo(dir);

    await runMlctl(['init', '--project', dir]);
    const store = new Store(dir);
    let runId: string;
    const tailMarker = 'END_OF_LARGE_PATCH_MARKER_98765';
    const largePatch = [
      'diff --git a/train.py b/train.py',
      '--- a/train.py',
      '+++ b/train.py',
      '@@ -1 +1,4500 @@',
      '-x = 1',
      ...Array.from({ length: 4498 }, (_, i) => `+line_${i} = "${'a'.repeat(64)}"`),
      `+# ${tailMarker}`,
      '',
    ].join('\n');
    assert.ok(Buffer.byteLength(largePatch, 'utf8') > 300 * 1024, 'patch fixture must exceed 256 KiB');

    try {
      const studyRes = await runMlctl(['study', 'create', '--project', dir, '--title', 'Large Diff', '--hypothesis', 'Check truncation']);
      const studyId = (studyRes.output as { study: { id: string } }).study.id;
      const run = opProposeRun(store, studyId, {
        name: 'big-diff-run',
        command: ['python3', 'train.py'],
        metric: 'val_loss',
        direction: 'minimize',
        protocol: { dataset: 'bench', split: 'val', evaluation: 'mse' },
        timeout_seconds: 60,
      });
      runId = run.id;
      const runDir = join(dir, '.mlstack', 'runs', runId);
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, 'diff.patch'), largePatch, 'utf8');
    } finally {
      store.close();
    }

    const preview = (await runMlctl(['diff', runId, '--project', dir])).output as {
      patch: string;
      patch_truncated: boolean;
      patch_bytes: number;
      patch_returned_bytes: number;
    };
    assert.equal(preview.patch_truncated, true);
    assert.equal(preview.patch_bytes, Buffer.byteLength(largePatch, 'utf8'));
    assert.equal(preview.patch_returned_bytes, 256 * 1024);
    assert.ok(preview.patch.startsWith('diff --git a/train.py b/train.py'), 'preview must preserve leading Git diff header');
    assert.equal(preview.patch.includes(tailMarker), false);

    const full = (await runMlctl(['diff', runId, '--full', '--project', dir])).output as {
      patch: string;
      patch_truncated: boolean;
      patch_bytes: number;
      patch_returned_bytes: number;
    };
    assert.equal(full.patch_truncated, false);
    assert.equal(full.patch_bytes, Buffer.byteLength(largePatch, 'utf8'));
    assert.equal(full.patch_returned_bytes, Buffer.byteLength(largePatch, 'utf8'));
    assert.equal(full.patch, largePatch);
    assert.ok(full.patch.includes(tailMarker));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('mlctl study report keeps timed runs on time/score Pareto frontier despite higher-scoring untimed runs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-cli-report-pareto-'));
  try {
    writeFileSync(join(dir, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(dir, 'train.py'), 'print("train")\n');
    initGitRepo(dir);
    await runMlctl(['init', '--project', dir]);

    const studyRes = await runMlctl(['study', 'create', '--project', dir, '--title', 'Pareto Report', '--hypothesis', 'H']);
    const studyId = (studyRes.output as { study: { id: string } }).study.id;

    const store = new Store(dir);
    let timedId: string;
    let untimedId: string;
    try {
      const timed = importExternalRun(store, studyId, {
        schema_version: 1,
        name: 'timed-candidate',
        evidence_provenance: 'imported',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'bench', split: 'val', evaluation: 'acc' },
        metrics: [{ name: 'val_acc', step: 1, value: 0.80 }],
      });
      timed.summary_metrics = { primary_final: 0.80, primary_best: 0.80, wall_time_sec: 12 };
      store.put('runs', timed);
      timedId = timed.id;

      const untimed = importExternalRun(store, studyId, {
        schema_version: 1,
        name: 'untimed-higher',
        evidence_provenance: 'imported',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'bench', split: 'val', evaluation: 'acc' },
        metrics: [{ name: 'val_acc', step: 1, value: 0.95 }],
      });
      untimedId = untimed.id;
    } finally {
      store.close();
    }

    const outPath = join(dir, 'report.html');
    await runMlctl(['study', 'report', studyId, '--project', dir, '--out', outPath]);
    const html = readFileSync(outPath, 'utf8');
    const timedRow = html.match(new RegExp(`<tr>\\s*<td><code>${timedId}<\\/code>.*?<\\/tr>`, 's'))?.[0] ?? '';
    const untimedRow = html.match(new RegExp(`<tr>\\s*<td><code>${untimedId}<\\/code>.*?<\\/tr>`, 's'))?.[0] ?? '';
    assert.ok(timedRow.length > 0, 'timed run row must appear in HTML report');
    assert.ok(untimedRow.length > 0, 'untimed run row must appear in HTML report');
    assert.match(timedRow, /badge pareto/, 'timed run must stay on time/score Pareto frontier');
    assert.doesNotMatch(untimedRow, /badge pareto/, 'untimed run must not appear on 2D time/score Pareto frontier');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Phase 3: portable HTML5 report embeds provenance manifest, supports named snapshots & listing, and stays strictly offline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-cli-phase3-report-'));
  try {
    writeFileSync(join(dir, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(dir, 'train.py'), 'print("train")\n');
    initGitRepo(dir);
    await runMlctl(['init', '--project', dir]);

    const studyRes = await runMlctl([
      'study', 'create', '--project', dir,
      '--title', 'Phase 3 Report <script>alert(1)</script>',
      '--hypothesis', 'Verify editorial offline HTML report & saved snapshots',
    ]);
    const studyId = (studyRes.output as { study: { id: string } }).study.id;

    const store = new Store(dir);
    try {
      const b1 = importExternalRun(store, studyId, {
        schema_version: 1,
        name: 'base-s1',
        metric: 'val_acc',
        direction: 'maximize',
        seed: 1,
        protocol: { dataset: 'cifar10', split: 'val', evaluation: 'acc' },
        metrics: [{ name: 'val_acc', step: 1, value: 0.85 }],
      });
      b1.summary_metrics = { primary_final: 0.85, primary_best: 0.85, wall_time_sec: 10 };
      store.put('runs', b1);
      await runMlctl(['study', 'adopt-baseline', studyId, '--run', b1.id, '--project', dir]);

      const c1 = importExternalRun(store, studyId, {
        schema_version: 1,
        name: 'cand-s1',
        metric: 'val_acc',
        direction: 'maximize',
        seed: 1,
        protocol: { dataset: 'cifar10', split: 'val', evaluation: 'acc' },
        metrics: [{ name: 'val_acc', step: 1, value: 0.90 }],
      });
      c1.summary_metrics = { primary_final: 0.90, primary_best: 0.90, wall_time_sec: 11 };
      store.put('runs', c1);
    } finally {
      store.close();
    }

    // 1. Default export writes .mlstack/reports/<studyId>.html with embedded provenance manifest and zero external URLs
    const expRes = await runMlctl(['study', 'report', studyId, '--project', dir]);
    const expOut = expRes.output as { out_path: string; evidence_digest: string; bytes: number };
    assert.equal(expOut.evidence_digest.length, 64);
    const html = readFileSync(expOut.out_path, 'utf8');
    assert.doesNotMatch(html, /https?:\/\/|<script\b|<link\b|@import\b/i, 'Offline report must contain zero external URLs or script tags');
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/i, 'Untrusted study title must be escaped');
    assert.match(html, /id="mlstack-report-evidence"/);
    const manifestMatch = html.match(/<template id="mlstack-report-evidence" data-format="application\/json">([\s\S]*?)<\/template>/);
    assert.ok(manifestMatch, 'Embedded JSON manifest template must be present');
    const unescapedManifest = manifestMatch[1]!
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    const manifest = JSON.parse(unescapedManifest) as { study_id: string; evidence_digest: string };
    assert.equal(manifest.study_id, studyId);
    assert.equal(manifest.evidence_digest, expOut.evidence_digest);

    // 2. Named reproducible snapshot + listing + invalid slug rejection
    const snapRes = await runMlctl(['study', 'report', studyId, '--project', dir, '--name', 'milestone_1']);
    const snapOut = snapRes.output as { out_path: string; name: string; evidence_digest: string };
    assert.equal(snapOut.name, 'milestone_1');
    assert.equal(snapOut.evidence_digest, expOut.evidence_digest);
    assert.ok(snapOut.out_path.includes(`reports/${studyId}/`) && snapOut.out_path.endsWith('-milestone_1.html'));

    await assert.rejects(
      () => runMlctl(['study', 'report', studyId, '--project', dir, '--name', '../escape']),
      /Invalid report name/,
    );

    const listRes = await runMlctl(['study', 'report', studyId, '--project', dir, '--list']);
    const listed = (listRes.output as { reports: Array<{ file_name: string; evidence_digest: string | null }> }).reports;
    assert.equal(listed.length, 2);
    assert.ok(listed.some(r => r.file_name.endsWith('-milestone_1.html') && r.evidence_digest === expOut.evidence_digest));

    // 3. Conflicting --out + --name rejected
    await assert.rejects(
      () => runMlctl(['study', 'report', studyId, '--project', dir, '--out', join(dir, 'x.html'), '--name', 'snap']),
      /Cannot specify both --out and --name/,
    );

    // 4. Dangling symlink target refused without leaking full host path
    const danglingLink = join(dir, 'dangling-report.html');
    symlinkSync(join(dir, 'nonexistent-target.html'), danglingLink);
    await assert.rejects(
      () => runMlctl(['study', 'report', studyId, '--project', dir, '--out', danglingLink]),
      /Refusing symlinked report path/,
    );

    // 5. Ancestor symlink (.mlstack/reports -> outside dir) refused before mkdir
    const outsideDir = mkdtempSync(join(tmpdir(), 'mlstack-outside-'));
    try {
      rmSync(join(dir, '.mlstack', 'reports'), { recursive: true, force: true });
      symlinkSync(outsideDir, join(dir, '.mlstack', 'reports'));
      await assert.rejects(
        () => runMlctl(['study', 'report', studyId, '--project', dir, '--name', 'escaped']),
        /Refusing symlinked report path/,
      );
      assert.equal(existsSync(join(outsideDir, studyId)), false, 'must never create directories through symlinked .mlstack/reports');
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }

    // 6. Regular file at .mlstack/reports returns empty list instead of ENOTDIR
    rmSync(join(dir, '.mlstack', 'reports'), { force: true });
    writeFileSync(join(dir, '.mlstack', 'reports'), 'not-a-dir', 'utf8');
    const nonDirList = await runMlctl(['study', 'report', studyId, '--project', dir, '--list']);
    assert.deepEqual((nonDirList.output as { reports: unknown[] }).reports, []);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R1: mlctl run preview validates proposals side-effect-free and rejects unsupported execution fields on propose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-cli-r1-preview-'));
  try {
    writeFileSync(join(dir, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(dir, 'train.mjs'), 'console.log("ok");\n');
    writeFileSync(join(dir, 'eval.mjs'), '// immutable\n');
    initGitRepo(dir);

    const created = await runMlctl([
      'study', 'create',
      '--title', 'R1 CLI Preview',
      '--hypothesis', 'Test CLI preview and proposal validation',
      '--project', dir,
      '--json',
    ]);
    const studyId = (created.output as { study: { id: string } }).study.id;

    // 1. Read-only preview catches unsupported execution field `train_args` and returns corrections with zero DB mutations.
    const badPreview = await runMlctl([
      'run', 'preview',
      '--study', studyId,
      '--project', dir,
      '--spec-json', JSON.stringify({
        name: 'bad-cli-proposal',
        purpose: 'exploration',
        command: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
        timeout_seconds: 30,
        train_args: ['--lr', '0.1'],
        hypothesis: 'Keep narrative metadata',
      }),
      '--json',
    ]);
    assert.equal(badPreview.code, 0);
    const prevObj = (badPreview.output as {
      preview: {
        eligible: boolean;
        errors: Array<{ code: string; field?: string }>;
        corrections: string[];
        annotations: { hypothesis?: string } | null;
      };
    }).preview;
    assert.equal(prevObj.eligible, false);
    assert.ok(prevObj.errors.some(e => e.code === 'unsupported_execution_field' && e.field === 'train_args'));
    assert.ok(prevObj.corrections.length > 0);
    assert.equal(prevObj.annotations?.hypothesis, 'Keep narrative metadata');

    // Verify preview created zero runs.
    const runsAfterPreview = await runMlctl(['runs', '--study', studyId, '--project', dir, '--json']);
    assert.equal((runsAfterPreview.output as { runs: unknown[] }).runs.length, 0);

    // 2. Proposing with unsupported execution field fails with actionable error.
    await assert.rejects(
      () =>
        runMlctl([
          'run', 'propose',
          '--study', studyId,
          '--project', dir,
          '--spec-json', JSON.stringify({
            name: 'bad-propose',
            command: [process.execPath, 'train.mjs'],
            metric: 'val_acc',
            direction: 'maximize',
            protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
            timeout_seconds: 30,
            overrides: { lr: 0.1 },
          }),
        ]),
      /Unsupported execution field "overrides"/,
    );

    // 3. Valid v2 proposal with prose metadata succeeds and stores annotations separately from spec.
    const okPropose = await runMlctl([
      'run', 'propose',
      '--study', studyId,
      '--project', dir,
      '--spec-json', JSON.stringify({
        name: 'good-baseline',
        purpose: 'baseline',
        command: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
        timeout_seconds: 30,
        seed: 1,
        hypothesis: 'Establish baseline',
      }),
      '--json',
    ]);
    assert.equal(okPropose.code, 0);
    const run = (okPropose.output as { run: { spec: { purpose?: string }; annotations?: { hypothesis?: string } } }).run;
    assert.equal(run.spec.purpose, 'baseline');
    assert.equal(run.annotations?.hypothesis, 'Establish baseline');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
