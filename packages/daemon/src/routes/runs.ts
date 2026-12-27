import { execFileSync } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolveJobKind } from '@mlstack/contracts';
import { gitRefExists } from '@mlstack/engine';
import { opCancelRun, opRunDiff, opRunLogs } from '@mlstack/cli';
import { conflict } from '../history.js';
import {
  buildRunDetailPayload,
  buildRunsListPayload,
  decodeSegment,
  projectBrowserJob,
  readJsonBody,
  sanitizeLogStream,
  sendJson,
} from '../http-utils.js';
import { sanitizeBrowserText } from '../sanitize.js';
import type { AuthenticatedSession } from '../types.js';
import type { ProjectRouteContext } from './context.js';

function checkRead(ctx: ProjectRouteContext, session: AuthenticatedSession | null): void {
  if (ctx.auth.requireAuthForReads || session) {
    ctx.requireScope(session, 'read');
  }
}

export async function handleRunRoutes(
  ctx: ProjectRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = urlObj.pathname;

  if (method === 'GET' && pathname === '/api/runs') {
    checkRead(ctx, session);
    const hasStudyParam = urlObj.searchParams.has('study');
    const studyId = urlObj.searchParams.get('study')?.trim() || undefined;
    if (hasStudyParam && !studyId) {
      sendJson(res, 400, { error: 'study query parameter must be non-empty when provided' });
      return true;
    }
    const status = urlObj.searchParams.get('status') ?? undefined;
    const limitParam = urlObj.searchParams.get('limit');
    const limit = limitParam ? Number(limitParam) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      sendJson(res, 400, { error: 'limit must be a positive integer' });
      return true;
    }
    sendJson(res, 200, ctx.withReadStore(store => buildRunsListPayload(store, { studyId, status, limit })));
    return true;
  }

  const runMatch = /^\/api\/runs\/([^/]+)(?:\/([a-z-]+))?$/.exec(pathname);
  if (!runMatch) return false;

  const runId = decodeSegment(runMatch[1]!);
  const owner = urlObj.searchParams.get('study');
  const action = runMatch[2];

  if (method === 'GET') {
    checkRead(ctx, session);
    if (owner !== null) {
      const allowed = ctx.withReadStore(store => {
        const run = store.run(runId);
        if (run.study_id === owner) return true;
        try {
          const st = store.study(owner);
          const adoptedId = st.root_run_id ?? st.adopted_baseline_run_id ?? null;
          return adoptedId === runId;
        } catch {
          return false;
        }
      });
      if (!allowed) conflict('Wrong study for run');
    }

    if (!action) {
      sendJson(res, 200, ctx.withReadStore(store => buildRunDetailPayload(store, runId)));
      return true;
    }
    if (action === 'diff') {
      const fullParam = urlObj.searchParams.get('full');
      const full = fullParam === '1' || fullParam === 'true';
      const against = urlObj.searchParams.get('against') === 'base' ? 'base' : 'parent';
      const maxBytes = full ? 8 * 1024 * 1024 : 256 * 1024;
      sendJson(res, 200, ctx.withReadStore(store => {
        const run = store.run(runId);
        let studyBaseRef: string | null = null;
        try {
          studyBaseRef = store.study(run.study_id).base_ref ?? null;
        } catch {
          studyBaseRef = null;
        }
        const canDiffBase = Boolean(
          studyBaseRef &&
          run.worktree_branch &&
          gitRefExists(store.root, studyBaseRef) &&
          gitRefExists(store.root, run.worktree_branch),
        );
        if (against === 'base') {
          let patch: string | null = null;
          let patchTruncated = false;
          let patchBytes = 0;
          let patchReturnedBytes = 0;
          let diffStats: { files_changed: number; lines_added: number; lines_removed: number } | null = null;
          let diffError: string | null = null;
          if (canDiffBase && studyBaseRef && run.worktree_branch) {
            try {
              const resolveCommit = (ref: string): string => {
                const sha = execFileSync(
                  'git',
                  ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
                  { cwd: store.root, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] },
                ).trim();
                if (!/^[0-9a-f]{40}$/i.test(sha)) {
                  throw new Error(`Invalid commit SHA for ref ${ref}`);
                }
                return sha;
              };
              const baseSha = resolveCommit(studyBaseRef);
              const branchSha = resolveCommit(run.worktree_branch);
              const rawBuf = execFileSync(
                'git',
                ['diff', '--no-ext-diff', baseSha, branchSha, '--'],
                { cwd: store.root, maxBuffer: 16 * 1024 * 1024, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] },
              );
              patchBytes = rawBuf.byteLength;
              if (patchBytes > 0) {
                patchTruncated = patchBytes > maxBytes;
                let cut = patchTruncated ? maxBytes : patchBytes;
                // Avoid bisecting a multi-byte UTF-8 sequence when slicing at maxBytes.
                while (patchTruncated && cut > 0 && (rawBuf[cut]! & 0xc0) === 0x80) {
                  cut -= 1;
                }
                const slice = patchTruncated ? rawBuf.subarray(0, cut) : rawBuf;
                patchReturnedBytes = slice.byteLength;
                patch = sanitizeBrowserText(slice.toString('utf8'));
                const numstat = execFileSync(
                  'git',
                  ['diff', '--numstat', '--no-ext-diff', baseSha, branchSha, '--'],
                  { cwd: store.root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] },
                );
                let filesChanged = 0;
                let linesAdded = 0;
                let linesRemoved = 0;
                for (const line of numstat.split('\n')) {
                  const trimmed = line.trim();
                  if (!trimmed) continue;
                  const parts = trimmed.split('\t');
                  if (parts.length < 3) continue;
                  filesChanged += 1;
                  const add = Number.parseInt(parts[0]!, 10);
                  const del = Number.parseInt(parts[1]!, 10);
                  if (Number.isFinite(add)) linesAdded += add;
                  if (Number.isFinite(del)) linesRemoved += del;
                }
                diffStats = { files_changed: filesChanged, lines_added: linesAdded, lines_removed: linesRemoved };
              } else {
                diffStats = { files_changed: 0, lines_added: 0, lines_removed: 0 };
              }
            } catch (err) {
              const code = (err as { code?: string })?.code;
              if (code === 'ENOBUFS') {
                patchTruncated = true;
                diffError = 'Diff against study base exceeds 16 MiB cap; inspect locally with git diff.';
              } else {
                diffError = 'Unable to compute git diff against study base.';
              }
            }
          }
          return {
            run_id: run.id,
            parent_run_id: run.parent_run_id ?? null,
            worktree_branch: run.worktree_branch ?? null,
            against: 'base' as const,
            base_ref: studyBaseRef,
            can_diff_base: canDiffBase,
            diff_stats: diffStats,
            mutable_diff: null,
            patch,
            patch_truncated: patchTruncated,
            patch_bytes: patchBytes,
            patch_returned_bytes: patchReturnedBytes,
            ...(diffError ? { diff_error: diffError } : {}),
          };
        }
        const raw = opRunDiff(store, runId, { full, maxBytes });
        const sanitizedPatch = raw.patch !== null ? sanitizeBrowserText(raw.patch) : null;
        return {
          run_id: raw.run_id,
          parent_run_id: raw.parent_run_id,
          worktree_branch: raw.worktree_branch,
          against: 'parent' as const,
          base_ref: studyBaseRef,
          can_diff_base: canDiffBase,
          diff_stats: raw.diff_stats
            ? {
                files_changed: raw.diff_stats.files_changed,
                lines_added: raw.diff_stats.lines_added,
                lines_removed: raw.diff_stats.lines_removed,
              }
            : null,
          mutable_diff: raw.mutable_diff,
          patch: sanitizedPatch,
          patch_truncated: raw.patch_truncated,
          patch_bytes: raw.patch_bytes,
          patch_returned_bytes: raw.patch_returned_bytes,
        };
      }));
      return true;
    }
    if (action === 'logs') {
      const tailParam = urlObj.searchParams.get('tail');
      const tailBytes = tailParam ? Math.min(65536, Math.max(256, Number(tailParam))) : 6000;
      sendJson(res, 200, ctx.withReadStore(store => {
        const raw = opRunLogs(store, runId, tailBytes);
        return {
          run_id: raw.run_id,
          status: raw.status,
          stdout: sanitizeLogStream(raw.stdout),
          stderr: sanitizeLogStream(raw.stderr),
          supervisor: sanitizeLogStream(raw.supervisor),
          ...(raw.live_metrics ? { live_metrics: raw.live_metrics } : {}),
        };
      }));
      return true;
    }
    return false;
  }

  if (method === 'POST' && action === 'cancel') {
    ctx.requireScope(session, 'stop');
    const body = await readJsonBody(req);
    if (body.orphan === true) {
      conflict('Orphaned process group cancellation requires explicit CLI confirmation (mlctl cancel <run_id> --orphan --dialog)');
    }
    const bodyProjectId = typeof body.project_id === 'string' && body.project_id.trim() ? body.project_id.trim() : null;
    if (bodyProjectId && bodyProjectId !== ctx.project.id) {
      conflict(`Wrong project for run cancellation: expected ${ctx.project.id}, received ${bodyProjectId}`);
    }
    const bodyStudyId = typeof body.study_id === 'string' && body.study_id.trim() ? body.study_id.trim() : null;
    if (owner !== null && bodyStudyId && owner !== bodyStudyId) {
      conflict('Mismatched study ownership parameters for run cancellation');
    }
    const expectedStudy = owner ?? bodyStudyId;
    const resCancel = await ctx.withWriteStoreAsync(async store => {
      const run = store.run(runId);
      if (expectedStudy !== null && run.study_id !== expectedStudy) {
        conflict('Wrong study for run');
      }
      const cancelled = await opCancelRun(store, runId);
      if (!cancelled.cancelled) {
        return {
          cancelled: false as const,
          cancellation_state: 'not_requested' as const,
          run_id: runId,
          study_id: run.study_id,
          project_id: ctx.project.id,
        };
      }
      const job = cancelled.job ? projectBrowserJob(cancelled.job, resolveJobKind(run.spec)) : null;
      const terminal = !job || job.status === 'exited' || job.status === 'terminated' || job.status === 'failed';
      return {
        cancelled: true as const,
        cancellation_state: terminal ? ('terminated' as const) : ('requested' as const),
        run_id: runId,
        study_id: run.study_id,
        project_id: ctx.project.id,
        job,
      };
    });
    sendJson(res, 200, resCancel);
    return true;
  }

  return false;
}
