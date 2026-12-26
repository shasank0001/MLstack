import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { detectAvailableGpuIds } from '@mlstack/engine';
import { readStudyAttempt, studyRecoveryStatus, type AutoModeEvent } from '@mlstack/autonomy';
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
      auto_mode: { ...ctx.autoMode.getStatusForStudy(studyId, liveStudyStatus),
        ...(liveStudyStatus ? { recovery: ctx.withReadStore(store => studyRecoveryStatus(store, studyId)) } : {}) },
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
    const status = startStudyController(ctx, studyId, body);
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

export function recoverSupervisedStudy(ctx: ProjectRouteContext, studyId: string): void {
  const prior = ctx.withReadStore(store => readStudyAttempt(store, studyId));
  // A supervisor restart must not restart a stopped, cancelled or never-started study.
  if (!prior || prior.phase === 'stopped') return;
  startStudyController(ctx, studyId, { recover_attempt_id: prior.attempt_id });
}

function startStudyController(ctx: ProjectRouteContext, studyId: string, body: Record<string, unknown>) {
  const recoverAttemptId = body.recover_attempt_id;
  if (recoverAttemptId !== undefined && (typeof recoverAttemptId !== 'string' || !recoverAttemptId.trim())) {
    throw Object.assign(new Error('Expected an attempt ID'), { statusCode: 400 });
  }
  const maxTurns = typeof body.max_turns === 'number' && Number.isInteger(body.max_turns) ? body.max_turns : undefined;
  const waitOnPause = typeof body.wait_on_pause === 'boolean' ? body.wait_on_pause : true;
  // A project ledger cannot select a subscription. Pin request overrides in private daemon state.
  const pinned = recoverAttemptId ? ctx.history.db.prepare(
    'SELECT provider, model, effort FROM study_recovery_config WHERE project_id=? AND study_id=? AND attempt_id=?',
  ).get(ctx.project.id, studyId, recoverAttemptId) as { provider: string; model: string | null; effort: string | null } | undefined : undefined;
  if (recoverAttemptId && !pinned) conflict('Missing private recovery binding for this attempt');
  const savedConfig = pinned ?? ctx.history.getStudyAgentConfig(ctx.project, studyId);
  const requestedProvider = parseOptionalAgentConfigId(body.provider, 'provider') ?? savedConfig.provider;
  const model = parseOptionalAgentConfigId(body.model, 'model') ?? savedConfig.model;
  const effort = parseOptionalAgentConfigId(body.effort, 'effort') ?? savedConfig.effort;
  const resolvedAdapter = ctx.resolveAdapterForProvider(requestedProvider);
  if (!resolvedAdapter.adapter) {
    throw Object.assign(new Error(resolvedAdapter.error ?? ctx.acpDetail), { statusCode: resolvedAdapter.statusCode ?? 503 });
  }
  ctx.verify();
  if (ctx.history.warning) conflict('Auto Mode requires a private project registry');
  let autoTurn: string | null = null;
  let sequence = 0;
  return ctx.autoMode.start(ctx.projectRoot, studyId, resolvedAdapter.adapter, {
    verify: ctx.verify,
    providerId: resolvedAdapter.providerId,
    recoverAttemptId,
    onAttemptStarted: attemptId => {
      ctx.history.db.prepare(`INSERT OR REPLACE INTO study_recovery_config
        (project_id, study_id, attempt_id, provider, model, effort) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(ctx.project.id, studyId, attemptId, resolvedAdapter.providerId, model, effort);
    },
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
}
