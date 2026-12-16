import type {
  AgentMode,
  ChatTurnResponse,
  DecisionReportResponse,
  HealthResponse,
  PreparedApplyApprovalResponse,
  PreparedStudyApprovalResponse,
  PreparedUnlockApprovalResponse,
  ReportDataResponse,
  RunDiffResponse,
  RunLogsResponse,
  RunTreeNode,
  StatusResponse,
  StudyReadinessReport,
} from './types.js';

function readSessionToken(): string {
  const meta = document.querySelector('meta[name="mlstack-session-token"]');
  const fromMeta = meta?.getAttribute('content')?.trim();
  if (fromMeta) return fromMeta;
  const fromQuery = new URLSearchParams(window.location.search).get('token')?.trim();
  return fromQuery ?? '';
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers ?? {});
  if (init.method && init.method.toUpperCase() !== 'GET' && init.method.toUpperCase() !== 'HEAD') {
    headers.set('Content-Type', 'application/json');
    const token = readSessionToken();
    if (token) headers.set('X-MLStack-Token', token);
  }
  const res = await fetch(path, { ...init, headers });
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
    throw new Error(errMsg);
  }
  return parsed as T;
}

export const fetchHealth = () => apiFetch<HealthResponse>('/api/health');

export const fetchStatus = (studyId?: string) =>
  apiFetch<StatusResponse>(studyId ? `/api/status?study=${encodeURIComponent(studyId)}` : '/api/status');

export const fetchReadiness = (studyId: string) =>
  apiFetch<StudyReadinessReport>(`/api/studies/${encodeURIComponent(studyId)}/readiness`);

export const fetchRunTree = (studyId: string) =>
  apiFetch<{ study_id: string; tree: RunTreeNode[] }>(`/api/studies/${encodeURIComponent(studyId)}/tree`);

export const fetchReportData = (studyId: string) =>
  apiFetch<ReportDataResponse>(`/api/studies/${encodeURIComponent(studyId)}/report-data`);

export const fetchDecisionReport = (studyId: string, runId?: string) =>
  apiFetch<DecisionReportResponse>(
    runId
      ? `/api/studies/${encodeURIComponent(studyId)}/decision?run=${encodeURIComponent(runId)}`
      : `/api/studies/${encodeURIComponent(studyId)}/decision`,
  );

export const fetchRunDiff = (runId: string) =>
  apiFetch<RunDiffResponse>(`/api/runs/${encodeURIComponent(runId)}/diff`);

export const fetchRunLogs = (runId: string) =>
  apiFetch<RunLogsResponse>(`/api/runs/${encodeURIComponent(runId)}/logs?tail=8192`);

export const prepareApproveStudy = (studyId: string) =>
  apiFetch<PreparedStudyApprovalResponse>(`/api/studies/${encodeURIComponent(studyId)}/approve/prepare`, {
    method: 'POST',
    body: JSON.stringify({}),
  });

export const approveStudy = (studyId: string, prepared: PreparedStudyApprovalResponse) =>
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

export const prepareApproveUnlock = (studyId: string) =>
  apiFetch<PreparedUnlockApprovalResponse>(`/api/studies/${encodeURIComponent(studyId)}/approve-unlock/prepare`, {
    method: 'POST',
    body: JSON.stringify({}),
  });

export const approveUnlock = (studyId: string, prepared: PreparedUnlockApprovalResponse) =>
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

export const rejectUnlock = (studyId: string, reason?: string) =>
  apiFetch<{ study: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/reject-unlock`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });

export const pauseStudy = (studyId: string, reason?: string) =>
  apiFetch<{ study: unknown; auto_mode?: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/pause`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });

export const steerStudy = (studyId: string, note: string) =>
  apiFetch<unknown>(`/api/studies/${encodeURIComponent(studyId)}/steer`, {
    method: 'POST',
    body: JSON.stringify({ note, by: 'workbench' }),
  });

export const resumeStudy = (studyId: string, reason?: string) =>
  apiFetch<{ study: unknown; auto_mode?: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/resume`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });

export const stopStudy = (studyId: string, reason?: string) =>
  apiFetch<{ study: unknown; auto_mode?: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/stop`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });

export const startAutoMode = (studyId: string, maxTurns = 10) =>
  apiFetch<{ auto_mode: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/auto-mode/start`, {
    method: 'POST',
    body: JSON.stringify({ max_turns: maxTurns, wait_on_pause: true }),
  });

export const stopAutoMode = (studyId: string) =>
  apiFetch<{ stopped: boolean; auto_mode: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/auto-mode/stop`, {
    method: 'POST',
    body: JSON.stringify({}),
  });

export const prepareApplyStudyRun = (studyId: string, runId: string, branch?: string) =>
  apiFetch<PreparedApplyApprovalResponse>(`/api/studies/${encodeURIComponent(studyId)}/apply/prepare`, {
    method: 'POST',
    body: JSON.stringify({ run_id: runId, ...(branch ? { branch } : {}) }),
  });

export const applyStudyRun = (studyId: string, prepared: PreparedApplyApprovalResponse) =>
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

export const cancelRun = (runId: string) =>
  apiFetch<{ cancelled: boolean; job?: unknown }>(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({}),
  });

export const sendChatTurn = (
  prompt: string,
  mode: AgentMode,
  studyId?: string | null,
  options: { clientId?: string; turnId?: string; signal?: AbortSignal } = {},
) =>
  apiFetch<ChatTurnResponse>('/api/chat/turn', {
    method: 'POST',
    signal: options.signal,
    body: JSON.stringify({
      prompt,
      mode,
      ...(studyId ? { study_id: studyId } : {}),
      ...(options.clientId ? { client_id: options.clientId } : {}),
      ...(options.turnId ? { turn_id: options.turnId } : {}),
    }),
  });

export const cancelChatTurn = (options: { turnId?: string; clientId?: string; studyId?: string | null }) =>
  apiFetch<{ cancelled: boolean; turn_ids: string[] }>('/api/chat/cancel', {
    method: 'POST',
    body: JSON.stringify({
      ...(options.turnId ? { turn_id: options.turnId } : {}),
      ...(options.clientId ? { client_id: options.clientId } : {}),
      ...(options.studyId !== undefined ? { study_id: options.studyId } : {}),
    }),
  });

export const checkAgent = () =>
  apiFetch<{ state: string; detail: string }>('/api/chat/check', { method: 'POST', body: '{}' });
