import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.js';
import { ingest, propose, runDirectory } from '../src/core.js';
import { approveAutonomousStudy, createAutonomousStudy, importExternalRun, proposeStudyUnlock } from '@mlstack/engine';
import { runMlctl } from '../mlctl.js';
import { fixture, spec, settled, commitGitFixture } from './fixtures.js';

process.env.MLSTACK_PYTHON = '/nonexistent/mlstack-mlctl-tests';

function mlctlCli(args: string[], extraEnv: Record<string, string> = {}): unknown {
  const stdout = execFileSync(process.execPath, [resolve('dist/mlctl.js'), ...args, '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...extraEnv },
  });
  return JSON.parse(stdout.trim());
}

test('mlctl --json runs all core commands with daemon-independent WAL reads and zero Pi imports', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-mlctl-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'train.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "const lr = 0.01;",
      "writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'val_acc', value: lr === 0.05 ? 0.89 : 0.72, step: 1 }) + '\\n');",
    ].join('\n') + '\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked eval\n');
    commitGitFixture(root);

    // Keep the study config outside the clean training repository.
    const cfgDir = mkdtempSync(join(tmpdir(), 'mlstack-cfg-'));
    try {
      const cfgFile = join(cfgDir, 'study.json');
      writeFileSync(cfgFile, JSON.stringify({
        command_template: [process.execPath, 'train.mjs'],
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 5,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 120,
      }));
      const specFile = join(cfgDir, 'spec.json');
      writeFileSync(specFile, JSON.stringify({
        name: 'baseline',
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
      }));

      // Create & approve autonomous study via CLI subprocess.
      const created = mlctlCli(['study', 'create', '--project', root, '--title', 'Auto', '--hypothesis', 'LR tuning', '--mode', 'autonomous', '--config', cfgFile]) as { study: { id: string } };
      const studyId = created.study.id;
      // Non-interactive approval fails closed even with --yes and MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL=1.
      assert.throws(() => mlctlCli(['study', 'approve', studyId, '--project', root, '--yes']), /--yes approval is disabled/i);
      assert.throws(
        () => mlctlCli(['study', 'approve', studyId, '--project', root, '--yes'], { MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL: '1' }),
        /--yes approval is disabled|explicit --dialog/i,
      );
      await runMlctl(['study', 'approve', studyId, '--project', root], { confirm: async () => true });

      // Propose & launch baseline run.
      const p1 = mlctlCli(['run', 'propose', '--project', root, '--study', studyId, '--spec', specFile]) as { run: { id: string } };
      mlctlCli(['run', 'launch', p1.run.id, '--project', root]);
      const store = new Store(root, { readOnly: true });
      try { await settled(store, p1.run.id); } finally { store.close(); }

      // Propose child run, edit mutable file in its worktree, launch.
      const specFile2 = join(cfgDir, 'spec2.json');
      writeFileSync(specFile2, JSON.stringify({
        name: 'candidate-lr-005',
        parent_run_id: p1.run.id,
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'bench-v1', split: 'val', evaluation: 'top1' },
      }));
      const p2 = mlctlCli(['run', 'propose', '--project', root, '--study', studyId, '--spec', specFile2]) as { run: { id: string; worktree_path: string } };
      const wt2 = resolve(root, p2.run.worktree_path);
      writeFileSync(join(wt2, 'train.mjs'), readFileSync(join(wt2, 'train.mjs'), 'utf8').replace('const lr = 0.01;', 'const lr = 0.05;'));
      mlctlCli(['run', 'launch', p2.run.id, '--project', root]);
      const store2 = new Store(root, { readOnly: true });
      try {
        await settled(store2, p2.run.id);
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && store2.run(p2.run.id).sink_status?.mlflow?.status === 'pending') {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      } finally { store2.close(); }

      // Check read-only WAL commands do not mutate ledger.db mtime.
      const beforeMtime = statSync(join(root, '.mlstack', 'ledger.db')).mtimeMs;
      const status = mlctlCli(['status', '--project', root]) as { read_only_wal: boolean; runs_count: number };
      assert.equal(status.read_only_wal, true);
      assert.equal(status.runs_count, 2);

      const runs = mlctlCli(['runs', '--project', root, '--study', studyId]) as { total: number; runs: unknown[] };
      assert.equal(runs.total, 2);

      const tree = mlctlCli(['tree', '--project', root, '--study', studyId]) as { tree: { id: string; children: { id: string; delta_vs_parent: number }[] }[] };
      assert.equal(tree.tree.length, 1);
      assert.equal(tree.tree[0]!.id, p1.run.id);
      assert.equal(tree.tree[0]!.children[0]!.id, p2.run.id);
      assert.ok(Math.abs(tree.tree[0]!.children[0]!.delta_vs_parent - 0.17) < 1e-6);

      const diff = mlctlCli(['diff', p2.run.id, '--project', root]) as { mutable_diff: { lines_added: number; lines_removed: number; mutable_paths_only: boolean }; patch: string };
      assert.equal(diff.mutable_diff.lines_added, 1);
      assert.equal(diff.mutable_diff.lines_removed, 1);
      assert.equal(diff.mutable_diff.mutable_paths_only, true);
      assert.match(diff.patch, /lr = 0\.05/);

      const cmp = mlctlCli(['compare', p1.run.id, p2.run.id, '--project', root]) as {
        n: number; paired: boolean; aggregation_point: string; bootstrap_ci: null; ci_omitted_reason: string;
        tie_breaker_diff: { lines_added: number; lines_removed: number; mutable_paths_only: boolean };
      };
      assert.equal(cmp.n, 1);
      assert.equal(cmp.paired, false);
      assert.equal(cmp.aggregation_point, 'final');
      assert.equal(cmp.bootstrap_ci, null);
      assert.match(cmp.ci_omitted_reason, /n < 5/);
      assert.equal(cmp.tie_breaker_diff.lines_added, 1);
      assert.equal(cmp.tie_breaker_diff.lines_removed, 1);
      assert.equal(cmp.tie_breaker_diff.mutable_paths_only, true);

      const logs = mlctlCli(['logs', p2.run.id, '--project', root]) as { run_id: string; status: string };
      assert.equal(logs.run_id, p2.run.id);
      assert.equal(logs.status, 'completed');

      const events = mlctlCli(['events', '--project', root, '--limit', '10']) as { count: number; events: unknown[] };
      assert.ok(events.count > 0);

      assert.equal(statSync(join(root, '.mlstack', 'ledger.db')).mtimeMs, beforeMtime);
    } finally { rmSync(cfgDir, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('mlctl compare refuses cross-epoch runs and computes deterministic paired/unpaired bootstrap CIs only when n >= 5', async () => {
  const f = fixture();
  try {
    function makeRun(value: number, seed: number, epoch = 1) {
      const s = spec();
      s.seed = seed;
      const run = propose(f.store, f.study.id, s);
      run.status = 'completed';
      run.protocol_epoch = epoch;
      f.store.put('runs', run);
      mkdirSync(runDirectory(f.store, run.id), { recursive: true });
      writeFileSync(join(runDirectory(f.store, run.id), 'metrics.json'), JSON.stringify({
        schema_version: 1,
        metrics: [
          { name: 'accuracy', value: value - 0.1, step: 0 },
          { name: 'accuracy', value, step: 1 },
        ],
      }));
      ingest(f.store, run.id);
      return run.id;
    }

    const bIds = [0.70, 0.71, 0.69, 0.72, 0.70].map((v, i) => makeRun(v, i + 1, 1));
    const cIds = [0.80, 0.82, 0.79, 0.81, 0.80].map((v, i) => makeRun(v, i + 1, 1));
    const epoch2Id = makeRun(0.95, 1, 2);

    // Cross-epoch comparison is refused.
    await assert.rejects(
      runMlctl(['compare', bIds[0]!, epoch2Id, '--project', f.root]),
      /cross-epoch/i,
    );

    // n = 4 omits bootstrap CI.
    const small = (await runMlctl([
      'compare', '--project', f.root,
      '--baseline', bIds.slice(0, 4).join(','),
      '--candidate', cIds.slice(0, 4).join(','),
      '--aggregation', 'best',
    ])).output as { n: number; paired: boolean; aggregation_point: string; bootstrap_ci: unknown; ci_omitted_reason: string };
    assert.equal(small.n, 4);
    assert.equal(small.paired, true);
    assert.equal(small.aggregation_point, 'best');
    assert.equal(small.bootstrap_ci, null);
    assert.match(small.ci_omitted_reason, /n < 5/);

    // n = 5 computes deterministic paired bootstrap CI with fixed RNG seed.
    const res1 = (await runMlctl([
      'compare', '--project', f.root,
      '--baseline', bIds.join(','),
      '--candidate', cIds.join(','),
      '--seed', '42',
    ])).output as { n: number; paired: boolean; rng_seed: number; bootstrap_ci: { lower: number; upper: number } };
    const res2 = (await runMlctl([
      'compare', '--project', f.root,
      '--baseline', bIds.join(','),
      '--candidate', cIds.join(','),
      '--seed', '42',
    ])).output as { bootstrap_ci: { lower: number; upper: number } };
    assert.equal(res1.n, 5);
    assert.equal(res1.paired, true);
    assert.equal(res1.rng_seed, 42);
    assert.ok(res1.bootstrap_ci.lower > 0.05 && res1.bootstrap_ci.upper < 0.15);
    assert.deepEqual(res1.bootstrap_ci, res2.bootstrap_ci, 'Fixed RNG seed produces identical bootstrap CI');
  } finally { f.cleanup(); }
});

test('mlctl run launch wires detached worker statistical comparator so promote_require_ci both promotes winners and rejects noisy candidates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-mlctl-ci-'));
  const cfgDir = mkdtempSync(join(tmpdir(), 'mlstack-mlctl-ci-cfg-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    writeFileSync(
      join(root, 'train.mjs'),
      [
        "import { writeFileSync } from 'node:fs';",
        'const variant = "base";',
        'const seed = Number(process.env.MLSTACK_SEED || "1");',
        'const scores = {',
        '  base: [0.60, 0.61, 0.59, 0.62, 0.60],',
        '  noisy: [0.62, 0.58, 0.64, 0.57, 0.65],',
        '  winner: [0.80, 0.82, 0.79, 0.81, 0.80],',
        '};',
        'const val = scores[variant][(seed - 1) % 5];',
        "writeFileSync(process.env.MLSTACK_METRICS_JSONL_PATH, JSON.stringify({ name: 'val_acc', value: val, step: 1 }) + '\\n');",
      ].join('\n') + '\n',
    );
    commitGitFixture(root);

    const cfgFile = join(cfgDir, 'study.json');
    writeFileSync(
      cfgFile,
      JSON.stringify({
        command_template: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 15,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 300,
        promote_after_seeds: 5,
        promote_require_ci: true,
        auto_promote: true,
      }),
    );

    const created = mlctlCli([
      'study', 'create', '--project', root, '--title', 'CI Auto-Promote', '--hypothesis', '5-seed CI gate',
      '--mode', 'autonomous', '--config', cfgFile,
    ]) as { study: { id: string } };
    const studyId = created.study.id;
    await runMlctl(['study', 'approve', studyId, '--project', root], { confirm: async () => true });

    const runSeedViaCli = (variant: 'base' | 'noisy' | 'winner', seed: number, parentId?: string) => {
      const specJson = JSON.stringify({
        name: `${variant}-s${seed}`,
        ...(parentId ? { parent_run_id: parentId } : {}),
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'synth', split: 'val', evaluation: 'top1' },
        seed,
      });
      const proposed = mlctlCli(['run', 'propose', '--project', root, '--study', studyId, '--spec-json', specJson]) as {
        run: { id: string; worktree_path: string };
      };
      if (variant !== 'base') {
        const wtTrain = join(resolve(root, proposed.run.worktree_path), 'train.mjs');
        writeFileSync(wtTrain, readFileSync(wtTrain, 'utf8').replace('const variant = "base";', `const variant = "${variant}";`));
      }
      mlctlCli(['run', 'launch', proposed.run.id, '--project', root]);
      mlctlCli(['run', 'wait', proposed.run.id, '--project', root, '--timeout', '15']);
      return proposed.run.id;
    };

    // 1. Run 5 baseline seeds -> auto-promoted as initial root (no prior baseline to compare against)
    const baseIds: string[] = [];
    for (let s = 1; s <= 5; s++) baseIds.push(runSeedViaCli('base', s));
    const afterBase = mlctlCli(['study', 'show', studyId, '--project', root]) as { study: { root_run_id: string | null } };
    assert.ok(afterBase.study.root_run_id && baseIds.includes(afterBase.study.root_run_id), 'Baseline 5-seed group promoted as root');

    // 2. Run 5 noisy candidate seeds -> CI crosses 0, must NOT auto-promote
    for (let s = 1; s <= 5; s++) runSeedViaCli('noisy', s, afterBase.study.root_run_id);
    const afterNoisy = mlctlCli(['study', 'show', studyId, '--project', root]) as { study: { root_run_id: string | null } };
    assert.equal(afterNoisy.study.root_run_id, afterBase.study.root_run_id, 'Noisy 5-seed candidate rejected by bootstrap CI');

    // 3. Run 5 clearly improving candidate seeds -> CI strictly > 0, MUST auto-promote via detached mlctl worker
    const winnerIds: string[] = [];
    for (let s = 1; s <= 5; s++) winnerIds.push(runSeedViaCli('winner', s, afterBase.study.root_run_id));
    const afterWinner = mlctlCli(['study', 'show', studyId, '--project', root]) as {
      study: { root_run_id: string | null; baseline_run_ids: string[] | null };
    };
    assert.ok(
      afterWinner.study.root_run_id && winnerIds.includes(afterWinner.study.root_run_id),
      'Clearly improving 5-seed candidate must auto-promote through detached mlctl worker',
    );
    assert.equal(afterWinner.study.baseline_run_ids?.length, 5);
  } finally {
    rmSync(cfgDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('P0 security regression: MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL=1 and --yes cannot self-approve any governed CLI action', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-p0-forgery-'));
  try {
    writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
    writeFileSync(join(root, 'eval.mjs'), '// locked\n');
    writeFileSync(join(root, 'train.mjs'), 'export const lr = 0.01;\n');
    writeFileSync(join(root, 'model.py'), '# fixture model\n');
    commitGitFixture(root);

    const store = new Store(root);
    let draftStudyId: string;
    let unlockStudyId: string;
    let proposedRunId: string;
    let importedRunId: string;
    try {
      const draftStudy = createAutonomousStudy(store, {
        title: 'Draft Forgery Target',
        hypothesis: 'Must reject env/--yes self-approval',
        command_template: [process.execPath, 'train.mjs'],
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 3,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 90,
      });
      draftStudyId = draftStudy.id;

      const unlockStudy = createAutonomousStudy(store, {
        title: 'Unlock Forgery Target',
        hypothesis: 'Must reject env/--yes unlock and apply',
        command_template: [process.execPath, 'train.mjs'],
        immutable_paths: ['eval.mjs'],
        mutable_paths: ['train.mjs'],
        max_runs: 3,
        max_wall_time_sec: 30,
        max_total_wall_time_sec: 90,
      });
      approveAutonomousStudy(store, unlockStudy.id);
      unlockStudyId = unlockStudy.id;

      const patchPath = join(root, 'unlock.patch');
      writeFileSync(
        patchPath,
        'diff --git a/eval.mjs b/eval.mjs\n--- a/eval.mjs\n+++ b/eval.mjs\n@@ -1 +1 @@\n-// locked\n+// tampered\n',
      );
      proposeStudyUnlock(store, unlockStudyId, 'unlock.patch', 'Forgery test', 'agent');

      const proposedRun = propose(store, draftStudyId, spec());
      proposedRunId = proposedRun.id;

      const importedRun = importExternalRun(store, unlockStudyId, {
        schema_version: 1,
        name: 'imported-cand',
        evidence_provenance: 'imported',
        metric: 'accuracy',
        direction: 'maximize',
        protocol: spec().protocol,
        metrics: [{ name: 'accuracy', step: 1, value: 0.9 }],
        seed: 1,
      });
      const candBranch = `mlstack/run-${importedRun.id}`;
      const wtDir = join(root, '..', `wt-${importedRun.id}`);
      execFileSync('git', ['worktree', 'add', '-b', candBranch, wtDir, unlockStudy.base_ref!], { cwd: root, stdio: 'pipe' });
      writeFileSync(join(wtDir, 'train.mjs'), 'export const lr = 0.05;\n');
      execFileSync('git', ['add', 'train.mjs'], { cwd: wtDir, stdio: 'pipe' });
      execFileSync('git', ['commit', '-m', 'cand change'], { cwd: wtDir, stdio: 'pipe' });
      execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: root, stdio: 'pipe' });
      const withBranch = store.run(importedRun.id);
      withBranch.worktree_branch = candBranch;
      store.put('runs', withBranch);
      importedRunId = importedRun.id;
    } finally {
      store.close();
    }

    const forgeryEnv = { MLSTACK_ALLOW_NON_INTERACTIVE_APPROVAL: '1' };
    const forgedCommands: string[][] = [
      ['study', 'approve', draftStudyId, '--project', root, '--yes'],
      ['study', 'approve', draftStudyId, '--project', root],
      ['run', 'approve', proposedRunId, '--project', root, '--yes'],
      ['study', 'approve-unlock', unlockStudyId, '--project', root, '--yes'],
      ['study', 'apply', unlockStudyId, '--run', importedRunId, '--project', root, '--yes'],
      ['cancel', proposedRunId, '--orphan', '--project', root, '--yes'],
    ];

    for (const args of forgedCommands) {
      assert.throws(
        () => mlctlCli(args, forgeryEnv),
        /--yes approval is disabled|explicit --dialog/i,
        `expected forged command to fail closed: mlctl ${args.join(' ')}`,
      );
    }

    // A process can provide a real terminal and type "yes" on behalf of the caller.
    const ttyResult = execFileSync('python3', ['-c', `
import os, pty, subprocess, sys
master, slave = pty.openpty()
assert os.isatty(slave)
with subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave) as child:
    os.write(master, b"yes\\n")
    try:
        assert child.wait(timeout=5) != 0
    finally:
        if child.poll() is None:
            child.kill()
    print(os.read(master, 8192).decode())
`, process.execPath, resolve('dist/mlctl.js'), 'study', 'approve', draftStudyId, '--project', root],
    { encoding: 'utf8', env: { ...process.env, ...forgeryEnv } });
    assert.match(ttyResult, /explicit --dialog/);

    // Verify durable state stayed strictly unapproved / unchanged.
    const verifyStore = new Store(root, { readOnly: true });
    try {
      assert.equal(verifyStore.study(draftStudyId).config?.approved_at ?? null, null);
      assert.equal(verifyStore.run(proposedRunId).status, 'proposed');
      assert.equal(verifyStore.study(unlockStudyId).status, 'paused_awaiting_approval');
      assert.equal(verifyStore.study(unlockStudyId).protocol_epoch ?? 1, 1);
    } finally {
      verifyStore.close();
    }

    // Verify --dialog fails closed cleanly when no display server is present.
    const prevDisplay = process.env.DISPLAY;
    const prevWayland = process.env.WAYLAND_DISPLAY;
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
    try {
      await assert.rejects(
        runMlctl(['study', 'approve', draftStudyId, '--project', root, '--dialog']),
        /DISPLAY|WAYLAND_DISPLAY/,
      );
    } finally {
      if (prevDisplay === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = prevDisplay;
      if (prevWayland === undefined) delete process.env.WAYLAND_DISPLAY;
      else process.env.WAYLAND_DISPLAY = prevWayland;
    }

    // Verify programmatic test-only dialogRunner works for decline then approve, and --yes still fails even with confirm.
    await assert.rejects(
      runMlctl(['study', 'approve', draftStudyId, '--project', root, '--yes'], { confirm: async () => true }),
      /disabled for security/i,
    );
    await assert.rejects(
      runMlctl(['study', 'approve', draftStudyId, '--project', root, '--dialog'], { dialogRunner: async () => false }),
      /declined/i,
    );
    const approved = await runMlctl(['study', 'approve', draftStudyId, '--project', root, '--dialog'], {
      dialogRunner: async () => true,
    });
    assert.ok((approved.output as { study: { config?: { approved_at?: string | null } } }).study.config?.approved_at);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
