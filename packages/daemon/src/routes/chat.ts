import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildStudyStatePacket,
  type AgentAdapter,
  type AgentTurnEvent,
  type StudyStatePacket,
} from '@mlstack/autonomy';
import { conflict } from '../history.js';
import {
  emptyOnboardingPacket,
  parseMode,
  parseOptionalAgentConfigId,
  readJsonBody,
  resolveValidatedChatStudyPaths,
  sendJson,
} from '../http-utils.js';
import { MOCK_ACP_SESSION_CONFIG } from '../mock-acp.js';
import {
  createUiEventStream,
  sanitizeInteractiveTurnResult,
  sanitizePublicFailureMessage,
} from '../sanitize.js';
import { isCheckableAgentAdapter, type AuthenticatedSession } from '../types.js';
import type { ActiveChatTurn, ProjectRouteContext } from './context.js';

export async function handleChatRoutes(
  ctx: ProjectRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  scoped: boolean,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = urlObj.pathname;

  if (method === 'GET' && pathname === '/api/chat/options') {
    if (ctx.auth.requireAuthForReads || session) {
      ctx.requireScope(session, 'read');
    }
    if (ctx.acpMode === 'mock') {
      sendJson(res, 200, { available: true, config: MOCK_ACP_SESSION_CONFIG });
      return true;
    }
    if (!isCheckableAgentAdapter(ctx.adapter)) {
      sendJson(res, 200, { available: false, config: null });
      return true;
    }
    const cached = ctx.getCachedAgentConfig();
    if (cached !== undefined) {
      sendJson(res, 200, { available: cached !== null, config: cached });
      return true;
    }
    try {
      const check = await ctx.adapter.checkConnection({
        cwd: ctx.projectRoot,
        verifySession: true,
        timeoutMs: 8000,
      });
      const next = check.ok ? (check.sessionConfig ?? null) : null;
      ctx.setCachedAgentConfig(next);
      sendJson(res, 200, { available: check.ok && next !== null, config: next });
    } catch {
      sendJson(res, 200, { available: false, config: null });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/chat/check') {
    ctx.requireScope(session, 'write');
    if (!isCheckableAgentAdapter(ctx.adapter) || ctx.acpMode === 'mock') {
      sendJson(res, 409, { error: 'No local ACP launch configuration to check.' });
      return true;
    }
    try {
      const check = await ctx.adapter.checkConnection({
        cwd: ctx.projectRoot,
        verifySession: true,
      });
      if (check.ok) ctx.setCachedAgentConfig(check.sessionConfig ?? null);
      const detail = {
        ready: 'ACP v1 session opened successfully. The test session has closed.',
        auth_required: 'Sign in with agy in a terminal, then check again.',
        not_configured: 'Verify the configured executable and restart the workbench.',
        protocol_error: 'Expected ACP v1. Verify that the CLI supports agy acp.',
        timeout: 'ACP timed out. Check the local CLI and authentication.',
        failed: 'Session failed. Check agy acp and sign in with agy.',
      }[check.state];
      sendJson(res, 200, { state: check.state, detail, config: check.sessionConfig ?? null });
    } catch {
      sendJson(res, 502, { error: 'Could not check ACP setup.' });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/chat/cancel') {
    ctx.requireScope(session, 'write');
    const body = await readJsonBody(req);
    const turnId = typeof body.turn_id === 'string' && body.turn_id.trim() ? body.turn_id.trim() : null;
    const clientId = typeof body.client_id === 'string' && body.client_id.trim() ? body.client_id.trim() : null;
    const hasStudyFilter = body.study_id !== undefined;
    const studyFilter =
      body.study_id === null
        ? null
        : typeof body.study_id === 'string' && body.study_id.trim()
          ? body.study_id.trim()
          : null;
    if (!turnId && !clientId) {
      sendJson(res, 400, { error: 'turn_id or client_id is required to cancel an interactive chat turn' });
      return true;
    }
    ctx.verify();
    const thread = scoped ? ctx.history.thread(ctx.project, body.thread_id).id : null;
    if (scoped && (!turnId || !clientId || !hasStudyFilter || body.study_id !== studyFilter)) {
      conflict('Missing cancellation scope');
    }
    const cancelledIds: string[] = [];
    for (const active of ctx.activeChatTurns.values()) {
      if (active.thread !== thread) continue;
      if (turnId && active.turnId !== turnId) continue;
      if (clientId && active.clientId !== clientId) continue;
      if (hasStudyFilter && active.studyId !== studyFilter) continue;
      active.controller.abort();
      cancelledIds.push(active.turnId);
    }
    sendJson(res, 200, { cancelled: cancelledIds.length > 0, turn_ids: cancelledIds });
    return true;
  }

  if (method === 'POST' && pathname === '/api/chat/turn') {
    ctx.requireScope(session, 'write');
    if (!ctx.adapter) {
      sendJson(res, 503, { error: ctx.acpDetail });
      return true;
    }
    const body = await readJsonBody(req);
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      sendJson(res, 400, { error: 'prompt is required' });
      return true;
    }
    const mode = parseMode(body.mode ?? 'discuss');
    const model = parseOptionalAgentConfigId(body.model, 'model');
    const effort = parseOptionalAgentConfigId(body.effort, 'effort');
    const clientId = typeof body.client_id === 'string' && body.client_id.trim() ? body.client_id.trim() : null;
    const turnId =
      typeof body.turn_id === 'string' && body.turn_id.trim()
        ? body.turn_id.trim()
        : `turn-${randomBytes(8).toString('hex')}`;

    let studyId: string | null = null;
    if (body.study_id !== undefined && body.study_id !== null) {
      if (typeof body.study_id !== 'string' || !body.study_id.trim()) {
        sendJson(res, 400, {
          error: 'Invalid study_id: must be a non-empty string, or omit/null study_id for explicit onboarding',
        });
        return true;
      }
      studyId = body.study_id.trim();
    }

    let statePacket: ReturnType<typeof buildStudyStatePacket> | null = null;
    let mutablePaths: string[] = [];
    let immutablePaths: string[] = [];
    if (studyId !== null) {
      try {
        ctx.chatSnapshot(store => {
          const study = store.study(studyId);
          const validated = resolveValidatedChatStudyPaths(study);
          mutablePaths = validated.mutablePaths;
          immutablePaths = validated.immutablePaths;
          statePacket = buildStudyStatePacket(store, studyId);
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const isMissing = /not found|must be a real project-local directory/i.test(msg);
        sendJson(res, isMissing ? 404 : 500, {
          error: `Failed to load study context "${studyId}": ${msg}`,
        });
        return true;
      }
    }

    ctx.verify();
    const t = scoped ? ctx.history.thread(ctx.project, body.thread_id) : null;
    if (t && (t.study_id !== studyId || !clientId || body.turn_id !== turnId || !/^[a-zA-Z0-9_-]{1,128}$/.test(turnId))) {
      conflict('Missing or mismatched turn scope');
    }
    const thread = t?.id ?? null;
    const key = JSON.stringify([thread, studyId, clientId, turnId]);
    const priorMessages = t
      ? ctx.history.view(t).messages.slice(-8).map(m => ({
          role: m.role === 'user' ? ('user' as const) : ('assistant' as const),
          text: m.text.slice(0, 512),
        }))
      : [];
    const packet: StudyStatePacket = statePacket ?? emptyOnboardingPacket();
    const record = t ? ctx.history.begin(t, turnId, clientId, prompt, mode, packet.active_run_ids) : null;
    const envelope = {
      project_id: ctx.project.id,
      thread_id: thread,
      adapter: ctx.adapter.name,
      acp_mode: ctx.acpMode,
      mode,
      study_id: studyId,
      client_id: clientId,
      turn_id: turnId,
    };
    if (record?.existing) {
      const { status, answer } = record.existing;
      sendJson(res, status === 'running' ? 202 : 200, { ...envelope, result: { status, summary: answer }, events: [] });
      return true;
    }
    if (ctx.activeChatTurns.has(key)) conflict('Turn already active');
    const turnController = new AbortController();
    const activeTurn: ActiveChatTurn = { thread, turnId, clientId, studyId, controller: turnController };
    ctx.activeChatTurns.set(key, activeTurn);
    const onDisconnect = () => {
      if (!res.writableEnded) {
        turnController.abort();
      }
    };
    res.once('close', onDisconnect);

    const projectEvent = createUiEventStream();
    let sequence = 0;
    const turnEvents: AgentTurnEvent[] = [];
    let result: Awaited<ReturnType<AgentAdapter['runTurn']>>;
    try {
      result = await ctx.adapter.runTurn({
        worktreeDir: ctx.projectRoot,
        statePacket: packet,
        priorMessages,
        prompt,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        permissions: {
          mode,
          // Interactive chat turns never auto-execute commands; execution remains gated.
          allow_execution: false,
          mutable_paths: mutablePaths,
          immutable_paths: immutablePaths,
        },
        timeout: ctx.chatTurnTimeoutSec,
        // Never persist interactive chat transcripts into the repository for any outcome.
        persistTranscript: false,
        signal: turnController.signal,
        onEvent: ev => {
          if (ctx.activeChatTurns.get(key) !== activeTurn || turnController.signal.aborted) return;
          turnEvents.push(ev);
          const safeEv = projectEvent(ev);
          if (!safeEv) return;
          ctx.broadcastSse(
            'chat_event',
            {
              thread_id: thread,
              study_id: studyId,
              source: 'chat',
              client_id: clientId,
              turn_id: turnId,
              mode,
              sequence: ++sequence,
              event: safeEv,
            },
            { thread, studyId, clientId, interactive: true },
          );
        },
      });
    } catch {
      if (record?.turn) ctx.history.finish(record.turn, 'failed', sanitizePublicFailureMessage('chat_turn'));
      if (!res.writableEnded) {
        sendJson(res, 502, { error: sanitizePublicFailureMessage('chat_turn') });
      }
      return true;
    } finally {
      res.removeListener('close', onDisconnect);
      ctx.activeChatTurns.delete(key);
    }

    if (!ctx.history.online(ctx.project) || turnController.signal.aborted) {
      result = { status: 'cancelled', summary: '', transcriptRef: null };
      turnEvents.length = 0;
    }
    const sanitized = sanitizeInteractiveTurnResult(result, turnEvents);
    if (record?.turn) ctx.history.finish(record.turn, sanitized.result.status, sanitized.result.summary, sanitized.events);
    if (!res.writableEnded) sendJson(res, 200, { ...envelope, ...sanitized });
    return true;
  }

  return false;
}
