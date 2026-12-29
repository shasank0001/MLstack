import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  buildStudyStatePacket,
  UnsupportedAttachmentError,
  type AgentAdapter,
  type AgentTurnAttachment,
  type AgentTurnEvent,
  type StudyStatePacket,
} from '@mlstack/autonomy';
import { bindRecall } from './memory.js';
import { conflict } from '../history.js';
import { parseChatProposal, proposeChatRun } from '../chat-proposal.js';
import {
  formatChatPresetPrefix,
  listPublicChatPresets,
  parseChatProfilePreset,
  parseChatWorkflowPreset,
} from '../chat-presets.js';
import {
  decodeSegment,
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
  publicText,
  sanitizeInteractiveTurnResult,
  sanitizePublicFailureMessage,
} from '../sanitize.js';
import { isCheckableAgentAdapter, type AuthenticatedSession } from '../types.js';
import type { ActiveChatTurn, ProjectRouteContext } from './context.js';

export const MAX_CHAT_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_BYTES = 256 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 512 * 1024;
export const MAX_TEXT_EXCERPT_CHARS = 16_000;

const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const TEXT_MIME_TYPES = new Set([
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/x-python',
  'application/json',
  'application/x-yaml',
  'text/yaml',
  'text/x-diff',
  'text/x-patch',
]);

function badRequest(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

function matchesImageMagicBytes(buf: Buffer, mimeType: string): boolean {
  if (mimeType === 'image/png') {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (mimeType === 'image/jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mimeType === 'image/gif') {
    const header = buf.subarray(0, 6).toString('ascii');
    return buf.length >= 6 && (header === 'GIF87a' || header === 'GIF89a');
  }
  if (mimeType === 'image/webp') {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

export function validateChatAttachments(raw: unknown): AgentTurnAttachment[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) badRequest('attachments must be an array');
  if (raw.length > MAX_CHAT_ATTACHMENTS) {
    badRequest(`Too many attachments (maximum ${MAX_CHAT_ATTACHMENTS})`);
  }

  let totalBytes = 0;
  const validated: AgentTurnAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      badRequest('Each attachment must be an object');
    }
    const obj = item as Record<string, unknown>;
    const rawName = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (
      !rawName ||
      rawName.length > 120 ||
      rawName.includes('/') ||
      rawName.includes('\\') ||
      rawName.includes('..') ||
      /[\p{Cc}\p{Cf}]/u.test(rawName)
    ) {
      badRequest('Invalid attachment filename');
    }
    const name = publicText(rawName);
    const mimeType = typeof obj.mime_type === 'string' ? obj.mime_type.trim().toLowerCase() : '';
    const isImage = IMAGE_MIME_TYPES.has(mimeType);
    const isText = TEXT_MIME_TYPES.has(mimeType);
    if (!isImage && !isText) {
      badRequest(`Unsupported attachment MIME type: ${mimeType || '(empty)'}`);
    }
    const kind = obj.kind;
    if ((isImage && kind !== 'image') || (isText && kind !== 'text')) {
      badRequest(`Attachment kind "${String(kind)}" does not match MIME type "${mimeType}"`);
    }
    if (typeof obj.content !== 'string') {
      badRequest(`Attachment "${name}" is missing content`);
    }

    if (isText) {
      if (obj.content.includes('\0')) {
        badRequest(`Text attachment "${name}" contains NUL bytes`);
      }
      const rawBuf = Buffer.from(obj.content, 'utf8');
      if (rawBuf.length === 0) {
        badRequest(`Text attachment "${name}" is empty`);
      }
      if (rawBuf.length > MAX_ATTACHMENT_BYTES) {
        badRequest(`Attachment "${name}" exceeds ${MAX_ATTACHMENT_BYTES} byte limit`);
      }
      totalBytes += rawBuf.length;
      if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
        badRequest(`Total attachments exceed ${MAX_TOTAL_ATTACHMENT_BYTES} byte limit`);
      }
      const sanitizedText = publicText(obj.content);
      const excerpt =
        sanitizedText.length > MAX_TEXT_EXCERPT_CHARS
          ? `${sanitizedText.slice(0, MAX_TEXT_EXCERPT_CHARS)}\n[truncated]`
          : sanitizedText;
      validated.push({
        name,
        mime_type: mimeType,
        kind: 'text',
        size_bytes: rawBuf.length,
        sha256: createHash('sha256').update(rawBuf).digest('hex'),
        text_excerpt: excerpt,
      });
    } else {
      const b64 = obj.content;
      if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
        badRequest(`Image attachment "${name}" must be strict base64 (without data: URI prefix)`);
      }
      const rawBuf = Buffer.from(b64, 'base64');
      if (rawBuf.length === 0) {
        badRequest(`Image attachment "${name}" is empty`);
      }
      if (rawBuf.length > MAX_ATTACHMENT_BYTES) {
        badRequest(`Attachment "${name}" exceeds ${MAX_ATTACHMENT_BYTES} byte limit`);
      }
      if (!matchesImageMagicBytes(rawBuf, mimeType)) {
        badRequest(`Image attachment "${name}" content does not match declared MIME type "${mimeType}"`);
      }
      totalBytes += rawBuf.length;
      if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
        badRequest(`Total attachments exceed ${MAX_TOTAL_ATTACHMENT_BYTES} byte limit`);
      }
      validated.push({
        name,
        mime_type: mimeType,
        kind: 'image',
        size_bytes: rawBuf.length,
        sha256: createHash('sha256').update(rawBuf).digest('hex'),
        image_bytes: Uint8Array.from(rawBuf),
      });
    }
  }
  return validated;
}

function formatAttachmentPromptBlock(attachments: ReadonlyArray<AgentTurnAttachment>): string {
  if (attachments.length === 0) return '';
  const blocks = attachments.map(att => {
    if (att.kind === 'image') {
      return `[Image attachment: ${att.name}, ${att.mime_type}, ${att.size_bytes} bytes, sha256:${att.sha256.slice(0, 12)}]`;
    }
    return `[Text attachment: ${att.name}, ${att.mime_type}, ${att.size_bytes} bytes, sha256:${att.sha256.slice(0, 12)}]\n${att.text_excerpt ?? ''}`;
  });
  return `\n\nAttached context (sanitized in-memory, not written to repository):\n${blocks.join('\n\n')}`;
}

function requireDesktopAdminEditReview(
  ctx: ProjectRouteContext,
  session: AuthenticatedSession | null,
): AuthenticatedSession {
  const verified = ctx.requireScope(session, 'approve');
  if (verified.role !== 'desktop-admin') {
    throw Object.assign(
      new Error(`Forbidden: role "${verified.role}" cannot perform desktop-admin interactive edit review`),
      { statusCode: 403 },
    );
  }
  return verified;
}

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

  if (method === 'GET' && pathname === '/api/chat/presets') {
    if (ctx.auth.requireAuthForReads || session) {
      ctx.requireScope(session, 'read');
    }
    sendJson(res, 200, listPublicChatPresets());
    return true;
  }

  if (method === 'GET' && pathname === '/api/chat/options') {
    if (ctx.auth.requireAuthForReads || session) {
      ctx.requireScope(session, 'read');
    }
    const canActiveProbe = Boolean(session?.scopes.has('write'));
    const rawProvider = urlObj.searchParams.get('provider');
    const requestedProvider = rawProvider && rawProvider.trim() ? parseOptionalAgentConfigId(rawProvider, 'provider') : null;
    if (requestedProvider) {
      const entry = ctx.providerRegistry.resolveProvider(requestedProvider);
      if (!entry) {
        sendJson(res, 404, { error: `Unknown provider "${requestedProvider}".` });
        return true;
      }
      if (!entry.available || !entry.adapter) {
        sendJson(res, 200, { available: false, provider: entry.id, config: entry.sessionConfig ?? null });
        return true;
      }
      const listed = ctx.providerRegistry.listProviders().find(p => p.id === entry.id);
      if (listed?.sessionConfig || !canActiveProbe) {
        sendJson(res, 200, {
          available: Boolean(listed?.sessionConfig),
          provider: entry.id,
          config: listed?.sessionConfig ?? null,
        });
        return true;
      }
      try {
        const check = await ctx.providerRegistry.checkProvider(entry.id, {
          cwd: ctx.projectRoot,
          verifySession: true,
          timeoutMs: 8000,
        });
        sendJson(res, 200, { available: check.ok && check.sessionConfig !== null, provider: entry.id, config: check.sessionConfig });
      } catch {
        sendJson(res, 200, { available: false, provider: entry.id, config: null });
      }
      return true;
    }
    if (ctx.acpMode === 'mock') {
      sendJson(res, 200, { available: true, provider: ctx.providerRegistry.defaultProviderId(), config: MOCK_ACP_SESSION_CONFIG });
      return true;
    }
    if (!isCheckableAgentAdapter(ctx.adapter)) {
      const def = ctx.providerRegistry.listProviders().find(p => p.id === ctx.providerRegistry.defaultProviderId());
      sendJson(res, 200, { available: Boolean(def?.sessionConfig), provider: ctx.providerRegistry.defaultProviderId(), config: def?.sessionConfig ?? null });
      return true;
    }
    const cached = ctx.getCachedAgentConfig();
    if (cached !== undefined || !canActiveProbe) {
      sendJson(res, 200, {
        available: cached !== null && cached !== undefined,
        provider: ctx.providerRegistry.defaultProviderId(),
        config: cached ?? null,
      });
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
      sendJson(res, 200, { available: check.ok && next !== null, provider: ctx.providerRegistry.defaultProviderId(), config: next });
    } catch {
      sendJson(res, 200, { available: false, provider: ctx.providerRegistry.defaultProviderId(), config: null });
    }
    return true;
  }

  if (method === 'POST' && pathname === '/api/chat/check') {
    ctx.requireScope(session, 'write');
    let body: Record<string, unknown> = {};
    try {
      body = await readJsonBody(req);
    } catch {
      body = {};
    }
    const requestedProvider = parseOptionalAgentConfigId(body.provider, 'provider');
    if (requestedProvider && requestedProvider !== ctx.providerRegistry.defaultProviderId()) {
      if (!ctx.providerRegistry.hasProvider(requestedProvider)) {
        sendJson(res, 404, { error: `Unknown provider "${requestedProvider}".` });
        return true;
      }
      try {
        const check = await ctx.providerRegistry.checkProvider(requestedProvider, {
          cwd: ctx.projectRoot,
          verifySession: true,
        });
        sendJson(res, 200, {
          provider_id: check.providerId,
          state: check.state,
          detail: check.detail,
          action: check.action,
          config: check.sessionConfig,
        });
      } catch {
        sendJson(res, 502, { error: `Could not check provider "${requestedProvider}".` });
      }
      return true;
    }
    if (!isCheckableAgentAdapter(ctx.adapter) || ctx.acpMode === 'mock') {
      sendJson(res, 409, { error: 'No local ACP launch configuration to check.' });
      return true;
    }
    try {
      const targetProvider = ctx.providerRegistry.defaultProviderId();
      const check = await ctx.providerRegistry.checkProvider(targetProvider, {
        cwd: ctx.projectRoot,
        verifySession: true,
        timeoutMs: 8000,
      });
      if (check.ok) ctx.setCachedAgentConfig(check.sessionConfig ?? null);
      sendJson(res, 200, {
        provider_id: check.providerId,
        ok: check.ok,
        state: check.state,
        installed: check.installed ?? check.state !== 'not_configured',
        signed_in: check.signedIn ?? (check.ok ? 'yes' : check.state === 'auth_required' ? 'no' : 'unknown'),
        verified: check.verified ?? (check.ok && check.state === 'ready'),
        checked_at: check.checkedAt ?? new Date().toISOString(),
        sign_in_command: check.signInCommand ?? null,
        detail: check.detail,
        action: check.action,
        config: check.sessionConfig ?? null,
      });
    } catch {
      sendJson(res, 502, { error: 'Could not check provider setup.' });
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

  if (method === 'GET' && pathname === '/api/chat/edit-reviews') {
    const verified = requireDesktopAdminEditReview(ctx, session);
    const threadParam = urlObj.searchParams.get('thread_id');
    const clientParam = urlObj.searchParams.get('client_id');
    const turnParam = urlObj.searchParams.get('turn_id');
    const listed = ctx.editReviews.listForSession(verified.tokenId, {
      ...(threadParam !== null ? { threadId: threadParam.trim() || null } : {}),
      ...(clientParam !== null ? { clientId: clientParam.trim() || null } : {}),
      ...(turnParam !== null ? { turnId: turnParam.trim() || null } : {}),
    });
    sendJson(res, 200, listed);
    return true;
  }

  const editReviewDecideMatch = /^\/api\/chat\/edit-reviews\/([^/]+)\/decide$/.exec(pathname);
  if (editReviewDecideMatch && method === 'POST') {
    const verified = requireDesktopAdminEditReview(ctx, session);
    const reviewId = decodeSegment(editReviewDecideMatch[1]!);
    const body = await readJsonBody(req);
    const projectId = typeof body.project_id === 'string' ? body.project_id.trim() : '';
    const turnId = typeof body.turn_id === 'string' ? body.turn_id.trim() : '';
    const decision = body.decision;
    if (!projectId || !turnId || (decision !== 'allow' && decision !== 'deny')) {
      sendJson(res, 400, { error: 'project_id, turn_id, and decision ("allow" | "deny") are required' });
      return true;
    }
    if (projectId !== ctx.project.id) {
      conflict(`Wrong project for edit permission decision: expected ${ctx.project.id}, received ${projectId}`);
    }
    const decided = ctx.editReviews.decide({
      reviewId,
      projectId,
      turnId,
      sessionTokenId: verified.tokenId,
      decision,
    });
    if (!decided.ok) {
      sendJson(res, decided.statusCode, { error: decided.error });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      review_id: decided.review.review_id,
      decision: decided.decision,
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/chat/propose' && scoped) {
    ctx.requireScope(session, 'write');
    const body = await readJsonBody(req);
    sendJson(res, 200, proposeChatRun(ctx, body));
    return true;
  }

  if (method === 'POST' && pathname === '/api/chat/turn') {
    ctx.requireScope(session, 'write');
    const body = await readJsonBody(req);
    const requestedProvider = parseOptionalAgentConfigId(body.provider, 'provider');
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      sendJson(res, 400, { error: 'prompt is required' });
      return true;
    }
    const attachments = validateChatAttachments(body.attachments);
    const attachmentMeta = attachments.map(({ name, mime_type, kind, size_bytes, sha256 }) => ({
      name,
      mime_type,
      kind,
      size_bytes,
      sha256,
    }));
    const adapterPrompt = attachments.length > 0 ? `${prompt}${formatAttachmentPromptBlock(attachments)}` : prompt;
    const mode = parseMode(body.mode ?? 'discuss');
    const workflowPreset = parseChatWorkflowPreset(body.workflow);
    const profilePreset = parseChatProfilePreset(body.profile);
    const automatic = body.auto_guidance === true && !workflowPreset && !profilePreset && ctx.acpMode !== 'mock';
    const presetPrefix = formatChatPresetPrefix(mode, workflowPreset, profilePreset, automatic);

    const reviewEdits = body.review_edits === true;
    const reviewSession = reviewEdits ? requireDesktopAdminEditReview(ctx, session) : null;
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
    let initialAuthorityDigest: string | null = null;
    const computeStudyAuthorityDigest = (): string | null => {
      if (studyId === null) {
        ctx.verify();
        return 'no-study';
      }
      let digest: string | null = null;
      ctx.chatSnapshot(store => {
        const study = store.study(studyId);
        const validated = resolveValidatedChatStudyPaths(study);
        digest = createHash('sha256')
          .update(
            JSON.stringify([
              study.id,
              study.mode,
              study.status ?? null,
              study.protocol_epoch ?? 1,
              study.last_transition?.id ?? null,
              study.config?.grant_id ?? null,
              validated.mutablePaths,
              validated.immutablePaths,
            ]),
          )
          .digest('hex');
      });
      return digest;
    };
    if (studyId !== null) {
      try {
        ctx.chatSnapshot(store => {
          const study = store.study(studyId);
          const validated = resolveValidatedChatStudyPaths(study);
          mutablePaths = validated.mutablePaths;
          immutablePaths = validated.immutablePaths;
          statePacket = buildStudyStatePacket(store, studyId);
          initialAuthorityDigest = createHash('sha256')
            .update(
              JSON.stringify([
                study.id,
                study.mode,
                study.status ?? null,
                study.protocol_epoch ?? 1,
                study.last_transition?.id ?? null,
                study.config?.grant_id ?? null,
                validated.mutablePaths,
                validated.immutablePaths,
              ]),
            )
            .digest('hex');
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const isMissing = /not found|must be a real project-local directory/i.test(msg);
        sendJson(res, isMissing ? 404 : 500, {
          error: `Failed to load study context "${studyId}": ${msg}`,
        });
        return true;
      }
    } else {
      initialAuthorityDigest = 'no-study';
    }

    ctx.verify();
    const t = scoped ? ctx.history.thread(ctx.project, body.thread_id) : null;
    if (t && (t.study_id !== studyId || !clientId || body.turn_id !== turnId || !/^[a-zA-Z0-9_-]{1,128}$/.test(turnId))) {
      conflict('Missing or mismatched turn scope');
    }
    const recall = bindRecall(ctx, session, studyId, body.recall, prompt);
    const fullAdapterPrompt = presetPrefix + adapterPrompt + (recall?.() ?? '');
    const hasExplicitProvider = Object.prototype.hasOwnProperty.call(body, 'provider');
    const hasExplicitModel = Object.prototype.hasOwnProperty.call(body, 'model');
    const hasExplicitEffort = Object.prototype.hasOwnProperty.call(body, 'effort');
    const effectiveProvider = hasExplicitProvider ? requestedProvider : (t?.provider ?? null);
    const resolvedAdapter = ctx.resolveAdapterForProvider(effectiveProvider);
    if (!resolvedAdapter.adapter) {
      sendJson(res, resolvedAdapter.statusCode ?? 503, { error: resolvedAdapter.error ?? ctx.acpDetail });
      return true;
    }
    const activeAdapter = resolvedAdapter.adapter;
    // Never inherit saved thread model/effort when switching to a different provider than the thread's saved provider.
    const savedProviderId = t?.provider ?? ctx.providerRegistry.defaultProviderId();
    const providerMatchesSaved = resolvedAdapter.providerId === savedProviderId;
    const effectiveModel = hasExplicitModel ? model : (providerMatchesSaved ? (t?.model ?? null) : null);
    const effectiveEffort = hasExplicitEffort ? effort : (providerMatchesSaved ? (t?.effort ?? null) : null);

    const thread = t?.id ?? null;
    const key = JSON.stringify([thread, studyId, clientId, turnId]);
    const priorMessages = t
      ? ctx.history.view(t).messages.slice(-8).map(m => ({
          role: m.role === 'user' ? ('user' as const) : ('assistant' as const),
          text: m.text.slice(0, 512),
        }))
      : [];
    const packet: StudyStatePacket = statePacket ?? emptyOnboardingPacket();
    const record = t
      ? ctx.history.begin(
          t,
          turnId,
          clientId,
          prompt,
          mode,
          packet.active_run_ids,
          attachmentMeta,
          { provider: resolvedAdapter.providerId, model: effectiveModel, effort: effectiveEffort },
          {
            workflow: automatic ? 'auto' : workflowPreset?.id ?? null,
            profile: profilePreset?.id ?? null,
            review_edits: reviewEdits,
            autosave: body.autosave === true && !t.temporary,
          },
        )
      : null;
    const envelope = {
      project_id: ctx.project.id,
      thread_id: thread,
      provider: resolvedAdapter.providerId,
      adapter: activeAdapter.name,
      acp_mode: ctx.acpMode,
      mode,
      study_id: studyId,
      client_id: clientId,
      turn_id: turnId,
      ...(workflowPreset ? { workflow: workflowPreset.id } : {}),
      ...(profilePreset ? { profile: profilePreset.id } : {}),
      ...(attachmentMeta.length > 0 ? { attachments: attachmentMeta } : {}),
    };
    if (record?.existing) {
      const { status, answer } = record.existing;
      sendJson(res, status === 'running' ? 202 : 200, {
        ...envelope, result: { status, summary: answer }, events: [], proposal: ctx.history.proposal(record.existing),
      });
      return true;
    }
    if (ctx.activeChatTurns.has(key)) conflict('Turn already active');
    const reviewOwnerId = randomBytes(16).toString('hex');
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
      result = await activeAdapter.runTurn({
        worktreeDir: ctx.projectRoot,
        statePacket: packet,
        priorMessages,
        prompt: fullAdapterPrompt,
        ...(attachments.length > 0 ? { attachments } : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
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
        ...(reviewSession && mode !== 'discuss'
          ? {
              reviewEdit: async (edit, signal) =>
                ctx.editReviews.request({
                  ownerId: reviewOwnerId,
                  projectId: ctx.project.id,
                  threadId: thread,
                  studyId,
                  clientId,
                  turnId,
                  mode,
                  sessionTokenId: reviewSession.tokenId,
                  edit,
                  ttlMs: ctx.approvalTtlMs ?? 60_000,
                  signal: signal ? AbortSignal.any([turnController.signal, signal]) : turnController.signal,
                  verifyBeforeAllow: () => {
                    try {
                      return computeStudyAuthorityDigest() === initialAuthorityDigest;
                    } catch {
                      return false;
                    }
                  },
                  onOpen: review => {
                    ctx.broadcastSse('chat_edit_review', review, {
                      thread,
                      studyId,
                      clientId,
                      interactive: true,
                      role: 'desktop-admin',
                      tokenId: reviewSession.tokenId,
                    });
                  },
                  onClose: (review, outcome, eventSeq) => {
                    ctx.broadcastSse(
                      'chat_edit_review_resolved',
                      {
                        review_id: review.review_id,
                        event_seq: eventSeq,
                        thread_id: review.thread_id,
                        study_id: review.study_id,
                        client_id: review.client_id,
                        turn_id: review.turn_id,
                        outcome,
                      },
                      {
                        thread,
                        studyId,
                        clientId,
                        interactive: true,
                        role: 'desktop-admin',
                        tokenId: reviewSession.tokenId,
                      },
                    );
                  },
                }),
            }
          : {}),
        onEvent: ev => {
          if (ctx.activeChatTurns.get(key) !== activeTurn || turnController.signal.aborted) return;
          turnEvents.push(ev);
          const emit = (safeEv: NonNullable<ReturnType<typeof projectEvent>>) => {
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
          };
          if (ev.type === 'tool_call' || ev.type === 'tool_result' || ev.type === 'permission') {
            const flushed = projectEvent({ type: 'message', text: '', timestamp: ev.timestamp }, true);
            if (flushed) emit(flushed);
          }
          const safeEv = projectEvent(ev);
          if (safeEv) emit(safeEv);
        },
      });
    } catch (error) {
      const isUnsupportedAttachment =
        error instanceof UnsupportedAttachmentError ||
        (error instanceof Error && (error as { code?: unknown }).code === 'unsupported_attachment');
      if (isUnsupportedAttachment) {
        const refusal = 'Image attachments are not supported by the active ACP agent.';
        if (record?.turn) ctx.history.finish(record.turn, 'failed', refusal);
        if (!res.writableEnded) {
          sendJson(res, 422, { error: refusal, code: 'unsupported_attachment' });
        }
        return true;
      }
      if (record?.turn) ctx.history.finish(record.turn, 'failed', sanitizePublicFailureMessage('chat_turn'));
      if (!res.writableEnded) {
        sendJson(res, 502, { error: sanitizePublicFailureMessage('chat_turn') });
      }
      return true;
    } finally {
      res.removeListener('close', onDisconnect);
      ctx.editReviews.cancelOwner(reviewOwnerId);
      ctx.activeChatTurns.delete(key);
    }

    if (!ctx.history.online(ctx.project) || turnController.signal.aborted) {
      result = { status: 'cancelled', summary: '', transcriptRef: null };
      turnEvents.length = 0;
    }
    const sanitized = sanitizeInteractiveTurnResult(result, turnEvents);
    const eligible = record?.turn && mode === 'act' && studyId &&
      packet.study.mode === 'interactive' && packet.study.status === 'active' &&
      (result.status === 'completed' || result.status === 'proposed') &&
      ![...turnEvents, ...(result.events ?? [])].some(e => e.type === 'permission' && !e.allowed);
    const spec = eligible ? parseChatProposal(ctx.history.clean(sanitized.result.summary)) : null;
    const proposal = spec ? { turn_id: turnId, name: spec.name } : undefined;
    if (record?.turn) ctx.history.finish(record.turn, sanitized.result.status, sanitized.result.summary, sanitized.events, proposal);
    if (!res.writableEnded) sendJson(res, 200, { ...envelope, ...sanitized, proposal });
    return true;
  }

  return false;
}
