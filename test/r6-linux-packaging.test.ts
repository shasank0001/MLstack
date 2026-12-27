import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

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

function verify(
  tarball: string,
  upgradeTarball?: string,
  options: { workDir?: string; env?: NodeJS.ProcessEnv; previousTarball?: string } = {},
): { status: number | null; report: VerifyReport; stderr: string } {
  const args = [VERIFY_SCRIPT, '--tarball', tarball];
  if (upgradeTarball) args.push('--upgrade-tarball', upgradeTarball);
  if (options.previousTarball) args.push('--previous-tarball', options.previousTarball);
  if (options.workDir) args.push('--work-dir', options.workDir);
  const result = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    timeout: 300000,
    cwd: REPO_ROOT,
    env: options.env ? { ...process.env, ...options.env } : process.env,
  });
  assert.ifError(result.error);
  // The verifier exits 0 on success, 1 on failure. Parse the JSON report either way.
  let report: VerifyReport;
  try {
    report = JSON.parse(result.stdout) as VerifyReport;
  } catch {
    assert.fail(`Verifier did not emit valid JSON. stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  }
  return { status: result.status, report, stderr: result.stderr ?? '' };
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
  assert.ok(manifest.files.includes('integrations/hosts/'), 'Manifest must include integrations/hosts/');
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

test('R6 Linux packaging: pack-cli rejects invalid --version and symlink --out-dir', t => {
  const baseDir = mkdtempSync(join(tmpdir(), 'mlstack-pack-validate-'));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));

  const realOut = join(baseDir, 'real-out');
  mkdirSync(realOut, { recursive: true });
  const symlinkOut = join(baseDir, 'symlink-out');
  symlinkSync(realOut, symlinkOut);

  // Symlink --out-dir must fail closed.
  const symRes = spawnSync(process.execPath, [PACK_SCRIPT, '--out-dir', symlinkOut], {
    encoding: 'utf8',
    timeout: 30000,
    cwd: REPO_ROOT,
  });
  assert.notEqual(symRes.status, 0, 'pack-cli must reject symlink --out-dir');
  assert.match(symRes.stderr, /symlink/i);

  // Malformed or path-traversal --version values must fail closed.
  for (const badVersion of ['2.0.0/../evil', 'not-a-semver', '01.2.3', '2.0.0-rc.1;id', '2.0.0 alpha']) {
    const verRes = spawnSync(process.execPath, [PACK_SCRIPT, '--out-dir', realOut, '--version', badVersion], {
      encoding: 'utf8',
      timeout: 30000,
      cwd: REPO_ROOT,
    });
    assert.notEqual(verRes.status, 0, `pack-cli must reject invalid --version "${badVersion}"`);
    assert.match(verRes.stderr, /Invalid --version/i);
  }
});

test('R6 Linux packaging: pack-cli helpers fail closed on source symlinks and electron imports in file contents', async t => {
  const packMod = (await import(pathToFileURL(PACK_SCRIPT).href)) as {
    assertNoSourceSymlinks: (srcPath: string, baseRoot?: string | null) => void;
    packCli: (options: { outDir: string; version?: string | null; repoRoot?: string }) => Promise<PackResult>;
    scanStagedPackage: (pkgDir: string) => {
      symlinks: string[];
      electronNames: string[];
      electronImports: string[];
    };
  };

  const sandbox = mkdtempSync(join(tmpdir(), 'mlstack-pack-scan-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  // 1. Source symlink (both live and dangling) must be rejected before copying.
  const srcWithLiveLink = join(sandbox, 'src-live');
  mkdirSync(srcWithLiveLink, { recursive: true });
  const targetFile = join(sandbox, 'outside.txt');
  writeFileSync(targetFile, 'outside\n');
  symlinkSync(targetFile, join(srcWithLiveLink, 'sneaky.txt'));
  assert.throws(
    () => packMod.assertNoSourceSymlinks(srcWithLiveLink),
    /Refusing to pack source symlink/i,
  );

  const srcWithDanglingLink = join(sandbox, 'src-dangling');
  mkdirSync(srcWithDanglingLink, { recursive: true });
  symlinkSync(join(sandbox, 'does-not-exist'), join(srcWithDanglingLink, 'dangling.txt'));
  assert.throws(
    () => packMod.assertNoSourceSymlinks(srcWithDanglingLink),
    /Refusing to pack source symlink/i,
  );

  // 2. H17c: Staged file content scan must catch static import, side-effect import,
  //    dynamic import, subpath import, require of electron, AND electron-builder
  //    even when the filename does not contain "electron".
  const staged = join(sandbox, 'staged');
  mkdirSync(join(staged, 'dist'), { recursive: true });
  writeFileSync(join(staged, 'dist', 'a.js'), "import { app } from 'electron';\n");
  writeFileSync(join(staged, 'dist', 'b.js'), 'export const load = () => import("electron");\n');
  writeFileSync(join(staged, 'dist', 'c.cjs'), "const e = require('electron');\n");
  writeFileSync(join(staged, 'dist', 'd.js'), "import 'electron';\n");
  writeFileSync(join(staged, 'dist', 'e.js'), "import { build } from 'electron-builder';\n");
  writeFileSync(join(staged, 'dist', 'f.js'), "import 'electron/main';\n");
  writeFileSync(join(staged, 'dist', 'g.cjs'), "const eb = require('electron-builder/out/cli/cli');\n");
  writeFileSync(join(staged, 'dist', 'h.js'), 'import"electron";\n');
  writeFileSync(join(staged, 'dist', 'i.js'), 'import{build}from"electron-builder";\n');
  writeFileSync(join(staged, 'dist', 'j.js'), "import*as e from'electron/main';\n");
  writeFileSync(join(staged, 'dist', 'k.js'), 'import/**/"electron";\n');
  writeFileSync(join(staged, 'dist', 'l.js'), 'export const load2 = () => import(/* c */`electron`);\n');
  writeFileSync(join(staged, 'dist', 'm.js'), 'export const s = `${require(`electron-builder/out/cli/cli`)}`;\n');
  writeFileSync(join(staged, 'dist', 'n.js'), 'const pattern = /"/; import("electron");\n');
  writeFileSync(join(staged, 'dist', 'o.cjs'), 'require(("electron-builder"));\n');
  writeFileSync(join(staged, 'dist', 'p.js'), 'export * from "electron/main";\n');
  writeFileSync(join(staged, 'dist', 'q.cjs'), 'require("electron" + "/main");\n');
  writeFileSync(join(staged, 'dist', 'r.d.ts'), 'export type T = import("electron").BrowserWindow;\n');
  writeFileSync(join(staged, 'dist', 't.js'), 'import(`electron/${1}`);\n');
  writeFileSync(join(staged, 'dist', 'u.js'), 'require(`electron/${false}`);\n');
  writeFileSync(join(staged, 'dist', 's.js'), 'import(`electron/${"main"}`);\n');
  writeFileSync(join(staged, 'dist', 'clean.js'), 'export const ok = 42;\n');

  const scan = packMod.scanStagedPackage(staged);
  assert.deepEqual(scan.electronNames, [], 'neutral filenames should not trigger filename check');
  assert.deepEqual(
    scan.electronImports.sort(),
    ['dist/a.js', 'dist/b.js', 'dist/c.cjs', 'dist/d.js', 'dist/e.js', 'dist/f.js', 'dist/g.cjs', 'dist/h.js', 'dist/i.js', 'dist/j.js', 'dist/k.js', 'dist/l.js', 'dist/m.js', 'dist/n.js', 'dist/o.cjs', 'dist/p.js', 'dist/q.cjs', 'dist/r.d.ts', 'dist/s.js', 'dist/t.js', 'dist/u.js'],
    'AST scanner must catch all electron and electron-builder import/require/re-export/concat/import-type forms',
  );
});

test('R6 Linux packaging (H17a): symlinked dist/ source ancestor is rejected before packing', async t => {
  const packMod = (await import(pathToFileURL(PACK_SCRIPT).href)) as {
    assertNoSourceSymlinks: (srcPath: string, baseRoot?: string | null) => void;
    packCli: (options: { outDir: string; version?: string | null; repoRoot?: string }) => Promise<PackResult>;
  };

  const sandbox = mkdtempSync(join(tmpdir(), 'mlstack-pack-h17a-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const fakeRepo = join(sandbox, 'repo');
  const outsideDist = join(sandbox, 'outside-dist');
  const outDir = join(sandbox, 'out');
  mkdirSync(fakeRepo, { recursive: true });
  mkdirSync(outsideDist, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  writeFileSync(
    join(fakeRepo, 'package.json'),
    JSON.stringify({ name: 'mlstack', version: '2.0.0-rc.1' }, null, 2) + '\n',
  );
  writeFileSync(join(outsideDist, 'cli.js'), 'export {};\n');
  writeFileSync(join(outsideDist, 'mlctl.js'), 'export {};\n');
  writeFileSync(join(outsideDist, 'mlstackd.js'), 'export {};\n');
  symlinkSync(outsideDist, join(fakeRepo, 'dist'));

  // Direct ancestor validation on a regular file under a symlinked dist/ ancestor must fail.
  assert.throws(
    () => packMod.assertNoSourceSymlinks(join(fakeRepo, 'dist', 'cli.js'), fakeRepo),
    /Refusing to pack source symlink/i,
  );

  // Full packCli must reject the symlinked dist/ ancestor before staging or packing.
  await assert.rejects(
    () => packMod.packCli({ outDir, repoRoot: fakeRepo }),
    /Refusing to pack source symlink/i,
  );
  assert.deepEqual(readdirSync(outDir), [], 'outDir must remain empty when source ancestor symlink is rejected');
});

test('R6 Linux packaging (H17b): pre-existing symlinked tarball/checksum/manifest targets are rejected without touching sentinels', t => {
  const sandbox = mkdtempSync(join(tmpdir(), 'mlstack-pack-h17b-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const sentinelDir = join(sandbox, 'sentinels');
  const outDir = join(sandbox, 'out');
  mkdirSync(sentinelDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const cases = [
    {
      label: 'sha256 sidecar',
      version: '2.0.0-rc.91',
      linkName: 'mlstack-2.0.0-rc.91.tgz.sha256',
      sentinelFile: join(sentinelDir, 'sentinel-sha.txt'),
      sentinelContent: 'DO-NOT-OVERWRITE-SHA-SENTINEL\n',
    },
    {
      label: 'manifest JSON',
      version: '2.0.0-rc.92',
      linkName: 'mlstack-2.0.0-rc.92.manifest.json',
      sentinelFile: join(sentinelDir, 'sentinel-manifest.txt'),
      sentinelContent: 'DO-NOT-OVERWRITE-MANIFEST-SENTINEL\n',
    },
    {
      label: 'tarball',
      version: '2.0.0-rc.93',
      linkName: 'mlstack-2.0.0-rc.93.tgz',
      sentinelFile: join(sentinelDir, 'sentinel-tgz.txt'),
      sentinelContent: 'DO-NOT-OVERWRITE-TGZ-SENTINEL\n',
    },
  ];

  for (const c of cases) {
    writeFileSync(c.sentinelFile, c.sentinelContent);
    const linkPath = join(outDir, c.linkName);
    symlinkSync(c.sentinelFile, linkPath);

    const res = spawnSync(
      process.execPath,
      [PACK_SCRIPT, '--out-dir', outDir, '--version', c.version],
      { encoding: 'utf8', timeout: 60000, cwd: REPO_ROOT },
    );

    assert.notEqual(res.status, 0, `pack-cli must reject pre-existing symlinked ${c.label}`);
    assert.match(res.stderr, /symlink/i, `stderr should explain symlink rejection for ${c.label}`);
    assert.equal(
      readFileSync(c.sentinelFile, 'utf8'),
      c.sentinelContent,
      `unrelated sentinel file behind ${c.label} symlink must remain untouched`,
    );
    assert.equal(
      lstatSync(linkPath).isSymbolicLink(),
      true,
      `pre-existing ${c.label} symlink must not be replaced`,
    );
  }

  // Ensure no temp or stage files were left behind in outDir.
  const leftoverTmp = readdirSync(outDir).filter(name => name.startsWith('.'));
  assert.deepEqual(leftoverTmp, [], 'no hidden temp or staging files may remain in outDir');
});

test('R6 Linux packaging (M4): verifier isolates child env from contaminated parent env vars', async t => {
  const verifyMod = (await import(pathToFileURL(VERIFY_SCRIPT).href)) as {
    Verifier: new (args: Record<string, unknown>) => {
      homeDir: string;
      xdgStateDir: string;
      xdgConfigDir: string;
      xdgCacheDir: string;
      xdgDataDir: string;
      tmpDir: string;
      npmCacheDir: string;
      npmUserConfigFile: string;
      buildChildEnv: (overrides?: Record<string, string>) => Record<string, string>;
    };
  };

  // 1. Unit check: buildChildEnv returns ONLY the minimal explicit allowlist.
  const v = new verifyMod.Verifier({});
  v.homeDir = '/tmp/isolated/home';
  v.xdgStateDir = '/tmp/isolated/xdg-state';
  v.xdgConfigDir = '/tmp/isolated/xdg-config';
  v.xdgCacheDir = '/tmp/isolated/xdg-cache';
  v.xdgDataDir = '/tmp/isolated/xdg-data';
  v.tmpDir = '/tmp/isolated/tmp';
  v.npmCacheDir = '/tmp/isolated/npm-cache';
  v.npmUserConfigFile = '/tmp/isolated/npmrc';

  const origNodeOpts = process.env.NODE_OPTIONS;
  const origGrants = process.env.MLSTACK_GRANTS_DIR;
  const origProject = process.env.MLSTACK_PROJECT;
  const origNpmrc = process.env.npm_config_userconfig;
  const origNpmUpper = process.env.NPM_CONFIG_PREFIX;
  try {
    process.env.NODE_OPTIONS = '--require /nonexistent';
    process.env.MLSTACK_GRANTS_DIR = '/nonexistent/grants';
    process.env.MLSTACK_PROJECT = '/nonexistent/proj';
    process.env.npm_config_userconfig = '/nonexistent/npmrc';
    process.env.NPM_CONFIG_PREFIX = '/nonexistent/prefix';

    const childEnv = v.buildChildEnv();
    assert.deepEqual(
      Object.keys(childEnv).sort(),
      [
        'HOME',
        'LANG',
        'LC_ALL',
        'PATH',
        'TMPDIR',
        'XDG_CACHE_HOME',
        'XDG_CONFIG_HOME',
        'XDG_DATA_HOME',
        'XDG_STATE_HOME',
        'npm_config_cache',
        'npm_config_userconfig',
      ],
      'child env must contain only the minimal explicit allowlist',
    );
    assert.equal(childEnv.NODE_OPTIONS, undefined);
    assert.equal(childEnv.MLSTACK_GRANTS_DIR, undefined);
    assert.equal(childEnv.MLSTACK_PROJECT, undefined);
    assert.equal(childEnv.NPM_CONFIG_PREFIX, undefined);
    assert.equal(childEnv.npm_config_userconfig, '/tmp/isolated/npmrc');
  } finally {
    if (origNodeOpts === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = origNodeOpts;
    if (origGrants === undefined) delete process.env.MLSTACK_GRANTS_DIR;
    else process.env.MLSTACK_GRANTS_DIR = origGrants;
    if (origProject === undefined) delete process.env.MLSTACK_PROJECT;
    else process.env.MLSTACK_PROJECT = origProject;
    if (origNpmrc === undefined) delete process.env.npm_config_userconfig;
    else process.env.npm_config_userconfig = origNpmrc;
    if (origNpmUpper === undefined) delete process.env.NPM_CONFIG_PREFIX;
    else process.env.NPM_CONFIG_PREFIX = origNpmUpper;
  }

  // 2. End-to-end check: run full verifier in a subprocess whose own process.env is
  //    contaminated with NODE_OPTIONS='--require /nonexistent', MLSTACK_GRANTS_DIR,
  //    MLSTACK_PROJECT, and npm_config_userconfig before verifier main() executes.
  //    Every child process spawned by the verifier (npm, mlstack, mlctl, mlstackd, node)
  //    would fail immediately if any of these leaked into child env.
  const outDir = mkdtempSync(join(tmpdir(), 'mlstack-verify-m4-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const v1 = pack(outDir);
  assert.equal(v1.ok, true);

  const contaminatedEnv = {
    NODE_OPTIONS: '--require /nonexistent',
    NODE_PATH: '/nonexistent/node_path',
    MLSTACK_GRANTS_DIR: '/nonexistent/grants',
    MLSTACK_PROJECT: '/nonexistent/proj',
    MLSTACK_PYTHON_DIR: '/nonexistent/python',
    npm_config_userconfig: '/nonexistent/npmrc',
    NPM_CONFIG_PREFIX: '/nonexistent/prefix',
  };

  const res = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        'Object.assign(process.env, JSON.parse(process.argv[1]));',
        'const mod = await import(process.argv[2]);',
        'await mod.main(process.argv.slice(3));',
      ].join(' '),
      JSON.stringify(contaminatedEnv),
      pathToFileURL(VERIFY_SCRIPT).href,
      '--tarball',
      v1.tarball,
    ],
    {
      encoding: 'utf8',
      timeout: 300000,
      cwd: REPO_ROOT,
    },
  );
  assert.ifError(res.error);
  assert.equal(res.status, 0, `Verifier failed under contaminated parent env: ${res.stderr}\n${res.stdout}`);
  const report = JSON.parse(res.stdout) as VerifyReport;
  assert.equal(report.ok, true, `Verifier report not ok under contaminated parent env: ${report.error ?? 'unknown'}`);
});

test('R6 Linux packaging: verifier preserves unrelated sentinel file in --work-dir across both successful and failed runs', t => {
  const outDir = mkdtempSync(join(tmpdir(), 'mlstack-sentinel-pack-'));
  const workDirOk = mkdtempSync(join(tmpdir(), 'mlstack-sentinel-ok-'));
  const workDirFail = mkdtempSync(join(tmpdir(), 'mlstack-sentinel-fail-'));
  t.after(() => {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(workDirOk, { recursive: true, force: true });
    rmSync(workDirFail, { recursive: true, force: true });
  });

  const v1 = pack(outDir);
  assert.equal(v1.ok, true);

  // 1. Successful verification run with unrelated sentinel file in --work-dir
  //    (and polluted parent env vars to verify child env isolation).
  const sentinelOk = join(workDirOk, 'unrelated-sentinel.txt');
  writeFileSync(sentinelOk, 'KEEP-ME-SUCCESS\n');
  const okRun = verify(v1.tarball, undefined, {
    workDir: workDirOk,
    env: {
      NODE_PATH: '/nonexistent/polluted/node_path',
      MLSTACK_PROJECT: REPO_ROOT,
      MLSTACK_PYTHON_DIR: join(REPO_ROOT, 'python'),
    },
  });
  assert.equal(okRun.status, 0, `Expected exit 0, got ${okRun.status}: ${okRun.report.error ?? okRun.stderr}`);
  assert.equal(okRun.report.ok, true, `Expected ok=true: ${okRun.report.error ?? 'unknown'}`);
  assert.equal(existsSync(sentinelOk), true, 'Sentinel file in --work-dir must survive successful verification');
  assert.equal(readFileSync(sentinelOk, 'utf8'), 'KEEP-ME-SUCCESS\n');
  assert.deepEqual(
    readdirSync(workDirOk),
    ['unrelated-sentinel.txt'],
    'Only the owned temporary child inside --work-dir should be removed on success',
  );

  // 2. Failed verification run (corrupt tarball fails during install-primary after owned child dir creation).
  const sentinelFail = join(workDirFail, 'unrelated-sentinel-fail.txt');
  writeFileSync(sentinelFail, 'KEEP-ME-FAILURE\n');
  const corruptTarball = join(outDir, 'corrupt.tgz');
  writeFileSync(corruptTarball, 'this is not a valid gzip tarball');

  const failRun = verify(corruptTarball, undefined, { workDir: workDirFail });
  assert.notEqual(failRun.status, 0, 'Corrupt tarball verification must fail');
  assert.equal(failRun.report.ok, false, 'Report ok must be false on corrupt tarball');
  assert.equal(existsSync(sentinelFail), true, 'Sentinel file in --work-dir must survive failed verification');
  assert.equal(readFileSync(sentinelFail, 'utf8'), 'KEEP-ME-FAILURE\n');
  assert.deepEqual(
    readdirSync(workDirFail),
    ['unrelated-sentinel-fail.txt'],
    'Only the owned temporary child inside --work-dir should be removed on failure',
  );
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
  const { report } = verify(v1.tarball, v2.tarball);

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
    'integrations-hosts-discover',
    'project-init',
    'study-create',
    'run-import',
    'study-adopt-baseline',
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

  // --- Verify Python helpers include callbacks and tensorboard helpers ---
  const pyStep = steps.get('python-helpers');
  const pyDetail = pyStep?.detail as { helpers: string[] } | undefined;
  assert.ok(pyDetail?.helpers.includes('./python/mlstack_callbacks.py'), 'mlstack_callbacks.py must be verified');
  assert.ok(pyDetail?.helpers.includes('./python/tensorboard_helper.py'), 'tensorboard_helper.py must be verified');

  // --- Verify mlstackd ESM import check passed ---
  const daemonStep = steps.get('mlstackd-resolves');
  const daemonDetail = daemonStep?.detail as { esm_import_ok: boolean } | undefined;
  assert.equal(daemonDetail?.esm_import_ok, true, 'mlstackd ESM import check must pass');

  // --- Verify upgrade changed the version ---
  const upgradeStep = steps.get('global-upgrade');
  assert.ok(upgradeStep?.detail, 'Upgrade step should have detail');
  const upgradeDetail = upgradeStep.detail as { from: string; to: string; mlctl_changed: boolean };
  assert.equal(upgradeDetail.from, '2.0.0-rc.1');
  assert.equal(upgradeDetail.to, '2.0.0-rc.2');
  assert.equal(upgradeDetail.mlctl_changed, false);

  // A relabelled build cannot serve as evidence of a distinct historical CLI.
  const relabelled = verify(v2.tarball, undefined, { previousTarball: v1.tarball });
  assert.equal(relabelled.status, 1);
  assert.match(relabelled.report.error ?? '', /identical compiled mlctl/);

  // --- Verify offline replay preserved IDs across upgrade ---
  const replayStep = steps.get('post-upgrade-offline-replay');
  assert.ok(replayStep?.detail, 'Post-upgrade replay should have detail');
  const replayDetail = replayStep.detail as { project: string; study_ids: string[]; runs_count: number };
  assert.ok(replayDetail.project, 'Project ID should be preserved');
  assert.ok(replayDetail.study_ids.length >= 1, 'Study IDs should be preserved');
  assert.ok(replayDetail.runs_count >= 1, 'Run count should be preserved');

  // --- Verify logical SQLite records and evidence digests survived upgrade ---
  const postUpgradeEvidence = steps.get('post-upgrade-evidence')?.detail as {
    logical_ledger_unchanged: boolean;
    evidence_digests_unchanged: boolean;
    evidence_files_hashed: number;
  };
  assert.equal(postUpgradeEvidence.logical_ledger_unchanged, true);
  assert.equal(postUpgradeEvidence.evidence_digests_unchanged, true);
  assert.ok(postUpgradeEvidence.evidence_files_hashed >= 1);

  // --- Verify evidence was untouched by uninstall ---
  const evidenceStep = steps.get('post-uninstall-evidence-untouched');
  assert.ok(evidenceStep?.detail, 'Evidence check should have detail');
  const evidenceDetail = evidenceStep.detail as {
    file_count: number;
    unchanged: boolean;
    logical_ledger_unchanged: boolean;
  };
  assert.equal(evidenceDetail.unchanged, true, 'Project evidence must be untouched by uninstall');
  assert.equal(evidenceDetail.logical_ledger_unchanged, true, 'Logical SQLite ledger must be untouched by uninstall');
  assert.ok(evidenceDetail.file_count > 0, 'Evidence directory should contain files');

  // --- Verify reinstall replay preserved IDs, logical SQLite records, and evidence digests ---
  const reinstallStep = steps.get('post-reinstall-offline-replay');
  assert.ok(reinstallStep?.detail, 'Post-reinstall replay should have detail');
  const reinstallDetail = reinstallStep.detail as {
    project: string;
    study_ids: string[];
    runs_count: number;
    logical_ledger_unchanged: boolean;
    evidence_digests_unchanged: boolean;
  };
  assert.equal(reinstallDetail.project, replayDetail.project, 'Project ID must match across reinstall');
  assert.deepEqual(reinstallDetail.study_ids, replayDetail.study_ids, 'Study IDs must match across reinstall');
  assert.equal(reinstallDetail.runs_count, replayDetail.runs_count, 'Run count must match across reinstall');
  assert.equal(reinstallDetail.logical_ledger_unchanged, true);
  assert.equal(reinstallDetail.evidence_digests_unchanged, true);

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

  const { report } = verify(v1.tarball);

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
