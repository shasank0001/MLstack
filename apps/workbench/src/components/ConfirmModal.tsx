import React, { useEffect, useId, useRef, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { reviewIssue, type ApprovalReview } from '../approval-review.js';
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
  review?: ApprovalReview;
  confirmLabel?: string;
  confirmDisabled?: boolean;
  cancelLabel?: string;
  variant?: 'ok' | 'warn' | 'danger' | 'primary';
  secondaryAction?: ConfirmModalAction;
  busy?: boolean;
  theme?: 'dark' | 'light';
  container?: HTMLElement | null;
  children?: React.ReactNode;
  onCancel: () => void;
  onConfirm?: () => void;
}

function resolveModalPortalContainer(explicit?: HTMLElement | null): HTMLElement | undefined {
  if (explicit) return explicit;
  if (typeof document === 'undefined') return undefined;
  return (
    document.querySelector<HTMLElement>('.version-a') ??
    document.querySelector<HTMLElement>('main') ??
    undefined
  );
}

export const ConfirmModal: React.FC<ConfirmModalProps> = ({
  open,
  title,
  description,
  details,
  codePreview,
  codePreviewKind = 'diff',
  review,
  confirmLabel,
  confirmDisabled = false,
  cancelLabel = 'Cancel',
  variant = 'primary',
  secondaryAction,
  busy = false,
  theme,
  container,
  children,
  onCancel,
  onConfirm,
}) => {
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  const [, refresh] = useState(0);
  const expiresAt = open && review ? Date.parse(review.prepared.expires_at) : NaN;
  useEffect(() => {
    if (!Number.isFinite(expiresAt)) return;
    const delay = expiresAt - Date.now();
    if (delay <= 0) { refresh(n => n + 1); return; }
    const timer = setTimeout(() => refresh(n => n + 1), delay + 1);
    return () => clearTimeout(timer);
  }, [expiresAt]);

  if (!open) return null;
  const issue = review && reviewIssue(review);
  function decide(action: () => void) {
    // Recheck at click time even when a background tab throttled the timer.
    if (review && reviewIssue(review)) { refresh(n => n + 1); return; }
    if (!busy) action();
  }

  const bodyAndActions = (
    <>
      <div className="modal-body">
        <p className="modal-description" style={{ marginTop: 0 }}>
          {description}
        </p>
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
              <DiffView patch={codePreview} maxHeight={320} theme={theme} label={`${title} patch`} />
            </div>
          )
        )}
      </div>
      {review && (issue
        ? <div role="alert" className="banner banner-warn">{issue} Close and reopen to review the latest details.</div>
        : <small className="muted">Review expires at {new Date(expiresAt).toLocaleTimeString()} local time.</small>)}
      <div className="row modal-actions">
        <button ref={cancelRef} type="button" onClick={onCancel} disabled={busy}>
          {cancelLabel}
        </button>
        {secondaryAction && (
          <button
            type="button"
            className={`btn-${secondaryAction.variant ?? 'danger'}`}
            onClick={() => decide(secondaryAction.onClick)}
            disabled={busy || Boolean(issue) || secondaryAction.disabled}
          >
            {busy ? 'Working...' : secondaryAction.label}
          </button>
        )}
        {confirmLabel && onConfirm && (
          <button
            type="button"
            className={`btn-${variant}`}
            onClick={() => decide(onConfirm)}
            disabled={busy || Boolean(issue) || confirmDisabled}
          >
            {busy ? 'Working...' : confirmLabel}
          </button>
        )}
      </div>
    </>
  );

  // SSR / static-markup fallback (React portals do not render in renderToStaticMarkup).
  if (typeof document === 'undefined') {
    return (
      <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="modal-card">
          <h3 id={titleId} style={{ marginTop: 0, marginBottom: 8, flexShrink: 0 }}>
            {title}
          </h3>
          {bodyAndActions}
        </div>
      </div>
    );
  }

  return (
    <Dialog.Root
      open={open}
      modal
      disablePointerDismissal={busy}
      onOpenChange={nextOpen => {
        if (!nextOpen && !busy) {
          onCancel();
        }
      }}
    >
      <Dialog.Portal container={resolveModalPortalContainer(container)}>
        <Dialog.Backdrop className="modal-scrim" />
        <Dialog.Viewport className="modal-backdrop">
          <Dialog.Popup
            className="modal-card"
            initialFocus={cancelRef}
            onKeyDown={event => {
              if (event.key === 'Escape' && busy) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
          >
            <Dialog.Title
              render={<h3 id={titleId} style={{ marginTop: 0, marginBottom: 8, flexShrink: 0 }} />}
            >
              {title}
            </Dialog.Title>
            <Dialog.Description className="sr-only">{description}</Dialog.Description>
            {bodyAndActions}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
