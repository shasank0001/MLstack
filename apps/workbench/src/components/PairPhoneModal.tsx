import React, { useEffect, useRef, useState } from 'react';
import {
  createMobilePairing,
  fetchRemoteStatus,
  revokeMobileSessions,
  startTailscaleServe,
  stopTailscaleServe,
  type IssuedPairingResponse,
  type RemoteSupervisionStatus,
} from '../api.js';

export interface PairPhoneModalProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Desktop-only modal for Tailscale Serve & single-use 5-min QR mobile pairing.
 * Phone sessions receive read/pause/steer/resume/stop scopes only; approve/unlock/apply
 * remain strictly Desktop-only.
 */
export const PairPhoneModal: React.FC<PairPhoneModalProps> = ({ open, onClose }) => {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<RemoteSupervisionStatus | null>(null);
  const [pairing, setPairing] = useState<IssuedPairingResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) el.showModal();
      setError('');
      setNotice('');
      setPairing(null);
      void fetchRemoteStatus(true)
        .then(setStatus)
        .catch(e => setError(e instanceof Error ? e.message : String(e)));
    } else if (el.open) {
      el.close();
    }
  }, [open]);

  if (!open) return null;

  const run = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const qrDataUri = pairing ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairing.qr_svg)}` : null;

  return (
    <dialog
      ref={dialogRef}
      aria-label="Pair Phone for Mobile Supervision"
      onCancel={e => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div style={{ maxWidth: 460, display: 'grid', gap: 12 }}>
        <h2 style={{ margin: 0 }}>Pair Phone (Mobile Supervision)</h2>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          Paired phones receive <strong>read, pause, steer, resume, and stop</strong> scopes only via a port-scoped
          HttpOnly cookie. <strong>Approve, Unlock, and Apply</strong> stay Desktop-only.
        </p>

        <div className="card" style={{ padding: 12, display: 'grid', gap: 8 }}>
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>Tailscale Serve</strong>
            <span className={`badge ${status?.tailscale.running ? 'badge-ok' : ''}`}>
              {status?.tailscale.running
                ? 'Active HTTPS'
                : status?.tailscale.available
                  ? status.tailscale.tailscale_state ?? 'Stopped'
                  : 'Unavailable'}
            </span>
          </div>
          {status?.tailscale.https_url && (
            <small className="mono">{status.tailscale.https_url}</small>
          )}
          {status?.tailscale.last_error && !status.tailscale.running && (
            <small className="muted">{status.tailscale.last_error}</small>
          )}
          <div className="row" style={{ gap: 8 }}>
            {!status?.tailscale.running ? (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await startTailscaleServe();
                    setStatus(await fetchRemoteStatus(false));
                    setNotice('Tailscale Serve started.');
                  })
                }
              >
                Start Tailscale Serve
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await stopTailscaleServe();
                    setStatus(await fetchRemoteStatus(false));
                    setPairing(null);
                    setNotice('Tailscale Serve stopped.');
                  })
                }
              >
                Stop Tailscale Serve
              </button>
            )}
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const issued = await createMobilePairing();
                  setPairing(issued);
                  setStatus(await fetchRemoteStatus(false));
                })
              }
            >
              Generate 5-min QR Code
            </button>
          </div>
        </div>

        {pairing && qrDataUri && (
          <div className="card" style={{ padding: 12, textAlign: 'center', display: 'grid', gap: 8, justifyItems: 'center' }}>
            <img
              src={qrDataUri}
              alt="MLStack Mobile Pairing QR Code"
              width={200}
              height={200}
              style={{ borderRadius: 8, background: '#ffffff', padding: 6 }}
            />
            <small className="mono" style={{ wordBreak: 'break-all', fontSize: 11 }}>
              {pairing.pairing_url}
            </small>
            <small className="muted">
              Single-use · expires at {new Date(pairing.expires_at).toLocaleTimeString()}
            </small>
          </div>
        )}

        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <small className="muted">
            Active paired phone sessions: <strong>{status?.active_remote_sessions ?? 0}</strong>
          </small>
          <button
            type="button"
            className="btn-danger"
            disabled={busy || ((status?.active_remote_sessions ?? 0) === 0 && (status?.pending_pairing_grants ?? 0) === 0)}
            onClick={() =>
              void run(async () => {
                const res = await revokeMobileSessions();
                setPairing(null);
                setStatus(await fetchRemoteStatus(false));
                setNotice(`Revoked ${res.revoked_sessions} session(s) and ${res.revoked_grants} pending QR code(s).`);
              })
            }
          >
            Revoke All Sessions
          </button>
        </div>

        {notice && <div role="status" className="banner banner-ok">{notice}</div>}
        {error && <div role="alert" className="banner banner-error">{error}</div>}

        <footer className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" disabled={busy} onClick={onClose}>
            Close
          </button>
        </footer>
      </div>
    </dialog>
  );
};
