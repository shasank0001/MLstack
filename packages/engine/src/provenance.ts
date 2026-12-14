import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Provenance, RunSpec } from '@mlstack/contracts';
import type { Run } from './types.js';
export { validateProtocol, validateSpec } from '@mlstack/contracts';

export const ML_LAUNCHERS = new Set(['uv', 'torchrun', 'accelerate', 'conda', 'mamba', 'poetry', 'deepspeed']);

export function isPythonExecutable(executable: string): boolean {
  const exeBase = executable.split('/').at(-1) ?? '';
  return /^python(?:\d+(?:\.\d+)*)?$/.test(exeBase);
}

export function isGpuCapableLauncher(executable: string): boolean {
  const exeBase = executable.split('/').at(-1) ?? '';
  return isPythonExecutable(executable) || ML_LAUNCHERS.has(exeBase);
}

export function runWorkspaceRoot(store: { root: string; state: string }, run: Pick<Run, 'worktree_path'>): string {
  if (!run.worktree_path) return store.root;
  const resolved = resolve(store.root, run.worktree_path);
  const allowedBase = join(store.state, 'worktrees') + sep;
  if (!resolved.startsWith(allowedBase)) {
    throw new Error(`Worktree path escapes .mlstack/worktrees: ${run.worktree_path}`);
  }
  return resolved;
}

const ignored = new Set(['.mlstack', '.git', 'node_modules', 'dist', '.venv', 'venv', '__pycache__', 'results', 'outputs', 'data', 'datasets', 'checkpoints']);
const sourceExtensions = new Set(['.py', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json', '.yaml', '.yml', '.toml', '.cfg', '.ini', '.sh', '.ipynb']);

function collectCommandProjectFiles(root: string, command: string[] | undefined, into: Set<string>): void {
  if (!command) return;
  for (const token of command) {
    if (!token || token.startsWith('-')) continue;
    try {
      const resolved = projectPath(root, token);
      if (!existsSync(resolved) || !statSync(resolved).isFile()) continue;
      const rel = relative(root, resolved);
      if (!rel || rel.split(sep).some(part => ignored.has(part))) continue;
      into.add(rel);
    } catch {
      // Non-project paths (e.g. /usr/bin/node, flags, literals) are intentionally skipped.
    }
  }
}

export function projectPath(root: string, file: string): string {
  const path = resolve(root, file);
  const rel = relative(root, path);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Path must stay inside the project');
  // Resolve existing ancestors too, so symlinked output directories cannot escape the project.
  let ancestor = path;
  while (!existsSync(ancestor)) ancestor = resolve(ancestor, '..');
  const actual = realpathSync(ancestor);
  const actualRel = relative(root, actual);
  if (actualRel === '..' || actualRel.startsWith(`..${sep}`) || isAbsolute(actualRel)) throw new Error('Symlink escapes project');
  return resolve(actual, relative(ancestor, path));
}

export function provenance(root: string, spec: RunSpec): Provenance {
  const fileSet = new Set<string>();
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (ignored.has(entry.name) || entry.isSymbolicLink()) continue;
      const path = resolve(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && sourceExtensions.has(extname(path))) fileSet.add(relative(root, path));
      if (fileSet.size > 5000) throw new Error('Large repository: specify source_files in the run specification');
    }
  }
  if (spec.source_files) {
    for (const file of spec.source_files) fileSet.add(file);
  } else {
    walk(root);
    collectCommandProjectFiles(root, spec.command, fileSet);
    collectCommandProjectFiles(root, spec.eval_command, fileSet);
  }
  const files = [...fileSet].sort();
  const hash = createHash('sha256');
  let size = 0;
  for (const file of files) {
    const path = projectPath(root, file);
    size += statSync(path).size;
    if (size > 32 * 1024 * 1024) throw new Error('Source snapshot exceeds 32 MiB: narrow source_files');
    hash.update(file).update('\0').update(readFileSync(path)).update('\0');
  }
  let git_commit: string | null = null; let git_dirty: boolean | null = null;
  try {
    git_commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
    git_dirty = !!execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
  } catch { /* Non-Git repositories remain supported. */ }
  return { source_digest: hash.digest('hex'), files, git_commit, git_dirty, platform: process.platform, captured_at: new Date().toISOString() };
}

export function executionDigest(spec: RunSpec, source: Provenance): string {
  return createHash('sha256').update(JSON.stringify(spec)).update(source.source_digest).digest('hex');
}
