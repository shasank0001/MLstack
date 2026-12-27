import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const PACK_SCRIPT = join(REPO_ROOT, 'scripts', 'pack-cli.mjs');
const VERIFY_SCRIPT = join(REPO_ROOT, 'scripts', 'verify-linux-package.mjs');

interface PackResult {
  ok: boolean;
  tarball: string;
  version: string;
  sha256: string;
  size_bytes: number;
  manifest: string;
  workspace_packages: string[];
  skipped: string[];
  warnings: string[];
}

interface VerifyReport {
  verifier: string;
  ok: boolean;
  node_version: string;
  platform: string;
  tarballs: Record<string, { path: string; sha256: string; size_bytes: number }>;
  steps: Array<{ name: string; status: string; duration_ms?: number; error?: string; detail?: unknown }>;
  skipped: Array<{ name: string; reason: string }>;
  limitations: Array<{ name: string; reason: string }>;
  error?: string;
}

function pack(outDir: string, version?: string): PackResult {
  const args = [PACK_SCRIPT, '--out-dir', outDir];
  if (version) args.push('--version', version);
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    timeout: 120000,
    cwd: REPO_ROOT,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `pack-cli failed: ${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout) as PackResult;
}

function verify(tarball: string, upgradeTarball?: string): VerifyReport {
  const args = [VERIFY_SCRIPT, '--tarball', tarball];
  if (upgradeTarball) args.push('--upgrade-tarball', upgradeTarball);
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    timeout: 300000,
    cwd: REPO_ROOT,
  });
  assert.ifError(result.error);
  // The verifier exits 0 on success, 1 on failure. Parse the JSON report either way.
  let report: VerifyReport;
  try {
    report = JSON.parse(result.stdout) as VerifyReport;
  } catch {
    assert.fail(`Verifier did not emit valid JSON. stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  }
  return report;
}

test('R6 Linux packaging: pack-cli builds self-contained tarballs with correct structure', t => {
  const outDir = mkdtempSync(join(tmpdir(), 'mlstack-pack-test-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  // Pack the current version.
  const result = pack(outDir);

  assert.equal(result.ok, true);
  assert.ok(result.tarball.endsWith('.tgz'), 'tarball should have .tgz extension');
  assert.ok(existsSync(result.tarball), `tarball should exist at ${result.tarball}`);
  assert.match(result.sha256, /^[a-f0-9]{64}$/, 'SHA-256 should be a 64-char hex digest');
  assert.ok(result.size_bytes > 0, 'tarball should be non-empty');
  assert.ok(existsSync(result.manifest), 'manifest should exist');

  // Verify all six workspace packages are bundled.
  const expectedPackages = [
    '@mlstack/contracts',
    '@mlstack/engine',
    '@mlstack/evaluate',
    '@mlstack/autonomy',
    '@mlstack/cli',
    '@mlstack/daemon',
  ];
  for (const pkg of expectedPackages) {
    assert.ok(result.workspace_packages.includes(pkg), `Missing workspace package: ${pkg}`);
  }

  // Verify the manifest content.
  const manifest = JSON.parse(readFileSync(result.manifest, 'utf8'));
  assert.equal(manifest.name, 'mlstack');
  assert.equal(manifest.version, result.version);
  assert.ok(manifest.files.includes('package.json'));
  assert.ok(manifest.files.some((f: string) => f.startsWith('dist/')));
  assert.ok(manifest.files.includes('LICENSE'));
  assert.ok(manifest.files.some((f: string) => f.startsWith('python/')));
  assert.ok(manifest.files.some((f: string) => f.startsWith('skills/')));
  assert.ok(manifest.files.some((f: string) => f.startsWith('profiles/')));

  // Verify no electron content warnings.
  const allWarnings = [...result.warnings, ...result.skipped].join(' ');
  assert.doesNotMatch(allWarnings, /electron/i, 'Should have zero electron content');

  // Verify the SHA-256 sidecar file.
  const shaPath = `${result.tarball}.sha256`;
  assert.ok(existsSync(shaPath), 'SHA-256 sidecar should exist');
  const shaContent = readFileSync(shaPath, 'utf8');
  assert.ok(shaContent.includes(result.sha256), 'Sidecar should contain the digest');
});

test('R6 Linux packaging: pack-cli supports --version override for upgrade rehearsal', t => {
  const outDir = mkdtempSync(join(tmpdir(), 'mlstack-pack-version-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const result = pack(outDir, '2.0.0-rc.2');

  assert.equal(result.ok, true);
  assert.equal(result.version, '2.0.0-rc.2');
  assert.ok(result.tarball.includes('2.0.0-rc.2'), 'tarball name should include overridden version');

  // Verify the manifest reflects the overridden version.
  const manifest = JSON.parse(readFileSync(result.manifest, 'utf8'));
  assert.equal(manifest.version, '2.0.0-rc.2');
});

test('R6 Linux packaging: pack-cli refuses to write into repo root', () => {
  const result = spawnSync(process.execPath, [PACK_SCRIPT, '--out-dir', REPO_ROOT], {
    encoding: 'utf8',
    timeout: 30000,
    cwd: REPO_ROOT,
  });
  assert.notEqual(result.status, 0, 'pack-cli should refuse repo root as out-dir');
  assert.match(result.stderr, /outside the repository root/i);
});

test('R6 Linux packaging: full clean-Linux install, upgrade, offline replay, and removal verification', t => {
  const outDir = mkdtempSync(join(tmpdir(), 'mlstack-verify-test-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  // Pack two versions for upgrade rehearsal.
  const v1 = pack(outDir, '2.0.0-rc.1');
  const v2 = pack(outDir, '2.0.0-rc.2');

  assert.equal(v1.ok, true, `Failed to pack v1: ${v1.warnings.join('; ')}`);
  assert.equal(v2.ok, true, `Failed to pack v2: ${v2.warnings.join('; ')}`);
  assert.notEqual(v1.sha256, v2.sha256, 'Different versions should have different digests');

  // Run the full verification with upgrade.
  const report = verify(v1.tarball, v2.tarball);

  // Log the report for debugging.
  t.diagnostic(`Verification report: ${JSON.stringify(report, null, 2)}`);

  assert.equal(report.ok, true, `Verification failed: ${report.error ?? 'unknown'}`);

  // Verify Node version is recorded.
  assert.match(report.node_version, /^v\d+\./, 'Node version should be recorded');
  assert.equal(report.platform, 'linux', 'Platform should be linux');

  // Verify tarball digests are recorded.
  assert.ok(report.tarballs.primary, 'Primary tarball digest should be recorded');
  assert.ok(report.tarballs.upgrade, 'Upgrade tarball digest should be recorded');
  assert.equal(report.tarballs.primary.sha256, v1.sha256);
  assert.equal(report.tarballs.upgrade.sha256, v2.sha256);

  // Build a map of step results.
  const steps = new Map(report.steps.map(s => [s.name, s]));

  // --- Install and binary checks ---
  const requiredSteps = [
    'install-primary',
    'bins-exist',
    'mlstack-help',
    'mlctl-help',
    'mlctl-doctor',
    'mlstackd-resolves',
    'python-helpers',
    'skills-resolve',
    'profiles-resolve',
    'workflows-resolve',
    'worker-resolves',
    'project-init',
    'study-create',
    'run-import',
    'offline-replay-status',
    'offline-replay-study-show',
    'offline-replay-report',
    'evidence-capture-pre-upgrade',
    'global-upgrade',
    'upgrade-version-check',
    'post-upgrade-bins',
    'post-upgrade-offline-replay',
    'post-upgrade-evidence',
    'evidence-capture-pre-uninstall',
    'global-uninstall',
    'post-uninstall-bins-removed',
    'post-uninstall-evidence-untouched',
    'reinstall',
    'post-reinstall-bins',
    'post-reinstall-offline-replay',
  ];

  for (const name of requiredSteps) {
    const step = steps.get(name);
    assert.ok(step, `Missing step: ${name}`);
    assert.equal(step.status, 'pass', `Step ${name} failed: ${step.error ?? 'unknown'}`);
  }

  // --- Verify upgrade changed the version ---
  const upgradeStep = steps.get('global-upgrade');
  assert.ok(upgradeStep?.detail, 'Upgrade step should have detail');
  const upgradeDetail = upgradeStep.detail as { from: string; to: string };
  assert.equal(upgradeDetail.from, '2.0.0-rc.1');
  assert.equal(upgradeDetail.to, '2.0.0-rc.2');

  // --- Verify offline replay preserved IDs across upgrade ---
  const replayStep = steps.get('post-upgrade-offline-replay');
  assert.ok(replayStep?.detail, 'Post-upgrade replay should have detail');
  const replayDetail = replayStep.detail as { project: string; study_ids: string[]; runs_count: number };
  assert.ok(replayDetail.project, 'Project ID should be preserved');
  assert.ok(replayDetail.study_ids.length >= 1, 'Study IDs should be preserved');
  assert.ok(replayDetail.runs_count >= 1, 'Run count should be preserved');

  // --- Verify evidence was untouched by uninstall ---
  const evidenceStep = steps.get('post-uninstall-evidence-untouched');
  assert.ok(evidenceStep?.detail, 'Evidence check should have detail');
  const evidenceDetail = evidenceStep.detail as { file_count: number; unchanged: boolean };
  assert.equal(evidenceDetail.unchanged, true, 'Project evidence must be untouched by uninstall');
  assert.ok(evidenceDetail.file_count > 0, 'Evidence directory should contain files');

  // --- Verify reinstall replay preserved IDs ---
  const reinstallStep = steps.get('post-reinstall-offline-replay');
  assert.ok(reinstallStep?.detail, 'Post-reinstall replay should have detail');
  const reinstallDetail = reinstallStep.detail as { project: string; study_ids: string[]; runs_count: number };
  assert.equal(reinstallDetail.project, replayDetail.project, 'Project ID must match across reinstall');
  assert.deepEqual(reinstallDetail.study_ids, replayDetail.study_ids, 'Study IDs must match across reinstall');
  assert.equal(reinstallDetail.runs_count, replayDetail.runs_count, 'Run count must match across reinstall');

  // --- Verify limitations and skipped checks are recorded ---
  assert.ok(report.limitations.length > 0, 'Limitations should be recorded');
  assert.ok(
    report.limitations.some(l => l.name === 'desktop-gui'),
    'Desktop GUI limitation should be recorded',
  );
  assert.ok(report.skipped.length > 0, 'Skipped checks should be recorded');

  // --- Verify all steps have timings ---
  for (const step of report.steps) {
    assert.ok(typeof step.duration_ms === 'number', `Step ${step.name} should have duration_ms`);
    assert.ok(step.duration_ms >= 0, `Step ${step.name} should have non-negative duration`);
  }
});

test('R6 Linux packaging: verifier works without upgrade tarball (install, replay, uninstall, reinstall only)', t => {
  const outDir = mkdtempSync(join(tmpdir(), 'mlstack-verify-noup-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const v1 = pack(outDir);
  assert.equal(v1.ok, true);

  const report = verify(v1.tarball);

  t.diagnostic(`No-upgrade report: ${JSON.stringify(report, null, 2)}`);

  assert.equal(report.ok, true, `Verification failed: ${report.error ?? 'unknown'}`);

  const steps = new Map(report.steps.map(s => [s.name, s]));

  // Upgrade steps should be skipped.
  assert.ok(
    report.skipped.some(s => s.name === 'global-upgrade'),
    'Upgrade should be skipped when no upgrade tarball provided',
  );

  // Core steps should still pass.
  for (const name of ['install-primary', 'bins-exist', 'offline-replay-status', 'global-uninstall', 'post-uninstall-evidence-untouched', 'reinstall', 'post-reinstall-offline-replay']) {
    const step = steps.get(name);
    assert.ok(step, `Missing step: ${name}`);
    assert.equal(step.status, 'pass', `Step ${name} failed: ${step.error ?? 'unknown'}`);
  }
});
