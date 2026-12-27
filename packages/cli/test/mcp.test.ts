import { compare, promoteCandidate, propose, ingest, runDirectory, saveCheckpoint, setStudyStatus, freezeFinalists, previewExperimentProposal, proposeStudyUnlock } from '@mlstack/engine';
import { buildStructuredReportEvidence, buildDecisionReportPreview, buildStudyStatePacket } from '@mlstack/autonomy';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { runInNewContext } from 'node:vm';
import { adoptBaselineRun, approve, buildWorkerSpawnSpec, createStudy, importExternalRun, probeSandboxCapabilities, Store } from '@mlstack/engine';
import { assertSafeMcpCatalog, opInit, opProposeRun, runMlctl, sanitizePublicLogText } from '@mlstack/cli';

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
    const tools = (
      listed.result as {
        tools: Array<{
          name: string;
          inputSchema: { required?: string[] };
          annotations?: { readOnlyHint?: boolean };
          _meta?: { ui?: { visibility?: string[] } };
        }>;
      }
    ).tools;
    const names = tools.map(t => t.name);
    assert.deepEqual(names, [
      'mlstack_status',
      'mlstack_doctor',
      'mlstack_study_readiness',
      'mlstack_study_show',
      'mlstack_study_create',
      'mlstack_study_control',
      'mlstack_study_protocol_change_propose',
      'mlstack_run_preview',
      'mlstack_run_propose',
      'mlstack_run_show',
      'mlstack_run_tree',
      'mlstack_run_metrics',
      'mlstack_report_data',
      'mlstack_run_import',
      'mlstack_checkpoint_eval',
      'mlstack_run_cancel',
      'mlstack_compare',
      'mlstack_decision_preview',
      'mlstack_run_diff',
      'mlstack_logs',
      'mlstack_events',
      'mlstack_challenge_status',
      'mlstack_run_diagnostics',
      'mlstack_study_delta',
      'mlstack_study_next_packet',
      'mlstack_decision_report',
      'mlstack_memory',
      'mlstack_study_report',
      'mlstack_dataset_inspect',
      'mlstack_workspace_files',
      'mlstack_workspace_diff',
      'mlstack_study_contract_preview',
    ]);
    for (const tool of tools) {
      assert.equal(
        /approve|launch|unlock|apply|shell|exec|delegate|orchestrator|task_/i.test(tool.name),
        false,
        `Forbidden tool name in stdio MCP: ${tool.name}`,
      );
      assert.ok(tool.inputSchema.required?.includes('project_root'), `${tool.name} must require project_root`);
      assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `${tool.name} must set readOnlyHint`);
      assert.ok(
        Array.isArray(tool._meta?.ui?.visibility) && tool._meta.ui.visibility.length > 0,
        `${tool.name} must declare explicit _meta.ui.visibility`,
      );
    }

    // 3. Project root pin, symlink root, .mlstack root rejections
    for (const badRoot of [other, symlinkRoot, join(project, '.mlstack'), '/']) {
      const res = await client.request('tools/call', {
        name: 'mlstack_status',
        arguments: { project_root: badRoot },
      });
      assert.equal((res.result as { isError: boolean }).isError, true, `Expected rejection for root ${badRoot}`);
    }

    // 3b. R2 scoped read-only workspace tools (mlstack_workspace_files & mlstack_workspace_diff) over stdio JSON-RPC
    const wsFilesRes = await client.request('tools/call', {
      name: 'mlstack_workspace_files',
      arguments: { project_root: project, scope: 'all' },
    });
    const wsFilesResult = wsFilesRes.result as {
      isError: boolean;
      structuredContent: { files: Array<{ path: string }> };
    };
    assert.equal(wsFilesResult.isError, false);
    assert.equal(
      wsFilesResult.structuredContent.files.some(f => f.path === '.env' || f.path.includes('.mlstack')),
      false,
      'mlstack_workspace_files must exclude .env and .mlstack',
    );
    const wsDiffRes = await client.request('tools/call', {
      name: 'mlstack_workspace_diff',
      arguments: { project_root: project },
    });
    const wsDiffResult = wsDiffRes.result as {
      isError: boolean;
      structuredContent: { untrusted_output: boolean; patch: string };
    };
    assert.equal(wsDiffResult.isError, false);
    assert.equal(wsDiffResult.structuredContent.untrusted_output, true);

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
    const reportHtml = readFileSync(reportPayload.path, 'utf8');
    assert.match(reportHtml, /<!doctype html>/i);
    // Self-contained report invariant (safe for T3 Code html_preview without network access)
    assert.doesNotMatch(reportHtml, /https?:\/\/|<script\b|<link\b|@import\b/i);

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

test('Phase 7B: approve --dialog --launch, decline cooldown memory, mlstack_run_cancel, log token redaction, and systemd-scope spec', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-phase7b-')));
  const project = makeTempProject(work, 'repo', true);
  writeFileSync(
    join(project, 'long_train.mjs'),
    `import { writeFileSync } from 'node:fs';
console.log('epoch=1 loss=0.42 val_acc=0.91');
console.log('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789');
console.log('aws=AKIAIOSFODNN7EXAMPLE hf=hf_abcdefghijklmnopqrstuvwxyz1234');
await new Promise(r => setTimeout(r, 15_000));
writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.91, step: 1 }] }));
`,
  );

  let studyId: string;
  let runId: string;
  const store = new Store(project);
  try {
    opInit(store);
    const study = createStudy(store, 'Phase 7B Study', 'Verify approve --launch, cooldown, and cancel');
    studyId = study.id;
    const proposed = opProposeRun(store, studyId, {
      name: 'cancelable-run',
      command: [process.execPath, 'long_train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
      source_files: ['long_train.mjs'],
      timeout_seconds: 30,
      seed: 3,
    });
    runId = proposed.id;
  } finally {
    store.close();
  }

  try {
    // 1. Decline memory & cooldown: repeat approve on unchanged spec+source refuses without reopening dialog
    let dialogCalls = 0;
    await assert.rejects(
      () =>
        runMlctl(['run', 'approve', runId, '--project', project, '--dialog', '--launch'], {
          dialogRunner: async () => {
            dialogCalls += 1;
            return false;
          },
        }),
      /declined/i,
    );
    assert.equal(dialogCalls, 1);

    await assert.rejects(
      () =>
        runMlctl(['run', 'approve', runId, '--project', project, '--dialog', '--launch'], {
          dialogRunner: async () => {
            dialogCalls += 1;
            return true;
          },
        }),
      /recently declined/i,
    );
    assert.equal(dialogCalls, 1, 'Cooldown must refuse without invoking dialogRunner');

    // Editing the covered source file changes the digest, allowing a fresh review & combined approve+launch
    writeFileSync(
      join(project, 'long_train.mjs'),
      `// revised source
import { writeFileSync } from 'node:fs';
console.log('epoch=1 loss=0.42 val_acc=0.91');
console.log('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789');
console.log('aws=AKIAIOSFODNN7EXAMPLE hf=hf_abcdefghijklmnopqrstuvwxyz1234');
await new Promise(r => setTimeout(r, 15_000));
writeFileSync(process.env.MLSTACK_METRICS_PATH, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.91, step: 1 }] }));
`,
    );

    const launched = await runMlctl(['run', 'approve', runId, '--project', project, '--dialog', '--launch'], {
      dialogRunner: async msg => {
        dialogCalls += 1;
        assert.match(msg, /Command argv/);
        assert.match(msg, new RegExp(project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        return true;
      },
    });
    assert.equal(dialogCalls, 2);
    assert.equal(launched.code, 0);
    const launchedOut = launched.output as { approved: boolean; launched: boolean; job: { id: string } };
    assert.equal(launchedOut.approved, true);
    assert.equal(launchedOut.launched, true);
    assert.ok(launchedOut.job.id.startsWith('job-'));

    // 2. Cancel active run via stdio MCP `mlstack_run_cancel` and verify log redaction
    const client = new StdioMcpClient(['--project', project]);
    try {
      await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      client.notify('notifications/initialized');

      // Give the worker a moment to start and write initial stdout
      await new Promise(r => setTimeout(r, 400));
      const cancelRes = await client.request('tools/call', {
        name: 'mlstack_run_cancel',
        arguments: { project_root: project, run_id: runId },
      });
      assert.equal((cancelRes.result as { isError: boolean }).isError, false);
      assert.equal(
        (cancelRes.result as { structuredContent: { cancel_requested: boolean } }).structuredContent.cancel_requested,
        true,
      );

      // Wait for cooperative cancellation to settle
      const settledRes = await client.request('tools/call', {
        name: 'mlstack_run_show',
        arguments: { project_root: project, run_id: runId, wait_seconds: 15 },
      });
      const settledPayload = (settledRes.result as {
        structuredContent: { settled: boolean; outcomes: { process: { run_status: string } } };
      }).structuredContent;
      assert.equal(settledPayload.settled, true);
      assert.equal(settledPayload.outcomes.process.run_status, 'cancelled');

      const logsRes = await client.request('tools/call', {
        name: 'mlstack_logs',
        arguments: { project_root: project, run_id: runId },
      });
      const logsPayload = (logsRes.result as {
        structuredContent: { untrusted_output: boolean; stdout: { text: string } };
      }).structuredContent;
      assert.equal(logsPayload.untrusted_output, true);
      assert.match(logsPayload.stdout.text, /epoch=1 loss=0\.42 val_acc=0\.91/);
      assert.doesNotMatch(logsPayload.stdout.text, /AKIAIOSFODNN7EXAMPLE/);
      assert.doesNotMatch(logsPayload.stdout.text, /hf_abcdefghijklmnopqrstuvwxyz1234/);
      assert.doesNotMatch(logsPayload.stdout.text, /eyJhbGciOiJIUzI1Ni/);
    } finally {
      await client.close();
    }

    // 3. Direct sanitizer checks (PEM, OpenAI/Anthropic, Slack, Google, GitHub, normal ML logs preserved)
    const sample = [
      'epoch=59 loss=0.248166 val_accuracy=0.9688',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAn\n-----END RSA PRIVATE KEY-----',
      'openai=' + 'sk-proj' + '-1234567890abcdef1234567890',
      'gcp=' + 'AIzaSy' + 'D-1234567890abcdefghijklmnopqrs',
      'slack=' + ['xoxb', '123456789012', '123456789012', 'abcdefghijklmnop'].join('-'),
      'gh=' + 'gho' + '_abcdefghijklmnopqrstuvwxyz123456',
    ].join('\n');
    const redacted = sanitizePublicLogText(sample);
    assert.match(redacted, /epoch=59 loss=0\.248166 val_accuracy=0\.9688/);
    assert.match(redacted, /\[redacted-private-key\]/);
    assert.doesNotMatch(redacted, /MIIEowIBAAKCAQEAn|sk-proj-|AIzaSyD-|xoxb-|gho_/);

    // 4. Optional systemd-run worker spawn spec checks
    const directSpec = buildWorkerSpawnSpec('/abs/worker.js', project, 'job-123', { useSystemdScope: false });
    assert.equal(directSpec.mode, 'direct');
    assert.equal(directSpec.command, process.execPath);

    const scopeSpec = buildWorkerSpawnSpec('/abs/worker.js', project, 'job-123', {
      useSystemdScope: true,
      systemdAvailable: true,
    });
    assert.equal(scopeSpec.mode, 'systemd-scope');
    assert.equal(scopeSpec.command, 'systemd-run');
    assert.deepEqual(scopeSpec.args.slice(0, 6), ['--user', '--scope', '--quiet', '--unit', 'mlstack-worker-job-123', '--']);

    assert.throws(
      () => buildWorkerSpawnSpec('/abs/worker.js', project, 'job-123', { useSystemdScope: true, systemdAvailable: false }),
      /systemd-run --user --scope/,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('Phase 7C regressions: roots/list fail-closed & coalescing, command-arg secret checks, cross-run decline cooldown, atomic approve+launch, ML log preservation, and optional systemd scope', async t => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-phase7c-')));
  const project = makeTempProject(work, 'repo', true);

  const store = new Store(project);
  let studyId: string;
  try {
    opInit(store);
    studyId = createStudy(store, 'Phase 7C Study', 'Regression coverage for P1 and P2 findings').id;
  } finally {
    store.close();
  }

  try {
    // 1. roots/list fail-closed when client returns [] or errors, coalescing concurrent calls, and recovering on list_changed
    let rootsReqCount = 0;
    let rootsMode: 'empty' | 'error' | 'allow' = 'empty';
    const rootsClient = new StdioMcpClient([], {
      onServerRequest: msg => {
        if (msg.method !== 'roots/list') return null;
        rootsReqCount += 1;
        if (rootsMode === 'error') {
          return { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'roots unavailable' } };
        }
        if (rootsMode === 'empty') {
          return { jsonrpc: '2.0', id: msg.id, result: { roots: [] } };
        }
        return { jsonrpc: '2.0', id: msg.id, result: { roots: [{ uri: `file://${project}`, name: 'repo' }] } };
      },
    });
    try {
      await rootsClient.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: { roots: { listChanged: true } },
        clientInfo: { name: 't', version: '1' },
      });
      rootsClient.notify('notifications/initialized');

      // Concurrent calls when client returns [] must fail closed AND coalesce into 1 roots/list RPC.
      const [r1, r2] = await Promise.all([
        rootsClient.request('tools/call', { name: 'mlstack_status', arguments: { project_root: project } }),
        rootsClient.request('tools/call', { name: 'mlstack_status', arguments: { project_root: project } }),
      ]);
      assert.equal((r1.result as { isError: boolean }).isError, true);
      assert.equal((r2.result as { isError: boolean }).isError, true);
      assert.equal(rootsReqCount, 1, 'Concurrent calls should coalesce roots/list RPC');

      // On RPC error, fail closed and keep rootsDirty=true so recovery works when client succeeds.
      rootsMode = 'error';
      rootsClient.notify('notifications/roots/list_changed');
      const errRes = await rootsClient.request('tools/call', {
        name: 'mlstack_status',
        arguments: { project_root: project },
      });
      assert.equal((errRes.result as { isError: boolean }).isError, true);

      // Without another list_changed, server retries roots/list because prior attempt failed; now succeeds.
      rootsMode = 'allow';
      const okRes = await rootsClient.request('tools/call', {
        name: 'mlstack_status',
        arguments: { project_root: project },
      });
      assert.equal((okRes.result as { isError: boolean }).isError, false);
      assert.equal((okRes.result as { structuredContent: { initialized: boolean } }).structuredContent.initialized, true);

      // Malformed JSON-RPC frame (id without method/result/error) returns -32600 instead of being dropped.
      const malformed = await new Promise<Record<string, unknown>>(resolveMsg => {
        const prevLen = rootsClient.rawStdoutLines.length;
        rootsClient.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 9999 })}\n`);
        const iv = setInterval(() => {
          if (rootsClient.rawStdoutLines.length > prevLen) {
            clearInterval(iv);
            resolveMsg(JSON.parse(rootsClient.rawStdoutLines.at(-1)!) as Record<string, unknown>);
          }
        }, 20);
      });
      assert.equal((malformed.error as { code: number }).code, -32600);
    } finally {
      await rootsClient.close();
    }

    // 2. Explicit source_files must NOT bypass command-arg secret/.mlstack rejection (including -f=.env)
    const s2 = new Store(project);
    try {
      for (const badCmd of [
        [process.execPath, 'train.mjs', '--env', '.env'],
        [process.execPath, 'train.mjs', '-f=.env'],
        [process.execPath, 'train.mjs', 'id_rsa'],
        [process.execPath, 'train.mjs', '.mlstack/ledger.db'],
      ]) {
        assert.throws(
          () =>
            opProposeRun(s2, studyId, {
              name: 'bypass-attempt',
              command: badCmd,
              metric: 'val_acc',
              direction: 'maximize',
              protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
              timeout_seconds: 30,
              source_files: ['train.mjs'],
            }),
          /private state|protected or secret/i,
          `Expected command-arg rejection for ${JSON.stringify(badCmd)}`,
        );
      }

      // 3. Cross-run digest-keyed decline cooldown: re-proposing identical spec+source under new runId stays cooled down
      const specBase = {
        name: 'dup-decline-run',
        command: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize' as const,
        protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
        timeout_seconds: 30,
        source_files: ['train.mjs'],
        seed: 11,
      };
      const runA = opProposeRun(s2, studyId, specBase);
      const runB = opProposeRun(s2, studyId, specBase);
      s2.close();

      let dialogs = 0;
      await assert.rejects(
        () =>
          runMlctl(['run', 'approve', runA.id, '--project', project, '--dialog', '--launch'], {
            dialogRunner: async () => {
              dialogs += 1;
              return false;
            },
          }),
        /declined/i,
      );
      assert.equal(dialogs, 1);

      await assert.rejects(
        () =>
          runMlctl(['run', 'approve', runB.id, '--project', project, '--dialog', '--launch'], {
            dialogRunner: async () => {
              dialogs += 1;
              return true;
            },
          }),
        /recently declined/i,
      );
      assert.equal(dialogs, 1, 'Re-proposing identical spec+source must stay blocked by decline cooldown');

      // 4. Pre-launch precondition check before Zenity: stale existing metrics_file fails with 0 dialogs and leaves run proposed
      writeFileSync(join(project, 'existing-metrics.json'), '{"schema_version":1,"metrics":[]}\n');
      const s3 = new Store(project);
      let staleRunId: string;
      try {
        staleRunId = opProposeRun(s3, studyId, {
          ...specBase,
          name: 'stale-metrics-precheck',
          metrics_file: 'existing-metrics.json',
          seed: 12,
        }).id;
      } finally {
        s3.close();
      }
      await assert.rejects(
        () =>
          runMlctl(['run', 'approve', staleRunId, '--project', project, '--dialog', '--launch'], {
            dialogRunner: async () => {
              dialogs += 1;
              return true;
            },
          }),
        /Metrics output already exists/i,
      );
      assert.equal(dialogs, 1, 'Precondition failure must abort before opening Zenity');
      const s4 = new Store(project, { readOnly: true });
      try {
        assert.equal(s4.run(staleRunId).status, 'proposed');
      } finally {
        s4.close();
      }
    } finally {
      try { s2.close(); } catch { /* already closed */ }
    }

    // 5. Log sanitizer preserves ML/LLM tokens & English "basic" while redacting truncated PEMs, Authorization Basic, and DB URLs
    const mlLogs = [
      'pad_token=0 eos_token=2 bos_token=1 loss_per_token=1.842 max_tokens=512',
      'Running basic benchmark on Basic ResNet-18: basic training complete',
      'Authorization: Basic dXNlcjpwYXNzMTIzNDU=',
      'postgres://admin:supersecret@db.internal:5432/mlstack',
      '-----BEGIN PRIVATE KEY-----\nTRUNCATED_START_SECRET_BYTES_12345',
    ].join('\n');
    const cleanLogs = sanitizePublicLogText(mlLogs);
    assert.match(cleanLogs, /pad_token=0 eos_token=2 bos_token=1 loss_per_token=1\.842 max_tokens=512/);
    assert.match(cleanLogs, /Running basic benchmark on Basic ResNet-18: basic training complete/);
    assert.doesNotMatch(cleanLogs, /dXNlcjpwYXNzMTIzNDU=|supersecret|TRUNCATED_START_SECRET_BYTES_12345/);

    const truncEnd = sanitizePublicLogText(
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ\n-----END RSA PRIVATE KEY-----\nepoch=5 loss=0.31',
    );
    assert.doesNotMatch(truncEnd, /MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ/);
    assert.match(truncEnd, /epoch=5 loss=0\.31/);

    await t.test('worker runs inside a systemd user scope', async t => {
      try {
        execFileSync('systemd-run', ['--user', '--scope', '--quiet', '--property=TasksMax=64', '--', 'true'],
          { timeout: 5000, stdio: 'ignore' });
      } catch {
        return t.skip('Host cannot create systemd user scopes');
      }
      assert.equal(probeSandboxCapabilities(true).systemdScope, true);
      const s5 = new Store(project);
      let scopeRunId: string;
      try {
        const r = opProposeRun(s5, studyId, {
          name: 'systemd-scope-e2e',
          command: [process.execPath, '--input-type=module', '-e', `
            import { readFileSync } from 'node:fs';
            const groups = readFileSync('/proc/self/cgroup', 'utf8');
            if (!groups.includes('/mlstack-worker-')) throw new Error('Missing MLStack worker scope');
            await import('./train.mjs');
          `],
          metric: 'val_acc',
          direction: 'maximize',
          protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
          source_files: ['train.mjs'],
          timeout_seconds: 30,
          seed: 19,
        });
        approve(s5, r.id);
        scopeRunId = r.id;
      } finally {
        s5.close();
      }
      const prevScopeEnv = process.env.MLSTACK_WORKER_SYSTEMD_SCOPE;
      process.env.MLSTACK_WORKER_SYSTEMD_SCOPE = '1';
      try {
        const launchRes = await runMlctl(['run', 'launch', scopeRunId, '--project', project]);
        assert.equal(launchRes.code, 0);
        const waitRes = await runMlctl(['run', 'wait', scopeRunId, '--project', project, '--timeout', '15']);
        assert.equal(waitRes.code, 0);
        const waited = waitRes.output as { run: { status: string; ingestion: string } };
        assert.equal(waited.run.status, 'completed');
        assert.equal(waited.run.ingestion, 'complete');
      } finally {
        if (prevScopeEnv === undefined) delete process.env.MLSTACK_WORKER_SYSTEMD_SCOPE;
        else process.env.MLSTACK_WORKER_SYSTEMD_SCOPE = prevScopeEnv;
      }
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('Phase 8A.1: read-only MCP tools (doctor, study_show, run_tree, run_metrics, decision_preview, events), visibility & catalog safety', async () => {
  // Catalog-level guard rejects forbidden names and app-visible write tools
  assert.throws(
    () =>
      assertSafeMcpCatalog([
        {
          name: 'mlstack_study_unlock_propose',
          description: 'bad',
          requiredScope: 'write',
          annotations: { readOnlyHint: false },
          _meta: { ui: { visibility: ['model'] } },
          inputSchema: { type: 'object' },
        },
      ]),
    /forbidden/i,
  );
  assert.throws(
    () =>
      assertSafeMcpCatalog([
        {
          name: 'mlstack_mutating_widget',
          description: 'bad',
          requiredScope: 'write',
          annotations: { readOnlyHint: false },
          _meta: { ui: { visibility: ['model', 'app'] } },
          inputSchema: { type: 'object' },
        },
      ]),
    /strictly read-only/i,
  );

  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-8a1-')));
  try {
    const project = makeTempProject(work, 'proj', true);
    const s = new Store(project);
    let studyId: string;
    let runId: string;
    try {
      opInit(s);
      studyId = createStudy(s, 'Phase 8A.1 Study', 'Verify read-only MCP tools').id;
      const proposed = opProposeRun(s, studyId, {
        name: 'baseline-8a1',
        command: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
        source_files: ['train.mjs'],
        timeout_seconds: 30,
        seed: 7,
      });
      approve(s, proposed.id);
      runId = proposed.id;
    } finally {
      s.close();
    }

    // Launch and wait for run completion
    await runMlctl(['run', 'launch', runId, '--project', project]);
    const waited = await runMlctl(['run', 'wait', runId, '--project', project, '--timeout', '15']);
    assert.equal(waited.code, 0);

    // CLI mlctl doctor works read-only
    const cliDoc = await runMlctl(['doctor', '--project', project]);
    assert.equal(cliDoc.code, 0);
    const docOut = cliDoc.output as { machine: { hostname: string }; project: { initialized: boolean }; git: { is_repo: boolean } };
    assert.ok(docOut.machine.hostname.length > 0);
    assert.equal(docOut.project.initialized, true);
    assert.equal(docOut.git.is_repo, true);

    const client = new StdioMcpClient(['--project', project]);
    try {
      await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      client.notify('notifications/initialized');

      // Verify visibility contract in tools/list
      const listRes = await client.request('tools/list');
      const tools = (
        listRes.result as {
          tools: Array<{
            name: string;
            annotations: { readOnlyHint: boolean };
            _meta: { ui: { visibility: string[] } };
          }>;
        }
      ).tools;
      const byName = new Map(tools.map(t => [t.name, t]));
      assert.deepEqual(byName.get('mlstack_run_metrics')?._meta.ui.visibility, ['model', 'app']);
      assert.deepEqual(byName.get('mlstack_report_data')?._meta.ui.visibility, ['model', 'app']);
      assert.deepEqual(byName.get('mlstack_run_preview')?._meta.ui.visibility, ['model', 'app']);
      assert.equal(byName.get('mlstack_run_preview')?.annotations.readOnlyHint, true);
      assert.deepEqual(byName.get('mlstack_run_propose')?._meta.ui.visibility, ['model']);

      // Verify mlstack_run_preview returns actionable field-specific corrections for unsupported execution fields without mutating state.
      const prevRes = await client.request('tools/call', {
        name: 'mlstack_run_preview',
        arguments: {
          project_root: project,
          study_id: studyId,
          proposal: {
            name: 'bad-args-preview',
            purpose: 'exploration',
            seed: 9,
            args: ['--width-mult', '2.0'],
            hypothesis: 'Should reject args while keeping hypothesis as metadata',
          },
        },
      });
      const prevPayload = prevRes.result as {
        isError: boolean;
        content: Array<{ type: string; text: string }>;
        structuredContent: {
          preview: {
            eligible: boolean;
            errors: Array<{ code: string; field?: string }>;
            corrections: string[];
            annotations: { hypothesis?: string } | null;
          };
        };
      };
      assert.equal(prevPayload.isError, false);
      assert.match(prevPayload.content[0]?.text ?? '', /Proposal preview .*eligible=false.*errors=/);
      assert.equal(prevPayload.structuredContent.preview.eligible, false);
      assert.ok(
        prevPayload.structuredContent.preview.errors.some(
          e => e.code === 'unsupported_execution_field' && e.field === 'args',
        ),
      );
      assert.ok(prevPayload.structuredContent.preview.corrections.length > 0);
      assert.equal(
        prevPayload.structuredContent.preview.annotations?.hypothesis,
        'Should reject args while keeping hypothesis as metadata',
      );
      assert.deepEqual(byName.get('mlstack_study_show')?._meta.ui.visibility, ['model', 'app']);

      // 1. mlstack_doctor
      const docRes = await client.request('tools/call', {
        name: 'mlstack_doctor',
        arguments: { project_root: project },
      });
      const docPayload = (docRes.result as { isError: boolean; structuredContent: { project: { initialized: boolean }; git: { head_sha: string } } });
      assert.equal(docPayload.isError, false);
      assert.equal(docPayload.structuredContent.project.initialized, true);
      assert.ok(docPayload.structuredContent.git.head_sha.length >= 7);

      // 2. mlstack_study_show (with state_summary distinguishing study vs controller vs jobs)
      const showRes = await client.request('tools/call', {
        name: 'mlstack_study_show',
        arguments: { project_root: project, study_id: studyId },
      });
      const showPayload = (showRes.result as {
        isError: boolean;
        structuredContent: {
          study: { id: string };
          total_runs: number;
          primary_result: { metric: string; value: number; run_name: string; delta_vs_baseline: number | null };
          state_summary: { study_status: string; controller_loop_active: boolean; active_run_ids: string[] };
        };
      });
      assert.equal(showPayload.isError, false);
      assert.equal(showPayload.structuredContent.study.id, studyId);
      assert.equal(showPayload.structuredContent.total_runs, 1);
      assert.deepEqual(showPayload.structuredContent.primary_result, {
        metric: 'val_acc', value: 0.91, run_name: 'baseline-8a1', delta_vs_baseline: null,
      });
      assert.equal(showPayload.structuredContent.state_summary.study_status, 'active');
      assert.equal(showPayload.structuredContent.state_summary.controller_loop_active, false);

      // 3. mlstack_run_tree
      const treeRes = await client.request('tools/call', {
        name: 'mlstack_run_tree',
        arguments: { project_root: project, study_id: studyId },
      });
      const treePayload = (treeRes.result as { isError: boolean; structuredContent: { study_id: string; tree: unknown[] } });
      assert.equal(treePayload.isError, false);
      assert.equal(treePayload.structuredContent.study_id, studyId);
      assert.equal(treePayload.structuredContent.tree.length, 1);

      // 4. mlstack_run_metrics (bounded widget series)
      const metricsRes = await client.request('tools/call', {
        name: 'mlstack_run_metrics',
        arguments: { project_root: project, run_ids: [runId], max_points: 50 },
      });
      const metricsPayload = (metricsRes.result as {
        isError: boolean;
        structuredContent: { series: Array<{ run_id: string; metric: string; points: Array<{ step: number; value: number }> }> };
      });
      assert.equal(metricsPayload.isError, false);
      assert.equal(metricsPayload.structuredContent.series.length, 1);
      assert.equal(metricsPayload.structuredContent.series[0]?.metric, 'val_acc');
      assert.ok((metricsPayload.structuredContent.series[0]?.points.length ?? 0) >= 1);

      // 5. mlstack_decision_preview (strictly read-only — writes zero decision-report.md files)
      const decRes = await client.request('tools/call', {
        name: 'mlstack_decision_preview',
        arguments: { project_root: project, study_id: studyId },
      });
      const decPayload = (decRes.result as {
        isError: boolean;
        structuredContent: { read_only: boolean; report: { study_id: string } };
      });
      assert.equal(decPayload.isError, false);
      assert.equal(decPayload.structuredContent.read_only, true);
      assert.equal(decPayload.structuredContent.report.study_id, studyId);
      assert.equal(existsSync(join(project, '.mlstack', 'studies', studyId, 'decision-report.md')), false);

      // 6. mlstack_events
      const evRes = await client.request('tools/call', {
        name: 'mlstack_events',
        arguments: { project_root: project, aggregate_id: runId, limit: 20 },
      });
      const evPayload = (evRes.result as { isError: boolean; structuredContent: { count: number; events: unknown[] } });
      assert.equal(evPayload.isError, false);
      assert.ok(evPayload.structuredContent.count >= 1);
    } finally {
      await client.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('MCP Study Dashboard shows a baseline delta only for matching evaluation protocols', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-dashboard-comparison-')));
  try {
    const project = makeTempProject(work, 'proj');
    const store = new Store(project);
    const addRun = (target: Store, studyId: string, name: string, split: string, value: number) =>
      importExternalRun(target, studyId, {
        schema_version: 1, name, metric: 'val_acc', direction: 'maximize',
        protocol: { dataset: 'data.csv', split, evaluation: 'acc' },
        metrics: [{ name: 'val_acc', step: 1, value }],
      });
    let studyId: string;
    try {
      opInit(store);
      studyId = createStudy(store, 'Metric sweep', 'Compare like with like').id;
      const baseline = addRun(store, studyId, 'Baseline', 'validation', 0.5);
      adoptBaselineRun(store, studyId, baseline.id);
      addRun(store, studyId, 'Candidate', 'test', 0.75);
    } finally {
      store.close();
    }
    const client = new StdioMcpClient(['--project', project]);
    const readResult = async (name: string) => {
      const reply = await client.request('tools/call', { name, arguments: { project_root: project, study_id: studyId } });
      const result = reply.result as {
        isError: boolean; structuredContent: { primary_result: { value: number; delta_vs_baseline: number | null } };
      };
      assert.equal(result.isError, false);
      return result.structuredContent.primary_result;
    };
    try {
      await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      client.notify('notifications/initialized');
      for (const name of ['mlstack_study_show', 'mlstack_status']) {
        assert.deepEqual(await readResult(name), {
          metric: 'val_acc', run_name: 'Baseline', value: 0.5, delta_vs_baseline: null,
        });
      }
      const writer = new Store(project);
      try {
        addRun(writer, studyId, 'Matching candidate', 'validation', 0.75);
      } finally {
        writer.close();
      }
      assert.deepEqual(await readResult('mlstack_study_show'), {
        metric: 'val_acc', run_name: 'Matching candidate', value: 0.75, delta_vs_baseline: 0.25,
      });
    } finally {
      await client.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

async function assertStudyDashboardLayout(html: string) {
  assert.match(html, /id="title"[\s\S]*id="primary-result"[\s\S]*id="runs-card"[\s\S]*id="chart-card"[\s\S]*<details id="operations"/);
  const listeners = new Map<string, (event: { target: { value: string } }) => void>();
  const elements = new Map(Array.from(html.matchAll(/\bid="([^"]+)"/g), ([, id]) => [id, {
    textContent: '',
    innerHTML: '',
    style: { display: '' },
    addEventListener(type: string, handler: (event: { target: { value: string } }) => void) {
      listeners.set(id + ':' + type, handler);
    },
  }]));
  let onMessage: (event: object) => void = () => {};
  const metricRequests: Array<{ id: number; params: { arguments: { metric?: string } } }> = [];
  const parent = { postMessage(msg: typeof metricRequests[number] & { method: string }) {
    if (msg.method === 'tools/call') metricRequests.push(msg);
  } };
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1]!, {
    window: { parent, addEventListener: (_event: string, handler: typeof onMessage) => { onMessage = handler; } },
    document: { getElementById: (id: string) => elements.get(id), documentElement: { scrollHeight: 120 } },
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  const deliver = (structuredContent: object) => onMessage({
    source: parent,
    data: { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent } },
  });
  const mode = { id: 'study', title: 'Metric sweep', mode: 'interactive' };
  const readiness = { checks: [{ status: 'fail', label: 'Baseline', message: 'Not adopted' }] };
  const slots = { mode: 'cpu', active_job_ids: [], free_slots: 2, effective_max_concurrent_runs: 2 };
  deliver({ study: mode, readiness, slot_pool: slots });
  assert.equal(elements.get('title')?.textContent, 'Metric sweep');
  assert.equal(elements.get('primary-result')?.style.display, 'none');
  assert.equal(elements.get('operations')?.style.display, 'none');
  assert.match(elements.get('runs-body')?.innerHTML ?? '', /No runs recorded/);
  deliver({
    study: { ...mode, mode: 'autonomous' }, readiness, slot_pool: { ...slots, active_job_ids: ['job'] },
    primary_result: { metric: 'loss', value: 0.25, run_name: 'Candidate', delta_vs_baseline: -0.25 },
    recent_runs: [{ id: 'candidate', name: 'Candidate', status: 'proposed', metric: 'loss' }],
  });
  assert.equal(elements.get('primary-result')?.style.display, 'block');
  assert.match(elements.get('primary-context')?.textContent ?? '', /-0.25 vs baseline/);
  assert.match(elements.get('runs-body')?.innerHTML ?? '', /Candidate/);
  assert.match(elements.get('operations-title')?.textContent ?? '', /1 setup blocker/);
  assert.match(elements.get('operations-items')?.innerHTML ?? '', /CPU capacity: 2 of 2 slots free.*Baseline: Not adopted/);
  const replyToMetricRequest = async (metric: string | undefined, available: string[], points: object[]) => {
    const request = metricRequests.shift();
    assert.ok(request);
    assert.equal(request.params.arguments.metric, metric);
    onMessage({
      source: parent,
      data: { jsonrpc: '2.0', id: request.id, result: { structuredContent: {
        series: [{ metric: metric ?? 'loss', available_metrics: available, points, name: 'Candidate' }],
      } } },
    });
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  const withCompletedRun = { study: mode, recent_runs: [{ id: 'candidate', name: 'Candidate', status: 'completed', metric: 'loss' }] };
  deliver(withCompletedRun);
  await replyToMetricRequest(undefined, ['accuracy', 'latency'], []);
  assert.equal(elements.get('chart-card')?.style.display, 'block');
  assert.equal(elements.get('metric-select')?.style.display, 'inline-block');
  assert.match(elements.get('metric-select')?.innerHTML ?? '', /accuracy.*latency/);
  assert.match(elements.get('chart')?.innerHTML ?? '', /No samples for this metric/);
  listeners.get('metric-select:change')!({ target: { value: 'latency' } });
  await replyToMetricRequest('latency', ['accuracy', 'latency'], [{ step: 1, value: 4 }]);
  assert.match(elements.get('chart')?.innerHTML ?? '', /<svg/);
  deliver(withCompletedRun);
  await replyToMetricRequest('latency', ['accuracy'], []);
  assert.equal(elements.get('chart-card')?.style.display, 'block');
  assert.match(elements.get('metric-select')?.innerHTML ?? '', /latency.*accuracy/);
  assert.equal(elements.get('legend')?.innerHTML, '');
  deliver(withCompletedRun);
  await replyToMetricRequest('latency', [], []);
  assert.equal(elements.get('chart-card')?.style.display, 'none');
  deliver({ initialized: false, hint: 'Project is not initialized yet' });
  assert.equal(elements.get('primary-result')?.style.display, 'none');
  assert.equal(elements.get('operations')?.style.display, 'none');
  assert.match(elements.get('notice')?.textContent ?? '', /not initialized/);
}

test('Phase 8C.1: MCP Apps resources/list, resources/read, offline CSP compliance, and tool resourceUri binding', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-8c1-')));
  try {
    const project = makeTempProject(work, 'proj');
    const client = new StdioMcpClient(['--project', project, '--ui', 'full']);
    try {
      const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      const caps = (
        init.result as {
          capabilities: {
            resources?: { subscribe: boolean; listChanged: boolean };
            extensions?: Record<string, unknown>;
          };
        }
      ).capabilities;
      assert.ok(caps.resources, 'initialize must advertise resources capability');
      assert.ok(caps.extensions?.['io.modelcontextprotocol/ui'], 'initialize must advertise MCP Apps extension');
      client.notify('notifications/initialized');

      const listTools = await client.request('tools/list');
      const tools = (
        listTools.result as {
          tools: Array<{ name: string; _meta?: { ui?: { resourceUri?: string; visibility?: string[] } } }>;
        }
      ).tools;
      const byName = new Map(tools.map(t => [t.name, t]));
      assert.equal(byName.get('mlstack_status')?._meta?.ui?.resourceUri, 'ui://mlstack/study-dashboard');
      assert.equal(byName.get('mlstack_study_show')?._meta?.ui?.resourceUri, 'ui://mlstack/study-dashboard');
      assert.equal(byName.get('mlstack_run_tree')?._meta?.ui?.resourceUri, 'ui://mlstack/lineage-tree');
      assert.equal(byName.get('mlstack_compare')?._meta?.ui?.resourceUri, 'ui://mlstack/compare-view');
      assert.equal(byName.get('mlstack_decision_preview')?._meta?.ui?.resourceUri, 'ui://mlstack/decision-report');
      assert.equal(byName.get('mlstack_decision_report')?._meta?.ui?.resourceUri, 'ui://mlstack/decision-report');
      assert.equal(byName.get('mlstack_run_propose')?._meta?.ui?.resourceUri, 'ui://mlstack/run-card');
      assert.equal(byName.get('mlstack_run_show')?._meta?.ui?.resourceUri, 'ui://mlstack/run-card');
      assert.equal(byName.get('mlstack_study_protocol_change_propose')?._meta?.ui?.resourceUri, 'ui://mlstack/run-card');

      const resList = await client.request('resources/list');
      const resources = (
        resList.result as { resources: Array<{ uri: string; mimeType: string; name: string }> }
      ).resources;
      const expectedUris = [
        'ui://mlstack/study-dashboard',
        'ui://mlstack/lineage-tree',
        'ui://mlstack/compare-view',
        'ui://mlstack/decision-report',
        'ui://mlstack/run-card',
      ];
      assert.deepEqual(
        resources.map(r => r.uri),
        expectedUris,
      );
      for (const uri of expectedUris) {
        assert.ok(resources.some(r => r.uri === uri && r.mimeType === 'text/html;profile=mcp-app'));
        const readRes = await client.request('resources/read', { uri });
        const contents = (
          readRes.result as {
            contents: Array<{
              uri: string;
              mimeType: string;
              text: string;
              _meta?: { ui?: { csp?: Record<string, unknown>; permissions?: Record<string, unknown> } };
            }>;
          }
        ).contents;
        assert.equal(contents.length, 1);
        const doc = contents[0]!;
        assert.equal(doc.uri, uri);
        assert.equal(doc.mimeType, 'text/html;profile=mcp-app');
        assert.ok(doc.text.startsWith('<!doctype html>'));
        assert.ok(Buffer.byteLength(doc.text, 'utf8') < 512 * 1024);
        assert.doesNotMatch(doc.text, /https?:\/\//i, `${uri} HTML must contain zero external URLs`);
        assert.match(doc.text, /ui\/initialize/);
        assert.match(doc.text, /ui\/notifications\/initialized/);
        assert.match(doc.text, /ui\/notifications\/size-changed/);
        assert.deepEqual(doc._meta?.ui?.csp, {});
        if (uri === 'ui://mlstack/study-dashboard') await assertStudyDashboardLayout(doc.text);
        if (uri === 'ui://mlstack/decision-report') {
          assert.ok(doc._meta?.ui?.permissions?.clipboardWrite !== undefined);
        }
      }

      const missing = await client.request('resources/read', { uri: 'ui://mlstack/does-not-exist' });
      assert.equal((missing.error as { code: number }).code, -32002);
    } finally {
      await client.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('Phase 8A.2: autonomous study draft, study_control guards, protocol change proposal, guarded import, checkpoint eval, project memory, and decision_report', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-8a2-')));
  const prevHome = process.env.MLSTACK_HOME;
  process.env.MLSTACK_HOME = join(work, 'mlstack-home');
  try {
    const project = makeTempProject(work, 'proj', true);
    rmSync(join(project, '.env'), { force: true });
    rmSync(join(project, 'id_rsa'), { force: true });
    writeFileSync(join(project, 'eval.py'), 'print("eval")\n');
    execFileSync('git', ['add', 'eval.py'], { cwd: project, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add eval'], { cwd: project, stdio: 'ignore' });

    const s = new Store(project);
    let interactiveStudyId: string;
    let baseRunId: string;
    try {
      opInit(s);
      interactiveStudyId = createStudy(s, 'Interactive 8A2', 'Verify 8A2 tools').id;
      const proposed = opProposeRun(s, interactiveStudyId, {
        name: 'base-run',
        command: [process.execPath, 'train.mjs'],
        metric: 'val_acc',
        direction: 'maximize',
        protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
        source_files: ['train.mjs'],
        timeout_seconds: 30,
        seed: 1,
      });
      approve(s, proposed.id);
      baseRunId = proposed.id;
    } finally {
      s.close();
    }
    await runMlctl(['run', 'launch', baseRunId, '--project', project]);
    await runMlctl(['run', 'wait', baseRunId, '--project', project, '--timeout', '15']);

    const client = new StdioMcpClient(['--project', project]);
    try {
      await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      client.notify('notifications/initialized');

      // 1. Autonomous study draft (unapproved) + study_control resume guard
      const autoStudyRes = await client.request('tools/call', {
        name: 'mlstack_study_create',
        arguments: {
          project_root: project,
          title: 'Auto Study 8A2',
          hypothesis: 'Improve val_acc via lr sweep',
          mode: 'autonomous',
          config: {
            metric: 'val_acc',
            direction: 'maximize',
            protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
            command_template: [process.execPath, 'train.mjs'],
            mutable_paths: ['train.mjs'],
            immutable_paths: ['eval.py'],
            max_runs: 4,
            max_wall_time_sec: 30,
            max_total_wall_time_sec: 300,
          },
        },
      });
      const autoStudy = (autoStudyRes.result as {
        isError: boolean;
        content?: unknown;
        structuredContent: {
          approved: boolean;
          study: { id: string };
          human_approval: { argv: string[] };
        };
      });
      assert.equal(autoStudy.isError, false, JSON.stringify(autoStudy));
      assert.equal(autoStudy.structuredContent.approved, false);
      assert.ok(autoStudy.structuredContent.human_approval.argv.includes('approve'));
      const autoStudyId = autoStudy.structuredContent.study.id;

      // Now stage checkpoint & patch files for subsequent checks
      writeFileSync(join(project, 'ckpt.bin'), 'checkpoint-bytes-step-5');
      writeFileSync(join(project, 'unlock.patch'), '--- a/eval.py\n+++ b/eval.py\n@@ -1 +1 @@\n-print("eval")\n+print("eval2")\n');
      writeFileSync(join(project, '.env'), 'SECRET=1\n');
      await runMlctl(['checkpoint', 'save', baseRunId, '--step', '5', '--file', 'ckpt.bin', '--project', project]);

      // Pause & steer succeed; resume on UNAPPROVED autonomous study must fail
      const pauseRes = await client.request('tools/call', {
        name: 'mlstack_study_control',
        arguments: { project_root: project, study_id: autoStudyId, action: 'pause', reason: 'check' },
      });
      assert.equal((pauseRes.result as { isError: boolean }).isError, false);

      const resumeUnapproved = await client.request('tools/call', {
        name: 'mlstack_study_control',
        arguments: { project_root: project, study_id: autoStudyId, action: 'resume' },
      });
      assert.equal((resumeUnapproved.result as { isError: boolean }).isError, true);

      const steerRes = await client.request('tools/call', {
        name: 'mlstack_study_control',
        arguments: { project_root: project, study_id: autoStudyId, action: 'steer', note: 'Try cosine schedule' },
      });
      assert.equal((steerRes.result as { isError: boolean }).isError, false);

      // 2. Protocol change proposal rejects .env secret patch & accepts valid patch with `approve-unlock`
      const badPatch = await client.request('tools/call', {
        name: 'mlstack_study_protocol_change_propose',
        arguments: { project_root: project, study_id: autoStudyId, patch_path: '.env', reason: 'bad' },
      });
      assert.equal((badPatch.result as { isError: boolean }).isError, true);

      const goodPatch = await client.request('tools/call', {
        name: 'mlstack_study_protocol_change_propose',
        arguments: { project_root: project, study_id: autoStudyId, patch_path: 'unlock.patch', reason: 'Fix eval metric' },
      });
      const goodPatchData = (goodPatch.result as {
        isError: boolean;
        structuredContent: { status: string; human_approval: { argv: string[] } };
      });
      assert.equal(goodPatchData.isError, false);
      assert.equal(goodPatchData.structuredContent.status, 'paused_awaiting_approval');
      assert.ok(goodPatchData.structuredContent.human_approval.argv.includes('approve-unlock'));

      // 3. Guarded mlstack_run_import: rejects reproduced/managed, defaults to reported
      const badImport = await client.request('tools/call', {
        name: 'mlstack_run_import',
        arguments: {
          project_root: project,
          study_id: interactiveStudyId,
          run: {
            name: 'spoofed',
            evidence_provenance: 'reproduced',
            metric: 'val_acc',
            direction: 'maximize',
            protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
            metrics: [{ name: 'val_acc', step: 1, value: 0.99 }],
          },
        },
      });
      assert.equal((badImport.result as { isError: boolean }).isError, true);

      const okImport = await client.request('tools/call', {
        name: 'mlstack_run_import',
        arguments: {
          project_root: project,
          study_id: interactiveStudyId,
          run: {
            name: 'paper-baseline',
            metric: 'val_acc',
            direction: 'maximize',
            protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
            metrics: [{ name: 'val_acc', step: 1, value: 0.72 }],
          },
        },
      });
      const okImportData = (okImport.result as {
        isError: boolean;
        structuredContent: { run: { evidence_provenance: string } };
      });
      assert.equal(okImportData.isError, false);
      assert.equal(okImportData.structuredContent.run.evidence_provenance, 'reported');

      // 4. Checkpoint eval list & propose (human-gated)
      const cpList = await client.request('tools/call', {
        name: 'mlstack_checkpoint_eval',
        arguments: { project_root: project, action: 'list', run_id: baseRunId },
      });
      const cpListData = (cpList.result as {
        isError: boolean;
        structuredContent: { checkpoints: Array<{ step: number; integrity: string }> };
      });
      assert.equal(cpListData.isError, false);
      assert.equal(cpListData.structuredContent.checkpoints.length, 1);
      assert.equal(cpListData.structuredContent.checkpoints[0]?.integrity, 'verified');

      const cpPropose = await client.request('tools/call', {
        name: 'mlstack_checkpoint_eval',
        arguments: {
          project_root: project,
          action: 'propose',
          study_id: interactiveStudyId,
          run_id: baseRunId,
          checkpoint_step: 5,
          name: 'eval-step-5',
          command: [process.execPath, 'train.mjs'],
          metric: 'val_acc',
          direction: 'maximize',
          protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
          source_files: ['train.mjs'],
        },
      });
      const cpPropData = (cpPropose.result as {
        isError: boolean;
        structuredContent: { proposed: boolean; launched: boolean; human_approval: { argv: string[] } };
      });
      assert.equal(cpPropData.isError, false);
      assert.equal(cpPropData.structuredContent.proposed, true);
      assert.equal(cpPropData.structuredContent.launched, false);
      assert.ok(cpPropData.structuredContent.human_approval.argv.includes('--dialog'));

      // 5. Project-only memory (validates evidence_run_ids)
      const badMem = await client.request('tools/call', {
        name: 'mlstack_memory',
        arguments: {
          project_root: project,
          action: 'add',
          key: 'bad-ref',
          text: 'Fake ref',
          evidence_run_ids: ['run-does-not-exist'],
        },
      });
      assert.equal((badMem.result as { isError: boolean }).isError, true);

      const addMem = await client.request('tools/call', {
        name: 'mlstack_memory',
        arguments: {
          project_root: project,
          action: 'add',
          key: 'lr-finding',
          text: 'Baseline achieved 0.85 val_acc',
          evidence_run_ids: [baseRunId],
        },
      });
      assert.equal((addMem.result as { isError: boolean }).isError, false);

      const searchMem = await client.request('tools/call', {
        name: 'mlstack_memory',
        arguments: { project_root: project, action: 'search', query: '0.85' },
      });
      const searchData = (searchMem.result as {
        isError: boolean;
        structuredContent: { scope: string; count: number };
      });
      assert.equal(searchData.isError, false);
      assert.equal(searchData.structuredContent.scope, 'project');
      assert.equal(searchData.structuredContent.count, 1);

      // 6. Explicit decision_report export
      const decExport = await client.request('tools/call', {
        name: 'mlstack_decision_report',
        arguments: { project_root: project, study_id: interactiveStudyId },
      });
      const decExportData = (decExport.result as {
        isError: boolean;
        structuredContent: { markdown_path: string; human_apply: { eligible: boolean } };
      });
      assert.equal(decExportData.isError, false);
      assert.ok(existsSync(join(project, decExportData.structuredContent.markdown_path)));
      assert.equal(decExportData.structuredContent.human_apply.eligible, false);
    } finally {
      await client.close();
    }
  } finally {
    if (prevHome === undefined) delete process.env.MLSTACK_HOME;
    else process.env.MLSTACK_HOME = prevHome;
    rmSync(work, { recursive: true, force: true });
  }
});

test('Phase 8B CLI & MCP: mlctl auth keygen/trust, approve-remote --dialog signing, --yes refusal, and challenge verify-and-run', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-8b-cli-')));
  const keyPath = join(work, 'laptop', 'approver.key');
  const trustPath = join(work, 'remote', 'trusted-approvers.pub');
  const prevTrust = process.env.MLSTACK_TRUSTED_APPROVERS_PATH;
  process.env.MLSTACK_TRUSTED_APPROVERS_PATH = trustPath;
  try {
    const project = makeTempProject(work, 'proj', true);
    const s = new Store(project);
    let studyId: string;
    try {
      opInit(s);
      studyId = createStudy(s, 'Remote CLI Study', 'Verify CLI remote approval').id;
    } finally {
      s.close();
    }

    // Keygen refuses without explicit --passphrase-dialog or --no-passphrase
    await assert.rejects(
      () => runMlctl(['auth', 'keygen', '--key', keyPath]),
      /--passphrase-dialog|--no-passphrase/,
    );
    const gen = await runMlctl(['auth', 'keygen', '--key', keyPath, '--no-passphrase', '--label', 'test-laptop']);
    assert.equal(gen.code, 0);
    const pub = await runMlctl(['auth', 'pubkey', '--key', keyPath]);
    const pubLine = (pub.output as { public_key_line: string }).public_key_line;

    const trusted = await runMlctl(['auth', 'trust', pubLine, '--trust-store', trustPath]);
    assert.equal(trusted.code, 0);

    // MCP mlstack_run_propose now automatically includes remote_approval challenge
    const client = new StdioMcpClient(['--project', project]);
    let challengeToken: string;
    let runId: string;
    try {
      await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      client.notify('notifications/initialized');
      const prop = await client.request('tools/call', {
        name: 'mlstack_run_propose',
        arguments: {
          project_root: project,
          study_id: studyId,
          name: 'remote-mcp-run',
          command: [process.execPath, 'train.mjs'],
          metric: 'val_acc',
          direction: 'maximize',
          protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
          source_files: ['train.mjs'],
          seed: 3,
        },
      });
      const propData = (prop.result as {
        isError: boolean;
        structuredContent: {
          run_id: string;
          human_approval: { remote_approval?: { challenge_token: string; challenge_id: string } };
        };
      });
      assert.equal(propData.isError, false);
      assert.ok(propData.structuredContent.human_approval.remote_approval?.challenge_token);
      runId = propData.structuredContent.run_id;
      challengeToken = propData.structuredContent.human_approval.remote_approval!.challenge_token;
    } finally {
      await client.close();
    }

    // approve-remote strictly refuses --yes and requires --dialog
    await assert.rejects(
      () => runMlctl(['approve-remote', challengeToken, '--yes', '--key', keyPath]),
      /Refusing --yes/,
    );
    await assert.rejects(
      () => runMlctl(['approve-remote', challengeToken, '--key', keyPath]),
      /requires --dialog/,
    );

    // Sign locally with mocked Zenity dialogRunner verifying exact payload text
    let sawReview = '';
    const signed = await runMlctl(['approve-remote', challengeToken, '--key', keyPath, '--dialog'], {
      dialogRunner: async msg => {
        sawReview = msg;
        return true;
      },
    });
    assert.equal(signed.code, 0);
    assert.match(sawReview, /remote-mcp-run/);
    assert.match(sawReview, /Canonical Binding SHA-256:/);
    const receiptToken = (signed.output as { receipt_token: string }).receipt_token;

    // Verify & execute on remote host
    const verified = await runMlctl([
      'challenge',
      'verify-and-run',
      '--receipt',
      receiptToken,
      '--trust-store',
      trustPath,
      '--project',
      project,
    ]);
    assert.equal(verified.code, 0);
    assert.equal((verified.output as { verified: boolean; action: string }).verified, true);

    const waited = await runMlctl(['run', 'wait', runId, '--project', project, '--timeout', '15']);
    assert.equal((waited.output as { run: { status: string; ingestion: string } }).run.status, 'completed');
    assert.equal((waited.output as { run: { status: string; ingestion: string } }).run.ingestion, 'complete');
  } finally {
    if (prevTrust === undefined) delete process.env.MLSTACK_TRUSTED_APPROVERS_PATH;
    else process.env.MLSTACK_TRUSTED_APPROVERS_PATH = prevTrust;
    rmSync(work, { recursive: true, force: true });
  }
});

test('MCP dashboard scoping, stale-response guard, accurate row/status counts, and decision-report truncation notice', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-mcp-dash-')));
  try {
    const project = makeTempProject(work, 'dash-proj', false);
    const store = new Store(project);
    let studyAId: string;
    let studyBId: string;
    let bigDiffRunId: string;
    const bigTailMarker = 'MCP_FULL_DIFF_TAIL_777';
    const bigPatch = [
      'diff --git a/train.mjs b/train.mjs',
      '--- a/train.mjs',
      '+++ b/train.mjs',
      '@@ -1 +1,1200 @@',
      '-console.log("old")',
      ...Array.from({ length: 1198 }, (_, i) => `+const v${i} = "${'x'.repeat(64)}";`),
      `+// ${bigTailMarker}`,
      '',
    ].join('\n');
    assert.ok(bigPatch.length > 70 * 1024);

    try {
      opInit(store);
      const studyA = createStudy(store, 'Study Alpha', 'Alpha hypothesis');
      const studyB = createStudy(store, 'Study Beta', 'Beta hypothesis');
      studyAId = studyA.id;
      studyBId = studyB.id;

      // Create 15 runs in Study A and 6 runs in Study B (21 total across project)
      for (let i = 0; i < 15; i += 1) {
        const run = opProposeRun(store, studyAId, {
          name: `alpha-run-${i}`,
          command: [process.execPath, 'train.mjs'],
          metric: 'val_acc',
          direction: 'maximize',
          protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
          source_files: ['train.mjs'],
          timeout_seconds: 60,
        });
        if (i === 0) {
          bigDiffRunId = run.id;
          const runDir = join(project, '.mlstack', 'runs', run.id);
          mkdirSync(runDir, { recursive: true });
          writeFileSync(join(runDir, 'diff.patch'), bigPatch, 'utf8');
        }
      }
      for (let i = 0; i < 6; i += 1) {
        opProposeRun(store, studyBId, {
          name: `beta-run-${i}`,
          command: [process.execPath, 'train.mjs'],
          metric: 'val_acc',
          direction: 'maximize',
          protocol: { dataset: 'data.csv', split: 'val', evaluation: 'acc' },
          source_files: ['train.mjs'],
          timeout_seconds: 60,
        });
      }
    } finally {
      store.close();
    }

    const client = new StdioMcpClient(['--project', project, '--ui', 'full']);
    let dashboardHtml = '';
    let decisionHtml = '';
    let unfilteredStatus: Record<string, unknown> = {};
    let studyAShow: Record<string, unknown> = {};
    try {
      await client.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'dash-test', version: '1.0.0' },
      });
      client.notify('notifications/initialized');

      // 1. Unfiltered mlstack_status returns project scope + full runs_count + full status counts
      const stRes = await client.request('tools/call', {
        name: 'mlstack_status',
        arguments: { project_root: project },
      });
      unfilteredStatus = (stRes.result as { structuredContent: Record<string, unknown> }).structuredContent;
      assert.equal(unfilteredStatus.scope, 'project');
      assert.equal(unfilteredStatus.study_id, null);
      assert.equal(unfilteredStatus.runs_count, 21);
      assert.equal(unfilteredStatus.total_runs, 21);
      assert.equal((unfilteredStatus.recent_runs as unknown[]).length, 10);
      assert.equal((unfilteredStatus.run_status_counts as { proposed: number }).proposed, 21);

      // 2. mlstack_study_show returns full-study run_status_counts even when runs_limit < total
      const showRes = await client.request('tools/call', {
        name: 'mlstack_study_show',
        arguments: { project_root: project, study_id: studyAId, runs_limit: 5 },
      });
      studyAShow = (showRes.result as { structuredContent: Record<string, unknown> }).structuredContent;
      assert.equal(studyAShow.scope, 'study');
      assert.equal(studyAShow.total_runs, 15);
      assert.equal((studyAShow.recent_runs as unknown[]).length, 5);
      assert.equal((studyAShow.run_status_counts as { proposed: number }).proposed, 15);

      // 3. mlstack_run_diff preview truncates with metadata, full=true retrieves full patch
      const diffPreviewRes = await client.request('tools/call', {
        name: 'mlstack_run_diff',
        arguments: { project_root: project, run_id: bigDiffRunId! },
      });
      const diffPreview = (diffPreviewRes.result as { structuredContent: Record<string, unknown> }).structuredContent;
      assert.equal(diffPreview.patch_truncated, true);
      assert.equal(diffPreview.patch_bytes, Buffer.byteLength(bigPatch, 'utf8'));
      assert.ok(String(diffPreview.patch).startsWith('diff --git a/train.mjs b/train.mjs'));
      assert.equal(String(diffPreview.patch).includes(bigTailMarker), false);

      const diffFullRes = await client.request('tools/call', {
        name: 'mlstack_run_diff',
        arguments: { project_root: project, run_id: bigDiffRunId!, full: true },
      });
      const diffFull = (diffFullRes.result as { structuredContent: Record<string, unknown> }).structuredContent;
      assert.equal(diffFull.patch_truncated, false);
      assert.equal(diffFull.patch_bytes, Buffer.byteLength(bigPatch, 'utf8'));
      assert.ok(String(diffFull.patch).includes(bigTailMarker));

      // Read widget HTML documents to execute their scripts in an isolated VM
      const dashRead = await client.request('resources/read', { uri: 'ui://mlstack/study-dashboard' });
      dashboardHtml = (dashRead.result as { contents: Array<{ text: string }> }).contents[0]!.text;
      const decRead = await client.request('resources/read', { uri: 'ui://mlstack/decision-report' });
      decisionHtml = (decRead.result as { contents: Array<{ text: string }> }).contents[0]!.text;
    } finally {
      await client.close();
    }

    // Helper to execute an MCP App widget script against a minimal DOM harness
    const mountWidget = (html: string) => {
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch, 'widget HTML must contain inline script');
      type FakeEl = {
        id: string;
        textContent: string;
        innerHTML: string;
        value: string;
        className: string;
        disabled: boolean;
        style: Record<string, string>;
        listeners: Record<string, Array<(ev: unknown) => void>>;
        addEventListener: (ev: string, fn: (e: unknown) => void) => void;
        dispatch: (ev: string, payload?: unknown) => void;
      };
      const elements = new Map<string, FakeEl>();
      const getEl = (id: string): FakeEl => {
        let el = elements.get(id);
        if (!el) {
          el = {
            id,
            textContent: '',
            innerHTML: '',
            value: '',
            className: '',
            disabled: false,
            style: {},
            listeners: {},
            addEventListener(ev, fn) {
              (this.listeners[ev] ??= []).push(fn);
            },
            dispatch(ev, payload) {
              for (const fn of this.listeners[ev] ?? []) fn(payload ?? { target: this });
            },
          };
          elements.set(id, el);
        }
        return el;
      };
      const winListeners: Array<(ev: { source: unknown; data: unknown }) => void> = [];
      const posted: Array<Record<string, unknown>> = [];
      const parentWin = {
        postMessage: (msg: Record<string, unknown>) => {
          posted.push(msg);
        },
      };
      const sendToWidget = (msg: Record<string, unknown>) => {
        for (const fn of winListeners) fn({ source: parentWin, data: msg });
      };
      const ctx = {
        document: {
          documentElement: {
            dataset: {} as Record<string, string>,
            scrollHeight: 300,
          },
          body: { scrollHeight: 300 },
          getElementById: (id: string) => getEl(id),
        },
        location: { search: '' },
        URLSearchParams,
        window: {
          addEventListener: (ev: string, fn: (e: { source: unknown; data: unknown }) => void) => {
            if (ev === 'message') winListeners.push(fn);
          },
          parent: parentWin,
        },
        navigator: { clipboard: { writeText: async () => undefined } },
        setTimeout: (fn: () => void, ms: number) => {
          const t = setTimeout(fn, ms);
          t.unref();
          return t;
        },
        clearTimeout,
        Math,
        Number,
        String,
        Array,
        Object,
        Boolean,
        JSON,
        Set,
        Map,
        Promise,
        Infinity,
        Error,
      };
      runInNewContext(scriptMatch[1]!, ctx);
      const initReq = posted.find(m => m.method === 'ui/initialize');
      if (initReq && initReq.id !== undefined) {
        sendToWidget({ jsonrpc: '2.0', id: initReq.id, result: { hostContext: { theme: 'light' } } });
      }
      return { getEl, posted, sendToWidget };
    };

    // 4. Verify Study Dashboard widget behavior
    const dash = mountWidget(dashboardHtml);
    // Deliver unfiltered mlstack_status
    dash.sendToWidget({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: unfilteredStatus },
    });
    assert.match(dash.getEl('title').textContent, /Project Overview/);
    assert.doesNotMatch(dash.getEl('title').textContent, /Study Alpha/);
    assert.equal(dash.getEl('study-select').value, '');
    assert.equal(dash.getEl('runs-sub').textContent, '10 of 21 runs');
    assert.match(dash.getEl('run-counts').textContent, /21 proposed/);

    // Deliver a 20-run study snapshot out of 25 total runs -> must show "12 of 25 runs" above 12 rows
    const twentyRuns = Array.from({ length: 20 }, (_, i) => ({
      id: `run-${i}`,
      name: `cand-${i}`,
      status: i < 2 ? 'active' : 'completed',
      metric: 'val_acc',
      final_metric: { step: 1, value: 0.8 + i * 0.001 },
      ingestion: 'complete',
    }));
    dash.sendToWidget({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: {
          project_root: project,
          scope: 'study',
          study: { id: studyAId, title: 'Study Alpha', status: 'active', mode: 'interactive', protocol_epoch: 1 },
          total_runs: 25,
          run_status_counts: { active: 2, proposed: 3, completed: 20, failed: 0, cancelled: 0, unknown: 0 },
          recent_runs: twentyRuns,
        },
      },
    });
    assert.equal(dash.getEl('title').textContent, 'Study Alpha');
    assert.equal(dash.getEl('runs-sub').textContent, '12 of 25 runs');
    assert.equal((dash.getEl('runs-body').innerHTML.match(/<tr>/g) ?? []).length, 13); // 1 header + 12 body rows
    assert.equal(dash.getEl('run-counts').textContent, '2 active · 3 proposed · 20 done');

    // Stale-response race: switch to Study B, then immediately switch to Study A.
    // Resolve A first, then resolve B late — B's stale response MUST be discarded!
    const sel = dash.getEl('study-select');
    sel.value = studyBId;
    sel.dispatch('change', { target: sel });
    const reqB = dash.posted.findLast(m => m.method === 'tools/call' && (m.params as { name: string }).name === 'mlstack_study_show');
    assert.ok(reqB);
    assert.equal((reqB.params as { arguments: { study_id: string } }).arguments.study_id, studyBId);

    sel.value = studyAId;
    sel.dispatch('change', { target: sel });
    const reqA = dash.posted.findLast(m => m.method === 'tools/call' && (m.params as { name: string }).name === 'mlstack_study_show');
    assert.ok(reqA);
    assert.equal((reqA.params as { arguments: { study_id: string } }).arguments.study_id, studyAId);

    // Resolve A first
    dash.sendToWidget({
      jsonrpc: '2.0',
      id: reqA.id,
      result: {
        structuredContent: {
          project_root: project,
          scope: 'study',
          study: { id: studyAId, title: 'Study Alpha', status: 'active', mode: 'interactive', protocol_epoch: 1 },
          total_runs: 15,
          run_status_counts: { active: 0, proposed: 15, completed: 0, failed: 0, cancelled: 0, unknown: 0 },
          recent_runs: [],
        },
      },
    });
    await new Promise(r => setImmediate(r));
    assert.equal(dash.getEl('title').textContent, 'Study Alpha');

    // Now resolve B late (stale!)
    dash.sendToWidget({
      jsonrpc: '2.0',
      id: reqB.id,
      result: {
        structuredContent: {
          project_root: project,
          scope: 'study',
          study: { id: studyBId, title: 'Study Beta', status: 'active', mode: 'interactive', protocol_epoch: 1 },
          total_runs: 6,
          run_status_counts: { active: 0, proposed: 6, completed: 0, failed: 0, cancelled: 0, unknown: 0 },
          recent_runs: [],
        },
      },
    });
    await new Promise(r => setImmediate(r));
    assert.equal(dash.getEl('title').textContent, 'Study Alpha', 'stale Study B response must be discarded');
    assert.equal(dash.getEl('study-select').value, studyAId);

    // Mid-refresh host tool-result must reset #refresh-btn so it never stays stuck disabled
    dash.getEl('refresh-btn').dispatch('click');
    assert.equal(dash.getEl('refresh-btn').disabled, true);
    assert.equal(dash.getEl('refresh-btn').textContent, 'Refreshing…');
    const pendingDashRefresh = dash.posted.findLast(m => m.method === 'tools/call');
    assert.ok(pendingDashRefresh);
    dash.sendToWidget({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: {
          project_root: project,
          scope: 'study',
          study: { id: studyAId, title: 'Study Alpha Live', status: 'active', mode: 'interactive', protocol_epoch: 1 },
          total_runs: 15,
          run_status_counts: { active: 0, proposed: 15, completed: 0, failed: 0, cancelled: 0, unknown: 0 },
          recent_runs: [],
        },
      },
    });
    assert.equal(dash.getEl('refresh-btn').disabled, false, 'host tool-result must re-enable Refresh button');
    assert.equal(dash.getEl('refresh-btn').textContent, 'Refresh');
    // Late response from superseded manual refresh must not clobber live push
    dash.sendToWidget({
      jsonrpc: '2.0',
      id: pendingDashRefresh.id,
      result: {
        structuredContent: {
          project_root: project,
          scope: 'study',
          study: { id: studyAId, title: 'Study Alpha Stale', status: 'active', mode: 'interactive', protocol_epoch: 1 },
          total_runs: 1,
          run_status_counts: { active: 0, proposed: 1, completed: 0, failed: 0, cancelled: 0, unknown: 0 },
          recent_runs: [],
        },
      },
    });
    await new Promise(r => setImmediate(r));
    assert.equal(dash.getEl('title').textContent, 'Study Alpha Live');

    // 5. Verify Decision Report widget surfaces line omission, server truncation, cumulative full-patch fetch, and refresh reset
    const dec = mountWidget(decisionHtml);
    const lines450 = Array.from({ length: 450 }, (_, i) => `+line ${i}`).join('\n');
    const baseDecisionPayload = {
      project_root: project,
      report: {
        study_id: studyAId,
        title: 'Study Alpha',
        status: 'active',
        protocol_epoch: 1,
        runs_completed: 2,
        runs_total: 2,
        runs_failed: 0,
        recommended_run: { id: bigDiffRunId!, name: 'alpha-run-0', value: 0.9, delta_vs_baseline: 0.1 },
        caveats: [],
      },
      patch: lines450,
      patch_truncated: true,
      patch_bytes: 90_000,
      patch_returned_bytes: 65_536,
    };
    dec.sendToWidget({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: baseDecisionPayload },
    });
    assert.match(dec.getEl('patch-sub').textContent, /showing 400 of 450 lines/);
    assert.match(dec.getEl('patch-sub').textContent, /truncated/);
    assert.match(dec.getEl('patch-trunc').innerHTML, /50 line\(s\) omitted/);
    assert.match(dec.getEl('patch-trunc').innerHTML, /Load full patch/);

    // 5a. Load full patch calls mlstack_decision_preview(full_patch: true) for cumulative diff, and recovers on error
    dec.getEl('load-full-patch-btn').dispatch('click');
    const fullReqErr = dec.posted.findLast(m => m.method === 'tools/call');
    assert.ok(fullReqErr);
    assert.equal((fullReqErr.params as { name: string }).name, 'mlstack_decision_preview');
    assert.deepEqual({ ...(fullReqErr.params as { arguments: Record<string, unknown> }).arguments }, {
      study_id: studyAId,
      full_patch: true,
      project_root: project,
      candidate_run_id: bigDiffRunId!,
    });
    assert.equal(dec.getEl('load-full-patch-btn').disabled, true);
    dec.sendToWidget({
      jsonrpc: '2.0',
      id: fullReqErr.id,
      error: { code: -32000, message: 'temporary rpc failure' },
    });
    await new Promise(r => setImmediate(r));
    assert.equal(dec.getEl('load-full-patch-btn').disabled, false, 'failed full-patch call must re-enable button');
    assert.equal(dec.getEl('load-full-patch-btn').textContent, 'Load full patch');
    assert.match(dec.getEl('notice').textContent, /Failed to load full patch/);

    // 5b. Null patch response must NOT dismiss truncation warning
    dec.getEl('load-full-patch-btn').dispatch('click');
    const fullReqNull = dec.posted.findLast(m => m.method === 'tools/call');
    assert.ok(fullReqNull);
    dec.sendToWidget({
      jsonrpc: '2.0',
      id: fullReqNull.id,
      result: { structuredContent: { ...baseDecisionPayload, patch: null, patch_truncated: false } },
    });
    await new Promise(r => setImmediate(r));
    assert.equal(dec.getEl('load-full-patch-btn').disabled, false);
    assert.match(dec.getEl('patch-sub').textContent, /truncated/, 'null response must preserve truncation state');
    assert.match(dec.getEl('notice').textContent, /unavailable/i);

    // 5c. Successful cumulative full patch renders all lines and hides truncation banner
    const fullCumulative = `${lines450}\n+cumulative-tail-line`;
    dec.getEl('load-full-patch-btn').dispatch('click');
    const fullReqOk = dec.posted.findLast(m => m.method === 'tools/call');
    assert.ok(fullReqOk);
    dec.sendToWidget({
      jsonrpc: '2.0',
      id: fullReqOk.id,
      result: {
        structuredContent: {
          ...baseDecisionPayload,
          patch: fullCumulative,
          patch_truncated: false,
          patch_bytes: Buffer.byteLength(fullCumulative, 'utf8'),
          patch_returned_bytes: Buffer.byteLength(fullCumulative, 'utf8'),
        },
      },
    });
    await new Promise(r => setImmediate(r));
    assert.equal(dec.getEl('patch-trunc').style.display, 'none');
    assert.match(dec.getEl('patch-box').innerHTML, /cumulative-tail-line/);

    // 5d. Decision Report mid-refresh host tool-result resets #refresh-btn cleanly
    dec.getEl('refresh-btn').dispatch('click');
    assert.equal(dec.getEl('refresh-btn').disabled, true);
    assert.equal(dec.getEl('refresh-btn').textContent, 'Refreshing…');
    dec.sendToWidget({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: baseDecisionPayload },
    });
    assert.equal(dec.getEl('refresh-btn').disabled, false);
    assert.equal(dec.getEl('refresh-btn').textContent, 'Refresh');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('Phase 2: --ui minimal|full|none presentation modes, model-visible mlstack_run_metrics, and read-only mlstack_report_data', async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-phase2-mcp-')));
  try {
    const project = makeTempProject(work, 'proj');
    const store = new Store(project);
    let studyId = '';
    let baseId = '';
    let candId = '';
    try {
      opInit(store);
      studyId = createStudy(store, 'Phase 2 Study', 'Verify minimal UI mode & structured report data').id;
      const base = importExternalRun(store, studyId, {
        schema_version: 1,
        name: 'baseline-s101',
        metric: 'val_acc',
        direction: 'maximize',
        seed: 101,
        protocol: { dataset: 'cifar10', split: 'val', evaluation: 'acc' },
        metrics: [
          { name: 'train_loss', step: 1, value: 1.5 },
          { name: 'train_loss', step: 2, value: 0.9 },
          { name: 'val_acc', step: 2, value: 0.887 },
        ],
      });
      adoptBaselineRun(store, studyId, base.id);
      const cand = importExternalRun(store, studyId, {
        schema_version: 1,
        name: 'candidate-s101',
        metric: 'val_acc',
        direction: 'maximize',
        seed: 101,
        protocol: { dataset: 'cifar10', split: 'val', evaluation: 'acc' },
        metrics: [
          { name: 'train_loss', step: 1, value: 1.3 },
          { name: 'train_loss', step: 2, value: 0.6 },
          { name: 'val_acc', step: 2, value: 0.916 },
        ],
      });
      baseId = base.id;
      candId = cand.id;
    } finally {
      store.close();
    }

    // 1. Invalid --ui value rejected
    await assert.rejects(() => runMlctl(['mcp', '--ui', 'fancy']), /Invalid --ui value/);

    // 2. Default (--ui minimal): only study-dashboard & run-card attached/listed; compare/decision/lineage have no resourceUri
    const minClient = new StdioMcpClient(['--project', project, '--access', 'read']);
    try {
      const init = await minClient.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      const caps = (init.result as { capabilities: { extensions?: Record<string, unknown> } }).capabilities;
      assert.ok(caps.extensions?.['io.modelcontextprotocol/ui']);
      minClient.notify('notifications/initialized');

      const toolsRes = await minClient.request('tools/list');
      const tools = (
        toolsRes.result as {
          tools: Array<{ name: string; _meta?: { ui?: { resourceUri?: string; visibility?: string[] } } }>;
        }
      ).tools;
      const byName = new Map(tools.map(t => [t.name, t]));
      assert.equal(byName.get('mlstack_status')?._meta?.ui?.resourceUri, 'ui://mlstack/study-dashboard');
      assert.equal(byName.get('mlstack_study_show')?._meta?.ui?.resourceUri, 'ui://mlstack/study-dashboard');
      assert.equal(byName.get('mlstack_run_show')?._meta?.ui?.resourceUri, 'ui://mlstack/run-card');
      assert.equal(byName.get('mlstack_compare')?._meta?.ui?.resourceUri, undefined);
      assert.equal(byName.get('mlstack_decision_preview')?._meta?.ui?.resourceUri, undefined);
      assert.equal(byName.get('mlstack_run_tree')?._meta?.ui?.resourceUri, undefined);
      assert.deepEqual(byName.get('mlstack_run_metrics')?._meta?.ui?.visibility, ['model', 'app']);
      assert.deepEqual(byName.get('mlstack_report_data')?._meta?.ui?.visibility, ['model', 'app']);

      const resList = await minClient.request('resources/list');
      const uris = (resList.result as { resources: Array<{ uri: string }> }).resources.map(r => r.uri);
      assert.deepEqual(uris, ['ui://mlstack/study-dashboard', 'ui://mlstack/run-card']);
      const blockedRead = await minClient.request('resources/read', { uri: 'ui://mlstack/compare-view' });
      assert.equal((blockedRead.error as { code: number }).code, -32002);

      // 3. mlstack_run_metrics with all_metrics: true works in --access read and returns seed
      const metricsRes = await minClient.request('tools/call', {
        name: 'mlstack_run_metrics',
        arguments: { project_root: project, run_ids: [baseId, candId], all_metrics: true, max_points: 60 },
      });
      const metricsData = metricsRes.result as {
        isError: boolean;
        structuredContent: { series: Array<{ run_id: string; seed: number | null; metric: string; points: unknown[] }> };
      };
      assert.equal(metricsData.isError, false);
      assert.equal(metricsData.structuredContent.series.length, 4);
      assert.ok(metricsData.structuredContent.series.every(s => s.seed === 101));

      // 4. mlstack_report_data works in --access read with selectable sections & zero files written
      const repRes = await minClient.request('tools/call', {
        name: 'mlstack_report_data',
        arguments: {
          project_root: project,
          study_id: studyId,
          sections: ['summary', 'comparisons', 'training_curves', 'compute', 'caveats', 'runs', 'reproducibility'],
          baseline_run_ids: [baseId],
          candidate_run_ids: [candId],
          max_points: 50,
        },
      });
      const repData = repRes.result as {
        isError: boolean;
        structuredContent: {
          study_id: string;
          evidence_digest: string;
          summary: { metric: string; runs_total: number };
          comparisons: { custom: { delta: number; baseline_values: Array<{ name: string | null }> } };
          training_curves: { series: unknown[] };
          compute: { integrity: { total_runs: number } };
          caveats: { holdout_evaluated: boolean };
          runs: { total: number; rows: Array<{ seed: number | null; role: string }> };
          reproducibility: { patch_preview: { untrusted_output: boolean } };
        };
      };
      assert.equal(repData.isError, false);
      assert.equal(repData.structuredContent.study_id, studyId);
      assert.equal(repData.structuredContent.evidence_digest.length, 64);
      assert.equal(repData.structuredContent.summary.metric, 'val_acc');
      assert.equal(repData.structuredContent.summary.runs_total, 2);
      assert.ok(Math.abs(repData.structuredContent.comparisons.custom.delta - 0.029) < 1e-6);
      assert.equal(repData.structuredContent.comparisons.custom.baseline_values[0]?.name, 'baseline-s101');
      assert.ok(repData.structuredContent.training_curves.series.length >= 2);
      assert.equal(repData.structuredContent.compute.integrity.total_runs, 2);
      assert.equal(repData.structuredContent.caveats.holdout_evaluated, false);
      assert.equal(repData.structuredContent.runs.total, 2);
      assert.equal(repData.structuredContent.reproducibility.patch_preview.untrusted_output, true);
      assert.equal(existsSync(join(project, '.mlstack', 'reports')), false);
    } finally {
      await minClient.close();
    }

    // 5. --ui none: zero widgets, empty resources/list, no MCP Apps extension
    const noneClient = new StdioMcpClient(['--project', project, '--ui', 'none']);
    try {
      const init = await noneClient.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      const caps = (init.result as { capabilities: { extensions?: Record<string, unknown> } }).capabilities;
      assert.equal(caps.extensions, undefined);
      noneClient.notify('notifications/initialized');

      const toolsRes = await noneClient.request('tools/list');
      const tools = (
        toolsRes.result as { tools: Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }> }
      ).tools;
      assert.ok(tools.every(t => t._meta?.ui?.resourceUri === undefined));
      const resList = await noneClient.request('resources/list');
      assert.deepEqual((resList.result as { resources: unknown[] }).resources, []);
      const readDenied = await noneClient.request('resources/read', { uri: 'ui://mlstack/study-dashboard' });
      assert.equal((readDenied.error as { code: number }).code, -32002);
    } finally {
      await noneClient.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('R5 replays explicit decisions across CLI, MCP and reports and isolates final evidence', async t => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'mlstack-r5-')));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const store = new Store(project);
  t.after(() => store.close());
  opInit(store);
  const study = createStudy(store, 'Replay', 'Measure mixup');
  const protocol = { dataset: 'bench', split: 'val', evaluation: 'accuracy' };
  const make = (name: string, seed: number, value: number | null) => {
    const r = propose(store, study.id, { name, command: ['node', 'train.js'], seed, metric: 'accuracy',
      direction: 'maximize', timeout_seconds: 60, protocol }, { annotations: { hypothesis: name } });
    r.status = value == null ? 'failed' : 'completed';
    store.put('runs', r);
    if (value != null) {
      const dir = runDirectory(store, r.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'accuracy', value, step: 5 }] }));
      ingest(store, r.id);
      const completed = store.run(r.id);
      completed.summary_metrics!.wall_time_sec = seed + 10;
      store.put('runs', completed);
    }
    return r.id;
  };
  const base = [make('base', 1, 0.6), make('base', 2, 0.65)];
  const failed = make('mixup never ran', 3, null);
  const lost = [make('mixup lost', 1, 0.5), make('mixup lost', 2, 0.55)];
  const winner = [make('better', 1, 0.8), make('better', 2, 0.85)];
  promoteCandidate(store, study.id, base, undefined, undefined, { allowBaselineEstablishment: true });
  const client = new StdioMcpClient(['--project', project]);
  t.after(() => client.close());
  await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  client.notify('notifications/initialized');
  const read = async (name: string) => {
    const reply = await client.request('tools/call', { name, arguments: { project_root: project, study_id: study.id } });
    const result = reply.result as { isError: boolean; structuredContent: Record<string, unknown> };
    assert.equal(result.isError, false, JSON.stringify(reply));
    return result.structuredContent;
  };
  const parity = async (ids: string[]) => {
    const decision = buildDecisionReportPreview(store, study.id).report;
    const data = buildStructuredReportEvidence(store, study.id);
    const cli = await runMlctl(['study', 'show', study.id, '--project', project, '--json']);
    assert.deepEqual(decision.evidence.original_baseline_run_ids, base);
    assert.deepEqual(decision.evidence.treatment_run_ids, ids);
    assert.equal(decision.comparison?.n, 2);
    assert.deepEqual(decision.evidence.excluded, []);
    assert.equal(decision.evidence.costs.find(r => r.run_id === ids[0])?.wall_time_sec, 11);
    for (const output of [data, cli.output, await read('mlstack_study_show'), await read('mlstack_report_data')]) {
      assert.deepEqual(JSON.parse(JSON.stringify((output as typeof data).evidence)), JSON.parse(JSON.stringify(decision.evidence)));
    }
  };
  assert.throws(() => promoteCandidate(store, study.id, lost, base), /Promotion gate failed/);
  await parity(lost);
  assert.equal(buildDecisionReportPreview(store, study.id).report.apply_command, null);
  assert.equal(buildDecisionReportPreview(store, study.id).report.recommended_run, null);
  assert.throws(() => promoteCandidate(store, study.id, [failed], base), /Promotion gate failed/);
  const incomplete = buildDecisionReportPreview(store, study.id).report;
  assert.deepEqual(incomplete.evidence.excluded.map(x => x.run_id), [failed]);
  assert.equal(incomplete.comparison, null);
  promoteCandidate(store, study.id, winner, base);
  await parity(winner);
  const external = importExternalRun(store, study.id, { schema_version: 1, name: 'external', metric: 'accuracy',
    direction: 'maximize', seed: 1, protocol, metrics: [{ name: 'accuracy', value: 0.45, step: 5 }] });
  promoteCandidate(store, study.id, [winner[0]!], [external.id]);
  const mixed = buildDecisionReportPreview(store, study.id).report;
  assert.equal(mixed.evidence.comparison?.n, 1);
  assert.equal(mixed.comparison?.n, 1);
  assert.match(mixed.caveats.join(' '), /external evidence_provenance/);
  const savedOrigBase = store.study(study.id).original_baseline_run_ids;
  const sTmp = store.study(study.id);
  sTmp.original_baseline_run_ids = [external.id];
  store.put('studies', sTmp);
  const mixedExplicit = buildDecisionReportPreview(store, study.id, { candidateRunId: winner[0]! }).report;
  assert.equal(mixedExplicit.comparison?.n, 1);
  assert.equal(mixedExplicit.evidence.comparison?.n, 1);
  sTmp.original_baseline_run_ids = savedOrigBase;
  store.put('studies', sTmp);
  const externalHigh = importExternalRun(store, study.id, { schema_version: 1, name: 'external-high', metric: 'accuracy',
    direction: 'maximize', seed: 1, protocol, metrics: [{ name: 'accuracy', value: 0.95, step: 5 }] });
  assert.throws(() => promoteCandidate(store, study.id, [winner[0]!], [externalHigh.id]), /Promotion gate failed/);
  const mixedRejected = buildDecisionReportPreview(store, study.id).report;
  assert.equal(mixedRejected.evidence.decision, 'rejected');
  assert.equal(mixedRejected.evidence.comparison?.n, 1);
  assert.equal(mixedRejected.comparison?.n, 1);
  assert.equal(mixedRejected.recommended_run, null);
  assert.throws(() => promoteCandidate(store, study.id, [winner[0]!], [external.id], undefined, { strictAuto: true }), /unverified/);
  const historical = { schema_version: 1, name: 'protected-result', metric: 'accuracy', direction: 'maximize',
    protocol: { ...protocol, split: 'test' }, split_role: 'validation',
    metrics: [{ name: 'accuracy', value: 0.999123, step: 5 }] };
  const imported = importExternalRun(store, study.id, historical);
  compare(store, base[0]!, imported.id);
  const events = await client.request('tools/call', { name: 'mlstack_events',
    arguments: { project_root: project, type: 'comparison.created' } });
  assert.match(JSON.stringify(events), /"protected":true/);
  assert.doesNotMatch(JSON.stringify(events), /0\.999123/);
  const delta = await client.request('tools/call', { name: 'mlstack_study_delta',
    arguments: { project_root: project, study_id: study.id, since_seq: 0 } });
  assert.doesNotMatch(JSON.stringify(delta), /0\.999123/);
  const packet = buildStudyStatePacket(store, study.id);
  assert.ok(packet.research?.open_questions.some(x => x.run_id === failed));
  assert.ok(packet.research?.observations.some(x => x.run_id === lost[0]));
  assert.doesNotMatch(JSON.stringify(packet), /0\.999123|protected-result/);
  assert.doesNotMatch(JSON.stringify(await read('mlstack_study_next_packet')), /0\.999123|protected-result/);
  for (const name of ['mlstack_run_show', 'mlstack_run_metrics', 'mlstack_run_diff']) {
    const result = await client.request('tools/call', { name,
      arguments: { project_root: project, ...(name === 'mlstack_run_metrics' ? { run_ids: [imported.id] } : { run_id: imported.id }) } });
    assert.equal((result.result as { isError: boolean }).isError, true);
    assert.doesNotMatch(JSON.stringify(result), /0\.999123/);
  }
  assert.equal(store.listEvalPeeks({ split_role: 'holdout' })[0]?.peek_count, 1);
  const disguisedPreview = previewExperimentProposal(store, study.id, {
    name: 'disguised-test',
    command: ['node', 'train.js'],
    metric: 'accuracy',
    direction: 'maximize',
    timeout_seconds: 60,
    protocol: { ...protocol, split: 'test' },
    split_role: 'validation',
  });
  assert.equal(disguisedPreview.eligible, false);
  assert.equal(disguisedPreview.dataset_version.split_role, 'holdout');
  assert.ok(disguisedPreview.errors.some(e => /Protected split/i.test(e.message)));
  assert.throws(() => freezeFinalists(store, study.id, winner), /Complete/);
  const ckpt1Src = join(project, 'ckpt-1.pt');
  const ckpt5Src = join(project, 'ckpt-5.pt');
  writeFileSync(ckpt1Src, 'winner-checkpoint-step-1');
  writeFileSync(ckpt5Src, 'winner-checkpoint-step-5');
  const ckptStep1 = saveCheckpoint(store, winner[1]!, 1, ckpt1Src).sha256;
  const ckptStep5 = saveCheckpoint(store, winner[1]!, 5, ckpt5Src).sha256;
  setStudyStatus(store, study.id, 'completed');
  assert.throws(() => freezeFinalists(store, study.id, [imported.id]), /verified/);
  const frozen = freezeFinalists(store, study.id, winner);
  assert.equal(frozen.runs[1]?.checkpoints.length, 1);
  assert.equal(frozen.runs[1]?.checkpoints[0]?.sha256, ckptStep5);
  assert.throws(() => freezeFinalists(store, study.id, lost), /already frozen/);
  assert.throws(() => setStudyStatus(store, study.id, 'active'), /Frozen/);
  const decisionsBeforeFrozenPromote = store.events({ aggregate_id: study.id, type: 'study.comparison_decided', limit: 20 }).length;
  assert.throws(() => promoteCandidate(store, study.id, [failed], base), /Frozen/);
  assert.equal(
    store.events({ aggregate_id: study.id, type: 'study.comparison_decided', limit: 20 }).length,
    decisionsBeforeFrozenPromote,
  );
  // Frozen autonomous study also refuses protocol unlocks (even if an autonomous config is attached).
  const autoStudy = store.study(study.id);
  autoStudy.config = {
    command_template: ['node', 'train.js'],
    immutable_paths: ['eval.js'],
    mutable_paths: ['train.js'],
    max_runs: 3,
    max_wall_time_sec: 60,
    max_total_wall_time_sec: 180,
    immutable_digest: '0'.repeat(64),
    approved_at: null,
    approval_digest: null,
  };
  store.put('studies', autoStudy);
  writeFileSync(join(project, 'unlock.patch'), 'diff --git a/eval.js b/eval.js\n--- a/eval.js\n+++ b/eval.js\n@@ -1 +1 @@\n-a\n+b\n');
  assert.throws(() => proposeStudyUnlock(store, study.id, 'unlock.patch', 'Post-freeze unlock attempt', 'agent'), /Frozen/);
  assert.throws(() => importExternalRun(store, study.id, { ...historical, parent_run_id: lost[0] }), /frozen finalist/);
  const final = { ...historical, parent_run_id: winner[0], source_digest: frozen.runs[0]!.source_digest };
  assert.throws(() => importExternalRun(store, study.id, final), /seed/);
  assert.throws(() => importExternalRun(store, study.id, { ...final, seed: 1, source_digest: 'b'.repeat(64) }), /source/);
  assert.throws(() => importExternalRun(store, study.id, { ...final, seed: 1, checkpoint_sha256: 'a'.repeat(64) }), /checkpoint/);
  const accepted = importExternalRun(store, study.id, { ...final, seed: 1 });
  assert.equal(accepted.final_evaluation?.source_digest, final.source_digest);
  assert.equal(accepted.final_evaluation?.checkpoint_sha256, null);
  const finalCkpt = { ...historical, parent_run_id: winner[1], seed: 2, source_digest: frozen.runs[1]!.source_digest };
  assert.throws(() => importExternalRun(store, study.id, finalCkpt), /checkpoint/);
  assert.throws(() => importExternalRun(store, study.id, { ...finalCkpt, checkpoint_sha256: ckptStep1 }), /checkpoint/);
  const acceptedCkpt = importExternalRun(store, study.id, { ...finalCkpt, checkpoint_sha256: ckptStep5 });
  assert.equal(acceptedCkpt.final_evaluation?.checkpoint_sha256, ckptStep5);
  const finalEvidence = buildDecisionReportPreview(store, study.id).report.evidence;
  assert.equal(finalEvidence.costs.find(c => c.run_id === imported.id)?.role, 'historical_holdout');
  assert.equal(finalEvidence.costs.find(c => c.run_id === accepted.id)?.role, 'final');
  assert.equal(finalEvidence.costs.find(c => c.run_id === acceptedCkpt.id)?.final_evaluation?.checkpoint_sha256, ckptStep5);
  assert.equal(store.listEvalPeeks({ split_role: 'holdout' })[0]?.peek_count, 3);
});
