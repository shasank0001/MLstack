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

function limit(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw Object.assign(new Error(`${name} must be an integer from ${min} to ${max}`), { statusCode: 400 });
  }
  return value;
}

function startStudyController(ctx: ProjectRouteContext, studyId: string, body: Record<string, unknown>) {
  const recoverAttemptId = body.recover_attempt_id;
  if (recoverAttemptId !== undefined && (typeof recoverAttemptId !== 'string' || !recoverAttemptId.trim())) {
    throw Object.assign(new Error('Expected an attempt ID'), { statusCode: 400 });
  }
  const maxTurns = limit(body.max_turns, 'max_turns', 1, 200);
  const maxTransientRetries = limit(body.max_transient_retries, 'max_transient_retries', 0, 3);
  const timeout = limit(body.turn_timeout_sec, 'turn_timeout_sec', 1, 3600);
  if (body.wait_on_pause !== undefined && typeof body.wait_on_pause !== 'boolean') {
    throw Object.assign(new Error('wait_on_pause must be a boolean'), { statusCode: 400 });
  }
  // A project ledger cannot select a subscription. Pin request overrides in private daemon state.
  const pinned = recoverAttemptId ? ctx.history.db.prepare(
    'SELECT provider, model, effort, limits_v1 FROM study_recovery_config WHERE project_id=? AND study_id=? AND attempt_id=?',
  ).get(ctx.project.id, studyId, recoverAttemptId) as { provider: string; model: string | null; effort: string | null; limits_v1: string | null } | undefined : undefined;
  if (recoverAttemptId && !pinned) conflict('Missing private recovery binding for this attempt');
  // Existing pre-limits bindings used a 120s timeout and waited on pause on restart.
  const limits = pinned?.limits_v1 != null ? JSON.parse(pinned.limits_v1) as Record<string, unknown> : undefined;
  if (limits !== undefined && (!limits || typeof limits.wait_on_pause !== 'boolean' ||
      !limit(limits.turn_timeout_sec, 'turn_timeout_sec', 1, 3600))) conflict('Invalid recovery limits');
  const waitOnPause = pinned ? limits?.wait_on_pause !== false : body.wait_on_pause ?? true;
  const turnTimeoutSec = pinned ? Number(limits?.turn_timeout_sec ?? 120) : timeout ?? 120;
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
    onAttemptStarted: (attemptId, budget) => {
      if (limits && (limits.turn_limit !== budget.turn_limit || limits.retry_limit !== budget.retry_limit)) {
        conflict('Attempt limits changed since launch');
      }
      const snapshot = { ...budget, wait_on_pause: waitOnPause, turn_timeout_sec: turnTimeoutSec };
      ctx.history.db.prepare(`INSERT OR REPLACE INTO study_recovery_config
        (project_id, study_id, attempt_id, provider, model, effort, limits_v1) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(ctx.project.id, studyId, attemptId, resolvedAdapter.providerId, model, effort, JSON.stringify(snapshot));
    },
    canSchedule: detectAvailableGpuIds().length ? ctx.canSchedule : undefined,
    maxTurns,
    maxTransientRetries,
    turnTimeoutSec,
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
