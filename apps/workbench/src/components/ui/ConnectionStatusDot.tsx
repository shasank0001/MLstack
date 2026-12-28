import { RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  resolveDisplayPhase,
  type ConnectionPhase,
  type ConnectionState,
} from '../../connection.js';

export interface ConnectionStatusDotProps {
  state: ConnectionState;
  onReconnectNow?: () => void;
  /** Optional suffix label when connected (e.g. 'Saved', 'Unsaved', 'Archived', 'Live'). */
  connectedLabel?: string;
}

function phaseLabel(phase: ConnectionPhase, retryInSec: number | null, connectedLabel: string): string {
  switch (phase) {
    case 'connected':
      return connectedLabel;
    case 'connecting':
      return 'Connecting…';
    case 'reconnecting':
      return retryInSec !== null && retryInSec > 0
        ? `Reconnecting… (${retryInSec}s)`
        : 'Reconnecting…';
    case 'error':
      return retryInSec !== null && retryInSec > 0
        ? `Disconnected (retry in ${retryInSec}s)`
        : 'Disconnected';
    case 'idle':
      return 'Idle';
  }
}

export function ConnectionStatusDot({
  state,
  onReconnectNow,
  connectedLabel = 'Live',
}: ConnectionStatusDotProps) {
  const [now, setNow] = useState(() => Date.now());

  const needsTick = state.phase !== 'connected' && state.phase !== 'idle';
  useEffect(() => {
    if (!needsTick) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [needsTick, state.retryAt, state.disconnectedSince]);

  const displayPhase = resolveDisplayPhase(state, now);
  const retryInSec =
    state.retryAt !== null ? Math.max(0, Math.ceil((state.retryAt - now) / 1_000)) : null;
  const label = phaseLabel(displayPhase, retryInSec, connectedLabel);
  const showReconnectButton =
    Boolean(onReconnectNow) && (displayPhase === 'reconnecting' || displayPhase === 'error');

  const tooltipParts = [label];
  if (state.lastError && displayPhase !== 'connected') {
    tooltipParts.push(state.lastError);
  }
  if (state.lastSequence > 0) {
    tooltipParts.push(`seq #${state.lastSequence}`);
  }

  return (
    <span className="conn-status" data-phase={displayPhase} title={tooltipParts.join(' · ')}>
      <span
        className={`conn-dot conn-dot-${displayPhase}`}
        aria-hidden="true"
      />
      <small className="conn-label">{label}</small>
      {showReconnectButton && (
        <button
          type="button"
          className="btn-ghost btn-compact conn-reconnect-btn"
          aria-label="Reconnect now" title="Reconnect now"
          onClick={onReconnectNow}
        >
          <RefreshCw size={14} aria-hidden="true"/><span>Reconnect now</span>
        </button>
      )}
    </span>
  );
}
