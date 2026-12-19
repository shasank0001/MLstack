import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(process.cwd(), 'dist', 'cli.js');

function runCli(args: string[], home: string) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, MLSTACK_HOME: home },
    encoding: 'utf8',
    timeout: 15_000,
  });
}

test('memory CLI supports status, list, search, record, forget, and project scope isolation without Pi', () => {
  const base = mkdtempSync(join(tmpdir(), 'mlstack-memory-cli-'));
  const projectA = join(base, 'project-a');
  const projectB = join(base, 'project-b');
  const home = join(base, 'home');
  mkdirSync(projectA);
  mkdirSync(projectB);

  try {
    // Help works without creating memory storage.
    const helpRes = runCli(['memory', '--help'], home);
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /memory status/);
    assert.match(helpRes.stdout, /memory record/);
    assert.equal(existsSync(home), false);

    // Initial status and list leave missing memory directory uncreated.
    const status0 = runCli(['--project', projectA, 'memory', 'status'], home);
    assert.equal(status0.status, 0, status0.stderr);
    const status0Json = JSON.parse(status0.stdout) as {
      backend: string;
      stale: boolean;
      paths: { database: string };
      scopes: Array<{ scope: string; records: number }>;
    };
    assert.equal(status0Json.backend, 'local SQLite');
    assert.equal(status0Json.stale, false);
    assert.equal(status0Json.paths.database, join(home, 'memory', 'context.sqlite'));
    assert.deepEqual(
      status0Json.scopes.map(s => [s.scope, s.records]),
      [['user', 0], ['project', 0]],
    );
    assert.equal(existsSync(home), false);

    const list0 = runCli(['--project', projectA, 'memory', 'list', '--scope', 'all'], home);
    assert.equal(list0.status, 0, list0.stderr);
    assert.deepEqual((JSON.parse(list0.stdout) as { records: unknown[] }).records, []);
    assert.equal(existsSync(home), false);

    // Record user preference and project fact.
    const recUser = runCli(
      [
        '--project', projectA, 'memory', 'record',
        '--scope', 'user', '--key', 'response-style',
        '--text', 'Use concise explanations with concrete examples.',
      ],
      home,
    );
    assert.equal(recUser.status, 0, recUser.stderr);
    const recUserJson = JSON.parse(recUser.stdout) as {
      ok: boolean;
      pending: false;
      record: { id: string; scope: string; key: string; text: string; source: string };
    };
    assert.equal(recUserJson.ok, true);
    assert.equal(recUserJson.pending, false);
    assert.equal(recUserJson.record.scope, 'user');
    assert.equal(recUserJson.record.key, 'response-style');
    assert.equal(recUserJson.record.source, 'user');

    // Updating the same key preserves its ID.
    const recUserUpdate = runCli(
      [
        '--project', projectA, 'memory', 'record',
        '--scope', 'user', '--key', 'response-style',
        '--text', 'Use concise explanations and exact metrics.',
      ],
      home,
    );
    assert.equal(recUserUpdate.status, 0, recUserUpdate.stderr);
    const recUserUpdateJson = JSON.parse(recUserUpdate.stdout) as {
      ok: boolean;
      record: { id: string; text: string };
    };
    assert.equal(recUserUpdateJson.ok, true);
    assert.equal(recUserUpdateJson.record.id, recUserJson.record.id);
    assert.equal(recUserUpdateJson.record.text, 'Use concise explanations and exact metrics.');

    // Record project-scoped entry (default scope is project).
    const recProj = runCli(
      [
        '--project', projectA, 'memory', 'record',
        '--key', 'training-environment',
        '--text', 'Use /opt/training-env/bin/python.',
      ],
      home,
    );
    assert.equal(recProj.status, 0, recProj.stderr);
    const recProjJson = JSON.parse(recProj.stdout) as {
      ok: boolean;
      record: { id: string; scope: string; key: string; text: string };
    };
    assert.equal(recProjJson.ok, true);
    assert.equal(recProjJson.record.scope, 'project');

    // List all, user-only, and project-only.
    const listAll = JSON.parse(runCli(['--project', projectA, 'memory', 'list', '--scope', 'all'], home).stdout) as {
      records: Array<{ scope: string; key: string; text: string }>;
      status: { scopes: Array<{ scope: string; records: number }> };
    };
    assert.equal(listAll.records.length, 2);
    assert.deepEqual(
      listAll.status.scopes.map(s => [s.scope, s.records]),
      [['user', 1], ['project', 1]],
    );

    // Search with positional words (matching docs/memory.md) and with --query.
    const searchPos = runCli(
      ['--project', projectA, 'memory', 'search', 'training', 'environment', '--scope', 'project'],
      home,
    );
    assert.equal(searchPos.status, 0, searchPos.stderr);
    const searchPosJson = JSON.parse(searchPos.stdout) as { records: Array<{ id: string; text: string }> };
    assert.equal(searchPosJson.records.length, 1);
    assert.equal(searchPosJson.records[0]?.id, recProjJson.record.id);

    const searchFlag = runCli(
      ['--project', projectA, 'memory', 'search', '--query', 'concise metrics', '--scope', 'user'],
      home,
    );
    assert.equal(searchFlag.status, 0, searchFlag.stderr);
    const searchFlagJson = JSON.parse(searchFlag.stdout) as { records: Array<{ id: string }> };
    assert.equal(searchFlagJson.records.length, 1);
    assert.equal(searchFlagJson.records[0]?.id, recUserJson.record.id);

    // Project B sees user scope, not Project A's project-scoped records.
    const listB = JSON.parse(runCli(['--project', projectB, 'memory', 'list', '--scope', 'all'], home).stdout) as {
      records: Array<{ scope: string; key: string }>;
    };
    assert.deepEqual(
      listB.records.map(r => [r.scope, r.key]),
      [['user', 'response-style']],
    );

    // Forget project-scoped record.
    const forgot = runCli(
      ['--project', projectA, 'memory', 'forget', recProjJson.record.id, '--scope', 'project'],
      home,
    );
    assert.equal(forgot.status, 0, forgot.stderr);
    assert.equal((JSON.parse(forgot.stdout) as { ok: boolean }).ok, true);

    const afterForget = JSON.parse(runCli(['--project', projectA, 'memory', 'list', '--scope', 'project'], home).stdout) as {
      records: unknown[];
    };
    assert.deepEqual(afterForget.records, []);

    // Forgetting a missing ID exits non-zero and prints ok: false.
    const missingForget = runCli(
      ['--project', projectA, 'memory', 'forget', recProjJson.record.id, '--scope', 'project'],
      home,
    );
    assert.equal(missingForget.status, 1);
    assert.match(missingForget.stdout, /"ok": false/);

    // Invalid scope, --scope all on writes, and unknown actions fail cleanly.
    assert.equal(runCli(['--project', projectA, 'memory', 'list', '--scope', 'invalid'], home).status, 1);
    assert.equal(
      runCli(['--project', projectA, 'memory', 'record', '--scope', 'all', '--key', 'k', '--text', 't'], home).status,
      1,
    );
    assert.equal(runCli(['--project', projectA, 'memory', 'unknown-action'], home).status, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('CLI returns failure when a memory write or forget receives a failed SQLite acknowledgement (corrupt sqlite regression)', () => {
  const base = mkdtempSync(join(tmpdir(), 'mlstack-cli-memory-corrupt-'));
  const project = join(base, 'project');
  const home = join(base, 'home');
  const memoryDir = join(home, 'memory');
  const dbPath = join(memoryDir, 'context.sqlite');
  mkdirSync(project);
  mkdirSync(memoryDir, { recursive: true });
  writeFileSync(dbPath, 'corrupt sqlite file');

  try {
    const record = runCli(
      ['--project', project, 'memory', 'record', '--key', 'style', '--text', 'Prefer concise answers'],
      home,
    );
    assert.equal(record.status, 1, `failed record must not exit 0: ${record.stdout} ${record.stderr}`);
    assert.match(record.stdout, /"ok": false/);

    const forget = runCli(
      ['--project', project, 'memory', 'forget', 'missing-id', '--scope', 'project'],
      home,
    );
    assert.equal(forget.status, 1, `failed forget must not exit 0: ${forget.stdout} ${forget.stderr}`);
    assert.match(forget.stdout, /"ok": false/);

    // Status reports the corrupt database error explicitly without overwriting the file.
    const status = runCli(['--project', project, 'memory', 'status'], home);
    assert.equal(status.status, 0, status.stderr);
    const statusJson = JSON.parse(status.stdout) as { stale: boolean; error?: string };
    assert.equal(statusJson.stale, true);
    assert.match(statusJson.error ?? '', /database/i);
    assert.equal(readFileSync(dbPath, 'utf8'), 'corrupt sqlite file');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
