import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, createStudy, propose } from '@mlstack/engine';
import { runMlctl } from '@mlstack/cli';

const BARE_SHA = '1234567890abcdef'.repeat(4);
const PREFIXED_SHA = `sha256:${BARE_SHA}`;
const OTHER_SHA = 'fedcba0987654321'.repeat(4);

function initGit(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'r6-cli-split@mlstack.local'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'MLStack R6 CLI Split'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

function makeProject(t: TestContext): { root: string; cfgDir: string; grantsDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-r6-cli-split-'));
  const cfgDir = mkdtempSync(join(tmpdir(), 'mlstack-r6-cli-split-cfg-'));
  const grantsDir = mkdtempSync(join(tmpdir(), 'mlstack-r6-cli-split-grants-'));
  const prevGrantsDir = process.env.MLSTACK_GRANTS_DIR;
  process.env.MLSTACK_GRANTS_DIR = grantsDir;

  writeFileSync(join(root, '.gitignore'), '.mlstack/\n');
  writeFileSync(
    join(root, 'train.mjs'),
    [
      "import { writeFileSync } from 'node:fs';",
      'const out = process.env.MLSTACK_METRICS_JSONL_PATH;',
      "if (out) writeFileSync(out, JSON.stringify({ name: 'val_acc', value: 0.88, step: 1 }) + '\\n');",
      '',
    ].join('\n'),
  );
  writeFileSync(join(root, 'eval.mjs'), '// immutable evaluator v1\n');
  initGit(root);

  const store = new Store(root);
  writeFileSync(join(store.state, 'sinks.json'), JSON.stringify({ sinks: [] }));
  store.close();

  t.after(() => {
    if (prevGrantsDir === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = prevGrantsDir;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(cfgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(grantsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { root, cfgDir, grantsDir };
}

function baseContract(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    command_template: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1' },
    immutable_paths: ['eval.mjs'],
    mutable_paths: ['train.mjs'],
    max_runs: 5,
    max_wall_time_sec: 30,
    max_total_wall_time_sec: 180,
    sandbox: { mode: 'off' },
    ...extra,
  };
}

test('R6 CLI study create -> approve -> run preview/propose binds and propagates split_role and SHA-256 split_digest without mutating historical records', async t => {
  const { root, cfgDir } = makeProject(t);

  // Seed an untouched historical interactive study + run without split metadata.
  const seedStore = new Store(root);
  const histStudy = createStudy(seedStore, 'Historical Study', 'Pre-existing record');
  const histRun = propose(seedStore, histStudy.id, {
    name: 'hist-run-1',
    command: [process.execPath, 'train.mjs'],
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'cifar100-v1', split: 'val', evaluation: 'top1' },
    timeout_seconds: 30,
  });
  const histRunBefore = JSON.stringify(seedStore.run(histRun.id));
  seedStore.close();

  // 1. Create autonomous study via CLI with split_role + bare SHA-256 split_digest in config JSON.
  const cfgPath = join(cfgDir, 'study.json');
  writeFileSync(cfgPath, JSON.stringify(baseContract({ split_role: 'validation', split_digest: BARE_SHA })));
  const created = await runMlctl([
    'study', 'create',
    '--project', root,
    '--title', 'R6 Bound Study',
    '--hypothesis', 'Propagate explicit validation split metadata',
    '--mode', 'autonomous',
    '--config', cfgPath,
  ]);
  const study = (created.output as { study: { id: string; config: { split_role?: string; split_digest?: string } } }).study;
  assert.equal(study.config.split_role, 'validation');
  assert.equal(study.config.split_digest, BARE_SHA);

  // Approve study via CLI (review prompt must include split_role and split_digest).
  let seenPrompt = '';
  await runMlctl(['study', 'approve', study.id, '--project', root], {
    confirm: async msg => {
      seenPrompt = msg;
      return true;
    },
  });
  assert.match(seenPrompt, /split_role=validation/);
  assert.match(seenPrompt, new RegExp(`split_digest=${BARE_SHA}`));

  // Preview and propose a run omitting split_role/split_digest in spec -> propagated identically to run.spec!
  const specPath = join(cfgDir, 'spec.json');
  writeFileSync(specPath, JSON.stringify({ name: 'cand-1', seed: 1 }));
  const previewRes = await runMlctl([
    'run', 'preview',
    '--project', root,
    '--study', study.id,
    '--spec', specPath,
  ]);
  const preview = (previewRes.output as { preview: { eligible: boolean; dataset_version: { split_role: string; split_digest: string | null } } }).preview;
  assert.equal(preview.eligible, true);
  assert.equal(preview.dataset_version.split_role, 'validation');
  assert.equal(preview.dataset_version.split_digest, BARE_SHA);

  const proposedRes = await runMlctl([
    'run', 'propose',
    '--project', root,
    '--study', study.id,
    '--spec', specPath,
  ]);
  const proposedRun = (proposedRes.output as { run: { id: string; spec: { split_role?: string; split_digest?: string } } }).run;
  assert.equal(proposedRun.spec.split_role, 'validation');
  assert.equal(proposedRun.spec.split_digest, BARE_SHA);

  // Conflicting --split-digest or --split-role on CLI run propose is rejected.
  await assert.rejects(
    () =>
      runMlctl([
        'run', 'propose',
        '--project', root,
        '--study', study.id,
        '--name', 'cand-conflict-digest',
        '--seed', '2',
        '--split-digest', OTHER_SHA,
      ]),
    /split_digest.*does not match approved study/i,
  );
  await assert.rejects(
    () =>
      runMlctl([
        'run', 'propose',
        '--project', root,
        '--study', study.id,
        '--name', 'cand-conflict-role',
        '--seed', '2',
        '--split-role', 'test',
      ]),
    /Protected evaluation|split_role/i,
  );

  // Empty --split-digest "" is rejected instead of silently ignored.
  await assert.rejects(
    () =>
      runMlctl([
        'run', 'propose',
        '--project', root,
        '--study', study.id,
        '--name', 'cand-empty-digest',
        '--seed', '3',
        '--split-digest', '',
      ]),
    /split_digest/i,
  );

  // Historical run record remains byte-for-byte unchanged.
  const verifyStore = new Store(root, { readOnly: true });
  try {
    assert.equal(JSON.stringify(verifyStore.run(histRun.id)), histRunBefore);
    assert.equal(verifyStore.run(proposedRun.id).spec.split_role, 'validation');
    assert.equal(verifyStore.run(proposedRun.id).spec.split_digest, BARE_SHA);
  } finally {
    verifyStore.close();
  }
});

test('R6 CLI supports --split-role/--split-digest flags on study create and study contract preview/attach, rejects conflicts and invalid values, and preserves legacy study.json', async t => {
  const { root, cfgDir } = makeProject(t);

  // 1. CLI flags supply split_role + sha256:-prefixed split_digest when config JSON omits them.
  const cfgNoSplit = join(cfgDir, 'study-no-split.json');
  writeFileSync(cfgNoSplit, JSON.stringify(baseContract()));
  const createdFlags = await runMlctl([
    'study', 'create',
    '--project', root,
    '--title', 'CLI Flags Study',
    '--hypothesis', 'CLI flags bind split metadata',
    '--mode', 'autonomous',
    '--config', cfgNoSplit,
    '--split-role', 'validation',
    '--split-digest', PREFIXED_SHA,
  ]);
  const sFlags = (createdFlags.output as { study: { id: string; config: { split_role?: string; split_digest?: string } } }).study;
  assert.equal(sFlags.config.split_role, 'validation');
  assert.equal(sFlags.config.split_digest, PREFIXED_SHA);

  // 2. Conflicting CLI flag vs config JSON fails closed.
  const cfgWithSplit = join(cfgDir, 'study-with-split.json');
  writeFileSync(cfgWithSplit, JSON.stringify(baseContract({ split_role: 'validation', split_digest: BARE_SHA })));
  await assert.rejects(
    () =>
      runMlctl([
        'study', 'create',
        '--project', root,
        '--title', 'Conflict Study',
        '--hypothesis', 'Should fail on CLI vs config conflict',
        '--mode', 'autonomous',
        '--config', cfgWithSplit,
        '--split-digest', OTHER_SHA,
      ]),
    /conflict|mismatch/i,
  );

  // 3. Rejects --split-role / --split-digest on interactive study create (no contract config).
  await assert.rejects(
    () =>
      runMlctl([
        'study', 'create',
        '--project', root,
        '--title', 'Interactive With Flags',
        '--hypothesis', 'Should reject unsupported flags',
        '--mode', 'interactive',
        '--split-role', 'validation',
      ]),
    /autonomous|--config/i,
  );

  // 4. Rejects invalid non-SHA-256 split_digest or protected split_role at CLI study create.
  await assert.rejects(
    () =>
      runMlctl([
        'study', 'create',
        '--project', root,
        '--title', 'Bad Digest',
        '--hypothesis', 'Reject non-SHA-256',
        '--mode', 'autonomous',
        '--config', cfgNoSplit,
        '--split-digest', 'sha256:not-real',
      ]),
    /SHA-256/i,
  );
  await assert.rejects(
    () =>
      runMlctl([
        'study', 'create',
        '--project', root,
        '--title', 'Protected Role',
        '--hypothesis', 'Reject test role',
        '--mode', 'autonomous',
        '--config', cfgNoSplit,
        '--split-role', 'test',
      ]),
    /split_role/i,
  );

  // 5. study contract preview & attach support --split-role and --split-digest and propagate after approval.
  const interRes = await runMlctl([
    'study', 'create',
    '--project', root,
    '--title', 'Contract Attach Study',
    '--hypothesis', 'Attach contract with split metadata',
    '--mode', 'interactive',
  ]);
  const interId = (interRes.output as { study: { id: string } }).study.id;

  const previewRes = await runMlctl([
    'study', 'contract', 'preview', interId,
    '--project', root,
    '--config', cfgNoSplit,
    '--split-role', 'validation',
    '--split-digest', PREFIXED_SHA,
  ]);
  const cPrev = (previewRes.output as { preview: { config: { split_role?: string; split_digest?: string } } }).preview;
  assert.equal(cPrev.config.split_role, 'validation');
  assert.equal(cPrev.config.split_digest, PREFIXED_SHA);

  const attachRes = await runMlctl([
    'study', 'contract', 'attach', interId,
    '--project', root,
    '--config', cfgNoSplit,
    '--split-role', 'validation',
    '--split-digest', PREFIXED_SHA,
  ]);
  const attachedStudy = (attachRes.output as { study: { config: { split_role?: string; split_digest?: string } } }).study;
  assert.equal(attachedStudy.config.split_role, 'validation');
  assert.equal(attachedStudy.config.split_digest, PREFIXED_SHA);

  await runMlctl(['study', 'approve', interId, '--project', root], { confirm: async () => true });
  const runAfterAttach = await runMlctl([
    'run', 'propose',
    '--project', root,
    '--study', interId,
    '--name', 'after-attach-s1',
    '--seed', '1',
  ]);
  const runSpec = (runAfterAttach.output as { run: { spec: { split_role?: string; split_digest?: string } } }).run.spec;
  assert.equal(runSpec.split_role, 'validation');
  assert.equal(runSpec.split_digest, PREFIXED_SHA);

  // 6. Legacy study.json without split metadata still works and never guesses split_role or split_digest.
  const legacyRes = await runMlctl([
    'study', 'create',
    '--project', root,
    '--title', 'Legacy CLI Study',
    '--hypothesis', 'Legacy contract compatibility',
    '--mode', 'autonomous',
    '--config', cfgNoSplit,
  ]);
  const legacyStudy = (legacyRes.output as { study: { id: string; config: Record<string, unknown> } }).study;
  assert.equal('split_role' in legacyStudy.config, false);
  assert.equal('split_digest' in legacyStudy.config, false);
  await runMlctl(['study', 'approve', legacyStudy.id, '--project', root], { confirm: async () => true });
  const legacyRunRes = await runMlctl([
    'run', 'propose',
    '--project', root,
    '--study', legacyStudy.id,
    '--name', 'legacy-s1',
    '--seed', '1',
  ]);
  const legacyRunSpec = (legacyRunRes.output as { run: { spec: Record<string, unknown> } }).run.spec;
  assert.equal('split_role' in legacyRunSpec, false);
  assert.equal('split_digest' in legacyRunSpec, false);
});
