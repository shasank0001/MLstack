import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, FileCheck2, MessageSquare, SlidersHorizontal } from 'lucide-react';
import { runDestination } from './adaptive.js';
import type { RunListItem } from './types.js';

export type Destination = 'Chat' | 'Runs' | 'Charts' | 'Review' | 'Automation';

export function useAdaptiveNavigation(options: {
  enabled: boolean;
  studyId: string | null;
  projectId: string;
  hasThread: boolean;
  snapshot: RunListItem[] | null;
  occupied: boolean;
}) {
  const { enabled, studyId, projectId, hasThread, snapshot, occupied } = options;
  const [page, setPage] = useState<Destination>(hasThread ? 'Chat' : 'Runs');
  const [pending, setPending] = useState<Destination | null>(null);
  const preference = JSON.stringify(['mlstack.follow', projectId, studyId]);
  const [follow, setFollow] = useState(() => {
    try { return sessionStorage.getItem(preference) !== 'off'; } catch { return true; }
  });
  const previous = useRef<RunListItem[] | null>(null);
  const open = useCallback((destination: Destination) => {
    setPending(null);
    setPage(destination);
  }, []);
  useEffect(() => {
    if (!enabled || !studyId) {
      previous.current = null;
      setPending(null);
      return;
    }
    if (!snapshot || previous.current === snapshot) return;
    const next = runDestination(previous.current, snapshot, studyId);
    previous.current = snapshot;
    if (!next) return;
    if (next === page) {
      setPending(null);
      return;
    }
    const editing = document.activeElement?.matches('textarea, input, select, [contenteditable=true]');
    const modal = document.querySelector('[role="dialog"], dialog[open], [aria-modal=true], .attachment-strip');
    if (!follow || occupied || editing || modal || document.hidden ||
        (page !== 'Chat' && page !== 'Runs') || document.querySelector('.adaptive-content')?.scrollTop) {
      setPending(next);
    } else open(next);
  }, [enabled, studyId, snapshot, occupied, page, follow, open]);

  function toggleFollow() {
    setFollow(!follow);
    try { sessionStorage.setItem(preference, follow ? 'off' : 'on'); } catch { /* session only */ }
  }
  return { page, pending, open, follow, toggleFollow };
}

export function AdaptiveNavigation({ navigation, onChat, status }: {
  navigation: ReturnType<typeof useAdaptiveNavigation>;
  onChat: () => void;
  status: string;
}) {
  const { page, open, pending, follow, toggleFollow } = navigation;
  const monitor = page === 'Runs' || page === 'Charts';
  return (
    <div className="adaptive-navigation">
      <nav aria-label="Study workspace">
        <button aria-pressed={page === 'Chat'} onClick={onChat}><MessageSquare />Chat</button>
        <button aria-pressed={monitor} onClick={() => open('Runs')}><Activity />Monitor</button>
        <button aria-pressed={page === 'Review'} onClick={() => open('Review')}><FileCheck2 />Review</button>
        <button aria-pressed={page === 'Automation'} onClick={() => open('Automation')}><SlidersHorizontal />Auto Mode</button>
      </nav>
      <div className="adaptive-status">
        <small role="status">{status}</small>
        {pending && <button onClick={() => open(pending)}>Open {pending === 'Runs' ? 'Monitor' : 'Review'}</button>}
        <label><input type="checkbox" checked={follow} onChange={toggleFollow}/>Follow run</label>
      </div>
      {monitor && <nav className="adaptive-sub" aria-label="Monitor views">
        <button aria-pressed={page === 'Runs'} onClick={() => open('Runs')}>Runs &amp; comparison</button>
        <button aria-pressed={page === 'Charts'} onClick={() => open('Charts')}>Charts &amp; lineage</button>
      </nav>}
    </div>
  );
}
