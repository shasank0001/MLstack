import React, { useEffect } from 'react';
import { DiffView } from './DiffView.js';

export interface ConfirmModalAction {
  label: string;
  variant?: 'ok' | 'warn' | 'danger' | 'primary';
  disabled?: boolean;
  onClick: () => void;
}

export interface ConfirmModalProps {
  open: boolean;
  title: string;
  description: string;
  details?: string[];
  codePreview?: string | null;
  codePreviewKind?: 'diff' | 'plain';
  confirmLabel?: string;
  confirmDisabled?: boolean;
  cancelLabel?: string;
  variant?: 'ok' | 'warn' | 'danger' | 'primary';
  secondaryAction?: ConfirmModalAction;
  busy?: boolean;
  children?: React.ReactNode;
  onCancel: () => void;
  onConfirm?: () => void;
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  open,
  title,
  description,
  details,
  codePreview,
  codePreviewKind = 'diff',
  confirmLabel,
  confirmDisabled = false,
  cancelLabel = 'Cancel',
  variant = 'primary',
  secondaryAction,
  busy = false,
  children,
  onCancel,
  onConfirm,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onCancel]);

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
          {children}
          {codePreview && (
            codePreviewKind === 'plain' ? (
              <pre className="diff-box" style={{ maxHeight: 320, marginBottom: 14 }}>
                {codePreview}
              </pre>
            ) : (
              <div style={{ marginBottom: 14 }}>
                <DiffView patch={codePreview} maxHeight={320} label={`${title} patch`} />
              </div>
            )
          )}
        </div>
        <div className="row modal-actions">
          <button type="button" onClick={onCancel} disabled={busy}>
            {cancelLabel}
          </button>
          {secondaryAction && (
            <button
              type="button"
              className={`btn-${secondaryAction.variant ?? 'danger'}`}
              onClick={secondaryAction.onClick}
              disabled={busy || secondaryAction.disabled}
            >
              {busy ? 'Working...' : secondaryAction.label}
            </button>
          )}
          {confirmLabel && onConfirm && (
            <button
              type="button"
              className={`btn-${variant}`}
              onClick={onConfirm}
              disabled={busy || confirmDisabled}
            >
              {busy ? 'Working...' : confirmLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
