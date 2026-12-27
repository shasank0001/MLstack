import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Provenance, RunSpec } from '@mlstack/contracts';
import { assertNoSecretPathSegments, isForbiddenSecretSegment } from './path-safety.js';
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

const EXPLICIT_SECRET_CMD_SEGMENT_RE =
  /(?:^\.env(?:\.|$)|^\.npmrc$|^\.netrc$|^\.pypirc$|^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$|\.(?:pem|key|p12|pfx|jks|keystore)$)/i;

function collectCommandProjectFiles(root: string, command: string[] | undefined, into: Set<string>, explicit: boolean): void {
  if (!command) return;
  for (const arg of command) {
    const eqIdx = arg.startsWith('-') ? arg.indexOf('=') : -1;
    const token = eqIdx > 1 ? arg.slice(eqIdx + 1) : arg;
    if (!token || token.startsWith('-')) continue;
    const path = resolve(root, token);
    const local = relative(root, path);
    if (!local || local === '..' || local.startsWith('..' + sep)) continue;
    const normLocal = local.replace(/\\/g, '/');
    const parts = normLocal.split('/');
    // Always enforce private-state and secret-file rejection regardless of explicit source_files.
    if (parts[0] === '.mlstack') throw new Error('Command sources cannot reference private state');
    if (parts.some(p => p === '.ssh' || p === '.aws' || EXPLICIT_SECRET_CMD_SEGMENT_RE.test(p))) {
      assertNoSecretPathSegments(normLocal, 'Command');
    }
    const existsAsFile = existsSync(path) && statSync(path).isFile();
    if (existsAsFile) {
      assertNoSecretPathSegments(normLocal, 'Command');
    }
    // A model-supplied source list cannot leave out a directly named script or config.
    const source = sourceExtensions.has(extname(token));
    if (explicit && !source) continue;
    if (!source && parts.some(part => ignored.has(part))) continue;
    if (!existsAsFile) continue;
    into.add(local);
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

export function sourceSnapshot(
  root: string,
  spec: RunSpec,
  approvedBeforeTraining?: readonly string[],
  allowedOutputPaths?: readonly string[],
) {
  const fileSet = new Set<string>();
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (ignored.has(entry.name) || entry.isSymbolicLink() || isForbiddenSecretSegment(entry.name)) continue;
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
  }
  collectCommandProjectFiles(root, spec.command, fileSet, !!spec.source_files);
  collectCommandProjectFiles(root, spec.eval_command, fileSet, !!spec.source_files);
  collectCommandProjectFiles(root, spec.startup_check?.command, fileSet, !!spec.source_files);
  // Training can create a declared data output passed to train or eval argv. Keep every
  // pre-existing input/script/config bound via `approved`, and only ignore newly generated
  // data outputs under outputs/, results/, declared metrics/artifacts, or allowed_output_paths.
  if (approvedBeforeTraining) {
    const approved = new Set(approvedBeforeTraining);
    const declaredOutputs = new Set<string>();
    if (spec.metrics_file) declaredOutputs.add(relative(root, resolve(root, spec.metrics_file)));
    for (const artifact of spec.artifacts ?? []) declaredOutputs.add(relative(root, resolve(root, artifact)));
    const allowedPrefixes = (allowedOutputPaths ?? [])
      .map(p => relative(root, resolve(root, p)).replace(/\\/g, '/').replace(/\/+$/, ''))
      .filter(p => p && p !== '.' && !p.startsWith('..'));
    for (const path of fileSet) {
      if (approved.has(path) || !/\.(json|jsonl|csv|txt|bin|pt|npy)$/i.test(path)) continue;
      const normPath = path.replace(/\\/g, '/');
      const underAllowed = allowedPrefixes.some(prefix => normPath === prefix || normPath.startsWith(`${prefix}/`));
      if (normPath.startsWith('outputs/') || normPath.startsWith('results/') || declaredOutputs.has(path) || underAllowed) {
        fileSet.delete(path);
      }
    }
  }
  const files = [...fileSet].sort();
  return { files, source_digest: digestSourceFiles(root, files) };
}

export function digestSourceFiles(root: string, files: string[]): string {
  const hash = createHash('sha256');
  let size = 0;
  for (const file of files) {
    const path = projectPath(root, file);
    const info = statSync(path);
    if (!info.isFile() || path !== resolve(root, file) || /[\p{Cc}\p{Cf}]/u.test(file) || file.normalize('NFKC') !== file) {
      throw new Error('Source paths must identify unambiguous regular files without symlinks');
    }
    assertNoSecretPathSegments(file.replace(/\\/g, '/'), 'Source');
    size += info.size;
    if (size > 32 * 1024 * 1024) throw new Error('Source snapshot exceeds 32 MiB: narrow source_files');
    hash.update(file).update('\0').update(readFileSync(path)).update('\0');
  }
  return hash.digest('hex');
}

export function provenance(root: string, spec: RunSpec): Provenance {
  const snapshot = sourceSnapshot(root, spec);
  let git_commit: string | null = null; let git_dirty: boolean | null = null;
  try {
    git_commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
    git_dirty = !!execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
  } catch { /* Non-Git repositories remain supported. */ }
  return { ...snapshot, git_commit, git_dirty, platform: process.platform, captured_at: new Date().toISOString() };
}

export function executionDigest(spec: RunSpec, source: Pick<Provenance, 'source_digest'>): string {
  return createHash('sha256').update(JSON.stringify(spec)).update(source.source_digest).digest('hex');
}
