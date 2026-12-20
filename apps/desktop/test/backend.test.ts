import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  readDesktopRecoveryRecord,
  readLinuxBootId,
  readProcessStartTimeTicks,
  readTrustedMode600File,
  recoverOrphanDesktopBackend,
  resolveDesktopRuntimePaths,
  startDesktopBackend,
  writeDesktopRecoveryRecord,
  writeTrustedMode600File,
} from '../src/backend.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function withIsolatedRepo(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'mlstack-desktop-backend-'));
  const prevState = process.env.XDG_STATE_HOME;
  const prevPython = process.env.MLSTACK_PYTHON;
  const stateHome = join(dir, 'xdg-state');
  process.env.XDG_STATE_HOME = stateHome;
  process.env.MLSTACK_PYTHON = '/nonexistent/mlstack-desktop-test-python';
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, '.gitignore'), '.mlstack/\nresults/\n');
  writeFileSync(join(repo, 'eval.py'), 'FIXED = 1\n');
  writeFileSync(
    join(repo, 'train.mjs'),
    [
      "import { writeFileSync, mkdirSync } from 'node:fs';",
      "import { dirname } from 'node:path';",
      'const out = process.env.MLSTACK_METRICS_PATH;',
      "const sleepMs = process.argv.includes('--slow') ? 2200 : 0;",
      "const val = process.argv.includes('--slow') ? 0.25 : 0.5;",
      'if (sleepMs > 0) await new Promise(r => setTimeout(r, sleepMs));',
      'mkdirSync(dirname(out), { recursive: true });',
      "writeFileSync(out, JSON.stringify({ schema_version: 1, metrics: [{ name: 'val_loss', step: 1, value: val }] }));",
    ].join('\n'),
  );
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Desktop Test'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'desktop@local'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

  const cleanups: Array<() => void | Promise<void>> = [];
  const onCleanup = (fn: () => void | Promise<void>) => {
    cleanups.push(fn);
  };
  t.after(async () => {
    let firstError: unknown;
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        await cleanups[i]!();
      } catch (err) {
        if (firstError === undefined) firstError = err;
      }
    }
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
    if (prevPython === undefined) delete process.env.MLSTACK_PYTHON;
    else process.env.MLSTACK_PYTHON = prevPython;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (err) {
      if (firstError === undefined) firstError = err;
    }
    if (firstError !== undefined) throw firstError;
  });
  return { dir, repo, onCleanup };
}

test('startDesktopBackend isolates desktop-admin secret from argv/env/HTML and shuts down cleanly', async t => {
  const { repo, onCleanup } = withIsolatedRepo(t);
  const here = dirname(fileURLToPath(import.meta.url));
  const paths = resolveDesktopRuntimePaths({ startDir: here });
  const backend = await startDesktopBackend({
    projectRoot: repo,
    daemonEntrypoint: paths.daemonEntrypoint,
    staticDir: paths.staticDir,
    mockAcp: true,
    onUnexpectedExit: () => assert.fail('intentional shutdown must not report a backend crash'),
  });
  onCleanup(() => backend.stop());

  assert.equal(backend.token.length, 64);
  assert.ok(backend.url.startsWith('http://127.0.0.1:'));

  // Zero browser-local token injection in served HTML.
  const html = await (await fetch(`${backend.url}/`)).text();
  assert.ok(!html.includes('mlstack-session-token'), 'HTML must not contain mlstack-session-token');
  assert.ok(!html.includes(backend.token), 'HTML must not contain desktop-admin token');

  // Strict auth enforced on reads.
  assert.equal((await fetch(`${backend.url}/api/health`)).status, 403);
  const authHeaders = { 'X-MLStack-Token': backend.token };
  assert.equal((await fetch(`${backend.url}/api/health`, { headers: authHeaders })).status, 200);
  const session = (await (await fetch(`${backend.url}/api/auth/session`, { headers: authHeaders })).json()) as {
    role: string;
  };
  assert.equal(session.role, 'desktop-admin');

  // Secret must NEVER appear on Linux /proc/<pid>/cmdline or /proc/<pid>/environ.
  if (existsSync(`/proc/${backend.pid}/cmdline`)) {
    const cmdline = readFileSync(`/proc/${backend.pid}/cmdline`, 'utf8');
    const environ = readFileSync(`/proc/${backend.pid}/environ`, 'utf8');
    assert.ok(!cmdline.includes(backend.token), 'token must not appear in process cmdline');
    assert.ok(!environ.includes(backend.token), 'token must not appear in process environ');
  }

  await backend.stop();
  assert.equal(isPidAlive(backend.pid), false, 'mlstackd must exit on backend.stop()');
});

test('Desktop refuses health redirects and a live daemon when offline mode was requested', async t => {
  const { dir, onCleanup } = withIsolatedRepo(t);
  let redirected = false;
  let redirectHealth = true;
  let probes = 0;
  const server = createServer((req, res) => {
    if (req.url !== '/api/health') redirected = true;
    else if (redirectHealth) {
      probes++;
      res.writeHead(307, { Location: '/other' }).end();
      return;
    }
    res.end(JSON.stringify({ ok: true, acp_mode: 'antigravity' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onCleanup(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const daemonEntrypoint = join(dir, 'ready.mjs');
  writeFileSync(daemonEntrypoint, `
    console.log(JSON.stringify({ url: 'http://127.0.0.1:${addr.port}' }));
    setInterval(() => {}, 1000);
  `);
  let pid = 0;
  const start = () => startDesktopBackend({
    daemonEntrypoint, staticDir: dir, mockAcp: true, startupTimeoutMs: 1500,
    onSpawned: (_, childPid) => { pid = childPid; },
  });
  await assert.rejects(start, /Timed out polling/);
  assert.ok(probes > 0);
  assert.equal(redirected, false);
  assert.equal(isPidAlive(pid), false);
  redirectHealth = false;
  await assert.rejects(start, /--mock-acp/);
  assert.equal(isPidAlive(pid), false);
});

test('startDesktopBackend reports a daemon exit after readiness', { timeout: 10_000 }, async t => {
  const { onCleanup } = withIsolatedRepo(t);
  const paths = resolveDesktopRuntimePaths({ startDir: dirname(fileURLToPath(import.meta.url)) });
  const events = new EventEmitter();
  const exited = once(events, 'exit');
  const backend = await startDesktopBackend({
    ...paths,
    mockAcp: true,
    onUnexpectedExit: (code, signal) => events.emit('exit', code, signal),
  });
  onCleanup(() => backend.stop());

  const response = await fetch(`${backend.url}/api/projects`, { headers: { 'X-MLStack-Token': backend.token } });
  assert.equal(response.status, 200);
  const registry = await response.json();
  assert.equal(registry.launch, null);
  assert.deepEqual(registry.projects, []);

  process.kill(backend.pid, 'SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  assert.equal(isPidAlive(backend.pid), false);
});

test('detached ML training worker spawned by mlstackd survives SIGTERM and completes across relaunch', async t => {
  const { dir, repo, onCleanup } = withIsolatedRepo(t);
  const here = dirname(fileURLToPath(import.meta.url));
  const paths = resolveDesktopRuntimePaths({ startDir: here });
  const repoRoot = dirname(dirname(paths.daemonEntrypoint));
  const mlctlEntry = join(repoRoot, 'dist', 'mlctl.js');

  execFileSync(process.execPath, [mlctlEntry, '--project', repo, 'init', '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const storeMod = (await import(pathToFileURL(join(repoRoot, 'dist', 'src', 'store.js')).href)) as {
    Store: new (root: string, opts?: { readOnly?: boolean }) => {
      close: () => void;
      run: (id: string) => { id: string; study_id: string; status: string };
      jobFor: (runId: string) => { id: string; status: string; worker: { pid: number } | null } | null;
      list: <T>(table: string) => T[];
      runsForStudy: (studyId: string) => Array<{ id: string; status: string; spec: { name: string } }>;
    };
  };
  const coreMod = (await import(pathToFileURL(join(repoRoot, 'dist', 'src', 'core.js')).href)) as {
    createStudy: (store: unknown, title: string, hypothesis: string) => { id: string };
    propose: (store: unknown, studyId: string, spec: Record<string, unknown>) => { id: string };
    approve: (store: unknown, runId: string) => void;
  };
  const studyMod = (await import(pathToFileURL(join(repoRoot, 'dist', 'src', 'study.js')).href)) as {
    createAutonomousStudy: (store: unknown, input: Record<string, unknown>) => { id: string };
    approveAutonomousStudy: (store: unknown, studyId: string) => void;
  };
  const supMod = (await import(pathToFileURL(join(repoRoot, 'dist', 'src', 'supervisor.js')).href)) as {
    launch: (store: unknown, runId: string) => { id: string; status: string };
  };

  // Run a quick managed baseline first so the autonomous study passes readiness with managed provenance.
  let baselineId: string;
  const baseStore = new storeMod.Store(repo);
  try {
    const baseStudy = baseStore.list<{ id: string }>('studies')[0]?.id ?? coreMod.createStudy(baseStore, 'Init', 'Base').id;
    const baseRun = coreMod.propose(baseStore, baseStudy, {
      name: 'baseline-fast',
      command: [process.execPath, 'train.mjs'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'synth', split: 'val', evaluation: 'loss' },
      timeout_seconds: 30,
      metrics_file: 'results/base.json',
      artifacts: [],
      source_files: ['train.mjs'],
      seed: 1,
    });
    baselineId = baseRun.id;
    coreMod.approve(baseStore, baselineId);
    supMod.launch(baseStore, baselineId);
  } finally {
    baseStore.close();
  }

  const baseDeadline = Date.now() + 10_000;
  let baseStatus = '';
  while (Date.now() < baseDeadline) {
    const s = new storeMod.Store(repo, { readOnly: true });
    try {
      baseStatus = s.run(baselineId).status;
      if (baseStatus === 'completed' || baseStatus === 'failed') break;
    } finally {
      s.close();
    }
    await new Promise(r => setTimeout(r, 80));
  }
  assert.equal(baseStatus, 'completed', 'baseline run must complete before autonomous study');

  let studyId: string;
  const studyStore = new storeMod.Store(repo);
  try {
    const created = studyMod.createAutonomousStudy(studyStore, {
      title: 'Survival Auto Study',
      hypothesis: 'Candidate launched by mlstackd survives daemon SIGTERM',
      root_run_id: baselineId,
      command_template: [process.execPath, 'train.mjs', '--slow'],
      metric: 'val_loss',
      direction: 'minimize',
      protocol: { dataset: 'synth', split: 'val', evaluation: 'loss' },
      immutable_paths: ['eval.py'],
      mutable_paths: ['train.mjs'],
      allowed_output_paths: ['results'],
      max_runs: 3,
      max_wall_time_sec: 30,
      max_total_wall_time_sec: 120,
      max_concurrent_runs: 1,
    });
    studyId = created.id;
    studyMod.approveAutonomousStudy(studyStore, studyId);
  } finally {
    studyStore.close();
  }

  // Test daemon wrapper registering MockAntigravityAcpAdapter with a proposalFactory
  // so mlstackd ITSELF proposes and spawns the detached worker process.
  const wrapperPath = join(dir, 'survival-daemon.mjs');
  const supervisorUrl = pathToFileURL(join(repoRoot, 'dist', 'src', 'supervisor.js')).href;
  const daemonUrl = pathToFileURL(join(repoRoot, 'packages', 'daemon', 'dist', 'index.js')).href;
  writeFileSync(
    wrapperPath,
    [
      `import ${JSON.stringify(supervisorUrl)};`,
      `import { MockAntigravityAcpAdapter, registerDaemonAdapterResolver, runDaemonCli } from ${JSON.stringify(daemonUrl)};`,
      'let proposedOnce = false;',
      'const adapter = new MockAntigravityAcpAdapter({',
      '  proposalFactory: () => {',
      '    if (proposedOnce) return null;',
      '    proposedOnce = true;',
      '    return [{',
      "      name: 'daemon-spawned-survival',",
      '      command: [process.execPath, "train.mjs", "--slow"],',
      "      metric: 'val_loss',",
      "      direction: 'minimize',",
      "      protocol: { dataset: 'synth', split: 'val', evaluation: 'loss' },",
      '      timeout_seconds: 30,',
      "      metrics_file: 'results/metrics.json',",
      '      artifacts: [],',
      "      source_files: ['train.mjs'],",
      '      seed: 1,',
      '    }];',
      '  },',
      '});',
      "registerDaemonAdapterResolver(() => ({ adapter, acpMode: 'mock', acpDetail: 'survival test' }));",
      'await runDaemonCli();',
    ].join('\n'),
  );

  let workerPid = 0;
  let survivedVerified = false;
  onCleanup(() => {
    if (!survivedVerified && workerPid > 0 && isPidAlive(workerPid)) {
      try {
        process.kill(workerPid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
  });

  // Start backend #1 and let Auto Mode inside mlstackd propose + launch the detached worker.
  const backend1 = await startDesktopBackend({
    projectRoot: repo,
    daemonEntrypoint: wrapperPath,
    staticDir: paths.staticDir,
    mockAcp: false,
  });
  onCleanup(() => backend1.stop());

  const startRes = await fetch(`${backend1.url}/api/studies/${encodeURIComponent(studyId)}/auto-mode/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-MLStack-Token': backend1.token },
    body: JSON.stringify({ max_turns: 1 }),
  });
  assert.equal(startRes.status, 200, `auto-mode/start failed: ${await startRes.clone().text()}`);

  // Poll until mlstackd's candidate run is running with a live detached worker PID.
  let runId = '';
  const startDeadline = Date.now() + 12_000;
  while (Date.now() < startDeadline) {
    const s = new storeMod.Store(repo, { readOnly: true });
    try {
      const cand = s.runsForStudy(studyId).find(r => r.spec.name === 'daemon-spawned-survival');
      if (cand) {
        runId = cand.id;
        const job = s.jobFor(cand.id);
        if (job?.worker?.pid && job.status === 'running') {
          workerPid = job.worker.pid;
          break;
        }
      }
    } finally {
      s.close();
    }
    await new Promise(r => setTimeout(r, 80));
  }
  assert.ok(runId && workerPid > 0, 'mlstackd Auto Mode must launch a detached worker with a live PID');
  assert.equal(isPidAlive(workerPid), true);

  // Stop backend #1 (SIGTERM to mlstackd only). Detached worker spawned by mlstackd MUST remain alive.
  await backend1.stop();
  assert.equal(isPidAlive(backend1.pid), false, 'backend1 mlstackd must exit');
  assert.equal(isPidAlive(workerPid), true, 'detached training worker spawned by mlstackd MUST survive SIGTERM');

  // Wait for detached worker to complete cleanly.
  const finishDeadline = Date.now() + 15_000;
  let finalStatus = '';
  while (Date.now() < finishDeadline) {
    const s = new storeMod.Store(repo, { readOnly: true });
    try {
      finalStatus = s.run(runId).status;
      if (finalStatus === 'completed' || finalStatus === 'failed') break;
    } finally {
      s.close();
    }
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(finalStatus, 'completed');
  survivedVerified = true;

  // Wait briefly for worker.js to finish finalization and close SQLite handles before teardown.
  const workerExitDeadline = Date.now() + 5_000;
  while (isPidAlive(workerPid) && Date.now() < workerExitDeadline) {
    await new Promise(r => setTimeout(r, 50));
  }

  // Relaunch production dist/mlstackd.js with a fresh secret and verify completed metrics over HTTP.
  const backend2 = await startDesktopBackend({
    projectRoot: repo,
    daemonEntrypoint: paths.daemonEntrypoint,
    staticDir: paths.staticDir,
    mockAcp: true,
  });
  onCleanup(() => backend2.stop());
  assert.notEqual(backend2.token, backend1.token, 'relaunch must generate a fresh per-launch token');

  const detailRes = await fetch(
    `${backend2.url}/api/runs/${encodeURIComponent(runId)}?study=${encodeURIComponent(studyId)}`,
    { headers: { 'X-MLStack-Token': backend2.token } },
  );
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as {
    run: { status: string; ingestion: string };
    metrics: Array<{ name: string; value: number }>;
  };
  assert.equal(detail.run.status, 'completed');
  assert.equal(detail.run.ingestion, 'complete');
  assert.equal(detail.metrics[0]?.name, 'val_loss');
  assert.equal(detail.metrics[0]?.value, 0.25);

  await backend2.stop();
  assert.equal(isPidAlive(backend2.pid), false, 'backend2 mlstackd must exit on stop()');
});

test('startDesktopBackend aborts cleanly during startup and leaves no orphan mlstackd child', async t => {
  const { dir, repo, onCleanup } = withIsolatedRepo(t);
  const here = dirname(fileURLToPath(import.meta.url));
  const paths = resolveDesktopRuntimePaths({ startDir: here });
  const slowDaemon = join(dir, 'slow-daemon.mjs');
  writeFileSync(
    slowDaemon,
    [
      "process.stdin.resume();",
      'setTimeout(() => {}, 10_000);',
    ].join('\n'),
  );

  const controller = new AbortController();
  let spawnedPid = 0;
  onCleanup(() => {
    if (spawnedPid > 0 && isPidAlive(spawnedPid)) {
      try {
        process.kill(spawnedPid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
  });

  await assert.rejects(
    () =>
      startDesktopBackend({
        projectRoot: repo,
        daemonEntrypoint: slowDaemon,
        staticDir: paths.staticDir,
        startupTimeoutMs: 5000,
        signal: controller.signal,
        onSpawned: (_stop, pid) => {
          spawnedPid = pid;
          controller.abort();
        },
      }),
    /aborted/i,
  );
  assert.ok(spawnedPid > 0, 'onSpawned must expose spawned child pid immediately');
  assert.equal(isPidAlive(spawnedPid), false, 'aborted startup must terminate mlstackd child');
});

test('desktop recovery record enforces mode 0600, O_NOFOLLOW, nlink === 1, and rejects stale bootId or startTimeTicks', async t => {
  const { dir, onCleanup } = withIsolatedRepo(t);
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const regular = join(stateDir, 'record.json');
  assert.equal(writeTrustedMode600File(regular, '{"ok":true}'), true);
  assert.equal(readTrustedMode600File(regular), '{"ok":true}');

  // Symlink rejected (O_NOFOLLOW)
  const sym = join(stateDir, 'sym.json');
  symlinkSync(regular, sym);
  assert.equal(readTrustedMode600File(sym), null);
  assert.equal(writeTrustedMode600File(sym, '{}'), false);

  // Hardlink rejected (nlink > 1)
  const hard = join(stateDir, 'hard.json');
  linkSync(regular, hard);
  assert.equal(readTrustedMode600File(regular), null);
  assert.equal(writeTrustedMode600File(regular, '{}'), false);
  rmSync(hard, { force: true });

  // Wrong mode (0644) rejected
  const loose = join(stateDir, 'loose.json');
  writeFileSync(loose, '{"ok":true}');
  chmodSync(loose, 0o644);
  assert.equal(readTrustedMode600File(loose), null);
  assert.equal(writeTrustedMode600File(loose, '{}'), false);

  // Spawn an unrelated live process and confirm stale bootId / mismatched startTimeTicks NEVER kills it.
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  onCleanup(() => {
    try {
      bystander.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  });
  assert.ok(bystander.pid);
  const liveTicks = readProcessStartTimeTicks(bystander.pid!);
  assert.ok(liveTicks);

  const staleBootPath = join(stateDir, 'stale-boot.json');
  assert.equal(
    writeDesktopRecoveryRecord(staleBootPath, {
      version: 1,
      pid: bystander.pid!,
      startTimeTicks: liveTicks,
      bootId: '00000000-0000-0000-0000-000000000000',
      daemonEntrypoint: 'mlstackd.js',
      startedAt: new Date().toISOString(),
    }),
    true,
  );
  const bootRes = await recoverOrphanDesktopBackend(staleBootPath, {
    currentBootId: readLinuxBootId() ?? '11111111-1111-1111-1111-111111111111',
  });
  assert.equal(bootRes.reason, 'stale_boot_id');
  assert.equal(isPidAlive(bystander.pid!), true);
  assert.equal(readDesktopRecoveryRecord(staleBootPath), null);

  const badTicksPath = join(stateDir, 'bad-ticks.json');
  writeDesktopRecoveryRecord(badTicksPath, {
    version: 1,
    pid: bystander.pid!,
    startTimeTicks: '9999999999',
    bootId: readLinuxBootId(),
    daemonEntrypoint: 'mlstackd.js',
    startedAt: new Date().toISOString(),
  });
  const ticksRes = await recoverOrphanDesktopBackend(badTicksPath);
  assert.equal(ticksRes.reason, 'start_time_mismatch');
  assert.equal(isPidAlive(bystander.pid!), true);
  assert.equal(readDesktopRecoveryRecord(badTicksPath), null);
});

test('startDesktopBackend recovers orphan mlstackd holding workbench.sqlite lock via PID-only SIGTERM', async t => {
  const { repo, onCleanup } = withIsolatedRepo(t);
  const here = dirname(fileURLToPath(import.meta.url));
  const paths = resolveDesktopRuntimePaths({ startDir: here });
  const stateDir = join(process.env.XDG_STATE_HOME!, 'mlstack');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  // Spawn an orphan mlstackd process holding the exclusive workbench.sqlite lock.
  const orphan = spawn(
    process.execPath,
    [
      paths.daemonEntrypoint,
      '--project',
      repo,
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--static-dir',
      paths.staticDir,
      '--admin-token-stdin',
      '--no-browser-local',
      '--require-auth-for-reads',
      '--json',
      '--mock-acp',
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  onCleanup(() => {
    if (orphan.pid && isPidAlive(orphan.pid)) {
      try {
        process.kill(orphan.pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
  });
  orphan.stdin?.end(`${'o'.repeat(64)}\n`, 'utf8');

  await new Promise<void>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error('Orphan daemon startup timeout')), 8000);
    let buf = '';
    orphan.stdout?.setEncoding('utf8');
    orphan.stdout?.on('data', chunk => {
      buf += chunk;
      if (buf.includes('"url"')) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    orphan.once('exit', code => {
      clearTimeout(timer);
      rejectReady(new Error(`Orphan exited early: ${String(code)}`));
    });
  });

  assert.ok(orphan.pid && isPidAlive(orphan.pid));
  const recoveryPath = join(stateDir, 'desktop-backend-recovery.json');
  assert.equal(
    writeDesktopRecoveryRecord(recoveryPath, {
      version: 1,
      pid: orphan.pid!,
      startTimeTicks: readProcessStartTimeTicks(orphan.pid!),
      bootId: readLinuxBootId(),
      daemonEntrypoint: paths.daemonEntrypoint,
      startedAt: new Date().toISOString(),
    }),
    true,
  );

  // New backend must terminate the orphan, release the SQLite lock, and start in persistent mode.
  const fresh = await startDesktopBackend({
    projectRoot: repo,
    daemonEntrypoint: paths.daemonEntrypoint,
    staticDir: paths.staticDir,
    mockAcp: true,
    stateDir,
  });
  onCleanup(() => fresh.stop());

  assert.equal(isPidAlive(orphan.pid!), false, 'orphan mlstackd must be terminated before spawn');
  const regRes = await fetch(`${fresh.url}/api/projects`, {
    headers: { 'X-MLStack-Token': fresh.token },
  });
  assert.equal(regRes.status, 200);
  const reg = (await regRes.json()) as { storage_status?: { mode: string } };
  assert.equal(reg.storage_status?.mode, 'persistent');

  await fresh.stop();
});
