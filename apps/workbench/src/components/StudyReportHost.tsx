import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { SavedStudyReportItem, SaveStudyReportResponse, StudyReportHtmlResponse } from '../types.js';
import { IsolatedHtmlFrame } from './IsolatedHtmlFrame.js';
import { LoadingState } from './ui/PanelState.js';

export interface StudyReportHostProps {
  studyId: string;
  theme?: 'dark' | 'light';
  remoteMonitor?: boolean;
  onFetchStudyReportHtml: (studyId: string, signal?: AbortSignal) => Promise<StudyReportHtmlResponse>;
  onSaveStudyReportSnapshot?: (studyId: string, name?: string) => Promise<SaveStudyReportResponse>;
}

const SNAPSHOT_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;

export const StudyReportHost: React.FC<StudyReportHostProps> = ({
  studyId,
  theme = 'dark',
  remoteMonitor = false,
  onFetchStudyReportHtml,
  onSaveStudyReportSnapshot,
}) => {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<StudyReportHtmlResponse | null>(null);
  const [snapshotName, setSnapshotName] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  // Stabilize callbacks & track active study/mount/request epoch to prevent refetch loops & stale overwrites.
  const fetchRef = useRef(onFetchStudyReportHtml);
  fetchRef.current = onFetchStudyReportHtml;
  const saveRef = useRef(onSaveStudyReportSnapshot);
  saveRef.current = onSaveStudyReportSnapshot;
  const studyIdRef = useRef(studyId);
  studyIdRef.current = studyId;
  const mountedRef = useRef(true);
  const reqEpochRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqEpochRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const load = useCallback(async (targetStudyId: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const epoch = ++reqEpochRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetchRef.current(targetStudyId, controller.signal);
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        reqEpochRef.current !== epoch ||
        studyIdRef.current !== targetStudyId ||
        res.study_id !== targetStudyId
      ) {
        return;
      }
      setData(res);
    } catch (err) {
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        reqEpochRef.current !== epoch ||
        studyIdRef.current !== targetStudyId
      ) {
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (
        !controller.signal.aborted &&
        mountedRef.current &&
        reqEpochRef.current === epoch &&
        studyIdRef.current === targetStudyId
      ) {
        setLoading(false);
      }
    }
  }, []);

  // Reset cached report when study changes or panel closes; fetch lazily only when expanded.
  useEffect(() => {
    reqEpochRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setData(null);
    setError(null);
    setSaveMessage(null);
    setLoading(false);
    setSaving(false);
    if (!open) return;
    void load(studyId);
    return () => {
      reqEpochRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [studyId, open, load]);

  const handleSaveSnapshot = async () => {
    if (!saveRef.current || remoteMonitor) return;
    const targetStudyId = studyIdRef.current;
    const trimmed = snapshotName.trim();
    if (trimmed && !SNAPSHOT_SLUG_RE.test(trimmed)) {
      setSaveMessage(
        'Snapshot name must start with a letter or digit and use only letters, digits, hyphens, or underscores.',
      );
      return;
    }
    setSaving(true);
    setSaveMessage(null);
    try {
      const saved = await saveRef.current(targetStudyId, trimmed || undefined);
      if (!mountedRef.current || studyIdRef.current !== targetStudyId) return;
      setSnapshotName('');
      setSaveMessage(
        saved.name
          ? `Saved snapshot "${saved.name}" (digest ${saved.evidence_digest.slice(0, 12)}).`
          : `Saved study report (digest ${saved.evidence_digest.slice(0, 12)}).`,
      );
      setData(prev =>
        prev && prev.study_id === targetStudyId ? { ...prev, saved_reports: saved.saved_reports } : prev,
      );
    } catch (err) {
      if (!mountedRef.current || studyIdRef.current !== targetStudyId) return;
      setSaveMessage(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && studyIdRef.current === targetStudyId) {
        setSaving(false);
      }
    }
  };

  const savedReports: SavedStudyReportItem[] = data?.saved_reports ?? [];

  return (
    <details
      style={{ marginTop: 12 }}
      open={open}
      onToggle={e => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary>
        Standalone HTML Research Report
        {data?.evidence_digest ? ` · digest ${data.evidence_digest.slice(0, 12)}` : ''}
      </summary>

      {open && (
        <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div className="row" style={{ gap: 6 }}>
              <button
                type="button"
                className="btn-compact"
                disabled={loading}
                onClick={() => void load(studyId)}
              >
                {loading ? 'Refreshing…' : 'Refresh report'}
              </button>
              {data?.evidence_digest && (
                <span className="muted mono" style={{ fontSize: 11.5 }}>
                  evidence {data.evidence_digest.slice(0, 12)}
                </span>
              )}
            </div>

            {!remoteMonitor && onSaveStudyReportSnapshot && (
              <div className="row" style={{ gap: 6 }}>
                <input
                  type="text"
                  value={snapshotName}
                  onChange={e => setSnapshotName(e.target.value)}
                  placeholder="Snapshot name (optional)"
                  aria-label="Snapshot name"
                  maxLength={48}
                  style={{ width: 175, fontSize: 12 }}
                />
                <button
                  type="button"
                  className="btn-compact"
                  disabled={saving}
                  onClick={() => void handleSaveSnapshot()}
                >
                  {saving ? 'Saving…' : 'Save snapshot'}
                </button>
              </div>
            )}
          </div>

          {saveMessage && (
            <div className="muted" role="status" style={{ fontSize: 12 }}>
              {saveMessage}
            </div>
          )}

          {loading && !data && <LoadingState label="Rendering isolated research report…" />}
          {error && (
            <div className="row" role="alert">
              <span>Failed to load study report: {error}</span>
              <button type="button" className="btn-compact" onClick={() => void load(studyId)}>
                Retry
              </button>
            </div>
          )}

          {data && (
            <IsolatedHtmlFrame
              html={data.html}
              title={`Research Report · ${studyId}`}
              theme={theme}
              allowScripts={false}
              downloadVerbatim={true}
              defaultHeight={680}
              downloadFileName={`${studyId}-report.html`}
              badgeText="Static · Sandboxed"
            />
          )}

          {savedReports.length > 0 && (
            <div>
              <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
                Saved snapshots ({savedReports.length})
              </div>
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>
                {savedReports.slice(0, 8).map(r => (
                  <li key={r.relative_path}>
                    <code>{r.file_name}</code> · {(r.bytes / 1024).toFixed(1)} KiB
                    {r.evidence_digest ? ` · digest ${r.evidence_digest.slice(0, 10)}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </details>
  );
};
