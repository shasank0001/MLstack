import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Run } from '@mlstack/engine';
import type { AggregationPoint } from '@mlstack/evaluate';
import {
  buildDecisionReportPreview,
  buildStructuredReportEvidence,
  REPORT_EVIDENCE_SECTIONS,
  type ReportEvidenceSection,
} from '@mlstack/autonomy';
import {
  opAdoptBaseline,
  opBuildStudyReportArtifact,
  opCompareRuns,
  opCreateStudy,
  opListStudies,
  opListStudyReports,
  opPauseStudy,
  opResumeStudy,
  opRunTree,
  opShowStudy,
  opSteerStudy,
  opStopStudy,
  opStudyReadiness,
  opStudyReport,
  opStudyStep,
} from '@mlstack/cli';
import { conflict } from '../history.js';
import { buildStudyReportPayload, decodeSegment, readJsonBody, sendJson } from '../http-utils.js';
import { sanitizeBrowserText } from '../sanitize.js';
import type { AuthenticatedSession } from '../types.js';
import type { ProjectRouteContext } from './context.js';

function checkRead(ctx: ProjectRouteContext, session: AuthenticatedSession | null): void {
  if (ctx.auth.requireAuthForReads || session) {
    ctx.requireScope(session, 'read');
  }
}

export async function handleStudyRoutes(
  ctx: ProjectRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = urlObj.pathname;

  if (method === 'GET' && pathname === '/api/studies') {
    checkRead(ctx, session);
    const studies = ctx.withReadStore(store => opListStudies(store, true));
    const statusById = new Map(studies.map(s => [s.id, s.status ?? 'active']));
    sendJson(res, 200, { studies, auto_mode: ctx.autoMode.getAllStatuses(statusById) });
    return true;
  }

  if (method === 'POST' && pathname === '/api/studies') {
    ctx.requireScope(session, 'write');
    const body = await readJsonBody(req);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const hypothesis = typeof body.hypothesis === 'string' ? body.hypothesis.trim() : '';
    if (!title || !hypothesis) {
      sendJson(res, 400, { error: 'title and hypothesis are required' });
      return true;
    }
    const mode = body.mode === 'autonomous' ? 'autonomous' : 'interactive';
    const config = body.config && typeof body.config === 'object' ? (body.config as Record<string, unknown>) : undefined;
    const rootRunId = typeof body.root_run_id === 'string' ? body.root_run_id : undefined;
    const study = ctx.withWriteStore(store => opCreateStudy(store, { title, hypothesis, mode, config, rootRunId }));
    sendJson(res, 201, { study });
    return true;
  }

  if (method === 'GET' && pathname === '/api/compare') {
    checkRead(ctx, session);
    const hasStudyParam = urlObj.searchParams.has('study');
    const requestedStudy = urlObj.searchParams.get('study')?.trim() ?? '';
    if (hasStudyParam && !requestedStudy) {
      sendJson(res, 400, { error: 'study query parameter must be non-empty when provided' });
      return true;
    }
    const baseRaw = urlObj.searchParams.get('baseline') ?? '';
    const candRaw = urlObj.searchParams.get('candidate') ?? '';
    const baselineIds = baseRaw.split(',').map(s => s.trim()).filter(Boolean);
    const candidateIds = candRaw.split(',').map(s => s.trim()).filter(Boolean);
    if (baselineIds.length === 0 || candidateIds.length === 0) {
      sendJson(res, 400, { error: 'baseline and candidate query parameters are required' });
      return true;
    }
    const agg = (urlObj.searchParams.get('aggregation') ?? 'final') as AggregationPoint;
    if (!['final', 'best', 'mean'].includes(agg)) {
      sendJson(res, 400, { error: 'aggregation must be final, best, or mean' });
      return true;
    }
    sendJson(res, 200, ctx.withReadStore(store => {
      if (requestedStudy) {
        let studyRecord: { root_run_id?: string | null; adopted_baseline_run_id?: string | null } | null = null;
        try {
          studyRecord = store.study(requestedStudy);
        } catch {
          conflict(`Unknown study: ${requestedStudy}`);
        }
        const adoptedBaselineId = studyRecord.root_run_id ?? studyRecord.adopted_baseline_run_id ?? null;
        for (const id of [...baselineIds, ...candidateIds]) {
          let run: Run;
          try {
            run = store.run(id);
          } catch {
            conflict(`Unknown run for study ${requestedStudy}: ${id}`);
          }
          if (run.study_id !== requestedStudy && id !== adoptedBaselineId) {
            conflict(`Run ${id} does not belong to study ${requestedStudy}`);
          }
        }
      }
      return opCompareRuns(store, baselineIds, candidateIds, { aggregation: agg });
    }));
    return true;
  }

  const studyMatch = /^\/api\/studies\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathname);
  if (!studyMatch) return false;

  const studyId = decodeSegment(studyMatch[1]!);
  const action = studyMatch[2];

  if (method === 'GET' && !action) {
    checkRead(ctx, session);
    const data = ctx.withReadStore(store => opShowStudy(store, studyId));
    sendJson(res, 200, { ...data, auto_mode: ctx.autoMode.getStatusForStudy(studyId, data.study.status) });
    return true;
  }
  if (method === 'GET' && action === 'readiness') {
    checkRead(ctx, session);
    sendJson(res, 200, ctx.withReadStore(store => opStudyReadiness(store, studyId)));
    return true;
  }
  if (method === 'GET' && action === 'tree') {
    checkRead(ctx, session);
    sendJson(res, 200, ctx.withReadStore(store => opRunTree(store, studyId)));
    return true;
  }
  if (method === 'GET' && action === 'report-data') {
    checkRead(ctx, session);
    sendJson(res, 200, ctx.withReadStore(store => buildStudyReportPayload(store, studyId)));
    return true;
  }
  if (method === 'GET' && action === 'report-evidence') {
    checkRead(ctx, session);
    const rawSections = urlObj.searchParams.get('sections');
    let sections: ReportEvidenceSection[] | undefined;
    if (rawSections && rawSections.trim()) {
      const valid = new Set<string>(REPORT_EVIDENCE_SECTIONS);
      const parsed = rawSections
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      for (const s of parsed) {
        if (!valid.has(s)) {
          sendJson(res, 400, { error: `Invalid report section: ${s}` });
          return true;
        }
      }
      sections = parsed as ReportEvidenceSection[];
    }
    const maxPtsRaw = urlObj.searchParams.get('max_points');
    const maxPoints = maxPtsRaw ? Number(maxPtsRaw) : undefined;
    sendJson(
      res,
      200,
      ctx.withReadStore(store =>
        buildStructuredReportEvidence(store, studyId, {
          sections,
          ...(maxPoints && Number.isFinite(maxPoints) ? { maxPoints } : {}),
          includeLiveMetrics: true,
          sanitizeText: sanitizeBrowserText,
        }),
      ),
    );
    return true;
  }
  if (method === 'GET' && action === 'report-html') {
    checkRead(ctx, session);
    sendJson(
      res,
      200,
      ctx.withReadStore(store => {
        const { html, evidence } = opBuildStudyReportArtifact(store, studyId);
        const saved = opListStudyReports(store, studyId).reports;
        return {
          study_id: studyId,
          html,
          evidence_digest: evidence.evidence_digest,
          generated_at: evidence.generated_at,
          saved_reports: saved,
        };
      }),
    );
    return true;
  }
  if (method === 'POST' && action === 'report-save') {
    ctx.requireScope(session, 'write');
    const body = await readJsonBody(req);
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
    const saved = ctx.withReadStore(store =>
      opStudyReport(store, studyId, undefined, name ? { name } : undefined),
    );
    sendJson(res, 201, {
      study_id: saved.study_id,
      bytes: saved.bytes,
      runs_included: saved.runs_included,
      generated_at: saved.generated_at,
      evidence_digest: saved.evidence_digest,
      ...(saved.name ? { name: saved.name } : {}),
      saved_reports: ctx.withReadStore(store => opListStudyReports(store, studyId).reports),
    });
    return true;
  }
  if (method === 'GET' && action === 'step') {
    checkRead(ctx, session);
    sendJson(res, 200, ctx.withReadStore(store => opStudyStep(store, studyId)));
    return true;
  }
  if (method === 'GET' && action === 'decision') {
    checkRead(ctx, session);
    const runId = urlObj.searchParams.get('run') ?? undefined;
    if (runId && ctx.withReadStore(store => store.run(runId).study_id) !== studyId) conflict('Wrong candidate');
    const preview = ctx.withReadStore(store => buildDecisionReportPreview(store, studyId, { candidateRunId: runId }));
    sendJson(res, 200, {
      ...preview,
      patch: preview.patch !== null ? sanitizeBrowserText(preview.patch) : null,
    });
    return true;
  }

  if (method === 'POST' && action === 'pause') {
    ctx.requireScope(session, 'pause');
    const body = await readJsonBody(req);
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const study = ctx.withWriteStore(store => opPauseStudy(store, studyId, reason));
    sendJson(res, 200, { study, auto_mode: ctx.autoMode.getStatusForStudy(studyId, study.status) });
    return true;
  }
  if (method === 'POST' && action === 'steer') {
    ctx.requireScope(session, 'steer');
    const body = await readJsonBody(req);
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    if (!note) {
      sendJson(res, 400, { error: 'Steering note is required' });
      return true;
    }
    const by = typeof body.by === 'string' && body.by.trim() ? body.by.trim() : 'workbench';
    const source = session?.role === 'coordinator' ? 'agent_advisory' : 'human';
    sendJson(
      res,
      200,
      ctx.withWriteStore(store => opSteerStudy(store, studyId, note, by, { source })),
    );
    return true;
  }
  if (method === 'POST' && action === 'resume') {
    ctx.requireScope(session, 'resume');
    const body = await readJsonBody(req);
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const study = ctx.withWriteStore(store => opResumeStudy(store, studyId, reason));
    sendJson(res, 200, { study, auto_mode: ctx.autoMode.getStatusForStudy(studyId, study.status) });
    return true;
  }
  if (method === 'POST' && action === 'stop') {
    ctx.requireScope(session, 'stop');
    const body = await readJsonBody(req);
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    // Persist study status=stopped BEFORE awaiting Auto Mode stop so in-flight turns cannot dispatch.
    // Detached jobs stay independent and are cancelled only via POST /api/runs/:id/cancel.
    const study = ctx.withWriteStore(store => opStopStudy(store, studyId, reason));
    await ctx.autoMode.stopAndWait(studyId);
    sendJson(res, 200, { study, auto_mode: ctx.autoMode.getStatusForStudy(studyId, study.status) });
    return true;
  }
  if (method === 'POST' && action === 'adopt-baseline') {
    ctx.requireScope(session, 'write');
    const body = await readJsonBody(req);
    const runId = typeof body.run_id === 'string' ? body.run_id.trim() : '';
    if (!runId) {
      sendJson(res, 400, { error: 'run_id is required' });
      return true;
    }
    sendJson(res, 200, { study: ctx.withWriteStore(store => opAdoptBaseline(store, studyId, runId)) });
    return true;
  }

  return false;
}
