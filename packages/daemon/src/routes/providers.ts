import type { IncomingMessage, ServerResponse } from 'node:http';
import { decodeSegment, parseOptionalAgentConfigId, readJsonBody, sendJson } from '../http-utils.js';
import type { AuthenticatedSession } from '../types.js';
import type { ProjectRouteContext } from './context.js';

export async function handleProviderRoutes(
  ctx: ProjectRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = urlObj.pathname;

  if (method === 'GET' && pathname === '/api/providers') {
    if (ctx.auth.requireAuthForReads || session) {
      ctx.requireScope(session, 'read');
    }
    sendJson(res, 200, {
      default_provider: ctx.providerRegistry.defaultProviderId(),
      acp_mode: ctx.acpMode,
      providers: ctx.providerRegistry.listProviders(),
    });
    return true;
  }

  const checkMatch = /^\/api\/providers\/([^/]+)\/check$/.exec(pathname);
  if (checkMatch && method === 'POST') {
    ctx.requireScope(session, 'write');
    const providerId = decodeSegment(checkMatch[1]!);
    if (!ctx.providerRegistry.hasProvider(providerId)) {
      sendJson(res, 404, {
        error: `Unknown provider "${providerId}". MLStack will not silently substitute another provider.`,
      });
      return true;
    }
    try {
      const check = await ctx.providerRegistry.checkProvider(providerId, {
        cwd: ctx.projectRoot,
        verifySession: true,
        timeoutMs: 8000,
      });
      if (providerId === ctx.providerRegistry.defaultProviderId() && check.ok) {
        ctx.setCachedAgentConfig(check.sessionConfig ?? null);
      }
      sendJson(res, 200, {
        provider_id: check.providerId,
        ok: check.ok,
        state: check.state,
        detail: check.detail,
        action: check.action,
        config: check.sessionConfig,
      });
    } catch {
      sendJson(res, 502, { error: `Could not check provider "${providerId}".` });
    }
    return true;
  }

  const studyConfigMatch = /^\/api\/studies\/([^/]+)\/agent-config$/.exec(pathname);
  if (studyConfigMatch) {
    const studyId = decodeSegment(studyConfigMatch[1]!);
    if (method === 'GET') {
      if (ctx.auth.requireAuthForReads || session) {
        ctx.requireScope(session, 'read');
      }
      const config = ctx.history.getStudyAgentConfig(ctx.project, studyId);
      sendJson(res, 200, {
        study_id: studyId,
        config,
        default_provider: ctx.providerRegistry.defaultProviderId(),
      });
      return true;
    }
    if (method === 'POST' || method === 'PUT') {
      ctx.requireScope(session, 'write');
      const body = await readJsonBody(req);
      const provider =
        body.provider === null || body.provider === ''
          ? null
          : parseOptionalAgentConfigId(body.provider, 'provider');
      const model =
        body.model === null || body.model === ''
          ? null
          : parseOptionalAgentConfigId(body.model, 'model');
      const effort =
        body.effort === null || body.effort === ''
          ? null
          : parseOptionalAgentConfigId(body.effort, 'effort');
      if (provider && !ctx.providerRegistry.hasProvider(provider)) {
        sendJson(res, 400, {
          error: `Unknown provider "${provider}". Select a configured provider without silent fallback.`,
        });
        return true;
      }
      ctx.withReadStore(store => store.study(studyId));
      const saved = ctx.history.setStudyAgentConfig(ctx.project, studyId, {
        ...(body.provider !== undefined ? { provider } : {}),
        ...(body.model !== undefined ? { model } : {}),
        ...(body.effort !== undefined ? { effort } : {}),
      });
      sendJson(res, 200, {
        study_id: studyId,
        config: saved,
      });
      return true;
    }
  }

  return false;
}
