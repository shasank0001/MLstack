import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DiffStats } from '@mlstack/contracts';
import type { Store } from './store.js';
import { runDirectory } from './core.js';
import type { Run } from './types.js';

const GENERATED_PATTERNS = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)uv\.lock$/,
  /(^|\/)poetry\.lock$/,
  /\.min\.(js|css)$/,
  /\.pyc$/,
  /(^|\/)__pycache__\//,
  /(^|\/)dist\//,
  /\.egg-info\//,
];

function git(cwd: string, args: string[], timeout = 15000): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function isGitRepo(root: string): boolean {
  try {
    return git(root, ['rev-parse', '--is-inside-work-tree'], 3000).trim() === 'true';
  } catch {
    return false;
  }
}

export function gitHead(root: string): string {
  return git(root, ['rev-parse', 'HEAD'], 3000).trim();
}

export function gitRefExists(root: string, ref: string): boolean {
  try {
    git(root, ['rev-parse', '--verify', '--quiet', ref], 3000);
    return true;
  } catch {
    return false;
  }
}

export interface GitStatusEntry {
  status: string;
  path: string;
  oldPath?: string;
}

/**
 * Parse `git status --porcelain=v1 -z -uall` safely using NUL-delimited records.
 * Avoids C-quoting ambiguity and preserves both destination and source paths on renames/copies.
 */
export function gitStatusEntries(cwd: string, ignoreMlstack = true): GitStatusEntry[] {
  const raw = git(cwd, ['status', '--porcelain=v1', '-z', '-uall'], 5000);
  const tokens = raw.split('\0');
  const entries: GitStatusEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token || token.length < 4) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    const isRenameOrCopy = status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C';
    let oldPath: string | undefined;
    if (isRenameOrCopy && i + 1 < tokens.length) {
      oldPath = tokens[++i];
    }
    if (ignoreMlstack && (filePath === '.mlstack' || filePath.startsWith('.mlstack/'))) continue;
    entries.push(oldPath !== undefined ? { status, path: filePath, oldPath } : { status, path: filePath });
  }
  return entries;
}

/**
 * List `.gitignore`-matched untracked files inside a worktree (`status === '!!'`).
 * Prevents planted ignored artifacts (e.g. `__pycache__/*.pyc`, `.env`) from bypassing worktree locks.
 */
export function gitIgnoredEntries(cwd: string, ignoreMlstack = true): string[] {
  const raw = git(cwd, ['status', '--porcelain=v1', '-z', '--ignored=matching', '-uall'], 5000);
  const tokens = raw.split('\0');
  const ignored: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token || token.length < 4) continue;
    const status = token.slice(0, 2);
    const filePath = token.slice(3);
    const isRenameOrCopy = status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C';
    if (isRenameOrCopy && i + 1 < tokens.length) {
      i++;
      continue;
    }
    if (status !== '!!') continue;
    const clean = filePath.endsWith('/') ? filePath.slice(0, -1) : filePath;
    if (ignoreMlstack && (clean === '.mlstack' || clean.startsWith('.mlstack/'))) continue;
    ignored.push(clean);
  }
  return ignored;
}

export function assertCleanGitRepo(root: string): void {
  if (!isGitRepo(root)) {
    throw new Error('Autonomous study mode and git worktrees require a Git repository');
  }
  const dirty = gitStatusEntries(root, true);
  if (dirty.length > 0) {
    const sample = dirty.slice(0, 5).map(e => `${e.status.trim()} ${e.path}`).join(', ');
    throw new Error(`Git repository must be clean before creating study base ref (${dirty.length} dirty entries: ${sample})`);
  }
}

export function studyBaseRefName(studyId: string): string {
  return `mlstack/study-${studyId}-base`;
}

/** Create immutable study base branch `mlstack/study-<id>-base` after verifying repo cleanliness. */
export function createStudyBaseRef(root: string, studyId: string, fromCommit?: string | null): string {
  assertCleanGitRepo(root);
  const ref = studyBaseRefName(studyId);
  const target = fromCommit && gitRefExists(root, fromCommit) ? fromCommit : gitHead(root);
  if (gitRefExists(root, ref)) {
    throw new Error(`Study base ref already exists: ${ref}`);
  }
  git(root, ['branch', ref, target]);
  return ref;
}

export function validateRelativeWorktreePath(relPath: string): string {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath) || relPath.includes('\\')) {
    throw new Error(`Invalid relative worktree path: ${relPath}`);
  }
  const parts = relPath.split('/');
  if (parts.some(p => !p || p === '.' || p === '..') || parts[0] === '.mlstack' || parts[0] === '.git') {
    throw new Error(`Unsafe worktree path: ${relPath}`);
  }
  return relPath;
}

export function worktreeDirectory(store: Store, runId: string): string {
  return join(store.state, 'worktrees', runId);
}

export function runOutputDirectories(store: Store, runId: string): { outputsDir: string; checkpointsDir: string } {
  const base = runDirectory(store, runId);
  const outputsDir = join(base, 'outputs');
  const checkpointsDir = join(base, 'checkpoints');
  mkdirSync(outputsDir, { recursive: true, mode: 0o700 });
  mkdirSync(checkpointsDir, { recursive: true, mode: 0o700 });
  return { outputsDir, checkpointsDir };
}

export interface CreateWorktreeOptions {
  baseRef: string;
  symlinkCaches?: Record<string, string>;
}

/** Resolve a study `symlink_caches` host source relative to `projectRoot` when not absolute. */
export function resolveSymlinkCacheSource(projectRoot: string, hostSource: string): string {
  return isAbsolute(hostSource) ? hostSource : resolve(projectRoot, hostSource);
}

/**
 * Link declared `symlink_caches` into `wtPath` while rejecting escaping targets or collisions.
 * Relative host sources resolve against `projectRoot` so daemon `process.cwd()` never matters.
 */
export function linkSymlinkCaches(
  projectRoot: string,
  wtPath: string,
  symlinkCaches?: Record<string, string>,
): Record<string, string> {
  const symlinks: Record<string, string> = {};
  if (!symlinkCaches) return symlinks;
  for (const [relTarget, hostSource] of Object.entries(symlinkCaches)) {
    const cleanRel = validateRelativeWorktreePath(relTarget);
    const resolvedSource = resolveSymlinkCacheSource(projectRoot, hostSource);
    if (!hostSource || !existsSync(resolvedSource)) {
      throw new Error(`Symlink cache source does not exist: ${hostSource}`);
    }
    const realSource = realpathSync(resolvedSource);
    const dest = resolve(wtPath, cleanRel);
    const relCheck = relative(wtPath, dest);
    if (relCheck.startsWith(`..${sep}`) || isAbsolute(relCheck)) {
      throw new Error(`Symlink target escapes worktree: ${cleanRel}`);
    }
    if (existsSync(dest) || lstatSyncSafe(dest) !== null) {
      throw new Error(`Symlink target already exists in worktree: ${cleanRel}`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(realSource, dest);
    symlinks[cleanRel] = realSource;
  }
  return symlinks;
}

/** Create an isolated git worktree at `.mlstack/worktrees/<RUN_ID>` on branch `mlstack/run-<RUN_ID>`. */
export function createRunWorktree(store: Store, run: Run, options: CreateWorktreeOptions): {
  worktreePath: string;
  branch: string;
  outputsDir: string;
  checkpointsDir: string;
  symlinks: Record<string, string>;
} {
  if (!isGitRepo(store.root)) {
    throw new Error('Git repository required for worktree isolation');
  }
  if (!gitRefExists(store.root, options.baseRef)) {
    throw new Error(`Base ref does not exist: ${options.baseRef}`);
  }
  const worktreeRoot = join(store.state, 'worktrees');
  mkdirSync(worktreeRoot, { recursive: true, mode: 0o700 });
  const wtPath = worktreeDirectory(store, run.id);
  const branch = `mlstack/run-${run.id}`;

  if (existsSync(wtPath)) {
    throw new Error(`Worktree path already exists: ${wtPath}`);
  }
  if (gitRefExists(store.root, branch)) {
    throw new Error(`Worktree branch already exists: ${branch}`);
  }

  git(store.root, ['worktree', 'add', '-b', branch, wtPath, options.baseRef]);

  try {
    const symlinks = linkSymlinkCaches(store.root, wtPath, options.symlinkCaches);

    const { outputsDir, checkpointsDir } = runOutputDirectories(store, run.id);
    return { worktreePath: wtPath, branch, outputsDir, checkpointsDir, symlinks };
  } catch (error) {
    removeRunWorktree(store.root, wtPath, branch);
    throw error;
  }
}

function lstatSyncSafe(path: string) {
  try { return lstatSync(path); } catch { return null; }
}

export function removeRunWorktree(root: string, worktreePath: string, branch?: string | null): void {
  if (existsSync(worktreePath)) {
    try { git(root, ['worktree', 'remove', '--force', worktreePath]); } catch { /* Best-effort worktree cleanup. */ }
  }
  if (branch && gitRefExists(root, branch)) {
    try { git(root, ['branch', '-D', branch]); } catch { /* Best-effort branch cleanup. */ }
  }
}

export function parseNumstat(numstat: string): { lines_added: number; lines_removed: number; files_changed: number } {
  let lines_added = 0;
  let lines_removed = 0;
  let files_changed = 0;
  for (const line of numstat.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const file = parts[2]!;
    if (GENERATED_PATTERNS.some(re => re.test(file))) continue;
    const added = parts[0] === '-' ? 0 : Number(parts[0]);
    const removed = parts[1] === '-' ? 0 : Number(parts[1]);
    if (Number.isFinite(added)) lines_added += added;
    if (Number.isFinite(removed)) lines_removed += removed;
    files_changed += 1;
  }
  return { lines_added, lines_removed, files_changed };
}

/** Archive parent-child git diff into `.mlstack/runs/<RUN_ID>/diff.patch` and compute stats. */
export function archiveRunDiff(store: Store, run: Run, parentRef: string, worktreePath: string): DiffStats {
  const dir = runDirectory(store, run.id);
  mkdirSync(dir, { recursive: true });
  const patch = git(worktreePath, ['diff', '--no-ext-diff', parentRef]);
  const patchPath = join(dir, 'diff.patch');
  writeFileSync(patchPath, patch, { mode: 0o600 });
  const numstat = git(worktreePath, ['diff', '--numstat', '--no-ext-diff', parentRef]);
  const stats = parseNumstat(numstat);
  return { ...stats, patch_path: relative(store.root, patchPath) };
}

/**
 * Compute lines_added / lines_removed between parentRef and headRef restricted to mutablePaths,
 * ignoring whitespace (-w) and generated files. Used as a tie-breaker in `mlctl compare`.
 */
export function computeMutableDiffStats(
  repoRoot: string,
  parentRef: string,
  headRef: string,
  mutablePaths?: string[] | null,
): { lines_added: number; lines_removed: number; files_changed: number } | null {
  if (!isGitRepo(repoRoot) || !gitRefExists(repoRoot, parentRef) || !gitRefExists(repoRoot, headRef)) {
    return null;
  }
  const args = ['diff', '--numstat', '-w', '--no-ext-diff', parentRef, headRef];
  if (mutablePaths && mutablePaths.length > 0) {
    args.push('--', ...mutablePaths);
  }
  const numstat = git(repoRoot, args);
  return parseNumstat(numstat);
}

/** Commit worktree changes on the run's branch so child worktrees can branch cleanly from this run. */
export function commitWorktreeSnapshot(worktreePath: string, runId: string, modifiedFiles?: string[]): string | null {
  const entries = gitStatusEntries(worktreePath, true);
  if (entries.length === 0) return gitHead(worktreePath);
  if (modifiedFiles) {
    if (modifiedFiles.length === 0) return gitHead(worktreePath);
    git(worktreePath, ['add', '-A', '--', ...modifiedFiles]);
  } else {
    git(worktreePath, ['add', '-u']);
  }
  const staged = git(worktreePath, ['diff', '--cached', '--name-only']).trim();
  if (!staged) return gitHead(worktreePath);
  git(worktreePath, [
    '-c', 'user.name=MLStack',
    '-c', 'user.email=mlstack@local',
    'commit', '-m', `mlstack: snapshot ${runId}`,
  ]);
  return gitHead(worktreePath);
}
