import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { validateSpec } from '@mlstack/contracts';
import { evaluateStudyReadiness, Store } from '@mlstack/engine';
import { compareRunsStatistical } from '@mlstack/autonomy';
import { opProposeRun, opRunLogs, opStatus } from '@mlstack/cli';
import { parseOptionalAgentConfigId, sanitizeLogStream } from '../http-utils.js';
import type { AuthenticatedSession, DaemonScope } from '../types.js';
import type { ProjectRouteContext } from '../routes/context.js';
import { DelegatedTaskManager } from './delegation.js';

export const MCP_PROTOCOL_VERSION = '2025-03-26';

export interface McpToolDefinition {
  name: string;
  description: string;
  requiredScope: DaemonScope;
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
 * Tool catalog exposed by `mlstack-mcp`.
 * Strictly read-only ML queries, run proposal creation (NEVER approval/launch/unlock/apply),
 * and bounded cross-provider subagent delegation.
 */
export const MLSTACK_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'mlstack_status',
    description: 'Read project studies, active runs, GPU/CPU slot pool, and live job status (read-only).',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        study_id: { type: 'string', description: 'Optional study ID filter.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mlstack_study_readiness',
    description: 'Evaluate the deterministic Study Contract readiness checklist for a study (read-only).',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      required: ['study_id'],
      properties: {
        study_id: { type: 'string', description: 'Target study ID.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mlstack_run_propose',
    description:
      'Propose a managed ML experiment run in the ledger. Creates a proposed run ONLY — never approves or launches execution.',
    requiredScope: 'write',
    inputSchema: {
      type: 'object',
      required: ['study_id', 'name', 'command', 'metric', 'direction', 'protocol'],
      properties: {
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
      additionalProperties: false,
    },
  },
  {
    name: 'mlstack_compare',
    description: 'Run deterministic statistical comparison (matched-seed delta, bootstrap CI, P(improve), permutation p-value) between baseline and candidate runs.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      required: ['baseline_run_ids', 'candidate_run_ids'],
      properties: {
        baseline_run_ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
        candidate_run_ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
        aggregation: { type: 'string', enum: ['final', 'best', 'mean'] },
        study_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mlstack_dataset_inspect',
    description: 'Inspect a project-local dataset file or directory (size, format, columns/rows preview, SHA-256) strictly read-only.',
    requiredScope: 'write',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Project-relative path to dataset file or directory.' },
        sample_rows: { type: 'integer', minimum: 1, maximum: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'mlstack_logs',
    description: 'Read bounded tail of stdout, stderr, and supervisor logs for a run (read-only).',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      required: ['run_id'],
      properties: {
        run_id: { type: 'string' },
        tail_bytes: { type: 'integer', minimum: 256, maximum: 16384 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'orchestrator_capabilities',
    description: 'List available subscription-backed agent providers, auth states, models, and reasoning effort levels.',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        provider: { type: 'string', description: 'Optional provider ID filter.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'delegate_task',
    description:
      'Delegate a bounded read-only research, log-analysis, or code-review subagent task to an explicitly chosen provider and optional model/effort (never silently substitutes providers or grants approval/write access).',
    requiredScope: 'write',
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
    name: 'task_status',
    description: 'Read status, sanitized events, and final summary of a delegated subagent task.',
    requiredScope: 'read',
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
    name: 'task_cancel',
    description: 'Cancel a running delegated subagent task.',
    requiredScope: 'write',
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

const TOOL_BY_NAME = new Map(MLSTACK_MCP_TOOLS.map(t => [t.name, t]));

const FORBIDDEN_APPROVAL_TOOL_RE = /(?:approve|unlock|apply|launch|exec|shell|bash|delete|rm)/i;

const AMBIGUOUS_PATH_RE = /[\x00-\x1F\x7F\u00A0\u061C\u2000-\u200F\u202A-\u202F\u205F\u2066-\u2069\u3000\uFEFF]/;

const SECRET_FILE_RE =
  /(?:^\.env(?:\.|$)|^\.npmrc$|^\.netrc$|^\.pypirc$|^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$|\.(?:pem|key|p12|pfx|jks|keystore)$|(?:secret|credential|password|passwd|private[_-]?key|oauth[_-]?creds?|api[_-]?key))/i;

const ALLOWED_DATASET_EXTS = new Set([
  '.csv',
  '.tsv',
  '.json',
  '.jsonl',
  '.ndjson',
  '.txt',
  '.parquet',
  '.arrow',
  '.feather',
  '.npy',
  '.npz',
  '.h5',
  '.hdf5',
  '.pt',
  '.bin',
]);

function isForbiddenDatasetSegment(segment: string): boolean {
  if (!segment || segment === '.mlstack' || segment === '.git' || segment === '.ssh' || segment === '.aws') {
    return true;
  }
  return SECRET_FILE_RE.test(segment);
}

function safeDatasetPath(projectRoot: string, rawPath: string): { abs: string; rel: string } {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new Error('Invalid dataset path');
  }
  if (rawPath !== rawPath.trim() || AMBIGUOUS_PATH_RE.test(rawPath) || rawPath !== rawPath.normalize('NFC')) {
    throw new Error('Dataset path contains ambiguous Unicode or control characters');
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.split('/').includes('..') || isAbsolute(trimmed)) {
    throw new Error('Dataset path must be a relative path inside the project root');
  }
  const realRoot = realpathSync(projectRoot);
  const candidate = resolve(realRoot, trimmed);
  const rel = relative(realRoot, candidate);
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
    throw new Error('Dataset path escapes project root');
  }
  const normRel = rel.replace(/\\/g, '/');
  const segments = normRel.split('/');
  for (const part of segments) {
    if (isForbiddenDatasetSegment(part)) {
      throw new Error(`Protected or secret path cannot be inspected as a dataset: ${normRel}`);
    }
  }
  // Walk every segment via lstatSync to reject symlinks and special device/FIFO parents.
  let cur = realRoot;
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]!);
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error('Symlinks are forbidden in dataset inspection');
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new Error('Invalid parent path component in dataset inspection');
    }
  }
  const realTarget = realpathSync(candidate);
  const realRel = relative(realRoot, realTarget);
  if (realRel.startsWith(`..${sep}`) || realRel === '..' || isAbsolute(realRel)) {
    throw new Error('Canonical dataset path escapes project root');
  }
  return { abs: realTarget, rel: normRel };
}

function inspectProjectDataset(projectRoot: string, rawPath: string, sampleRows = 5): Record<string, unknown> {
  const { abs, rel } = safeDatasetPath(projectRoot, rawPath);
  const lst = lstatSync(abs);
  if (lst.isSymbolicLink()) {
    throw new Error('Symlinks are forbidden in dataset inspection');
  }
  if (lst.isDirectory()) {
    const entries = readdirSync(abs, { withFileTypes: true }).slice(0, 100);
    const files: Array<{ name: string; size_bytes: number }> = [];
    const dirs: string[] = [];
    for (const entry of entries) {
      if (isForbiddenDatasetSegment(entry.name)) continue;
      const childPath = join(abs, entry.name);
      let childStat;
      try {
        childStat = lstatSync(childPath);
      } catch {
        continue;
      }
      if (childStat.isSymbolicLink()) continue;
      if (childStat.isFile()) {
        files.push({ name: entry.name, size_bytes: childStat.size });
      } else if (childStat.isDirectory()) {
        dirs.push(entry.name);
      }
    }
    return {
      path: rel,
      kind: 'directory',
      file_count: files.length,
      subdirectory_count: dirs.length,
      total_listed_bytes: files.reduce((sum, f) => sum + f.size_bytes, 0),
      files: files.slice(0, 30),
      subdirectories: dirs.slice(0, 30),
    };
  }

  if (!lst.isFile()) {
    throw new Error('Dataset target must be a regular file or directory (special files/FIFOs are forbidden)');
  }
  const ext = extname(basename(abs)).toLowerCase();
  if (!ALLOWED_DATASET_EXTS.has(ext)) {
    throw new Error(
      `Unsupported dataset file extension "${ext || '(none)'}". Allowed dataset formats: ${[...ALLOWED_DATASET_EXTS].join(', ')}`,
    );
  }

  // Open non-blocking with O_NOFOLLOW and re-verify regular file on the open fd to prevent TOCTOU/FIFO hangs.
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(abs, openFlags);
  let bytesRead = 0;
  let fileSize = 0;
  let buf: Buffer;
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error('Dataset target is not a regular file');
    }
    fileSize = fst.size;
    const maxRead = Math.min(fileSize, 64 * 1024);
    buf = Buffer.alloc(maxRead);
    bytesRead = maxRead > 0 ? readSync(fd, buf, 0, maxRead, 0) : 0;
  } finally {
    closeSync(fd);
  }

  const slice = buf.subarray(0, bytesRead);
  const isTextFormat = ext === '.csv' || ext === '.tsv' || ext === '.json' || ext === '.jsonl' || ext === '.ndjson' || ext === '.txt';
  const format = ext.replace(/^\./, '') || 'unknown';
  let columns: string[] | null = null;
  let sampleLines: string[] = [];
  let sampledLineCount = 0;

  if (isTextFormat) {
    const text = slice.toString('utf8');
    const lines = text.split(/\r?\n/).filter(l => l.length > 0);
    sampledLineCount = lines.length;
    const previewRows = Math.max(1, Math.min(20, Math.floor(sampleRows)));
    sampleLines = lines.slice(0, previewRows).map(l => l.slice(0, 240));
    if (ext === '.csv' || ext === '.tsv') {
      const sepChar = ext === '.tsv' ? '\t' : ',';
      if (lines[0]) {
        columns = lines[0].split(sepChar).map(c => c.trim()).slice(0, 64);
      }
    } else if (ext === '.jsonl' || ext === '.ndjson') {
      if (lines[0]) {
        try {
          const first = JSON.parse(lines[0]);
          if (first && typeof first === 'object' && !Array.isArray(first)) {
            columns = Object.keys(first as Record<string, unknown>).slice(0, 64);
          }
        } catch {
          /* ignore malformed preview row */
        }
      }
    }
  }

  return {
    path: rel,
    kind: 'file',
    format: ext === '.ndjson' ? 'jsonl' : format,
    size_bytes: fileSize,
    truncated_preview: fileSize > 64 * 1024,
    prefix_sha256: createHash('sha256').update(slice).digest('hex'),
    sampled_line_count: sampledLineCount,
    ...(columns ? { columns } : {}),
    ...(isTextFormat ? { sample_lines: sampleLines } : {}),
  };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every(v => typeof v === 'string' && v.trim().length > 0)) {
    throw new Error(`${field} must be a non-empty array of strings`);
  }
  return value.map(v => (v as string).trim());
}

/**
 * Execute a single JSON-RPC 2.0 MCP request against a project context.
 * Enforces scoped auth, never exposes approval/launch/unlock/apply actions, and supports
 * cross-provider read-only subagent delegation.
 */
export async function handleMcpJsonRpcRequest(
  ctx: ProjectRouteContext,
  tasks: DelegatedTaskManager,
  session: AuthenticatedSession | null,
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

  // Notifications have no response
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    ctx.requireScope(session, 'read');
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'mlstack-mcp', version: '2.0.0' },
        instructions:
          'MLStack MCP provides read-only experiment queries, run proposals (never approvals or launches), and read-only cross-provider subagent delegation.',
      },
    };
  }

  if (method === 'ping') {
    ctx.requireScope(session, 'read');
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    ctx.requireScope(session, 'read');
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: MLSTACK_MCP_TOOLS.map(t => ({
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
  const toolName = typeof params.name === 'string' ? params.name.trim() : '';
  const args = asObject(params.arguments);

  const def = TOOL_BY_NAME.get(toolName);
  if (!def) {
    if (FORBIDDEN_APPROVAL_TOOL_RE.test(toolName)) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `Tool "${toolName}" is forbidden in mlstack-mcp. Approvals, unlocks, applies, and execution launches require explicit human desktop/CLI confirmation.`,
        },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown MCP tool: ${toolName}` },
    };
  }

  // Enforce daemon RBAC scope per tool (`remote-monitor` is blocked on `write` tools!)
  try {
    ctx.requireScope(session, def.requiredScope);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32003, message: msg },
    };
  }

  const okTool = (payload: unknown): McpJsonRpcResponse => ({
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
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
    switch (toolName) {
      case 'mlstack_status': {
        const studyId = typeof args.study_id === 'string' && args.study_id.trim() ? args.study_id.trim() : undefined;
        const status = ctx.withReadStore(store => opStatus(store, studyId));
        return okTool(status);
      }

      case 'mlstack_study_readiness': {
        const studyId = typeof args.study_id === 'string' ? args.study_id.trim() : '';
        if (!studyId) return errTool('study_id is required');
        const readiness = ctx.withReadStore(store => evaluateStudyReadiness(store, studyId));
        return okTool(readiness);
      }

      case 'mlstack_run_propose': {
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
        const proposed = ctx.withWriteStore(store =>
          opProposeRun(store, studyId, spec as unknown as Record<string, unknown>, {
            autonomousMode: false,
          }),
        );
        return okTool({
          proposed: true,
          approved: false,
          launched: false,
          run_id: proposed.id,
          study_id: proposed.study_id,
          status: proposed.status,
          note: 'Run proposed in ledger. Explicit human approval via MLStack Desktop or mlctl --dialog is required to launch.',
        });
      }

      case 'mlstack_compare': {
        const baselineIds = asStringArray(args.baseline_run_ids, 'baseline_run_ids');
        const candidateIds = asStringArray(args.candidate_run_ids, 'candidate_run_ids');
        const agg =
          args.aggregation === 'best' || args.aggregation === 'mean' || args.aggregation === 'final'
            ? args.aggregation
            : 'final';
        const studyFilter = typeof args.study_id === 'string' && args.study_id.trim() ? args.study_id.trim() : null;
        const comparison = ctx.withReadStore(store => {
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
        return okTool(comparison);
      }

      case 'mlstack_dataset_inspect': {
        const rawPath = typeof args.path === 'string' ? args.path : '';
        const sampleRows = typeof args.sample_rows === 'number' ? args.sample_rows : 5;
        ctx.verify();
        const inspected = inspectProjectDataset(ctx.projectRoot, rawPath, sampleRows);
        return okTool(inspected);
      }

      case 'mlstack_logs': {
        const runId = typeof args.run_id === 'string' ? args.run_id.trim() : '';
        if (!runId) return errTool('run_id is required');
        const tailBytes =
          typeof args.tail_bytes === 'number' && Number.isFinite(args.tail_bytes)
            ? Math.max(256, Math.min(16_384, Math.floor(args.tail_bytes)))
            : 4096;
        const logs = ctx.withReadStore(store => {
          const raw = opRunLogs(store, runId, tailBytes);
          return {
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

      case 'orchestrator_capabilities': {
        const filter = typeof args.provider === 'string' && args.provider.trim() ? args.provider.trim() : null;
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

      case 'delegate_task': {
        const taskPrompt = typeof args.task === 'string' ? args.task.trim() : '';
        if (!taskPrompt) return errTool('task is required');
        const provider = parseOptionalAgentConfigId(args.provider, 'provider');
        if (!provider) return errTool('provider is required (explicit selection, no silent fallback)');
        const model = parseOptionalAgentConfigId(args.model, 'model');
        const effort = parseOptionalAgentConfigId(args.effort, 'effort');
        const role = typeof args.role === 'string' && args.role.trim() ? args.role.trim() : 'research';
        const studyId = typeof args.study_id === 'string' && args.study_id.trim() ? args.study_id.trim() : null;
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
          // Validate study exists before spawning subagent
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

      case 'task_status': {
        const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
        if (!taskId) return errTool('task_id is required');
        const rec = tasks.getTask(taskId);
        if (!rec) return errTool(`Unknown delegated task: ${taskId}`);
        return okTool(rec);
      }

      case 'task_cancel': {
        const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
        if (!taskId) return errTool('task_id is required');
        const res = tasks.cancelTask(taskId);
        if (!res.found) return errTool(`Unknown delegated task: ${taskId}`);
        return okTool({ task_id: taskId, cancelled: res.cancelled, task: res.record });
      }

      default:
        return errTool(`Unhandled MCP tool: ${toolName}`);
    }
  } catch (error) {
    return errTool(error instanceof Error ? error.message : String(error));
  }
}
