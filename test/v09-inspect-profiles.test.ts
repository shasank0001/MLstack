import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { computeDatasetCacheKey, inspectDataset, type DatasetInspectResult } from '../src/dataset-inspect.js';
import { listProfiles, loadProfile, profileDirectory } from '../src/profile.js';
import { resolveBundledSkillRead } from '../src/workflows.js';
import { bundledSkills, profilesRoot } from '../src/workflows.js';
import { runMlctl } from '../mlctl.js';

test('mlctl inspect extracts compact schema, nulls, cardinality, class balance, memory, and 3 sample rows in <300 tokens with head+tail cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-inspect-'));
  try {
    mkdirSync(join(root, '.mlstack'), { recursive: true });
    mkdirSync(join(root, 'data'), { recursive: true });
    const csvPath = join(root, 'data', 'train.csv');
    writeFileSync(csvPath, [
      'id,feature,note,label',
      '1,0.12,hello,cat',
      '2,,world,dog',
      '3,0.45,,cat',
      '4,0.88,extra,cat',
      '5,0.91,test,bird',
    ].join('\n') + '\n');

    // First call: cache miss -> executes Python inspector and writes cache.
    const first = (await runMlctl(['inspect', 'data/train.csv', '--project', root])).output as DatasetInspectResult;
    assert.equal(first.cached, false);
    assert.equal(first.format, 'csv');
    assert.equal(first.rows, 5);
    assert.equal(first.cols, 4);
    assert.equal(first.samples.length, 3);
    assert.equal(first.schema.find(c => c.col === 'feature')?.nulls, 1);
    assert.equal(first.schema.find(c => c.col === 'feature')?.dtype, 'float');
    assert.equal(first.schema.find(c => c.col === 'label')?.card, 3);
    assert.equal(first.class_balance?.col, 'label');
    assert.equal(first.class_balance?.classes, 3);
    assert.equal(first.class_balance?.top[0]?.[0], 'cat');
    assert.equal(first.class_balance?.top[0]?.[1], 3);
    assert.ok(first.mem_est_bytes > 0);
    // Token budget guard: compact JSON payload stays comfortably under ~300 tokens (~1200 chars).
    const serialized = JSON.stringify(first);
    assert.ok(serialized.length < 1200, `Expected compact <300-token summary, got ${serialized.length} chars`);
    assert.ok(existsSync(join(root, '.mlstack', 'cache', 'inspect', `${first.cache_key}.json`)));

    // Second call: exact cache hit without re-running Python.
    const second = (await runMlctl(['inspect', 'data/train.csv', '--project', root])).output as DatasetInspectResult;
    assert.equal(second.cached, true);
    assert.equal(second.cache_key, first.cache_key);

    // --no-cache forces fresh computation.
    const uncached = (await runMlctl(['inspect', 'data/train.csv', '--project', root, '--no-cache'])).output as DatasetInspectResult;
    assert.equal(uncached.cached, false);
    assert.equal(uncached.cache_key, first.cache_key);

    // Modifying tail bytes changes head+tail cache key and invalidates cache.
    writeFileSync(csvPath, [
      'id,feature,note,label',
      '1,0.12,hello,cat',
      '2,,world,dog',
      '3,0.45,,cat',
      '4,0.88,extra,cat',
      '5,0.91,test,dog',
    ].join('\n') + '\n');
    const mutatedKey = computeDatasetCacheKey(csvPath).cacheKey;
    assert.notEqual(mutatedKey, first.cache_key);
    const third = inspectDataset('data/train.csv', { projectRoot: root });
    assert.equal(third.cached, false);
    assert.equal(third.cache_key, mutatedKey);
    assert.equal(third.class_balance?.classes, 2);

    // JSONL and plain text formats also work cleanly.
    const jsonlPath = join(root, 'data', 'samples.jsonl');
    writeFileSync(jsonlPath, [
      JSON.stringify({ text: 'alpha', target: 1 }),
      JSON.stringify({ text: 'beta', target: 0 }),
      JSON.stringify({ text: 'gamma', target: 1 }),
      JSON.stringify({ text: 'delta', target: 1 }),
    ].join('\n') + '\n');
    const jRes = inspectDataset('data/samples.jsonl', { projectRoot: root });
    assert.equal(jRes.format, 'jsonl');
    assert.equal(jRes.rows, 4);
    assert.equal(jRes.class_balance?.col, 'target');
    assert.equal(jRes.samples.length, 3);

    const txtPath = join(root, 'data', 'corpus.txt');
    writeFileSync(txtPath, 'First Citizen:\nBefore we proceed any further, hear me speak.\nAll:\nSpeak, speak.\n');
    const tRes = inspectDataset('data/corpus.txt', { projectRoot: root });
    assert.equal(tRes.format, 'text');
    assert.equal(tRes.rows, 4);
    assert.equal(tRes.samples.length, 3);

    // Internal .mlstack state files cannot be inspected directly OR via a symlink.
    writeFileSync(join(root, '.mlstack', 'secret.txt'), 'private');
    assert.throws(() => inspectDataset('.mlstack/secret.txt', { projectRoot: root }), /\.mlstack/);
    symlinkSync(join(root, '.mlstack', 'secret.txt'), join(root, 'data', 'secret-link.txt'));
    assert.throws(() => inspectDataset('data/secret-link.txt', { projectRoot: root }), /\.mlstack/);

    // Wide CSV (>16 cols): explicit --label beyond col 16 is preserved, and maxColumns is part of cache_key.
    const wideHeaders = Array.from({ length: 20 }, (_, i) => `f${i}`);
    wideHeaders.push('my_target');
    const wideRows = [
      wideHeaders.join(','),
      [...Array.from({ length: 20 }, (_, i) => String(i)), 'pos'].join(','),
      [...Array.from({ length: 20 }, (_, i) => String(i + 1)), 'neg'].join(','),
      [...Array.from({ length: 20 }, (_, i) => String(i + 2)), 'pos'].join(','),
    ];
    const widePath = join(root, 'data', 'wide.csv');
    writeFileSync(widePath, wideRows.join('\n') + '\n');
    const wideSmall = inspectDataset('data/wide.csv', { projectRoot: root, labelColumn: 'my_target', maxColumns: 4 });
    assert.equal(wideSmall.cached, false);
    assert.equal(wideSmall.schema.length, 4);
    assert.equal(wideSmall.class_balance?.col, 'my_target');
    assert.equal(wideSmall.class_balance?.classes, 2);

    const wideDefault = inspectDataset('data/wide.csv', { projectRoot: root, labelColumn: 'my_target', maxColumns: 16 });
    assert.equal(wideDefault.cached, false, 'Different maxColumns must not hit the smaller maxColumns cache entry');
    assert.notEqual(wideDefault.cache_key, wideSmall.cache_key);
    assert.equal(wideDefault.schema.length, 16);
    assert.equal(wideDefault.class_balance?.col, 'my_target');
    assert.equal(wideDefault.cols, 21);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bundled Researcher, Perf Optimizer, and Data Curator profiles load via API, mlctl, and bundled skill allowlist', async () => {
  const names = ['researcher', 'perf-optimizer', 'data-curator'] as const;
  const expectedProfiles = names.map(name => ({ name, directory: join(profilesRoot, name) }));
  assert.deepEqual(listProfiles(), expectedProfiles);

  const cliList = (await runMlctl(['profile', 'list'])).output as { profiles: typeof expectedProfiles };
  assert.deepEqual(cliList.profiles, expectedProfiles);

  assert.equal(bundledSkills[0].name, 'ml-research');
  const profileEntries = bundledSkills.filter(skill => names.includes(skill.name as typeof names[number]));
  assert.deepEqual(profileEntries, expectedProfiles.map(({ name, directory }) => ({
    name, path: join(directory, 'SKILL.md'), references: [], extraFiles: ['profile.yaml', 'AGENTS.md'],
  })));

  for (const name of names) {
    const bundle = loadProfile(name);
    assert.equal(bundle.name, name);
    assert.match(bundle.profile_yaml, new RegExp(`name:\\s*${name}`));
    assert.ok(bundle.skill_md.startsWith('---\n'));
    assert.match(bundle.agents_shim, /mlctl/);

    const viaCli = (await runMlctl(['profile', 'show', name])).output as typeof bundle;
    assert.deepEqual(viaCli, bundle);

    const dir = profileDirectory(name);
    assert.equal(bundle.directory, dir);
    assert.equal(bundle.skill_md_path, join(dir, 'SKILL.md'));
    assert.equal(bundle.profile_yaml_path, join(dir, 'profile.yaml'));
    assert.equal(bundle.agents_shim_path, join(dir, 'AGENTS.md'));
    for (const path of [bundle.skill_md_path, bundle.profile_yaml_path, bundle.agents_shim_path]) {
      assert.equal(resolveBundledSkillRead(path), path);
    }
  }

  assert.throws(() => loadProfile('unknown-profile'), /Unknown profile/);
});
