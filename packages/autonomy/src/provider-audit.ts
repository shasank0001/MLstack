import { existsSync } from 'node:fs';
import { verifyWorktreeLocks, type Study } from '@mlstack/engine';
import type { AgentAdapterPermissions, AgentTurnEvent } from './adapter.js';

export type ProviderToolActionKind = 'read' | 'write' | 'execute' | 'network' | 'unknown';

export interface UnmediatedToolViolation {
  call_id: string | null;
  tool_name: string;
  action_kind: ProviderToolActionKind;
  reason: string;
}

export interface DisallowedToolViolation {
  call_id: string | null;
  tool_name: string;
  action_kind: ProviderToolActionKind;
  reason: string;
}

export interface ProviderTurnAudit {
  ok: boolean;
  total_tool_calls: number;
  mediated_permission_events: number;
  unmediated_tool_calls: UnmediatedToolViolation[];
  disallowed_tool_calls: DisallowedToolViolation[];
  filesystem_violations: string[];
  summary: string;
  remedy: string | null;
}

const SCOPED_SAFE_READ_TOOLS = new Set([
  'mlstack_status',
  'mlstack_doctor',
  'mlstack_study_readiness',
  'mlstack_study_show',
  'mlstack_run_preview',
  'mlstack_run_show',
  'mlstack_run_tree',
  'mlstack_run_metrics',
  'mlstack_report_data',
  'mlstack_compare',
  'mlstack_decision_preview',
  'mlstack_run_diff',
  'mlstack_logs',
  'mlstack_events',
  'mlstack_challenge_status',
  'mlstack_run_diagnostics',
  'mlstack_study_delta',
  'mlstack_study_next_packet',
  'mlstack_dataset_inspect',
  'mlstack_workspace_files',
  'mlstack_workspace_diff',
]);

export function classifyObservedToolName(rawName: string): ProviderToolActionKind {
  const lower = rawName.trim().toLowerCase();
  if (!lower) return 'unknown';
  if (SCOPED_SAFE_READ_TOOLS.has(lower)) return 'read';
  if (/(?:^|[:/_\s-])(bash|sh|zsh|shell|exec|terminal|command|run_command|run_shell|subprocess|python_exec)(?:$|[:/_\s-])/.test(lower)) {
    return 'execute';
  }
  if (/(?:^|[:/_\s-])(web_search|websearch|search_web|fetch|web_fetch|http|curl|wget|browse|browser)(?:$|[:/_\s-])/.test(lower)) {
    return 'network';
  }
  if (/(?:^|[:/_\s-])(write|edit|patch|delete|rm|remove|create_file|move|rename|replace|insert|append|modify)(?:$|[:/_\s-])/.test(lower)) {
    return 'write';
  }
  if (/(?:^|[:/_\s-])(read|list|find|grep|glob|ls|cat|view|diff|inspect|preview|search_files|file_search|code_search)(?:$|[:/_\s-])/.test(lower)) {
    return 'read';
  }
  return 'unknown';
}

function classifyPermissionAction(action: string): ProviderToolActionKind {
  const prefix = action.split(':', 1)[0]?.trim().toLowerCase() ?? '';
  if (prefix === 'read') return 'read';
  if (prefix === 'write' || prefix === 'edit') return 'write';
  if (prefix === 'execute') return 'execute';
  return classifyObservedToolName(action);
}

export interface AuditProviderTurnOptions {
  permissions: AgentAdapterPermissions;
  worktreeDir?: string;
  study?: Study;
  projectRoot?: string;
  allowedTools?: readonly string[];
}

/**
 * Independently verify provider-side tool calls and filesystem mutations after a turn,
 * without trusting ACP `session/request_permission` callbacks alone.
 *
 * Detects:
 * 1. Direct provider-side tool execution (e.g. `bash`, `web_search`, `write_file`) executed
 *    outside host permission callbacks (`unmediated_tool_calls`).
 * 2. External tools invoked outside the study's `allowed_tools` policy (`disallowed_tool_calls`).
 * 3. Worktree lock/immutable/path-escape violations directly on disk (`filesystem_violations`).
 */
export function auditProviderTurnActions(
  events: readonly AgentTurnEvent[],
  options: AuditProviderTurnOptions,
): ProviderTurnAudit {
  const approvedCallIds = new Set<string>();
  const deniedCallIds = new Set<string>();
  const approvedCountByKind = new Map<ProviderToolActionKind, number>();
  let mediatedPermissionEvents = 0;

  for (const ev of events) {
    if (ev.type !== 'permission') continue;
    mediatedPermissionEvents += 1;
    const kind = classifyPermissionAction(ev.action);
    if (ev.allowed) {
      if (ev.callId) approvedCallIds.add(ev.callId);
      approvedCountByKind.set(kind, (approvedCountByKind.get(kind) ?? 0) + 1);
    } else if (ev.callId) {
      deniedCallIds.add(ev.callId);
    }
  }

  // Deduplicate observed tool calls by callId (providers often emit multiple status updates per call).
  const observedCalls: Array<{ callId: string | null; name: string }> = [];
  const seenCallIds = new Set<string>();
  for (const ev of events) {
    if (ev.type === 'tool_call') {
      if (ev.callId) {
        if (seenCallIds.has(ev.callId)) continue;
        seenCallIds.add(ev.callId);
      }
      observedCalls.push({ callId: ev.callId ?? null, name: ev.name });
    } else if (ev.type === 'tool_result') {
      if (ev.callId && seenCallIds.has(ev.callId)) continue;
      if (ev.callId) seenCallIds.add(ev.callId);
      if (ev.name) {
        observedCalls.push({ callId: ev.callId ?? null, name: ev.name });
      }
    }
  }

  const allowedToolSet =
    options.allowedTools !== undefined
      ? new Set(options.allowedTools.map(t => t.trim().toLowerCase()).filter(Boolean))
      : null;

  const remainingUnkeyedByKind = new Map(approvedCountByKind);
  const consumeApproval = (callId: string | null, kind: ProviderToolActionKind): boolean => {
    if (callId && approvedCallIds.has(callId)) return true;
    if (callId && deniedCallIds.has(callId)) return false;
    const rem = remainingUnkeyedByKind.get(kind) ?? 0;
    if (rem > 0) {
      remainingUnkeyedByKind.set(kind, rem - 1);
      return true;
    }
    return false;
  };

  const unmediated: UnmediatedToolViolation[] = [];
  const disallowed: DisallowedToolViolation[] = [];

  for (const call of observedCalls) {
    const normalizedName = call.name.trim().toLowerCase();
    const kind = classifyObservedToolName(call.name);
    const isScopedSafeRead = SCOPED_SAFE_READ_TOOLS.has(normalizedName);

    if (isScopedSafeRead) continue;

    const mediatedApproved = consumeApproval(call.callId, kind);

    // Direct execution or network tools are NEVER allowed when allow_execution is false (all Auto Mode turns),
    // and any unmediated execute/network/write/unknown tool proves the provider bypassed host callbacks.
    if (kind === 'execute' || kind === 'network') {
      if (!options.permissions.allow_execution || !mediatedApproved) {
        unmediated.push({
          call_id: call.callId,
          tool_name: call.name,
          action_kind: kind,
          reason: !mediatedApproved
            ? `Provider executed "${call.name}" (${kind}) directly without an approved host permission callback.`
            : `Provider attempted "${call.name}" (${kind}) while allow_execution=false.`,
        });
      }
    } else if (kind === 'write') {
      if (options.permissions.mode === 'discuss') {
        unmediated.push({
          call_id: call.callId,
          tool_name: call.name,
          action_kind: kind,
          reason: `Provider invoked write tool "${call.name}" in read-only discuss mode.`,
        });
      } else if (!mediatedApproved) {
        unmediated.push({
          call_id: call.callId,
          tool_name: call.name,
          action_kind: kind,
          reason: `Provider executed write tool "${call.name}" without an approved host permission callback.`,
        });
      }
    } else if (kind === 'unknown' && !mediatedApproved) {
      unmediated.push({
        call_id: call.callId,
        tool_name: call.name,
        action_kind: kind,
        reason: `Provider executed unrecognized tool "${call.name}" outside host permission callbacks.`,
      });
    }

    // Check explicit study allowed_tools policy (when declared, external non-read/non-mutable-edit tools must be allowlisted).
    if (
      allowedToolSet !== null &&
      (kind === 'execute' || kind === 'network' || kind === 'unknown') &&
      !allowedToolSet.has(normalizedName)
    ) {
      disallowed.push({
        call_id: call.callId,
        tool_name: call.name,
        action_kind: kind,
        reason:
          allowedToolSet.size === 0
            ? `External tool "${call.name}" is disabled by the approved study contract (allowed_tools=[]).`
            : `Tool "${call.name}" is outside the study contract allowed_tools allowlist ([${[...allowedToolSet].join(', ')}]).`,
      });
    }
  }

  const filesystemViolations: string[] = [];
  if (options.worktreeDir && options.study?.config && existsSync(options.worktreeDir)) {
    try {
      verifyWorktreeLocks(options.study, options.worktreeDir, options.projectRoot);
    } catch (error) {
      filesystemViolations.push(error instanceof Error ? error.message : String(error));
    }
  }

  const ok = unmediated.length === 0 && disallowed.length === 0 && filesystemViolations.length === 0;
  const parts: string[] = [];
  if (unmediated.length > 0) {
    parts.push(
      `${unmediated.length} unmediated provider tool call(s) bypassed host permission callbacks (${unmediated.map(v => v.tool_name).slice(0, 4).join(', ')})`,
    );
  }
  if (disallowed.length > 0) {
    parts.push(
      `${disallowed.length} tool call(s) violated study allowed_tools policy (${disallowed.map(v => v.tool_name).slice(0, 4).join(', ')})`,
    );
  }
  if (filesystemViolations.length > 0) {
    parts.push(`worktree boundary violation: ${filesystemViolations[0]}`);
  }

  return {
    ok,
    total_tool_calls: observedCalls.length,
    mediated_permission_events: mediatedPermissionEvents,
    unmediated_tool_calls: unmediated,
    disallowed_tool_calls: disallowed,
    filesystem_violations: filesystemViolations,
    summary: ok
      ? `Provider turn verified (${observedCalls.length} tool call(s), ${mediatedPermissionEvents} host permission event(s), zero boundary violations).`
      : `Provider boundary violation detected: ${parts.join('; ')}.`,
    remedy: ok
      ? null
      : 'Disable provider-local shell/web/direct-write tool execution under this service account (or require host permission mediation) before resuming unattended Auto Mode, or switch to a verified provider.',
  };
}
