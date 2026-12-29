import type { ResearchInput } from '@mlstack/contracts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { conflict } from '../history.js';
import { readJsonBody, sendJson } from '../http-utils.js';
import type { AuthenticatedSession, DaemonServerOptions } from '../types.js';
import type { ProjectRouteContext } from './context.js';

function revision(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

// Keep private search terms out of URLs. The authenticated human manages preferences
// separately from agent tools, chat history, the project ledger and the event stream.
export async function handleMemoryRequest(
  ctx: ProjectRouteContext, req: IncomingMessage, res: ServerResponse,
  session: AuthenticatedSession | null, createMemory: DaemonServerOptions['memory'],
): Promise<void> {
  if (session?.role !== 'desktop-admin') {
    return sendJson(res, 403, { error: 'Preferences require MLStack Desktop.' });
  }
  if (!createMemory) return sendJson(res, 503, { error: 'Preference storage is unavailable.' });
  const body = await readJsonBody(req);
  const { action, scope, key, text, id, revision: expected, query = '', offset = 0, studyId } = body;
  if (typeof action === 'string' && action.startsWith('research.')) {
    if (typeof studyId !== 'string' || !studyId) throw new Error('Choose a study.');
    const result = ctx.withReadStore(store => {
      const research = createMemory(store).research;
      if (!research) throw new Error('Research memory unavailable.');
      switch (action) {
        case 'research.library': return research.library(studyId);
        case 'research.preview':
          if ((scope !== 'pinned' && scope !== 'relevant') || typeof query !== 'string' || query.length > 4000)
            throw new Error('Invalid recall settings.');
          return research.preview(studyId, scope, query);
        case 'research.save':
          research.save(studyId, body.input as ResearchInput);
          return { ok: true };
        case 'research.forget':
          if (typeof id !== 'string' || typeof expected !== 'string') throw new Error('Missing memory revision.');
          research.forget(studyId, id, expected);
          return { ok: true };
        default: throw new Error('Unknown memory action.');
      }
    });
    return sendJson(res, 200, result);
  }
  if (scope !== 'user' && scope !== 'project') throw new Error('Choose a preference scope.');
  if (action === 'list') {
    if (typeof query !== 'string' || query.length > 240 || typeof offset !== 'number' ||
        !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid preference search.');
    const page = ctx.withReadStore(store => createMemory(store).browse(scope, query, offset, 25));
    return sendJson(res, 200, page);
  }
  const result = await ctx.withReadStore(store => {
    const memory = createMemory(store);
    if (action === 'save' && (expected === null || revision(expected)) &&
        typeof key === 'string' && key.trim() && key.length <= 120 && !/[\p{Cc}\p{Cf}]/u.test(key) &&
        typeof text === 'string' && text.trim() && text.length <= 4000) {
      return memory.record({ scope, key, text, expectedRevision: expected, source: 'user' });
    }
    if (action === 'forget' && revision(expected) && typeof id === 'string' && id && id.length <= 128) {
      return memory.forget(id, scope, expected);
    }
    throw new Error('Invalid preference or missing revision.');
  });
  if (!result.ok) conflict(result.error ?? 'Could not update preference.');
  sendJson(res, 200, { ok: true });
}

// Bind the exact preview. Never trust a caller-supplied block or store it in
// conversation history, attempt state, model events or the project ledger.
export function bindRecall(ctx: ProjectRouteContext, session: AuthenticatedSession | null,
  studyId: string | null, binding: unknown, query: string): (() => string) | undefined {
  if (binding === undefined) return;
  if (session?.role !== 'desktop-admin')
    throw Object.assign(new Error('Research memory requires Desktop.'), { statusCode: 403 });
  if (!studyId || !binding || typeof binding !== 'object' || !('scope' in binding) || !('digest' in binding) ||
      (binding.scope !== 'pinned' && binding.scope !== 'relevant') || typeof binding.digest !== 'string')
    throw new Error('Invalid research preview.');
  const { scope, digest } = binding;
  // Freeze the reviewed selection for this attempt. Newly eligible cards must
  // neither expand the scope nor interrupt a running study.
  let allowed: ReadonlySet<string> | undefined;
  return () => ctx.withReadStore(store => {
    const preview = ctx.memory?.(store).research?.preview(studyId, scope, query.slice(0, 4000), allowed);
    if (!preview || preview.digest !== digest) {
      throw Object.assign(new Error('Research context changed. Refresh the memory preview.'), {
        statusCode: 409, reason_code: 'research_context_changed',
      });
    }
    allowed ??= new Set(preview.included.map(card => card.id));
    return preview.block;
  });
}
