import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { detectAvailableGpuIds } from '@mlstack/engine';
import {
  computeStudySearchGuidance,
  readStudyAttempt,
  resolveSearchStrategy,
  studyRecoveryStatus,
  type AutoModeEvent,
} from '@mlstack/autonomy';
import { readBinding, saveBinding, verifyBinding } from '../attempt-binding.js';
import { limit, parseMaxStagnation, parseSearchStrategy } from '../auto-limits.js';
import { recoveryReview } from '../recovery-summary.js';
import { bindRecall } from './memory.js';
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
    let searchGuidanceUnavailable = false;
    let recovery: ReturnType<typeof studyRecoveryStatus> | undefined;
    let projection: ReturnType<typeof computeStudySearchGuidance> | undefined;
    const baseStatus = ctx.autoMode.getStatusForStudy(studyId, null);
    const effectiveStrategy =
      baseStatus.search_strategy ??
      ctx.history.getStudyAgentConfig(ctx.project, studyId).limits?.searchStrategy ??
      'default';
    try {
      ctx.withReadStore(store => {
        const study = store.study(studyId);
        liveStudyStatus = study.status ?? null;
        if (liveStudyStatus) {
          recovery = studyRecoveryStatus(store, studyId);
          try {
            projection = computeStudySearchGuidance(store, studyId, {
              searchStrategy: resolveSearchStrategy(effectiveStrategy),
              verifyEvidence: false,
            });
          } catch {
            searchGuidanceUnavailable = true;
          }
        }
      });
    } catch {
      liveStudyStatus = null;
    }
    sendJson(res, 200, {
      study_id: studyId,
      auto_mode: {
        ...ctx.autoMode.getStatusForStudy(studyId, liveStudyStatus),
        ...(recovery ? { recovery } : {}),
        ...(projection ? {
          search_guidance: projection.guidance,
          search_strategy: projection.strategy,
          stagnation_count: projection.stagnation_count,
        } : {}),
        ...(searchGuidanceUnavailable ? { search_guidance_unavailable: true } : {}),
      },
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
    if (body.expected_recovery_revision !== undefined) {
      ctx.requireScope(session, 'approve');
      if (typeof body.expected_recovery_revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.expected_recovery_revision) ||
          !body.recover_attempt_id) {
        throw Object.assign(new Error('Expected an attempt and recovery revision'), { statusCode: 400 });
      }
    }
    if (body.recall !== undefined && body.recover_attempt_id !== undefined)
      conflict('Use a fresh attempt to share research memory.');
    const recall = bindRecall(ctx, session, studyId, body.recall, '');
    recall?.();
    const status = await startStudyController(ctx, studyId, body, recall);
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

export async function recoverSupervisedStudy(ctx: ProjectRouteContext, studyId: string): Promise<void> {
  const prior = ctx.withReadStore(store => readStudyAttempt(store, studyId));
  // A supervisor restart must not restart a stopped, cancelled or never-started study.
  if (!prior || prior.phase === 'stopped') return;
  await startStudyController(ctx, studyId, { recover_attempt_id: prior.attempt_id });
}

async function startStudyController(ctx: ProjectRouteContext, studyId: string, body: Record<string, unknown>, recall?: () => string) {
  const recoverAttemptId = body.recover_attempt_id;
  const expectedPriorAttemptId = body.expected_prior_attempt_id;
  if (expectedPriorAttemptId !== undefined && (recoverAttemptId !== undefined ||
      (expectedPriorAttemptId !== null && (typeof expectedPriorAttemptId !== 'string' || !expectedPriorAttemptId.trim())))) {
    throw Object.assign(new Error('Expected a prior attempt ID or null for a fresh start'), { statusCode: 400 });
  }
  if (recoverAttemptId !== undefined && (typeof recoverAttemptId !== 'string' || !recoverAttemptId.trim())) {
    throw Object.assign(new Error('Expected an attempt ID'), { statusCode: 400 });
  }
  const maxTurns = limit(body.max_turns, 'max_turns', 1, 200);
  const maxTransientRetries = limit(body.max_transient_retries, 'max_transient_retries', 0, 3);
  const timeout = limit(body.turn_timeout_sec, 'turn_timeout_sec', 1, 3600);
  const searchStrategyName = parseSearchStrategy(body.search_strategy);
  const maxStagnation = parseMaxStagnation(body.max_stagnation);
  if (body.wait_on_pause !== undefined && typeof body.wait_on_pause !== 'boolean') {
    throw Object.assign(new Error('wait_on_pause must be a boolean'), { statusCode: 400 });
  }
  // A project ledger cannot select a subscription. Pin request overrides in private daemon state.
  const pinned = recoverAttemptId
    ? readBinding(ctx.history.db, ctx.project.id, studyId, recoverAttemptId) : undefined;
  const waitOnPause = pinned?.wait_on_pause ?? body.wait_on_pause ?? true;
  const turnTimeoutSec = pinned?.turn_timeout_sec ?? timeout ?? 120;
  const effectiveSearchStrategy = pinned ? pinned.search_strategy : (searchStrategyName ?? 'default');
  const effectiveMaxStagnation = pinned ? pinned.max_stagnation : (maxStagnation ?? null);
  const savedConfig = pinned ?? ctx.history.getStudyAgentConfig(ctx.project, studyId);
  const requestedProvider = parseOptionalAgentConfigId(body.provider, 'provider') ?? savedConfig.provider;
  const model = parseOptionalAgentConfigId(body.model, 'model') ?? savedConfig.model;
  const effort = parseOptionalAgentConfigId(body.effort, 'effort') ?? savedConfig.effort;
  if (pinned && (requestedProvider !== pinned.provider || model !== pinned.model || effort !== pinned.effort ||
      (timeout !== undefined && timeout !== pinned.turn_timeout_sec) ||
      (body.wait_on_pause !== undefined && body.wait_on_pause !== pinned.wait_on_pause) ||
      (searchStrategyName !== undefined && searchStrategyName !== pinned.search_strategy) ||
      (maxStagnation !== undefined && maxStagnation !== pinned.max_stagnation) ||
      (maxTurns !== undefined && maxTurns !== pinned.turn_limit) ||
      (maxTransientRetries !== undefined && maxTransientRetries !== pinned.retry_limit))) {
    conflict('Recovery must use the original provider, model, effort and attempt limits');
  }
  const resolvedAdapter = ctx.resolveAdapterForProvider(requestedProvider);
  if (!resolvedAdapter.adapter) {
    throw Object.assign(new Error(resolvedAdapter.error ?? ctx.acpDetail), { statusCode: resolvedAdapter.statusCode ?? 503 });
  }
  ctx.verify();
  if (ctx.history.warning) conflict('Auto Mode requires a private project registry');
  if (ctx.providerRegistry.resolveProviderVersion) {
    try {
      await ctx.providerRegistry.resolveProviderVersion(resolvedAdapter.providerId, {
        cwd: ctx.projectRoot,
        timeoutMs: 5000,
      });
    } catch {
      conflict('Could not verify the active provider version for Auto Mode.');
    }
    ctx.verify();
  }
  let autoTurn: string | null = null;
  let sequence = 0;
  return ctx.autoMode.start(ctx.projectRoot, studyId, resolvedAdapter.adapter, {
    verify: ctx.verify, recall,
    providerId: resolvedAdapter.providerId,
    recoverAttemptId, expectedPriorAttemptId,
    verifyRecovery: pinned && (attempt => {
      const current = readBinding(ctx.history.db, ctx.project.id, studyId, attempt.attempt_id);
      if (current.provider !== resolvedAdapter.providerId || current.turn_timeout_sec !== turnTimeoutSec ||
          current.wait_on_pause !== waitOnPause || current.search_strategy !== effectiveSearchStrategy ||
          current.max_stagnation !== effectiveMaxStagnation || current.checkpoint !== pinned.checkpoint) {
        conflict('Private recovery settings changed while starting the attempt');
      }
      verifyBinding(attempt, current);
      if (body.expected_recovery_revision !== undefined) {
        const review = ctx.withReadStore(store => recoveryReview(ctx, store, attempt));
        if (!review || review.revision !== body.expected_recovery_revision) {
          conflict('Recovery details changed. Refresh the study and review the attempt again.');
        }
      }
    }),
    onAttemptProgress: (_progress, attempt) => saveBinding(ctx.history.db, ctx.project.id, attempt, {
      provider: resolvedAdapter.providerId, model, effort, wait_on_pause: waitOnPause,
      turn_timeout_sec: turnTimeoutSec, search_strategy: effectiveSearchStrategy,
      max_stagnation: effectiveMaxStagnation,
    }),
    canSchedule: detectAvailableGpuIds().length ? ctx.canSchedule : undefined,
    maxTurns,
    maxTransientRetries,
    turnTimeoutSec,
    waitOnPause,
    searchStrategy: resolveSearchStrategy(effectiveSearchStrategy),
    maxStagnation: effectiveMaxStagnation,
    model,
    effort,
    providerCapabilityCheck: ctx.providerRegistry.getEnforcementCapability
      ? () => {
          const cap = ctx.providerRegistry.getEnforcementCapability!(resolvedAdapter.providerId);
          if (!cap || !cap.supports_unattended_enforcement) {
            return {
              ok: false,
              reason:
                cap?.warnings[0] ??
                `Provider "${resolvedAdapter.providerId}" failed unattended host permission callback enforcement.`,
              remedy: cap?.remedy ?? null,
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
