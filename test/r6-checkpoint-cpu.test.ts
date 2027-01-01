import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  Store,
  approveAutonomousStudy,
  createAutonomousStudy,
  prepareAutonomousRun,
  prepareStudyApproval,
  previewExperimentProposal,
  scriptRequiresSeedEnv,
} from '@mlstack/engine';

function findTorchPython(): string | null {
  const candidates = [
    process.env.MLSTACK_TEST_TORCH_PYTHON,
    '/home/shasank/anaconda3/bin/python3',
    join(process.cwd(), '.venv/bin/python'),
    'python3',
  ].filter((p): p is string => Boolean(p));
  for (const py of candidates) {
    if (py !== 'python3' && !existsSync(py)) continue;
    const res = spawnSync(py, ['-c', 'import torch; print(torch.__version__)'], {
      encoding: 'utf8',
      env: { ...process.env, CUDA_VISIBLE_DEVICES: '-1' },
      timeout: 10_000,
    });
    if (res.status === 0) return py;
  }
  return null;
}

test('Missing experiment seed is detected before launch in scriptRequiresSeedEnv, previewExperimentProposal, and prepareAutonomousRun', t => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-seed-preflight-'));
  const grantsDir = mkdtempSync(join(tmpdir(), 'mlstack-seed-grants-'));
  const prevGrants = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;
  t.after(() => {
    if (prevGrants === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrants;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(grantsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(root, 'train.py'), 'print("train")\n');
  writeFileSync(
    join(root, 'eval.py'),
    'import os\nseed = int(os.environ["MLSTACK_SEED"])\nprint(seed)\n',
  );
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'seed-preflight@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack Seed Preflight'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });

  assert.equal(scriptRequiresSeedEnv(root, ['python3', 'train.py'], ['python3', 'eval.py']), 'eval.py');
  assert.equal(scriptRequiresSeedEnv(root, ['python3', 'train.py'], null), null);

  const store = new Store(root);
  t.after(() => store.close());
  writeFileSync(join(store.state, 'sinks.json'), JSON.stringify({ sinks: [] }));

  const study = createAutonomousStudy(store, {
    title: 'Seed Preflight Study',
    hypothesis: 'Missing seed is caught before worktree creation or launch',
    command_template: ['python3', 'train.py'],
    eval_command_template: ['python3', 'eval.py'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-r6-v2', split: 'val_5k', evaluation: 'top1' },
    immutable_paths: ['eval.py'],
    mutable_paths: ['train.py'],
    max_runs: 6,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 300,
    promote_after_seeds: 5,
    sandbox: { mode: 'off' },
  });
  const prep = prepareStudyApproval(store, study.id);
  approveAutonomousStudy(
    store,
    study.id,
    { expectedApprovalDigest: prep.approvalDigest, expectedImmutableDigest: prep.immutableDigest },
    { grantStoreDir: grantsDir },
  );

  // Proposal preview flags missing_seed error before launch.
  const previewMissing = previewExperimentProposal(store, study.id, {
    name: 'unseeded-run',
    purpose: 'exploration',
  });
  assert.equal(previewMissing.eligible, false);
  assert.ok(previewMissing.errors.some(e => e.code === 'missing_seed' && e.field === 'seed'));

  // Proposal preview passes seed check when an integer seed is provided.
  const previewSeeded = previewExperimentProposal(store, study.id, {
    name: 'seeded-run',
    purpose: 'exploration',
    seed: 101,
  });
  assert.equal(previewSeeded.errors.some(e => e.code === 'missing_seed'), false);

  // prepareAutonomousRun rejects unset seed before creating a worktree or run.
  assert.throws(
    () =>
      prepareAutonomousRun(
        store,
        study.id,
        { name: 'unseeded-run', purpose: 'exploration' },
        { grantStoreDir: grantsDir },
      ),
    /Missing required experiment seed.*eval\.py.*MLSTACK_SEED/,
  );
  assert.equal(store.runsForStudy(study.id).length, 0);
});

test('CPU-only PyTorch checkpoint loading enforces weights_only=True, MLSTACK_SEED, split_digest, and epochs', t => {
  const py = findTorchPython();
  if (!py) {
    t.skip('No Python with torch installed for CPU checkpoint loading test');
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), 'mlstack-ckpt-cpu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const script = join(dir, 'test_ckpt_cpu.py');
  writeFileSync(
    script,
    [
      'import os, sys, torch',
      'ckpt_path = sys.argv[1]',
      'mode = sys.argv[2]',
      'EXPECTED_DIGEST = "e76e4a669dc29267203dc4aee2f79b7564ba8eba0fe8b7c4fd857b85c279f58c"',
      'if mode == "save_valid":',
      '    torch.save({"state_dict": {"w": torch.tensor([1.0, 2.0])}, "seed": 201, "epochs": 40, "split_digest": EXPECTED_DIGEST}, ckpt_path)',
      'elif mode == "save_unsafe":',
      '    class Evil:',
      '        def __reduce__(self): return (eval, ("1+1",))',
      '    torch.save({"evil": Evil(), "seed": 201, "epochs": 40, "split_digest": EXPECTED_DIGEST}, ckpt_path)',
      'elif mode == "eval":',
      '    ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=True)',
      '    if ckpt.get("seed") != int(os.environ["MLSTACK_SEED"]):',
      '        raise RuntimeError("Checkpoint seed does not match run seed")',
      '    if ckpt.get("split_digest") != EXPECTED_DIGEST:',
      '        raise RuntimeError("Checkpoint split_digest mismatch")',
      '    if ckpt.get("epochs") != 40:',
      '        raise RuntimeError("Unexpected checkpoint epochs")',
      '    assert ckpt["state_dict"]["w"].device.type == "cpu"',
      '    print("OK")',
      '',
    ].join('\n'),
  );

  const validCkpt = join(dir, 'valid.pt');
  const unsafeCkpt = join(dir, 'unsafe.pt');
  const runPy = (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env, CUDA_VISIBLE_DEVICES: '-1', ...extraEnv };
    if (extraEnv.MLSTACK_SEED === undefined) delete env.MLSTACK_SEED;
    return spawnSync(py, [script, ...args], { encoding: 'utf8', env, timeout: 20_000 });
  };

  assert.equal(runPy([validCkpt, 'save_valid']).status, 0);
  assert.equal(runPy([unsafeCkpt, 'save_unsafe']).status, 0);

  // 1. Valid checkpoint with matching MLSTACK_SEED loads cleanly on CPU.
  const okRes = runPy([validCkpt, 'eval'], { MLSTACK_SEED: '201' });
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.equal(okRes.stdout.trim(), 'OK');

  // 2. Missing MLSTACK_SEED fails explicitly.
  const missingSeed = runPy([validCkpt, 'eval'], { MLSTACK_SEED: undefined });
  assert.notEqual(missingSeed.status, 0);
  assert.match(missingSeed.stderr, /KeyError.*MLSTACK_SEED/);

  // 3. Mismatched seed is rejected.
  const badSeed = runPy([validCkpt, 'eval'], { MLSTACK_SEED: '202' });
  assert.notEqual(badSeed.status, 0);
  assert.match(badSeed.stderr, /Checkpoint seed does not match run seed/);

  // 4. Unsafe pickle payload is blocked by weights_only=True.
  const unsafeRes = runPy([unsafeCkpt, 'eval'], { MLSTACK_SEED: '201' });
  assert.notEqual(unsafeRes.status, 0);
  assert.match(unsafeRes.stderr, /Weights only load failed|Unsupported global/i);
});
