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
    <div className="empty-copy">
      <strong>{title}</strong>
      {description && <p className="muted" style={{ margin: '2px 0 0' }}>{description}</p>}
    </div>
    {action && <div className="empty-actions">{action}</div>}
  </div>
);

/**
 * Composable empty-state primitives adapted from MIT-licensed pingdotgg/t3code
 * (`PageEmptyState.tsx` and `ui/empty.tsx`).
 */
export const Empty: React.FC<{
  className?: string;
  children: React.ReactNode;
}> = ({ className = '', children }) => (
  <div className={`empty-box${className ? ` ${className}` : ''}`}>{children}</div>
);

export const EmptyMedia: React.FC<{
  variant?: 'icon' | 'stacked';
  children: React.ReactNode;
}> = ({ variant = 'icon', children }) => (
  <div className={`empty-media${variant === 'stacked' ? ' empty-media-stacked' : ''}`} aria-hidden="true">
    {variant === 'stacked' && (
      <>
        <span className="empty-media-layer empty-media-layer-back" />
        <span className="empty-media-layer empty-media-layer-mid" />
      </>
    )}
    <span className="empty-media-front">{children}</span>
  </div>
);

export const PageEmptyState: React.FC<{
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  children?: React.ReactNode;
}> = ({ icon, title, description, action, children }) => (
  <Empty className="page-empty-state">
    <EmptyMedia variant="stacked">{icon ?? <Inbox size={18} />}</EmptyMedia>
    <div className="page-empty-header">
      <strong>{title}</strong>
      {description && <p className="muted">{description}</p>}
    </div>
    {action && <div className="page-empty-primary-action">{action}</div>}
    {children}
  </Empty>
);

export const PageEmptyTiles: React.FC<{
  label?: string;
  children: React.ReactNode;
}> = ({ label, children }) => (
  <div className="page-empty-tiles" role="list" aria-label={label}>
    {children}
  </div>
);

export const PageEmptyTile: React.FC<{
  title: string;
  description?: string;
  badge?: React.ReactNode;
  actionLabel: string;
  actionVariant?: 'primary' | 'ghost';
  disabled?: boolean;
  onAction: () => void;
}> = ({
  title,
  description,
  badge,
  actionLabel,
  actionVariant = 'ghost',
  disabled = false,
  onAction,
}) => (
  <div className="page-empty-tile" role="listitem">
    <div className="page-empty-tile-head">
      <strong>{title}</strong>
      {badge && <span className="page-empty-tile-badge">{badge}</span>}
    </div>
    {description && <p className="muted page-empty-tile-desc">{description}</p>}
    <div className="page-empty-tile-footer">
      <button
        type="button"
        className={actionVariant === 'primary' ? 'btn-primary btn-compact' : 'btn-ghost btn-compact'}
        disabled={disabled}
        onClick={onAction}
      >
        {actionLabel}
      </button>
    </div>
  </div>
);
