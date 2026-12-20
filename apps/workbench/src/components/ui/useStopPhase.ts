/**
 * Double-click guard for Stop buttons that swap into Send / Start when a run finishes.
 * Adapted from MIT-licensed pingdotgg/t3code (`apps/web/src/components/chat/ComposerPrimaryActions.tsx`).
 *
 * - Clicking Stop transitions to `'pending'` (disables repeat stop clicks for up to 10s).
 * - When `canInterrupt` turns false after a clicked stop, transitions to `'landed'` for 500ms
 *   so an accidental double-click on Stop never immediately fires Send or Start Auto Mode.
 */
import { useCallback, useEffect, useState } from 'react';

export const STOP_PENDING_MAX_MS = 10_000;
export const STOP_LANDED_CLICK_GUARD_MS = 500;

export type StopPhase = 'pending' | 'timedOut' | 'landed' | null;

export interface UseStopPhaseOptions {
  /** Identity key of the active turn/run so a new run resets prior stop state. */
  runKey: string | null;
  /** Whether an interruptible turn/loop is currently active. */
  canInterrupt: boolean;
  /** Whether the user is allowed to operate on this scope right now. */
  canOperate?: boolean;
  /** Callback that issues the cancellation/stop request. */
  onInterrupt: () => void | Promise<void>;
  pendingTimeoutMs?: number;
  landedGuardMs?: number;
}

export interface UseStopPhaseResult {
  stopPhase: StopPhase;
  /** True while a stop request is awaiting acknowledgement. */
  isStopPending: boolean;
  /** True during the brief post-stop guard window where swapped-in primary actions stay disabled. */
  isLandedGuarded: boolean;
  requestStop: (clicked?: boolean) => void;
}

export function useStopPhase({
  runKey,
  canInterrupt,
  canOperate = true,
  onInterrupt,
  pendingTimeoutMs = STOP_PENDING_MAX_MS,
  landedGuardMs = STOP_LANDED_CLICK_GUARD_MS,
}: UseStopPhaseOptions): UseStopPhaseResult {
  const [stopPhase, setStopPhase] = useState<StopPhase>(null);
  const [stopClicked, setStopClicked] = useState(false);
  const [trackedRunKey, setTrackedRunKey] = useState<string | null>(runKey);

  if (runKey !== null && trackedRunKey !== runKey) {
    setTrackedRunKey(runKey);
    setStopPhase(null);
  } else if (canOperate) {
    if ((stopPhase === 'pending' || stopPhase === 'timedOut') && !canInterrupt) {
      setStopPhase(stopClicked ? 'landed' : null);
    } else if (stopPhase === 'landed' && canInterrupt) {
      setStopPhase(null);
    }
  }

  useEffect(() => {
    if (stopPhase === 'pending') {
      const timer = setTimeout(() => setStopPhase('timedOut'), pendingTimeoutMs);
      return () => clearTimeout(timer);
    }
    if (stopPhase === 'landed') {
      const timer = setTimeout(() => setStopPhase(null), landedGuardMs);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [stopPhase, pendingTimeoutMs, landedGuardMs]);

  const requestStop = useCallback(
    (clicked = true) => {
      if (!canOperate || !canInterrupt || stopPhase === 'pending') return;
      setStopPhase('pending');
      setStopClicked(clicked);
      void onInterrupt();
    },
    [canOperate, canInterrupt, stopPhase, onInterrupt],
  );

  return {
    stopPhase,
    isStopPending: stopPhase === 'pending',
    isLandedGuarded: stopPhase === 'landed',
    requestStop,
  };
}
