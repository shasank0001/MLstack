import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { detectAvailableGpuIds } from '@mlstack/engine';
import type { AutoModeEvent } from '@mlstack/autonomy';
import { conflict } from '../history.js';
import { decodeSegment, parseOptionalAgentConfigId, readJsonBody, sendJson } from '../http-utils.js';
import { sanitizeAutoModeEvent } from '../sanitize.js';
import type { AuthenticatedSession } from '../types.js';
import type { ProjectRouteContext } from './context.js';

export async function handleAutoModeRoutes(
  ctx: ProjectRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = urlObj.pathname;

  const statusMatch = /^\/api\/studies\/([^/]+)\/auto-mode$/.exec(pathname);
  if (statusMatch && method === 'GET') {
    if (ctx.auth.requireAuthForReads || session) {
      ctx.requireScope(session, 'read');
    }
    const studyId = decodeSegment(statusMatch[1]!);
    let liveStudyStatus: string | null = null;
    try {
      liveStudyStatus = ctx.withReadStore(store => store.study(studyId).status ?? null);
    } catch {
      liveStudyStatus = null;
    }
    sendJson(res, 200, {
      study_id: studyId,
      auto_mode: ctx.autoMode.getStatusForStudy(studyId, liveStudyStatus),
    });
    return true;
  }

  const actionMatch = /^\/api\/studies\/([^/]+)\/auto-mode\/(start|stop)$/.exec(pathname);
  if (!actionMatch || method !== 'POST') return false;

  const studyId = decodeSegment(actionMatch[1]!);
  const sub = actionMatch[2]!;
  if (sub === 'start') {
    ctx.requireScope(session, 'auto_start');
    const body = await readJsonBody(req);
    const maxTurns = typeof body.max_turns === 'number' && Number.isInteger(body.max_turns) ? body.max_turns : undefined;
    const waitOnPause = typeof body.wait_on_pause === 'boolean' ? body.wait_on_pause : true;
    const savedConfig = ctx.history.getStudyAgentConfig(ctx.project, studyId);
    const requestedProvider = parseOptionalAgentConfigId(body.provider, 'provider') ?? savedConfig.provider;
    const model = parseOptionalAgentConfigId(body.model, 'model') ?? savedConfig.model;
    const effort = parseOptionalAgentConfigId(body.effort, 'effort') ?? savedConfig.effort;
    const resolvedAdapter = ctx.resolveAdapterForProvider(requestedProvider);
    if (!resolvedAdapter.adapter) {
      sendJson(res, resolvedAdapter.statusCode ?? 503, { error: resolvedAdapter.error ?? ctx.acpDetail });
      return true;
    }
    ctx.verify();
    if (ctx.history.warning) conflict('Auto Mode requires a private project registry');
    let autoTurn: string | null = null;
    let sequence = 0;
    const status = ctx.autoMode.start(ctx.projectRoot, studyId, resolvedAdapter.adapter, {
      verify: ctx.verify,
      canSchedule: detectAvailableGpuIds().length ? ctx.canSchedule : undefined,
      maxTurns,
      waitOnPause,
      model,
      effort,
      providerCapabilityCheck: ctx.providerRegistry.getEnforcementCapability
        ? () => {
            const cap = ctx.providerRegistry.getEnforcementCapability!(resolvedAdapter.providerId);
            if (cap && !cap.supports_unattended_enforcement) {
              return {
                ok: false,
                reason: cap.warnings[0] ?? `Provider "${resolvedAdapter.providerId}" failed unattended capability enforcement.`,
                remedy: cap.remedy,
              };
            }
            return { ok: true };
          }
        : undefined,
      onProviderBoundaryViolation: audit => {
        ctx.providerRegistry.recordProviderBoundaryViolation?.(
          resolvedAdapter.providerId,
          audit.summary,
          audit.remedy,
        );
      },
      onAutoModeEvent: (sid: string, ev: AutoModeEvent) => {
        if (ev.type === 'turn_started') {
          autoTurn = randomBytes(16).toString('hex');
          sequence = 0;
        }
        ctx.broadcastSse(
          'auto_mode_event',
          {
            study_id: sid,
            turn_id: autoTurn,
            run_id: 'run_id' in ev ? ev.run_id : null,
            event: sanitizeAutoModeEvent(ev),
          },
          { studyId: sid },
        );
        if (ev.type === 'turn_completed') autoTurn = null;
      },
      onTurnEvent: (sid, safeEv) => {
        ctx.broadcastSse(
          'auto_mode_turn_event',
          {
            study_id: sid,
            turn_id: autoTurn,
            sequence: ++sequence,
            source: 'auto_mode',
            event: safeEv,
          },
          { studyId: sid },
        );
      },
    });
    sendJson(res, 200, { auto_mode: status });
    return true;
  }

  ctx.requireScope(session, 'stop');
  const stopped = await ctx.autoMode.stopAndWait(studyId);
  let liveStudyStatus: string | null = null;
  try {
    liveStudyStatus = ctx.withReadStore(store => store.study(studyId).status ?? null);
  } catch {
    liveStudyStatus = null;
  }
  sendJson(res, 200, { stopped, auto_mode: ctx.autoMode.getStatusForStudy(studyId, liveStudyStatus) });
  return true;
}
