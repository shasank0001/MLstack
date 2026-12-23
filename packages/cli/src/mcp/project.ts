import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { AMBIGUOUS_PATH_RE } from '@mlstack/engine';

export interface ProjectAllowlist {
  /** Explicit `--project <root>` pins configured on the MCP server (exact match required). */
  pinnedRoots: readonly string[];
  /** Client-declared MCP roots from `roots/list` (project_root must be equal to or inside one). */
  clientRoots: readonly string[];
  /** True when the MCP client advertised `capabilities.roots` (fail-closed if empty or failed). */
  enforceClientRoots?: boolean;
  /** True when the last `roots/list` RPC timed out or returned an error. */
  clientRootsFailed?: boolean;
}

export interface ResolvedExternalProject {
  projectRoot: string;
  initialized: boolean;
  gitWorktreeOf?: string;
}

function canonicalHomeDir(): string | null {
  try {
    const h = homedir();
    return h ? realpathSync(h) : null;
  } catch {
    return null;
  }
}

/**
 * Validate a candidate directory path used either as a server `--project` pin
 * or as a per-call `project_root` argument.
 */
export function validateCanonicalDirectoryRoot(raw: unknown, label = 'project_root'): string {
  if (typeof raw !== 'string' || !raw) {
    throw new Error(`${label} is required and must be an absolute directory path`);
  }
  if (raw !== raw.trim() || raw.includes('\0') || raw.includes('\\') || AMBIGUOUS_PATH_RE.test(raw) || raw !== raw.normalize('NFC')) {
    throw new Error(`${label} contains invalid or ambiguous characters`);
  }
  if (!isAbsolute(raw)) {
    throw new Error(`${label} must be an absolute path`);
  }
  const normalized = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
  if (normalized === '/') {
    throw new Error(`${label} cannot be filesystem root "/"`);
  }
  const home = canonicalHomeDir();
  if (home && normalized === home) {
    throw new Error(`${label} cannot be the user home directory`);
  }
  if (normalized.split('/').includes('.mlstack')) {
    throw new Error(`${label} cannot be inside a .mlstack directory`);
  }

  let st;
  try {
    st = lstatSync(normalized);
  } catch {
    throw new Error(`${label} does not exist: ${normalized}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink: ${normalized}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`${label} must be a directory: ${normalized}`);
  }
  const canonical = realpathSync(normalized);
  if (canonical !== normalized) {
    throw new Error(`${label} must be a canonical path without symlinked ancestors (expected ${canonical})`);
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`${label} must be owned by the current user`);
  }
  return canonical;
}

/**
 * Detect if `dir` is a git linked worktree (`.git` is a regular file with `gitdir: .../.git/worktrees/<name>`).
 * Returns the canonical main checkout path if detected, without redirecting the ledger to it.
 */
export function detectGitWorktreeMainCheckout(dir: string): string | undefined {
  const dotGit = join(dir, '.git');
  if (!existsSync(dotGit)) return undefined;
  try {
    const st = lstatSync(dotGit);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 8192) return undefined;
    const text = readFileSync(dotGit, 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (!match?.[1]) return undefined;
    const gitdir = resolve(dir, match[1].trim());
    const worktreesDir = dirname(gitdir);
    if (basename(worktreesDir) !== 'worktrees') return undefined;
    const commonGitDir = dirname(worktreesDir);
    if (basename(commonGitDir) !== '.git') return undefined;
    const mainRoot = dirname(commonGitDir);
    if (existsSync(mainRoot) && lstatSync(mainRoot).isDirectory()) {
      return realpathSync(mainRoot);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function resolveExternalProjectRoot(
  rawProjectRoot: unknown,
  allowlist: ProjectAllowlist,
  options: { allowUninitialized?: boolean } = {},
): ResolvedExternalProject {
  const projectRoot = validateCanonicalDirectoryRoot(rawProjectRoot, 'project_root');

  if (allowlist.pinnedRoots.length > 0) {
    if (!allowlist.pinnedRoots.includes(projectRoot)) {
      throw new Error(
        `MCP server is pinned to ${allowlist.pinnedRoots.join(', ')}; project_root "${projectRoot}" is not allowed`,
      );
    }
  } else if (allowlist.enforceClientRoots || allowlist.clientRoots.length > 0) {
    if (allowlist.clientRootsFailed) {
      throw new Error(
        'Failed to retrieve client-declared MCP roots; refusing project access fail-closed.',
      );
    }
    if (allowlist.clientRoots.length === 0) {
      throw new Error(
        `Client declared no valid MCP roots; project_root "${projectRoot}" is not allowed`,
      );
    }
    const withinClientRoots = allowlist.clientRoots.some(
      root => projectRoot === root || projectRoot.startsWith(`${root}${sep}`),
    );
    if (!withinClientRoots) {
      throw new Error(
        `project_root "${projectRoot}" is outside client-declared MCP roots (${allowlist.clientRoots.join(', ')})`,
      );
    }
  }

  const mlstackDir = join(projectRoot, '.mlstack');
  const ledgerPath = join(mlstackDir, 'ledger.db');

  if (existsSync(mlstackDir)) {
    const mlSt = lstatSync(mlstackDir);
    if (mlSt.isSymbolicLink() || !mlSt.isDirectory()) {
      throw new Error(`Invalid .mlstack state directory in ${projectRoot} (symlinks and non-directories are forbidden)`);
    }
  }

  if (existsSync(ledgerPath)) {
    const dbSt = lstatSync(ledgerPath);
    if (dbSt.isSymbolicLink() || !dbSt.isFile()) {
      throw new Error(`Invalid .mlstack/ledger.db in ${projectRoot} (must be a regular non-symlink file)`);
    }
    const realDb = realpathSync(ledgerPath);
    if (!realDb.startsWith(`${projectRoot}${sep}`)) {
      throw new Error(`Canonical ledger path escapes project root: ${projectRoot}`);
    }
    return { projectRoot, initialized: true };
  }

  const gitWorktreeOf = detectGitWorktreeMainCheckout(projectRoot);
  if (options.allowUninitialized) {
    return {
      projectRoot,
      initialized: false,
      ...(gitWorktreeOf ? { gitWorktreeOf } : {}),
    };
  }

  if (gitWorktreeOf) {
    throw new Error(
      `Project "${projectRoot}" is an uninitialized git worktree of "${gitWorktreeOf}". MLStack never redirects a worktree to the main checkout ledger because approval digests bind to files in the active checkout. Run \`mlctl init --json\` inside this worktree (note: ledger is lost if the worktree is deleted) or work in "${gitWorktreeOf}".`,
    );
  }
  throw new Error(
    `Project "${projectRoot}" is not initialized for MLStack (.mlstack/ledger.db not found). Run \`mlctl init --json\` in that directory first.`,
  );
}
