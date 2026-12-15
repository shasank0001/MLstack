import type {
  AgentMode,
  ChatTurnResponse,
  DecisionReportResponse,
  HealthResponse,
  ReportDataResponse,
  RunDiffResponse,
  RunTreeNode,
  StatusResponse,
  StudyReadinessReport,
} from './types';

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
  apiFetch<{
    run_id: string;
    status: string;
    stdout: { text: string };
    stderr: { text: string };
  }>(`/api/runs/${encodeURIComponent(runId)}/logs?tail=8192`);

export const approveStudy = (studyId: string) =>
  apiFetch<{ approved: boolean; study?: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/approve`, {
    method: 'POST',
    body: JSON.stringify({ confirmed: true }),
  });

export const approveUnlock = (studyId: string) =>
  apiFetch<{ approved: boolean; result?: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/approve-unlock`, {
    method: 'POST',
    body: JSON.stringify({ confirmed: true }),
  });

export const rejectUnlock = (studyId: string, reason?: string) =>
  apiFetch<{ study: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/reject-unlock`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });

export const pauseStudy = (studyId: string, reason?: string) =>
  apiFetch<{ study: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/pause`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });

export const steerStudy = (studyId: string, note: string) =>
  apiFetch<unknown>(`/api/studies/${encodeURIComponent(studyId)}/steer`, {
    method: 'POST',
    body: JSON.stringify({ note, by: 'workbench' }),
  });

export const resumeStudy = (studyId: string, reason?: string) =>
  apiFetch<{ study: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/resume`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });

export const stopStudy = (studyId: string, reason?: string) =>
  apiFetch<{ study: unknown }>(`/api/studies/${encodeURIComponent(studyId)}/stop`, {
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

export const applyStudyRun = (studyId: string, runId: string, branch?: string) =>
  apiFetch<{ applied: boolean; result?: { branch: string; commit: string } }>(
    `/api/studies/${encodeURIComponent(studyId)}/apply`,
    {
      method: 'POST',
      body: JSON.stringify({ confirmed: true, run_id: runId, ...(branch ? { branch } : {}) }),
    },
  );

export const sendChatTurn = (prompt: string, mode: AgentMode, studyId?: string | null) =>
  apiFetch<ChatTurnResponse>('/api/chat/turn', {
    method: 'POST',
    body: JSON.stringify({ prompt, mode, ...(studyId ? { study_id: studyId } : {}) }),
  });
