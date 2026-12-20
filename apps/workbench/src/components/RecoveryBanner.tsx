import { useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw, WifiOff, X } from 'lucide-react';
import { resolveDisplayPhase, type ConnectionState } from '../connection.js';
import type { StorageStatus } from '../types.js';

export interface RecoveryBannerProps {
  storageStatus?: StorageStatus | null;
  warning?: string | null;
  connectionState?: ConnectionState | null;
  fetchError?: string | null;
  onRetryStorage?: () => void;
  onReconnectNow?: () => void;
  onDismissError?: () => void;
}

function describeStorageReason(status: StorageStatus | null | undefined): {
  headline: string;
  recoverySteps: string;
} {
  switch (status?.reason) {
    case 'database_locked':
      return {
        headline: status.lock_holder_pid
          ? `Private storage database is exclusively locked by another MLStack process (PID ${status.lock_holder_pid}).`
          : 'Private storage database is exclusively locked by another MLStack process.',
        recoverySteps:
          'Close any other running MLStack Desktop window or mlstackd instance holding this lock (detached training jobs keep running safely), then click Retry.',
      };
    case 'permissions':
      return {
        headline: 'Private storage location failed owner-only permission or safety checks.',
        recoverySteps:
          'Ensure XDG_STATE_HOME/mlstack is outside any Git repository, owned by you, mode 0700 (directory) and 0600 (workbench.sqlite and sidecars), then click Retry.',
      };
    case 'schema':
      return {
        headline: 'Private storage database schema is unsupported, corrupt, or failed migration.',
        recoverySteps:
          'Your original database file was left untouched. Inspect or back up the file path below before retrying or upgrading MLStack.',
      };
    default:
      return {
        headline: 'Private project storage is unavailable.',
        recoverySteps: 'Resolve the storage issue below and click Retry to restore persistent history.',
      };
  }
}

export function RecoveryBanner({
  storageStatus,
  warning,
  connectionState,
  fetchError,
  onRetryStorage,
  onReconnectNow,
  onDismissError,
}: RecoveryBannerProps) {
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const needsTick = Boolean(
    connectionState && connectionState.phase !== 'connected' && connectionState.phase !== 'idle',
  );
  useEffect(() => {
    if (!needsTick) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [needsTick, connectionState?.retryAt, connectionState?.disconnectedSince]);

  const hasStorageWarning = storageStatus?.mode === 'temporary' || Boolean(warning);
  const connPhase = connectionState ? resolveDisplayPhase(connectionState, now) : null;
  const isDisconnected = connPhase === 'error';

  if (!hasStorageWarning && !isDisconnected && !fetchError) {
    return null;
  }

  const storageInfo = hasStorageWarning ? describeStorageReason(storageStatus) : null;
  const retryInSec =
    connectionState?.retryAt !== null && connectionState?.retryAt !== undefined
      ? Math.max(0, Math.ceil((connectionState.retryAt - now) / 1_000))
      : null;

  return (
    <div className="recovery-banner-stack">
      {hasStorageWarning && (
        <div
          className="banner banner-warn recovery-banner"
          role="alert"
          data-testid="storage-recovery-banner"
          data-reason={storageStatus?.reason ?? 'unknown'}
        >
          <div className="recovery-banner-head">
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <AlertTriangle size={15} aria-hidden="true" />
              <strong>Temporary session — private history unavailable</strong>
              {storageStatus?.reason && (
                <span className="badge badge-warn">{storageStatus.reason.replaceAll('_', ' ')}</span>
              )}
            </div>
            <div className="row" style={{ gap: 6 }}>
              <button
                type="button"
                className="btn-ghost btn-compact"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen(prev => !prev)}
              >
                {detailsOpen ? 'Hide details' : 'Show details'}
              </button>
              {onRetryStorage && (
                <button
                  type="button"
                  className="btn-primary btn-compact"
                  onClick={onRetryStorage}
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  Retry
                </button>
              )}
            </div>
          </div>

          {detailsOpen && (
            <div className="recovery-banner-grid">
              <div>
                <strong className="recovery-label">What happened</strong>
                <p>{storageInfo?.headline ?? warning}</p>
                {storageStatus?.file_path && (
                  <small className="mono recovery-path">{storageStatus.file_path}</small>
                )}
                {(storageStatus?.detail || warning) && (
                  <small className="muted recovery-detail">{storageStatus?.detail ?? warning}</small>
                )}
              </div>
              <div>
                <strong className="recovery-label">What still works</strong>
                <p>Inspecting studies, runs, metrics, charts, diffs, logs, and read-only Discuss chat.</p>
              </div>
              <div>
                <strong className="recovery-label">What is paused</strong>
                <p>Auto Mode launches, durable conversation saving, and project registry changes.</p>
              </div>
              <div>
                <strong className="recovery-label">How to recover</strong>
                <p>{storageInfo?.recoverySteps}</p>
              </div>
            </div>
          )}
        </div>
      )}

      {isDisconnected && (
        <div
          className="banner banner-error recovery-banner"
          role="alert"
          data-testid="connection-recovery-banner"
        >
          <div className="recovery-banner-head">
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <WifiOff size={15} aria-hidden="true" />
              <strong>
                Connection to MLStack daemon lost
                {retryInSec !== null && retryInSec > 0 ? ` — retrying in ${retryInSec}s` : ''}
              </strong>
            </div>
            {onReconnectNow && (
              <button
                type="button"
                className="btn-primary btn-compact"
                onClick={onReconnectNow}
              >
                <RefreshCw size={12} aria-hidden="true" />
                Reconnect now
              </button>
            )}
          </div>
          <p className="recovery-inline-note">
            Detached training jobs continue running independently on disk. Live updates will resume automatically once the server responds.
          </p>
        </div>
      )}

      {fetchError && (
        <div className="banner banner-error recovery-banner" role="alert" data-testid="fetch-recovery-banner">
          <div className="recovery-banner-head">
            <span>{fetchError}</span>
            <div className="row" style={{ gap: 6 }}>
              {onRetryStorage && (
                <button type="button" className="btn-primary btn-compact" onClick={onRetryStorage}>
                  Retry
                </button>
              )}
              {onDismissError && (
                <button
                  type="button"
                  className="btn-ghost btn-compact"
                  aria-label="Dismiss error"
                  onClick={onDismissError}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
