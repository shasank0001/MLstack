import React from 'react';

export interface ConfirmModalProps {
  open: boolean;
  title: string;
  description: string;
  details?: string[];
  codePreview?: string | null;
  confirmLabel: string;
  confirmDisabled?: boolean;
  variant?: 'ok' | 'warn' | 'danger' | 'primary';
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  open,
  title,
  description,
  details,
  codePreview,
  confirmLabel,
  confirmDisabled = false,
  variant = 'primary',
  busy = false,
  onCancel,
  onConfirm,
}) => {
  if (!open) return null;

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="confirm-modal-title">
      <div className="modal-card">
        <h3 id="confirm-modal-title" style={{ marginTop: 0, marginBottom: 8, flexShrink: 0 }}>
          {title}
        </h3>
        <div className="modal-body">
          <p style={{ marginTop: 0, color: '#cbd5e1' }}>{description}</p>
          {details && details.length > 0 && (
            <ul className="muted modal-details">
              {details.map((line, idx) => (
                <li key={idx} className="mono" style={{ fontSize: 12 }}>
                  {line}
                </li>
              ))}
            </ul>
          )}
          {codePreview && (
            <pre className="diff-box" style={{ maxHeight: 220, marginBottom: 14 }}>
              {codePreview}
            </pre>
          )}
        </div>
        <div className="row modal-actions">
          <button type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className={`btn-${variant}`}
            onClick={onConfirm}
            disabled={busy || confirmDisabled}
          >
            {busy ? 'Working...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};
