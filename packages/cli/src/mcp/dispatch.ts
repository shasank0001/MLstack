import { validateSpec } from '@mlstack/contracts';
import { evaluateStudyReadiness, reconcile, requestCancellation, type Run } from '@mlstack/engine';
import { compareRunsStatistical } from '@mlstack/autonomy';
import {
  opCreateStudy,
  opListRuns,
  opProposeRun,
  opRunDiff,
  opRunLogs,
  opShowRun,
  opStatus,
  opStudyReport,
} from '../operations.js';
import { sanitizeLogStream, sanitizePublicLogText } from '../log-sanitize.js';
import {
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
  return [
    ...buildCoreMcpTools({ requireProjectRoot: host.requireProjectRoot }),
    ...(host.extraTools ?? []),
  ];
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
        capabilities: { tools: { listChanged: false } },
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
        })),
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

      case 'mlstack_study_readiness': {
        const resolved = await host.resolveProject(args);
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const readiness = host.withReadStore(resolved.projectRoot, store =>
          evaluateStudyReadiness(store, studyId),
        );
        return okTool({ project_root: resolved.projectRoot, ...readiness });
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
