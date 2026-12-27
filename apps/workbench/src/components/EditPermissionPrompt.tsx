import { useEffect, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { PendingChatEditReview } from '../types.js';

interface EditPermissionPromptProps {
  reviews: PendingChatEditReview[];
  onDecide: (review: PendingChatEditReview, decision: 'allow' | 'deny') => Promise<void>;
}

const OP_LABEL: Record<PendingChatEditReview['operation'], string> = {
  edit: 'Edit',
  write: 'Write',
  move: 'Move',
  rename: 'Rename',
  delete: 'Delete',
};

function remainingSeconds(expiresAt: string, now: number): number {
  const ms = Date.parse(expiresAt) - now;
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.ceil(ms / 1000);
}

export function EditPermissionPrompt({ reviews, onDecide }: EditPermissionPromptProps) {
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const active = reviews[0] ?? null;

  useEffect(() => {
    if (!active) return;
    setError(null);
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [active?.review_id]);

  if (!active) return null;
  const secs = remainingSeconds(active.expires_at, now);
  const busy = submittingId === active.review_id;

  async function handle(decision: 'allow' | 'deny') {
    if (!active || busy) return;
    setSubmittingId(active.review_id);
    setError(null);
    try {
      await onDecide(active, decision);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not submit permission decision.');
    } finally {
      setSubmittingId(current => (current === active.review_id ? null : current));
    }
  }

  return (
    <div
      className="edit-permission-prompt"
      role="alertdialog"
      aria-labelledby="edit-perm-title"
      aria-describedby="edit-perm-desc"
      onKeyDown={event => {
        if (event.key === 'Escape' && !busy) {
          event.preventDefault();
          void handle('deny');
        }
      }}
    >
      <div className="edit-permission-head">
        <span className="edit-permission-icon" aria-hidden="true">
          <ShieldAlert size={16} />
        </span>
        <div className="edit-permission-titles">
          <strong id="edit-perm-title">File permission requested</strong>
          <small id="edit-perm-desc">
            {active.mode === 'plan' ? 'Plan mode' : 'Act mode'} · Single-use approval · Host path locks still apply
          </small>
        </div>
        <span className="edit-permission-meta">
          <span className="edit-permission-op">{OP_LABEL[active.operation]}</span>
          {reviews.length > 1 && <span className="edit-permission-queue">+{reviews.length - 1} queued</span>}
          <span className="edit-permission-ttl" aria-live="off">
            {secs > 0 ? `${secs}s` : 'Expiring…'}
          </span>
        </span>
      </div>

      <ul className="edit-permission-paths" aria-label="Target file paths">
        {active.paths.map(path => (
          <li key={path}>
            <code>{path}</code>
          </li>
        ))}
      </ul>

      {error && (
        <div className="edit-permission-error" role="alert">
          {error}
        </div>
      )}

      <div className="edit-permission-actions">
        <button
          type="button"
          className="btn-danger"
          disabled={busy}
          onClick={() => void handle('deny')}
        >
          {busy ? 'Sending…' : 'Deny'}
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={busy || secs === 0}
          onClick={() => void handle('allow')}
        >
          {busy ? 'Sending…' : 'Allow once'}
        </button>
      </div>
    </div>
  );
}
