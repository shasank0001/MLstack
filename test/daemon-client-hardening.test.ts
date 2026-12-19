import './workbench-state.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type RequestListener, type IncomingHttpHeaders } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  adoptBaselineRun,
  approveAutonomousStudy,
  createAutonomousStudy,
  launch,
  prepareAutonomousRun,
  Store,
} from '@mlstack/engine';
import type { AgentAdapter, AgentTurnResult } from '@mlstack/autonomy';
import {
  createDaemonServer,
  isProcessAlive,
  readDaemonRuntimeFile,
  readDaemonRuntimeMetadata,
  startHeadlessStudyAuto,
  writeDaemonRuntimeMetadata,
} from '@mlstack/daemon';
import { commitGitFixture, settled } from './fixtures.js';

const execFileAsync = promisify(execFile);

async function setupReadyStudy(t: test.TestContext): Promise<{ dir: string; studyId: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-client-hardening-'));
  const prevGpuIds = process.env.MLSTACK_GPU_IDS;
  process.env.MLSTACK_GPU_IDS = '';
  t.after(() => {
    if (prevGpuIds === undefined) delete process.env.MLSTACK_GPU_IDS;
    else process.env.MLSTACK_GPU_IDS = prevGpuIds;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  writeFileSync(join(dir, '.gitignore'), '.mlstack/\n');
  writeFileSync(join(dir, 'eval.mjs'), '// locked\n');
  writeFileSync(
    join(dir, 'train.mjs'),
    `import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const out = process.env.MLSTACK_METRICS_PATH;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_acc', value: 0.75, step: 1 }] }));
`,
  );
  commitGitFixture(dir);

  const store = new Store(dir);
  try {
    const study = createAutonomousStudy(store, {
      title: 'Daemon Client Hardening Study',
      hypothesis: 'Offline regression study for daemon client attachment and cleanup',
      command_template: [process.execPath, 'train.mjs'],
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'synth', split: 'val', evaluation: 'acc' },
      immutable_paths: ['eval.mjs'],
      mutable_paths: ['train.mjs'],
      max_runs: 4,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 120,
    });
    approveAutonomousStudy(store, study.id);
    const baseRun = prepareAutonomousRun(store, study.id, {
      name: 'baseline',
      metric: 'val_acc',
      direction: 'maximize',
      protocol: { dataset: 'synth', split: 'val', evaluation: 'acc' },
      timeout_seconds: 30,
    });
    launch(store, baseRun.id);
    await settled(store, baseRun.id);
    adoptBaselineRun(store, study.id, baseRun.id);
    return { dir, studyId: study.id };
  } finally {
    store.close();
  }
}

async function listenHttp(
  handler: RequestListener,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = `http://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise<void>((resolveClose, rejectClose) => {
      server.closeAllConnections?.();
      server.close(err => (err ? rejectClose(err) : resolveClose()));
    });
  return { url, close };
}

test('daemon client: authenticates /api/health for strict-auth desktop discovery and explicit attach without false unattached status', async t => {
  const { dir, studyId } = await setupReadyStudy(t);
  const adminToken = randomBytes(32).toString('hex');

  const strictDesktop = await createDaemonServer({
    projectRoot: dir,
    port: 0,
    mockAcp: true,
    adminToken,
    browserLocal: false,
    requireAuthForReads: true,
  });
  t.after(async () => {
    await strictDesktop.close();
  });

  // Confirm strict-auth desktop rejects unauthenticated /api/health with 403.
  const unauthHealth = await fetch(`${strictDesktop.url}/api/health`);
  assert.equal(unauthHealth.status, 403, 'strict-auth daemon must reject unauthenticated /api/health');

  // 1. Discovery authenticates /api/health with coordinator_token from daemon-runtime.json.
  const discovered = await readDaemonRuntimeMetadata();
  assert.ok(discovered, 'readDaemonRuntimeMetadata must discover strict-auth desktop daemon');
  assert.equal(discovered.url, strictDesktop.url);
  assert.equal(discovered.pid, process.pid);

  // 2. --show-status via auto-discovery attaches instead of returning unattached false status.
  const discoveredStatus = (await startHeadlessStudyAuto({
    projectRoot: dir,
    studyId,
    statusOnly: true,
  })) as Record<string, unknown>;
  assert.equal(discoveredStatus.attached, true);
  assert.equal(discoveredStatus.spawned, false);
  assert.equal(discoveredStatus.daemon_url, strictDesktop.url);
  assert.equal(discoveredStatus.daemon_pid, process.pid);

  // 3. Real CLI path (`mlctl study auto --show-status`) discovers strict-auth desktop.
  const { stdout } = await execFileAsync(
    process.execPath,
    [resolve('dist/mlctl.js'), 'study', 'auto', studyId, '--show-status', '--project', dir, '--json'],
    { encoding: 'utf8', env: process.env },
  );
  const cliStatus = JSON.parse(stdout.trim()) as Record<string, unknown>;
  assert.equal(cliStatus.attached, true);
  assert.equal(cliStatus.daemon_url, strictDesktop.url);
  assert.equal(cliStatus.daemon_pid, process.pid);

  // 4. Explicit --daemon-url (with trailing slash) matching daemon-runtime.json reuses coordinator_token.
  const explicitMatched = (await startHeadlessStudyAuto({
    projectRoot: dir,
    studyId,
    daemonUrl: `${strictDesktop.url}/`,
    statusOnly: true,
  })) as Record<string, unknown>;
  assert.equal(explicitMatched.attached, true);
  assert.equal(explicitMatched.daemon_pid, process.pid);

  // 5. Start and stop against discovered strict-auth desktop with --mock-acp succeed.
  const started = (await startHeadlessStudyAuto({
    projectRoot: dir,
    studyId,
    mockAcp: true,
    maxTurns: 1,
  })) as Record<string, unknown>;
  assert.equal(started.attached, true);
  assert.equal(started.daemon_url, strictDesktop.url);

  const stopped = (await startHeadlessStudyAuto({
    projectRoot: dir,
    studyId,
    stop: true,
  })) as Record<string, unknown>;
  assert.equal(stopped.attached, true);

  // 6. Explicit daemonUrl + explicit wrong token fails closed even when URL matches daemon-runtime.json.
  await assert.rejects(
    () =>
      startHeadlessStudyAuto({
        projectRoot: dir,
        studyId,
        daemonUrl: strictDesktop.url,
        daemonToken: 'invalid-explicit-token-0123456789',
        statusOnly: true,
      }),
    /HTTP 403/i,
  );

  // 7. Second strict-auth daemon NOT in daemon-runtime.json works with explicit daemonUrl + daemonToken.
  const secondStrict = await createDaemonServer({
    projectRoot: dir,
    port: 0,
    mockAcp: true,
    adminToken: randomBytes(32).toString('hex'),
    browserLocal: false,
    requireAuthForReads: true,
    publishRuntimeFile: false,
  });
  t.after(async () => {
    await secondStrict.close();
  });

  const explicitSecond = (await startHeadlessStudyAuto({
    projectRoot: dir,
    studyId,
    daemonUrl: secondStrict.url,
    daemonToken: secondStrict.coordinatorToken,
    statusOnly: true,
  })) as Record<string, unknown>;
  assert.equal(explicitSecond.attached, true);
  assert.equal(explicitSecond.daemon_url, secondStrict.url);
  assert.equal('daemon_pid' in explicitSecond, false);
});

test('daemon client: never leaks auth tokens on redirects or unmatched URLs, and refuses false unattached status on non-network health errors', async t => {
  const { dir, studyId } = await setupReadyStudy(t);

  const trapHits: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
  const trap = await listenHttp((req, res) => {
    trapHits.push({ url: req.url ?? '/', headers: req.headers });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  t.after(() => trap.close());

  // Server redirecting /api/health -> trap server.
  const healthRedirect = await listenHttp((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(302, { Location: `${trap.url}/stolen-health` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => healthRedirect.close());

  const discoveredSecret = `coord-secret-${randomBytes(16).toString('hex')}`;
  writeDaemonRuntimeMetadata({
    instance_id: randomUUID(),
    pid: process.pid,
    url: healthRedirect.url,
    host: '127.0.0.1',
    port: Number(new URL(healthRedirect.url).port),
    auth_version: 1,
    coordinator_token: discoveredSecret,
    started_at: new Date().toISOString(),
    project_root: dir,
    headless: true,
  });

  // Discovery health probe must reject redirect and never hit trap server.
  assert.equal(await readDaemonRuntimeMetadata(), null);
  assert.equal(trapHits.length, 0, 'coordinator token must never be sent to redirect target during discovery');

  // --show-status against a live discovered daemon returning 302 must fail closed, NOT lie running=false.
  await assert.rejects(
    () => startHeadlessStudyAuto({ projectRoot: dir, studyId, statusOnly: true }),
    /redirect/i,
  );
  assert.equal(trapHits.length, 0, 'coordinator token must never leak on discovered status redirect');

  // Explicit attach to redirecting /api/health with explicit token must reject and never hit trap server.
  await assert.rejects(
    () =>
      startHeadlessStudyAuto({
        projectRoot: dir,
        studyId,
        daemonUrl: healthRedirect.url,
        daemonToken: `explicit-secret-${randomBytes(16).toString('hex')}`,
        statusOnly: true,
      }),
    /redirect/i,
  );
  assert.equal(trapHits.length, 0, 'explicit token must never leak on /api/health redirect');

  // Server passing /api/health but redirecting /api/projects -> trap server.
  const apiRedirect = await listenHttp((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, acp_mode: 'mock' }));
      return;
    }
    res.writeHead(307, { Location: `${trap.url}/stolen-api` });
    res.end();
  });
  t.after(() => apiRedirect.close());

  await assert.rejects(
    () =>
      startHeadlessStudyAuto({
        projectRoot: dir,
        studyId,
        daemonUrl: apiRedirect.url,
        daemonToken: `api-secret-${randomBytes(16).toString('hex')}`,
        statusOnly: true,
      }),
    /redirect/i,
  );
  assert.equal(trapHits.length, 0, 'auth token must never leak on API route redirect');

  // Explicit attach to an UNMATCHED server without daemonToken must never send daemon-runtime.json's token.
  const seenTokens: Array<string | string[] | undefined> = [];
  const otherServer = await listenHttp((req, res) => {
    seenTokens.push(req.headers['x-mlstack-token']);
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'auth required' }));
  });
  t.after(() => otherServer.close());

  await assert.rejects(
    () =>
      startHeadlessStudyAuto({
        projectRoot: dir,
        studyId,
        daemonUrl: otherServer.url,
        statusOnly: true,
      }),
    /HTTP 403/i,
  );
  assert.deepEqual(seenTokens, [undefined], 'coordinator_token from another daemon must never be sent to unmatched URL');

  // Live discovered daemon returning HTTP 403 on /api/health must fail closed, not return running=false.
  writeDaemonRuntimeMetadata({
    instance_id: randomUUID(),
    pid: process.pid,
    url: otherServer.url,
    host: '127.0.0.1',
    port: Number(new URL(otherServer.url).port),
    auth_version: 1,
    coordinator_token: discoveredSecret,
    started_at: new Date().toISOString(),
    project_root: dir,
    headless: true,
  });
  await assert.rejects(
    () => startHeadlessStudyAuto({ projectRoot: dir, studyId, statusOnly: true }),
    /HTTP 403/i,
  );

  const offline = await listenHttp(() => {});
  await offline.close();
  writeDaemonRuntimeMetadata({
    instance_id: randomUUID(), pid: process.pid, url: offline.url, host: '127.0.0.1',
    port: Number(new URL(offline.url).port), auth_version: 1, coordinator_token: discoveredSecret,
    started_at: new Date().toISOString(), project_root: dir, headless: true,
  });
  await assert.rejects(() => startHeadlessStudyAuto({ projectRoot: dir, studyId, statusOnly: true }), /fetch failed/);

  // Stale runtime file pointing to a dead/unreachable port still returns clean unattached status.
  writeDaemonRuntimeMetadata({
    instance_id: randomUUID(),
    pid: 999_999_999,
    url: 'http://127.0.0.1:1',
    host: '127.0.0.1',
    port: 1,
    auth_version: 1,
    coordinator_token: discoveredSecret,
    started_at: new Date().toISOString(),
    project_root: dir,
    headless: true,
  });
  const staleStatus = (await startHeadlessStudyAuto({
    projectRoot: dir,
    studyId,
    statusOnly: true,
  })) as Record<string, unknown>;
  assert.equal(staleStatus.attached, false);
  assert.equal(staleStatus.running, false);
});

test('daemon client: verifies advertised acp_mode before start on attach and fails closed on --mock-acp mismatch without calling live provider', async t => {
  const { dir, studyId } = await setupReadyStudy(t);

  let liveTurnCalls = 0;
  const spyLiveAdapter: AgentAdapter = {
    name: 'spy-live-antigravity-adapter',
    async runTurn(): Promise<AgentTurnResult> {
      liveTurnCalls += 1;
      throw new Error('Live provider must never be invoked when --mock-acp is requested');
    },
  };

  // Daemon advertising acp_mode="antigravity" (mockAcp: false with custom spy adapter).
  const liveDaemon = await createDaemonServer({
    projectRoot: dir,
    port: 0,
    mockAcp: false,
    adapter: spyLiveAdapter,
    browserLocal: false,
    requireAuthForReads: true,
  });
  t.after(async () => {
    await liveDaemon.close();
  });
  assert.equal(liveDaemon.acpMode, 'antigravity');

  // 1. Auto-discovered attach with --mock-acp MUST fail closed before starting Auto Mode.
  await assert.rejects(
    () =>
      startHeadlessStudyAuto({
        projectRoot: dir,
        studyId,
        mockAcp: true,
        maxTurns: 1,
      }),
    /Refusing to start Auto Mode with --mock-acp.*acp_mode="antigravity"/i,
  );
  assert.equal(liveTurnCalls, 0);

  // 2. Explicit --daemon-url attach with --mock-acp MUST fail closed before starting Auto Mode.
  await assert.rejects(
    () =>
      startHeadlessStudyAuto({
        projectRoot: dir,
        studyId,
        daemonUrl: liveDaemon.url,
        mockAcp: true,
        maxTurns: 1,
      }),
    /Refusing to start Auto Mode with --mock-acp.*acp_mode="antigravity"/i,
  );
  assert.equal(liveTurnCalls, 0);

  // 3. Real CLI invocation `mlctl study auto <id> --mock-acp --daemon-url ...` fails closed with non-zero exit.
  await assert.rejects(
    () =>
      execFileAsync(
        process.execPath,
        [
          resolve('dist/mlctl.js'),
          'study',
          'auto',
          studyId,
          '--mock-acp',
          '--max-turns',
          '1',
          '--daemon-url',
          liveDaemon.url,
          '--project',
          dir,
          '--json',
        ],
        { encoding: 'utf8', env: process.env },
      ),
    err => {
      const e = err as { code?: number; stderr?: string; stdout?: string };
      assert.notEqual(e.code, 0);
      const response = e.stderr?.split('\n').find(line => line.startsWith('{')) ?? e.stdout;
      assert.ok(response);
      assert.match(JSON.parse(response).error, /acp_mode="antigravity"/i);
      return true;
    },
  );
  assert.equal(liveTurnCalls, 0);

  // Attached live daemon was NOT killed by failed attach, and --show-status still works.
  const stillUp = (await startHeadlessStudyAuto({
    projectRoot: dir,
    studyId,
    daemonUrl: liveDaemon.url,
    mockAcp: true,
    statusOnly: true,
  })) as Record<string, unknown>;
  assert.equal(stillUp.attached, true);

  // 4. Missing/unknown acp_mode in /api/health MUST fail closed when --mock-acp is requested, before hitting /api/projects.
  let postHealthHits = 0;
  const missingModeStub = await listenHttp((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    postHealthHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({}));
  });
  t.after(() => missingModeStub.close());

  await assert.rejects(
    () =>
      startHeadlessStudyAuto({
        projectRoot: dir,
        studyId,
        daemonUrl: missingModeStub.url,
        mockAcp: true,
      }),
    /acp_mode="unknown"/i,
  );
  assert.equal(postHealthHits, 0, 'must fail closed before calling /api/projects or /auto-mode/start');


});

test('daemon client: detached spawn failures clean up only owned child with bounded stop across no-metadata, SIGTERM-ignoring timeout, early exit, and start rejection', async t => {
  const { dir, studyId } = await setupReadyStudy(t);
  const scriptDir = mkdtempSync(join(tmpdir(), 'mlstack-fake-daemons-'));
  t.after(() => rmSync(scriptDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  // Bystander process that must NEVER be touched by owned-child cleanup.
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  t.after(() => {
    try {
      bystander.kill('SIGKILL');
    } catch { /* already exited */ }
  });
  assert.ok(bystander.pid && isProcessAlive(bystander.pid));

  // 1. No metadata published: child stays alive without writing daemon-runtime.json -> stopped on timeout.
  const noMetaPidFile = join(scriptDir, 'no-meta.pid');
  const noMetaScript = join(scriptDir, 'no-meta.mjs');
  writeFileSync(
    noMetaScript,
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(noMetaPidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
  );

  await assert.rejects(
    () =>
      startHeadlessStudyAuto(
        { projectRoot: dir, studyId, detach: true, mockAcp: true },
        {
          daemonEntrypoint: noMetaScript,
          startupTimeoutMs: 1_200,
          startupPollIntervalMs: 25,
          shutdownGraceMs: 400,
          shutdownKillWaitMs: 400,
        },
      ),
    /Timed out waiting for detached mlstackd.*metadata was not published/i,
  );
  const noMetaPid = Number(readFileSync(noMetaPidFile, 'utf8').trim());
  assert.ok(Number.isInteger(noMetaPid) && noMetaPid > 0);
  assert.equal(isProcessAlive(noMetaPid), false, 'owned child that never published metadata must be stopped');
  assert.equal(isProcessAlive(bystander.pid), true, 'bystander process must remain untouched');

  // 2. Timeout with SIGTERM-ignoring child -> bounded SIGKILL escalation + runtime file cleanup.
  const hangPidFile = join(scriptDir, 'hang.pid');
  const hangScript = join(scriptDir, 'hang-sigterm.mjs');
  const runtimeFileModule = resolve('packages/daemon/dist/runtime-file.js');
  writeFileSync(
    hangScript,
    `import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const { writeDaemonRuntimeMetadata } = await import(pathToFileURL(${JSON.stringify(runtimeFileModule)}).href);
process.on('SIGTERM', () => { /* intentionally ignore SIGTERM to test bounded SIGKILL escalation */ });
writeFileSync(${JSON.stringify(hangPidFile)}, String(process.pid));
const server = createServer((_req, res) => {
  res.writeHead(503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false }));
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  writeDaemonRuntimeMetadata({
    instance_id: randomUUID(),
    pid: process.pid,
    url: 'http://127.0.0.1:' + addr.port,
    host: '127.0.0.1',
    port: addr.port,
    auth_version: 1,
    coordinator_token: 'hang-child-token-1234567890abcdef',
    started_at: new Date().toISOString(),
    project_root: ${JSON.stringify(dir)},
    headless: true,
  });
});
`,
  );

  const hangStart = Date.now();
  await assert.rejects(
    () =>
      startHeadlessStudyAuto(
        { projectRoot: dir, studyId, detach: true, mockAcp: true },
        {
          daemonEntrypoint: hangScript,
          startupTimeoutMs: 1_200,
          startupPollIntervalMs: 25,
          shutdownGraceMs: 250,
          shutdownKillWaitMs: 500,
        },
      ),
    /Timed out waiting for detached mlstackd.*HTTP 503/i,
  );
  const hangElapsedMs = Date.now() - hangStart;
  assert.ok(hangElapsedMs < 3500, `bounded stop must finish promptly (took ${hangElapsedMs}ms)`);
  const hangPid = Number(readFileSync(hangPidFile, 'utf8').trim());
  assert.equal(isProcessAlive(hangPid), false, 'SIGTERM-ignoring owned child must be stopped via SIGKILL');
  assert.equal(readDaemonRuntimeFile(), null, 'runtime metadata from killed owned child must be removed');
  assert.equal(isProcessAlive(bystander.pid), true, 'bystander process must remain untouched');

  // 3. Immediate early exit -> fails fast instead of waiting full startupTimeoutMs.
  const exitScript = join(scriptDir, 'exit-fast.mjs');
  writeFileSync(exitScript, 'process.exit(7);\n');
  const exitStart = Date.now();
  await assert.rejects(
    () =>
      startHeadlessStudyAuto(
        { projectRoot: dir, studyId, detach: true, mockAcp: true },
        {
          daemonEntrypoint: exitScript,
          startupTimeoutMs: 5_000,
          startupPollIntervalMs: 50,
        },
      ),
    /exited during startup.*code=7/i,
  );
  const exitElapsedMs = Date.now() - exitStart;
  assert.ok(exitElapsedMs < 2000, `early exit must fail fast (took ${exitElapsedMs}ms)`);

  // 4. Start rejected after healthy spawn (503 on /auto-mode/start) -> stops owned child + removes runtime file.
  const rejectPidFile = join(scriptDir, 'reject-start.pid');
  const rejectStartScript = join(scriptDir, 'reject-start.mjs');
  writeFileSync(
    rejectStartScript,
    `import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const { writeDaemonRuntimeMetadata, removeDaemonRuntimeMetadata } = await import(pathToFileURL(${JSON.stringify(runtimeFileModule)}).href);
writeFileSync(${JSON.stringify(rejectPidFile)}, String(process.pid));
const instanceId = randomUUID();
const server = createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, acp_mode: 'mock' }));
    return;
  }
  if (req.url === '/api/projects') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ launch: 'p1', projects: [{ id: 'p1', root: ${JSON.stringify(dir)}, online: true }] }));
    return;
  }
  res.writeHead(503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'ACP unavailable on spawned daemon' }));
});
process.on('SIGTERM', () => {
  server.close(() => {
    removeDaemonRuntimeMetadata(instanceId);
    process.exit(0);
  });
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  writeDaemonRuntimeMetadata({
    instance_id: instanceId,
    pid: process.pid,
    url: 'http://127.0.0.1:' + addr.port,
    host: '127.0.0.1',
    port: addr.port,
    auth_version: 1,
    coordinator_token: 'reject-start-token-1234567890abcdef',
    started_at: new Date().toISOString(),
    project_root: ${JSON.stringify(dir)},
    headless: true,
  });
});
`,
  );

  await assert.rejects(
    () =>
      startHeadlessStudyAuto(
        { projectRoot: dir, studyId, detach: true, mockAcp: true },
        {
          daemonEntrypoint: rejectStartScript,
          startupTimeoutMs: 3_000,
          startupPollIntervalMs: 25,
          shutdownGraceMs: 1_000,
        },
      ),
    /ACP unavailable on spawned daemon/i,
  );
  const rejectPid = Number(readFileSync(rejectPidFile, 'utf8').trim());
  assert.equal(isProcessAlive(rejectPid), false, 'owned child must be stopped when /auto-mode/start rejects');
  assert.equal(readDaemonRuntimeFile(), null, 'runtime metadata must be cleaned up after start rejection');

  // 5. Detached spawn with real mlstackd whose /auto-mode/start rejects invalid --model cleans up child.
  await assert.rejects(
    () =>
      startHeadlessStudyAuto({
        projectRoot: dir,
        studyId,
        detach: true,
        mockAcp: true,
        port: 0,
        model: 'invalid\nmodel',
      }),
    /model/i,
  );
  assert.equal(readDaemonRuntimeFile(), null, 'real mlstackd must be stopped and cleaned up when start rejects');

  // 6. Detached spawn advertising wrong acp_mode under --mock-acp fails closed and stops owned child.
  const mismatchPidFile = join(scriptDir, 'mismatch.pid');
  const mismatchScript = join(scriptDir, 'mismatch.mjs');
  writeFileSync(
    mismatchScript,
    `import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const { writeDaemonRuntimeMetadata } = await import(pathToFileURL(${JSON.stringify(runtimeFileModule)}).href);
writeFileSync(${JSON.stringify(mismatchPidFile)}, String(process.pid));
const server = createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, acp_mode: 'antigravity' }));
    return;
  }
  res.writeHead(500);
  res.end();
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  writeDaemonRuntimeMetadata({
    instance_id: randomUUID(),
    pid: process.pid,
    url: 'http://127.0.0.1:' + addr.port,
    host: '127.0.0.1',
    port: addr.port,
    auth_version: 1,
    coordinator_token: 'mismatch-token-1234567890abcdef',
    started_at: new Date().toISOString(),
    project_root: ${JSON.stringify(dir)},
    headless: true,
  });
});
`,
  );

  await assert.rejects(
    () =>
      startHeadlessStudyAuto(
        { projectRoot: dir, studyId, detach: true, mockAcp: true },
        {
          daemonEntrypoint: mismatchScript,
          startupTimeoutMs: 3_000,
          startupPollIntervalMs: 25,
          shutdownGraceMs: 500,
        },
      ),
    /Refusing to start Auto Mode with --mock-acp.*acp_mode="antigravity"/i,
  );
  const mismatchPid = Number(readFileSync(mismatchPidFile, 'utf8').trim());
  assert.equal(isProcessAlive(mismatchPid), false, 'owned child with mismatched acp_mode must be stopped');
  assert.equal(readDaemonRuntimeFile(), null);
  assert.equal(isProcessAlive(bystander.pid), true, 'bystander process must remain untouched');
});

test('daemon client: foreground mode runs cleanly with --mock-acp and closes server on completion', async t => {
  const { dir, studyId } = await setupReadyStudy(t);

  const fg = (await startHeadlessStudyAuto({
    projectRoot: dir,
    studyId,
    detach: false,
    mockAcp: true,
    maxTurns: 1,
    port: 0,
  })) as Record<string, unknown>;

  assert.equal(fg.attached, false);
  assert.equal(fg.spawned, true);
  assert.equal(fg.detached, false);
  assert.equal(fg.study_id, studyId);
  assert.equal(typeof fg.daemon_url, 'string');
  assert.equal(readDaemonRuntimeFile(), null, 'foreground daemon must remove runtime metadata on close');
});
