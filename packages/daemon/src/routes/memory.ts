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
  const { action, scope, key, text, id, revision: expected, query = '', offset = 0 } = await readJsonBody(req);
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
