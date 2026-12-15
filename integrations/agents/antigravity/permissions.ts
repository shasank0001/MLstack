import { isAbsolute, relative, resolve, sep } from 'node:path';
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

function extractTargetPaths(params: AcpPermissionRequestParams): string[] {
  const paths = new Set<string>();
  const tc = params.toolCall;
  if (!tc) return [];
  for (const loc of tc.locations ?? []) {
    if (typeof loc.path === 'string' && loc.path.trim()) paths.add(loc.path.trim());
  }
  const raw = tc.rawInput ?? {};
  for (const key of ['path', 'file', 'filePath', 'target_file', 'TargetFile']) {
    const val = raw[key];
    if (typeof val === 'string' && val.trim()) paths.add(val.trim());
  }
  return [...paths];
}

function classifyToolAction(params: AcpPermissionRequestParams): 'read' | 'write' | 'execute' {
  const kind = (params.toolCall?.kind ?? '').toLowerCase();
  const title = (params.toolCall?.title ?? '').toLowerCase();
  if (kind === 'read' || kind === 'search' || kind === 'fetch' || /^read\b|^search\b|^list\b/.test(title)) {
    return 'read';
  }
  if (kind === 'execute' || kind === 'terminal' || kind === 'command' || /bash|shell|exec|terminal|command|run_command/.test(title)) {
    return 'execute';
  }
  if (kind === 'edit' || kind === 'write' || kind === 'delete' || kind === 'move' || /edit|write|patch|delete|create/.test(title)) {
    return 'write';
  }
  // Fail closed on unknown tool kinds by treating them as execute.
  return 'execute';
}

function pickOptionId(options: AcpPermissionOption[] | undefined, allow: boolean): string | null {
  if (!Array.isArray(options) || options.length === 0) return null;
  if (allow) {
    const match =
      options.find(o => o.kind === 'allow_once') ??
      options.find(o => o.kind === 'allow_always') ??
      options.find(o => /allow|approve|accept|yes/i.test(`${o.kind ?? ''} ${o.optionId} ${o.name ?? ''}`));
    return match?.optionId ?? options[0]!.optionId;
  }
  const match =
    options.find(o => o.kind === 'reject_once') ??
    options.find(o => o.kind === 'reject_always') ??
    options.find(o => /reject|deny|cancel|no/i.test(`${o.kind ?? ''} ${o.optionId} ${o.name ?? ''}`));
  return match?.optionId ?? null;
}

/**
 * Evaluate an ACP `session/request_permission` call strictly against MLStack host permissions.
 * Fail-closed: `discuss` forbids writes/exec, `plan` permits only planning markdown writes,
 * and `act` enforces `worktreeDir` containment, `.mlstack/` protection, `immutable_paths`, and `mutable_paths`.
 */
export function evaluateAcpPermission(
  params: AcpPermissionRequestParams,
  permissions: AgentAdapterPermissions,
  worktreeDir: string,
): AcpPermissionDecision {
  const actionKind = classifyToolAction(params);
  const title = params.toolCall?.title ?? params.toolCall?.kind ?? actionKind;
  const action = `${actionKind}:${title}`;
  const realRoot = resolve(worktreeDir);
  const targetPaths = extractTargetPaths(params);

  const decide = (allowed: boolean, reason: string): AcpPermissionDecision => ({
    allowed,
    action,
    reason,
    optionId: pickOptionId(params.options, allowed),
  });

  if (actionKind === 'read') {
    for (const p of targetPaths) {
      const abs = isAbsolute(p) ? resolve(p) : resolve(realRoot, p);
      const rel = relative(realRoot, abs);
      if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
        return decide(false, `Read path escapes worktreeDir: ${p}`);
      }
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
    const abs = isAbsolute(p) ? resolve(p) : resolve(realRoot, p);
    const rel = relative(realRoot, abs).replace(/\\/g, '/');
    if (!rel || rel === '.' || rel.startsWith('../') || rel === '..' || isAbsolute(rel)) {
      return decide(false, `Write path escapes worktreeDir: ${p}`);
    }
    if (rel === '.mlstack' || rel.startsWith('.mlstack/') || rel === '.git' || rel.startsWith('.git/')) {
      return decide(false, `Direct writes to protected state directory are forbidden: ${rel}`);
    }
    if (permissions.mode === 'plan') {
      const isPlanningMd = rel === 'plan.md' || (rel.startsWith('research/') && rel.endsWith('.md'));
      if (!isPlanningMd) {
        return decide(false, `Plan mode only permits planning Markdown files (blocked: ${rel})`);
      }
      continue;
    }
    if (pathMatchesTier(rel, permissions.immutable_paths)) {
      return decide(false, `Write to immutable_paths is forbidden: ${rel}`);
    }
    if (permissions.mutable_paths.length > 0 && !pathMatchesTier(rel, permissions.mutable_paths)) {
      return decide(false, `Write outside mutable_paths is forbidden: ${rel}`);
    }
  }

  return decide(true, `Write permitted in ${permissions.mode} mode for [${targetPaths.join(', ')}]`);
}
