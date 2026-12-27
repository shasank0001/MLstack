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

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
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

// Strict SemVer 2.0.0 validation (no path separators, spaces, or leading zeros).
export const STRICT_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

// Electron specifier matcher applied to decoded string / no-substitution template literals.
export const ELECTRON_SPECIFIER_RE = /^electron(?:-builder)?(?:\/|$)/;

function decodeJsEscape(src, idx) {
  const ch = src[idx];
  if (ch === undefined) return { value: '', next: idx };
  if (ch === 'n') return { value: '\n', next: idx + 1 };
  if (ch === 'r') return { value: '\r', next: idx + 1 };
  if (ch === 't') return { value: '\t', next: idx + 1 };
  if (ch === 'b') return { value: '\b', next: idx + 1 };
  if (ch === 'f') return { value: '\f', next: idx + 1 };
  if (ch === 'v') return { value: '\v', next: idx + 1 };
  if (ch === '0') return { value: '\0', next: idx + 1 };
  if (ch === '\n') return { value: '', next: idx + 1 };
  if (ch === '\r') return { value: '', next: src[idx + 1] === '\n' ? idx + 2 : idx + 1 };
  if (ch === 'x') {
    const hex = src.slice(idx + 1, idx + 3);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      return { value: String.fromCharCode(parseInt(hex, 16)), next: idx + 3 };
    }
  }
  if (ch === 'u') {
    if (src[idx + 1] === '{') {
      const close = src.indexOf('}', idx + 2);
      if (close !== -1) {
        const hex = src.slice(idx + 2, close);
        if (/^[0-9a-fA-F]+$/.test(hex)) {
          const cp = parseInt(hex, 16);
          if (cp <= 0x10ffff) return { value: String.fromCodePoint(cp), next: close + 1 };
        }
      }
    } else {
      const hex = src.slice(idx + 1, idx + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        return { value: String.fromCharCode(parseInt(hex, 16)), next: idx + 5 };
      }
    }
  }
  return { value: ch, next: idx + 1 };
}

/**
 * Syntax-aware JS/TS tokenizer + import/require scanner for electron / electron-builder specifiers.
 * Strips line/block comments, handles compact syntax (`import"electron"`, `import/**\/"electron"`),
 * dynamic imports, CommonJS requires, no-substitution template literals (``import(`electron`)``),
 * and JS string escape sequences.
 */
export function hasElectronImportOrRequire(source) {
  const tokens = [];
  const templateBraceDepths = [];
  const len = source.length;
  let i = 0;

  function scanTemplateChunk() {
    let value = '';
    let hasExpr = false;
    while (i < len && source[i] !== '`') {
      if (source[i] === '\\') {
        const esc = decodeJsEscape(source, i + 1);
        value += esc.value;
        i = esc.next;
      } else if (source[i] === '$' && source[i + 1] === '{') {
        hasExpr = true;
        i += 2;
        templateBraceDepths.push(1);
        tokens.push({ kind: 'template', value });
        return;
      } else {
        value += source[i];
        i++;
      }
    }
    if (i < len) i++;
    tokens.push({ kind: hasExpr ? 'template' : 'string', value });
  }

  while (i < len) {
    const ch = source[i];
    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    // Line comment
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i++;
      continue;
    }
    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i = Math.min(len, i + 2);
      continue;
    }
    // Single or double quoted string literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let value = '';
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') {
          const esc = decodeJsEscape(source, i + 1);
          value += esc.value;
          i = esc.next;
        } else {
          value += source[i];
          i++;
        }
      }
      if (i < len) i++;
      tokens.push({ kind: 'string', value });
      continue;
    }
    // Template literal (no-substitution -> 'string'; interpolated `${...}` continues tokenizing JS inside!)
    if (ch === '`') {
      i++;
      scanTemplateChunk();
      continue;
    }
    if (templateBraceDepths.length > 0) {
      if (ch === '{') {
        templateBraceDepths[templateBraceDepths.length - 1]++;
      } else if (ch === '}') {
        templateBraceDepths[templateBraceDepths.length - 1]--;
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          i++;
          scanTemplateChunk();
          continue;
        }
      }
    }
    // Identifier / keyword
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$') {
      const start = i;
      i++;
      while (i < len) {
        const c = source[i];
        if (
          (c >= 'a' && c <= 'z') ||
          (c >= 'A' && c <= 'Z') ||
          (c >= '0' && c <= '9') ||
          c === '_' ||
          c === '$'
        ) {
          i++;
        } else {
          break;
        }
      }
      tokens.push({ kind: 'ident', value: source.slice(start, i) });
      continue;
    }
    // Punctuator
    tokens.push({ kind: 'punct', value: ch });
    i++;
  }

  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t];
    if (tok.kind !== 'ident') continue;

    // `import "electron"` or `from "electron"` (static / side-effect / re-export)
    if (tok.value === 'import' || tok.value === 'from') {
      const next = tokens[t + 1];
      if (next && next.kind === 'string' && ELECTRON_SPECIFIER_RE.test(next.value)) {
        return true;
      }
    }
    // `import("electron")` or `require("electron")` (including comments & no-sub templates)
    if (tok.value === 'import' || tok.value === 'require') {
      const open = tokens[t + 1];
      const arg = tokens[t + 2];
      if (
        open &&
        open.kind === 'punct' &&
        open.value === '(' &&
        arg &&
        arg.kind === 'string' &&
        ELECTRON_SPECIFIER_RE.test(arg.value)
      ) {
        return true;
      }
    }
  }
  return false;
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

export function assertNoSymlinkPathComponents(targetPath, label) {
  const resolved = resolve(targetPath);
  const parts = resolved.split('/').filter(Boolean);
  let cur = '/';
  for (const part of parts) {
    cur = join(cur, part);
    const st = lstatOrNull(cur);
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new Error(`${label} must not traverse or target a symlink: ${cur}`);
    }
    if (cur === resolved && !st.isDirectory()) {
      throw new Error(`${label} exists and is not a directory: ${cur}`);
    }
  }
}

export function assertNotSymlinkTarget(targetPath, label) {
  const st = lstatOrNull(targetPath);
  if (!st) return;
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to write ${label} through symlink: ${targetPath}`);
  }
  if (st.isDirectory()) {
    throw new Error(`Refusing to overwrite directory for ${label}: ${targetPath}`);
  }
}

export function writeFileAtomicNoFollow(targetPath, content, label) {
  assertNoSymlinkPathComponents(dirname(targetPath), `${label} directory`);
  assertNotSymlinkTarget(targetPath, label);

  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const tmpPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`,
  );
  let fd = null;
  let renamed = false;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
      0o600,
    );
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    closeSync(fd);
    fd = null;

    assertNotSymlinkTarget(targetPath, label);
    renameSync(tmpPath, targetPath);
    renamed = true;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error during cleanup.
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup error if temp file was not created.
      }
    }
  }
}

function checkSourceAncestors(srcPath, baseRoot, { allowMissing = false } = {}) {
  const base = resolve(baseRoot);
  const target = resolve(srcPath);
  const rel = relative(base, target);
  if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) {
    throw new Error(`Refusing to pack source outside root (${base}): ${target}`);
  }
  const baseStat = allowMissing ? lstatOrNull(base) : lstatSync(base);
  if (!baseStat) return null;
  if (baseStat.isSymbolicLink()) {
    throw new Error(`Refusing to pack source symlink: ${base}`);
  }
  if (!rel) return baseStat;

  const parts = rel.split(/[\\/]/).filter(Boolean);
  let cur = base;
  let lastStat = baseStat;
  for (const part of parts) {
    cur = join(cur, part);
    const st = allowMissing ? lstatOrNull(cur) : lstatSync(cur);
    if (!st) return null;
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to pack source symlink: ${cur}`);
    }
    lastStat = st;
  }
  return lastStat;
}

function walkSourceDescendants(dirPath) {
  for (const entry of readdirSync(dirPath)) {
    const childPath = join(dirPath, entry);
    const st = lstatSync(childPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to pack source symlink: ${childPath}`);
    }
    if (st.isDirectory()) {
      walkSourceDescendants(childPath);
    }
  }
}

export function assertNoSourceSymlinks(srcPath, baseRoot = null) {
  const resolvedSrc = resolve(srcPath);
  const effectiveRoot =
    baseRoot ??
    (resolvedSrc === REPO_ROOT || resolvedSrc.startsWith(REPO_ROOT + '/') ? REPO_ROOT : null);

  let st;
  if (effectiveRoot) {
    st = checkSourceAncestors(resolvedSrc, effectiveRoot, { allowMissing: false });
  } else {
    st = lstatSync(resolvedSrc);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to pack source symlink: ${resolvedSrc}`);
    }
  }
  if (st.isDirectory()) {
    walkSourceDescendants(resolvedSrc);
  }
}

function copyFileStrict(src, dest, baseRoot = null) {
  assertNoSourceSymlinks(src, baseRoot);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { dereference: false });
}

function copyDirStrict(src, dest, options = {}) {
  const existing = options.baseRoot
    ? checkSourceAncestors(src, options.baseRoot, { allowMissing: true })
    : lstatOrNull(src);
  if (!existing) return false;
  assertNoSourceSymlinks(src, options.baseRoot ?? null);
  cpSync(src, dest, {
    recursive: true,
    dereference: false,
    filter: options.excludePycache
      ? sourcePath => {
          const name = sourcePath.split('/').pop() ?? '';
          return name !== '__pycache__' && !name.endsWith('.pyc');
        }
      : undefined,
  });
  return true;
}

export function scanStagedPackage(pkgDir) {
  const symlinks = [];
  const electronNames = [];
  const electronImports = [];

  function walk(dir) {
    for (const entry of readdirSync(dir)) {
      const abs = join(dir, entry);
      const rel = relative(pkgDir, abs);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        symlinks.push(rel);
        continue;
      }
      if (entry.toLowerCase().includes('electron')) {
        electronNames.push(rel);
      }
      if (st.isDirectory()) {
        walk(abs);
      } else if (st.isFile()) {
        const content = readFileSync(abs, 'utf8');
        if (hasElectronImportOrRequire(content)) {
          electronImports.push(rel);
        }
      }
    }
  }

  walk(pkgDir);
  return { symlinks, electronNames, electronImports };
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

// Assets that MUST be present in the staged package (fail closed if missing).
const REQUIRED_STAGED_FILES = [
  'integrations/hosts/antigravity/mlstack/plugin.json',
  'python/mlstack_log.py',
  'python/mlstack_callbacks.py',
  'python/tensorboard_helper.py',
  'python/dataset_inspect.py',
  'python/mlflow_helper.py',
  'python/trackio_helper.py',
  'node_modules/@mlstack/engine/python/mlstack_log.py',
];

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function packCli(options) {
  const { outDir: rawOutDir, version: versionOverride = null, repoRoot: rawRepoRoot = REPO_ROOT } = options ?? {};
  if (!rawOutDir || typeof rawOutDir !== 'string' || !rawOutDir.trim() || /[\0\r\n]/.test(rawOutDir)) {
    throw new Error('--out-dir is required and must be a valid directory path (refusing to write into repo root)');
  }

  const outDir = resolve(rawOutDir);
  assertNoSymlinkPathComponents(outDir, '--out-dir');
  const repoRoot = resolve(rawRepoRoot);
  const realRepoRoot = realpathSync(repoRoot);
  if (
    outDir === repoRoot ||
    outDir.startsWith(repoRoot + '/') ||
    outDir === realRepoRoot ||
    outDir.startsWith(realRepoRoot + '/')
  ) {
    throw new Error(`--out-dir must be outside the repository root (got ${outDir})`);
  }

  // Read root package.json for base metadata (validating no symlink).
  const rootPkgPath = join(repoRoot, 'package.json');
  assertNoSourceSymlinks(rootPkgPath, repoRoot);
  const rootPkg = readJson(rootPkgPath);
  const version = versionOverride ?? rootPkg.version;
  if (!version || typeof version !== 'string' || !STRICT_SEMVER_RE.test(version)) {
    throw new Error(`Invalid --version (must be strict SemVer): ${version}`);
  }

  // Verify dist/ and required bin entries exist without symlinked ancestors.
  const distDir = join(repoRoot, 'dist');
  const distStat = checkSourceAncestors(distDir, repoRoot, { allowMissing: true });
  if (!distStat || !distStat.isDirectory()) {
    throw new Error('dist/ is missing built bin entries (cli.js, mlctl.js, mlstackd.js). Run `tsc` first.');
  }
  for (const requiredBin of ['cli.js', 'mlctl.js', 'mlstackd.js']) {
    const binStat = checkSourceAncestors(join(distDir, requiredBin), repoRoot, { allowMissing: true });
    if (!binStat || !binStat.isFile()) {
      throw new Error('dist/ is missing built bin entries (cli.js, mlctl.js, mlstackd.js). Run `tsc` first.');
    }
  }

  mkdirSync(outDir, { recursive: true });

  // Fail closed early if any output target already exists as a symlink or directory.
  const tarballName = `mlstack-${version}.tgz`;
  const tarballPath = join(outDir, tarballName);
  const shaPath = join(outDir, `${tarballName}.sha256`);
  const manifestPath = join(outDir, `mlstack-${version}.manifest.json`);
  assertNotSymlinkTarget(tarballPath, 'tarball');
  assertNotSymlinkTarget(shaPath, 'sha256 sidecar');
  assertNotSymlinkTarget(manifestPath, 'manifest');

  // Stage into a unique owned temporary directory under tmpdir() (never inside outDir).
  const stageDir = mkdtempSync(join(tmpdir(), 'mlstack-pack-stage-'));
  const pkgDir = join(stageDir, 'package');
  const packOutDir = join(stageDir, 'pack-out');
  mkdirSync(pkgDir, { recursive: true });
  mkdirSync(packOutDir, { recursive: true });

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
        'integrations/',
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
      if (checkSourceAncestors(src, repoRoot, { allowMissing: true })) {
        copyFileStrict(src, join(pkgDir, 'dist', entry), repoRoot);
        manifest.files.push(`dist/${entry}`);
      }
    }
    // Also copy .js.map files for the entry points.
    for (const entry of ['cli.js.map', 'mlctl.js.map', 'mlstackd.js.map', 'demo.js.map']) {
      const src = join(distDir, entry);
      if (checkSourceAncestors(src, repoRoot, { allowMissing: true })) {
        copyFileStrict(src, join(pkgDir, 'dist', entry), repoRoot);
      }
    }
    for (const subdir of distSubdirs) {
      const src = join(distDir, subdir);
      if (checkSourceAncestors(src, repoRoot, { allowMissing: true })) {
        copyDirStrict(src, join(pkgDir, 'dist', subdir), { baseRoot: repoRoot });
        manifest.files.push(`dist/${subdir}/`);
      }
    }

    // 3. Copy root-level runtime directories and host integration templates.
    for (const dir of ROOT_DIRS) {
      const src = join(repoRoot, dir);
      if (checkSourceAncestors(src, repoRoot, { allowMissing: true })) {
        copyDirStrict(src, join(pkgDir, dir), { excludePycache: dir === 'python', baseRoot: repoRoot });
        manifest.files.push(`${dir}/`);
      } else {
        manifest.warnings.push(`Root directory ${dir}/ not found; skipping`);
      }
    }

    const hostsSrc = join(repoRoot, 'integrations', 'hosts');
    if (!checkSourceAncestors(hostsSrc, repoRoot, { allowMissing: true })) {
      throw new Error(`Required host integration templates missing at ${hostsSrc}`);
    }
    copyDirStrict(hostsSrc, join(pkgDir, 'integrations', 'hosts'), { baseRoot: repoRoot });
    manifest.files.push('integrations/hosts/');

    // 4. Copy root-level files.
    for (const file of ROOT_FILES) {
      const src = join(repoRoot, file);
      if (checkSourceAncestors(src, repoRoot, { allowMissing: true })) {
        copyFileStrict(src, join(pkgDir, file), repoRoot);
        manifest.files.push(file);
      } else {
        manifest.warnings.push(`Root file ${file} not found; skipping`);
      }
    }

    // 5. Copy Workbench static frontend if built.
    const workbenchWebSrc = join(repoRoot, 'apps/workbench/dist/web');
    if (checkSourceAncestors(workbenchWebSrc, repoRoot, { allowMissing: true })) {
      copyDirStrict(workbenchWebSrc, join(pkgDir, 'apps/workbench/dist/web'), { baseRoot: repoRoot });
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
      if (!checkSourceAncestors(wpPkgPath, repoRoot, { allowMissing: true })) {
        throw new Error(`Workspace package ${wp.name} missing package.json at ${wpPkgPath}`);
      }
      assertNoSourceSymlinks(wpPkgPath, repoRoot);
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
      const included = [];
      for (const inc of wp.includes) {
        const incSrc = join(srcDir, inc);
        if (checkSourceAncestors(incSrc, repoRoot, { allowMissing: true })) {
          const incDest = join(destDir, inc);
          copyDirStrict(incSrc, incDest, { excludePycache: inc === 'python', baseRoot: repoRoot });
          // Remove test directories from the bundled package.
          const testDir = join(incDest, 'test');
          if (existsSync(testDir)) {
            rmSync(testDir, { recursive: true, force: true });
          }
          included.push(inc);
        } else {
          manifest.warnings.push(`${wp.name}: ${inc}/ not found; skipping`);
        }
      }
      manifest.workspace_packages.push({
        name: wp.name,
        version,
        includes: included,
      });
      manifest.files.push(`node_modules/${wp.name}/`);
    }

    // 7. Verify all required runtime helpers and host integration assets are staged.
    const missingRequired = REQUIRED_STAGED_FILES.filter(rel => !existsSync(join(pkgDir, rel)));
    if (missingRequired.length > 0) {
      throw new Error(`Staged package is missing required runtime files:\n${missingRequired.join('\n')}`);
    }

    // 8. Scan staged package for symlinks, electron filenames, and electron imports/requires.
    const scan = scanStagedPackage(pkgDir);
    if (scan.symlinks.length > 0) {
      throw new Error(`Staged package contains symlinks (must be real files):\n${scan.symlinks.join('\n')}`);
    }
    if (scan.electronNames.length > 0) {
      throw new Error(`Staged package contains electron artifacts (must be zero):\n${scan.electronNames.join('\n')}`);
    }
    if (scan.electronImports.length > 0) {
      throw new Error(`Staged package contains electron imports/requires (must be zero):\n${scan.electronImports.join('\n')}`);
    }

    // 9. Create the tarball using npm pack inside the owned staging directory.
    execFileSync('npm', ['pack', '--pack-destination', packOutDir], {
      cwd: pkgDir,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // npm pack names the tarball <name>-<version>.tgz
    const packedName = `${rootPkg.name}-${version}.tgz`;
    const packedPath = join(packOutDir, packedName);
    if (!existsSync(packedPath)) {
      throw new Error(`npm pack did not produce expected tarball at ${packedPath}`);
    }

    // 10. Compute SHA-256 and atomically write tarball + sidecars (no symlink traversal/overwrite).
    const tarballBytes = readFileSync(packedPath);
    const digest = createHash('sha256').update(tarballBytes).digest('hex');

    manifest.tarball = tarballName;
    manifest.tarball_path = tarballPath;
    manifest.sha256 = digest;
    manifest.size_bytes = tarballBytes.length;

    assertNotSymlinkTarget(tarballPath, 'tarball');
    assertNotSymlinkTarget(shaPath, 'sha256 sidecar');
    assertNotSymlinkTarget(manifestPath, 'manifest');

    writeFileAtomicNoFollow(tarballPath, tarballBytes, 'tarball');
    writeFileAtomicNoFollow(shaPath, `${digest}  ${tarballName}\n`, 'sha256 sidecar');
    writeFileAtomicNoFollow(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'manifest');

    return {
      ok: true,
      tarball: tarballPath,
      version,
      sha256: digest,
      size_bytes: manifest.size_bytes,
      manifest: manifestPath,
      workspace_packages: manifest.workspace_packages.map(p => p.name),
      skipped: manifest.skipped,
      warnings: manifest.warnings,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  const result = await packCli({
    outDir: args.outDir,
    version: args.version,
    repoRoot: REPO_ROOT,
  });
  process.stdout.write(JSON.stringify(result) + '\n');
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
    process.stderr.write(`pack-cli: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
