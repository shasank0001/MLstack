import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  classifyStorageFailure,
  createDaemonServer,
  History,
  writeDaemonRuntimeMetadata,
  type DaemonProviderRegistry,
} from '@mlstack/daemon';

test('History classifies database_locked, permissions, and schema failures into structured storageStatus', () => {
  const work = mkdtempSync(join(tmpdir(), 'mlstack-storage-status-'));
  const prevXdg = process.env.XDG_STATE_HOME;
  try {
    // Pure unit checks for classifyStorageFailure
    assert.equal(classifyStorageFailure(new Error('SQLITE_BUSY: database is locked'), '/a/b.sqlite').reason, 'database_locked');
    assert.equal(classifyStorageFailure(new Error('EACCES: permission denied'), '/a/b.sqlite').reason, 'permissions');
    assert.equal(classifyStorageFailure(new Error('Unsupported workbench schema'), '/a/b.sqlite').reason, 'schema');

    // 1. database_locked with another live PID recorded in daemon-runtime.json
    const lockState = join(work, 'xdg-lock');
    const mlstackDir = join(lockState, 'mlstack');
    mkdirSync(mlstackDir, { recursive: true, mode: 0o700 });
    process.env.XDG_STATE_HOME = lockState;
    const lockDbPath = join(mlstackDir, 'workbench.sqlite');
    const holder = new History(join(work, 'repo-lock'), 'tok-holder');
    try {
      assert.equal(holder.storageStatus.mode, 'persistent');
      assert.equal(holder.storageStatus.file_path, lockDbPath);
      holder.db.exec('BEGIN EXCLUSIVE');
      writeDaemonRuntimeMetadata({
        instance_id: 'fake-other-daemon',
        pid: process.ppid,
        url: 'http://127.0.0.1:4999',
        host: '127.0.0.1',
        port: 4999,
        auth_version: 1,
        coordinator_token: 'c'.repeat(32),
        started_at: new Date().toISOString(),
        project_root: null,
        headless: true,
      });

      const blocked = new History(join(work, 'repo-lock'), 'tok-blocked');
      try {
        assert.equal(blocked.storageStatus.mode, 'temporary');
        assert.equal(blocked.storageStatus.reason, 'database_locked');
        assert.equal(blocked.storageStatus.file_path, lockDbPath);
        assert.equal(blocked.storageStatus.lock_holder_pid, process.ppid);
        assert.match(blocked.warning ?? '', /Temporary session/);
      } finally {
        blocked.db.close();
      }
      holder.db.exec('ROLLBACK');
    } finally {
      holder.db.close();
    }

    // 2. permissions (in-repo XDG_STATE_HOME and bad 0644 file mode)
    const repoPerm = join(work, 'repo-perm');
    mkdirSync(repoPerm, { recursive: true });
    process.env.XDG_STATE_HOME = join(repoPerm, 'inside');
    const inRepo = new History(repoPerm, 'tok');
    try {
      assert.equal(inRepo.storageStatus.mode, 'temporary');
      assert.equal(inRepo.storageStatus.reason, 'permissions');
    } finally {
      inRepo.db.close();
    }

    const permState = join(work, 'xdg-perm');
    const permDir = join(permState, 'mlstack');
    mkdirSync(permDir, { recursive: true, mode: 0o700 });
    const permDb = join(permDir, 'workbench.sqlite');
    writeFileSync(permDb, '');
    chmodSync(permDb, 0o644);
    process.env.XDG_STATE_HOME = permState;
    const badMode = new History(join(work, 'repo-other'), 'tok');
    try {
      assert.equal(badMode.storageStatus.mode, 'temporary');
      assert.equal(badMode.storageStatus.reason, 'permissions');
      assert.equal(badMode.storageStatus.file_path, permDb);
    } finally {
      badMode.db.close();
    }

    // 3. schema (unsupported user_version=99 leaves original DB untouched)
    const schemaState = join(work, 'xdg-schema');
    const schemaDir = join(schemaState, 'mlstack');
    mkdirSync(schemaDir, { recursive: true, mode: 0o700 });
    const schemaDb = join(schemaDir, 'workbench.sqlite');
    const future = new DatabaseSync(schemaDb);
    future.exec('PRAGMA user_version=99');
    future.close();
    chmodSync(schemaDb, 0o600);
    const before = readFileSync(schemaDb);
    process.env.XDG_STATE_HOME = schemaState;
    const badSchema = new History(join(work, 'repo-schema'), 'tok');
    try {
      assert.equal(badSchema.storageStatus.mode, 'temporary');
      assert.equal(badSchema.storageStatus.reason, 'schema');
      assert.equal(badSchema.storageStatus.file_path, schemaDb);
      assert.deepEqual(readFileSync(schemaDb), before);
    } finally {
      badSchema.db.close();
    }
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
    rmSync(work, { recursive: true, force: true });
  }
});

test('projectless daemon serves global /api/providers, /api/providers/:id/check, and storage_status on /api/health and /api/projects', async () => {
  const work = mkdtempSync(join(tmpdir(), 'mlstack-global-providers-'));
  const prevXdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(work, 'xdg-state');
  let verified = false;
  const registry: DaemonProviderRegistry = {
    defaultProviderId: () => 'claude',
    hasProvider: id => id === 'claude',
    listProviders: () => [
      {
        id: 'claude',
        label: 'Claude Code',
        kind: 'claude',
        available: true,
        installed: true,
        signedIn: verified ? 'yes' : 'unknown',
        verified,
        checkedAt: verified ? '2026-12-20T00:00:00.000Z' : null,
        signInCommand: 'claude auth login',
        authState: verified ? 'ready' : 'unverified',
        detail: verified ? 'Verified' : 'Not verified yet',
        action: null,
        sessionConfig: verified
          ? {
              currentModel: 'claude-sonnet-4-6',
              models: [{ value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
              currentEffort: 'medium',
              effortConfigId: 'effort',
              efforts: [{ value: 'medium', name: 'Medium' }],
              effortsByModel: { 'claude-sonnet-4-6': ['medium'] },
            }
          : null,
      },
    ],
    resolveProvider: id =>
      !id || id === 'claude'
        ? { id: 'claude', label: 'Claude Code', kind: 'claude', available: true, detail: '', action: null, adapter: null }
        : null,
    getAdapter: () => null,
    checkProvider: async id => {
      verified = true;
      return {
        providerId: id || 'claude',
        ok: true,
        state: 'ready',
        installed: true,
        signedIn: 'yes',
        verified: true,
        checkedAt: '2026-12-20T00:00:00.000Z',
        signInCommand: 'claude auth login',
        detail: 'Verified',
        action: null,
        sessionConfig: {
          currentModel: 'claude-sonnet-4-6',
          models: [{ value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
          currentEffort: 'medium',
          effortConfigId: 'effort',
          efforts: [{ value: 'medium', name: 'Medium' }],
          effortsByModel: { 'claude-sonnet-4-6': ['medium'] },
        },
      };
    },
  };

  const adminToken = 'g'.repeat(40);
  const daemon = await createDaemonServer({
    projectRoot: null,
    port: 0,
    adminToken,
    browserLocal: false,
    providerRegistry: registry,
    publishRuntimeFile: false,
  });

  try {
    const headers = { 'X-MLStack-Token': adminToken };
    const health = (await (await fetch(`${daemon.url}/api/health`, { headers })).json()) as {
      storage_status: { mode: string };
    };
    assert.equal(health.storage_status.mode, 'persistent');

    const projects = (await (await fetch(`${daemon.url}/api/projects`, { headers })).json()) as {
      storage_status: { mode: string };
    };
    assert.equal(projects.storage_status.mode, 'persistent');

    const list1 = (await (await fetch(`${daemon.url}/api/providers`, { headers })).json()) as {
      providers: Array<{ id: string; verified: boolean; signedIn: string; signInCommand: string; authState: string }>;
    };
    assert.equal(list1.providers[0]?.authState, 'unverified');
    assert.equal(list1.providers[0]?.verified, false);
    assert.equal(list1.providers[0]?.signedIn, 'unknown');
    assert.equal(list1.providers[0]?.signInCommand, 'claude auth login');

    const checkRes = (await (
      await fetch(`${daemon.url}/api/providers/claude/check`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).json()) as {
      ok: boolean;
      verified: boolean;
      signed_in: string;
      sign_in_command: string;
      provider: { verified: boolean; sessionConfig: { models: Array<{ value: string }> } };
    };
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.verified, true);
    assert.equal(checkRes.signed_in, 'yes');
    assert.equal(checkRes.sign_in_command, 'claude auth login');
    assert.equal(checkRes.provider.verified, true);
    assert.equal(checkRes.provider.sessionConfig.models[0]?.value, 'claude-sonnet-4-6');
  } finally {
    await daemon.close();
    if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevXdg;
    rmSync(work, { recursive: true, force: true });
  }
});
