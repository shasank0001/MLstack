import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, FileCheck2, MessageSquare, SlidersHorizontal } from 'lucide-react';
import { studyDestination } from './adaptive.js';
import type { LiveAutoModeStatus, RunListItem } from './types.js';

export type Destination = 'Chat' | 'Runs' | 'Charts' | 'Review' | 'Automation';

function readFollowPreference(key: string): boolean {
  try { return sessionStorage.getItem(key) !== 'off'; } catch { return true; }
}

function isEditingElement(element: Element | null): boolean {
  if (!element) return false;
  if (element.matches('input[type="checkbox"]') && element.closest('.adaptive-navigation')) {
    return false;
  }
  if (element.matches('textarea, input, select, [role="textbox"], [role="searchbox"], [role="combobox"]')) {
    return true;
  }
  if ((element as HTMLElement).isContentEditable) return true;
  const editable = element.closest('[contenteditable]');
  if (!editable) return false;
  const value = (editable.getAttribute('contenteditable') ?? '').toLowerCase();
  return value === '' || value === 'true' || value === 'plaintext-only';
}

function hasBlockingOverlay(): boolean {
  if (document.querySelector('.attachment-strip')) return true;
  for (const el of document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open], [aria-modal="true"]')) {
    if (!el.closest('[hidden], [aria-hidden="true"]')) return true;
  }
  return false;
}

export function useAdaptiveNavigation(options: {
  enabled: boolean;
  studyId: string | null;
  projectId: string;
  hasThread: boolean;
  snapshot: RunListItem[] | null;
  occupied: boolean;
  auto?: LiveAutoModeStatus | null;
}) {
  const { enabled, studyId, projectId, hasThread, snapshot, occupied, auto } = options;
  const preference = JSON.stringify(['mlstack.follow', projectId, studyId]);
  const defaultPage: Destination = hasThread ? 'Chat' : 'Runs';
  const activeScope = enabled && studyId ? preference : '';

  const [navState, setNavState] = useState<{
    scope: string;
    page: Destination;
    pending: Destination | null;
  }>(() => ({ scope: activeScope, page: defaultPage, pending: null }));
  if (navState.scope !== activeScope) {
    setNavState({ scope: activeScope, page: defaultPage, pending: null });
  } else if (!hasThread && navState.page === 'Chat') {
    setNavState({ scope: activeScope, page: 'Runs', pending: navState.pending });
  }

  const [followState, setFollowState] = useState(() => ({
    scope: preference,
    value: readFollowPreference(preference),
  }));
  if (followState.scope !== preference) {
    setFollowState({ scope: preference, value: readFollowPreference(preference) });
  }

  const page: Destination = navState.scope === activeScope
    ? (!hasThread && navState.page === 'Chat' ? 'Runs' : navState.page)
    : defaultPage;
  const pending: Destination | null = navState.scope === activeScope ? navState.pending : null;
  const follow = followState.scope === preference
    ? followState.value
    : readFollowPreference(preference);

  const previous = useRef<{
    scope: string;
    runs: RunListItem[] | null;
    auto?: LiveAutoModeStatus | null;
  } | null>(null);

  const open = useCallback((destination: Destination) => {
    setNavState({
      scope: activeScope,
      page: !hasThread && destination === 'Chat' ? 'Runs' : destination,
      pending: null,
    });
  }, [activeScope, hasThread]);

  useEffect(() => {
    if (!activeScope || !studyId) {
      previous.current = null;
      return;
    }
    const prior = previous.current?.scope === activeScope ? previous.current : null;
    if (!prior) {
      previous.current = null;
    }
    const studyAuto = auto?.study_id === studyId ? auto : null;
    if (studyAuto?.loop_active && (pending === 'Review' || pending === 'Automation')) {
      setNavState((prev) =>
        prev.scope === activeScope && (prev.pending === 'Review' || prev.pending === 'Automation')
          ? { ...prev, pending: null }
          : prev,
      );
    }
    // Remember a live coordinator even if its first run list is still in flight.
    if (studyAuto?.loop_active) {
      previous.current = { scope: activeScope, runs: prior?.runs ?? null, auto: studyAuto };
    }
    if (!snapshot || (prior?.runs === snapshot && prior?.auto === studyAuto)) return;
    const next = studyDestination(prior?.runs ?? null, snapshot, studyId, prior?.auto, studyAuto);
    previous.current = { scope: activeScope, runs: snapshot, auto: studyAuto };
    if (!next) return;
    if (next === page) {
      setNavState((prev) =>
        prev.scope === activeScope && prev.pending !== null
          ? { ...prev, pending: null }
          : prev,
      );
      return;
    }
    const editing = isEditingElement(document.activeElement);
    const modal = hasBlockingOverlay();
    const scrolled = Boolean(document.querySelector('.adaptive-content')?.scrollTop);
    if (!follow || occupied || editing || modal || document.hidden ||
        document.visibilityState === 'hidden' || (page !== 'Chat' && page !== 'Runs') || scrolled) {
      setNavState((prev) =>
        prev.scope === activeScope ? { ...prev, pending: next } : prev,
      );
    } else {
      open(next);
    }
  }, [activeScope, studyId, snapshot, occupied, page, follow, open, auto, pending]);

  const toggleFollow = useCallback(() => {
    const next = !follow;
    setFollowState({ scope: preference, value: next });
    try { sessionStorage.setItem(preference, next ? 'on' : 'off'); } catch { /* session only */ }
  }, [follow, preference]);

  return { page, pending, open, follow, toggleFollow };
}

export function AdaptiveNavigation({ navigation, onChat, status }: {
  navigation: ReturnType<typeof useAdaptiveNavigation>;
  onChat?: () => void;
  status: string;
}) {
  const { page, open, pending, follow, toggleFollow } = navigation;
  const monitor = page === 'Runs' || page === 'Charts';
  return (
    <div className="adaptive-navigation">
      <nav aria-label="Study workspace">
        {onChat && <button type="button" aria-pressed={page === 'Chat'} onClick={onChat}><MessageSquare />Chat</button>}
        <button type="button" aria-pressed={monitor} onClick={() => open('Runs')}><Activity />Monitor</button>
        <button type="button" aria-pressed={page === 'Review'} onClick={() => open('Review')}><FileCheck2 />Review</button>
        <button type="button" aria-pressed={page === 'Automation'} onClick={() => open('Automation')}><SlidersHorizontal />Auto Mode</button>
      </nav>
      <div className="adaptive-status">
        {status && <small role="status">{status}</small>}
        {pending && <button type="button" onClick={() => open(pending)}>Open {pending === 'Runs' ? 'Monitor' : pending === 'Automation' ? 'Auto Mode' : 'Review'}</button>}
        <label><input type="checkbox" checked={follow} onChange={toggleFollow}/>Follow run</label>
      </div>
      {monitor && <nav className="adaptive-sub" aria-label="Monitor views">
        <button type="button" aria-pressed={page === 'Runs'} onClick={() => open('Runs')}>Runs &amp; comparison</button>
        <button type="button" aria-pressed={page === 'Charts'} onClick={() => open('Charts')}>Charts &amp; lineage</button>
      </nav>}
    </div>
  );
}
