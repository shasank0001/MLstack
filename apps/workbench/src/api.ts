import { getDesktopBridge } from './notifications.js';
import type {
  AgentMode,
  AutoModeLimits,
  AgentSessionConfig,
  AggregationPoint,
  CancelRunResponse,
  ChatAttachmentInput,
  ChatTurnResponse,
  ComparisonResponse,
  DecisionReportResponse,
  DesktopBootstrap,
  FolderPickerResponse,
  HealthResponse,
  LedgerEvent,
  MlstackDesktopBridge,
  PreferenceAccess,
  ResearchAccess,
  RecallBinding,
  PreparedApplyApprovalResponse,
  PreparedLaunch,
  PreparedStudyApprovalResponse,
  PreparedUnlockApprovalResponse,
  ProvidersResponse,
  ProviderEnforcementStatus,
  ProviderSignedInState,
  ProviderSummary,
  ReportDataResponse,
  RunDetailResponse,
  RunDiffResponse,
  RunListResponse,
  RunLogsResponse,
  RunTreeNode,
  SaveStudyReportResponse,
  StatusResponse,
  StudyAgentConfig,
  StudyReadinessReport,
  StudyReportHtmlResponse,
} from './types.js';

let desktopBootstrapCache: DesktopBootstrap | null = null;
let desktopBootstrapPromise: Promise<DesktopBootstrap | null> | null = null;
let cachedBridgeRef: MlstackDesktopBridge | null = null;

export function resetDesktopBootstrapCache(): void {
  desktopBootstrapCache = null;
  desktopBootstrapPromise = null;
  cachedBridgeRef = null;
}

/**
 * Resolve and cache the in-memory Electron `desktop-admin` bootstrap payload once.
 * Never persists the desktop token to localStorage, sessionStorage, DOM, or window.
 */
async function resolveDesktopBootstrap(): Promise<DesktopBootstrap | null> {
  const bridge = getDesktopBridge();
  if (!bridge?.getBootstrap) {
    resetDesktopBootstrapCache();
    return null;
  }
  if (cachedBridgeRef !== bridge) {
    desktopBootstrapCache = null;
    desktopBootstrapPromise = null;
    cachedBridgeRef = bridge;
  }
  if (desktopBootstrapCache) return desktopBootstrapCache;
  if (!desktopBootstrapPromise) {
    desktopBootstrapPromise = bridge
      .getBootstrap()
      .then(result => {
        if (cachedBridgeRef === bridge && result && typeof result.token === 'string') {
          desktopBootstrapCache = result;
        }
        return desktopBootstrapCache;
      })
      .finally(() => {
        if (cachedBridgeRef === bridge) desktopBootstrapPromise = null;
      });
  }
  return desktopBootstrapPromise;
}

export function getResolvedApiBaseUrl(): string {
  const bridge = getDesktopBridge();
  if (!bridge?.getBootstrap || cachedBridgeRef !== bridge || !desktopBootstrapCache?.apiBaseUrl) {
    return '';
  }
  return desktopBootstrapCache.apiBaseUrl.replace(/\/+$/, '');
}

function buildRequestUrl(path: string, bootstrap: DesktopBootstrap | null): string {
  if (!path.startsWith('/api/')) throw new Error('Expected a local /api/ path');
  if (bootstrap?.apiBaseUrl) {
    return `${bootstrap.apiBaseUrl.replace(/\/+$/, '')}${path}`;
  }
  return path;
}

function readSessionToken(): string {
  const meta = document.querySelector('meta[name="mlstack-session-token"]');
  const fromMeta = meta?.getAttribute('content')?.trim();
  if (fromMeta) return fromMeta;
  const fromQuery = new URLSearchParams(window.location.search).get('token')?.trim();
  return fromQuery ?? '';
}

export class RequestError extends Error {
  constructor(readonly status: number, message: string, readonly reasonCode?: string) {
    super(message);
  }
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const bootstrap = await resolveDesktopBootstrap();
  const headers = new Headers(init.headers ?? {});
  const token = bootstrap?.token || readSessionToken();
  if (token) headers.set('X-MLStack-Token', token);
  if (init.method && init.method.toUpperCase() !== 'GET' && init.method.toUpperCase() !== 'HEAD') {
    headers.set('Content-Type', 'application/json');

  }
  const res = await fetch(buildRequestUrl(path, bootstrap), {
    credentials: 'same-origin',
    ...init,
    headers,
    redirect: 'error',
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { error: text || `HTTP ${res.status}` };
  }
  if (!res.ok) {
    const errMsg =
      parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : `Request failed (${res.status})`;
    const reason = parsed && typeof parsed === 'object' && 'reason_code' in parsed ? parsed.reason_code : undefined;
    throw new RequestError(res.status, errMsg, typeof reason === 'string' ? reason : undefined);
  }
  return parsed as T;
}

export async function pickFolder(initialPath?: string): Promise<FolderPickerResponse> {
  const bridge = getDesktopBridge();
  if (bridge?.pickFolder) {
    try {
      return await bridge.pickFolder({
        title: 'Select MLStack Project Folder',
        ...(initialPath ? { initialPath } : {}),
      });
    } catch (error) {
      return {
        cancelled: false,
        path: null,
        unavailable: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  const bootstrap = await resolveDesktopBootstrap();
  const headers = new Headers();
  const token = bootstrap?.token || readSessionToken();
  if (token) headers.set('X-MLStack-Token', token);
  headers.set('Content-Type', 'application/json');
  const res = await fetch(buildRequestUrl('/api/system/pick-folder', bootstrap), {
    method: 'POST',
    headers,
    redirect: 'error',
    body: JSON.stringify(initialPath ? { initial_path: initialPath } : {}),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const errMsg =
      parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : `Folder picker unavailable (HTTP ${res.status}). Enter the path manually.`;
    return {
      cancelled: false,
      path: null,
      unavailable: true,
      error: errMsg,
    };
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Partial<FolderPickerResponse>;
    return {
      cancelled: Boolean(obj.cancelled),
      path: typeof obj.path === 'string' ? obj.path : null,
      ...(obj.unavailable ? { unavailable: true } : {}),
      ...(typeof obj.error === 'string' ? { error: obj.error } : {}),
    };
  }
  return { cancelled: true, path: null };
}

export function projectApi(project: string, tab: string, thread: string | null, study: string | null) {
  const prefix = '/api/projects/' + encodeURIComponent(project);
  function apiFetch<T>(path: string, init: RequestInit = {}) {
    const url = new URL(prefix + path.slice(4), location.origin);
    const needsStudy =
      path.startsWith('/api/runs/') ||
      path === '/api/runs' ||
      path.startsWith('/api/runs?') ||
      path === '/api/compare' ||
      path.startsWith('/api/compare?');
    if (study && needsStudy && !url.searchParams.has('study')) {
      url.searchParams.set('study', study);
    }
    return request<T>(url.pathname + url.search, {
      ...init,
      headers: { ...(init.headers ? Object.fromEntries(new Headers(init.headers).entries()) : {}), 'X-MLStack-Client': tab },
    });
  }
  function researchRequest<T>(action: string, studyId: string, fields?: object) {
    return apiFetch<T>('/api/memory', {
      method: 'POST', body: JSON.stringify({ action: 'research.' + action, studyId, ...fields }),
    });
  }
  const research: ResearchAccess = {
    library: studyId => researchRequest('library', studyId),
    save: (studyId, input) => researchRequest('save', studyId, { input }),
    forget: (studyId, { id, revision }) => researchRequest('forget', studyId, { id, revision }),
    preview: (studyId, scope, query) => researchRequest('preview', studyId, { scope, query }),
  };
  const memory: PreferenceAccess = {
    list: (scope, query, offset) => apiFetch('/api/memory', {
      method: 'POST', body: JSON.stringify({ action: 'list', scope, query, offset }),
    }),
    save: input => apiFetch('/api/memory', {
      method: 'POST', body: JSON.stringify({ action: 'save', ...input }),
    }),
    forget: ({ scope, id, revision }) => apiFetch('/api/memory', {
      method: 'POST', body: JSON.stringify({ action: 'forget', scope, id, revision }),
    }),
  };
  const invalidate = () => apiFetch('/api/navigation', { method: 'POST' });

  const fetchHealth = () => apiFetch<HealthResponse>('/api/health');

  const fetchStatus = (studyId?: string) =>
    apiFetch<StatusResponse>(studyId ? `/api/status?study=${encodeURIComponent(studyId)}` : '/api/status');

  const fetchStudyActivity = (studyId: string, signal: AbortSignal) =>
    apiFetch<{ events: LedgerEvent[] }>(`/api/events?aggregate=${encodeURIComponent(studyId)}&limit=200`, { signal });

  const fetchReadiness = (studyId: string) =>
    apiFetch<StudyReadinessReport>(`/api/studies/${encodeURIComponent(studyId)}/readiness`);

  const fetchRunTree = (studyId: string, signal?: AbortSignal) =>
    apiFetch<{ study_id: string; tree: RunTreeNode[] }>(`/api/studies/${encodeURIComponent(studyId)}/tree`, { signal });

  const fetchReportData = (studyId: string, signal?: AbortSignal) =>
    apiFetch<ReportDataResponse>(`/api/studies/${encodeURIComponent(studyId)}/report-data`, { signal });

  const fetchStudyReportHtml = (studyId: string, signal?: AbortSignal) =>
    apiFetch<StudyReportHtmlResponse>(`/api/studies/${encodeURIComponent(studyId)}/report-html`, { signal });

  const saveStudyReportSnapshot = (studyId: string, name?: string) =>
    apiFetch<SaveStudyReportResponse>(`/api/studies/${encodeURIComponent(studyId)}/report-save`, {
      method: 'POST',
      body: JSON.stringify(name ? { name } : {}),
    });

  const fetchDecisionReport = (studyId: string, runId?: string) =>
    apiFetch<DecisionReportResponse>(
      runId
        ? `/api/studies/${encodeURIComponent(studyId)}/decision?run=${encodeURIComponent(runId)}`
        : `/api/studies/${encodeURIComponent(studyId)}/decision`,
    );

  const fetchRuns = (studyId?: string, options: { status?: string; limit?: number; signal?: AbortSignal } = {}) => {
    const params = new URLSearchParams();
    const targetStudy = studyId ?? study;
    if (targetStudy) params.set('study', targetStudy);
    if (options.status) params.set('status', options.status);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    const qs = params.toString();
    return apiFetch<RunListResponse>(qs ? `/api/runs?${qs}` : '/api/runs', { signal: options.signal });
  };

  const fetchRunDetail = (runId: string, signal?: AbortSignal) =>
    apiFetch<RunDetailResponse>(`/api/runs/${encodeURIComponent(runId)}`, { signal });

  const fetchCompare = (
    baselineIds: string[],
    candidateIds: string[],
    options: { aggregation?: AggregationPoint; studyId?: string; signal?: AbortSignal } = {},
  ) => {
    const params = new URLSearchParams();
    params.set('baseline', baselineIds.join(','));
    params.set('candidate', candidateIds.join(','));
    if (options.aggregation) params.set('aggregation', options.aggregation);
    const targetStudy = options.studyId ?? study;
    if (targetStudy) params.set('study', targetStudy);
    return apiFetch<ComparisonResponse>(`/api/compare?${params.toString()}`, { signal: options.signal });
  };

  const fetchRunDiff = (runId: string, signal?: AbortSignal, options?: { full?: boolean; against?: 'parent' | 'base' }) => {
    const params = new URLSearchParams();
    if (options?.full) params.set('full', '1');
    if (options?.against === 'base') params.set('against', 'base');
    const qs = params.toString();
    return apiFetch<RunDiffResponse>(
      `/api/runs/${encodeURIComponent(runId)}/diff${qs ? `?${qs}` : ''}`,
      { signal },
    );
  };

  const fetchRunLogs = (runId: string, signal?: AbortSignal) =>
    apiFetch<RunLogsResponse>(`/api/runs/${encodeURIComponent(runId)}/logs?tail=8192`, { signal });

  const proposeChatRun = (turnId: string) =>
    apiFetch<{ run_id: string }>('/api/chat/propose', {
      method: 'POST',
      body: JSON.stringify({ project_id: project, study_id: study, thread_id: thread, turn_id: turnId }),
    });

  const prepareLaunch = (runId: string) =>
    apiFetch<PreparedLaunch>(`/api/runs/${encodeURIComponent(runId)}/launch/prepare`, {
      method: 'POST', body: JSON.stringify({ project_id: project, study_id: study }),
    });

  const recordLaunchOutcome = ({ approval_id, binding }: PreparedLaunch, outcome: 'refused' | 'cancelled') =>
    apiFetch<{ outcome: 'refused' | 'cancelled' | 'expired' }>(
      `/api/runs/${encodeURIComponent(binding.run_id)}/launch/outcome`, {
        method: 'POST', body: JSON.stringify({ approval_id, outcome }),
      });

  const launchRun = ({ approval_id, binding }: PreparedLaunch) =>
    apiFetch<{ run_id: string; job_id: string; already_launched: boolean }>(`/api/runs/${encodeURIComponent(binding.run_id)}/launch`, {
      method: 'POST',
      body: JSON.stringify({
        confirmed: true, approval_id, project_id: binding.project_id, study_id: binding.study_id,
        run_id: binding.run_id, approval_digest: binding.approval_digest, source_digest: binding.source_digest,
      }),
    });

  const prepareApproveStudy = (studyId: string) =>
    apiFetch<PreparedStudyApprovalResponse>(`/api/studies/${encodeURIComponent(studyId)}/approve/prepare`, {
      method: 'POST',
      body: JSON.stringify({}),
    });

  const approveStudy = (studyId: string, prepared: PreparedStudyApprovalResponse) =>
    apiFetch<{ approved: boolean; study?: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/approve`, {
      method: 'POST',
      body: JSON.stringify({
        confirmed: true,
        approval_id: prepared.approval_id,
        project_id: prepared.binding.project_id,
        study_id: prepared.binding.study_id,
        base_ref: prepared.binding.base_ref,
        base_ref_sha: prepared.binding.base_ref_sha,
        protocol_epoch: prepared.binding.protocol_epoch,
        immutable_digest: prepared.binding.immutable_digest,
        approval_digest: prepared.binding.approval_digest,
      }),
    });

  const prepareApproveUnlock = (studyId: string) =>
    apiFetch<PreparedUnlockApprovalResponse>(`/api/studies/${encodeURIComponent(studyId)}/approve-unlock/prepare`, {
      method: 'POST',
      body: JSON.stringify({}),
    });

  const approveUnlock = (studyId: string, prepared: PreparedUnlockApprovalResponse) =>
    apiFetch<{ approved: boolean; result?: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/approve-unlock`, {
      method: 'POST',
      body: JSON.stringify({
        confirmed: true,
        approval_id: prepared.approval_id,
        project_id: prepared.binding.project_id,
        study_id: prepared.binding.study_id,
        unlock_id: prepared.binding.unlock_id,
        patch_sha256: prepared.binding.patch_sha256,
        base_ref: prepared.binding.base_ref,
        base_ref_sha: prepared.binding.base_ref_sha,
        protocol_epoch: prepared.binding.protocol_epoch,
        immutable_digest: prepared.binding.immutable_digest,
        ...(prepared.binding.pre_unlock_approval_digest !== undefined
          ? { pre_unlock_approval_digest: prepared.binding.pre_unlock_approval_digest }
          : {}),
        ...(prepared.binding.prior_approved_at !== undefined
          ? { prior_approved_at: prepared.binding.prior_approved_at }
          : {}),
        ...(prepared.binding.prior_approval_digest !== undefined
          ? { prior_approval_digest: prepared.binding.prior_approval_digest }
          : {}),
        ...(prepared.binding.root_run_id !== undefined ? { root_run_id: prepared.binding.root_run_id } : {}),
      }),
    });

  const rejectUnlock = (studyId: string, prepared: PreparedUnlockApprovalResponse, reason?: string) =>
    apiFetch<{ rejected: boolean; study: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/reject-unlock`, {
      method: 'POST',
      body: JSON.stringify({
        confirmed: true,
        approval_id: prepared.approval_id,
        project_id: prepared.binding.project_id,
        study_id: prepared.binding.study_id,
        unlock_id: prepared.binding.unlock_id,
        patch_sha256: prepared.binding.patch_sha256,
        base_ref: prepared.binding.base_ref,
        base_ref_sha: prepared.binding.base_ref_sha,
        protocol_epoch: prepared.binding.protocol_epoch,
        ...(reason ? { reason } : {}),
      }),
    });

  const studyDraft = (studyId: string, transitionId: string | null): import('./components/StudyDraftEditor.js').DraftRequest =>
    (action, input) => apiFetch(`/api/studies/${encodeURIComponent(studyId)}/${action}`, {
      method: 'POST',
      body: JSON.stringify({ transition_id: transitionId, [action.startsWith('contract') ? 'config' : 'proposal']: input }),
    });

  const handoffStudy = (studyId: string, to: string, transitionId: string | null) =>
    apiFetch<unknown>(`/api/studies/${encodeURIComponent(studyId)}/handoff`, {
      method: 'POST',
      body: JSON.stringify({ to, transition_id: transitionId }),
    });

  const pauseStudy = (studyId: string, reason?: string) =>
    apiFetch<{ study: unknown; auto_mode?: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/pause`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });

  const steerStudy = (studyId: string, note: string) =>
    apiFetch<unknown>(`/api/studies/${encodeURIComponent(studyId)}/steer`, {
      method: 'POST',
      body: JSON.stringify({ note, by: 'workbench' }),
    });

  const resumeStudy = (studyId: string, reason?: string) =>
    apiFetch<{ study: unknown; auto_mode?: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/resume`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });

  const stopStudy = (studyId: string, reason?: string) =>
    apiFetch<{ study: unknown; auto_mode?: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/stop`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });

  const startAutoMode = (
    studyId: string,
    maxTurnsOrOptions:
      | number
      | (Partial<AutoModeLimits> & { recall?: RecallBinding; expectedPriorAttemptId?: string | null; provider?: string | null; model?: string | null; effort?: string | null }) = 10,
  ) => {
    const opts = typeof maxTurnsOrOptions === 'number' ? { maxTurns: maxTurnsOrOptions } : maxTurnsOrOptions;
    return apiFetch<{ auto_mode: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/auto-mode/start`, {
      method: 'POST',
      body: JSON.stringify({
        expected_prior_attempt_id: opts.expectedPriorAttemptId,
        recall: opts.recall,
        max_turns: opts.maxTurns ?? 10,
        wait_on_pause: opts.waitOnPause ?? true,
        max_transient_retries: opts.maxTransientRetries,
        turn_timeout_sec: opts.turnTimeoutSec,
        ...(opts.searchStrategy ? { search_strategy: opts.searchStrategy } : {}),
        ...(opts.maxStagnation !== undefined ? { max_stagnation: opts.maxStagnation } : {}),
        ...(opts.provider ? { provider: opts.provider } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.effort ? { effort: opts.effort } : {}),
      }),
    });
  };

  const reconcileProject = () =>
    apiFetch<{ jobs: Array<{ run_id: string; finalization?: { completed_at?: string | null } | null }> }>(
      '/api/reconcile', { method: 'POST', body: '{}' },
    );

  const recoverAutoMode = (studyId: string, attemptId: string, revision: string) =>
    apiFetch<{ auto_mode: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/auto-mode/start`, {
      method: 'POST',
      body: JSON.stringify({ recover_attempt_id: attemptId, expected_recovery_revision: revision }),
    });

  const stopAutoMode = (studyId: string) =>
    apiFetch<{ stopped: boolean; auto_mode: { loop_active: boolean } }>(`/api/studies/${encodeURIComponent(studyId)}/auto-mode/stop`, {
      method: 'POST',
      body: JSON.stringify({}),
    });

  const prepareApplyStudyRun = (studyId: string, runId: string, branch?: string) =>
    apiFetch<PreparedApplyApprovalResponse>(`/api/studies/${encodeURIComponent(studyId)}/apply/prepare`, {
      method: 'POST',
      body: JSON.stringify({ run_id: runId, ...(branch ? { branch } : {}) }),
    });

  const applyStudyRun = (studyId: string, prepared: PreparedApplyApprovalResponse) =>
    apiFetch<{ applied: boolean; result?: { branch: string; commit: string } }>(
      `/api/studies/${encodeURIComponent(studyId)}/apply`,
      {
        method: 'POST',
        body: JSON.stringify({
          confirmed: true,
          approval_id: prepared.approval_id,
          project_id: prepared.binding.project_id,
          study_id: prepared.binding.study_id,
          run_id: prepared.binding.run_id,
          branch: prepared.binding.branch,
          base_ref: prepared.binding.base_ref,
          base_ref_sha: prepared.binding.base_ref_sha,
          worktree_branch: prepared.binding.worktree_branch,
          run_branch_sha: prepared.binding.run_branch_sha,
          patch_sha256: prepared.binding.patch_sha256,
          protocol_epoch: prepared.binding.protocol_epoch,
        }),
      },
    );

  const cancelRun = (runId: string, options: { studyId?: string | null; projectId?: string } = {}) =>
    apiFetch<CancelRunResponse>(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({
        project_id: options.projectId ?? project,
        ...(options.studyId ?? study ? { study_id: options.studyId ?? study } : {}),
      }),
    });

  const sendChatTurn = (
    prompt: string,
    mode: AgentMode,
    studyId?: string | null,
    options: {
      clientId?: string;
      turnId?: string;
      provider?: string | null;
      model?: string | null;
      effort?: string | null;
      workflow?: string | null;
      profile?: string | null;
      recall?: RecallBinding;
      autoGuidance?: boolean;
      autosave?: boolean;
      reviewEdits?: boolean;
      attachments?: ChatAttachmentInput[];
      signal?: AbortSignal;
    } = {},
  ) =>
    apiFetch<ChatTurnResponse>('/api/chat/turn', {
      method: 'POST',
      signal: options.signal,
      body: JSON.stringify({
        prompt,
        mode,
        ...(studyId ? { study_id: studyId } : {}),
        ...(options.clientId ? { client_id: options.clientId } : {}),
        ...(thread ? { thread_id: thread } : {}),
        ...(options.turnId ? { turn_id: options.turnId } : {}),
        ...(options.provider !== undefined ? { provider: options.provider } : {}),
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(options.effort !== undefined ? { effort: options.effort } : {}),
        ...(options.workflow ? { workflow: options.workflow } : {}),
        ...(options.profile ? { profile: options.profile } : {}),
        recall: options.recall,
        ...(options.autoGuidance && { auto_guidance: true }),
        ...(options.autosave && { autosave: true }),
        ...(options.reviewEdits ? { review_edits: true } : {}),
        ...(options.attachments && options.attachments.length > 0 ? { attachments: options.attachments } : {}),
      }),
    });

  const fetchChatPresets = () =>
    apiFetch<import('./types.js').ChatPresetsResponse>('/api/chat/presets');

  const listChatEditReviews = (options: { threadId?: string; clientId?: string; turnId?: string } = {}) => {
    const q = new URLSearchParams();
    if (options.threadId ?? thread) q.set('thread_id', options.threadId ?? thread ?? '');
    if (options.clientId) q.set('client_id', options.clientId);
    if (options.turnId) q.set('turn_id', options.turnId);
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return apiFetch<{ reviews: import('./types.js').PendingChatEditReview[]; snapshot_seq?: number }>(
      `/api/chat/edit-reviews${suffix}`,
    );
  };

  const decideChatEditReview = (
    reviewId: string,
    body: { project_id: string; turn_id: string; decision: 'allow' | 'deny' },
  ) =>
    apiFetch<{ ok: true; review_id: string; decision: 'allow' | 'deny' }>(
      `/api/chat/edit-reviews/${encodeURIComponent(reviewId)}/decide`,
      { method: 'POST', body: JSON.stringify(body) },
    );

  const cancelChatTurn = (options: { turnId?: string; clientId?: string; studyId?: string | null }) =>
    apiFetch<{ cancelled: boolean; turn_ids: string[] }>('/api/chat/cancel', {
      method: 'POST',
      body: JSON.stringify({
        ...(thread ? { thread_id: thread } : {}),
        ...(options.turnId ? { turn_id: options.turnId } : {}),
        ...(options.clientId ? { client_id: options.clientId } : {}),
        ...(options.studyId !== undefined ? { study_id: options.studyId } : {}),
      }),
    });

  const fetchProviders = () => apiFetch<ProvidersResponse>('/api/providers');

  const checkProvider = (providerId: string) =>
    apiFetch<{
      provider_id: string;
      ok: boolean;
      state: string;
      installed?: boolean;
      signed_in?: ProviderSignedInState;
      verified?: boolean;
      checked_at?: string | null;
      sign_in_command?: string | null;
      provider_version?: string | null;
      enforcement?: ProviderEnforcementStatus | null;
      detail: string;
      action: string | null;
      config: AgentSessionConfig | null;
      provider?: ProviderSummary | null;
    }>(`/api/providers/${encodeURIComponent(providerId)}/check`, { method: 'POST', body: '{}' });

  const verifyProviderEnforcement = (providerId: string, timeoutSec?: number) =>
    apiFetch<{
      provider_id: string;
      ok: boolean;
      provider_version?: string | null;
      enforcement: ProviderEnforcementStatus;
      detail: string;
      action: string | null;
      provider?: ProviderSummary | null;
    }>(`/api/providers/${encodeURIComponent(providerId)}/verify-enforcement`, {
      method: 'POST',
      body: JSON.stringify(timeoutSec !== undefined ? { timeout_sec: timeoutSec } : {}),
    });

  const fetchStudyAgentConfig = (studyId: string) =>
    apiFetch<{ study_id: string; config: StudyAgentConfig; default_provider: string }>(
      `/api/studies/${encodeURIComponent(studyId)}/agent-config`,
    );

  const saveStudyAgentConfig = (studyId: string, config: Partial<StudyAgentConfig>) =>
    apiFetch<{ study_id: string; config: StudyAgentConfig }>(
      `/api/studies/${encodeURIComponent(studyId)}/agent-config`,
      {
        method: 'POST',
        body: JSON.stringify(config),
      },
    );

  const fetchAgentOptions = (provider?: string | null) =>
    apiFetch<{ available: boolean; provider?: string; config: AgentSessionConfig | null }>(
      provider ? `/api/chat/options?provider=${encodeURIComponent(provider)}` : '/api/chat/options',
    );

  const checkAgent = (provider?: string) =>
    apiFetch<{
      ok?: boolean;
      state: string;
      installed?: boolean;
      signed_in?: ProviderSignedInState;
      verified?: boolean;
      checked_at?: string | null;
      sign_in_command?: string | null;
      detail: string;
      action?: string | null;
      config?: AgentSessionConfig | null;
      provider?: ProviderSummary | null;
    }>(
      provider ? `/api/providers/${encodeURIComponent(provider)}/check` : '/api/chat/check',
      { method: 'POST', body: '{}' },
    );
  return {
    prefix,
    memory, research,
    invalidate,
    fetchHealth,
    fetchStatus,
    fetchReadiness,
    fetchStudyActivity,
    fetchRunTree,
    fetchReportData,
    fetchStudyReportHtml,
    saveStudyReportSnapshot,
    fetchDecisionReport,
    fetchRuns,
    fetchRunDetail,
    fetchCompare,
    fetchRunDiff,
    fetchRunLogs,
    proposeChatRun,
    prepareLaunch,
    recordLaunchOutcome,
    launchRun,
    prepareApproveStudy,
    approveStudy,
    prepareApproveUnlock,
    approveUnlock,
    rejectUnlock,
    studyDraft,
    handoffStudy,
    pauseStudy,
    steerStudy,
    resumeStudy,
    stopStudy,
    startAutoMode,
    reconcileProject,
    recoverAutoMode,
    stopAutoMode,
    prepareApplyStudyRun,
    applyStudyRun,
    cancelRun,
    sendChatTurn,
    fetchChatPresets,
    cancelChatTurn,
    listChatEditReviews,
    decideChatEditReview,
    fetchProviders,
    checkProvider,
    verifyProviderEnforcement,
    fetchStudyAgentConfig,
    saveStudyAgentConfig,
    fetchAgentOptions,
    checkAgent,
  };
}

export interface RemoteSupervisionStatus {
  tailscale: {
    available: boolean;
    running: boolean;
    tailscale_state: string | null;
    dns_host: string | null;
    https_url: string | null;
    local_port: number | null;
    https_port: number;
    owned_by_mlstack: boolean;
    last_checked_at: string | null;
    last_error: string | null;
  };
  active_remote_sessions: number;
  pending_pairing_grants: number;
  can_manage: boolean;
  remote_scopes: string[];
  desktop_only_scopes: string[];
}

export interface IssuedPairingResponse {
  pairing_url: string;
  code: string;
  qr_svg: string;
  created_at: string;
  expires_at: string;
  ttl_seconds: number;
  tailscale_active: boolean;
  scopes: string[];
  desktop_only_scopes: string[];
  active_remote_sessions: number;
}

export const fetchRemoteStatus = (probe = false) =>
  request<RemoteSupervisionStatus>(probe ? '/api/remote/status?probe=1' : '/api/remote/status');

export const startTailscaleServe = () =>
  request<{ tailscale: RemoteSupervisionStatus['tailscale'] }>('/api/remote/tailscale/start', {
    method: 'POST',
    body: '{}',
  });

export const stopTailscaleServe = () =>
  request<{ tailscale: RemoteSupervisionStatus['tailscale'] }>('/api/remote/tailscale/stop', {
    method: 'POST',
    body: '{}',
  });

export const createMobilePairing = () =>
  request<IssuedPairingResponse>('/api/remote/pairing', {
    method: 'POST',
    body: '{}',
  });

export const revokeMobileSessions = () =>
  request<{ revoked_sessions: number; revoked_grants: number; active_remote_sessions: number }>(
    '/api/remote/sessions/revoke',
    { method: 'POST', body: '{}' },
  );

export const fetchGlobalProviders = () => request<ProvidersResponse>('/api/providers');

export const checkGlobalProvider = (providerId: string) =>
  request<{
    provider_id: string;
    ok: boolean;
    state: string;
    installed?: boolean;
    signed_in?: ProviderSignedInState;
    verified?: boolean;
    checked_at?: string | null;
    sign_in_command?: string | null;
    provider_version?: string | null;
    enforcement?: ProviderEnforcementStatus | null;
    detail: string;
    action: string | null;
    config: AgentSessionConfig | null;
    provider?: ProviderSummary | null;
  }>(`/api/providers/${encodeURIComponent(providerId)}/check`, {
    method: 'POST',
    body: '{}',
  });

export const verifyGlobalProviderEnforcement = (providerId: string, timeoutSec?: number) =>
  request<{
    provider_id: string;
    ok: boolean;
    provider_version?: string | null;
    enforcement: ProviderEnforcementStatus;
    detail: string;
    action: string | null;
    provider?: ProviderSummary | null;
  }>(`/api/providers/${encodeURIComponent(providerId)}/verify-enforcement`, {
    method: 'POST',
    body: JSON.stringify(timeoutSec !== undefined ? { timeout_sec: timeoutSec } : {}),
  });

export const checkAgent = (provider?: string) =>
  request<{
    ok?: boolean;
    state?: string;
    installed?: boolean;
    signed_in?: ProviderSignedInState;
    verified?: boolean;
    checked_at?: string | null;
    sign_in_command?: string | null;
    detail: string;
    action?: string | null;
    config?: AgentSessionConfig | null;
    provider?: ProviderSummary | null;
  }>(
    provider ? `/api/providers/${encodeURIComponent(provider)}/check` : '/api/chat/check',
    { method: 'POST', body: '{}' },
  );
