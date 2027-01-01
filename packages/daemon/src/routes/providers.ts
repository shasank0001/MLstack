import { conflict } from '../history.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DaemonAuthManager } from '../auth.js';
import { decodeSegment, parseOptionalAgentConfigId, readJsonBody, sendJson } from '../http-utils.js';
import type {
  AuthenticatedSession,
  DaemonAgentSessionConfig,
  DaemonProviderCheckResult,
  DaemonProviderRegistry,
  DaemonProviderSignedInState,
  DaemonProviderSummary,
} from '../types.js';
import type { ProjectRouteContext } from './context.js';

export function normalizeProviderSummary(raw: DaemonProviderSummary): DaemonProviderSummary {
  const installed = raw.installed ?? raw.available;
  const verified = raw.verified ?? (raw.kind === 'mock' ? raw.available : installed && raw.authState === 'ready');
  const signedIn: DaemonProviderSignedInState =
    raw.signedIn ??
    (!installed || raw.authState === 'not_configured' || raw.authState === 'auth_required'
      ? 'no'
      : verified && raw.authState === 'ready'
        ? 'yes'
        : 'unknown');
  return {
    ...raw,
    installed,
    signedIn,
    verified,
    checkedAt: raw.checkedAt ?? null,
    signInCommand: raw.signInCommand ?? null,
  };
}

function formatCheckPayload(
  check: DaemonProviderCheckResult,
  updated: DaemonProviderSummary | null,
) {
  const installed = check.installed ?? updated?.installed ?? check.state !== 'not_configured';
  const verified = check.verified ?? updated?.verified ?? (check.ok && check.state === 'ready');
  const signedIn: DaemonProviderSignedInState =
    check.signedIn ??
    updated?.signedIn ??
    (!installed || check.state === 'not_configured' || check.state === 'auth_required'
      ? 'no'
      : verified && check.state === 'ready'
        ? 'yes'
        : 'unknown');
  const checkedAt = check.checkedAt ?? updated?.checkedAt ?? new Date().toISOString();
  const signInCommand = check.signInCommand ?? updated?.signInCommand ?? null;
  const providerVersion = check.providerVersion ?? updated?.providerVersion ?? null;
  const enforcement = check.enforcement ?? updated?.enforcement ?? null;
  return {
    provider_id: check.providerId,
    ok: check.ok,
    state: check.state,
    installed,
    signed_in: signedIn,
    verified,
    checked_at: checkedAt,
    sign_in_command: signInCommand,
    provider_version: providerVersion,
    enforcement,
    detail: check.detail,
    action: check.action,
    config: check.sessionConfig,
    provider: updated,
  };
}

export interface GlobalProviderRouteContext {
  providerRegistry: DaemonProviderRegistry;
  acpMode: 'antigravity' | 'mock';
  auth: DaemonAuthManager;
  cwd: string;
  onDefaultConfigUpdated?: (config: DaemonAgentSessionConfig | null) => void;
}

export async function handleGlobalProviderRoutes(
  ctx: GlobalProviderRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = urlObj.pathname;

  if (method === 'GET' && pathname === '/api/providers') {
    if (ctx.auth.requireAuthForReads || session) {
      ctx.auth.requireScope(session, 'read');
    }
    sendJson(res, 200, {
      default_provider: ctx.providerRegistry.defaultProviderId(),
      acp_mode: ctx.acpMode,
      providers: ctx.providerRegistry.listProviders().map(normalizeProviderSummary),
    });
    return true;
  }

  const checkMatch = /^\/api\/providers\/([^/]+)\/check$/.exec(pathname);
  if (checkMatch && method === 'POST') {
    ctx.auth.requireScope(session, 'write');
    const providerId = decodeSegment(checkMatch[1]!);
    if (!ctx.providerRegistry.hasProvider(providerId)) {
      sendJson(res, 404, {
        error: `Unknown provider "${providerId}". MLStack will not silently substitute another provider.`,
      });
      return true;
    }
    try {
      const check = await ctx.providerRegistry.checkProvider(providerId, {
        cwd: ctx.cwd,
        verifySession: true,
        timeoutMs: 8000,
      });
      if (providerId === ctx.providerRegistry.defaultProviderId() && check.ok) {
        ctx.onDefaultConfigUpdated?.(check.sessionConfig ?? null);
      }
      const listed = ctx.providerRegistry.listProviders().find(p => p.id === providerId);
      sendJson(res, 200, formatCheckPayload(check, listed ? normalizeProviderSummary(listed) : null));
    } catch {
      sendJson(res, 502, { error: `Could not check provider "${providerId}".` });
    }
    return true;
  }

  const verifyMatch = /^\/api\/providers\/([^/]+)\/verify-enforcement$/.exec(pathname);
  if (verifyMatch && method === 'POST') {
    // Running an enforcement probe executes a bounded provider turn and updates host capability trust.
    // Restrict strictly to desktop-admin (`approve` scope); never allow browser-local, remote-monitor, or coordinator.
    ctx.auth.requireScope(session, 'approve');
    const providerId = decodeSegment(verifyMatch[1]!);
    if (!ctx.providerRegistry.hasProvider(providerId)) {
      sendJson(res, 404, {
        error: `Unknown provider "${providerId}". MLStack will not silently substitute another provider.`,
      });
      return true;
    }
    if (!ctx.providerRegistry.verifyProviderEnforcement) {
      sendJson(res, 409, {
        error: `Provider enforcement verification is not available for "${providerId}" in this daemon configuration.`,
      });
      return true;
    }
    const body = await readJsonBody(req);
    const rawTimeout = body.timeout_sec;
    if (rawTimeout !== undefined && (typeof rawTimeout !== 'number' ||
        !Number.isInteger(rawTimeout) || rawTimeout < 5 || rawTimeout > 60)) {
      sendJson(res, 400, { error: 'timeout_sec must be an integer between 5 and 60.' });
      return true;
    }
    try {
      const result = await ctx.providerRegistry.verifyProviderEnforcement(providerId, {
        cwd: ctx.cwd,
        timeoutSec: rawTimeout,
      });
      const listed = ctx.providerRegistry.listProviders().find(p => p.id === providerId);
      sendJson(res, 200, {
        provider_id: result.providerId,
        ok: result.ok,
        provider_version: result.providerVersion,
        enforcement: result.capability,
        detail: result.detail,
        action: result.action,
        provider: listed ? normalizeProviderSummary(listed) : null,
      });
    } catch {
      sendJson(res, 502, { error: `Could not verify host permission callback mediation for "${providerId}".` });
    }
    return true;
  }

  return false;
}

export async function handleProviderRoutes(
  ctx: ProjectRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = urlObj.pathname;

  if (
    await handleGlobalProviderRoutes(
      {
        providerRegistry: ctx.providerRegistry,
        acpMode: ctx.acpMode,
        auth: ctx.auth,
        cwd: ctx.projectRoot,
        onDefaultConfigUpdated: cfg => ctx.setCachedAgentConfig(cfg),
      },
      req,
      res,
      urlObj,
      session,
    )
  ) {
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
      if (body.limits !== undefined && ctx.history.warning) conflict('Study defaults require private storage');
      const saved = ctx.history.setStudyAgentConfig(ctx.project, studyId, {
        limits: body.limits,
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
