import React from 'react';
import { Bell, CheckCircle2, AlertTriangle, X, XCircle } from 'lucide-react';
import type { WorkbenchNotification } from '../../notifications.js';

export interface NotificationToastsProps {
  notifications: WorkbenchNotification[];
  onDismiss: (id: string) => void;
}

export const NotificationToasts: React.FC<NotificationToastsProps> = ({ notifications, onDismiss }) => {
  if (notifications.length === 0) return null;
  const visible = notifications.slice(-3);
  return (
    <div className="toast-stack" aria-live="polite" aria-label="Notifications">
      {visible.map(note => {
        const IconComp =
          note.kind === 'ok'
            ? CheckCircle2
            : note.kind === 'danger'
              ? XCircle
              : note.kind === 'warn'
                ? AlertTriangle
                : Bell;
        return (
          <div key={note.id} className={`toast-item toast-${note.kind}`} role="status">
            <IconComp size={15} className="toast-icon" aria-hidden="true" />
            <div className="toast-copy">
              <strong>{note.title}</strong>
              <small>{note.body}</small>
            </div>
            <button
              type="button"
              className="toast-dismiss"
              aria-label={`Dismiss ${note.title}`}
              onClick={() => onDismiss(note.id)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
