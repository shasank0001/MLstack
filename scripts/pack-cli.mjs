#!/usr/bin/env node
/**
 * R6 Section 4 Item 5: Self-contained Linux CLI tarball builder.
 *
 * Why raw `npm pack` at repo root fails on clean Linux:
 *   1. Root package.json has "private": true — npm refuses to pack it.
 *   2. `@mlstack/*` workspace deps are symlinks in node_modules/ — they would
 *      be packed as broken symlinks or omitted entirely on a clean machine.
 *   3. Runtime files (dist/, python/, skills/, workflows/, profiles/,
 *      apps/workbench/dist/, LICENSE) are not listed in any "files" field.
 *
 * This script stages a clean, non-private package manifest with bundled
 * `@mlstack/*` packages copied as real files (no symlinks), all three bin
 * entries, compiled dist/, Python helpers, skills, profiles, workflows,
 * license files, and the Workbench static frontend (if built). Zero electron
 * or electron-builder content is included.
 *
 * Usage:
 *   node scripts/pack-cli.mjs --out-dir <dir> [--version <semver>]
 *
 * Outputs:
 *   <out-dir>/mlstack-<version>.tgz
 *   <out-dir>/mlstack-<version>.tgz.sha256
 *   <out-dir>/mlstack-<version>.manifest.json
 *
 * The script never leaves artifacts in the repository root.
 */

import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const HELP = `Usage:
  node scripts/pack-cli.mjs --out-dir <dir> [--version <semver>]

Options:
  --out-dir <dir>     Directory for the output tarball (required; never repo root)
  --version <semver>  Override the package version (e.g., 2.0.0-rc.2 for upgrade rehearsal)
  --help              Show this help

Builds a self-contained installable tarball at <out-dir>/mlstack-<version>.tgz
with bundled @mlstack/* workspace packages as real files (no symlinks), all
three bin entries (mlstack, mlctl, mlstackd), compiled dist/, python/, skills/,
profiles/, workflows/, LICENSE, and apps/workbench/dist/web/ (if present).
Zero electron / electron-builder content. Outputs SHA-256 digest and manifest.`;

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { outDir: null, version: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      args.help = true;
    } else if (token === '--out-dir') {
      args.outDir = argv[++i] ?? null;
    } else if (token === '--version') {
      args.version = argv[++i] ?? null;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function copyDirSync(src, dest) {
  if (!existsSync(src)) return false;
  cpSync(src, dest, { recursive: true, dereference: true });
  return true;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// ---------------------------------------------------------------------------
// Workspace package definitions
// ---------------------------------------------------------------------------

const WORKSPACE_PACKAGES = [
  { name: '@mlstack/contracts', dir: 'packages/contracts', includes: ['dist'] },
  { name: '@mlstack/engine', dir: 'packages/engine', includes: ['dist', 'python'] },
  { name: '@mlstack/evaluate', dir: 'packages/evaluate', includes: ['dist'] },
  { name: '@mlstack/autonomy', dir: 'packages/autonomy', includes: ['dist'] },
  { name: '@mlstack/cli', dir: 'packages/cli', includes: ['dist'] },
  { name: '@mlstack/daemon', dir: 'packages/daemon', includes: ['dist'] },
];

// Root-level directories copied into the tarball root.
const ROOT_DIRS = ['python', 'skills', 'profiles', 'workflows'];
const ROOT_FILES = ['LICENSE', 'THIRD_PARTY_NOTICES.md'];

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  if (!args.outDir) {
    throw new Error('--out-dir is required (refusing to write into repo root)');
  }

  const outDir = resolve(args.outDir);
  const repoRoot = REPO_ROOT;
  if (outDir === repoRoot || outDir.startsWith(repoRoot + '/')) {
    throw new Error(`--out-dir must be outside the repository root (got ${outDir})`);
  }

  // Read root package.json for base metadata.
  const rootPkg = readJson(join(repoRoot, 'package.json'));
  const version = args.version ?? rootPkg.version;
  if (!version || !/^\d+\.\d+\.\d+/.test(version)) {
    throw new Error(`Invalid version: ${version}`);
  }

  // Verify dist/ exists (must be built before packing).
  const distDir = join(repoRoot, 'dist');
  if (!existsSync(join(distDir, 'cli.js')) || !existsSync(join(distDir, 'mlctl.js')) || !existsSync(join(distDir, 'mlstackd.js'))) {
    throw new Error('dist/ is missing built bin entries (cli.js, mlctl.js, mlstackd.js). Run `tsc` first.');
  }

  mkdirSync(outDir, { recursive: true });

  // Stage into a temporary directory inside outDir.
  const stageDir = join(outDir, `.stage-${version}-${process.pid}`);
  const pkgDir = join(stageDir, 'package');
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(pkgDir, { recursive: true });

  const manifest = {
    name: rootPkg.name,
    version,
    created_at: new Date().toISOString(),
    repo_root: repoRoot,
    files: [],
    workspace_packages: [],
    skipped: [],
    warnings: [],
  };

  try {
    // 1. Write non-private package.json with bundled dependencies.
    //    Use both "dependencies" (so npm knows the dep tree) and
    //    "bundledDependencies" (so npm includes them from node_modules/
    //    instead of fetching from the registry). This is required for
    //    --offline installs on clean machines. The "files" field explicitly
    //    includes node_modules/ so npm pack does not exclude it.
    const stagedPkg = {
      name: rootPkg.name,
      version,
      description: rootPkg.description,
      type: 'module',
      engines: rootPkg.engines,
      bin: rootPkg.bin,
      license: rootPkg.license,
      repository: rootPkg.repository,
      bugs: rootPkg.bugs,
      homepage: rootPkg.homepage,
      files: [
        'dist/',
        'python/',
        'skills/',
        'profiles/',
        'workflows/',
        'apps/',
        'node_modules/',
        'LICENSE',
        'THIRD_PARTY_NOTICES.md',
      ],
      dependencies: Object.fromEntries(
        WORKSPACE_PACKAGES.map(p => [p.name, version]),
      ),
      bundledDependencies: WORKSPACE_PACKAGES.map(p => p.name),
    };
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify(stagedPkg, null, 2) + '\n');
    manifest.files.push('package.json');

    // 2. Copy root dist/ (compiled entry points + src/ + workflows/ + integrations/ + apps/).
    //    Exclude dist/test/ (test artifacts) and dist/packages/ (stale build output).
    const distEntries = ['cli.js', 'cli.d.ts', 'mlctl.js', 'mlctl.d.ts', 'mlstackd.js', 'mlstackd.d.ts', 'demo.js', 'demo.d.ts'];
    const distSubdirs = ['src', 'workflows', 'integrations', 'apps'];
    for (const entry of distEntries) {
      const src = join(distDir, entry);
      if (existsSync(src)) {
        cpSync(src, join(pkgDir, 'dist', entry), { dereference: true });
        manifest.files.push(`dist/${entry}`);
      }
    }
    // Also copy .js.map files for the entry points.
    for (const entry of ['cli.js.map', 'mlctl.js.map', 'mlstackd.js.map', 'demo.js.map']) {
      const src = join(distDir, entry);
      if (existsSync(src)) {
        cpSync(src, join(pkgDir, 'dist', entry), { dereference: true });
      }
    }
    for (const subdir of distSubdirs) {
      const src = join(distDir, subdir);
      if (existsSync(src)) {
        copyDirSync(src, join(pkgDir, 'dist', subdir));
        manifest.files.push(`dist/${subdir}/`);
      }
    }

    // 3. Copy root-level runtime directories.
    for (const dir of ROOT_DIRS) {
      const src = join(repoRoot, dir);
      if (existsSync(src)) {
        copyDirSync(src, join(pkgDir, dir));
        manifest.files.push(`${dir}/`);
      } else {
        manifest.warnings.push(`Root directory ${dir}/ not found; skipping`);
      }
    }

    // 4. Copy root-level files.
    for (const file of ROOT_FILES) {
      const src = join(repoRoot, file);
      if (existsSync(src)) {
        cpSync(src, join(pkgDir, file), { dereference: true });
        manifest.files.push(file);
      } else {
        manifest.warnings.push(`Root file ${file} not found; skipping`);
      }
    }

    // 5. Copy Workbench static frontend if built.
    const workbenchWebSrc = join(repoRoot, 'apps/workbench/dist/web');
    if (existsSync(workbenchWebSrc)) {
      copyDirSync(workbenchWebSrc, join(pkgDir, 'apps/workbench/dist/web'));
      manifest.files.push('apps/workbench/dist/web/');
    } else {
      manifest.skipped.push('apps/workbench/dist/web/ (Workbench frontend not built; `mlctl ui` will be unavailable)');
    }

    // 6. Bundle each @mlstack/* workspace package as real files (no symlinks).
    const nmDir = join(pkgDir, 'node_modules', '@mlstack');
    mkdirSync(nmDir, { recursive: true });
    for (const wp of WORKSPACE_PACKAGES) {
      const srcDir = join(repoRoot, wp.dir);
      const destDir = join(nmDir, wp.name.replace('@mlstack/', ''));
      const wpPkgPath = join(srcDir, 'package.json');
      if (!existsSync(wpPkgPath)) {
        throw new Error(`Workspace package ${wp.name} missing package.json at ${wpPkgPath}`);
      }
      mkdirSync(destDir, { recursive: true });

      // Copy package.json, rewriting workspace deps to the staged version and
      // stripping "private", "scripts", "devDependencies". Remove the
      // "dependencies" field entirely since all @mlstack/* packages are
      // bundled together in the tarball's node_modules/ (resolved via
      // bundledDependencies at the top level, not via registry fetches).
      const wpPkg = readJson(wpPkgPath);
      const stagedWpPkg = {
        name: wpPkg.name,
        version,
        type: wpPkg.type ?? 'module',
        license: wpPkg.license ?? 'Apache-2.0',
      };
      if (wpPkg.bin) stagedWpPkg.bin = wpPkg.bin;
      if (wpPkg.exports) stagedWpPkg.exports = wpPkg.exports;
      if (wpPkg.files) stagedWpPkg.files = wpPkg.files;
      writeFileSync(join(destDir, 'package.json'), JSON.stringify(stagedWpPkg, null, 2) + '\n');

      // Copy included subdirectories as real files, excluding test artifacts.
      for (const inc of wp.includes) {
        const incSrc = join(srcDir, inc);
        if (existsSync(incSrc)) {
          const incDest = join(destDir, inc);
          copyDirSync(incSrc, incDest);
          // Remove test directories from the bundled package.
          const testDir = join(incDest, 'test');
          if (existsSync(testDir)) {
            rmSync(testDir, { recursive: true, force: true });
          }
        } else {
          manifest.warnings.push(`${wp.name}: ${inc}/ not found; skipping`);
        }
      }
      manifest.workspace_packages.push({
        name: wp.name,
        version,
        includes: wp.includes.filter(inc => existsSync(join(srcDir, inc))),
      });
      manifest.files.push(`node_modules/${wp.name}/`);
    }

    // 7. Verify no symlinks exist anywhere in the staged package.
    const symlinkCheck = execFileSync('find', [pkgDir, '-type', 'l'], { encoding: 'utf8' });
    if (symlinkCheck.trim()) {
      throw new Error(`Staged package contains symlinks (must be real files):\n${symlinkCheck}`);
    }

    // 8. Verify no electron / electron-builder content.
    const electronCheck = execFileSync('find', [pkgDir, '-iname', '*electron*'], { encoding: 'utf8' });
    if (electronCheck.trim()) {
      throw new Error(`Staged package contains electron artifacts (must be zero):\n${electronCheck}`);
    }

    // 9. Create the tarball using npm pack from the staging directory.
    const tarballName = `mlstack-${version}.tgz`;
    const tarballPath = join(outDir, tarballName);
    rmSync(tarballPath, { force: true });

    execFileSync('npm', ['pack', '--pack-destination', outDir], {
      cwd: pkgDir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // npm pack names the tarball <name>-<version>.tgz
    const packedName = `${rootPkg.name}-${version}.tgz`;
    const packedPath = join(outDir, packedName);
    if (packedName !== tarballName && existsSync(packedPath)) {
      execFileSync('mv', [packedPath, tarballPath]);
    }
    if (!existsSync(tarballPath)) {
      throw new Error(`npm pack did not produce expected tarball at ${tarballPath}`);
    }

    // 10. Compute SHA-256 and write sidecar files.
    const digest = sha256File(tarballPath);
    writeFileSync(join(outDir, `${tarballName}.sha256`), `${digest}  ${tarballName}\n`);

    manifest.tarball = tarballName;
    manifest.tarball_path = tarballPath;
    manifest.sha256 = digest;
    manifest.size_bytes = readFileSync(tarballPath).length;
    writeFileSync(
      join(outDir, `mlstack-${version}.manifest.json`),
      JSON.stringify(manifest, null, 2) + '\n',
    );

    // Cleanup staging directory.
    rmSync(stageDir, { recursive: true, force: true });

    // Emit structured JSON result to stdout.
    process.stdout.write(JSON.stringify({
      ok: true,
      tarball: tarballPath,
      version,
      sha256: digest,
      size_bytes: manifest.size_bytes,
      manifest: join(outDir, `mlstack-${version}.manifest.json`),
      workspace_packages: manifest.workspace_packages.map(p => p.name),
      skipped: manifest.skipped,
      warnings: manifest.warnings,
    }) + '\n');
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
}

main().catch(error => {
  process.stderr.write(`pack-cli: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
