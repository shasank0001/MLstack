import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Run } from '@mlstack/engine';
import { opListEvents } from '@mlstack/cli';
import { conflict } from '../history.js';
import { projectLedgerEvent, sendJson } from '../http-utils.js';
import type { AuthenticatedSession } from '../types.js';
import type { ProjectRouteContext, SseClient } from './context.js';

function handleSseStream(
  ctx: ProjectRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  session: AuthenticatedSession | null,
): void {
  const sinceParam = req.headers['last-event-id'] ?? urlObj.searchParams.get('since');
  let lastSeq = 0;
  if (sinceParam !== null && sinceParam !== undefined && sinceParam !== '') {
    const parsed = Number(sinceParam);
    if (Number.isInteger(parsed) && parsed >= 0) lastSeq = parsed;
  }
  const rawClientId = urlObj.searchParams.get('client_id')?.trim() ?? '';
  const clientId = rawClientId ? rawClientId : null;
  const rawStudy = urlObj.searchParams.get('study')?.trim() ?? '';
  const onboardingOnly = rawStudy === '__none__' || rawStudy === '__onboarding__';
  const studyFilter = rawStudy && !onboardingOnly ? rawStudy : null;

  const thread = urlObj.searchParams.get('thread_id');
  if (thread && (!clientId || !rawStudy || ctx.history.thread(ctx.project, thread).study_id !== studyFilter)) {
    conflict('Wrong thread study');
  }
  const client: SseClient = {
    thread,
    res,
    clientId,
    studyId: studyFilter,
    onboardingOnly,
    tokenId: session?.tokenId ?? null,
    role: session?.role ?? null,
  };

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-MLStack-Auth-Version': String(ctx.auth.authVersion),
  });
  res.write(
    `event: connected\ndata: ${JSON.stringify({
      project: ctx.projectRoot,
      project_id: ctx.project.id,
      thread_id: thread,
      source: 'ledger',
      since_seq: lastSeq,
      acp_mode: ctx.acpMode,
      client_id: clientId,
      study: onboardingOnly ? null : studyFilter,
    })}\n\n`,
  );
  ctx.sseClients.add(client);

  const pollOnce = () => {
    try {
      const result = ctx.withReadStore(store => {
        const listed = opListEvents(store, { since_seq: lastSeq, limit: 100 });
        if (onboardingOnly) {
          return { events: [], maxSeq: listed.events.at(-1)?.seq ?? lastSeq };
        }
        if (!listed.events.length) return { events: [], maxSeq: lastSeq };
        const runs = studyFilter ? store.runsForStudy(studyFilter) : store.list<Run>('runs');
        const owners = new Map<string, Run>();
        for (const run of runs) {
          owners.set(run.id, run);
          const job = store.jobFor(run.id);
          if (job) owners.set(job.id, run);
        }
        const events = listed.events.flatMap(ev => {
          const run = owners.get(ev.aggregate_id);
          if (studyFilter && !run && ev.aggregate_id !== studyFilter) return [];
          return [
            {
              ...ev,
              study_id:
                run?.study_id ?? studyFilter ?? (ev.type.startsWith('study.') ? ev.aggregate_id : null),
              run_id: run?.id ?? null,
            },
          ];
        });
        return { events, maxSeq: listed.events.at(-1)!.seq };
      });
      if (result.maxSeq > lastSeq) lastSeq = result.maxSeq;
      for (const ev of result.events) {
        res.write(
          `id: ${ev.seq}\nevent: mlstack\ndata: ${JSON.stringify({
            ...projectLedgerEvent(ev),
            study_id: ev.study_id,
            run_id: ev.run_id,
            project_id: ctx.project.id,
            source: 'ledger',
          })}\n\n`,
        );
      }
    } catch {
      // Ledger may not be initialized yet; keep stream alive until created.
    }
  };

  pollOnce();
  let ticks = 0;
  const timer = setInterval(() => {
    if (!ctx.history.online(ctx.project) || (client.tokenId && !ctx.auth.isSessionActive(client.tokenId))) {
      res.end();
      cleanup();
      return;
    }
    ticks += 1;
    pollOnce();
    if (ticks % Math.max(1, Math.round(15_000 / ctx.ssePollMs)) === 0) {
      try {
        res.write(': keepalive\n\n');
      } catch {
        cleanup();
      }
    }
  }, ctx.ssePollMs);
  ctx.sseTimers.add(timer);

  const cleanup = () => {
    clearInterval(timer);
    ctx.sseTimers.delete(timer);
    ctx.sseClients.delete(client);
  };
  client.close = () => {
    cleanup();
    try {
      res.end();
    } catch {
      /* ignore */
    }
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
}

export async function handleEventRoutes(
  ctx: ProjectRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  scoped: boolean,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = urlObj.pathname;

  if (method === 'GET' && pathname === '/api/events/stream') {
    if (ctx.auth.requireAuthForReads || session) {
      ctx.requireScope(session, 'read');
    }
    if (!scoped && urlObj.searchParams.has('thread_id')) {
      sendJson(res, 403, { error: 'Private streams require a scoped session' });
      return true;
    }
    handleSseStream(ctx, req, res, urlObj, session);
    return true;
  }

  if (method === 'GET' && pathname === '/api/events') {
    if (ctx.auth.requireAuthForReads || session) {
      ctx.requireScope(session, 'read');
    }
    const limit = urlObj.searchParams.get('limit') ? Number(urlObj.searchParams.get('limit')) : 100;
    const since = urlObj.searchParams.get('since') ? Number(urlObj.searchParams.get('since')) : undefined;
    const aggregate = urlObj.searchParams.get('aggregate') ?? undefined;
    const type = urlObj.searchParams.get('type') ?? undefined;
    sendJson(
      res,
      200,
      ctx.withReadStore(store => {
        const listed = opListEvents(store, { limit, since_seq: since, aggregate_id: aggregate, type });
        return {
          count: listed.count,
          events: listed.events.map(projectLedgerEvent),
        };
      }),
    );
    return true;
  }

  return false;
}
