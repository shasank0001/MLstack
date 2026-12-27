#!/usr/bin/env node
/**
 * R6 Section 4 Item 5: Clean-Linux global CLI install, upgrade, offline replay
 * and removal verifier.
 *
 * Runs entirely against a clean isolated prefix (npm install -g --prefix
 * <cleanPrefix> --offline --no-audit --no-fund <tarball>) OUTSIDE the source
 * checkout. All commands execute from an unrelated temporary working directory
 * with NO access to the repository.
 *
 * Verifies:
 *   1. All three installed global binaries (mlstack, mlctl, mlstackd) execute
 *      cleanly from an unrelated directory.
 *   2. Worker, Python helpers, skills, profiles, and workflows resolve from
 *      the installed package (not the source checkout).
 *   3. Project initialization, study creation, run import, and offline replay
 *      (mlctl status --json, mlctl study show --json).
 *   4. Real global upgrade (e.g., 2.0.0-rc.1 -> 2.0.0-rc.2) with updated
 *      version and offline replay of the existing project ledger succeeding
 *      with identical project/study/run IDs and intact evidence.
 *   5. Clean global uninstall with binaries removed, project .mlstack/
 *      evidence untouched, then reinstall and clean replay.
 *
 * Usage:
 *   node scripts/verify-linux-package.mjs --tarball <path> [--upgrade-tarball <path> | --previous-tarball <path>] [--work-dir <dir>] [--keep]
 *
 * Emits a structured JSON report on stdout with Node version, tarball SHA-256
 * digests, commands, timings, pass/fail per step, and skipped checks.
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const HELP = `Usage:
  node scripts/verify-linux-package.mjs --tarball <path> [options]

Options:
  --tarball <path>          Path to the mlstack-<version>.tgz to install (required)
  --previous-tarball <path> Create the ledger with an older build, then upgrade to --tarball.
                            Requires a different compiled mlctl implementation.
  --upgrade-tarball <path>  Path to a newer mlstack-<version>.tgz for upgrade rehearsal
  --work-dir <dir>          Working directory (default: auto-created temp dir)
  --keep                    Keep the work directory after completion (for debugging)
  --help                    Show this help

Runs a full clean-Linux global install, upgrade, offline replay, and removal
verification against an isolated npm prefix outside the source checkout.`;

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { tarball: null, previousTarball: null, upgradeTarball: null, workDir: null, keep: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') args.help = true;
    else if (token === '--tarball') args.tarball = argv[++i] ?? null;
    else if (token === '--previous-tarball') {
      args.previousTarball = argv[++i];
      if (!args.previousTarball) throw new Error('--previous-tarball requires a path');
    }
    else if (token === '--upgrade-tarball') args.upgradeTarball = argv[++i] ?? null;
    else if (token === '--work-dir') args.workDir = argv[++i] ?? null;
    else if (token === '--keep') args.keep = true;
    else throw new Error(`Unknown argument: ${token}`);
  }
  return args;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const SQLITE_TRANSIENT_NAMES = new Set([
  'ledger.db',
  'ledger.db-wal',
  'ledger.db-shm',
  'ledger.db-journal',
]);

function captureEvidenceDigests(mlstackDir, { includeSqliteFiles = false } = {}) {
  const digests = {};
  function walk(dir) {
    const entries = readdirSync(dir).sort();
    for (const entry of entries) {
      const abs = join(dir, entry);
      const rel = relative(mlstackDir, abs);
      const st = lstatSync(abs);
      if (st.isDirectory()) {
        walk(abs);
      } else if (st.isFile()) {
        if (!includeSqliteFiles && SQLITE_TRANSIENT_NAMES.has(rel)) continue;
        digests[rel] = sha256File(abs);
      }
    }
  }
  walk(mlstackDir);
  return digests;
}

function captureLogicalLedgerState(ledgerPath) {
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    const projectRow = db.prepare("SELECT value FROM meta WHERE key = 'project'").get();
    if (!projectRow) {
      throw new Error('Ledger meta.project row is missing');
    }
    const project = JSON.parse(projectRow.value);

    const studies = db.prepare('SELECT id, data FROM studies ORDER BY id ASC').all().map(row => {
      const data = JSON.parse(row.data);
      return {
        id: row.id,
        title: data.title ?? null,
        status: data.status ?? null,
        root_run_id: data.root_run_id ?? null,
        adopted_baseline_run_id: data.adopted_baseline_run_id ?? null,
        baseline_run_ids: data.baseline_run_ids ?? null,
        finalists: data.finalists ?? null,
      };
    });

    const runs = db.prepare('SELECT id, data FROM runs ORDER BY id ASC').all().map(row => {
      const data = JSON.parse(row.data);
      return {
        id: row.id,
        study_id: data.study_id ?? null,
        status: data.status ?? null,
        name: data.spec?.name ?? null,
        ingestion: data.ingestion ?? null,
        metrics_evidence_sha256: data.metrics_evidence?.sha256 ?? null,
      };
    });

    const comparisons = db.prepare('SELECT id, data FROM comparisons ORDER BY id ASC').all().map(row => ({
      id: row.id,
      data: JSON.parse(row.data),
    }));

    const decisionEvents = db
      .prepare(
        `SELECT seq, id, type, aggregate_id, payload
         FROM events
         WHERE type IN (
           'study.baseline_adopted',
           'study.comparison_decided',
           'study.candidate_promoted',
           'comparison.created',
           'study.finalists_frozen'
         )
         ORDER BY seq ASC`,
      )
      .all()
      .map(row => ({
        seq: row.seq,
        id: row.id,
        type: row.type,
        aggregate_id: row.aggregate_id,
        payload: JSON.parse(row.payload),
      }));

    return {
      project_id: project.id,
      study_ids: studies.map(s => s.id),
      run_ids: runs.map(r => r.id),
      studies,
      runs,
      comparisons,
      decisions: {
        study_baselines: studies.map(s => ({
          study_id: s.id,
          root_run_id: s.root_run_id,
          adopted_baseline_run_id: s.adopted_baseline_run_id,
          baseline_run_ids: s.baseline_run_ids,
          finalists: s.finalists,
        })),
        decision_events: decisionEvents,
      },
    };
  } finally {
    db.close();
  }
}

function assertEqualSnapshot(label, expected, actual) {
  const expectedJson = JSON.stringify(expected);
  const actualJson = JSON.stringify(actual);
  if (expectedJson !== actualJson) {
    throw new Error(`${label} mismatch.\nExpected: ${expectedJson}\nActual:   ${actualJson}`);
  }
}

// ---------------------------------------------------------------------------
// Verification context
// ---------------------------------------------------------------------------

export class Verifier {
  constructor(args) {
    this.args = args;
    this.report = {
      verifier: 'verify-linux-package.mjs',
      started_at: new Date().toISOString(),
      node_version: process.version,
      platform: process.platform,
      arch: process.arch,
      tarballs: {},
      steps: [],
      skipped: [],
      limitations: [],
      ok: false,
    };
    this.workDir = null;
    this.ownedRunDir = null;
    this.prefixDir = null;
    this.unrelatedCwd = null;
    this.projectDir = null;
    this.homeDir = null;
    this.xdgStateDir = null;
    this.xdgConfigDir = null;
    this.xdgCacheDir = null;
    this.xdgDataDir = null;
    this.tmpDir = null;
    this.npmCacheDir = null;
    this.npmUserConfigFile = null;
    this.installedVersion = null;
    this.capturedIds = null;
  }

  buildChildEnv(overrides = {}) {
    const env = {
      PATH: process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      HOME: this.homeDir,
      XDG_STATE_HOME: this.xdgStateDir,
      XDG_CONFIG_HOME: this.xdgConfigDir,
      XDG_CACHE_HOME: this.xdgCacheDir,
      XDG_DATA_HOME: this.xdgDataDir,
      TMPDIR: this.tmpDir,
      LANG: process.env.LANG || 'C.UTF-8',
      LC_ALL: process.env.LC_ALL || 'C.UTF-8',
      npm_config_cache: this.npmCacheDir,
      npm_config_userconfig: this.npmUserConfigFile,
    };
    return { ...env, ...overrides };
  }

  step(name, fn) {
    const start = Date.now();
    const entry = { name, status: 'running', started_at: new Date().toISOString() };
    this.report.steps.push(entry);
    try {
      const detail = fn();
      entry.status = 'pass';
      entry.duration_ms = Date.now() - start;
      if (detail !== undefined) entry.detail = detail;
      return detail;
    } catch (error) {
      entry.status = 'fail';
      entry.duration_ms = Date.now() - start;
      entry.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  skip(name, reason) {
    this.report.skipped.push({ name, reason });
  }

  limit(name, reason) {
    this.report.limitations.push({ name, reason });
  }

  // Run a command from the unrelated cwd with an isolated environment and return { status, stdout, stderr }.
  run(cmd, args, options = {}) {
    const result = spawnSync(cmd, args, {
      cwd: options.cwd ?? this.unrelatedCwd,
      encoding: 'utf8',
      timeout: options.timeout ?? 30000,
      env: this.buildChildEnv(options.env),
      input: options.input,
    });
    return {
      cmd,
      args,
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      error: result.error,
    };
  }

  // Run a command and assert exit code 0, returning parsed JSON stdout.
  runJson(cmd, args, options = {}) {
    const result = this.run(cmd, args, options);
    if (result.error) {
      throw new Error(`Failed to spawn ${cmd}: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(
        `${cmd} ${args.join(' ')} exited ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    }
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new Error(`${cmd} ${args.join(' ')} did not emit valid JSON:\n${result.stdout}`);
    }
  }

  // Run a command and assert exit code 0, returning raw stdout.
  runOk(cmd, args, options = {}) {
    const result = this.run(cmd, args, options);
    if (result.error) {
      throw new Error(`Failed to spawn ${cmd}: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(
        `${cmd} ${args.join(' ')} exited ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    }
    return result.stdout;
  }

  npm(args, options = {}) {
    return this.run('npm', args, options);
  }

  npmOk(args, options = {}) {
    return this.runOk('npm', args, options);
  }

  // Find the global bin directory for the clean prefix.
  globalBinDir() {
    return join(this.prefixDir, 'bin');
  }

  // Resolve a global binary to its full path within the clean prefix.
  binPath(name) {
    return join(this.globalBinDir(), name);
  }

  // Run an installed global binary by name (resolves to full path in prefix).
  runBin(name, args, options = {}) {
    return this.run(this.binPath(name), args, options);
  }

  // Run an installed global binary and assert exit code 0, returning parsed JSON stdout.
  runBinJson(name, args, options = {}) {
    const result = this.runBin(name, args, options);
    if (result.error) {
      throw new Error(`Failed to spawn ${name}: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(
        `${name} ${args.join(' ')} exited ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    }
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new Error(`${name} ${args.join(' ')} did not emit valid JSON:\n${result.stdout}`);
    }
  }

  // Run an installed global binary and assert exit code 0, returning raw stdout.
  runBinOk(name, args, options = {}) {
    const result = this.runBin(name, args, options);
    if (result.error) {
      throw new Error(`Failed to spawn ${name}: ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(
        `${name} ${args.join(' ')} exited ${result.status}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
    }
    return result.stdout;
  }

  // Find the global lib directory for the clean prefix.
  globalLibDir() {
    return join(this.prefixDir, 'lib');
  }

  // Path to the installed mlstack package.
  installedPackageDir() {
    return join(this.globalLibDir(), 'node_modules', 'mlstack');
  }

  // Read the installed package.json version.
  readInstalledVersion() {
    const pkgPath = join(this.installedPackageDir(), 'package.json');
    if (!existsSync(pkgPath)) return null;
    return readJson(pkgPath).version;
  }

  // Install a tarball into the clean prefix.
  installTarball(tarballPath) {
    const result = this.npm([
      'install', '-g',
      '--prefix', this.prefixDir,
      '--offline',
      '--no-audit',
      '--no-fund',
      tarballPath,
    ]);
    if (result.status !== 0) {
      throw new Error(`npm install -g failed: ${result.stderr}\n${result.stdout}`);
    }
    return result;
  }

  // Uninstall the global package.
  uninstallPackage() {
    const result = this.npm([
      'uninstall', '-g',
      '--prefix', this.prefixDir,
      '--no-audit',
      '--no-fund',
      'mlstack',
    ]);
    if (result.status !== 0) {
      throw new Error(`npm uninstall -g failed: ${result.stderr}\n${result.stdout}`);
    }
    return result;
  }

  // Verify a global binary exists and is executable.
  assertBinExists(name) {
    const binPath = join(this.globalBinDir(), name);
    if (!existsSync(binPath)) {
      throw new Error(`Global binary ${name} not found at ${binPath}`);
    }
    return binPath;
  }

  // Verify a global binary does NOT exist.
  assertBinMissing(name) {
    const binPath = join(this.globalBinDir(), name);
    if (existsSync(binPath)) {
      throw new Error(`Global binary ${name} still exists at ${binPath} after uninstall`);
    }
  }

  // Capture project/study/run IDs from status output for later comparison.
  captureIds(statusOutput) {
    const studies = (statusOutput.studies ?? []).map(s => s.id).sort();
    // project may be an object with an id field or a plain string.
    const projectId = typeof statusOutput.project === 'object' && statusOutput.project !== null
      ? statusOutput.project.id
      : statusOutput.project;
    return {
      project: projectId,
      study_ids: studies,
      runs_count: statusOutput.runs_count,
      run_status_counts: statusOutput.run_status_counts,
    };
  }
}

// ---------------------------------------------------------------------------
// Study fixture for import
// ---------------------------------------------------------------------------

function buildImportFixture() {
  return {
    schema_version: 1,
    name: 'packaging-verifier-baseline',
    evidence_provenance: 'reported',
    metric: 'val_acc',
    direction: 'maximize',
    protocol: { dataset: 'synthetic', split: 'val', evaluation: 'top1' },
    metrics: [
      { name: 'val_acc', step: 100, value: 0.82 },
      { name: 'val_acc', step: 200, value: 0.88 },
      { name: 'val_acc', step: 300, value: 0.91 },
    ],
    seed: 42,
    wall_time_sec: 12.5,
    source: { uri: 'https://example.org/packaging-verifier', notes: 'R6 packaging verification fixture' },
  };
}

// ---------------------------------------------------------------------------
// Main verification flow
// ---------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  if (!args.tarball) {
    throw new Error('--tarball is required');
  }

  const v = new Verifier(args);
  const tarballPath = resolve(args.tarball);
  if (args.previousTarball && args.upgradeTarball) {
    throw new Error('Specify only one of --previous-tarball and --upgrade-tarball');
  }
  const previousTarballPath = args.previousTarball ? resolve(args.previousTarball) : null;
  const nextTarballPath = args.upgradeTarball ? resolve(args.upgradeTarball) : null;
  const upgradeTarballPath = previousTarballPath ? tarballPath : nextTarballPath;

  for (const [role, path] of Object.entries({
    primary: tarballPath, previous: previousTarballPath, upgrade: nextTarballPath,
  })) {
    if (!path) continue;
    if (!existsSync(path)) throw new Error(`Missing ${role} tarball: ${path}`);
    v.report.tarballs[role] = { path, sha256: sha256File(path), size_bytes: readFileSync(path).length };
  }

  // Set up an owned unique temporary child directory inside --work-dir (or tmpdir()).
  // NEVER delete the user-supplied --work-dir itself — only this owned child is cleaned up.
  const baseWorkDir = args.workDir ? resolve(args.workDir) : tmpdir();
  mkdirSync(baseWorkDir, { recursive: true });
  v.ownedRunDir = mkdtempSync(join(baseWorkDir, 'mlstack-verify-'));
  v.workDir = v.ownedRunDir;
  v.prefixDir = join(v.ownedRunDir, 'prefix');
  v.unrelatedCwd = join(v.ownedRunDir, 'unrelated-cwd');
  v.projectDir = join(v.ownedRunDir, 'project');
  v.homeDir = join(v.ownedRunDir, 'home');
  v.xdgStateDir = join(v.ownedRunDir, 'xdg-state');
  v.xdgConfigDir = join(v.ownedRunDir, 'xdg-config');
  v.xdgCacheDir = join(v.ownedRunDir, 'xdg-cache');
  v.xdgDataDir = join(v.ownedRunDir, 'xdg-data');
  v.tmpDir = join(v.ownedRunDir, 'tmp');
  v.npmCacheDir = join(v.ownedRunDir, 'npm-cache');
  v.npmUserConfigFile = join(v.ownedRunDir, 'npmrc');
  mkdirSync(v.prefixDir, { recursive: true });
  mkdirSync(v.unrelatedCwd, { recursive: true });
  mkdirSync(v.projectDir, { recursive: true });
  mkdirSync(v.homeDir, { recursive: true });
  mkdirSync(v.xdgStateDir, { recursive: true });
  mkdirSync(v.xdgConfigDir, { recursive: true });
  mkdirSync(v.xdgCacheDir, { recursive: true });
  mkdirSync(v.xdgDataDir, { recursive: true });
  mkdirSync(v.tmpDir, { recursive: true });
  mkdirSync(v.npmCacheDir, { recursive: true });
  writeFileSync(v.npmUserConfigFile, '', { mode: 0o600 });

  if (args.workDir) {
    v.report.base_work_dir = baseWorkDir;
  }
  v.report.work_dir = v.ownedRunDir;
  v.report.prefix_dir = v.prefixDir;

  // Record skipped/limited checks up front.
  v.limit('desktop-gui', 'Desktop AppImage/.deb GUI checks not run in headless CLI test');
  v.limit('electron-ipc', 'Electron IPC and resource path checks not run (zero electron in CLI tarball)');
  v.limit('daemon-live', 'Live daemon HTTP server listen loop not started (mlstackd CLI invocation and ESM imports verified from installed prefix)');
  v.limit('gpu-execution', 'No GPU training runs executed; offline replay uses imported fixture evidence only');
  v.skip('appimage', 'AppImage packaging not tested (CLI tarball only)');
  v.skip('deb', 'Debian .deb packaging not tested (CLI tarball only)');

  try {
    // -----------------------------------------------------------------
    // Step 1: Install primary tarball into clean prefix
    // -----------------------------------------------------------------
    v.step('install-primary', () => {
      v.installTarball(tarballPath);
      const version = v.readInstalledVersion();
      if (!version) throw new Error('Installed package.json not found after install');
      v.installedVersion = version;
      return { version, prefix: v.prefixDir };
    });

    // -----------------------------------------------------------------
    // Step 2: Verify all three global binaries exist
    // -----------------------------------------------------------------
    v.step('bins-exist', () => {
      const bins = ['mlstack', 'mlctl', 'mlstackd'].map(name => ({
        name,
        path: v.assertBinExists(name),
      }));
      return { bins };
    });

    // -----------------------------------------------------------------
    // Step 3: Verify mlstack --help executes from unrelated cwd
    // -----------------------------------------------------------------
    v.step('mlstack-help', () => {
      const out = v.runBinOk('mlstack', ['--help']);
      if (!out.includes('mlctl') && !out.includes('MLStack')) {
        throw new Error(`mlstack --help output unexpected: ${out.slice(0, 200)}`);
      }
      return { bytes: out.length };
    });

    // -----------------------------------------------------------------
    // Step 4: Verify mlctl --help executes from unrelated cwd
    // -----------------------------------------------------------------
    v.step('mlctl-help', () => {
      const out = v.runBinOk('mlctl', ['--help']);
      if (!out.includes('mlctl') || !out.includes('study')) {
        throw new Error(`mlctl --help output unexpected: ${out.slice(0, 200)}`);
      }
      return { bytes: out.length };
    });

    // -----------------------------------------------------------------
    // Step 5: Verify mlctl doctor executes from unrelated cwd
    // -----------------------------------------------------------------
    v.step('mlctl-doctor', () => {
      const out = v.runBinJson('mlctl', ['doctor', '--json']);
      if (typeof out !== 'object' || out === null) {
        throw new Error('mlctl doctor --json did not return an object');
      }
      return { keys: Object.keys(out) };
    });

    // -----------------------------------------------------------------
    // Step 6: Verify mlstackd binary executes & resolves ESM modules from installed prefix
    // -----------------------------------------------------------------
    v.step('mlstackd-resolves', () => {
      const binPath = v.assertBinExists('mlstackd');
      const pkgDir = v.installedPackageDir();
      const rootEntry = join(pkgDir, 'dist', 'mlstackd.js');
      const daemonDist = join(pkgDir, 'node_modules', '@mlstack', 'daemon', 'dist', 'bin.js');
      if (!existsSync(rootEntry)) {
        throw new Error(`Root mlstackd entry not found at ${rootEntry}`);
      }
      if (!existsSync(daemonDist)) {
        throw new Error(`Daemon dist not found at ${daemonDist}`);
      }
      // Exercise real ESM import resolution from the installed prefix in an isolated child process.
      // Pass a dummy argv[1] ('--verify-import') so imported entrypoints do not treat argv[1] as isEntrypoint.
      const importCheck = v.runJson(process.execPath, [
        '--input-type=module',
        '-e',
        [
          "import { pathToFileURL } from 'node:url';",
          'const entry = await import(pathToFileURL(process.argv[2]).href);',
          'const bin = await import(pathToFileURL(process.argv[3]).href);',
          "if (typeof entry.resolveAntigravityDaemonAdapter !== 'function') throw new Error('mlstackd entry missing resolveAntigravityDaemonAdapter');",
          "if (typeof bin.runDaemonCli !== 'function') throw new Error('daemon bin missing runDaemonCli');",
          'console.log(JSON.stringify({ ok: true, entry_exports: Object.keys(entry), bin_exports: Object.keys(bin) }));',
        ].join(' '),
        '--',
        'verify-import',
        rootEntry,
        daemonDist,
      ]);
      // Also invoke the installed mlstackd binary directly (--help exercises CLI startup & module graph).
      const cliCheck = v.runBin('mlstackd', ['--help']);
      if (cliCheck.error) {
        throw new Error(`Failed to spawn installed mlstackd: ${cliCheck.error.message}`);
      }
      const combined = `${cliCheck.stdout}\n${cliCheck.stderr}`;
      if (/ERR_MODULE_NOT_FOUND|Cannot find (module|package)|SyntaxError/i.test(combined)) {
        throw new Error(`Installed mlstackd failed module resolution:\n${combined}`);
      }
      if (cliCheck.status !== 0 && !/Unknown option '--help'/i.test(combined)) {
        throw new Error(`Unexpected mlstackd --help failure (exit ${cliCheck.status}):\n${combined}`);
      }
      return {
        bin_path: binPath,
        daemon_dist: daemonDist,
        esm_import_ok: importCheck.ok,
        cli_status: cliCheck.status,
      };
    });

    // -----------------------------------------------------------------
    // Step 7: Verify ALL Python helpers resolve from installed package
    // -----------------------------------------------------------------
    v.step('python-helpers', () => {
      const pkgDir = v.installedPackageDir();
      const helpers = [
        join(pkgDir, 'python', 'mlstack_log.py'),
        join(pkgDir, 'python', 'mlstack_callbacks.py'),
        join(pkgDir, 'python', 'tensorboard_helper.py'),
        join(pkgDir, 'python', 'dataset_inspect.py'),
        join(pkgDir, 'python', 'mlflow_helper.py'),
        join(pkgDir, 'python', 'trackio_helper.py'),
        join(pkgDir, 'node_modules', '@mlstack', 'engine', 'python', 'mlstack_log.py'),
      ];
      const missing = helpers.filter(p => !existsSync(p));
      if (missing.length > 0) {
        throw new Error(`Missing Python helpers in installed package: ${missing.join(', ')}`);
      }
      // Verify key helper contents are non-empty and contain expected symbols.
      const logContent = readFileSync(helpers[0], 'utf8');
      if (!logContent.includes('MLSTACK_METRICS_JSONL_PATH')) {
        throw new Error('mlstack_log.py missing MLSTACK_METRICS_JSONL_PATH reference');
      }
      const callbacksContent = readFileSync(helpers[1], 'utf8');
      if (callbacksContent.trim().length === 0) {
        throw new Error('python/mlstack_callbacks.py is empty');
      }
      const tbContent = readFileSync(helpers[2], 'utf8');
      if (tbContent.trim().length === 0) {
        throw new Error('python/tensorboard_helper.py is empty');
      }
      return { helpers: helpers.map(p => p.replace(pkgDir, '.')) };
    });

    // -----------------------------------------------------------------
    // Step 8: Verify skills resolve from installed package
    // -----------------------------------------------------------------
    v.step('skills-resolve', () => {
      const pkgDir = v.installedPackageDir();
      const skillPath = join(pkgDir, 'skills', 'ml-research', 'SKILL.md');
      if (!existsSync(skillPath)) {
        throw new Error(`Skills not found at ${skillPath}`);
      }
      const content = readFileSync(skillPath, 'utf8');
      if (!content.startsWith('---\nname: ml-research\n')) {
        throw new Error('ml-research SKILL.md has invalid frontmatter');
      }
      // Also verify via mlctl profile list which loads from installed paths.
      const profiles = v.runBinJson('mlctl', ['profile', 'list', '--json']);
      return { skill_path: skillPath.replace(pkgDir, '.'), profiles };
    });

    // -----------------------------------------------------------------
    // Step 9: Verify profiles resolve from installed package
    // -----------------------------------------------------------------
    v.step('profiles-resolve', () => {
      const pkgDir = v.installedPackageDir();
      const profilePath = join(pkgDir, 'profiles', 'researcher', 'profile.yaml');
      if (!existsSync(profilePath)) {
        throw new Error(`Profiles not found at ${profilePath}`);
      }
      const out = v.runBinJson('mlctl', ['profile', 'show', 'researcher', '--json']);
      if (!out || typeof out !== 'object') {
        throw new Error('mlctl profile show researcher --json returned unexpected output');
      }
      return { profile_path: profilePath.replace(pkgDir, '.') };
    });

    // -----------------------------------------------------------------
    // Step 10: Verify workflows resolve from installed package
    // -----------------------------------------------------------------
    v.step('workflows-resolve', () => {
      const out = v.runBinOk('mlstack', ['ml', 'help']);
      if (!out.includes('/ml') && !out.includes('workflow')) {
        throw new Error(`mlstack ml help output unexpected: ${out.slice(0, 200)}`);
      }
      const pkgDir = v.installedPackageDir();
      const wfPath = join(pkgDir, 'dist', 'workflows', 'index.js');
      if (!existsSync(wfPath)) {
        throw new Error(`Compiled workflows not found at ${wfPath}`);
      }
      return { bytes: out.length };
    });

    // -----------------------------------------------------------------
    // Step 11: Verify worker module executes real ESM resolution from installed prefix
    // -----------------------------------------------------------------
    v.step('worker-resolves', () => {
      const pkgDir = v.installedPackageDir();
      const rootWorkerPath = join(pkgDir, 'dist', 'src', 'worker.js');
      const workerPath = join(pkgDir, 'node_modules', '@mlstack', 'engine', 'dist', 'worker.js');
      const supervisorPath = join(pkgDir, 'dist', 'src', 'supervisor.js');
      if (!existsSync(rootWorkerPath)) {
        throw new Error(`Root worker not found at ${rootWorkerPath}`);
      }
      if (!existsSync(workerPath)) {
        throw new Error(`Worker not found at ${workerPath}`);
      }
      if (!existsSync(supervisorPath)) {
        throw new Error(`Root supervisor not found at ${supervisorPath}`);
      }
      const importCheck = v.runJson(process.execPath, [
        '--input-type=module',
        '-e',
        [
          "import { pathToFileURL } from 'node:url';",
          'const rootWorker = await import(pathToFileURL(process.argv[2]).href);',
          'const engineWorker = await import(pathToFileURL(process.argv[3]).href);',
          'await import(pathToFileURL(process.argv[4]).href);',
          "if (typeof rootWorker.runWorker !== 'function' || typeof engineWorker.runWorker !== 'function') throw new Error('worker missing runWorker export');",
          "if (typeof rootWorker.resolvePythonHelperDir !== 'function') throw new Error('worker missing resolvePythonHelperDir export');",
          'const pythonDir = rootWorker.resolvePythonHelperDir();',
          'console.log(JSON.stringify({ ok: true, python_dir: pythonDir }));',
        ].join(' '),
        '--',
        'verify-import',
        rootWorkerPath,
        workerPath,
        supervisorPath,
      ]);
      const realPrefix = realpathSync(v.prefixDir);
      const realPythonDir = realpathSync(importCheck.python_dir);
      if (!realPythonDir.startsWith(realPrefix + '/')) {
        throw new Error(
          `Installed worker resolved Python helpers outside installed prefix: ${realPythonDir} (prefix: ${realPrefix})`,
        );
      }
      return {
        root_worker: rootWorkerPath.replace(pkgDir, '.'),
        worker: workerPath.replace(pkgDir, '.'),
        supervisor: supervisorPath.replace(pkgDir, '.'),
        resolved_python_dir: realPythonDir.replace(realPrefix, '<prefix>'),
      };
    });

    // -----------------------------------------------------------------
    // Step 11b: Verify integrations/hosts discovery via mlctl integrate --dry-run
    // -----------------------------------------------------------------
    v.step('integrations-hosts-discover', () => {
      const pkgDir = v.installedPackageDir();
      const pluginTemplate = join(pkgDir, 'integrations', 'hosts', 'antigravity', 'mlstack', 'plugin.json');
      if (!existsSync(pluginTemplate)) {
        throw new Error(`Host integration template missing at ${pluginTemplate}`);
      }
      const out = v.runBinJson('mlctl', [
        'integrate', 'antigravity',
        '--dry-run',
        '--project', v.projectDir,
        '--json',
      ]);
      if (out.host !== 'antigravity' || out.dry_run !== true || out.written !== false) {
        throw new Error(`Unexpected integrate dry-run response: ${JSON.stringify(out)}`);
      }
      if (!Array.isArray(out.files) || !out.files.includes('plugin.json')) {
        throw new Error(`integrate dry-run missing plugin.json in staged files: ${JSON.stringify(out.files)}`);
      }
      const realPrefix = realpathSync(v.prefixDir);
      const realEntrypoint = realpathSync(out.mlctl_entrypoint);
      if (!realEntrypoint.startsWith(realPrefix + '/')) {
        throw new Error(
          `integrate resolved mlctl entrypoint outside installed prefix: ${realEntrypoint} (prefix: ${realPrefix})`,
        );
      }
      return {
        host: out.host,
        files_count: out.files.length,
        skills_count: Array.isArray(out.skills) ? out.skills.length : 0,
      };
    });

    // -----------------------------------------------------------------
    // Step 12: Verify Workbench static assets (if present)
    // -----------------------------------------------------------------
    v.step('workbench-static', () => {
      const pkgDir = v.installedPackageDir();
      const webDir = join(pkgDir, 'apps', 'workbench', 'dist', 'web');
      if (!existsSync(webDir)) {
        v.skip('workbench-static', 'apps/workbench/dist/web not present in tarball (frontend not built)');
        return { present: false };
      }
      const indexPath = join(webDir, 'index.html');
      if (!existsSync(indexPath)) {
        throw new Error(`Workbench index.html not found at ${indexPath}`);
      }
      return { present: true, index: indexPath.replace(pkgDir, '.') };
    });

    // Check modern features on the primary package first. Older builds may
    // predate those commands, but must create and replay their own evidence.
    if (previousTarballPath) {
      v.step('install-previous', () => {
        v.uninstallPackage();
        v.installTarball(previousTarballPath);
        v.installedVersion = v.readInstalledVersion();
        if (!v.installedVersion) throw new Error('Missing previous package version');
        return { version: v.installedVersion };
      });
    }

    // -----------------------------------------------------------------
    // Step 13: Initialize project in unrelated temp directory
    // -----------------------------------------------------------------
    v.step('project-init', () => {
      const out = v.runBinJson('mlctl', ['init', '--json'], { cwd: v.projectDir });
      if (!out.project || !out.ledger) {
        throw new Error(`mlctl init returned unexpected output: ${JSON.stringify(out)}`);
      }
      // Verify .mlstack/ directory was created.
      const mlstackDir = join(v.projectDir, '.mlstack');
      if (!existsSync(mlstackDir)) {
        throw new Error(`.mlstack/ directory not created at ${mlstackDir}`);
      }
      return { project: out.project, ledger: out.ledger };
    });

    // -----------------------------------------------------------------
    // Step 14: Create a study
    // -----------------------------------------------------------------
    let studyId;
    v.step('study-create', () => {
      const out = v.runBinJson('mlctl', [
        'study', 'create',
        '--title', 'Packaging Verification Study',
        '--hypothesis', 'Global CLI install preserves offline replay across upgrade and removal',
        '--json',
      ], { cwd: v.projectDir });
      if (!out.study || !out.study.id) {
        throw new Error(`mlctl study create returned unexpected output: ${JSON.stringify(out)}`);
      }
      studyId = out.study.id;
      return { study_id: studyId, title: out.study.title };
    });

    // -----------------------------------------------------------------
    // Step 15: Import a run fixture with decision evidence
    // -----------------------------------------------------------------
    let runId;
    v.step('run-import', () => {
      const fixture = buildImportFixture();
      const out = v.runBinJson('mlctl', [
        'run', 'import',
        '--study', studyId,
        '--spec-json', JSON.stringify(fixture),
        '--json',
      ], { cwd: v.projectDir });
      if (!out.run || !out.run.id) {
        throw new Error(`mlctl run import returned unexpected output: ${JSON.stringify(out)}`);
      }
      runId = out.run.id;
      return { run_id: runId, name: out.run.spec?.name };
    });

    // -----------------------------------------------------------------
    // Step 15b: Adopt imported run as study baseline (records decision state in SQLite)
    // -----------------------------------------------------------------
    v.step('study-adopt-baseline', () => {
      const out = v.runBinJson('mlctl', [
        'study', 'adopt-baseline', studyId,
        '--run', runId,
        '--json',
      ], { cwd: v.projectDir });
      if (!out.study || out.study.root_run_id !== runId) {
        throw new Error(`mlctl study adopt-baseline returned unexpected output: ${JSON.stringify(out)}`);
      }
      return { study_id: studyId, root_run_id: out.study.root_run_id };
    });

    // -----------------------------------------------------------------
    // Step 16: Verify offline replay via mlctl status --json
    // -----------------------------------------------------------------
    let statusBeforeUpgrade;
    v.step('offline-replay-status', () => {
      const out = v.runBinJson('mlctl', ['status', '--json'], { cwd: v.projectDir });
      statusBeforeUpgrade = out;
      v.capturedIds = v.captureIds(out);
      if (out.runs_count < 1) {
        throw new Error(`Expected at least 1 run, got ${out.runs_count}`);
      }
      if (!out.studies || out.studies.length < 1) {
        throw new Error('Expected at least 1 study in status output');
      }
      return {
        runs_count: out.runs_count,
        studies: out.studies.length,
        run_status_counts: out.run_status_counts,
      };
    });

    // -----------------------------------------------------------------
    // Step 17: Verify offline replay via mlctl study show --json
    // -----------------------------------------------------------------
    v.step('offline-replay-study-show', () => {
      const out = v.runBinJson('mlctl', ['study', 'show', studyId, '--json'], { cwd: v.projectDir });
      if (!out.study || out.study.id !== studyId) {
        throw new Error(`study show returned wrong study: ${JSON.stringify(out.study?.id)}`);
      }
      return { study_id: out.study.id, status: out.study.status };
    });

    // -----------------------------------------------------------------
    // Step 18: Verify offline replay via mlctl study report --list --json
    // -----------------------------------------------------------------
    const verifyReportList = () => {
      const out = v.runBinJson('mlctl', ['study', 'report', studyId, '--list', '--json'], { cwd: v.projectDir });
      if (out.study_id !== studyId || !Array.isArray(out.reports)) {
        throw new Error('Unexpected report list for imported study');
      }
      return { study_id: out.study_id, reports_count: out.reports.length };
    };
    // rc.1 predates --list. Verify it against the same study on the current CLI.
    if (!previousTarballPath) v.step('offline-replay-report', verifyReportList);

    // -----------------------------------------------------------------
    // Step 19: Capture logical SQLite records AND evidence file SHA-256 digests before upgrade
    // -----------------------------------------------------------------
    let preUpgradeLedger;
    let preUpgradeEvidenceDigests;
    v.step('evidence-capture-pre-upgrade', () => {
      const mlstackDir = join(v.projectDir, '.mlstack');
      const ledgerPath = join(mlstackDir, 'ledger.db');
      if (!existsSync(ledgerPath)) {
        throw new Error(`Ledger not found at ${ledgerPath}`);
      }
      preUpgradeLedger = captureLogicalLedgerState(ledgerPath);
      preUpgradeEvidenceDigests = captureEvidenceDigests(mlstackDir, { includeSqliteFiles: false });
      if (!preUpgradeLedger.project_id) {
        throw new Error('Logical ledger snapshot missing project_id');
      }
      if (!preUpgradeLedger.study_ids.includes(studyId)) {
        throw new Error(`Logical ledger snapshot missing study ${studyId}`);
      }
      if (!preUpgradeLedger.run_ids.includes(runId)) {
        throw new Error(`Logical ledger snapshot missing run ${runId}`);
      }
      if (preUpgradeLedger.decisions.decision_events.length < 1) {
        throw new Error('Logical ledger snapshot missing recorded decision events');
      }
      const evidenceCount = Object.keys(preUpgradeEvidenceDigests).length;
      if (evidenceCount < 1) {
        throw new Error('Expected at least 1 project evidence file with SHA-256 digest');
      }
      return {
        project_id: preUpgradeLedger.project_id,
        study_ids: preUpgradeLedger.study_ids,
        run_ids: preUpgradeLedger.run_ids,
        decision_events: preUpgradeLedger.decisions.decision_events.length,
        evidence_files_hashed: evidenceCount,
      };
    });

    // -----------------------------------------------------------------
    // Step 20: Global upgrade (if upgrade tarball provided)
    // -----------------------------------------------------------------
    if (upgradeTarballPath) {
      let upgradedVersion;
      v.step('global-upgrade', () => {
        const mlctl = join(v.installedPackageDir(), 'node_modules', '@mlstack', 'cli', 'dist', 'mlctl.js');
        const before = sha256File(mlctl);
        v.installTarball(upgradeTarballPath);
        const after = sha256File(mlctl);
        upgradedVersion = v.readInstalledVersion();
        if (!upgradedVersion) {
          throw new Error('Installed package.json not found after upgrade');
        }
        if (upgradedVersion === v.installedVersion) {
          throw new Error(`Upgrade did not change version (still ${upgradedVersion})`);
        }
        if (previousTarballPath && before === after) {
          throw new Error('Previous and current builds contain identical compiled mlctl');
        }
        return {
          from: v.installedVersion, to: upgradedVersion,
          mlctl_changed: before !== after, mlctl_sha256_before: before, mlctl_sha256_after: after,
        };
      });

      // -----------------------------------------------------------------
      // Step 21: Verify updated version via installed package.json
      // -----------------------------------------------------------------
      v.step('upgrade-version-check', () => {
        const version = v.readInstalledVersion();
        if (version !== upgradedVersion) {
          throw new Error(`Version mismatch: expected ${upgradedVersion}, got ${version}`);
        }
        return { version };
      });

      // -----------------------------------------------------------------
      // Step 22: Verify binaries still work after upgrade
      // -----------------------------------------------------------------
      v.step('post-upgrade-bins', () => {
        v.runBinOk('mlstack', ['--help']);
        v.runBinOk('mlctl', ['--help']);
        v.assertBinExists('mlstackd');
        return { ok: true };
      });

      // -----------------------------------------------------------------
      // Step 23: Verify offline replay after upgrade with identical IDs
      // -----------------------------------------------------------------
      v.step('post-upgrade-offline-replay', () => {
        const out = v.runBinJson('mlctl', ['status', '--json'], { cwd: v.projectDir });
        const afterIds = v.captureIds(out);

        // Verify identical project/study/run IDs.
        if (afterIds.project !== v.capturedIds.project) {
          throw new Error(`Project ID changed: ${v.capturedIds.project} -> ${afterIds.project}`);
        }
        if (JSON.stringify(afterIds.study_ids) !== JSON.stringify(v.capturedIds.study_ids)) {
          throw new Error(`Study IDs changed: ${JSON.stringify(v.capturedIds.study_ids)} -> ${JSON.stringify(afterIds.study_ids)}`);
        }
        if (afterIds.runs_count !== v.capturedIds.runs_count) {
          throw new Error(`Run count changed: ${v.capturedIds.runs_count} -> ${afterIds.runs_count}`);
        }

        // Verify study show still works.
        const studyOut = v.runBinJson('mlctl', ['study', 'show', studyId, '--json'], { cwd: v.projectDir });
        if (studyOut.study.id !== studyId) {
          throw new Error(`Study ID changed after upgrade: ${studyId} -> ${studyOut.study.id}`);
        }

        // Verify run show still works.
        const runOut = v.runBinJson('mlctl', ['run', 'show', runId, '--json'], { cwd: v.projectDir });
        if (runOut.run?.id !== runId) {
          throw new Error(`Run ID changed after upgrade: ${runId} -> ${runOut.run?.id}`);
        }

        return {
          project: afterIds.project,
          study_ids: afterIds.study_ids,
          runs_count: afterIds.runs_count,
          run_id: runId,
        };
      });

      // -----------------------------------------------------------------
      // Step 24: Verify logical SQLite records & evidence SHA-256 digests after upgrade
      // -----------------------------------------------------------------
      if (previousTarballPath) v.step('offline-replay-report', verifyReportList);
      v.step('post-upgrade-evidence', () => {
        const mlstackDir = join(v.projectDir, '.mlstack');
        const ledgerPath = join(mlstackDir, 'ledger.db');
        if (!existsSync(ledgerPath)) {
          throw new Error(`Ledger missing after upgrade at ${ledgerPath}`);
        }
        const postUpgradeLedger = captureLogicalLedgerState(ledgerPath);
        const postUpgradeEvidenceDigests = captureEvidenceDigests(mlstackDir, { includeSqliteFiles: false });
        assertEqualSnapshot('post-upgrade logical SQLite ledger', preUpgradeLedger, postUpgradeLedger);
        assertEqualSnapshot('post-upgrade evidence file SHA-256 digests', preUpgradeEvidenceDigests, postUpgradeEvidenceDigests);

        const runsDir = join(mlstackDir, 'runs', runId);
        if (!existsSync(runsDir)) {
          throw new Error(`Run evidence directory missing after upgrade at ${runsDir}`);
        }
        const metricsSnapshot = join(runsDir, 'metrics.snapshot.json');
        if (!existsSync(metricsSnapshot)) {
          throw new Error(`Metrics snapshot missing after upgrade at ${metricsSnapshot}`);
        }
        const snapshot = readJson(metricsSnapshot);
        if (!snapshot.metrics || snapshot.metrics.length === 0) {
          throw new Error('Metrics snapshot is empty after upgrade');
        }
        return {
          ledger_exists: true,
          logical_ledger_unchanged: true,
          evidence_digests_unchanged: true,
          evidence_files_hashed: Object.keys(postUpgradeEvidenceDigests).length,
          run_dir_exists: true,
          metrics_points: snapshot.metrics.length,
        };
      });
    } else {
      v.skip('global-upgrade', 'No --upgrade-tarball provided');
    }

    // -----------------------------------------------------------------
    // Step 25: Capture full .mlstack/ digests and logical SQLite state before uninstall
    // -----------------------------------------------------------------
    let preUninstallFullDigests;
    let preUninstallLedger;
    v.step('evidence-capture-pre-uninstall', () => {
      const mlstackDir = join(v.projectDir, '.mlstack');
      const ledgerPath = join(mlstackDir, 'ledger.db');
      preUninstallFullDigests = captureEvidenceDigests(mlstackDir, { includeSqliteFiles: true });
      preUninstallLedger = captureLogicalLedgerState(ledgerPath);
      assertEqualSnapshot('pre-uninstall logical SQLite ledger', preUpgradeLedger, preUninstallLedger);
      return { file_count: Object.keys(preUninstallFullDigests).length };
    });

    // -----------------------------------------------------------------
    // Step 26: Clean global uninstall
    // -----------------------------------------------------------------
    v.step('global-uninstall', () => {
      v.uninstallPackage();
      return { ok: true };
    });

    // -----------------------------------------------------------------
    // Step 27: Verify global binaries are removed
    // -----------------------------------------------------------------
    v.step('post-uninstall-bins-removed', () => {
      v.assertBinMissing('mlstack');
      v.assertBinMissing('mlctl');
      v.assertBinMissing('mlstackd');
      // Also verify the package directory is gone.
      const pkgDir = v.installedPackageDir();
      if (existsSync(pkgDir)) {
        throw new Error(`Package directory still exists at ${pkgDir} after uninstall`);
      }
      return { ok: true };
    });

    // -----------------------------------------------------------------
    // Step 28: Verify project .mlstack/ evidence digests and logical SQLite records are untouched
    // -----------------------------------------------------------------
    v.step('post-uninstall-evidence-untouched', () => {
      const mlstackDir = join(v.projectDir, '.mlstack');
      if (!existsSync(mlstackDir)) {
        throw new Error(`.mlstack/ directory was deleted by uninstall!`);
      }
      const postUninstallFullDigests = captureEvidenceDigests(mlstackDir, { includeSqliteFiles: true });
      const postUninstallEvidenceDigests = captureEvidenceDigests(mlstackDir, { includeSqliteFiles: false });
      const postUninstallLedger = captureLogicalLedgerState(join(mlstackDir, 'ledger.db'));

      assertEqualSnapshot('post-uninstall full .mlstack/ file SHA-256 digests', preUninstallFullDigests, postUninstallFullDigests);
      assertEqualSnapshot('post-uninstall evidence file SHA-256 digests', preUpgradeEvidenceDigests, postUninstallEvidenceDigests);
      assertEqualSnapshot('post-uninstall logical SQLite ledger', preUpgradeLedger, postUninstallLedger);

      return {
        file_count: Object.keys(postUninstallFullDigests).length,
        evidence_files_hashed: Object.keys(postUninstallEvidenceDigests).length,
        logical_ledger_unchanged: true,
        unchanged: true,
      };
    });

    // -----------------------------------------------------------------
    // Step 29: Reinstall and verify clean replay
    // -----------------------------------------------------------------
    v.step('reinstall', () => {
      v.installTarball(tarballPath);
      const version = v.readInstalledVersion();
      if (!version) {
        throw new Error('Installed package.json not found after reinstall');
      }
      return { version };
    });

    // -----------------------------------------------------------------
    // Step 30: Verify binaries work after reinstall
    // -----------------------------------------------------------------
    v.step('post-reinstall-bins', () => {
      v.assertBinExists('mlstack');
      v.assertBinExists('mlctl');
      v.assertBinExists('mlstackd');
      v.runBinOk('mlctl', ['--help']);
      return { ok: true };
    });

    // -----------------------------------------------------------------
    // Step 31: Verify offline replay, logical SQLite records & evidence SHA-256 digests after reinstall
    // -----------------------------------------------------------------
    v.step('post-reinstall-offline-replay', () => {
      const out = v.runBinJson('mlctl', ['status', '--json'], { cwd: v.projectDir });
      const afterIds = v.captureIds(out);

      if (afterIds.project !== v.capturedIds.project) {
        throw new Error(`Project ID changed after reinstall: ${v.capturedIds.project} -> ${afterIds.project}`);
      }
      if (JSON.stringify(afterIds.study_ids) !== JSON.stringify(v.capturedIds.study_ids)) {
        throw new Error(`Study IDs changed after reinstall`);
      }
      if (afterIds.runs_count !== v.capturedIds.runs_count) {
        throw new Error(`Run count changed after reinstall: ${v.capturedIds.runs_count} -> ${afterIds.runs_count}`);
      }

      const studyOut = v.runBinJson('mlctl', ['study', 'show', studyId, '--json'], { cwd: v.projectDir });
      if (studyOut.study.id !== studyId) {
        throw new Error(`Study ID changed after reinstall`);
      }

      const mlstackDir = join(v.projectDir, '.mlstack');
      const postReinstallLedger = captureLogicalLedgerState(join(mlstackDir, 'ledger.db'));
      const postReinstallEvidenceDigests = captureEvidenceDigests(mlstackDir, { includeSqliteFiles: false });
      assertEqualSnapshot('post-reinstall logical SQLite ledger', preUpgradeLedger, postReinstallLedger);
      assertEqualSnapshot('post-reinstall evidence file SHA-256 digests', preUpgradeEvidenceDigests, postReinstallEvidenceDigests);

      return {
        project: afterIds.project,
        study_ids: afterIds.study_ids,
        runs_count: afterIds.runs_count,
        logical_ledger_unchanged: true,
        evidence_digests_unchanged: true,
        evidence_files_hashed: Object.keys(postReinstallEvidenceDigests).length,
      };
    });

    v.report.ok = true;
  } catch (error) {
    v.report.ok = false;
    v.report.error = error instanceof Error ? error.message : String(error);
  } finally {
    v.report.finished_at = new Date().toISOString();

    // Cleanup ONLY the unique owned child directory (NEVER a user-supplied --work-dir).
    if (!args.keep && v.ownedRunDir) {
      try {
        rmSync(v.ownedRunDir, { recursive: true, force: true });
        v.report.cleaned_up = true;
      } catch {
        v.report.cleaned_up = false;
      }
    } else {
      v.report.cleaned_up = false;
      v.report.kept_work_dir = v.ownedRunDir;
    }

    // Emit the JSON report.
    process.stdout.write(JSON.stringify(v.report, null, 2) + '\n');

    if (!v.report.ok) {
      process.exitCode = 1;
    }
  }
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  main().catch(error => {
    process.stderr.write(`verify-linux-package: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
