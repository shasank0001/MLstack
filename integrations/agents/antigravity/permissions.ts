import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentAdapterPermissions, AgentEditRequest, AgentTurnRequest } from '@mlstack/autonomy';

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
    locations?: Array<{ path?: string; uri?: string }>;
  };
  options?: AcpPermissionOption[];
}

export interface AcpPermissionDecision {
  allowed: boolean;
  action: string;
  reason: string;
  optionId: string | null;
  edit?: AgentEditRequest;
}

export interface CachedAcpToolCall {
  title?: string;
  kind?: string;
  rawInput?: Record<string, unknown>;
  locations?: Array<{ path?: string; uri?: string }>;
}

const DESTRUCTIVE_TITLE_RE = /(?:^|[:/_\s-])(bash|sh|zsh|shell|exec|terminal|command|run_command|run_shell|subprocess|python_exec|web_search|websearch|search_web|fetch|web_fetch|http|curl|wget|browse|browser|write|edit|patch|delete|rm|remove|create_file|move|rename|replace|insert|append|modify)(?:$|[:/_\s-])/;
const KNOWN_READ_TITLE_RE = /(?:^|[:/_\s-])(read|list|find|grep|glob|ls|cat|view|diff|inspect|preview|search_files|file_search|code_search)(?:$|[:/_\s-])/;

function toolKindSeverity(kind: string | undefined): number {
  const k = (kind ?? '').toLowerCase().trim();
  if (!k) return 0;
  if (k === 'read' || k === 'search') return 1;
  if (k === 'edit' || k === 'write' || k === 'delete' || k === 'move' || k === 'rename') return 2;
  // execute, terminal, command, fetch, or any unknown kind -> highest risk (fail closed)
  return 3;
}

function mergeLocations(
  prev: Array<{ path?: string; uri?: string }> | undefined,
  next: Array<{ path?: string; uri?: string }> | undefined,
  extraPaths: string[] = [],
): Array<{ path?: string; uri?: string }> | undefined {
  const seen = new Set<string>();
  const out: Array<{ path?: string; uri?: string }> = [];
  const pushLoc = (loc: { path?: string; uri?: string }) => {
    const key = `${loc.path ?? ''}\0${loc.uri ?? ''}`;
    if (key === '\0' || seen.has(key)) return;
    seen.add(key);
    out.push(loc);
  };
  for (const loc of prev ?? []) pushLoc(loc);
  for (const loc of next ?? []) pushLoc(loc);
  for (const p of extraPaths) {
    if (p) pushLoc({ path: p });
  }
  return out.length > 0 ? out : undefined;
}

function extractRawInputPaths(rawInput: Record<string, unknown> | undefined): string[] {
  if (!rawInput) return [];
  const paths = new Set<string>();
  for (const key of PATH_INPUT_KEYS) {
    if (rawInput[key] !== undefined) {
      collectPathsFromValue(rawInput[key], paths, 0);
    }
  }
  return [...paths];
}

function pickHigherRiskTitle(prev: string | undefined, next: string | undefined): string | undefined {
  if (!prev) return next;
  if (!next) return prev;
  const prevDestructive = DESTRUCTIVE_TITLE_RE.test(prev.toLowerCase());
  const nextDestructive = DESTRUCTIVE_TITLE_RE.test(next.toLowerCase());
  if (prevDestructive && !nextDestructive) return prev;
  return next;
}

/**
 * Remember ACP `tool_call` / `tool_call_update` metadata by `toolCallId` for the active session
 * so reference-only `session/request_permission` (`ToolCallUpdate(tool_call_id=...)`) payloads
 * can be evaluated accurately without ever allowing a later update to downgrade risk or drop paths.
 */
export function recordAcpToolCallMetadata(
  cache: Map<string, CachedAcpToolCall>,
  update: Record<string, unknown>,
): void {
  const callId = typeof update.toolCallId === 'string' ? update.toolCallId.trim() : '';
  if (!callId) return;
  const prev = cache.get(callId);
  const nextKind = typeof update.kind === 'string' && update.kind.trim() ? update.kind.trim() : undefined;
  const nextTitle = typeof update.title === 'string' && update.title.trim() ? update.title.trim() : undefined;
  const nextRawInput =
    update.rawInput && typeof update.rawInput === 'object' && !Array.isArray(update.rawInput)
      ? (update.rawInput as Record<string, unknown>)
      : undefined;
  const nextLocations = Array.isArray(update.locations)
    ? (update.locations.filter(l => l && typeof l === 'object') as Array<{ path?: string; uri?: string }>)
    : undefined;

  const prevSeverity = toolKindSeverity(prev?.kind);
  const nextSeverity = toolKindSeverity(nextKind);
  const mergedKind = nextKind && nextSeverity >= prevSeverity ? nextKind : (prev?.kind ?? nextKind);
  const mergedTitle = pickHigherRiskTitle(prev?.title, nextTitle);

  // Preserve any paths from previous rawInput even if a later update supplies a different rawInput.
  const prevInputPaths = prev?.rawInput && nextRawInput ? extractRawInputPaths(prev.rawInput) : [];
  const mergedLocations = mergeLocations(prev?.locations, nextLocations, prevInputPaths);
  const mergedRawInput =
    prev?.rawInput || nextRawInput ? { ...(prev?.rawInput ?? {}), ...(nextRawInput ?? {}) } : undefined;

  cache.set(callId, {
    ...(mergedTitle !== undefined ? { title: mergedTitle } : {}),
    ...(mergedKind !== undefined ? { kind: mergedKind } : {}),
    ...(mergedRawInput !== undefined ? { rawInput: mergedRawInput } : {}),
    ...(mergedLocations !== undefined ? { locations: mergedLocations } : {}),
  });
}

/**
 * Hydrate missing fields on an ACP `session/request_permission` payload from the active session's
 * previously observed `tool_call` metadata while strictly preventing kind downgrades or path loss.
 */
export function hydrateAcpPermissionParams(
  params: AcpPermissionRequestParams,
  cache: ReadonlyMap<string, CachedAcpToolCall>,
): AcpPermissionRequestParams {
  const callId = typeof params.toolCall?.toolCallId === 'string' ? params.toolCall.toolCallId.trim() : '';
  if (!callId) return params;
  const cached = cache.get(callId);
  if (!cached) return params;

  const incoming = params.toolCall!;
  const cachedSeverity = toolKindSeverity(cached.kind);
  const incomingSeverity = toolKindSeverity(incoming.kind);
  const effectiveKind =
    incoming.kind && incomingSeverity >= cachedSeverity ? incoming.kind : (cached.kind ?? incoming.kind);
  const effectiveTitle = pickHigherRiskTitle(cached.title, incoming.title);
  const cachedInputPaths = cached.rawInput && incoming.rawInput ? extractRawInputPaths(cached.rawInput) : [];
  const effectiveLocations = mergeLocations(cached.locations, incoming.locations, cachedInputPaths);
  const effectiveRawInput =
    cached.rawInput || incoming.rawInput ? { ...(cached.rawInput ?? {}), ...(incoming.rawInput ?? {}) } : undefined;

  return {
    ...params,
    toolCall: {
      ...incoming,
      ...(effectiveTitle !== undefined ? { title: effectiveTitle } : {}),
      ...(effectiveKind !== undefined ? { kind: effectiveKind } : {}),
      ...(effectiveRawInput !== undefined ? { rawInput: effectiveRawInput } : {}),
      ...(effectiveLocations !== undefined ? { locations: effectiveLocations } : {}),
    },
  };
}

/**
 * Format an ACP `tool_call` event name for audit visibility.
 * Preserves existing tool names and never masks destructive/write/network titles, while tagging
 * prose read titles (e.g. `"Reading canary.txt"` with `kind: "read"`) as `read:<title>` so
 * mediated read callbacks are audited as read tools rather than disallowed unknown tools.
 */
export function formatAcpToolCallEventName(
  rawKind: unknown,
  rawTitle: unknown,
  rawName: unknown,
): string {
  const base = String(rawTitle ?? rawName ?? rawKind ?? 'tool');
  const kind = typeof rawKind === 'string' ? rawKind.trim().toLowerCase() : '';
  if (kind !== 'read' && kind !== 'search') return base;
  const lower = base.trim().toLowerCase();
  if (!lower || DESTRUCTIVE_TITLE_RE.test(lower) || KNOWN_READ_TITLE_RE.test(lower)) {
    return base;
  }
  return `read:${base}`;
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
  'targetPath',
  'target_path',
  'AbsolutePath',
  'DirectoryPath',
  'TargetDir',
  'SearchPath',
  'SrcPath',
  'DestPath',
  'outputPath',
  'output_path',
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
  'uri',
  'fileUri',
  'file_uri',
  'dir',
  'directory',
  'cwd',
  'workingDirectory',
  'working_directory',
  'paths',
  'files',
  'edits',
] as const;

// Reject ASCII control chars, ambiguous Unicode spaces, zero-width chars, and BiDi overrides/isolates.
const AMBIGUOUS_UNICODE_PATH_RE = /[\x00-\x1F\x7F\u00A0\u061C\u2000-\u200F\u202A-\u202F\u205F\u2066-\u2069\u3000\uFEFF]/;

function normalizeCandidatePathString(raw: string): string {
  if (raw !== raw.trim()) return '\0';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('file://')) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function collectPathsFromValue(val: unknown, paths: Set<string>, depth = 0): void {
  if (depth > 3 || val === null || val === undefined) return;
  if (typeof val === 'string') {
    const norm = normalizeCandidatePathString(val);
    if (norm) paths.add(norm);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      collectPathsFromValue(item, paths, depth + 1);
    }
    return;
  }
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    for (const key of PATH_INPUT_KEYS) {
      if (obj[key] !== undefined) {
        collectPathsFromValue(obj[key], paths, depth + 1);
      }
    }
  }
}

function extractTargetPaths(params: AcpPermissionRequestParams): string[] {
  const paths = new Set<string>();
  const tc = params.toolCall;
  if (!tc) return [];
  for (const loc of tc.locations ?? []) {
    if (typeof loc.path === 'string') {
      const norm = normalizeCandidatePathString(loc.path);
      if (norm) paths.add(norm);
    }
    if (typeof loc.uri === 'string') {
      const norm = normalizeCandidatePathString(loc.uri);
      if (norm) paths.add(norm);
    }
  }
  const raw = tc.rawInput ?? {};
  for (const key of PATH_INPUT_KEYS) {
    if (raw[key] !== undefined) {
      collectPathsFromValue(raw[key], paths, 0);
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

export function pickPermissionOptionId(
  options: AcpPermissionOption[] | undefined,
  allow: boolean,
): string | null {
  if (!Array.isArray(options) || options.length === 0) return null;
  // Labels are provider prose. Never match "Allow now" as a denial or
  // downgrade a persistent option to a one-shot grant based on its ID.
  const match = allow
    ? options.find(o => o.kind === 'allow_once')
    : options.find(o => o.kind === 'reject_once') ??
      options.find(o => !o.kind && /^(reject|deny|cancel)(?:_once|_now)?$/i.test(o.optionId));
  if (!match?.optionId || options.filter(o => o.optionId === match.optionId).length !== 1) return null;
  return match.optionId;
}

/**
 * Resolve a target path against `realRoot` while rejecting ambiguous Unicode/control chars,
 * any symlink along its segments, and verifying the nearest existing ancestor's `realpathSync`
 * remains strictly inside `realRoot`.
 */
function resolveSafeCanonicalRelativePath(
  realRoot: string,
  targetPath: string,
): { ok: true; rel: string } | { ok: false; reason: string } {
  if (!targetPath || targetPath.includes('\0') || targetPath.includes('\\') ||
      targetPath.split('/').includes('..') || /^[a-z][a-z0-9+.-]*:/i.test(targetPath)) {
    return { ok: false, reason: `Invalid path: ${targetPath}` };
  }
  if (AMBIGUOUS_UNICODE_PATH_RE.test(targetPath) || targetPath !== targetPath.normalize('NFC')) {
    return { ok: false, reason: 'Path contains ambiguous Unicode or control characters' };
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
 * Fail-closed: canonicalizes `worktreeDir` via `realpathSync`, rejects ambiguous Unicode paths
 * and symlinks/escapes, checks destructive tool kinds before title heuristics, enforces
 * `immutable_paths` before `plan` rules, and never grants `allow_always`.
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
    const optionId = pickPermissionOptionId(params.options, allowed);
    // If allowed was requested but no safe non-persistent allow_once option exists (when options were provided), fail closed.
    if (allowed && Array.isArray(params.options) && params.options.length > 0 && !optionId) {
      return {
        allowed: false,
        action,
        reason: 'Refusing persistent allow_always option; no safe allow_once option available',
        optionId: pickPermissionOptionId(params.options, false),
      };
    }
    return { allowed, action, reason, optionId };
  };

  if (actionKind === 'read') {
    if (DESTRUCTIVE_TITLE_RE.test(title.toLowerCase())) {
      return decide(false, 'Tool title conflicts with a read-only action');
    }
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
    return decide(false, 'Direct ACP execution is forbidden. Submit a managed proposal through the Engine.');
  }

  // Write / edit action
  if (targetPaths.length === 0) {
    return decide(false, 'Write action omitted target file path; refusing fail-closed');
  }

  const paths = new Set<string>();
  for (const p of targetPaths) {
    const checked = resolveSafeCanonicalRelativePath(realRoot, p);
    if (!checked.ok) return decide(false, checked.reason);
    const rel = checked.rel;
    if (!rel || rel === '.') {
      return decide(false, `Write target cannot be worktree root: ${p}`);
    }
    paths.add(rel);
    if (rel.split('/').some(segment => segment === '.mlstack' || segment === '.git')) {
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

  const decision = decide(true, `Write permitted in ${permissions.mode} mode for [${targetPaths.join(', ')}]`);
  const kind = params.toolCall?.kind?.toLowerCase().trim();
  const operation = kind === 'write' || kind === 'delete' || kind === 'move' || kind === 'rename' ? kind : 'edit';
  if (decision.allowed) decision.edit = { operation, paths: [...paths] };
  return decision;
}

/** Host policy runs before any prompt and again after every asynchronous decision. */
export async function reviewToolPermission(
  params: AcpPermissionRequestParams,
  request: Pick<AgentTurnRequest, 'permissions' | 'worktreeDir' | 'signal' | 'reviewEdit'>,
  options: {
    cancelled?: () => boolean;
    requireOption?: boolean;
    restrict?: (params: AcpPermissionRequestParams, decision: AcpPermissionDecision) => Promise<boolean> | boolean;
  } = {},
): Promise<AcpPermissionDecision> {
  const evaluate = () => evaluateAcpPermission(params, request.permissions, request.worktreeDir);
  const initial = evaluate();
  if (!initial.allowed) return initial;
  const deny = (reason: string): AcpPermissionDecision => ({
    action: initial.action, allowed: false, reason, optionId: pickPermissionOptionId(params.options, false),
  });
  if (options.requireOption && !initial.optionId) return deny('No single-use allow option available');
  const cancelled = () => request.signal?.aborted || options.cancelled?.();
  const binding = (decision: AcpPermissionDecision) => JSON.stringify([
    request.worktreeDir, request.permissions, decision.action, decision.optionId, decision.edit,
  ]);
  const original = binding(initial);
  const unchanged = () => {
    const current = evaluate();
    return !cancelled() && current.allowed && binding(current) === original;
  };
  if (cancelled()) return deny('Turn cancelled before permission review');
  if (request.permissions.mode !== 'act' && request.permissions.allow_execution) return deny('Invalid host permissions');
  try {
    if (options.restrict) {
      if (await options.restrict(params, structuredClone(initial)) !== true) return deny('Denied by custom onPermissionRequest hook');
      if (!unchanged()) return deny('Permission context changed during review');
    }
    if (initial.edit && request.reviewEdit) {
      const signal = request.signal;
      const review = request.reviewEdit(structuredClone(initial.edit), signal);
      let cancel!: () => void;
      const cancelledReview = new Promise<boolean>(resolve => {
        cancel = () => resolve(false);
        if (signal?.aborted) cancel();
        else signal?.addEventListener('abort', cancel, { once: true });
      });
      try {
        if (await Promise.race([review, cancelledReview]) !== true) return deny('File access declined or review expired');
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
      if (!unchanged()) return deny('Permission context changed during review');
    }
    return initial;
  } catch {
    return deny('Could not verify the permission decision');
  }
}
