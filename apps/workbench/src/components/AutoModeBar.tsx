import React from 'react';
import { resolveAutoModeDisplay } from '../state.js';
import type { LiveAutoModeStatus, SlotPoolStatus, StudyReadinessReport, StudySummary } from '../types.js';

export interface AutoModeBarProps {
  study: StudySummary | null;
  readiness: StudyReadinessReport | null;
  slotPool: SlotPoolStatus | null;
  autoMode: LiveAutoModeStatus | null;
  steeringDraft: string;
  onSteeringDraftChange: (note: string) => void;
  busy: boolean;
  agentAvailable: boolean;
  onStartAutoMode: () => Promise<void>;
  onStopAutoMode: () => Promise<void>;
  onPause: () => Promise<void>;
  onSteer: (note: string) => Promise<boolean>;
  onResume: () => Promise<void>;
}

export const AutoModeBar: React.FC<AutoModeBarProps> = ({
  study,
  readiness,
  slotPool,
  autoMode,
  steeringDraft,
  onSteeringDraftChange,
  busy,
  agentAvailable,
  onStartAutoMode,
  onStopAutoMode,
  onPause,
  onSteer,
  onResume,
}) => {
  const handleSteerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const note = steeringDraft.trim();
    if (!note) return;
    await onSteer(note);
  };

  const display = resolveAutoModeDisplay(study, readiness, autoMode);

  return (
    <div className="card">
      <div className="card-header">
        <div className="row">
          <h2 className="card-title">Auto Mode &amp; Slot Pool</h2>
          <span className={`badge ${display.badgeClass}`}>{display.label}</span>
          {autoMode?.queue_reason && <span role="status">{autoMode.queue_reason}</span>}
          {autoMode?.turns_executed ? (
            <span className="badge">turns: {autoMode.turns_executed}</span>
          ) : null}
          {autoMode?.last_stopped_reason && !display.isLoopActive ? (
            <span className="muted">last stop: {autoMode.last_stopped_reason}</span>
          ) : null}
        </div>

        <div className="row">
          {!display.isLoopActive ? (
            <button
              type="button"
              className="btn-ok"
              disabled={busy || !agentAvailable || !display.canStart}
              title={!agentAvailable ? 'Agent unavailable. Check ACP setup or launch with --mock-acp.' : display.canStart ? 'Start single-agent multi-GPU Auto Mode' : 'Study must be approved, active, and ready'}
              onClick={() => void onStartAutoMode()}
            >
              Start Auto Mode
            </button>
          ) : (
            <button
              type="button"
              className="btn-danger"
              disabled={busy || display.isStopping}
              title="Stops the Auto Mode coordinator loop; detached jobs continue running independently"
              onClick={() => void onStopAutoMode()}
            >
              {display.isStopping ? 'Stopping...' : 'Stop Auto Mode'}
            </button>
          )}
          <button
            type="button"
            className="btn-warn"
            disabled={busy || !study || study.status !== 'active'}
            title="Pauses Auto Mode dispatch while leaving detached running jobs unaffected"
            onClick={() => void onPause()}
          >
            Pause
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={busy || !study || study.status !== 'paused'}
            onClick={() => void onResume()}
          >
            Resume
          </button>
        </div>
      </div>

      {slotPool && (
        <div className="row" style={{ marginBottom: 10 }}>
          <span className="badge badge-purple">
            {slotPool.mode.toUpperCase()} Pool: {slotPool.effective_max_concurrent_runs - slotPool.free_slots}/
            {slotPool.effective_max_concurrent_runs} busy
          </span>
          <span className="muted mono" style={{ fontSize: 12 }}>
            free_slots={slotPool.free_slots}
            {slotPool.mode === 'gpu'
              ? ` · gpus=[${slotPool.available_device_ids.join(',')}] · leased=[${slotPool.leased_device_ids.join(',')}] · free=[${slotPool.free_device_ids.join(',')}]`
              : ' · CPU slot mode'}
          </span>
          {slotPool.active_run_ids.length > 0 && (
            <span className="badge badge-accent">detached active runs: {slotPool.active_run_ids.join(', ')}</span>
          )}
        </div>
      )}

      {study && (
        <form onSubmit={e => void handleSteerSubmit(e)} className="row">
          <input
            type="text"
            value={steeringDraft}
            onChange={e => onSteeringDraftChange(e.target.value)}
            placeholder="Pause -> Steer -> Resume: add durable steering note for next agent turn..."
            style={{ flex: 1, minWidth: 240 }}
            disabled={busy}
          />
          <button type="submit" disabled={busy || !steeringDraft.trim()}>
            Save Steering Note
          </button>
        </form>
      )}
    </div>
  );
};
