import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AgentAdapterPermissions } from '@mlstack/autonomy';

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AcpPermissionRequestParams {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    rawInput?: Record<string, unknown>;
    locations?: Array<{ path?: string }>;
  };
  options?: AcpPermissionOption[];
}

export interface AcpPermissionDecision {
  allowed: boolean;
  action: string;
  reason: string;
  optionId: string | null;
}

function pathMatchesTier(relPath: string, patterns: string[]): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  for (const pattern of patterns) {
    const clean = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    if (normalized === clean || normalized.startsWith(`${clean}/`)) return true;
  }
  return false;
}

const PATH_INPUT_KEYS = [
  'path',
  'Path',
  'file',
  'filePath',
  'file_path',
  'target_file',
  'TargetFile',
  'source',
  'Source',
  'destination',
  'Destination',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
  'from',
  'to',
  'paths',
  'files',
] as const;

function extractTargetPaths(params: AcpPermissionRequestParams): string[] {
  const paths = new Set<string>();
  const tc = params.toolCall;
  if (!tc) return [];
  for (const loc of tc.locations ?? []) {
    if (typeof loc.path === 'string' && loc.path.trim()) paths.add(loc.path.trim());
  }
  const raw = tc.rawInput ?? {};
  for (const key of PATH_INPUT_KEYS) {
    const val = raw[key];
    if (typeof val === 'string' && val.trim()) {
      paths.add(val.trim());
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) paths.add(item.trim());
      }
    }
  }
  return [...paths];
}

function classifyToolAction(params: AcpPermissionRequestParams): 'read' | 'write' | 'execute' {
  const kind = (params.toolCall?.kind ?? '').toLowerCase().trim();
  const title = (params.toolCall?.title ?? '').toLowerCase().trim();

  // Check explicit destructive / execution kinds strictly BEFORE any title regex.
  if (kind === 'execute' || kind === 'terminal' || kind === 'command' || kind === 'fetch') {
    return 'execute';
  }
  if (kind === 'edit' || kind === 'write' || kind === 'delete' || kind === 'move' || kind === 'rename') {
    return 'write';
  }
  if (kind === 'read' || kind === 'search') {
    return 'read';
  }

  // Fallback to title classification only when kind is absent/unknown, checking destructive patterns first.
  if (/bash|shell|exec|terminal|command|run_command|fetch|http|curl/.test(title)) {
    return 'execute';
  }
  if (/edit|write|patch|delete|create|move|rename|rm\b/.test(title)) {
    return 'write';
  }
  if (/^read\b|^search\b|^list\b/.test(title)) {
    return 'read';
  }
  // Fail closed on unknown tool kinds by treating them as execute.
  return 'execute';
}

function pickOptionId(options: AcpPermissionOption[] | undefined, allow: boolean): string | null {
  if (!Array.isArray(options) || options.length === 0) return null;
  if (allow) {
    // Never grant persistent `allow_always` which could bypass per-path checks on later tool calls.
    const match =
      options.find(o => o.kind === 'allow_once') ??
      options.find(o => /^allow(_once)?$|^approve$|^accept$|^yes$/i.test(`${o.kind ?? ''}`) || /^allow(_once)?$/i.test(o.optionId));
    return match?.optionId ?? null;
  }
  const match =
    options.find(o => o.kind === 'reject_once') ??
    options.find(o => o.kind === 'reject_always') ??
    options.find(o => /reject|deny|cancel|no/i.test(`${o.kind ?? ''} ${o.optionId} ${o.name ?? ''}`));
  return match?.optionId ?? null;
}

/**
 * Resolve a target path against `realRoot` while rejecting any symlink along its segments
 * and verifying the nearest existing ancestor's `realpathSync` remains strictly inside `realRoot`.
 */
function resolveSafeCanonicalRelativePath(
  realRoot: string,
  targetPath: string,
): { ok: true; rel: string } | { ok: false; reason: string } {
  if (!targetPath || targetPath.includes('\0')) {
    return { ok: false, reason: `Invalid path: ${targetPath}` };
  }
  const lexicalAbs = isAbsolute(targetPath) ? resolve(targetPath) : resolve(realRoot, targetPath);
  const lexicalRel = relative(realRoot, lexicalAbs);
  if (lexicalRel.startsWith(`..${sep}`) || lexicalRel === '..' || isAbsolute(lexicalRel)) {
    return { ok: false, reason: `Path escapes worktreeDir: ${targetPath}` };
  }

  // Walk every segment from realRoot to lexicalAbs and reject any symlink component.
  const parts = lexicalRel ? lexicalRel.split(sep).filter(Boolean) : [];
  let cur = realRoot;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        return { ok: false, reason: `Symlink component is forbidden: ${targetPath}` };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      return { ok: false, reason: `Unable to inspect path segment: ${targetPath}` };
    }
  }

  // Verify the nearest existing ancestor inside realRoot resolves inside realRoot via realpathSync.
  if (existsSync(realRoot)) {
    let ancestor = lexicalAbs;
    while (ancestor !== realRoot && !existsSync(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    try {
      const realAncestor = realpathSync(ancestor);
      const ancRel = relative(realRoot, realAncestor);
      if (ancRel.startsWith(`..${sep}`) || ancRel === '..' || isAbsolute(ancRel)) {
        return { ok: false, reason: `Canonical path escapes worktreeDir: ${targetPath}` };
      }
    } catch {
      return { ok: false, reason: `Unable to canonicalize path: ${targetPath}` };
    }
  }

  return { ok: true, rel: lexicalRel.replace(/\\/g, '/') };
}

/**
 * Evaluate an ACP `session/request_permission` call strictly against MLStack host permissions.
 * Fail-closed: canonicalizes `worktreeDir` via `realpathSync`, rejects symlinks/escapes,
 * checks destructive tool kinds before title heuristics, enforces `immutable_paths` before `plan` rules,
 * and never grants `allow_always`.
 */
export function evaluateAcpPermission(
  params: AcpPermissionRequestParams,
  permissions: AgentAdapterPermissions,
  worktreeDir: string,
): AcpPermissionDecision {
  const actionKind = classifyToolAction(params);
  const title = params.toolCall?.title ?? params.toolCall?.kind ?? actionKind;
  const action = `${actionKind}:${title}`;
  let realRoot: string;
  try {
    realRoot = existsSync(worktreeDir) ? realpathSync(worktreeDir) : resolve(worktreeDir);
  } catch {
    realRoot = resolve(worktreeDir);
  }
  const targetPaths = extractTargetPaths(params);

  const decide = (allowed: boolean, reason: string): AcpPermissionDecision => {
    const optionId = pickOptionId(params.options, allowed);
    // If allowed was requested but no safe non-persistent allow_once option exists (when options were provided), fail closed.
    if (allowed && Array.isArray(params.options) && params.options.length > 0 && !optionId) {
      return {
        allowed: false,
        action,
        reason: 'Refusing persistent allow_always option; no safe allow_once option available',
        optionId: pickOptionId(params.options, false),
      };
    }
    return { allowed, action, reason, optionId };
  };

  if (actionKind === 'read') {
    for (const p of targetPaths) {
      const checked = resolveSafeCanonicalRelativePath(realRoot, p);
      if (!checked.ok) return decide(false, checked.reason);
    }
    return decide(true, `Read permitted in ${permissions.mode} mode`);
  }

  if (permissions.mode === 'discuss') {
    return decide(false, `Action "${action}" is forbidden in discuss (read-only) mode`);
  }

  if (actionKind === 'execute') {
    if (permissions.mode !== 'act' || !permissions.allow_execution) {
      return decide(false, `Execution is forbidden (mode=${permissions.mode}, allow_execution=${permissions.allow_execution})`);
    }
    return decide(true, 'Execution permitted in act mode with allow_execution=true');
  }

  // Write / edit action
  if (targetPaths.length === 0) {
    return decide(false, 'Write action omitted target file path; refusing fail-closed');
  }

  for (const p of targetPaths) {
    const checked = resolveSafeCanonicalRelativePath(realRoot, p);
    if (!checked.ok) return decide(false, checked.reason);
    const rel = checked.rel;
    if (!rel || rel === '.') {
      return decide(false, `Write target cannot be worktree root: ${p}`);
    }
    if (rel === '.mlstack' || rel.startsWith('.mlstack/') || rel === '.git' || rel.startsWith('.git/')) {
      return decide(false, `Direct writes to protected state directory are forbidden: ${rel}`);
    }
    // Enforce immutable_paths BEFORE plan-mode allowlists so locked files can never be modified in any mode.
    if (pathMatchesTier(rel, permissions.immutable_paths)) {
      return decide(false, `Write to immutable_paths is forbidden: ${rel}`);
    }
    if (permissions.mode === 'plan') {
      const isPlanningMd = rel === 'plan.md' || (rel.startsWith('research/') && rel.endsWith('.md'));
      if (!isPlanningMd) {
        return decide(false, `Plan mode only permits planning Markdown files (blocked: ${rel})`);
      }
      continue;
    }
    if (permissions.mutable_paths.length > 0 && !pathMatchesTier(rel, permissions.mutable_paths)) {
      return decide(false, `Write outside mutable_paths is forbidden: ${rel}`);
    }
  }

  return decide(true, `Write permitted in ${permissions.mode} mode for [${targetPaths.join(', ')}]`);
}
