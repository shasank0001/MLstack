import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  assertNoSecretPathSegments,
  assertSafeProjectPath,
  isForbiddenSecretSegment,
  type Study,
} from '@mlstack/engine';

function isSecretRelativePath(relPath: string): boolean {
  return relPath.replace(/\\/g, '/').split('/').some(seg => isForbiddenSecretSegment(seg));
}
import { sanitizePublicLogText } from '../log-sanitize.js';

export type WorkspaceFileTier = 'mutable' | 'immutable' | 'other';
export type WorkspaceFileScope = 'mutable' | 'immutable' | 'all';

export interface ScopedWorkspaceFileEntry {
  path: string;
  size_bytes: number;
  tier: WorkspaceFileTier;
}

const SKIP_DIRS = new Set(['.git', '.mlstack', 'node_modules', '.venv', '__pycache__', '.pytest_cache']);

function pathMatchesTier(relPath: string, patterns: readonly string[]): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const pattern of patterns) {
    const clean = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    if (normalized === clean || normalized.startsWith(`${clean}/`)) return true;
  }
  return false;
}

function classifyTier(relPath: string, study: Study | null): WorkspaceFileTier {
  if (!study?.config) return 'other';
  if (pathMatchesTier(relPath, study.config.immutable_paths)) return 'immutable';
  if (pathMatchesTier(relPath, study.config.mutable_paths)) return 'mutable';
  return 'other';
}

/**
 * Strictly read-only, scoped workspace file listing.
 * Rejects path escapes, symlinks, `.git/`, `.mlstack/`, and secret files (`.env`, private keys, etc.).
 */
export function listScopedWorkspaceFiles(
  projectRoot: string,
  options: {
    study?: Study | null;
    scope?: WorkspaceFileScope;
    subdir?: string;
    limit?: number;
  } = {},
): {
  scope: WorkspaceFileScope;
  subdir: string | null;
  total_listed: number;
  truncated: boolean;
  files: ScopedWorkspaceFileEntry[];
} {
  const realRoot = realpathSync(resolve(projectRoot));
  const study = options.study ?? null;
  const defaultScope: WorkspaceFileScope =
    study?.mode === 'autonomous' && study.config ? 'mutable' : 'all';
  const scope: WorkspaceFileScope = options.scope ?? defaultScope;
  const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));

  let startDir = realRoot;
  let cleanSubdir: string | null = null;
  if (options.subdir && options.subdir.trim()) {
    const checked = assertSafeProjectPath(realRoot, options.subdir.trim(), {
      label: 'Workspace subdirectory',
      requireExisting: true,
    });
    const st = lstatSync(checked.abs);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Workspace subdirectory must be a regular non-symlink directory: ${options.subdir}`);
    }
    startDir = checked.abs;
    cleanSubdir = checked.rel;
  }

  const files: ScopedWorkspaceFileEntry[] = [];
  let truncated = false;

  const walk = (dir: string, depth: number): void => {
    if (truncated || depth > 12) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (truncated) return;
      if (SKIP_DIRS.has(name)) continue;
      const abs = join(dir, name);
      const rel = relative(realRoot, abs).split(sep).join('/');
      if (!rel || rel.startsWith('..') || isSecretRelativePath(rel)) continue;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(abs, depth + 1);
        continue;
      }
      if (!st.isFile()) continue;
      const tier = classifyTier(rel, study);
      if (scope !== 'all' && tier !== scope) continue;
      if (files.length >= limit) {
        truncated = true;
        return;
      }
      files.push({
        path: rel,
        size_bytes: st.size,
        tier,
      });
    }
  };

  walk(startDir, 0);
  return {
    scope,
    subdir: cleanSubdir,
    total_listed: files.length,
    truncated,
    files,
  };
}

/**
 * Strictly read-only, sanitized workspace diff scoped to safe non-secret paths
 * (or the study's `mutable_paths` when an autonomous `study` is supplied).
 */
export function diffScopedWorkspace(
  projectRoot: string,
  options: {
    study?: Study | null;
    path?: string;
    maxBytes?: number;
  } = {},
): {
  scoped_paths: string[];
  patch: string;
  patch_bytes: number;
  patch_truncated: boolean;
  untrusted_output: true;
} {
  const realRoot = realpathSync(resolve(projectRoot));
  const study = options.study ?? null;
  const maxBytes = Math.max(1024, Math.min(256 * 1024, Math.floor(options.maxBytes ?? 64 * 1024)));

  let scopedPaths: string[] = [];
  if (options.path && options.path.trim()) {
    const checked = assertSafeProjectPath(realRoot, options.path.trim(), {
      label: 'Diff path',
      requireExisting: false,
    });
    assertNoSecretPathSegments(checked.rel, 'Diff path');
    if (
      study?.mode === 'autonomous' &&
      study.config &&
      !pathMatchesTier(checked.rel, study.config.mutable_paths)
    ) {
      throw new Error(`Requested diff path is outside study mutable_paths: ${checked.rel}`);
    }
    scopedPaths = [checked.rel];
  } else if (study?.mode === 'autonomous' && study.config) {
    scopedPaths = study.config.mutable_paths.filter(p => !isSecretRelativePath(p));
  }

  // Verify this is a git work tree before invoking git diff.
  let isRepo = false;
  try {
    isRepo =
      execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: realRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim() === 'true';
  } catch {
    isRepo = false;
  }
  if (!isRepo) {
    throw new Error('Project root is not a Git repository; workspace diff requires Git.');
  }

  // Filter out non-existent paths when git diff is given explicit pathspecs only if needed;
  // git diff accepts pathspecs cleanly even for deleted files, so we exclude .mlstack and secret patterns.
  const gitArgs = ['diff', '--no-ext-diff', 'HEAD', '--'];
  if (scopedPaths.length > 0) {
    gitArgs.push(...scopedPaths);
  } else {
    gitArgs.push(
      '.',
      ':(exclude).mlstack',
      ':(exclude).env',
      ':(exclude)*.env',
      ':(exclude).env.*',
      ':(exclude)*.pem',
      ':(exclude)*.key',
    );
  }

  let rawDiff = '';
  try {
    rawDiff = execFileSync('git', gitArgs, {
      cwd: realRoot,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    // Fallback when repo has no HEAD commit yet (unborn branch).
    if (!existsSync(join(realRoot, '.git'))) {
      throw error;
    }
    rawDiff = execFileSync(
      'git',
      gitArgs.filter(a => a !== 'HEAD'),
      {
        cwd: realRoot,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  }

  const sanitized = sanitizePublicLogText(rawDiff);
  const fullBytes = Buffer.byteLength(sanitized, 'utf8');
  let patch = sanitized;
  let truncated = false;
  if (fullBytes > maxBytes) {
    truncated = true;
    patch = `${Buffer.from(sanitized, 'utf8').subarray(0, maxBytes).toString('utf8')}\n... [truncated]`;
  }

  return {
    scoped_paths: scopedPaths,
    patch,
    patch_bytes: fullBytes,
    patch_truncated: truncated,
    untrusted_output: true,
  };
}
