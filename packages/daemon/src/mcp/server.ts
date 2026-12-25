import { Store } from '@mlstack/engine';
import {
  buildCoreMcpTools,
  dispatchMcpRequest,
  MCP_PROTOCOL_VERSION,
  opStopStudy,
  parseMcpUiMode,
  resolveMlctlEntrypoint,
  resolveMlctlExtensions,
  type McpHost,
  type McpJsonRpcRequest,
  type McpJsonRpcResponse,
  type McpToolDefinition,
} from '@mlstack/cli';
import { parseOptionalAgentConfigId } from '../http-utils.js';
import type { AuthenticatedSession, DaemonScope } from '../types.js';
import type { ProjectRouteContext } from '../routes/context.js';
import { DelegatedTaskManager } from './delegation.js';

export { MCP_PROTOCOL_VERSION };
export type { McpJsonRpcRequest, McpJsonRpcResponse, McpToolDefinition };

/**
 * Daemon-only read-only cross-provider subagent delegation tools.
 * Prefixed `mlstack_agent_*` to avoid colliding with external hosts (e.g. T3 Code).
 * Legacy unprefixed names are accepted as HTTP-only aliases for backwards compatibility.
 */
export const DAEMON_DELEGATION_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'mlstack_agent_capabilities',
    description:
      'List available subscription-backed agent providers, auth states, models, and reasoning effort levels.',
    requiredScope: 'read',
    annotations: {
      title: 'Agent Provider Capabilities',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
    _meta: { ui: { visibility: ['model'] } },
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Optional provider ID filter.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mlstack_agent_delegate',
    description:
      'Delegate a bounded read-only research, log-analysis, or code-review subagent task to an explicitly chosen provider and optional model/effort (never silently substitutes providers or grants approval/write access).',
    requiredScope: 'write',
    annotations: {
      title: 'Delegate Read-Only Subagent Task',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    },
    _meta: { ui: { visibility: ['model'] } },
    inputSchema: {
      type: 'object',
      required: ['task', 'provider'],
      properties: {
        task: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        role: { type: 'string', enum: ['research', 'review', 'analysis', 'planning', 'general'] },
        study_id: { type: 'string' },
        mode: { type: 'string', enum: ['async', 'wait'] },
        timeout_sec: { type: 'integer', minimum: 5, maximum: 300 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mlstack_agent_task_status',
    description: 'Read status, sanitized events, and final summary of a delegated subagent task.',
    requiredScope: 'read',
    annotations: {
      title: 'Delegated Subagent Status',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
    _meta: { ui: { visibility: ['model'] } },
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mlstack_agent_task_cancel',
    description: 'Cancel a running delegated subagent task.',
    requiredScope: 'write',
    annotations: {
      title: 'Cancel Delegated Subagent Task',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    },
    _meta: { ui: { visibility: ['model'] } },
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        task_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
];

const HTTP_LEGACY_TOOL_ALIASES: Readonly<Record<string, string>> = {
  orchestrator_capabilities: 'mlstack_agent_capabilities',
  delegate_task: 'mlstack_agent_delegate',
  task_status: 'mlstack_agent_task_status',
  task_cancel: 'mlstack_agent_task_cancel',
};

/**
 * Full tool catalog exposed by the daemon HTTP `mlstack-mcp` endpoint (`POST /api/mcp`).
 */
export const MLSTACK_MCP_TOOLS: readonly McpToolDefinition[] = [
  ...buildCoreMcpTools({ requireProjectRoot: false }),
  ...DAEMON_DELEGATION_MCP_TOOLS,
];

/**
 * Execute a single JSON-RPC 2.0 MCP request against a daemon project context.
 * Thin adapter over `@mlstack/cli`'s shared MCP core plus daemon-only delegation tools.
 */
export async function handleMcpJsonRpcRequest(
  ctx: ProjectRouteContext,
  tasks: DelegatedTaskManager,
  session: AuthenticatedSession | null,
  rawReq: McpJsonRpcRequest,
): Promise<McpJsonRpcResponse | null> {
  const host: McpHost = {
    transport: 'http',
    uiMode: parseMcpUiMode(process.env.MLSTACK_MCP_UI),
    requireProjectRoot: false,
    instructions:
      'MLStack MCP provides read-only experiment queries, run proposals (never approvals or launches), and read-only cross-provider subagent delegation.',
    mlctlEntrypoint: resolveMlctlEntrypoint(),
    extraTools: DAEMON_DELEGATION_MCP_TOOLS,
    toolAliases: HTTP_LEGACY_TOOL_ALIASES,
    checkScope: scope => {
      ctx.requireScope(session, scope as DaemonScope);
    },
    resolveProject: async () => {
      ctx.verify();
      return { projectRoot: ctx.projectRoot, initialized: true };
    },
    withReadStore: (_projectRoot, fn) => ctx.withReadStore(fn),
    withWriteStore: (_projectRoot, fn) => ctx.withWriteStore(fn),
    getAutoModeStatus: async (_projectRoot, studyId) => {
      const study = ctx.withReadStore(store => store.study(studyId));
      const status = ctx.autoMode.getStatusForStudy(studyId, study.status);
      return {
        daemon_running: true,
        daemon_pid: process.pid,
        daemon_url: null,
        project_registered: true,
        auto_mode: status as unknown as Record<string, unknown>,
      };
    },
    stopAutoMode: async (_projectRoot, studyId, reason) => {
      const study = ctx.withWriteStore(store => opStopStudy(store, studyId, reason));
      await ctx.autoMode.stopAndWait(studyId);
      const status = ctx.autoMode.getStatusForStudy(studyId, study.status);
      return {
        daemon_running: true,
        project_registered: true,
        stopped: true,
        auto_mode: status as unknown as Record<string, unknown>,
      };
    },
    probeDaemonHealth: async () => ({
      running: true,
      pid: process.pid,
      url: null,
    }),
    get projectMemory() {
      return resolveMlctlExtensions().projectMemory;
    },
    handleExtraTool: async (toolName, args, _id, okTool, errTool) => {
      switch (toolName) {
        case 'mlstack_agent_capabilities': {
          const filter =
            typeof args.provider === 'string' && args.provider.trim() ? args.provider.trim() : null;
          const all = ctx.providerRegistry.listProviders();
          const filtered = filter ? all.filter(p => p.id === filter) : all;
          return okTool({
            default_provider: ctx.providerRegistry.defaultProviderId(),
            providers: filtered.map(p => ({
              id: p.id,
              label: p.label,
              kind: p.kind,
              available: p.available,
              auth_state: p.authState,
              detail: p.detail,
              action: p.action,
              models: p.sessionConfig?.models ?? [],
              efforts: p.sessionConfig?.efforts ?? [],
            })),
          });
        }

        case 'mlstack_agent_delegate': {
          const taskPrompt = typeof args.task === 'string' ? args.task.trim() : '';
          if (!taskPrompt) return errTool('task is required');
          const provider = parseOptionalAgentConfigId(args.provider, 'provider');
          if (!provider) return errTool('provider is required (explicit selection, no silent fallback)');
          const model = parseOptionalAgentConfigId(args.model, 'model');
          const effort = parseOptionalAgentConfigId(args.effort, 'effort');
          const role = typeof args.role === 'string' && args.role.trim() ? args.role.trim() : 'research';
          const studyId =
            typeof args.study_id === 'string' && args.study_id.trim() ? args.study_id.trim() : null;
          const mode = args.mode === 'wait' ? 'wait' : 'async';
          const timeoutSec = typeof args.timeout_sec === 'number' ? args.timeout_sec : 90;

          const resolved = ctx.resolveAdapterForProvider(provider);
          if (!resolved.adapter) {
            return errTool(
              resolved.error ??
                `Provider "${provider}" is unavailable. MLStack will not silently substitute another provider.`,
            );
          }

          if (studyId) {
            const store = new Store(ctx.projectRoot, { readOnly: true });
            try {
              store.study(studyId);
            } finally {
              store.close();
            }
          }

          const started = tasks.startTask({
            projectRoot: ctx.projectRoot,
            providerId: resolved.providerId,
            adapter: resolved.adapter,
            task: taskPrompt,
            role,
            model,
            effort,
            studyId,
            timeoutSec,
          });

          if (mode === 'wait') {
            const waited = await tasks.waitForTask(started.record.task_id, Math.min(timeoutSec * 1000, 45_000));
            return okTool(waited ?? started.record);
          }
          return okTool(started.record);
        }

        case 'mlstack_agent_task_status': {
          const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
          if (!taskId) return errTool('task_id is required');
          const rec = tasks.getTask(taskId);
          if (!rec) return errTool(`Unknown delegated task: ${taskId}`);
          return okTool(rec);
        }

        case 'mlstack_agent_task_cancel': {
          const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
          if (!taskId) return errTool('task_id is required');
          const res = tasks.cancelTask(taskId);
          if (!res.found) return errTool(`Unknown delegated task: ${taskId}`);
          return okTool({ task_id: taskId, cancelled: res.cancelled, task: res.record });
        }

        default:
          return null;
      }
    },
  };

  return dispatchMcpRequest(host, rawReq);
}
