export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26'] as const;

export const FORBIDDEN_APPROVAL_TOOL_RE =
  /(?:approve|unlock|apply|launch|exec|shell|bash|delete|rm)/i;

export const EXTERNAL_MCP_INSTRUCTIONS = [
  'MLStack manages reproducible local ML experiments, metrics, artifacts, and statistical comparisons.',
  'Always pass the absolute `project_root` of the active repository on every tool call; never edit `.mlstack/` directly.',
  'Never launch training or evaluation directly via shell commands — propose runs with `mlstack_run_propose` instead.',
  'Approvals and launches require explicit human confirmation via the `human_approval.argv` command (`mlctl run approve <id> --dialog --launch`); never retry a declined approval in the same turn.',
  'Use `mlstack_run_show`, `mlstack_run_cancel`, `mlstack_compare`, `mlstack_run_diff`, `mlstack_logs`, and `mlstack_study_report` to monitor and review outcomes (report exit, ingestion, capture, and sink status separately).',
].join('\n');

export interface McpToolDefinition {
  name: string;
  description: string;
  requiredScope: 'read' | 'write';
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

/**
 * Core MLStack MCP tool catalog shared by `mlctl mcp` (stdio) and `mlstackd` (HTTP).
 * Strictly read-only queries, interactive study creation, run proposals, and HTML report
 * generation — NEVER exposes approval, launch, unlock, apply, or shell execution.
 */
export function buildCoreMcpTools(options: { requireProjectRoot: boolean }): McpToolDefinition[] {
  const reqRoot = options.requireProjectRoot;
  return [
    {
      name: 'mlstack_status',
      description:
        'Read project initialization state, studies, recent/active runs, slot pool, and next actions (read-only).',
      requiredScope: 'read',
      inputSchema: withProjectRootSchema(reqRoot, {
        study_id: { type: 'string', description: 'Optional study ID filter.' },
      }),
    },
    {
      name: 'mlstack_study_readiness',
      description: 'Evaluate the deterministic Study Contract readiness checklist for a study (read-only).',
      requiredScope: 'read',
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
        },
        ['study_id'],
      ),
    },
    {
      name: 'mlstack_study_create',
      description: 'Create a new interactive ML study in the project ledger (interactive mode only).',
      requiredScope: 'write',
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          title: { type: 'string', description: 'Short study title.' },
          hypothesis: { type: 'string', description: 'Falsifiable scientific hypothesis.' },
        },
        ['title', 'hypothesis'],
      ),
    },
    {
      name: 'mlstack_run_propose',
      description:
        'Propose a managed experiment run in the ledger and return the human-approval command. Never approves or launches execution.',
      requiredScope: 'write',
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string' },
          name: { type: 'string' },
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
          timeout_seconds: { type: 'number' },
          metrics_file: { type: 'string' },
          metrics_regex: { type: 'object', additionalProperties: { type: 'string' } },
          artifacts: { type: 'array', items: { type: 'string' } },
          source_files: { type: 'array', items: { type: 'string' } },
          seed: { type: 'integer' },
          parent_run_id: { type: 'string' },
        },
        ['study_id', 'name', 'command', 'metric', 'direction', 'protocol'],
      ),
    },
    {
      name: 'mlstack_run_show',
      description:
        'Inspect run status, separated outcomes (process, ingestion, capture, sinks), diagnostics, and metrics; optionally wait up to 50 s for completion.',
      requiredScope: 'read',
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
      name: 'mlstack_run_cancel',
      description:
        'Request cooperative cancellation of an active managed run (never cancels orphaned process groups, which require --dialog confirmation).',
      requiredScope: 'write',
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
      name: 'mlstack_run_diff',
      description: 'Read the immutable code diff and mutable-path diff stats for a run (read-only).',
      requiredScope: 'read',
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          run_id: { type: 'string', description: 'Target run ID.' },
        },
        ['run_id'],
      ),
    },
    {
      name: 'mlstack_logs',
      description: 'Read bounded, sanitized tails of stdout, stderr, and supervisor logs for a run (read-only).',
      requiredScope: 'read',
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
      name: 'mlstack_study_report',
      description:
        'Generate a self-contained offline HTML5 study report under .mlstack/reports/ and return its path and summary.',
      requiredScope: 'write',
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          study_id: { type: 'string', description: 'Target study ID.' },
        },
        ['study_id'],
      ),
    },
    {
      name: 'mlstack_dataset_inspect',
      description:
        'Inspect a project-local dataset file or directory (size, format, columns/rows preview, SHA-256) strictly read-only.',
      requiredScope: 'write',
      inputSchema: withProjectRootSchema(
        reqRoot,
        {
          path: { type: 'string', description: 'Project-relative path to dataset file or directory.' },
          sample_rows: { type: 'integer', minimum: 1, maximum: 20 },
        },
        ['path'],
      ),
    },
  ];
}
