import { validateSpec } from '@mlstack/contracts';
import {
  evaluateStudyReadiness,
  metricPoints,
  readLiveMetrics,
  reconcile,
  requestCancellation,
  type Run,
} from '@mlstack/engine';
import { buildDecisionReportPreview, compareRunsStatistical } from '@mlstack/autonomy';
import { inspectMachineDoctor } from '../doctor.js';
import {
  opCreateStudy,
  opFindPromotableCandidates,
  opListEvents,
  opListRuns,
  opProposeRun,
  opRunDiff,
  opRunLogs,
  opRunTree,
  opShowRun,
  opShowStudy,
  opSinkStatus,
  opStatus,
  opStudyReport,
} from '../operations.js';
import { sanitizeLogStream, sanitizePublicLogText } from '../log-sanitize.js';
import {
  listMcpAppResources,
  MCP_APP_EXTENSION_ID,
  readMcpAppResource,
} from './apps/index.js';
import {
  assertSafeMcpCatalog,
  buildCoreMcpTools,
  FORBIDDEN_APPROVAL_TOOL_RE,
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  type McpJsonRpcRequest,
  type McpJsonRpcResponse,
  type McpToolDefinition,
} from './catalog.js';
import { inspectProjectDataset } from './dataset.js';
import type { McpHost } from './host.js';

const MAX_WAIT_SECONDS = 50;
const MAX_DIFF_PATCH_CHARS = 64 * 1024;
const MAX_RETURNED_METRIC_POINTS = 250;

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

function isRunSettled(run: Run): boolean {
  if (run.status === 'active') return false;
  if (run.status === 'proposed' || run.status === 'approved' || run.status === 'unknown') {
    return true;
  }
  if (run.ingestion === 'pending') return false;
  // Managed terminal runs commit artifact capture in a second transaction right after ingest;
  // wait for capture or capture_error so callers don't observe a transient "not_captured" race.
  if (run.kind === 'managed' && !run.capture && !run.capture_error) {
    return false;
  }
  return true;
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
  const tools = [
    ...buildCoreMcpTools({ requireProjectRoot: host.requireProjectRoot }),
    ...(host.extraTools ?? []),
  ];
  assertSafeMcpCatalog(tools);
  return tools;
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
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: negotiateProtocolVersion(rawReq.params),
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
          extensions: {
            [MCP_APP_EXTENSION_ID]: {},
          },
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
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: listMcpAppResources(),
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
    const resource = readMcpAppResource(uri);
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

  const okTool = (payload: unknown): McpJsonRpcResponse => ({
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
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
          return {
            initialized: true,
            project_root: resolved.projectRoot,
            ...status,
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

      case 'mlstack_study_show': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const runsLimit =
          typeof args.runs_limit === 'number' && Number.isFinite(args.runs_limit)
            ? Math.max(1, Math.min(50, Math.floor(args.runs_limit)))
            : 20;
        const data = host.withReadStore(resolved.projectRoot, store => {
          const detail = opShowStudy(store, studyId);
          const readiness = evaluateStudyReadiness(store, studyId);
          const runs = opListRuns(store, { studyId, limit: runsLimit });
          const activeJobs = runs.runs.filter(r => r.status === 'active').map(r => r.id);
          return { detail, readiness, runs, activeJobs };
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
          ...data.detail,
          readiness: data.readiness,
          recent_runs: data.runs.runs,
          total_runs: data.runs.total,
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
        const study = host.withWriteStore(resolved.projectRoot, store =>
          opCreateStudy(store, { title, hypothesis, mode: 'interactive' }),
        );
        return okTool({ project_root: resolved.projectRoot, study });
      }

      case 'mlstack_run_propose': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const spec = validateSpec({
          name: args.name,
          command: args.command,
          ...(args.eval_command !== undefined ? { eval_command: args.eval_command } : {}),
          metric: args.metric,
          direction: args.direction,
          protocol: args.protocol,
          timeout_seconds: args.timeout_seconds ?? 300,
          ...(args.metrics_file !== undefined ? { metrics_file: args.metrics_file } : {}),
          ...(args.metrics_regex !== undefined ? { metrics_regex: args.metrics_regex } : {}),
          ...(args.artifacts !== undefined ? { artifacts: args.artifacts } : {}),
          ...(args.source_files !== undefined ? { source_files: args.source_files } : {}),
          ...(args.seed !== undefined ? { seed: args.seed } : {}),
          ...(args.parent_run_id !== undefined ? { parent_run_id: args.parent_run_id } : {}),
        });
        const proposed = host.withWriteStore(resolved.projectRoot, store =>
          opProposeRun(store, studyId, spec as unknown as Record<string, unknown>, {
            autonomousMode: false,
          }),
        );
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
          status: proposed.status,
          source_digest: proposed.provenance?.source_digest ?? null,
          human_approval: {
            required: true,
            argv: approveAndLaunchArgv,
            approve_only_argv: approveOnlyArgv,
            launch_argv: launchArgv,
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
        while (waitSec > 0 && !isRunSettled(detail.run) && Date.now() < deadline) {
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
          settled: isRunSettled(detail.run),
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
        const result = host.withReadStore(resolved.projectRoot, store => opRunTree(store, studyId));
        return okTool({ project_root: resolved.projectRoot, ...result });
      }

      case 'mlstack_run_metrics': {
        const resolved = await host.resolveProject(args);
        const runIds = asStringArray(args.run_ids, 'run_ids');
        if (runIds.length > 20) return errTool('run_ids may contain at most 20 run IDs');
        const metricFilter =
          typeof args.metric === 'string' && args.metric.trim() ? args.metric.trim() : null;
        const maxPoints =
          typeof args.max_points === 'number' && Number.isFinite(args.max_points)
            ? Math.max(10, Math.min(500, Math.floor(args.max_points)))
            : 200;
        const series = host.withReadStore(resolved.projectRoot, store =>
          runIds.map(runId => {
            const run = store.run(runId);
            const raw =
              run.ingestion === 'complete' ? metricPoints(store, run) : readLiveMetrics(store, run);
            const metricNames = [...new Set(raw.map(p => p.name))].sort();
            const targetMetric = metricFilter ?? run.spec.metric;
            const filtered = raw
              .filter(p => p.name === targetMetric)
              .sort((a, b) => a.step - b.step);
            const sampled = downsampleSeries(filtered, maxPoints);
            return {
              run_id: run.id,
              study_id: run.study_id,
              name: run.spec.name,
              status: run.status,
              primary_metric: run.spec.metric,
              direction: run.spec.direction,
              metric: targetMetric,
              available_metrics: metricNames,
              total_points: filtered.length,
              truncated: sampled.truncated,
              points: sampled.points.map(p => ({
                step: p.step,
                value: p.value,
                timestamp: p.timestamp,
              })),
            };
          }),
        );
        return okTool({ project_root: resolved.projectRoot, series });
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
          return compareRunsStatistical(store, baselineIds, candidateIds, { aggregation: agg });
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
          const patchTruncated = Boolean(
            sanitizedPatch && sanitizedPatch.length > MAX_DIFF_PATCH_CHARS,
          );
          return {
            project_root: resolved.projectRoot,
            read_only: true,
            untrusted_output: true,
            report: preview.report,
            promotable_candidates: promotable.candidates,
            patch: patchTruncated
              ? sanitizedPatch!.slice(0, MAX_DIFF_PATCH_CHARS)
              : sanitizedPatch,
            patch_truncated: patchTruncated,
          };
        });
        return okTool(payload);
      }

      case 'mlstack_run_diff': {
        const resolved = await host.resolveProject(args);
        const runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
        if (!runId) return errTool('run_id is required');
        const diff = host.withReadStore(resolved.projectRoot, store => opRunDiff(store, runId));
        const sanitizedPatch = diff.patch ? sanitizePublicLogText(diff.patch) : null;
        const patchTruncated = Boolean(sanitizedPatch && sanitizedPatch.length > MAX_DIFF_PATCH_CHARS);
        return okTool({
          project_root: resolved.projectRoot,
          untrusted_output: true,
          ...diff,
          patch: patchTruncated ? sanitizedPatch!.slice(0, MAX_DIFF_PATCH_CHARS) : sanitizedPatch,
          patch_truncated: patchTruncated,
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
              payload: sanitizeEventPayload(e.payload),
            })),
            sinks,
          };
        });
        return okTool(payload);
      }

      case 'mlstack_study_report': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const result = host.withReadStore(resolved.projectRoot, store => opStudyReport(store, studyId));
        return okTool({
          project_root: resolved.projectRoot,
          study_id: result.study_id,
          path: result.out_path,
          bytes: result.bytes,
          runs_included: result.runs_included,
          generated_at: result.generated_at,
          hint: 'Self-contained offline HTML5 report written. In T3 Code, render it inline via html_preview and html_render; in Antigravity or CLI, share the file path.',
        });
      }

      case 'mlstack_dataset_inspect': {
        const resolved = await host.resolveProject(args);
        const rawPath = typeof args.path === 'string' ? args.path : '';
        const sampleRows = typeof args.sample_rows === 'number' ? args.sample_rows : 5;
        const inspected = inspectProjectDataset(resolved.projectRoot, rawPath, sampleRows);
        return okTool({ project_root: resolved.projectRoot, ...inspected });
      }

      default:
        return errTool(`Unhandled MCP tool: ${canonicalToolName}`);
    }
  } catch (error) {
    return errTool(error instanceof Error ? error.message : String(error));
  }
}
