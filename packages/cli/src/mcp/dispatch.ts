import { evaluationRole } from '@mlstack/contracts';
import { createHash } from 'node:crypto';
import { validateExperimentProposal, validateSpec, type SteeringNote } from '@mlstack/contracts';
import {
  assertNoSecretPathSegments,
  comparisonFacts,
  evaluateStudyReadiness,
  finalPrimaryMetric,
  getRemoteApprovalChallenge,
  listRunCheckpoints,
  loadTrustedApproverKeys,
  metricPoints,
  mintRemoteApprovalChallenge,
  readLiveMetrics,
  reconcile,
  requestCancellation,
  studyBudgetUsage,
  verifyCheckpointRef,
  type Job,
  type RemoteApprovalAction,
  type Run,
  type Store,
  type Study,
} from '@mlstack/engine';
import { isRunSettled } from '@mlstack/engine/worker-finalize';
export { isRunSettled };
import {
  buildDecisionReportPreview,
  buildStructuredReportEvidence,
  buildStudyStatePacket,
  compareRunsStatistical,
  REPORT_EVIDENCE_SECTIONS,
  type ReportEvidenceSection,
} from '@mlstack/autonomy';
import { inspectMachineDoctor } from '../doctor.js';
import {
  countRunStatuses,
  opAdoptBaseline,
  opCreateStudy,
  opFindPromotableCandidates,
  opImportRun,
  opListEvents,
  opListRuns,
  opListStudyReports,
  opPauseStudy,
  opPreviewRun,
  opPreviewStudyContract,
  opProposeRun,
  opProposeStudyUnlock,
  opResumeStudy,
  opRunDiff,
  opRunLogs,
  opRunTree,
  opShowRun,
  opShowStudy,
  opSinkStatus,
  opStatus,
  opSteerStudy,
  opStopStudy,
  opStudyDecisionReport,
  opStudyReport,
} from '../operations.js';
import { sanitizeLogStream, sanitizePublicLogText } from '../log-sanitize.js';
import {
  listMcpAppResources,
  MCP_APP_EXTENSION_ID,
  readMcpAppResource,
} from './apps/index.js';
import {
  enforcePacketByteBudget,
  paginateRunTree,
  summarizeToolPayload,
} from './payload-budget.js';
import {
  assertSafeMcpCatalog,
  buildCoreMcpTools,
  DEFAULT_MCP_UI_MODE,
  FORBIDDEN_APPROVAL_TOOL_RE,
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  type McpJsonRpcRequest,
  type McpJsonRpcResponse,
  type McpToolDefinition,
} from './catalog.js';
import { inspectProjectDataset } from './dataset.js';
import {
  diffScopedWorkspace,
  listScopedWorkspaceFiles,
  type WorkspaceFileScope,
} from './workspace.js';
import type { McpHost } from './host.js';

const MAX_WAIT_SECONDS = 50;
const MAX_DIFF_PATCH_CHARS = 64 * 1024;
const MAX_FULL_DIFF_PATCH_CHARS = 4 * 1024 * 1024;
const MAX_RETURNED_METRIC_POINTS = 250;

function dashboardPrimaryResult(store: Store, study: Study | undefined) {
  if (!study) return null;
  const epoch = study.protocol_epoch ?? 1;
  const metric = study.config?.metric;
  for (const run of store.runsForStudy(study.id).reverse()) {
    if (evaluationRole(run.spec) !== 'validation' || run.status !== 'completed' || (run.protocol_epoch ?? 1) !== epoch || (metric && run.spec.metric !== metric)) continue;
    const value = finalPrimaryMetric(store, run);
    if (value === null || !Number.isFinite(value)) continue;
    let delta: number | null = null;
    if (study.root_run_id && study.root_run_id !== run.id) {
      try {
        const facts = comparisonFacts(store, study.root_run_id, run.id);
        if (facts.compatibility === 'comparable' && Number.isFinite(facts.delta)) delta = facts.delta;
      } catch {
        // Ignore missing or unreadable baseline references when summarizing dashboard results.
      }
    }
    return {
      metric: run.spec.metric,
      value,
      run_name: run.spec.name,
      delta_vs_baseline: delta,
    };
  }
  return null;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asStringArray(value: unknown, field: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every(v => typeof v === 'string' && v.trim().length > 0)
  ) {
    throw new Error(`${field} must be a non-empty array of strings`);
  }
  return value.map(v => (v as string).trim());
}

function negotiateProtocolVersion(rawParams: unknown): string {
  const params = asObject(rawParams);
  const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
  if ((MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return MCP_PROTOCOL_VERSION;
}

function buildNextActions(status: ReturnType<typeof opStatus>, recentRuns: ReturnType<typeof opListRuns>['runs']): string[] {
  const actions: string[] = [];
  if (status.studies.length === 0) {
    actions.push('Create an interactive study with mlstack_study_create.');
    return actions;
  }
  const active = recentRuns.filter(r => r.status === 'active');
  const proposed = recentRuns.filter(r => r.status === 'proposed');
  if (active.length > 0) {
    actions.push(`Monitor active run(s) with mlstack_run_show: ${active.map(r => r.id).join(', ')}.`);
  }
  if (proposed.length > 0) {
    actions.push(
      `Await human approval via mlctl run approve <id> --dialog --launch before launching proposed run(s): ${proposed.map(r => r.id).join(', ')}.`,
    );
  }
  if (active.length === 0 && proposed.length === 0) {
    actions.push('Propose the next controlled experiment with mlstack_run_propose or compare completed runs with mlstack_compare.');
  }
  return actions;
}

export function listToolsForHost(host: McpHost): McpToolDefinition[] {
  const uiMode = host.uiMode ?? DEFAULT_MCP_UI_MODE;
  const allTools = [
    ...buildCoreMcpTools({ requireProjectRoot: host.requireProjectRoot, uiMode }),
    ...(host.extraTools ?? []),
  ];
  assertSafeMcpCatalog(allTools);
  if (host.accessMode === 'read') {
    return allTools.filter(t => t.requiredScope === 'read' && t.annotations.readOnlyHint === true);
  }
  return allTools;
}

function downsampleSeries<T>(points: readonly T[], maxPoints: number): { points: T[]; truncated: boolean } {
  if (points.length <= maxPoints) return { points: [...points], truncated: false };
  if (maxPoints <= 2) return { points: [points[0]!, points[points.length - 1]!], truncated: true };
  const result: T[] = [];
  const step = (points.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints; i++) {
    const idx = i === maxPoints - 1 ? points.length - 1 : Math.round(i * step);
    result.push(points[idx]!);
  }
  return { points: result, truncated: true };
}

function researchEventPayload(store: Store, event: { type: string; payload: unknown }) {
  if (event.type === 'comparison.created') {
    const ids = asObject(event.payload).run_ids;
    try {
      if (!Array.isArray(ids) || ids.length !== 2 || ids.some(id =>
        typeof id !== 'string' || evaluationRole(store.run(id).spec) !== 'validation')) return { protected: true };
    } catch { return { protected: true }; }
  }
  return sanitizeEventPayload(event.payload);
}

function sanitizeEventPayload(value: unknown): unknown {
  if (typeof value === 'string') return sanitizePublicLogText(value);
  if (Array.isArray(value)) return value.map(v => sanitizeEventPayload(v));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeEventPayload(v);
    }
    return out;
  }
  return value;
}

interface MintedRemoteApproval {
  challenge_id: string;
  challenge_token: string;
  expires_at: string;
  local_approve_argv: string[];
  note: string;
}

interface RemoteApprovalStatusInfo {
  status: 'no_trusted_approvers' | 'mint_failed';
  reason: string;
}

interface RemoteApprovalMintResult {
  remote_approval?: MintedRemoteApproval;
  remote_approval_status?: RemoteApprovalStatusInfo;
}

function maybeMintRemoteApproval(
  store: Store,
  input: { action: RemoteApprovalAction; targetId: string; studyId?: string },
): RemoteApprovalMintResult {
  try {
    const loaded = loadTrustedApproverKeys();
    if (loaded.keys.length === 0) {
      return {
        remote_approval_status: {
          status: 'no_trusted_approvers',
          reason: 'No trusted Ed25519 approver keys are configured on this host (run `mlctl auth trust <pubkey>` to enable remote cryptographic approval).',
        },
      };
    }
    const minted = mintRemoteApprovalChallenge(store, input);
    return {
      remote_approval: {
        challenge_id: minted.challenge.challenge_id,
        challenge_token: minted.challenge_token,
        expires_at: minted.challenge.expires_at,
        local_approve_argv: ['mlctl', 'approve-remote', minted.challenge_token, '--dialog'],
        note: 'Run local_approve_argv on your trusted laptop (or use `mlctl approve-remote --ssh <host> --challenge <id> --remote-project <dir> --dialog`) to confirm in local Zenity and sign with your Ed25519 key.',
      },
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return {
      remote_approval_status: {
        status: 'mint_failed',
        reason: sanitizePublicLogText(rawMsg).slice(0, 240) || 'Failed to mint remote approval challenge.',
      },
    };
  }
}

/**
 * Execute a single JSON-RPC 2.0 MCP request using the provided transport host.
 * Enforces scopes, strict project-root validation, and permanent prohibition of
 * approval/launch/unlock/apply/shell tools.
 */
export async function dispatchMcpRequest(
  host: McpHost,
  rawReq: McpJsonRpcRequest,
): Promise<McpJsonRpcResponse | null> {
  const id = rawReq.id !== undefined ? rawReq.id : null;
  const method = typeof rawReq.method === 'string' ? rawReq.method : '';

  if (rawReq.jsonrpc && rawReq.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC version' } };
  }
  if (!method) {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Missing MCP method' } };
  }

  // Notifications produce no response.
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    try {
      host.checkScope('read');
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32003, message: error instanceof Error ? error.message : String(error) },
      };
    }
    const uiMode = host.uiMode ?? DEFAULT_MCP_UI_MODE;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiateProtocolVersion(rawReq.params),
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          ...(uiMode !== 'none'
            ? {
                extensions: {
                  [MCP_APP_EXTENSION_ID]: {},
                },
              }
            : {}),
        },
        serverInfo: { name: 'mlstack-mcp', version: '2.0.0' },
        instructions: host.instructions,
      },
    };
  }

  if (method === 'ping') {
    try {
      host.checkScope('read');
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32003, message: error instanceof Error ? error.message : String(error) },
      };
    }
    return { jsonrpc: '2.0', id, result: {} };
  }

  const tools = listToolsForHost(host);
  const toolByName = new Map(tools.map(t => [t.name, t]));

  if (method === 'tools/list') {
    try {
      host.checkScope('read');
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32003, message: error instanceof Error ? error.message : String(error) },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: tools.map(t => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: t.annotations,
          _meta: t._meta,
        })),
      },
    };
  }

  if (method === 'resources/list') {
    try {
      host.checkScope('read');
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32003, message: error instanceof Error ? error.message : String(error) },
      };
    }
    const uiMode = host.uiMode ?? DEFAULT_MCP_UI_MODE;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: listMcpAppResources(uiMode),
      },
    };
  }

  if (method === 'resources/read') {
    try {
      host.checkScope('read');
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32003, message: error instanceof Error ? error.message : String(error) },
      };
    }
    const readParams = asObject(rawReq.params);
    const uri = typeof readParams.uri === 'string' ? readParams.uri.trim() : '';
    if (!uri) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'uri is required' } };
    }
    const uiMode = host.uiMode ?? DEFAULT_MCP_UI_MODE;
    const resource = readMcpAppResource(uri, uiMode);
    if (!resource) {
      return { jsonrpc: '2.0', id, error: { code: -32002, message: `Unknown MCP resource: ${uri}` } };
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        contents: [resource],
      },
    };
  }

  if (method !== 'tools/call') {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unsupported MCP method: ${method}` },
    };
  }

  const params = asObject(rawReq.params);
  const requestedToolName = typeof params.name === 'string' ? params.name.trim() : '';
  const canonicalToolName = host.toolAliases?.[requestedToolName] ?? requestedToolName;
  const args = asObject(params.arguments);

  const def = toolByName.get(canonicalToolName);
  if (!def) {
    if (FORBIDDEN_APPROVAL_TOOL_RE.test(requestedToolName)) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `Tool "${requestedToolName}" is forbidden in mlstack-mcp. Approvals, unlocks, applies, and execution launches require explicit human desktop/CLI confirmation.`,
        },
      };
    }
    if (host.accessMode === 'read') {
      const fullTools = [
        ...buildCoreMcpTools({ requireProjectRoot: host.requireProjectRoot }),
        ...(host.extraTools ?? []),
      ];
      if (fullTools.some(t => t.name === canonicalToolName)) {
        try {
          host.checkScope('write');
        } catch (error) {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32003, message: error instanceof Error ? error.message : String(error) },
          };
        }
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32003,
            message: `Tool "${requestedToolName}" is disabled in read-only MCP mode (--access read).`,
          },
        };
      }
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown MCP tool: ${requestedToolName}` },
    };
  }

  try {
    host.checkScope(def.requiredScope);
  } catch (error) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32003, message: error instanceof Error ? error.message : String(error) },
    };
  }

  const okTool = (payload: unknown, options?: { maxSummaryBytes?: number }): McpJsonRpcResponse => ({
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: summarizeToolPayload(canonicalToolName, payload, options?.maxSummaryBytes) }],
      structuredContent: payload,
      isError: false,
    },
  });

  const errTool = (message: string): McpJsonRpcResponse => ({
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify({ error: message }) }],
      isError: true,
    },
  });

  try {
    // Do not let a direct metric request bypass the search packet split boundary.
    const requestedRuns = [args.run_id, args.candidate_run_id, ...[args.run_ids, args.baseline_run_ids,
      args.candidate_run_ids].flatMap(ids => Array.isArray(ids) ? ids : [])]
      .filter((id): id is string => typeof id === 'string' && !!id.trim());
    if (requestedRuns.length && ['mlstack_run_show', 'mlstack_run_metrics', 'mlstack_compare',
        'mlstack_report_data', 'mlstack_run_diagnostics', 'mlstack_run_diff', 'mlstack_logs', 'mlstack_decision_report',
        'mlstack_decision_preview', 'mlstack_checkpoint_eval'].includes(canonicalToolName)) {
      const resolved = await host.resolveProject(args);
      if (host.withReadStore(resolved.projectRoot, store => requestedRuns.some(id =>
          evaluationRole(store.run(id.trim()).spec) !== 'validation'))) return errTool('Protected evaluation is unavailable to research tools');
    }
    if (host.handleExtraTool) {
      const handled = await host.handleExtraTool(canonicalToolName, args, id, okTool, errTool);
      if (handled) return handled;
    }

    switch (canonicalToolName) {
      case 'mlstack_status': {
        const resolved = await host.resolveProject(args, { allowUninitialized: true });
        if (!resolved.initialized) {
          return okTool({
            initialized: false,
            project_root: resolved.projectRoot,
            ...(resolved.gitWorktreeOf ? { git_worktree_of: resolved.gitWorktreeOf } : {}),
            hint: resolved.gitWorktreeOf
              ? `This path is a git worktree of ${resolved.gitWorktreeOf} without its own .mlstack/ ledger. MLStack never redirects a worktree to the main checkout ledger because approval digests bind to files in the active checkout. Ask the user whether to run \`mlctl init --json\` here (ledger is removed if the worktree is deleted) or work in ${resolved.gitWorktreeOf}.`
              : 'Project is not initialized for MLStack yet. Run `mlctl init --json` in this directory first.',
          });
        }
        const studyId =
          typeof args.study_id === 'string' && args.study_id.trim() ? args.study_id.trim() : undefined;
        const payload = host.withReadStore(resolved.projectRoot, store => {
          const status = opStatus(store, studyId);
          const recent = opListRuns(store, { studyId, limit: 10 });
          const scopedStudy = studyId ? (status.studies[0] ?? null) : null;
          return {
            initialized: true,
            project_root: resolved.projectRoot,
            scope: studyId ? ('study' as const) : ('project' as const),
            study_id: studyId ?? null,
            ...(scopedStudy ? { study: scopedStudy } : {}),
            ...status,
            total_runs: status.runs_count,
            runs_has_more: status.runs_count > recent.runs.length,
            primary_result: dashboardPrimaryResult(store, status.studies.length === 1 ? status.studies[0] : undefined),
            recent_runs: recent.runs,
            next_actions: buildNextActions(status, recent.runs),
          };
        });
        return okTool(payload);
      }

      case 'mlstack_doctor': {
        const resolved = await host.resolveProject(args, { allowUninitialized: true });
        const report = await inspectMachineDoctor(resolved.projectRoot, {
          probeDaemon: host.probeDaemonHealth,
        });
        return okTool({
          ...report,
          ...(resolved.gitWorktreeOf ? { git_worktree_of: resolved.gitWorktreeOf } : {}),
        });
      }

      case 'mlstack_study_readiness': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const readiness = host.withReadStore(resolved.projectRoot, store =>
          evaluateStudyReadiness(store, studyId),
        );
        return okTool({ project_root: resolved.projectRoot, ...readiness });
      }

      case 'mlstack_study_contract_preview': {
        const { projectRoot } = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId || !args.config || typeof args.config !== 'object' || Array.isArray(args.config)) {
          return errTool('study_id and config are required');
        }
        const config = { ...args.config, ...(typeof args.root_run_id === 'string' ? { root_run_id: args.root_run_id } : {}) };
        const preview = host.withReadStore(projectRoot, store =>
          opPreviewStudyContract(store, studyId, config as Parameters<typeof opPreviewStudyContract>[2]));
        return okTool({ project_root: projectRoot, preview });
      }
      case 'mlstack_study_show': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const runsLimit =
          typeof args.runs_limit === 'number' && Number.isFinite(args.runs_limit)
            ? Math.max(1, Math.min(50, Math.floor(args.runs_limit)))
            : 20;
        const runsOffset =
          typeof args.runs_offset === 'number' && Number.isFinite(args.runs_offset)
            ? Math.max(0, Math.floor(args.runs_offset))
            : 0;
        const data = host.withReadStore(resolved.projectRoot, store => {
          const detail = opShowStudy(store, studyId);
          const readiness = evaluateStudyReadiness(store, studyId);
          const runs = opListRuns(store, { studyId, limit: runsLimit, offset: runsOffset });
          const allStudyRuns = store.runsForStudy(studyId);
          const runStatusCounts = countRunStatuses(allStudyRuns);
          const activeJobs = allStudyRuns.filter(r => r.status === 'active').map(r => r.id);
          return { detail, readiness, runs, runStatusCounts, activeJobs, primaryResult: dashboardPrimaryResult(store, detail.study) };
        });
        const daemonAuto = host.getAutoModeStatus
          ? await host.getAutoModeStatus(resolved.projectRoot, studyId).catch(() => null)
          : null;
        const controllerState =
          daemonAuto?.auto_mode && typeof daemonAuto.auto_mode === 'object'
            ? daemonAuto.auto_mode
            : null;
        return okTool({
          project_root: resolved.projectRoot,
          scope: 'study' as const,
          ...data.detail,
          readiness: data.readiness,
          primary_result: data.primaryResult,
          recent_runs: data.runs.runs,
          runs_limit: runsLimit,
          runs_offset: runsOffset,
          has_more_runs: runsOffset + data.runs.runs.length < data.runs.total,
          total_runs: data.runs.total,
          run_status_counts: data.runStatusCounts,
          state_summary: {
            study_status: data.detail.study.status ?? 'active',
            study_mode: data.detail.study.mode ?? 'interactive',
            controller_daemon_running: daemonAuto?.daemon_running ?? false,
            controller_project_registered: daemonAuto?.project_registered ?? false,
            controller_loop_active: Boolean(
              controllerState && (controllerState as { loop_active?: unknown }).loop_active === true,
            ),
            controller_state: controllerState,
            active_run_ids: data.activeJobs,
          },
        });
      }

      case 'mlstack_study_create': {
        const resolved = await host.resolveProject(args);
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        const hypothesis = typeof args.hypothesis === 'string' ? args.hypothesis.trim() : '';
        if (!title || !hypothesis) return errTool('title and hypothesis are required');
        const mode = args.mode === 'autonomous' ? 'autonomous' : 'interactive';
        const config =
          args.config && typeof args.config === 'object' && !Array.isArray(args.config)
            ? (args.config as Record<string, unknown>)
            : undefined;
        const rootRunId =
          typeof args.root_run_id === 'string' && args.root_run_id.trim()
            ? args.root_run_id.trim()
            : undefined;
        if (mode === 'autonomous' && !config) {
          return errTool('config (Study Contract object) is required when mode="autonomous"');
        }
        const { study, remoteApproval } = host.withWriteStore(resolved.projectRoot, store => {
          const created = opCreateStudy(store, { title, hypothesis, mode, config, rootRunId });
          const remote =
            mode === 'autonomous'
              ? maybeMintRemoteApproval(store, { action: 'study_approve', targetId: created.id })
              : null;
          return { study: created, remoteApproval: remote };
        });
        if (mode === 'autonomous') {
          const approveStudyArgv = [
            process.execPath,
            host.mlctlEntrypoint,
            'study',
            'approve',
            study.id,
            '--project',
            resolved.projectRoot,
            '--dialog',
          ];
          const autoStartArgv = [
            process.execPath,
            host.mlctlEntrypoint,
            'study',
            'auto',
            study.id,
            '--project',
            resolved.projectRoot,
            '--detach',
          ];
          return okTool({
            project_root: resolved.projectRoot,
            study,
            approved: false,
            human_approval: {
              required: true,
              argv: approveStudyArgv,
              auto_start_argv: autoStartArgv,
              ...(remoteApproval ?? {}),
              note: 'Autonomous Study Contract drafted in ledger (unapproved). Human must confirm via `mlctl study approve <id> --dialog` before starting detached Auto Mode.',
            },
          });
        }
        return okTool({ project_root: resolved.projectRoot, study });
      }

      case 'mlstack_study_control': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const reason =
          typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;

        switch (action) {
          case 'pause': {
            const study = host.withWriteStore(resolved.projectRoot, store =>
              opPauseStudy(store, studyId, reason),
            );
            return okTool({ project_root: resolved.projectRoot, action, study });
          }
          case 'steer': {
            const note = typeof args.note === 'string' ? args.note.trim() : '';
            if (!note) return errTool('note is required for action="steer"');
            if (note.length > 2000) {
              return errTool('note must be at most 2000 characters');
            }
            const by =
              typeof args.by === 'string' && args.by.trim() ? args.by.trim() : 'mcp';
            let expectedProtocolEpoch: number | undefined;
            if (args.expected_protocol_epoch !== undefined) {
              if (
                typeof args.expected_protocol_epoch !== 'number' ||
                !Number.isInteger(args.expected_protocol_epoch) ||
                args.expected_protocol_epoch < 1
              ) {
                return errTool('expected_protocol_epoch must be a positive integer >= 1');
              }
              expectedProtocolEpoch = args.expected_protocol_epoch;
            }
            let expiresAt: string | undefined;
            if (args.expires_in_seconds !== undefined) {
              if (
                typeof args.expires_in_seconds !== 'number' ||
                !Number.isFinite(args.expires_in_seconds) ||
                args.expires_in_seconds < 60 ||
                args.expires_in_seconds > 86400
              ) {
                return errTool('expires_in_seconds must be a number between 60 and 86400');
              }
              expiresAt = new Date(Date.now() + Math.floor(args.expires_in_seconds) * 1000).toISOString();
            }
            const idempotencyKey =
              typeof args.idempotency_key === 'string' && args.idempotency_key.trim()
                ? args.idempotency_key.trim().slice(0, 128)
                : undefined;
            // Server-enforced provenance: MCP steering is always recorded as agent_advisory, never human.
            const result = host.withWriteStore(resolved.projectRoot, store =>
              opSteerStudy(store, studyId, note, by, {
                source: 'agent_advisory',
                expectedProtocolEpoch,
                expiresAt,
                idempotencyKey,
              }),
            );
            return okTool({
              project_root: resolved.projectRoot,
              action,
              provenance: 'agent_advisory',
              ...result,
            });
          }
          case 'resume': {
            const study = host.withWriteStore(resolved.projectRoot, store => {
              const current = store.study(studyId);
              if (current.mode === 'autonomous' && !current.config?.approved_at) {
                throw new Error(
                  `Cannot resume unapproved autonomous study ${studyId}. Human must approve the Study Contract first via mlctl study approve ${studyId} --dialog.`,
                );
              }
              if (current.pending_unlock) {
                throw new Error(
                  `Cannot resume study ${studyId} while protocol change ${current.pending_unlock.id} is pending human approval.`,
                );
              }
              if (current.status !== 'paused') {
                throw new Error(
                  `Only paused studies can be resumed via MCP (current status: ${current.status ?? 'active'}).`,
                );
              }
              return opResumeStudy(store, studyId, reason);
            });
            return okTool({
              project_root: resolved.projectRoot,
              action,
              study,
              note: 'Study status transitioned from paused to active. If a waiting Auto Mode controller is attached, it may resume autonomous iterations.',
            });
          }
          case 'stop': {
            let daemonStop: Awaited<ReturnType<NonNullable<McpHost['stopAutoMode']>>> = null;
            if (host.stopAutoMode) {
              daemonStop = await host
                .stopAutoMode(resolved.projectRoot, studyId, reason)
                .catch(() => null);
            }
            const study =
              daemonStop && daemonStop.stopped
                ? host.withReadStore(resolved.projectRoot, store => store.study(studyId))
                : host.withWriteStore(resolved.projectRoot, store =>
                    opStopStudy(store, studyId, reason),
                  );
            return okTool({
              project_root: resolved.projectRoot,
              action,
              study,
              controller_stopped: Boolean(daemonStop?.stopped),
              daemon_running: Boolean(daemonStop?.daemon_running),
              note: 'Study stopped. Detached active training jobs stay independent and must be cancelled individually via mlstack_run_cancel if desired.',
            });
          }
          case 'adopt_baseline': {
            const runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
            if (!runId) return errTool('run_id is required for action="adopt_baseline"');
            const study = host.withWriteStore(resolved.projectRoot, store =>
              opAdoptBaseline(store, studyId, runId),
            );
            return okTool({ project_root: resolved.projectRoot, action, study });
          }
          default:
            return errTool(`Unsupported study control action: ${action}`);
        }
      }

      case 'mlstack_study_protocol_change_propose': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        const patchPath = typeof args.patch_path === 'string' ? args.patch_path.trim() : '';
        const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
        if (!studyId || !patchPath || !reason) {
          return errTool('study_id, patch_path, and reason are required');
        }
        assertNoSecretPathSegments(patchPath, 'Patch');
        const by = typeof args.by === 'string' && args.by.trim() ? args.by.trim() : 'mcp';
        const { study, remoteApproval } = host.withWriteStore(resolved.projectRoot, store => {
          const updated = opProposeStudyUnlock(store, studyId, patchPath, reason, by);
          const remote = maybeMintRemoteApproval(store, {
            action: 'study_unlock',
            targetId: updated.id,
          });
          return { study: updated, remoteApproval: remote };
        });
        const approveUnlockArgv = [
          process.execPath,
          host.mlctlEntrypoint,
          'study',
          'approve-unlock',
          study.id,
          '--project',
          resolved.projectRoot,
          '--dialog',
        ];
        return okTool({
          project_root: resolved.projectRoot,
          study_id: study.id,
          status: study.status,
          pending_unlock: study.pending_unlock ?? null,
          human_approval: {
            required: true,
            argv: approveUnlockArgv,
            ...remoteApproval,
            note: 'Protocol change proposed and study paused awaiting approval. Human must review the patch and confirm via `mlctl study approve-unlock <study_id> --dialog`.',
          },
        });
      }

      case 'mlstack_run_preview': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        if (!args.proposal || typeof args.proposal !== 'object' || Array.isArray(args.proposal)) {
          return errTool('proposal must be a JSON object');
        }
        const preview = host.withReadStore(resolved.projectRoot, store =>
          opPreviewRun(store, studyId, args.proposal),
        );
        return okTool({
          project_root: resolved.projectRoot,
          preview,
        });
      }

      case 'mlstack_run_propose': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const { project_root: _pr, study_id: _sid, ...proposalPayload } = args;
        const rawProposal = {
          ...proposalPayload,
          timeout_seconds: args.timeout_seconds ?? 300,
        };
        const { proposed, preview, remoteApproval } = host.withWriteStore(resolved.projectRoot, store => {
          const study = store.study(studyId);
          const validated = validateExperimentProposal(rawProposal, {
            parameterSchema: study.config?.parameter_schema ?? null,
            mutablePaths: study.config?.mutable_paths,
            requireName: true,
          });
          if (!validated.ok || !validated.proposal) {
            const msg = validated.errors
              .map(e => (e.correction ? `${e.message} (${e.correction})` : e.message))
              .join('; ');
            throw new Error(msg || 'Invalid run proposal');
          }
          const prev = opPreviewRun(store, studyId, rawProposal);
          // Forward full raw/validated proposal (including parent_ref, mutable_edits, annotations)
          // to opProposeRun so parent aliases resolve consistently onto the persisted run!
          const p = opProposeRun(store, studyId, rawProposal as Record<string, unknown>, {
            autonomousMode: false,
          });
          const remote = maybeMintRemoteApproval(store, {
            action: 'run_launch',
            targetId: p.id,
            studyId: p.study_id,
          });
          return { proposed: p, preview: prev, remoteApproval: remote };
        });
        const approveAndLaunchArgv = [
          process.execPath,
          host.mlctlEntrypoint,
          'run',
          'approve',
          proposed.id,
          '--project',
          resolved.projectRoot,
          '--dialog',
          '--launch',
        ];
        const approveOnlyArgv = [
          process.execPath,
          host.mlctlEntrypoint,
          'run',
          'approve',
          proposed.id,
          '--project',
          resolved.projectRoot,
          '--dialog',
        ];
        const launchArgv = [
          process.execPath,
          host.mlctlEntrypoint,
          'run',
          'launch',
          proposed.id,
          '--project',
          resolved.projectRoot,
        ];
        return okTool({
          project_root: resolved.projectRoot,
          proposed: true,
          approved: false,
          launched: false,
          run_id: proposed.id,
          study_id: proposed.study_id,
          name: proposed.spec.name,
          status: proposed.status,
          protocol_epoch: proposed.protocol_epoch ?? 1,
          metric: proposed.spec.metric,
          direction: proposed.spec.direction,
          command: proposed.spec.command,
          ...(proposed.spec.eval_command ? { eval_command: proposed.spec.eval_command } : {}),
          source_digest: proposed.provenance?.source_digest ?? null,
          preview: {
            eligible: preview.eligible,
            classification: preview.classification,
            resolved_parent_id: preview.resolved_parent.run_id,
            errors: preview.errors,
            warnings: preview.warnings,
            corrections: preview.corrections,
            duplicate_matches: preview.duplicate_matches,
          },
          human_approval: {
            required: true,
            argv: approveAndLaunchArgv,
            approve_only_argv: approveOnlyArgv,
            launch_argv: launchArgv,
            ...remoteApproval,
            note: 'Run argv opens one Zenity dialog that only the human can confirm, then re-verifies the digest and launches the detached worker immediately. If declined, do not retry this turn (cooldown blocks identical retries); revise and re-propose.',
          },
          note: 'Run proposed in ledger. Explicit human approval via MLStack Desktop or mlctl --dialog is required to launch.',
        });
      }

      case 'mlstack_run_show': {
        const resolved = await host.resolveProject(args);
        const runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
        if (!runId) return errTool('run_id is required');
        const waitSecRaw = typeof args.wait_seconds === 'number' && Number.isFinite(args.wait_seconds)
          ? args.wait_seconds
          : 0;
        const waitSec = Math.max(0, Math.min(MAX_WAIT_SECONDS, waitSecRaw));
        const startMs = Date.now();
        const deadline = startMs + waitSec * 1000;

        // Open a short-lived read-only Store on each poll so no SQLite connection is held across sleeps.
        let detail = host.withReadStore(resolved.projectRoot, store => opShowRun(store, runId));
        while (waitSec > 0 && !isRunSettled(detail.run, detail.job) && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, Math.min(250, Math.max(10, deadline - Date.now()))));
          detail = host.withReadStore(resolved.projectRoot, store => opShowRun(store, runId));
        }

        const totalMetrics = detail.metrics.length;
        const boundedMetrics =
          totalMetrics > MAX_RETURNED_METRIC_POINTS
            ? detail.metrics.slice(-MAX_RETURNED_METRIC_POINTS)
            : detail.metrics;
        const waitedSec = Math.round(((Date.now() - startMs) / 1000) * 100) / 100;
        return okTool({
          project_root: resolved.projectRoot,
          run_id: detail.run.id,
          study_id: detail.run.study_id,
          settled: isRunSettled(detail.run, detail.job),
          waited_sec: waitedSec,
          live: detail.live,
          outcomes: {
            process: {
              run_status: detail.run.status,
              job_status: detail.job?.status ?? null,
              exit_code: detail.job?.exit_code ?? null,
              signal: detail.job?.signal ?? null,
              reason: detail.job?.reason ?? null,
            },
            ingestion: {
              status: detail.run.ingestion,
              error: detail.run.ingestion_error ?? detail.metric_error ?? null,
              points_count: totalMetrics,
            },
            capture: detail.run.capture
              ? {
                  status: detail.run.capture.status,
                  sha256: detail.run.capture.sha256,
                  errors: detail.run.capture.errors,
                }
              : detail.job?.finalization?.ingest === 'skipped'
                ? {
                    status: 'skipped',
                    reason:
                      detail.job.reason ??
                      'Ingestion and artifact capture skipped (startup check or pre-execution abort).',
                    error: detail.run.capture_error ?? null,
                  }
                : {
                    status: 'not_captured',
                    error: detail.run.capture_error ?? null,
                  },
            publication: {
              mlflow: detail.run.mlflow ?? null,
              mlflow_error: detail.run.mlflow_error ?? null,
              sinks: detail.run.sink_status ?? {},
            },
          },
          run: detail.run,
          job: detail.job,
          metrics: boundedMetrics,
          metrics_total_count: totalMetrics,
          metrics_truncated: totalMetrics > MAX_RETURNED_METRIC_POINTS,
        });
      }

      case 'mlstack_run_tree': {
        const resolved = await host.resolveProject(args);
        const studyId =
          typeof args.study_id === 'string' && args.study_id.trim() ? args.study_id.trim() : undefined;
        const limit =
          typeof args.limit === 'number' && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(500, Math.floor(args.limit)))
            : 100;
        const offset =
          typeof args.offset === 'number' && Number.isFinite(args.offset)
            ? Math.max(0, Math.floor(args.offset))
            : 0;
        const result = host.withReadStore(resolved.projectRoot, store => {
          const full = opRunTree(store, studyId);
          const paged = paginateRunTree(full.tree, { limit, offset });
          return { study_id: full.study_id, ...paged };
        });
        return okTool({ project_root: resolved.projectRoot, ...result });
      }

      case 'mlstack_run_metrics': {
        const resolved = await host.resolveProject(args);
        const runIds = asStringArray(args.run_ids, 'run_ids');
        if (runIds.length > 20) return errTool('run_ids may contain at most 20 run IDs');
        const metricFilter =
          typeof args.metric === 'string' && args.metric.trim() ? args.metric.trim() : null;
        const allMetrics = args.all_metrics === true && !metricFilter;
        const requestedMaxPoints =
          typeof args.max_points === 'number' && Number.isFinite(args.max_points)
            ? Math.max(10, Math.min(500, Math.floor(args.max_points)))
            : 120;
        const MAX_METRICS_PER_RUN = 8;
        const MAX_AVAILABLE_NAMES = 64;
        const maxPoints = allMetrics ? Math.min(requestedMaxPoints, 120) : requestedMaxPoints;
        const series = host.withReadStore(resolved.projectRoot, store =>
          runIds.flatMap(runId => {
            const run = store.run(runId);
            const raw =
              run.ingestion === 'complete' ? metricPoints(store, run) : readLiveMetrics(store, run);
            const allMetricNames = [...new Set(raw.map(p => p.name))].sort();
            const availableMetrics = allMetricNames.slice(0, MAX_AVAILABLE_NAMES);
            const targetMetrics = allMetrics
              ? (allMetricNames.length > 0 ? allMetricNames.slice(0, MAX_METRICS_PER_RUN) : [run.spec.metric])
              : [metricFilter ?? run.spec.metric];
            const metricsTruncated = allMetrics && allMetricNames.length > MAX_METRICS_PER_RUN;
            return targetMetrics.map((targetMetric, idx) => {
              const filtered = raw
                .filter(p => p.name === targetMetric)
                .sort((a, b) => a.step - b.step);
              const sampled = downsampleSeries(filtered, maxPoints);
              return {
                run_id: run.id,
                study_id: run.study_id,
                name: run.spec.name,
                seed: run.spec.seed ?? null,
                status: run.status,
                primary_metric: run.spec.metric,
                direction: run.spec.direction,
                metric: targetMetric,
                ...(idx === 0 ? { available_metrics: availableMetrics } : {}),
                ...(metricsTruncated ? { metrics_truncated: true } : {}),
                total_points: filtered.length,
                truncated: sampled.truncated,
                points: sampled.points.map(p => ({
                  step: p.step,
                  value: p.value,
                  timestamp: p.timestamp,
                })),
              };
            });
          }),
        );
        return okTool({ project_root: resolved.projectRoot, series });
      }

      case 'mlstack_report_data': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');

        let sections: ReportEvidenceSection[] | undefined;
        if (args.sections !== undefined) {
          if (!Array.isArray(args.sections) || args.sections.length === 0) {
            return errTool('sections must be a non-empty array of valid section names');
          }
          const validSet = new Set<string>(REPORT_EVIDENCE_SECTIONS);
          const parsed: ReportEvidenceSection[] = [];
          for (const entry of args.sections) {
            if (typeof entry !== 'string' || !validSet.has(entry.trim())) {
              return errTool(
                `Invalid report section "${String(entry)}": expected one of ${REPORT_EVIDENCE_SECTIONS.join(', ')}`,
              );
            }
            parsed.push(entry.trim() as ReportEvidenceSection);
          }
          sections = parsed;
        }

        const maxPoints =
          typeof args.max_points === 'number' && Number.isFinite(args.max_points)
            ? Math.max(10, Math.min(500, Math.floor(args.max_points)))
            : 120;
        const maxRuns =
          typeof args.max_runs === 'number' && Number.isFinite(args.max_runs)
            ? Math.max(1, Math.min(200, Math.floor(args.max_runs)))
            : 60;
        const metricFilter =
          typeof args.metric === 'string' && args.metric.trim() ? args.metric.trim() : undefined;
        const baselineRunIds =
          args.baseline_run_ids !== undefined
            ? asStringArray(args.baseline_run_ids, 'baseline_run_ids')
            : undefined;
        const candidateRunIds =
          args.candidate_run_ids !== undefined
            ? asStringArray(args.candidate_run_ids, 'candidate_run_ids')
            : undefined;
        if (baselineRunIds && baselineRunIds.length > 50) {
          return errTool('baseline_run_ids may contain at most 50 run IDs');
        }
        if (candidateRunIds && candidateRunIds.length > 50) {
          return errTool('candidate_run_ids may contain at most 50 run IDs');
        }
        if ((baselineRunIds && !candidateRunIds) || (!baselineRunIds && candidateRunIds)) {
          return errTool(
            'baseline_run_ids and candidate_run_ids must both be provided together for a custom comparison',
          );
        }
        const agg =
          args.aggregation === 'best' || args.aggregation === 'mean' || args.aggregation === 'final'
            ? args.aggregation
            : 'final';

        const evidence = host.withReadStore(resolved.projectRoot, store =>
          buildStructuredReportEvidence(store, studyId, {
            sections,
            maxPoints,
            maxRuns,
            baselineRunIds,
            candidateRunIds,
            aggregation: agg,
            metric: metricFilter,
            includeLiveMetrics: true,
            sanitizeText: sanitizePublicLogText,
          }),
        );
        return okTool({
          project_root: resolved.projectRoot,
          ...evidence,
          visualization_hint:
            'Render tailored, self-contained HTML visualizations using these verified numbers via html_preview + html_render (in T3 Code) following the ml-visualization skill.',
        });
      }

      case 'mlstack_run_import': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        if (!args.run || typeof args.run !== 'object' || Array.isArray(args.run)) {
          return errTool('run object is required');
        }
        const rawInput = { ...(args.run as Record<string, unknown>) };
        const rawProv =
          typeof rawInput.evidence_provenance === 'string'
            ? rawInput.evidence_provenance.trim()
            : 'reported';
        if (rawProv === 'managed' || rawProv === 'reproduced') {
          return errTool(
            `External imports over MCP cannot claim evidence_provenance="${rawProv}". Use "reported" or "imported".`,
          );
        }
        if (rawProv !== 'reported' && rawProv !== 'imported') {
          return errTool(`evidence_provenance must be "reported" or "imported" (got "${rawProv}")`);
        }
        rawInput.schema_version = rawInput.schema_version ?? 1;
        rawInput.evidence_provenance = rawProv;
        if (Array.isArray(rawInput.source_files)) {
          for (const sf of rawInput.source_files) {
            if (typeof sf === 'string') assertNoSecretPathSegments(sf, 'Import source_file');
          }
        }
        const imported = host.withWriteStore(resolved.projectRoot, store =>
          opImportRun(store, studyId, rawInput),
        );
        return okTool({
          project_root: resolved.projectRoot,
          imported: true,
          run: evaluationRole(imported.spec) === 'validation' ? imported : { id: imported.id, protected: true },
        });
      }

      case 'mlstack_checkpoint_eval': {
        const resolved = await host.resolveProject(args);
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        if (action === 'list') {
          const studyId =
            typeof args.study_id === 'string' && args.study_id.trim() ? args.study_id.trim() : undefined;
          const runId =
            typeof args.run_id === 'string' && args.run_id.trim() ? args.run_id.trim() : undefined;
          const payload = host.withReadStore(resolved.projectRoot, store => {
            let runs = store.list<Run>('runs');
            if (studyId) runs = runs.filter(r => r.study_id === studyId);
            const targetRuns = runId ? [store.run(runId)] : runs;
            const checkpoints = targetRuns.flatMap(r =>
              listRunCheckpoints(store, r.id).map(cp => ({
                ...cp,
                integrity: verifyCheckpointRef(store, cp),
                run_name: r.spec.name,
              })),
            );
            const evalRuns = runs
              .filter(r => r.spec.job_kind === 'eval')
              .map(r => ({
                run_id: r.id,
                name: r.spec.name,
                status: r.status,
                parent_run_id: r.parent_run_id ?? null,
                checkpoint_ref: r.spec.checkpoint_ref ?? null,
                metric: r.spec.metric,
              }));
            return { project_root: resolved.projectRoot, checkpoints, eval_runs: evalRuns };
          });
          return okTool(payload);
        }

        if (action === 'propose') {
          const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
          const sourceRunId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
          const step = typeof args.checkpoint_step === 'number' ? args.checkpoint_step : NaN;
          if (!studyId || !sourceRunId || !Number.isInteger(step)) {
            return errTool('study_id, run_id, and integer checkpoint_step are required for action="propose"');
          }
          const proposed = host.withWriteStore(resolved.projectRoot, store => {
            const sourceRun = store.run(sourceRunId);
            if (sourceRun.study_id !== studyId) {
              throw new Error(`Source run ${sourceRunId} belongs to study ${sourceRun.study_id}, not ${studyId}`);
            }
            const cps = listRunCheckpoints(store, sourceRunId);
            const matched = cps.find(c => c.step === step);
            if (!matched) {
              throw new Error(`No saved checkpoint at step ${step} for run ${sourceRunId}`);
            }
            const integrity = verifyCheckpointRef(store, matched);
            if (integrity !== 'verified') {
              throw new Error(`Checkpoint at step ${step} failed integrity check (${integrity})`);
            }
            const spec = validateSpec({
              name: args.name,
              command: args.command,
              job_kind: 'eval',
              checkpoint_ref: matched,
              parent_run_id: sourceRunId,
              metric: args.metric,
              direction: args.direction,
              protocol: args.protocol,
              ...(args.split_digest !== undefined ? { split_digest: args.split_digest } : {}),
              ...(args.split_role !== undefined ? { split_role: args.split_role } : {}),
              timeout_seconds: args.timeout_seconds ?? 300,
              ...(args.metrics_file !== undefined ? { metrics_file: args.metrics_file } : {}),
              ...(args.metrics_regex !== undefined ? { metrics_regex: args.metrics_regex } : {}),
              ...(args.source_files !== undefined ? { source_files: args.source_files } : {}),
            });
            return opProposeRun(store, studyId, spec as unknown as Record<string, unknown>, {
              autonomousMode: false,
            });
          });
          const approveAndLaunchArgv = [
            process.execPath,
            host.mlctlEntrypoint,
            'run',
            'approve',
            proposed.id,
            '--project',
            resolved.projectRoot,
            '--dialog',
            '--launch',
          ];
          return okTool({
            project_root: resolved.projectRoot,
            proposed: true,
            approved: false,
            launched: false,
            run_id: proposed.id,
            study_id: proposed.study_id,
            checkpoint_ref: proposed.spec.checkpoint_ref ?? null,
            human_approval: {
              required: true,
              argv: approveAndLaunchArgv,
              note: 'Standalone checkpoint evaluation run proposed. Explicit human confirmation via --dialog --launch is required.',
            },
          });
        }
        return errTool(`Unsupported checkpoint_eval action: ${action}`);
      }

      case 'mlstack_run_cancel': {
        const resolved = await host.resolveProject(args);
        const runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
        if (!runId) return errTool('run_id is required');
        const job = host.withWriteStore(resolved.projectRoot, store => {
          // Reconcile stale queued/dead jobs before accepting cancellation so dead workers fail honestly.
          reconcile(store);
          return requestCancellation(store, runId);
        });
        return okTool({
          project_root: resolved.projectRoot,
          run_id: runId,
          cancel_requested: job.cancel_requested,
          status: job.status,
          note: 'Cooperative cancellation requested; poll mlstack_run_show until settled.',
          job,
        });
      }

      case 'mlstack_compare': {
        const resolved = await host.resolveProject(args);
        const baselineIds = asStringArray(args.baseline_run_ids, 'baseline_run_ids');
        const candidateIds = asStringArray(args.candidate_run_ids, 'candidate_run_ids');
        const agg =
          args.aggregation === 'best' || args.aggregation === 'mean' || args.aggregation === 'final'
            ? args.aggregation
            : 'final';
        const studyFilter =
          typeof args.study_id === 'string' && args.study_id.trim() ? args.study_id.trim() : null;
        const comparison = host.withReadStore(resolved.projectRoot, store => {
          if (studyFilter) {
            for (const rid of [...baselineIds, ...candidateIds]) {
              const r = store.run(rid);
              if (r.study_id !== studyFilter) {
                throw new Error(`Run ${rid} does not belong to study ${studyFilter}`);
              }
            }
          }
          const raw = compareRunsStatistical(store, baselineIds, candidateIds, { aggregation: agg });
          const nameOf = (rid: string) => {
            try {
              return store.run(rid).spec.name;
            } catch {
              return null;
            }
          };
          return {
            ...raw,
            baseline_values: raw.baseline_values.map(v => ({ ...v, name: nameOf(v.run_id) })),
            candidate_values: raw.candidate_values.map(v => ({ ...v, name: nameOf(v.run_id) })),
          };
        });
        return okTool({ project_root: resolved.projectRoot, ...comparison });
      }

      case 'mlstack_decision_preview': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const candidateRunId =
          typeof args.candidate_run_id === 'string' && args.candidate_run_id.trim()
            ? args.candidate_run_id.trim()
            : undefined;
        const fullPatch = args.full_patch === true;
        const charLimit = fullPatch ? MAX_FULL_DIFF_PATCH_CHARS : MAX_DIFF_PATCH_CHARS;
        const payload = host.withReadStore(resolved.projectRoot, store => {
          if (candidateRunId && store.run(candidateRunId).study_id !== studyId) {
            throw new Error(`Run ${candidateRunId} does not belong to study ${studyId}`);
          }
          const preview = buildDecisionReportPreview(store, studyId, {
            candidateRunId,
            writePatch: false,
          });
          const promotable = opFindPromotableCandidates(store, studyId);
          const sanitizedPatch =
            preview.patch !== null ? sanitizePublicLogText(preview.patch) : null;
          const patchBytes = sanitizedPatch !== null ? Buffer.byteLength(sanitizedPatch, 'utf8') : 0;
          const patchTruncated = Boolean(
            sanitizedPatch && sanitizedPatch.length > charLimit,
          );
          const finalPatch = patchTruncated
            ? sanitizedPatch!.slice(0, charLimit)
            : sanitizedPatch;
          return {
            project_root: resolved.projectRoot,
            read_only: true,
            untrusted_output: true,
            report: preview.report,
            promotable_candidates: promotable.candidates,
            patch: finalPatch,
            patch_truncated: patchTruncated,
            patch_bytes: patchBytes,
            patch_returned_bytes: finalPatch !== null ? Buffer.byteLength(finalPatch, 'utf8') : 0,
          };
        });
        return okTool(payload);
      }

      case 'mlstack_run_diff': {
        const resolved = await host.resolveProject(args);
        const runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
        if (!runId) return errTool('run_id is required');
        const full = args.full === true;
        const charLimit = full ? MAX_FULL_DIFF_PATCH_CHARS : MAX_DIFF_PATCH_CHARS;
        const diff = host.withReadStore(resolved.projectRoot, store =>
          opRunDiff(store, runId, { full, maxBytes: full ? MAX_FULL_DIFF_PATCH_CHARS : 256 * 1024 }),
        );
        const sanitizedPatch = diff.patch !== null ? sanitizePublicLogText(diff.patch) : null;
        const slicedByChars = Boolean(sanitizedPatch && sanitizedPatch.length > charLimit);
        const patchTruncated = Boolean(diff.patch_truncated || slicedByChars);
        const finalPatch = slicedByChars ? sanitizedPatch!.slice(0, charLimit) : sanitizedPatch;
        return okTool({
          project_root: resolved.projectRoot,
          untrusted_output: true,
          ...diff,
          patch: finalPatch,
          patch_truncated: patchTruncated,
          patch_bytes: diff.patch_bytes,
          patch_returned_bytes: finalPatch !== null ? Buffer.byteLength(finalPatch, 'utf8') : 0,
        });
      }

      case 'mlstack_logs': {
        const resolved = await host.resolveProject(args);
        const runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
        if (!runId) return errTool('run_id is required');
        const tailBytes =
          typeof args.tail_bytes === 'number' && Number.isFinite(args.tail_bytes)
            ? Math.max(256, Math.min(32_768, Math.floor(args.tail_bytes)))
            : 4096;
        const logs = host.withReadStore(resolved.projectRoot, store => {
          const raw = opRunLogs(store, runId, tailBytes);
          return {
            project_root: resolved.projectRoot,
            untrusted_output: true,
            run_id: raw.run_id,
            status: raw.status,
            stdout: sanitizeLogStream(raw.stdout),
            stderr: sanitizeLogStream(raw.stderr),
            supervisor: sanitizeLogStream(raw.supervisor),
            ...(raw.live_metrics ? { live_metrics: raw.live_metrics } : {}),
          };
        });
        return okTool(logs);
      }

      case 'mlstack_events': {
        const resolved = await host.resolveProject(args);
        const aggregateId =
          typeof args.aggregate_id === 'string' && args.aggregate_id.trim()
            ? args.aggregate_id.trim()
            : undefined;
        const runId =
          typeof args.run_id === 'string' && args.run_id.trim() ? args.run_id.trim() : undefined;
        const type =
          typeof args.type === 'string' && args.type.trim() ? args.type.trim() : undefined;
        const sinceSeq =
          typeof args.since_seq === 'number' && Number.isFinite(args.since_seq)
            ? Math.max(0, Math.floor(args.since_seq))
            : undefined;
        const limit =
          typeof args.limit === 'number' && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(200, Math.floor(args.limit)))
            : 50;
        const payload = host.withReadStore(resolved.projectRoot, store => {
          const ev = opListEvents(store, {
            limit,
            since_seq: sinceSeq,
            aggregate_id: aggregateId ?? runId,
            type,
          });
          const sinks = opSinkStatus(store, runId);
          return {
            project_root: resolved.projectRoot,
            untrusted_output: true,
            count: ev.count,
            events: ev.events.map(e => ({
              ...e,
              payload: researchEventPayload(store, e),
            })),
            sinks,
          };
        });
        return okTool(payload);
      }

      case 'mlstack_challenge_status': {
        const resolved = await host.resolveProject(args);
        const challengeId = typeof args.challenge_id === 'string' ? args.challenge_id.trim() : '';
        if (!challengeId) return errTool('challenge_id is required');
        const payload = host.withReadStore(resolved.projectRoot, store => {
          const record = getRemoteApprovalChallenge(store, challengeId) as
            | (ReturnType<typeof getRemoteApprovalChallenge> & {
                superseded_at?: string | null;
                superseded_by_challenge_id?: string | null;
              })
            | null;
          if (!record) {
            return {
              project_root: resolved.projectRoot,
              challenge_id: challengeId,
              found: false,
              state: 'not_found' as const,
            };
          }
          const ch = record.challenge;
          const nowMs = Date.now();
          const expiresMs = Date.parse(ch.expires_at);
          const supersededAt = record.superseded_at ?? null;
          const supersededBy = record.superseded_by_challenge_id ?? null;
          let state: 'consumed' | 'superseded' | 'expired' | 'pending';
          if (record.consumed_at) {
            state = 'consumed';
          } else if (supersededAt) {
            state = 'superseded';
          } else if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
            state = 'expired';
          } else {
            state = 'pending';
          }
          const remainingSeconds =
            state === 'pending' && Number.isFinite(expiresMs)
              ? Math.max(0, Math.ceil((expiresMs - nowMs) / 1000))
              : 0;
          let targetStatus: string | null = null;
          let jobId: string | null = null;
          try {
            if (ch.action === 'run_launch' || ch.action === 'study_apply') {
              const targetRun = store.run(ch.target_id);
              targetStatus = targetRun.status;
              jobId = store.jobFor(targetRun.id)?.id ?? null;
            } else {
              const targetStudy = store.study(ch.target_id);
              targetStatus = targetStudy.status ?? 'active';
            }
          } catch {
            /* Target may have been omitted or not yet visible; keep null. */
          }
          return {
            project_root: resolved.projectRoot,
            challenge_id: ch.challenge_id,
            found: true,
            state,
            action: ch.action,
            study_id: ch.study_id,
            target_id: ch.target_id,
            protocol_epoch: ch.protocol_epoch,
            machine_id: ch.machine_id,
            issued_at: ch.issued_at,
            expires_at: ch.expires_at,
            remaining_seconds: remainingSeconds,
            consumed_at: record.consumed_at,
            superseded_at: supersededAt,
            superseded_by_challenge_id: supersededBy,
            summary: ch.summary,
            target_status: targetStatus,
            job_id: jobId,
          };
        });
        return okTool(payload);
      }

      case 'mlstack_run_diagnostics': {
        const resolved = await host.resolveProject(args);
        const runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
        if (!runId) return errTool('run_id is required');
        const includeWorstExamples = args.include_worst_examples === true;
        const payload = host.withReadStore(resolved.projectRoot, store => {
          const run = store.run(runId);
          const job = store.jobFor(runId) ?? null;
          const diag = run.diagnostics ?? null;
          const rawSlices = diag?.error_slices ?? null;
          const mapSlice = (slice: NonNullable<typeof rawSlices>['slices'][number]) => {
            const rawExamples = Array.isArray(slice.worst_examples) ? slice.worst_examples : [];
            return {
              slice: sanitizePublicLogText(slice.slice),
              metric: sanitizePublicLogText(slice.metric),
              value: slice.value,
              count: slice.count,
              worst_examples_count: rawExamples.length,
              ...(includeWorstExamples
                ? {
                    worst_examples: rawExamples.slice(0, 3).map(ex => sanitizePublicLogText(ex)),
                  }
                : { worst_examples_omitted: rawExamples.length > 0 }),
            };
          };
          const errorSlicesSummary = rawSlices
            ? {
                source_path: rawSlices.source_path
                  ? sanitizePublicLogText(rawSlices.source_path)
                  : undefined,
                total_slices: rawSlices.slices.length,
                slices: rawSlices.slices.map(mapSlice),
                worst_slices: rawSlices.worst_slices.map(mapSlice),
              }
            : null;
          const aggIds = [run.id, ...(job ? [job.id] : [])];
          const recentEvents = store.eventsForAggregates(aggIds, { limit: 30 }).events;
          const watchdogEvents = recentEvents
            .filter(e => /watchdog|stall|nan|inf|oom|fail|cancel|timeout/i.test(e.type))
            .map(e => ({ ...e, payload: researchEventPayload(store, e) }));
          const cleanDiagnostics = diag
            ? {
                ...diag,
                error_slices: undefined,
              }
            : null;
          return {
            project_root: resolved.projectRoot,
            untrusted_output: true,
            run_id: run.id,
            study_id: run.study_id,
            name: run.spec.name,
            status: run.status,
            protocol_epoch: run.protocol_epoch ?? 1,
            outcomes: {
              process: {
                status: run.status,
                exit_code: job?.exit_code ?? null,
                signal: job?.signal ?? null,
                reason: job?.reason ?? null,
              },
              metrics: {
                ingestion: run.ingestion,
                error: run.ingestion_error ?? null,
              },
              artifacts: {
                status: run.capture?.status ?? (run.capture_error ? 'error' : 'not_captured'),
                captured: Boolean(run.capture && run.capture.status !== 'error' && !run.capture_error),
                error: run.capture_error ?? null,
                errors: run.capture?.errors ?? [],
              },
              sink: {
                mlflow: run.mlflow ?? null,
                mlflow_error: run.mlflow_error ?? null,
                sink_status: run.sink_status ?? {},
              },
            },
            diagnostics: cleanDiagnostics,
            error_slices_summary: errorSlicesSummary,
            watchdog_events: watchdogEvents,
          };
        });
        return okTool(payload);
      }

      case 'mlstack_study_delta': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const sinceSeq =
          typeof args.since_seq === 'number' && Number.isFinite(args.since_seq)
            ? Math.max(0, Math.floor(args.since_seq))
            : undefined;
        const limit =
          typeof args.limit === 'number' && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(200, Math.floor(args.limit)))
            : 50;

        let controllerReachability:
          | 'running'
          | 'paused'
          | 'idle'
          | 'unregistered'
          | 'unreachable'
          | 'unknown' = 'unknown';
        let autoModeState: Record<string, unknown> | null = null;
        if (host.getAutoModeStatus) {
          try {
            const snap = await host.getAutoModeStatus(resolved.projectRoot, studyId);
            if (!snap || !snap.daemon_running) {
              controllerReachability = 'unreachable';
            } else if (!snap.project_registered) {
              controllerReachability = 'unregistered';
            } else {
              autoModeState = snap.auto_mode ?? null;
              const stateStr = typeof autoModeState?.state === 'string' ? autoModeState.state : '';
              const loopActive = Boolean(
                autoModeState &&
                  (autoModeState.loop_active === true ||
                    autoModeState.running === true ||
                    stateStr === 'running' ||
                    stateStr === 'stopping'),
              );
              if (stateStr === 'paused' || stateStr === 'paused_awaiting_approval') {
                controllerReachability = 'paused';
              } else if (loopActive) {
                controllerReachability = 'running';
              } else {
                controllerReachability = 'idle';
              }
            }
          } catch {
            controllerReachability = 'unknown';
          }
        }

        const payload = host.withReadStore(resolved.projectRoot, store => {
          const study = store.study(studyId);
          const runs = store.runsForStudy(studyId);
          const jobs: Job[] = [];
          for (const r of runs) {
            const j = store.jobFor(r.id);
            if (j) jobs.push(j);
          }
          const aggIds = [
            studyId,
            ...(study.root_run_id ? [study.root_run_id] : []),
            ...runs.map(r => r.id),
            ...jobs.map(j => j.id),
          ];
          const delta = store.eventsForAggregates(aggIds, { since_seq: sinceSeq, limit });
          const nextSeq =
            delta.events.length > 0
              ? delta.events[delta.events.length - 1]!.seq
              : (sinceSeq ?? delta.high_water_seq);
          const nowMs = Date.now();
          const activeJobs = runs
            .filter(r => r.status === 'active')
            .map(r => {
              const j = store.jobFor(r.id) ?? null;
              const lastTs =
                (j as (Job & { last_telemetry_at?: string; heartbeat_at?: string }) | null)
                  ?.last_telemetry_at ??
                (j as (Job & { heartbeat_at?: string }) | null)?.heartbeat_at ??
                j?.started_at ??
                r.created_at;
              const parsedTs = lastTs ? Date.parse(lastTs) : NaN;
              const ageSec = Number.isFinite(parsedTs)
                ? Math.max(0, Math.round((nowMs - parsedTs) / 1000))
                : null;
              return {
                run_id: r.id,
                run_name: r.spec.name,
                job_id: j?.id ?? null,
                status: j?.status ?? r.status,
                started_at: j?.started_at ?? r.created_at,
                last_activity_at: lastTs ?? null,
                heartbeat_age_sec: ageSec,
                stale_heartbeat: ageSec !== null && ageSec > 120,
              };
            });
          const budget = study.mode === 'autonomous' ? studyBudgetUsage(store, studyId) : null;
          const runCounts = countRunStatuses(runs);
          const alerts: Array<{ code: string; severity: 'warn' | 'err'; message: string }> = [];
          for (const aj of activeJobs) {
            if (aj.stale_heartbeat) {
              alerts.push({
                code: 'stale_heartbeat',
                severity: 'warn',
                message: `Active run ${aj.run_id} has no recorded activity for ${aj.heartbeat_age_sec}s.`,
              });
            }
          }
          if (study.pending_unlock) {
            alerts.push({
              code: 'pending_unlock',
              severity: 'warn',
              message: `Study is awaiting human approval for protocol unlock ${study.pending_unlock.id}.`,
            });
          }
          if (budget && study.config?.max_runs && budget.runs_used / study.config.max_runs >= 0.8) {
            alerts.push({
              code: 'budget_high',
              severity: 'warn',
              message: `Run budget ${budget.runs_used}/${study.config.max_runs} (>=80%) consumed.`,
            });
          }
          const failedEvents = delta.events.filter(e => {
            if (/failed|watchdog|error|unreconciled/i.test(e.type)) return true;
            if (e.type === 'job.exited' && e.payload && typeof e.payload === 'object') {
              const p = e.payload as { code?: unknown; exit_code?: unknown; signal?: unknown };
              const exitCode = typeof p.code === 'number' ? p.code : p.exit_code;
              if ((typeof exitCode === 'number' && exitCode !== 0) || p.signal != null) {
                return true;
              }
            }
            return false;
          });
          if (failedEvents.length > 0) {
            alerts.push({
              code: 'failure_events_in_delta',
              severity: 'err',
              message: `${failedEvents.length} failure/crash/watchdog event(s) recorded since seq ${sinceSeq ?? 0}.`,
            });
          }
          return {
            project_root: resolved.projectRoot,
            untrusted_output: true,
            study_id: studyId,
            study_status: study.status ?? 'active',
            study_mode: study.mode ?? 'interactive',
            protocol_epoch: study.protocol_epoch ?? 1,
            since_seq: sinceSeq ?? 0,
            next_seq: nextSeq,
            high_water_seq: delta.high_water_seq,
            has_more: sinceSeq !== undefined ? delta.has_more : false,
            ...(sinceSeq === undefined && delta.has_more ? { has_older: true } : {}),
            event_count: delta.events.length,
            events: delta.events.map(e => ({ ...e, payload: researchEventPayload(store, e) })),
            controller_reachability: controllerReachability,
            auto_mode: autoModeState,
            active_jobs: activeJobs,
            run_status_counts: runCounts,
            budget_usage: budget,
            primary_result: dashboardPrimaryResult(store, study),
            pending_unlock: study.pending_unlock ?? null,
            alerts,
          };
        });
        return okTool(payload);
      }

      case 'mlstack_study_next_packet': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const detail: 'compact' | 'standard' = args.detail === 'standard' ? 'standard' : 'compact';
        const maxBytes =
          typeof args.max_bytes === 'number' && Number.isFinite(args.max_bytes)
            ? Math.max(2048, Math.min(65536, Math.floor(args.max_bytes)))
            : 16384;

        const payload = host.withReadStore(resolved.projectRoot, store => {
          const packet = buildStudyStatePacket(store, studyId, {
            promptAudience: 'agent',
            maxDiffBytes: detail === 'standard' ? 3000 : 1200,
            maxSummaryBytes: detail === 'standard' ? 3000 : 1200,
          });
          const runs = store.runsForStudy(studyId);
          const aggIds = [studyId, ...runs.map(r => r.id)];
          const highWaterSeq = store.eventsForAggregates(aggIds, { limit: 1 }).high_water_seq;
          const nowMs = Date.now();
          const allUnconsumed = (packet.steering_notes ?? []).filter(note => {
            const exp = (note as SteeringNote & { expires_at?: string | null }).expires_at;
            if (exp && Number.isFinite(Date.parse(exp)) && nowMs > Date.parse(exp)) return false;
            return true;
          });
          const humanSteeringNotes = allUnconsumed.filter(
            n => ((n as SteeringNote & { source?: string }).source ?? 'human') === 'human',
          );
          const advisoryNotes = allUnconsumed
            .filter(n => (n as SteeringNote & { source?: string }).source === 'agent_advisory')
            .map(n => ({
              ...n,
              author: sanitizePublicLogText(n.author).slice(0, 64),
              note: sanitizePublicLogText(n.note).slice(0, 2000),
            }));

          const snapshotId = createHash('sha256')
            .update(
              JSON.stringify({
                study_id: packet.study.id,
                epoch: packet.study.protocol_epoch,
                total_runs: packet.total_runs_in_study,
                high_water_seq: highWaterSeq,
                best_run_id: packet.best_run?.id ?? null,
                latest_run_id: packet.latest_run?.id ?? null,
              }),
            )
            .digest('hex')
            .slice(0, 16);

          const sanitizedLatest = packet.latest_run
            ? {
                ...packet.latest_run,
                error_excerpt: packet.latest_run.error_excerpt
                  ? sanitizePublicLogText(packet.latest_run.error_excerpt)
                  : null,
                diff_excerpt: packet.latest_run.diff_excerpt
                  ? sanitizePublicLogText(packet.latest_run.diff_excerpt)
                  : null,
                diagnostics: packet.latest_run.diagnostics
                  ? {
                      ...packet.latest_run.diagnostics,
                      error_slices: undefined,
                    }
                  : null,
              }
            : null;

          const compactSlicedTree = detail === 'compact' && packet.runs_tree.length > 12;
          const truncatedFields: string[] = compactSlicedTree ? ['runs_tree'] : [];
          const projected: Record<string, unknown> = {
            project_root: resolved.projectRoot,
            untrusted_output: true,
            schema_version: packet.schema_version,
            snapshot_id: snapshotId,
            high_water_seq: highWaterSeq,
            detail,
            iteration: packet.iteration,
            can_continue: packet.can_continue,
            next_action: packet.next_action,
            next_action_reason: packet.next_action_reason,
            study: packet.study,
            research: packet.research,
            locks_and_budget: packet.locks_and_budget,
            active_run_ids: packet.active_run_ids,
            slot_pool: packet.slot_pool ?? null,
            human_steering_notes: humanSteeringNotes,
            advisory_notes: advisoryNotes,
            recent_checkpoints: packet.recent_checkpoints ?? [],
            best_run: packet.best_run,
            latest_run: sanitizedLatest,
            total_runs_in_study: packet.total_runs_in_study,
            runs_tree_truncated: Boolean(packet.runs_tree_truncated || compactSlicedTree),
            runs_tree: detail === 'compact' ? packet.runs_tree.slice(0, 12) : packet.runs_tree,
            promotable_candidates: packet.promotable_candidates,
            ...(packet.budget_summary ? { budget_summary: packet.budget_summary } : {}),
            search_guidance: packet.search_guidance,
            eval_peeks: packet.eval_peeks,
            research_summary: packet.research_summary
              ? sanitizePublicLogText(packet.research_summary)
              : null,
            truncated: compactSlicedTree,
            truncated_fields: truncatedFields,
          };

          return enforcePacketByteBudget(projected, maxBytes);
        });
        return okTool(payload, { maxSummaryBytes: Math.min(1024, maxBytes) });
      }

      case 'mlstack_decision_report': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const candidateRunId =
          typeof args.candidate_run_id === 'string' && args.candidate_run_id.trim()
            ? args.candidate_run_id.trim()
            : undefined;
        const result = host.withWriteStore(resolved.projectRoot, store => {
          if (candidateRunId && store.run(candidateRunId).study_id !== studyId) {
            throw new Error(`Run ${candidateRunId} does not belong to study ${studyId}`);
          }
          const written = opStudyDecisionReport(store, studyId, { runId: candidateRunId });
          const study = store.study(studyId);
          const recId = written.report.recommended_run?.id ?? null;
          const canApply = Boolean(
            recId &&
              study.mode === 'autonomous' &&
              study.base_ref &&
              store.run(recId).worktree_branch,
          );
          const applyArgv = canApply && recId
            ? [
                process.execPath,
                host.mlctlEntrypoint,
                'study',
                'apply',
                studyId,
                '--run',
                recId,
                '--project',
                resolved.projectRoot,
                '--dialog',
              ]
            : null;
          const remoteApply =
            canApply && recId
              ? maybeMintRemoteApproval(store, {
                  action: 'study_apply',
                  targetId: recId,
                  studyId,
                })
              : null;
          return {
            project_root: resolved.projectRoot,
            untrusted_output: true,
            markdown_path: written.markdown_path,
            patch_path: written.patch_path,
            report: written.report,
            human_apply: applyArgv
              ? {
                  required: true,
                  eligible: true,
                  argv: applyArgv,
                  ...(remoteApply ?? {}),
                  note: 'Branch apply is human-only and requires confirming the diff via `mlctl study apply ... --dialog`.',
                }
              : {
                  required: true,
                  eligible: false,
                  argv: null,
                  note: 'Branch apply requires an autonomous study with a Git base_ref and a recommended candidate run with a worktree branch.',
                },
          };
        });
        return okTool(result);
      }

      case 'mlstack_memory': {
        const resolved = await host.resolveProject(args);
        const mem = host.projectMemory;
        if (!mem) {
          return errTool('Project memory extension is not registered in this MCP host');
        }
        const action = typeof args.action === 'string' ? args.action.trim() : '';
        if (action === 'list') {
          const records = await mem.list(resolved.projectRoot);
          return okTool({
            project_root: resolved.projectRoot,
            scope: 'project',
            count: records.length,
            records: records.map(r => ({ ...r, text: sanitizePublicLogText(r.text) })),
          });
        }
        if (action === 'search') {
          const query = typeof args.query === 'string' ? args.query.trim() : '';
          if (!query) return errTool('query is required for action="search"');
          const records = await mem.search(resolved.projectRoot, query);
          return okTool({
            project_root: resolved.projectRoot,
            scope: 'project',
            query,
            count: records.length,
            records: records.map(r => ({ ...r, text: sanitizePublicLogText(r.text) })),
          });
        }
        if (action === 'add') {
          const key = typeof args.key === 'string' ? args.key.trim() : '';
          const text = typeof args.text === 'string' ? args.text.trim() : '';
          if (!key || !text) return errTool('key and text are required for action="add"');
          let source = 'mcp';
          if (args.evidence_run_ids !== undefined) {
            const runIds = asStringArray(args.evidence_run_ids, 'evidence_run_ids');
            host.withReadStore(resolved.projectRoot, store => {
              for (const rid of runIds) store.run(rid);
            });
            source = `mcp:runs=${runIds.join(',')}`;
          }
          const ack = await mem.add(resolved.projectRoot, { key, text, source });
          if (!ack.ok) return errTool(ack.error ?? 'Failed to record project memory');
          return okTool({
            project_root: resolved.projectRoot,
            scope: 'project',
            record: ack.record,
          });
        }
        return errTool(`Unsupported memory action: ${action}`);
      }

      case 'mlstack_study_report': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const action = typeof args.action === 'string' && args.action.trim() ? args.action.trim() : 'export';
        if (action === 'list') {
          const listed = host.withReadStore(resolved.projectRoot, store =>
            opListStudyReports(store, studyId),
          );
          return okTool({ project_root: resolved.projectRoot, ...listed });
        }
        if (action !== 'export') {
          return errTool(`Unsupported study_report action: ${action}`);
        }
        const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : undefined;
        const result = host.withReadStore(resolved.projectRoot, store =>
          opStudyReport(store, studyId, undefined, name ? { name } : undefined),
        );
        return okTool({
          project_root: resolved.projectRoot,
          study_id: result.study_id,
          path: result.out_path,
          bytes: result.bytes,
          runs_included: result.runs_included,
          generated_at: result.generated_at,
          evidence_digest: result.evidence_digest,
          ...(result.name ? { name: result.name } : {}),
          hint: 'Self-contained offline HTML5 report written with embedded provenance manifest. In T3 Code, render it inline via html_preview and html_render; in Antigravity or CLI, share the file path.',
        });
      }

      case 'mlstack_dataset_inspect': {
        const resolved = await host.resolveProject(args);
        const rawPath = typeof args.path === 'string' ? args.path : '';
        const sampleRows = typeof args.sample_rows === 'number' ? args.sample_rows : 5;
        const inspected = inspectProjectDataset(resolved.projectRoot, rawPath, sampleRows);
        return okTool({ project_root: resolved.projectRoot, ...inspected });
      }

      case 'mlstack_workspace_files': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' && args.study_id.trim() ? args.study_id.trim() : undefined;
        const rawScope = typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim() : undefined;
        if (rawScope && rawScope !== 'mutable' && rawScope !== 'immutable' && rawScope !== 'all') {
          return errTool('scope must be mutable, immutable, or all');
        }
        const subdir = typeof args.subdir === 'string' && args.subdir.trim() ? args.subdir.trim() : undefined;
        const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined;
        const study = studyId ? host.withReadStore(resolved.projectRoot, store => store.study(studyId)) : null;
        const listed = listScopedWorkspaceFiles(resolved.projectRoot, {
          study,
          scope: rawScope as WorkspaceFileScope | undefined,
          subdir,
          limit,
        });
        return okTool({
          project_root: resolved.projectRoot,
          ...(studyId ? { study_id: studyId } : {}),
          ...listed,
        });
      }

      case 'mlstack_workspace_diff': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' && args.study_id.trim() ? args.study_id.trim() : undefined;
        const pathArg = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
        const maxBytes = typeof args.max_bytes === 'number' && Number.isFinite(args.max_bytes) ? args.max_bytes : undefined;
        const study = studyId ? host.withReadStore(resolved.projectRoot, store => store.study(studyId)) : null;
        const diff = diffScopedWorkspace(resolved.projectRoot, {
          study,
          path: pathArg,
          maxBytes,
        });
        return okTool({
          project_root: resolved.projectRoot,
          ...(studyId ? { study_id: studyId } : {}),
          ...diff,
        });
      }

      default:
        return errTool(`Unhandled MCP tool: ${canonicalToolName}`);
    }
  } catch (error) {
    return errTool(error instanceof Error ? error.message : String(error));
  }
}
