import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolveJobKind } from '@mlstack/contracts';
import { revokeStudyGrant } from '@mlstack/engine';
import { conflict } from '../history.js';
import { decodeSegment, projectBrowserJob, readJsonBody, requireConfirmed, sendJson } from '../http-utils.js';
import type { AuthenticatedSession } from '../types.js';
import type { ProjectRouteContext } from './context.js';

function requireDesktopAdminApprove(
  ctx: ProjectRouteContext,
  session: AuthenticatedSession | null,
): AuthenticatedSession {
  const verified = ctx.requireScope(session, 'approve');
  if (verified.role !== 'desktop-admin') {
    throw Object.assign(
      new Error(`Forbidden: role "${verified.role}" cannot perform desktop-admin interactive run launch`),
      { statusCode: 403 },
    );
  }
  return verified;
}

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

  // Read-only server-prepared interactive run launch review: POST /api/runs/:id/launch/prepare
  const runLaunchPrepareMatch = /^\/api\/runs\/([^/]+)\/launch\/prepare$/.exec(pathname);
  if (runLaunchPrepareMatch && method === 'POST') {
    const verifiedSession = requireDesktopAdminApprove(ctx, session);
    const runId = decodeSegment(runLaunchPrepareMatch[1]!);
    const body = await readJsonBody(req);
    const studyId = typeof body.study_id === 'string' ? body.study_id.trim() : '';
    if (!studyId) {
      sendJson(res, 400, { error: 'study_id is required' });
      return true;
    }
    const projectId = typeof body.project_id === 'string' ? body.project_id.trim() : '';
    if (!projectId) {
      sendJson(res, 400, { error: 'project_id is required' });
      return true;
    }
    if (projectId !== ctx.project.id) {
      conflict(`Wrong project for run launch preparation: expected ${ctx.project.id}, received ${projectId}`);
    }
    const approvals = ctx.getApprovals(tabKey);
    const prepared = ctx.withReadStore(store =>
      approvals.prepareRunLaunch(store, ctx.projectRoot, studyId, runId, {
        projectId: ctx.project.id,
        sessionTokenId: verifiedSession.tokenId,
      }),
    );
    sendJson(res, 200, prepared);
    return true;
  }

  // Record non-approved interactive run launch outcome (refused | cancelled | expired | display_failed):
  // POST /api/runs/:id/launch/outcome
  const runLaunchOutcomeMatch = /^\/api\/runs\/([^/]+)\/launch\/outcome$/.exec(pathname);
  if (runLaunchOutcomeMatch && method === 'POST') {
    const verifiedSession = requireDesktopAdminApprove(ctx, session);
    const runId = decodeSegment(runLaunchOutcomeMatch[1]!);
    const approvals = ctx.getApprovals(tabKey);
    const body = await readJsonBody(req);
    if (!ctx.hasActiveApprovals(tabKey, approvals)) conflict('Review invalidated by navigation');
    const result = ctx.withWriteStore(store =>
      approvals.recordRunLaunchOutcome(store, ctx.projectRoot, runId, body, {
        projectId: ctx.project.id,
        sessionTokenId: verifiedSession.tokenId,
      }),
    );
    sendJson(res, 200, result);
    return true;
  }

  // Confirmed interactive run launch commit: POST /api/runs/:id/launch
  const runLaunchCommitMatch = /^\/api\/runs\/([^/]+)\/launch$/.exec(pathname);
  if (runLaunchCommitMatch && method === 'POST') {
    const verifiedSession = requireDesktopAdminApprove(ctx, session);
    const runId = decodeSegment(runLaunchCommitMatch[1]!);
    const approvals = ctx.getApprovals(tabKey);
    const body = await readJsonBody(req);
    if (!ctx.hasActiveApprovals(tabKey, approvals)) conflict('Review invalidated by navigation');
    requireConfirmed(body, 'launch run');
    const result = ctx.withWriteStore(store =>
      approvals.commitRunLaunch(store, ctx.projectRoot, runId, body, {
        projectId: ctx.project.id,
        sessionTokenId: verifiedSession.tokenId,
      }),
    );
    sendJson(res, 200, {
      launched: result.launched,
      already_launched: result.already_launched,
      duplicate: result.duplicate,
      project_id: result.project_id,
      study_id: result.study_id,
      run_id: result.run_id,
      job_id: result.job_id,
      approval_digest: result.approval_digest,
      source_digest: result.source_digest,
      job: projectBrowserJob(result.job, resolveJobKind(result.run.spec)),
    });
    return true;
  }

  // Explicit study grant revocation: POST /api/studies/:id/revoke (desktop-admin only).
  // Revokes future dispatch immediately (and stops any in-process Auto Mode loop) while allowing
  // already-running detached active jobs to finish cleanly.
  const revokeMatch = /^\/api\/studies\/([^/]+)\/revoke$/.exec(pathname);
  if (revokeMatch && method === 'POST') {
    requireDesktopAdminApprove(ctx, session);
    const studyId = decodeSegment(revokeMatch[1]!);
    const body = await readJsonBody(req);
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : 'Revoked from Desktop';
    const result = ctx.withWriteStore(store =>
      revokeStudyGrant(store, studyId, { reason, by: 'desktop-admin' }),
    );
    await ctx.autoMode.stopAndWait(studyId);
    sendJson(res, 200, {
      ...result,
      auto_mode: ctx.autoMode.getStatusForStudy(studyId, result.study.status),
    });
    return true;
  }

  // Read-only server-prepared approval review routes: /api/studies/:id/(approve|approve-unlock|apply)/prepare
  const prepareMatch = /^\/api\/studies\/([^/]+)\/(approve|approve-unlock|apply)\/prepare$/.exec(pathname);
  if (prepareMatch && method === 'POST') {
    const studyId = decodeSegment(prepareMatch[1]!);
    const kind = prepareMatch[2]!;
    if (kind === 'approve') {
      const verifiedSession = ctx.requireScope(session, 'approve');
      const approvals = ctx.getApprovals(tabKey);
      const prepared = ctx.withReadStore(store =>
        approvals.prepareStudy(store, ctx.projectRoot, studyId, { sessionTokenId: verifiedSession.tokenId }),
      );
      sendJson(res, 200, prepared);
      return true;
    }
    if (kind === 'approve-unlock') {
      const verifiedSession = ctx.requireScope(session, 'unlock');
      const approvals = ctx.getApprovals(tabKey);
      const prepared = ctx.withReadStore(store =>
        approvals.prepareUnlock(store, ctx.projectRoot, studyId, { sessionTokenId: verifiedSession.tokenId }),
      );
      sendJson(res, 200, prepared);
      return true;
    }
    const verifiedSession = ctx.requireScope(session, 'apply');
    const approvals = ctx.getApprovals(tabKey);
    const body = await readJsonBody(req);
    const runId = typeof body.run_id === 'string' ? body.run_id.trim() : '';
    if (!runId) {
      sendJson(res, 400, { error: 'run_id is required' });
      return true;
    }
    const branchName = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined;
    const prepared = ctx.withReadStore(store =>
      approvals.prepareApply(store, ctx.projectRoot, studyId, runId, branchName, {
        sessionTokenId: verifiedSession.tokenId,
      }),
    );
    sendJson(res, 200, prepared);
    return true;
  }

  const commitMatch = /^\/api\/studies\/([^/]+)\/(approve|approve-unlock|reject-unlock|apply)$/.exec(pathname);
  if (!commitMatch || method !== 'POST') return false;

  const studyId = decodeSegment(commitMatch[1]!);
  const action = commitMatch[2]!;

  if (action === 'approve') {
    const verifiedSession = ctx.requireScope(session, 'approve');
    const approvals = ctx.getApprovals(tabKey);
    const body = await readJsonBody(req);
    if (!ctx.hasActiveApprovals(tabKey, approvals)) conflict('Review invalidated by navigation');
    requireConfirmed(body, 'approve study');
    const result = ctx.withWriteStore(store =>
      approvals.commitStudyApproval(store, ctx.projectRoot, studyId, body, {
        sessionTokenId: verifiedSession.tokenId,
      }),
    );
    sendJson(res, 200, result);
    return true;
  }

  if (action === 'approve-unlock') {
    const verifiedSession = ctx.requireScope(session, 'unlock');
    const approvals = ctx.getApprovals(tabKey);
    const body = await readJsonBody(req);
    if (!ctx.hasActiveApprovals(tabKey, approvals)) conflict('Review invalidated by navigation');
    requireConfirmed(body, 'approve study unlock');
    const result = ctx.withWriteStore(store =>
      approvals.commitUnlockApproval(store, ctx.projectRoot, studyId, body, {
        sessionTokenId: verifiedSession.tokenId,
      }),
    );
    sendJson(res, 200, result);
    return true;
  }

  if (action === 'reject-unlock') {
    const verifiedSession = ctx.requireScope(session, 'unlock');
    const approvals = ctx.getApprovals(tabKey);
    const body = await readJsonBody(req);
    if (!ctx.hasActiveApprovals(tabKey, approvals)) conflict('Review invalidated by navigation');
    requireConfirmed(body, 'reject study unlock');
    const result = ctx.withWriteStore(store =>
      approvals.commitUnlockRejection(store, ctx.projectRoot, studyId, body, {
        sessionTokenId: verifiedSession.tokenId,
      }),
    );
    sendJson(res, 200, result);
    return true;
  }

  if (action === 'apply') {
    const verifiedSession = ctx.requireScope(session, 'apply');
    const approvals = ctx.getApprovals(tabKey);
    const body = await readJsonBody(req);
    if (!ctx.hasActiveApprovals(tabKey, approvals)) conflict('Review invalidated by navigation');
    requireConfirmed(body, 'apply study run');
    const result = ctx.withWriteStore(store =>
      approvals.commitApplyApproval(store, ctx.projectRoot, studyId, body, {
        sessionTokenId: verifiedSession.tokenId,
      }),
    );
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
