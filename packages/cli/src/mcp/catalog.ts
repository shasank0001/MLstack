import {
  COMPARE_VIEW_URI,
  DECISION_REPORT_URI,
  isMcpAppUriEnabled,
  LINEAGE_TREE_URI,
  RUN_CARD_URI,
  STUDY_DASHBOARD_URI,
  type McpAppUiMode,
} from './apps/index.js';

export type McpUiMode = McpAppUiMode;
export const DEFAULT_MCP_UI_MODE: McpUiMode = 'minimal';

export function parseMcpUiMode(raw: unknown): McpUiMode {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_MCP_UI_MODE;
  if (raw === 'minimal' || raw === 'full' || raw === 'none') return raw;
  throw new Error(
    `Invalid MCP UI mode "${String(raw)}": expected "minimal", "full", or "none".`,
  );
}

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26'] as const;

export const FORBIDDEN_APPROVAL_TOOL_RE =
  /(?:approve|unlock|apply|launch|exec|shell|bash|delete|rm)/i;

export const EXTERNAL_MCP_INSTRUCTIONS = [
  'MLStack manages reproducible local and remote ML experiments, metrics, artifacts, lineage, and statistical comparisons.',
  'Always pass the absolute `project_root` of the active repository on every tool call; never edit `.mlstack/` directly.',
  'Never launch training or evaluation directly via shell commands — propose runs with `mlstack_run_propose` instead.',
  'Approvals, unlocks, and branch applies require explicit human confirmation via `mlctl ... --dialog` (or `mlctl approve-remote`); never retry a declined approval in the same turn.',
  'Use `mlstack_doctor`, `mlstack_status`, `mlstack_study_show`, `mlstack_run_tree`, `mlstack_run_show`, `mlstack_run_cancel`, `mlstack_compare`, `mlstack_decision_preview`, `mlstack_run_metrics`, `mlstack_report_data`, `mlstack_run_diff`, `mlstack_logs`, `mlstack_events`, and `mlstack_study_report` to monitor and review outcomes (report exit, ingestion, capture, and sink status separately).',
  'For visual analysis and research reports, fetch deterministic evidence via `mlstack_report_data`, `mlstack_compare`, and `mlstack_run_metrics`, then render clean self-contained HTML visualizations via the host HTML viewer (`html_preview` + `html_render` in T3 Code) following the `ml-visualization` skill.',
].join('\n');

export type McpUiVisibility = 'model' | 'app';

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolUiMeta {
  ui: {
    resourceUri?: string;
    visibility: readonly McpUiVisibility[];
  };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  requiredScope: 'read' | 'write';
  annotations: McpToolAnnotations;
  _meta: McpToolUiMeta;
  inputSchema: Record<string, unknown>;
}

export interface McpJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

export interface McpJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Catalog-level safety invariant enforced whenever tools are built or advertised.
 * Guarantees no registered MCP tool ever matches FORBIDDEN_APPROVAL_TOOL_RE,
 * every tool declares explicit MCP App visibility, and write tools are never app-callable.
 */
export function assertSafeMcpCatalog(tools: readonly McpToolDefinition[]): void {
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) {
      throw new Error(`Duplicate MCP tool name in catalog: ${tool.name}`);
    }
    seen.add(tool.name);
    if (FORBIDDEN_APPROVAL_TOOL_RE.test(tool.name)) {
      throw new Error(
        `Unsafe MCP tool name "${tool.name}" matches forbidden approval/execution pattern`,
      );
    }
    const visibility = tool._meta?.ui?.visibility;
    if (!Array.isArray(visibility) || visibility.length === 0) {
      throw new Error(`MCP tool "${tool.name}" must declare explicit _meta.ui.visibility`);
    }
    if (visibility.includes('app') && (tool.requiredScope !== 'read' || !tool.annotations.readOnlyHint)) {
      throw new Error(
        `MCP tool "${tool.name}" is marked app-visible but is not strictly read-only`,
      );
    }
  }
}

function withProjectRootSchema(
  requireProjectRoot: boolean,
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> {
  const mergedProps: Record<string, unknown> = requireProjectRoot
    ? {
        project_root: {
          type: 'string',
          description: 'Absolute canonical path to the MLStack project root.',
        },
        ...properties,
      }
    : properties;
  const mergedRequired = requireProjectRoot ? ['project_root', ...required] : required;
  return {
    type: 'object',
    ...(mergedRequired.length > 0 ? { required: mergedRequired } : {}),
    properties: mergedProps,
    additionalProperties: false,
  };
}

function uiMetaForMode(
  uiMode: McpUiMode,
  visibility: readonly McpUiVisibility[],
  resourceUri?: string,
): McpToolUiMeta {
  if (resourceUri && isMcpAppUriEnabled(resourceUri, uiMode)) {
    return { ui: { resourceUri, visibility } };
  }
  return { ui: { visibility } };
}

/**
 * Core MLStack MCP tool catalog shared by `mlctl mcp` (stdio) and `mlstackd` (HTTP).
 * Strictly read-only queries, interactive/draft study operations, run proposals, and HTML report
 * generation — NEVER exposes approval, launch, unlock-approval, apply, or shell execution.
 */
export function buildCoreMcpTools(options: {
  requireProjectRoot: boolean;
  uiMode?: McpUiMode;
}): McpToolDefinition[] {
  const reqRoot = options.requireProjectRoot;
  const uiMode: McpUiMode = options.uiMode ?? DEFAULT_MCP_UI_MODE;
  const ui = (visibility: readonly McpUiVisibility[], resourceUri?: string) =>
    uiMetaForMode(uiMode, visibility, resourceUri);
  const tools: McpToolDefinition[] = [
    {
      name: 'mlstack_status',
      description:
        'Read project initialization state, studies, recent/active runs, slot pool, and next actions (read-only).',
      requiredScope: 'read',
      annotations: {
        title: 'MLStack Project Status',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: ui(['model', 'app'], STUDY_DASHBOARD_URI),
      inputSchema: withProjectRootSchema(reqRoot, {
        study_id: { type: 'string', description: 'Optional study ID filter.' },
      }),
    },
    {
      name: 'mlstack_doctor',
      description:
        'Inspect machine identity, canonical project root, git commit/branch, GPU availability, sandbox capabilities, Python environment, daemon reachability, and remote approval trust store (read-only).',
      requiredScope: 'read',
      annotations: {
        title: 'MLStack Environment Doctor',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model', 'app'] } },
      inputSchema: withProjectRootSchema(reqRoot, {}),
    },
    {
      name: 'mlstack_study_readiness',
      description: 'Evaluate the deterministic Study Contract readiness checklist for a study (read-only).',
      requiredScope: 'read',
      annotations: {
        title: 'Study Contract Readiness',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model', 'app'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
        },
        ['study_id'],
      ),
    },
    {
      name: 'mlstack_study_show',
      description:
        'Inspect full study details, Study Contract config, budget usage, GPU slot pool, readiness summary, recent runs, and side-effect-free Auto Mode controller status (read-only).',
      requiredScope: 'read',
      annotations: {
        title: 'MLStack Study Details',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: ui(['model', 'app'], STUDY_DASHBOARD_URI),
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
          runs_limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            description: 'Maximum recent runs to include (default 20).',
          },
          runs_offset: {
            type: 'integer',
            minimum: 0,
            description: 'Pagination offset into newest-first study runs (default 0).',
          },
        },
        ['study_id'],
      ),
    },
    {
      name: 'mlstack_study_create',
      description:
        'Create a new interactive study or draft an unapproved autonomous Study Contract (never approves or starts Auto Mode; autonomous studies return the human-approval command).',
      requiredScope: 'write',
      annotations: {
        title: 'Create MLStack Study',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      _meta: { ui: { visibility: ['model'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          title: { type: 'string', description: 'Short study title.' },
          hypothesis: { type: 'string', description: 'Falsifiable scientific hypothesis.' },
          mode: {
            type: 'string',
            enum: ['interactive', 'autonomous'],
            description: 'Study mode (default: interactive). Autonomous mode drafts an unapproved Study Contract.',
          },
          config: {
            type: 'object',
            description:
              'Required when mode="autonomous": Study Contract configuration ({ command_template, metric, direction, protocol, mutable_paths, immutable_paths, max_runs, max_wall_time_sec, max_total_wall_time_sec, ... }).',
          },
          root_run_id: {
            type: 'string',
            description: 'Optional existing managed baseline run ID to bind as root_run_id.',
          },
        },
        ['title', 'hypothesis'],
      ),
    },
    {
      name: 'mlstack_study_control',
      description:
        'Steer, pause, resume (already-approved studies only), stop (daemon-aware), or adopt a baseline run for a study. Never approves studies, unlocks, or applies branches.',
      requiredScope: 'write',
      annotations: {
        title: 'Control MLStack Study',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      _meta: { ui: { visibility: ['model'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
          action: {
            type: 'string',
            enum: ['pause', 'steer', 'resume', 'stop', 'adopt_baseline'],
            description: 'Study control action.',
          },
          reason: { type: 'string', description: 'Optional reason for pause, resume, or stop.' },
          note: {
            type: 'string',
            description:
              'Required for action="steer": advisory steering suggestion (recorded with server-assigned agent_advisory provenance, distinct from human operator steering).',
          },
          by: { type: 'string', description: 'Optional author label for advisory steering note.' },
          expected_protocol_epoch: {
            type: 'integer',
            minimum: 1,
            description: 'Optional guard for action="steer": reject if study protocol_epoch has moved.',
          },
          expires_in_seconds: {
            type: 'integer',
            minimum: 60,
            maximum: 86400,
            description: 'Optional TTL in seconds for action="steer" advisory notes.',
          },
          idempotency_key: {
            type: 'string',
            maxLength: 128,
            description: 'Optional deduplication key for action="steer" (safe retries from scheduled monitors).',
          },
          run_id: { type: 'string', description: 'Required for action="adopt_baseline": baseline run ID.' },
        },
        ['study_id', 'action'],
      ),
    },
    {
      name: 'mlstack_study_protocol_change_propose',
      description:
        'Propose a protocol-epoch immutable-file patch for an autonomous study and return the human approval command (`mlctl study approve-unlock --dialog`). Never approves the protocol change.',
      requiredScope: 'write',
      annotations: {
        title: 'Propose Protocol Change',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      _meta: ui(['model'], RUN_CARD_URI),
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target autonomous study ID.' },
          patch_path: {
            type: 'string',
            description: 'Project-relative path to a regular non-secret unified diff patch file.',
          },
          reason: { type: 'string', description: 'Scientific justification for modifying immutable files.' },
          by: { type: 'string', description: 'Optional proposer label (default: mcp).' },
        },
        ['study_id', 'patch_path', 'reason'],
      ),
    },
    {
      name: 'mlstack_run_preview',
      description:
        'Side-effect-free preflight preview for an experiment proposal: resolves parent aliases to immutable IDs, checks source/config diff vs parent, detects queued and completed duplicates, validates parameters and unsupported execution fields, and reports evaluator, dataset, limits, and free slots (read-only; never mutates ledger or executes project code).',
      requiredScope: 'read',
      annotations: {
        title: 'Preview Experiment Proposal',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model', 'app'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
          proposal: {
            type: 'object',
            description:
              'Versioned proposal object ({ name, purpose, parent_run_id/parent, seed, parameters, mutable_edits, repeat_reason, annotations, startup_check, ... }).',
          },
        },
        ['study_id', 'proposal'],
      ),
    },
    {
      name: 'mlstack_run_propose',
      description:
        'Propose a managed experiment run in the ledger and return the human-approval command. Never approves or launches execution.',
      requiredScope: 'write',
      annotations: {
        title: 'Propose Experiment Run',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      _meta: ui(['model'], RUN_CARD_URI),
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string' },
          name: { type: 'string' },
          purpose: {
            type: 'string',
            enum: ['baseline', 'exploration', 'repair', 'replication', 'confirmation', 'ablation', 'eval'],
          },
          command: { type: 'array', items: { type: 'string' }, minItems: 1 },
          eval_command: { type: 'array', items: { type: 'string' } },
          metric: { type: 'string' },
          direction: { type: 'string', enum: ['maximize', 'minimize'] },
          protocol: {
            type: 'object',
            required: ['dataset', 'split', 'evaluation'],
            properties: {
              dataset: { type: 'string' },
              split: { type: 'string' },
              evaluation: { type: 'string' },
            },
          },
          split_digest: { type: 'string' },
          split_role: { type: 'string', enum: ['validation', 'holdout', 'test'] },
          timeout_seconds: { type: 'number' },
          metrics_file: { type: 'string' },
          metrics_regex: { type: 'object', additionalProperties: { type: 'string' } },
          artifacts: { type: 'array', items: { type: 'string' } },
          source_files: { type: 'array', items: { type: 'string' } },
          seed: { type: 'integer' },
          parent: { type: 'string', description: 'Optional parent alias (e.g. "best", "root", or unique run name).' },
          parent_ref: { type: 'string', description: 'Optional parent reference or alias resolved before review.' },
          parent_run_id: { type: 'string' },
          parameters: { type: 'object' },
          mutable_edits: { type: 'array', items: { type: 'string' } },
          repeat_reason: { type: 'string' },
          annotations: { type: 'object' },
          startup_check: { type: 'object' },
        },
        ['study_id', 'name', 'command', 'metric', 'direction', 'protocol'],
      ),
    },
    {
      name: 'mlstack_run_show',
      description:
        'Inspect run status, separated outcomes (process, ingestion, capture, sinks), diagnostics, and metrics; optionally wait up to 50 s for completion.',
      requiredScope: 'read',
      annotations: {
        title: 'Inspect Experiment Run',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: ui(['model', 'app'], RUN_CARD_URI),
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          run_id: { type: 'string', description: 'Target run ID.' },
          wait_seconds: {
            type: 'number',
            minimum: 0,
            maximum: 50,
            description: 'Optional wait window in seconds (0-50, default 0).',
          },
        },
        ['run_id'],
      ),
    },
    {
      name: 'mlstack_run_tree',
      description:
        'Read the experiment hypothesis lineage tree with parent/child links, provenance, metrics, and diagnostic flags (read-only).',
      requiredScope: 'read',
      annotations: {
        title: 'Experiment Lineage Tree',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: ui(['model', 'app'], LINEAGE_TREE_URI),
      inputSchema: withProjectRootSchema(reqRoot, {
        study_id: { type: 'string', description: 'Optional study ID filter.' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum lineage nodes returned per page (default 100, max 500).',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Pre-order node pagination offset (default 0).',
        },
      }),
    },
    {
      name: 'mlstack_run_metrics',
      description:
        'Read bounded downsampled metric series for one or more runs (read-only; usable directly by agents for custom visualizations and by live monitoring widgets).',
      requiredScope: 'read',
      annotations: {
        title: 'Run Metric Series',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model', 'app'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          run_ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 20,
            description: 'Run IDs to fetch metric series for.',
          },
          metric: { type: 'string', description: 'Optional metric name filter.' },
          all_metrics: {
            type: 'boolean',
            description:
              'When true and `metric` is omitted, return bounded series for up to 8 recorded metrics per run (default: false).',
          },
          max_points: {
            type: 'integer',
            minimum: 10,
            maximum: 500,
            description: 'Maximum points returned per run/metric series (default 120, max 500).',
          },
        },
        ['run_ids'],
      ),
    },
    {
      name: 'mlstack_report_data',
      description:
        'Assemble bounded, strictly read-only structured study report evidence (summary, matched-seed comparisons, training curves, compute/integrity stats, caveats, lineage, enriched runs, and reproducibility metadata) without writing any files. Ideal for generating custom HTML visualizations and research reports.',
      requiredScope: 'read',
      annotations: {
        title: 'Structured Study Report Data',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model', 'app'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
          sections: {
            type: 'array',
            items: {
              type: 'string',
              enum: [
                'summary',
                'comparisons',
                'training_curves',
                'compute',
                'caveats',
                'lineage',
                'runs',
                'reproducibility',
              ],
            },
            minItems: 1,
            maxItems: 8,
            description:
              'Report sections to include (default: ["summary","comparisons","training_curves","compute","caveats"]).',
          },
          max_points: {
            type: 'integer',
            minimum: 10,
            maximum: 500,
            description: 'Maximum downsampled points per training curve series (default 120, max 500).',
          },
          max_runs: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            description: 'Maximum run rows returned when the `runs` section is selected (default 60).',
          },
          baseline_run_ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 50,
            description: 'Optional explicit baseline run IDs for a custom matched comparison.',
          },
          candidate_run_ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 50,
            description: 'Optional explicit candidate run IDs for a custom matched comparison.',
          },
          aggregation: {
            type: 'string',
            enum: ['final', 'best', 'mean'],
            description: 'Aggregation point for optional custom comparison (default: final).',
          },
          metric: {
            type: 'string',
            description: 'Optional metric name filter for `training_curves`.',
          },
        },
        ['study_id'],
      ),
    },
    {
      name: 'mlstack_run_import',
      description:
        'Import an external/historical experiment run strictly with evidence_provenance "reported" or "imported" (never "managed" or "reproduced").',
      requiredScope: 'write',
      annotations: {
        title: 'Import External Run',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      _meta: { ui: { visibility: ['model'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
          run: {
            type: 'object',
            description:
              'External experiment import payload (evidence_provenance defaults to "reported"; "managed" and "reproduced" are rejected).',
          },
        },
        ['study_id', 'run'],
      ),
    },
    {
      name: 'mlstack_checkpoint_eval',
      description:
        'List saved checkpoints and standalone eval jobs for a study/run, or propose a human-gated standalone checkpoint evaluation run (never launches).',
      requiredScope: 'write',
      annotations: {
        title: 'Checkpoint Evaluation',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      _meta: { ui: { visibility: ['model'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          action: { type: 'string', enum: ['list', 'propose'] },
          study_id: { type: 'string', description: 'Study ID (optional for list when run_id is set; required for propose).' },
          run_id: { type: 'string', description: 'Source training run ID.' },
          checkpoint_step: { type: 'integer', description: 'For propose: step of the saved checkpoint on run_id.' },
          name: { type: 'string', description: 'For propose: short name for the standalone eval run.' },
          command: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            description: 'For propose: evaluation command argument array.',
          },
          metric: { type: 'string' },
          direction: { type: 'string', enum: ['maximize', 'minimize'] },
          protocol: {
            type: 'object',
            required: ['dataset', 'split', 'evaluation'],
            properties: {
              dataset: { type: 'string' },
              split: { type: 'string' },
              evaluation: { type: 'string' },
            },
          },
          split_digest: { type: 'string' },
          split_role: { type: 'string', enum: ['validation', 'holdout', 'test'] },
          timeout_seconds: { type: 'number' },
          metrics_file: { type: 'string' },
          metrics_regex: { type: 'object', additionalProperties: { type: 'string' } },
          source_files: { type: 'array', items: { type: 'string' } },
        },
        ['action'],
      ),
    },
    {
      name: 'mlstack_run_cancel',
      description:
        'Request cooperative cancellation of an active managed run (never cancels orphaned process groups, which require --dialog confirmation).',
      requiredScope: 'write',
      annotations: {
        title: 'Cancel Active Run',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          run_id: { type: 'string', description: 'Active run ID to cancel.' },
        },
        ['run_id'],
      ),
    },
    {
      name: 'mlstack_compare',
      description:
        'Compute deterministic matched-seed comparison (delta, bootstrap CI, P(improve), permutation p-value) between baseline and candidate runs.',
      requiredScope: 'read',
      annotations: {
        title: 'Statistical Run Comparison',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: ui(['model', 'app'], COMPARE_VIEW_URI),
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          baseline_run_ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
          candidate_run_ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
          aggregation: { type: 'string', enum: ['final', 'best', 'mean'] },
          study_id: { type: 'string' },
        },
        ['baseline_run_ids', 'candidate_run_ids'],
      ),
    },
    {
      name: 'mlstack_decision_preview',
      description:
        'Build a strictly read-only morning-after decision preview (recommended winner, promotion eligibility, caveats, sanitized patch preview, and human-only apply command). Never writes files or applies branches.',
      requiredScope: 'read',
      annotations: {
        title: 'Morning Decision Preview',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: ui(['model', 'app'], DECISION_REPORT_URI),
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
          candidate_run_id: { type: 'string', description: 'Optional specific candidate run ID to inspect.' },
          full_patch: {
            type: 'boolean',
            description: 'Return the full cumulative patch (up to 4 MiB) instead of the bounded 64 KiB preview.',
          },
        },
        ['study_id'],
      ),
    },
    {
      name: 'mlstack_run_diff',
      description: 'Read the immutable code diff and mutable-path diff stats for a run (read-only).',
      requiredScope: 'read',
      annotations: {
        title: 'Run Code Diff',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model', 'app'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          run_id: { type: 'string', description: 'Target run ID.' },
          full: {
            type: 'boolean',
            description: 'Return the full patch (up to 4 MiB) instead of the bounded 64 KiB preview.',
          },
        },
        ['run_id'],
      ),
    },
    {
      name: 'mlstack_logs',
      description: 'Read bounded, sanitized tails of stdout, stderr, and supervisor logs for a run (read-only).',
      requiredScope: 'read',
      annotations: {
        title: 'Run Logs',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model', 'app'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          run_id: { type: 'string', description: 'Target run ID.' },
          tail_bytes: { type: 'integer', minimum: 256, maximum: 32768 },
        },
        ['run_id'],
      ),
    },
    {
      name: 'mlstack_events',
      description:
        'Read bounded ledger event timeline (watchdog triggers, checkpoint saves, study transitions) and sink publication status (read-only).',
      requiredScope: 'read',
      annotations: {
        title: 'Ledger Events & Sink Status',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model', 'app'] } },
      inputSchema: withProjectRootSchema(reqRoot, {
        aggregate_id: { type: 'string', description: 'Optional study or run ID filter.' },
        run_id: { type: 'string', description: 'Optional run ID for targeted sink status.' },
        type: { type: 'string', description: 'Optional event type filter.' },
        since_seq: { type: 'integer', minimum: 0, description: 'Optional event sequence cursor.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum events (default 50).' },
      }),
    },
    {
      name: 'mlstack_challenge_status',
      description:
        'Inspect the lifecycle state (pending, consumed, expired, superseded, or not_found) of a remote approval challenge without exposing tokens, nonces, or receipts (read-only).',
      requiredScope: 'read',
      annotations: {
        title: 'Challenge Lifecycle Status',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model', 'app'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          challenge_id: { type: 'string', description: 'Remote approval challenge ID (chlg-...).' },
        },
        ['challenge_id'],
      ),
    },
    {
      name: 'mlstack_run_diagnostics',
      description:
        'Read structured run diagnostics, ranked error slices (aggregate metadata by default), watchdog events, and independent 4-cell outcomes (read-only).',
      requiredScope: 'read',
      annotations: {
        title: 'Run Diagnostics & Error Slices',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model', 'app'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          run_id: { type: 'string', description: 'Target run ID.' },
          include_worst_examples: {
            type: 'boolean',
            description: 'Include bounded sanitized worst-example snippets per slice (default: false).',
          },
        },
        ['run_id'],
      ),
    },
    {
      name: 'mlstack_study_delta',
      description:
        'Incremental study-wide monitoring delta across the study, its runs, and its jobs since a sequence cursor, with explicit controller reachability, active job heartbeat freshness, budget usage, and actionable alerts (read-only).',
      requiredScope: 'read',
      annotations: {
        title: 'Study Monitoring Delta',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model', 'app'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
          since_seq: { type: 'integer', minimum: 0, description: 'Return events strictly after this event seq.' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum events to return (default 50).' },
        },
        ['study_id'],
      ),
    },
    {
      name: 'mlstack_study_next_packet',
      description:
        'Build a strictly read-only, sanitized, byte-bounded projection of the context-resetting study state packet (zero side effects: never consumes steering notes, mutates budgets, or creates worktrees).',
      requiredScope: 'read',
      annotations: {
        title: 'Study Next-Turn State Packet',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
          detail: {
            type: 'string',
            enum: ['compact', 'standard'],
            description: 'Level of detail (default: compact).',
          },
          max_bytes: {
            type: 'integer',
            minimum: 2048,
            maximum: 65536,
            description: 'Maximum JSON payload size in UTF-8 bytes (default: 16384).',
          },
        },
        ['study_id'],
      ),
    },
    {
      name: 'mlstack_decision_report',
      description:
        'Generate and persist the morning-after decision report (Markdown + reviewable patch) under .mlstack/studies/<id>/ and return human-only apply instructions. Never applies branches.',
      requiredScope: 'write',
      annotations: {
        title: 'Export Morning Decision Report',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: ui(['model'], DECISION_REPORT_URI),
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
          candidate_run_id: { type: 'string', description: 'Optional candidate run ID.' },
        },
        ['study_id'],
      ),
    },
    {
      name: 'mlstack_memory',
      description:
        'List, search, or record project-scoped ML research memory entries (dead ends, verified findings, evidence-linked notes). Never accesses cross-project user memory.',
      requiredScope: 'write',
      annotations: {
        title: 'Project Research Memory',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      _meta: { ui: { visibility: ['model'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          action: { type: 'string', enum: ['list', 'search', 'add'] },
          query: { type: 'string', description: 'Required for action="search".' },
          key: { type: 'string', description: 'Required for action="add" (1-120 chars).' },
          text: { type: 'string', description: 'Required for action="add" (1-4000 chars).' },
          evidence_run_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional run IDs in this project ledger linked as evidence for action="add".',
          },
        },
        ['action'],
      ),
    },
    {
      name: 'mlstack_study_report',
      description:
        'Generate a reproducible, self-contained offline HTML5 study research report under .mlstack/reports/ (optionally as a named timestamped snapshot) or list saved reports for a study.',
      requiredScope: 'write',
      annotations: {
        title: 'Export or List Offline Study Reports',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      _meta: { ui: { visibility: ['model'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
          action: {
            type: 'string',
            enum: ['export', 'list'],
            description: 'Whether to export a report HTML file (default: "export") or list saved reports.',
          },
          name: {
            type: 'string',
            description:
              'Optional snapshot slug (letters, digits, hyphens, underscores, max 48 chars) to save a timestamped snapshot under .mlstack/reports/<study_id>/.',
          },
        },
        ['study_id'],
      ),
    },
    {
      name: 'mlstack_dataset_inspect',
      description:
        'Inspect a project-local dataset file or directory (size, format, columns/rows preview, SHA-256) strictly read-only.',
      requiredScope: 'write',
      annotations: {
        title: 'Inspect Project Dataset',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          path: { type: 'string', description: 'Project-relative path to dataset file or directory.' },
          sample_rows: { type: 'integer', minimum: 1, maximum: 20 },
        },
        ['path'],
      ),
    },
    {
      name: 'mlstack_workspace_files',
      description:
        'List project files scoped to a study (mutable, immutable, or all) strictly read-only, excluding symlinks, .git/, .mlstack/, and secret files.',
      requiredScope: 'read',
      annotations: {
        title: 'List Scoped Workspace Files',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: ui(['model', 'app']),
      inputSchema: withProjectRootSchema(reqRoot, {
        study_id: { type: 'string', description: 'Optional study ID to classify mutable vs immutable paths.' },
        scope: {
          type: 'string',
          enum: ['mutable', 'immutable', 'all'],
          description: 'Filter files by study lock tier (defaults to "mutable" for autonomous studies, else "all").',
        },
        subdir: { type: 'string', description: 'Optional project-relative subdirectory.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum files returned (default 100).' },
      }),
    },
    {
      name: 'mlstack_workspace_diff',
      description:
        'Read a bounded, secret-redacted Git diff scoped to a study mutable_paths or safe project path (read-only; untrusted_output).',
      requiredScope: 'read',
      annotations: {
        title: 'Inspect Scoped Workspace Diff',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: ui(['model', 'app']),
      inputSchema: withProjectRootSchema(reqRoot, {
        study_id: { type: 'string', description: 'Optional autonomous study ID to scope diff to mutable_paths.' },
        path: { type: 'string', description: 'Optional project-relative file or directory path.' },
        max_bytes: { type: 'integer', minimum: 1024, maximum: 262144, description: 'Maximum diff bytes returned (default 65536).' },
      }),
    },
    {
      name: 'mlstack_study_contract_preview',
      description:
        'Preview an autonomous Study Contract against an existing study side-effect-free (validates locks, isolation, devices, budget, and renders review summary without mutating ledger or Git).',
      requiredScope: 'read',
      annotations: {
        title: 'Preview Study Contract on Existing Study',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: { ui: { visibility: ['model'] } },
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Existing study ID.' },
          config: {
            type: 'object',
            description: 'Proposed Study Contract configuration ({ command_template, mutable_paths, immutable_paths, max_runs, max_wall_time_sec, max_total_wall_time_sec, ... }).',
          },
          root_run_id: { type: 'string', description: 'Optional baseline run ID to bind.' },
        },
        ['study_id', 'config'],
      ),
    },
  ];
  assertSafeMcpCatalog(tools);
  return tools;
}
