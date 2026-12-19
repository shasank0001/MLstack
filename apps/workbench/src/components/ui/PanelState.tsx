import React from 'react';
import { Inbox, Loader2 } from 'lucide-react';

export const LoadingState: React.FC<{ label?: string }> = ({ label = 'Loading…' }) => (
  <div className="panel-state" role="status">
    <Loader2 size={15} className="spin" aria-hidden="true" />
    <span>{label}</span>
  </div>
);

export const EmptyState: React.FC<{
  title: string;
  description?: string;
  action?: React.ReactNode;
}> = ({ title, description, action }) => (
  <div className="panel-state panel-state-empty">
    <Inbox size={18} aria-hidden="true" />
    <div>
      <strong>{title}</strong>
      {description && <p className="muted" style={{ margin: '2px 0 0' }}>{description}</p>}
    </div>
    {action}
  </div>
);
