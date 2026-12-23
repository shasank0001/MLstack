import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { approve, createStudy, Store } from '@mlstack/engine';
import { opInit, opProposeRun, runMlctl } from '@mlstack/cli';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const MLCTL_BIN = join(REPO_ROOT, 'dist', 'mlctl.js');

class StdioMcpClient {
  readonly proc: ChildProcessWithoutNullStreams;
  readonly rawStdoutLines: string[] = [];
  readonly stderrChunks: string[] = [];
  private readonly pending = new Map<string, (msg: Record<string, unknown>) => void>();
  private readonly onServerRequest?: (msg: Record<string, unknown>) => Record<string, unknown> | null;
  private nextId = 1;

  constructor(
    args: string[],
    options: { onServerRequest?: (msg: Record<string, unknown>) => Record<string, unknown> | null } = {},
  ) {
    this.onServerRequest = options.onServerRequest;
    this.proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', MLCTL_BIN, 'mcp', ...args], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stderr.on('data', chunk => {
      this.stderrChunks.push(chunk.toString('utf8'));
    });
    const rl = createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    rl.on('line', line => {
      if (!line.trim()) return;
      this.rawStdoutLines.push(line);
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed.method === 'string' && parsed.id !== undefined) {
        const reply = this.onServerRequest?.(parsed);
        if (reply) {
          this.proc.stdin.write(`${JSON.stringify(reply)}\n`);
        }
        return;
      }
      if (parsed.id !== undefined && parsed.id !== null) {
        const resolver = this.pending.get(String(parsed.id));
        if (resolver) {
          this.pending.delete(String(parsed.id));
          resolver(parsed);
        }
      }
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const payload: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        rejectReq(new Error(`Timed out waiting for MCP response to ${method} (stderr: ${this.stderrChunks.join('')})`));
      }, 10_000);
      this.pending.set(String(id), msg => {
        clearTimeout(timer);
        resolveReq(msg);
      });
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const payload: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async close(): Promise<number | null> {
    this.proc.stdin.end();
    return new Promise(resolveExit => {
      const timer = setTimeout(() => {
        this.proc.kill('SIGTERM');
      }, 4000);
      this.proc.once('exit', code => {
        clearTimeout(timer);
        resolveExit(code);
      });
    });
  }
}

function makeTempProject(work: string, name: string, initGit = false): string {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'train.mjs'),
    `import { writeFileSync } from 'node:fs';
const out = process.env.MLSTACK_METRICS_PATH;
writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.91, step: 1 }] }));
console.log('train_done=1');
`,
  );
  writeFileSync(join(dir, 'data.csv'), 'x,y\n1,2\n3,4\n');
  writeFileSync(join(dir, '.env'), 'API_KEY=secret-123\n');
  writeFileSync(join(dir, 'id_rsa'), 'PRIVATE KEY DATA\n');
  if (initGit) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@mlstack.local'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', 'train.mjs', 'data.csv'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  }
  return realpathSync(dir);
}

test('mlctl mcp stdio enforces tool allowlist, stdout purity, project_root pin, secret filtering, and human approval loop', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-stdio-mcp-')));
  const project = makeTempProject(work, 'proj', true);
  const other = makeTempProject(work, 'other', false);
  const symlinkRoot = join(work, 'proj-link');
  symlinkSync(project, symlinkRoot);

  const store = new Store(project);
  try {
    opInit(store);
  } finally {
    store.close();
  }
  const otherStore = new Store(other);
  try {
    opInit(otherStore);
  } finally {
    otherStore.close();
  }

  const client = new StdioMcpClient(['--project', project]);
  try {
    // 1. Initialize & protocol negotiation
    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    const initResult = init.result as { protocolVersion: string; instructions: string; serverInfo: { name: string } };
    assert.equal(initResult.protocolVersion, '2025-06-18');
    assert.equal(initResult.serverInfo.name, 'mlstack-mcp');
    assert.match(initResult.instructions, /project_root/);
    client.notify('notifications/initialized');

    // 2. Exact tool allowlist & zero forbidden/delegation tools
    const listed = await client.request('tools/list');
    const tools = (listed.result as { tools: Array<{ name: string; inputSchema: { required?: string[] } }> }).tools;
    const names = tools.map(t => t.name);
    assert.deepEqual(names, [
      'mlstack_status',
      'mlstack_study_readiness',
      'mlstack_study_create',
      'mlstack_run_propose',
      'mlstack_run_show',
      'mlstack_run_cancel',
      'mlstack_compare',
      'mlstack_run_diff',
      'mlstack_logs',
      'mlstack_study_report',
      'mlstack_dataset_inspect',
    ]);
    for (const tool of tools) {
      assert.equal(
        /approve|launch|unlock|apply|shell|exec|delegate|orchestrator|task_/i.test(tool.name),
        false,
        `Forbidden tool name in stdio MCP: ${tool.name}`,
      );
      assert.ok(tool.inputSchema.required?.includes('project_root'), `${tool.name} must require project_root`);
    }

    // 3. Project root pin, symlink root, .mlstack root rejections
    for (const badRoot of [other, symlinkRoot, join(project, '.mlstack'), '/']) {
      const res = await client.request('tools/call', {
        name: 'mlstack_status',
        arguments: { project_root: badRoot },
      });
      assert.equal((res.result as { isError: boolean }).isError, true, `Expected rejection for root ${badRoot}`);
    }

    // 4. Create interactive study & propose run
    const created = await client.request('tools/call', {
      name: 'mlstack_study_create',
      arguments: {
        project_root: project,
        title: 'Stdio MCP Study',
        hypothesis: 'Verify end-to-end stdio MCP workflow',
      },
    });
    const studyId = (created.result as { structuredContent: { study: { id: string; mode: string } } }).structuredContent.study.id;
    assert.equal((created.result as { structuredContent: { study: { mode: string } } }).structuredContent.study.mode, 'interactive');

    // Secret-path filtering at proposal time (artifacts, source_files, metrics_file)
    for (const badSpec of [
      { artifacts: ['.env'] },
      { source_files: ['id_rsa'] },
      { metrics_file: '.env.local' },
    ]) {
      const bad = await client.request('tools/call', {
        name: 'mlstack_run_propose',
        arguments: {
          project_root: project,
          study_id: studyId,
          name: 'secret-probe',
          command: [process.execPath, 'train.mjs'],
          metric: 'val_acc',
          direction: 'maximize',
          protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
          ...badSpec,
        },
      });
      assert.equal((bad.result as { isError: boolean }).isError, true, `Expected secret rejection for ${JSON.stringify(badSpec)}`);
    }

    // Valid proposal produces proposed run with 0 jobs & exact absolute human_approval.argv
    const propRes = await client.request('tools/call', {
      name: 'mlstack_run_propose',
      arguments: {
        project_root: project,
        study_id: studyId,
        name: 'baseline-1',
        command: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
        source_files: ['train.mjs'],
        seed: 7,
      },
    });
    const proposed = (propRes.result as {
      structuredContent: {
        proposed: boolean;
        approved: boolean;
        launched: boolean;
        run_id: string;
        human_approval: { required: boolean; argv: string[]; launch_argv: string[] };
      };
    }).structuredContent;
    assert.equal(proposed.proposed, true);
    assert.equal(proposed.approved, false);
    assert.equal(proposed.launched, false);
    assert.equal(proposed.human_approval.required, true);
    assert.equal(proposed.human_approval.argv[0], process.execPath);
    assert.equal(proposed.human_approval.argv[1], realpathSync(MLCTL_BIN));
    assert.deepEqual(proposed.human_approval.argv.slice(2), [
      'run',
      'approve',
      proposed.run_id,
      '--project',
      project,
      '--dialog',
      '--launch',
    ]);

    // Unapproved launch refuses
    await assert.rejects(
      () => runMlctl(['run', 'launch', proposed.run_id, '--project', project]),
      /approv/i,
    );

    // Inspect proposed run, diff, logs, and offline HTML report
    const showRes = await client.request('tools/call', {
      name: 'mlstack_run_show',
      arguments: { project_root: project, run_id: proposed.run_id, wait_seconds: 0 },
    });
    const showPayload = (showRes.result as {
      structuredContent: {
        project_root: string;
        outcomes: { process: { run_status: string }; ingestion: { status: string } };
      };
    }).structuredContent;
    assert.equal(showPayload.project_root, project);
    assert.equal(showPayload.outcomes.process.run_status, 'proposed');
    assert.equal(showPayload.outcomes.ingestion.status, 'pending');

    const diffRes = await client.request('tools/call', {
      name: 'mlstack_run_diff',
      arguments: { project_root: project, run_id: proposed.run_id },
    });
    assert.equal((diffRes.result as { structuredContent: { untrusted_output: boolean } }).structuredContent.untrusted_output, true);

    const reportRes = await client.request('tools/call', {
      name: 'mlstack_study_report',
      arguments: { project_root: project, study_id: studyId },
    });
    const reportPayload = (reportRes.result as { structuredContent: { path: string; bytes: number } }).structuredContent;
    assert.ok(existsSync(reportPayload.path));
    assert.ok(reportPayload.bytes > 200);
    assert.match(readFileSync(reportPayload.path, 'utf8'), /<!doctype html>/i);

    // 5. Coexistence: hold exclusive lock on workbench.sqlite + open writer Store on ledger.db
    const wbDbPath = join(work, 'workbench.sqlite');
    const wbDb = new DatabaseSync(wbDbPath);
    wbDb.exec('PRAGMA locking_mode = EXCLUSIVE; CREATE TABLE t(x INT); INSERT INTO t VALUES (1);');
    const writerStore = new Store(project);
    try {
      const coexStatus = await client.request('tools/call', {
        name: 'mlstack_status',
        arguments: { project_root: project },
      });
      assert.equal((coexStatus.result as { isError: boolean }).isError, false);
      assert.equal(
        (coexStatus.result as { structuredContent: { initialized: boolean } }).structuredContent.initialized,
        true,
      );
    } finally {
      writerStore.close();
      wbDb.close();
    }

    // 6. Every stdout line must be valid JSON-RPC 2.0
    assert.ok(client.rawStdoutLines.length >= 10);
    for (const line of client.rawStdoutLines) {
      const parsed = JSON.parse(line) as { jsonrpc?: string };
      assert.equal(parsed.jsonrpc, '2.0', `Non-JSON-RPC line on stdout: ${line}`);
    }
  } finally {
    const code = await client.close();
    assert.equal(code, 0);
    rmSync(work, { recursive: true, force: true });
  }
});

test('mlctl mcp respects client roots/list and never redirects uninitialized git worktrees to main ledger', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-stdio-roots-')));
  const mainRepo = makeTempProject(work, 'main-repo', true);
  const worktreeDir = join(work, 'wt-branch');
  execFileSync('git', ['worktree', 'add', '-b', 'feat-wt', worktreeDir], { cwd: mainRepo, stdio: 'ignore' });
  const realWorktree = realpathSync(worktreeDir);
  const uninitDir = makeTempProject(work, 'uninit-repo', false);
  const outsideRepo = makeTempProject(work, 'outside-repo', false);

  // Initialize mainRepo and outsideRepo, leave worktreeDir and uninitDir uninitialized.
  for (const dir of [mainRepo, outsideRepo]) {
    const s = new Store(dir);
    try {
      opInit(s);
      createStudy(s, 'Main Study', 'Check no worktree redirect');
    } finally {
      s.close();
    }
  }

  // Allowlist via client roots: only mainRepo, realWorktree, and uninitDir (NOT outsideRepo).
  let rootsRequested = false;
  const client = new StdioMcpClient([], {
    onServerRequest: msg => {
      if (msg.method === 'roots/list') {
        rootsRequested = true;
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            roots: [
              { uri: `file://${mainRepo}`, name: 'main' },
              { uri: `file://${realWorktree}`, name: 'wt' },
              { uri: `file://${uninitDir}`, name: 'uninit' },
            ],
          },
        };
      }
      return null;
    },
  });

  try {
    await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: { roots: { listChanged: true } },
      clientInfo: { name: 'roots-client', version: '1.0.0' },
    });
    client.notify('notifications/initialized');

    // Uninitialized git worktree returns git_worktree_of without redirecting or creating .mlstack
    const wtStatus = await client.request('tools/call', {
      name: 'mlstack_status',
      arguments: { project_root: realWorktree },
    });
    assert.equal(rootsRequested, true);
    const wtPayload = (wtStatus.result as {
      structuredContent: { initialized: boolean; git_worktree_of?: string; project_root: string };
    }).structuredContent;
    assert.equal(wtPayload.initialized, false);
    assert.equal(wtPayload.project_root, realWorktree);
    assert.equal(wtPayload.git_worktree_of, mainRepo);
    assert.equal(existsSync(join(realWorktree, '.mlstack')), false);

    // Uninitialized non-worktree repo returns initialized: false and does not create .mlstack
    const uninitStatus = await client.request('tools/call', {
      name: 'mlstack_status',
      arguments: { project_root: uninitDir },
    });
    const uninitPayload = (uninitStatus.result as {
      structuredContent: { initialized: boolean; git_worktree_of?: string };
    }).structuredContent;
    assert.equal(uninitPayload.initialized, false);
    assert.equal(uninitPayload.git_worktree_of, undefined);
    assert.equal(existsSync(join(uninitDir, '.mlstack')), false);

    // Proposing inside uninitialized worktree fails closed
    const wtPropose = await client.request('tools/call', {
      name: 'mlstack_study_create',
      arguments: { project_root: realWorktree, title: 'No', hypothesis: 'Should fail' },
    });
    assert.equal((wtPropose.result as { isError: boolean }).isError, true);

    // Initialized repo outside declared client roots is rejected
    const outsideStatus = await client.request('tools/call', {
      name: 'mlstack_status',
      arguments: { project_root: outsideRepo },
    });
    assert.equal((outsideStatus.result as { isError: boolean }).isError, true);

    // Initialized repo inside client roots succeeds
    const mainStatus = await client.request('tools/call', {
      name: 'mlstack_status',
      arguments: { project_root: mainRepo },
    });
    assert.equal((mainStatus.result as { isError: boolean }).isError, false);
    assert.equal((mainStatus.result as { structuredContent: { initialized: boolean } }).structuredContent.initialized, true);
  } finally {
    await client.close();
    rmSync(work, { recursive: true, force: true });
  }
});

test('detached worker launched via mlctl survives launcher process-group kill and completes metrics ingestion', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-worker-survive-')));
  const project = makeTempProject(work, 'repo', true);
  writeFileSync(
    join(project, 'slow_train.mjs'),
    `import { writeFileSync } from 'node:fs';
await new Promise(r => setTimeout(r, 900));
const out = process.env.MLSTACK_METRICS_PATH;
writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.875, step: 1 }] }));
console.log('survived_pgkill=1');
`,
  );

  let runId: string;
  const store = new Store(project);
  try {
    opInit(store);
    const study = createStudy(store, 'Survival Study', 'Worker survives parent pgrp SIGKILL');
    const proposed = opProposeRun(store, study.id, {
      name: 'pgkill-run',
      command: [process.execPath, 'slow_train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
      source_files: ['slow_train.mjs'],
      timeout_seconds: 30,
      seed: 1,
    });
    approve(store, proposed.id);
    runId = proposed.id;
  } finally {
    store.close();
  }

  try {
    // Launch mlctl in its own process group, then SIGKILL that entire launcher process group after launch returns.
    const launcher = spawn(
      process.execPath,
      [
        '-e',
        `import { execFileSync } from 'node:child_process';
execFileSync(${JSON.stringify(process.execPath)}, ['--disable-warning=ExperimentalWarning', ${JSON.stringify(MLCTL_BIN)}, 'run', 'launch', ${JSON.stringify(runId)}, '--project', ${JSON.stringify(project)}], { stdio: 'ignore' });
console.log('LAUNCHED');
setTimeout(() => {}, 10_000);`,
      ],
      { detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error('Launcher did not emit LAUNCHED')), 10_000);
      launcher.stdout.on('data', chunk => {
        if (chunk.toString('utf8').includes('LAUNCHED')) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      launcher.once('exit', code => {
        clearTimeout(timer);
        rejectReady(new Error(`Launcher exited prematurely with code ${code}`));
      });
    });

    // Kill the launcher's entire process group immediately.
    process.kill(-launcher.pid!, 'SIGKILL');

    // Poll via stdio MCP mlstack_run_show(wait_seconds=15) to verify worker survived & completed.
    const client = new StdioMcpClient(['--project', project]);
    try {
      await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      client.notify('notifications/initialized');
      const show = await client.request('tools/call', {
        name: 'mlstack_run_show',
        arguments: { project_root: project, run_id: runId, wait_seconds: 15 },
      });
      const payload = (show.result as {
        structuredContent: {
          settled: boolean;
          outcomes: { process: { run_status: string; exit_code: number }; ingestion: { status: string; points_count: number } };
        };
      }).structuredContent;
      assert.equal(payload.settled, true);
      assert.equal(payload.outcomes.process.run_status, 'completed');
      assert.equal(payload.outcomes.process.exit_code, 0);
      assert.equal(payload.outcomes.ingestion.status, 'complete');
      assert.equal(payload.outcomes.ingestion.points_count, 1);
    } finally {
      await client.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
