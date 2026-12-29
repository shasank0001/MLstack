import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { resolveEvidenceProvenance } from '@mlstack/contracts';
import { finalPrimaryMetric, hasPendingStudyUnlock, Store, type Run, type Study } from '@mlstack/engine';
import { opInit, opReconcile, opStatus } from '@mlstack/cli';
import { overviewRecoveryLabel, studyCoordinatorStatus } from '../recovery-summary.js';
import { conflict, type Project } from '../history.js';
import { projectBrowserJob, readJsonBody, requireConfirmed, sendJson } from '../http-utils.js';
import type { AuthenticatedSession, FolderPickerResult, FolderPickerRunner } from '../types.js';
import type { DaemonRouteContext, ProjectRouteContext } from './context.js';

export const pickLinuxFolderWithZenity: FolderPickerRunner = async ({ title, initialPath }) => {
  if (process.platform !== 'linux') {
    return {
      cancelled: false,
      path: null,
      unavailable: true,
      error: 'Native folder picker is supported on Linux only. Enter the absolute directory path manually.',
    };
  }
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return {
      cancelled: false,
      path: null,
      unavailable: true,
      error: 'No graphical display (DISPLAY or WAYLAND_DISPLAY) available. Enter the absolute directory path manually.',
    };
  }
  const args = ['--file-selection', '--directory', `--title=${title}`];
  if (
    initialPath &&
    isAbsolute(initialPath) &&
    !/[\p{Cc}\p{Cf}]/u.test(initialPath) &&
    existsSync(initialPath)
  ) {
    try {
      if (statSync(initialPath).isDirectory()) {
        args.push(`--filename=${initialPath.endsWith('/') ? initialPath : `${initialPath}/`}`);
      }
    } catch {
      /* ignore inaccessible initial path */
    }
  }
  return new Promise<FolderPickerResult>(resolvePick => {
    execFile(
      'zenity',
      args,
      { timeout: 120_000, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (!error) {
          const picked = String(stdout ?? '').replace(/\r?\n$/, '');
          if (picked) {
            resolvePick({ cancelled: false, path: picked });
          } else {
            resolvePick({ cancelled: true, path: null });
          }
          return;
        }
        const err = error as { code?: string | number | null; killed?: boolean };
        if (err.code === 'ENOENT') {
          resolvePick({
            cancelled: false,
            path: null,
            unavailable: true,
            error: 'zenity is not installed. Enter the absolute directory path manually.',
          });
          return;
        }
        if (err.code === 1 || err.code === 5 || err.killed) {
          resolvePick({ cancelled: true, path: null });
          return;
        }
        resolvePick({
          cancelled: false,
          path: null,
          unavailable: true,
          error: 'Desktop folder dialog is unavailable in this environment. Enter the absolute directory path manually.',
        });
      },
    );
  });
};

export async function handleSystemPickFolderRoute(
  daemon: DaemonRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'POST') {
    sendJson(res, 405, { error: 'POST required' });
    return true;
  }
  if (!session || (!session.scopes.has('projects') && !session.scopes.has('write'))) {
    sendJson(res, 403, { error: `Forbidden: role "${session?.role ?? 'anonymous'}" lacks required scope "projects"` });
    return true;
  }
  const body = await readJsonBody(req);
  let initialPath: string | undefined;
  if (body.initial_path !== undefined && body.initial_path !== null) {
    if (typeof body.initial_path !== 'string') {
      sendJson(res, 400, { error: 'initial_path must be a string' });
      return true;
    }
    const trimmed = body.initial_path.trim();
    if (trimmed) {
      if (/[\p{Cc}\p{Cf}]/u.test(trimmed)) {
        sendJson(res, 400, { error: 'initial_path contains invalid control characters' });
        return true;
      }
      initialPath = trimmed;
    }
  }
  const result = await daemon.folderPicker({
    title: 'Select MLStack Project Folder',
    ...(initialPath ? { initialPath } : {}),
  });
  if (result.unavailable) {
    sendJson(res, 503, {
      cancelled: false,
      path: null,
      unavailable: true,
      error: result.error ?? 'Folder picker unavailable. Enter the path manually.',
    });
    return true;
  }
  sendJson(res, 200, {
    cancelled: Boolean(result.cancelled),
    path: result.cancelled ? null : result.path,
  });
  return true;
}

export function checkReadAccess(ctx: ProjectRouteContext, session: AuthenticatedSession | null): void {
  if (ctx.auth.requireAuthForReads) {
    ctx.requireScope(session, 'read');
  } else if (session) {
    ctx.requireScope(session, 'read');
  }
}

export async function handleRegistryRoute(
  daemon: DaemonRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  _url: URL,
  match: RegExpExecArray,
  session: AuthenticatedSession | null,
): Promise<{ handled: boolean; project?: Project }> {
  const method = (req.method ?? 'GET').toUpperCase();
  const projectId = match[1];
  const suffix = match[2];

  const isValidStreamRead = method === 'GET' && suffix === '/events/stream' && session !== null;
  if (!session && !isValidStreamRead) {
    sendJson(res, 403, { error: 'Session required' });
    return { handled: true };
  }

  if (!projectId) {
    if (method === 'GET') {
      daemon.auth.requireScope(session, 'read');
      sendJson(res, 200, {
        launch: daemon.launch?.id ?? null,
        access: session!.streamKey,
        session_role: session!.role,
        acp_mode: daemon.acpMode,
        auth_version: daemon.auth.authVersion,
        warning: daemon.history.warning,
        storage_status: daemon.history.storageStatus,
        projects: daemon.history.projects().map(p => ({
          id: p.id,
          root: p.root,
          online: daemon.history.online(p),
        })),
      });
      return { handled: true };
    }
    if (method !== 'POST') conflict('Invalid method');
    if (!session || (!session.scopes.has('projects') && !session.scopes.has('write'))) {
      sendJson(res, 403, { error: `Forbidden: role "${session?.role ?? 'anonymous'}" lacks required scope "projects"` });
      return { handled: true };
    }
    const body = await readJsonBody(req);
    requireConfirmed(body, 'register project');
    const p = daemon.history.register(String(body.root ?? ''));
    sendJson(res, 201, { id: p.id });
    return { handled: true };
  }

  const p = daemon.history.projects().find(row => row.id === projectId);
  if (!p) {
    sendJson(res, 404, { error: 'Unknown project' });
    return { handled: true };
  }

  if (suffix === '/forget' || suffix === '/relink' || suffix === '/setup') {
    daemon.auth.requireScope(session, 'write');
    if (req.method !== 'POST') conflict('POST required');
    const body = await readJsonBody(req);
    requireConfirmed(body, suffix);
    if (!daemon.history.projects().some(row => row.id === p.id && row.identity === p.identity && row.root === p.root)) {
      conflict('Project changed during request');
    }
    const current = daemon.contexts.get(p.id);
    const isBusy = current
      ? current.activeChatTurns.size > 0 ||
        current.delegatedTasks.activeCount() > 0 ||
        Object.values(current.autoMode.getAllStatuses()).some(s => s.loop_active)
      : false;
    if (isBusy || (daemon.history.online(p) && daemon.jobs(p))) {
      conflict('Project has active work');
    }
    if (suffix === '/setup') {
      if (!daemon.history.online(p) || existsSync(join(p.root, '.mlstack'))) {
        conflict('Setup requires an unchanged directory without existing .mlstack state. Inspect existing state with mlctl.');
      }
      const store = new Store(p.root);
      try {
        opInit(store);
      } finally {
        store.close();
      }
      daemon.history.acceptSetup(p);
    } else if (suffix === '/forget') {
      if (!daemon.history.online(p)) {
        conflict('Relink to verify outstanding jobs before forgetting');
      }
      daemon.history.forget(p);
    } else {
      if (daemon.history.online(p)) {
        conflict('Only offline projects can be relinked');
      }
      daemon.history.register(String(body.root ?? ''), p.id);
    }
    daemon.contexts.delete(p.id);
    if (current) {
      for (const active of current.activeChatTurns.values()) active.controller.abort();
      current.activeChatTurns.clear();
      await current.delegatedTasks.cancelAllAndWait();
      await current.autoMode.stopAll();
      for (const timer of current.sseTimers) clearInterval(timer);
      current.sseTimers.clear();
      for (const client of current.sseClients) {
        try {
          client.res.end();
        } catch { /* ignore */ }
      }
      current.sseClients.clear();
    }
    sendJson(res, 200, {});
    return { handled: true };
  }

  return { handled: false, project: p };
}

export async function handleProjectRoutes(
  ctx: ProjectRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  scoped: boolean,
  tabKey: string,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = urlObj.pathname;

  if (pathname === '/api/auth/session' && method === 'GET') {
    const verified = ctx.requireScope(session, 'read');
    sendJson(res, 200, {
      auth_version: verified.authVersion,
      role: verified.role,
      scopes: [...verified.scopes],
      token_id: verified.tokenId,
    });
    return true;
  }

  if (pathname === '/api/navigation' && method === 'POST') {
    ctx.requireScope(session, 'write');
    ctx.deleteApprovals(tabKey);
    sendJson(res, 200, {});
    return true;
  }

  if (scoped && pathname === '/api/overview' && method === 'GET') {
    ctx.requireScope(session, 'read');
    const initialized = existsSync(join(ctx.projectRoot, '.mlstack/ledger.db'));
    const studies: object[] = [];
    if (initialized) {
      ctx.chatSnapshot(store => {
        const runs = store.list<Run>('runs');
        for (const study of store.list<Study>('studies')) {
          const auto = ctx.autoMode.getStatusForStudy(study.id, study.status);
          studies.push({
            id: study.id,
            title: study.title,
            mode: study.mode,
            baseline: study.root_run_id,
            protocol_epoch: study.protocol_epoch ?? 1,
            baseline_blocked: hasPendingStudyUnlock(study) ? 'unlock' : study.finalists ? 'frozen' : null,
            active: runs.some(run => run.study_id === study.id && run.status === 'active'),
            coordinator: auto.loop_active ? (auto.queue_reason ? 'Queued' : auto.state) : null,
            review:
              study.status === 'paused_awaiting_approval' || Boolean(study.pending_unlock)
                ? 'Unlock review'
                : study.mode === 'autonomous' && !study.config?.approved_at
                  ? 'Draft contract'
                  : study.mode === 'autonomous' && !auto.loop_active ? overviewRecoveryLabel(store, study.id) : null,
          });
        }
      });
    }
    const threads = ctx.history.threads(ctx.project).map(({ id, title, study_id, archived }) => ({
      id,
      title,
      study_id,
      archived,
      responding: [...ctx.activeChatTurns.values()].some(turn => turn.thread === id),
    }));
    sendJson(res, 200, { project_id: ctx.project.id, initialized, studies, threads });
    return true;
  }

  const threadRoute = /^\/api\/threads(?:\/([^/]+)(?:\/([a-z]+))?)?$/.exec(pathname);
  if (threadRoute) {
    if (!scoped) {
      sendJson(res, 404, {});
      return true;
    }
    if (method === 'POST') {
      ctx.requireScope(session, 'write');
    } else {
      ctx.requireScope(session, 'read');
    }
    const body = method === 'POST' ? await readJsonBody(req) : {};
    ctx.verify();
    const [, id, action] = threadRoute;
    if (method === 'GET' && !id) {
      sendJson(res, 200, { threads: ctx.history.threads(ctx.project) });
      return true;
    }
    if (method === 'POST' && !id) {
      const study = body.study_id ?? null;
      if (study !== null) {
        if (typeof study !== 'string' || !study.trim()) conflict('Invalid study');
        ctx.withReadStore(store => store.study(study));
      }
      const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'Conversation';
      sendJson(res, 201, ctx.history.create(ctx.project, study, title, body.temporary === true));
      return true;
    }
    const t = ctx.history.thread(ctx.project, id);
    if (method === 'POST' && action) ctx.history.edit(t, action, body);
    else if (method !== 'GET' || action) conflict('Invalid thread operation');
    sendJson(res, 200, ctx.history.view(ctx.history.thread(ctx.project, id)));
    return true;
  }

  if (method === 'GET' && pathname === '/api/health') {
    checkReadAccess(ctx, session);
    sendJson(res, 200, {
      ok: true,
      project: ctx.projectRoot,
      acp_mode: ctx.acpMode,
      acp_detail: ctx.acpDetail,
      acp_available: ctx.adapter !== null,
      auth_version: ctx.auth.authVersion,
      storage_status: ctx.history.storageStatus,
      version: '2.0.0-rc.1',
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/status') {
    checkReadAccess(ctx, session);
    const studyId = urlObj.searchParams.get('study') ?? undefined;
    const status = ctx.withReadStore(store => {
      const base = opStatus(store, studyId);
      const enrichedStudies = base.studies.map(study => {
        const baselineId = study.root_run_id ?? study.adopted_baseline_run_id ?? null;
        let baseline_run: {
          id: string;
          name: string;
          status: string;
          provenance: string;
          protocol_epoch: number;
          metric: string;
          direction: 'maximize' | 'minimize';
          value: number | null;
        } | null = null;
        if (baselineId) {
          try {
            const run = store.run(baselineId);
            baseline_run = {
              id: run.id,
              name: run.spec.name,
              status: run.status,
              provenance: resolveEvidenceProvenance(run),
              protocol_epoch: run.protocol_epoch ?? 1,
              metric: run.spec.metric,
              direction: run.spec.direction,
              value: finalPrimaryMetric(store, run),
            };
          } catch {
            baseline_run = null;
          }
        }
        return { ...study, baseline_run };
      });
      const selected = studyId && base.studies[0];
      const auto_mode = selected
        ? { [selected.id]: studyCoordinatorStatus(ctx, store, selected, base.jobs, session?.role === 'desktop-admin') }
        : ctx.autoMode.getAllStatuses(new Map(base.studies.map(s => [s.id, s.status ?? 'active'])));
      return {
        ...base,
        auto_mode,
        studies: enrichedStudies,
        jobs: base.jobs.map(job => projectBrowserJob(job)),
      };
    });
    sendJson(res, 200, status);
    return true;
  }

  if (method === 'POST' && pathname === '/api/reconcile') {
    ctx.requireScope(session, 'write');
    sendJson(res, 200, ctx.withWriteStore(store => opReconcile(store)));
    return true;
  }

  return false;
}
