import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJsonBody, sendJson } from '../http-utils.js';
import { handleMcpJsonRpcRequest, type McpJsonRpcRequest } from '../mcp/index.js';
import type { AuthenticatedSession } from '../types.js';
import type { ProjectRouteContext } from './context.js';

/**
 * HTTP JSON-RPC endpoint for `mlstack-mcp` (`POST /api/mcp` and `POST /api/projects/:id/mcp`).
 * Requires an authenticated session. Per-tool RBAC scopes are enforced inside `handleMcpJsonRpcRequest`,
 * ensuring `remote-monitor` sessions cannot propose runs or delegate subagents and that NO session can
 * invoke approval/unlock/apply/launch actions via MCP.
 */
export async function handleMcpRoutes(
  ctx: ProjectRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  if (urlObj.pathname !== '/api/mcp') return false;
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'POST') {
    sendJson(res, 405, { error: 'POST required for mlstack-mcp JSON-RPC endpoint' });
    return true;
  }
  ctx.requireScope(session, 'read');
  const body = (await readJsonBody(req)) as McpJsonRpcRequest;
  const response = await handleMcpJsonRpcRequest(ctx, ctx.delegatedTasks, session, body);
  if (response === null) {
    res.writeHead(202, { 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }
  const statusCode = response.error?.code === -32003 ? 403 : 200;
  sendJson(res, statusCode, response);
  return true;
}
