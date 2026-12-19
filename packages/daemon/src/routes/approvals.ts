import type { IncomingMessage, ServerResponse } from 'node:http';
import { conflict } from '../history.js';
import { decodeSegment, readJsonBody, requireConfirmed, sendJson } from '../http-utils.js';
import type { AuthenticatedSession } from '../types.js';
import type { ProjectRouteContext } from './context.js';

export async function handleApprovalRoutes(
  ctx: ProjectRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  tabKey: string,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = urlObj.pathname;

  // Read-only server-prepared approval review routes: /api/studies/:id/(approve|approve-unlock|apply)/prepare
  const prepareMatch = /^\/api\/studies\/([^/]+)\/(approve|approve-unlock|apply)\/prepare$/.exec(pathname);
  if (prepareMatch && method === 'POST') {
    const studyId = decodeSegment(prepareMatch[1]!);
    const kind = prepareMatch[2]!;
    if (kind === 'approve') {
      ctx.requireScope(session, 'approve');
      const approvals = ctx.getApprovals(tabKey);
      const prepared = ctx.withReadStore(store => approvals.prepareStudy(store, ctx.projectRoot, studyId));
      sendJson(res, 200, prepared);
      return true;
    }
    if (kind === 'approve-unlock') {
      ctx.requireScope(session, 'unlock');
      const approvals = ctx.getApprovals(tabKey);
      const prepared = ctx.withReadStore(store => approvals.prepareUnlock(store, ctx.projectRoot, studyId));
      sendJson(res, 200, prepared);
      return true;
    }
    ctx.requireScope(session, 'apply');
    const approvals = ctx.getApprovals(tabKey);
    const body = await readJsonBody(req);
    const runId = typeof body.run_id === 'string' ? body.run_id.trim() : '';
    if (!runId) {
      sendJson(res, 400, { error: 'run_id is required' });
      return true;
    }
    const branchName = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined;
    const prepared = ctx.withReadStore(store => approvals.prepareApply(store, ctx.projectRoot, studyId, runId, branchName));
    sendJson(res, 200, prepared);
    return true;
  }

  const commitMatch = /^\/api\/studies\/([^/]+)\/(approve|approve-unlock|reject-unlock|apply)$/.exec(pathname);
  if (!commitMatch || method !== 'POST') return false;

  const studyId = decodeSegment(commitMatch[1]!);
  const action = commitMatch[2]!;

  if (action === 'approve') {
    ctx.requireScope(session, 'approve');
    const approvals = ctx.getApprovals(tabKey);
    const body = await readJsonBody(req);
    if (!ctx.hasActiveApprovals(tabKey, approvals)) conflict('Review invalidated by navigation');
    requireConfirmed(body, 'approve study');
    const result = ctx.withWriteStore(store => approvals.commitStudyApproval(store, ctx.projectRoot, studyId, body));
    sendJson(res, 200, result);
    return true;
  }

  if (action === 'approve-unlock') {
    ctx.requireScope(session, 'unlock');
    const approvals = ctx.getApprovals(tabKey);
    const body = await readJsonBody(req);
    if (!ctx.hasActiveApprovals(tabKey, approvals)) conflict('Review invalidated by navigation');
    requireConfirmed(body, 'approve study unlock');
    const result = ctx.withWriteStore(store => approvals.commitUnlockApproval(store, ctx.projectRoot, studyId, body));
    sendJson(res, 200, result);
    return true;
  }

  if (action === 'reject-unlock') {
    ctx.requireScope(session, 'unlock');
    const approvals = ctx.getApprovals(tabKey);
    const body = await readJsonBody(req);
    if (!ctx.hasActiveApprovals(tabKey, approvals)) conflict('Review invalidated by navigation');
    requireConfirmed(body, 'reject study unlock');
    const result = ctx.withWriteStore(store => approvals.commitUnlockRejection(store, ctx.projectRoot, studyId, body));
    sendJson(res, 200, result);
    return true;
  }

  if (action === 'apply') {
    ctx.requireScope(session, 'apply');
    const approvals = ctx.getApprovals(tabKey);
    const body = await readJsonBody(req);
    if (!ctx.hasActiveApprovals(tabKey, approvals)) conflict('Review invalidated by navigation');
    requireConfirmed(body, 'apply study run');
    const result = ctx.withWriteStore(store => approvals.commitApplyApproval(store, ctx.projectRoot, studyId, body));
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
