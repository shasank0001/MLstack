import React, { useState } from 'react';
import type { LiveAutoModeStatus, SlotPoolStatus, StudyReadinessReport, StudySummary } from '../types';

export interface AutoModeBarProps {
  study: StudySummary | null;
  readiness: StudyReadinessReport | null;
  slotPool: SlotPoolStatus | null;
  autoMode: LiveAutoModeStatus | null;
  busy: boolean;
  onStartAutoMode: () => Promise<void>;
  onStopAutoMode: () => Promise<void>;
  onPause: () => Promise<void>;
  onSteer: (note: string) => Promise<void>;
  onResume: () => Promise<void>;
}

export const AutoModeBar: React.FC<AutoModeBarProps> = ({
  study,
  readiness,
  slotPool,
  autoMode,
  busy,
  onStartAutoMode,
  onStopAutoMode,
  onPause,
  onSteer,
  onResume,
}) => {
  const [steeringNote, setSteeringNote] = useState('');

  const handleSteerSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const note = steeringNote.trim();
    if (!note) return;
    await onSteer(note);
    setSteeringNote('');
  };

  const isRunning = Boolean(autoMode?.running);
  const isPaused = study?.status === 'paused';
  const canStart = Boolean(study && readiness?.can_start_auto_mode && !isRunning);

  return (
    <div className="card">
      <div className="card-header">
        <div className="row">
          <h2 className="card-title">Auto Mode &amp; Slot Pool</h2>
          <span className={`badge ${isRunning ? 'badge-ok' : isPaused ? 'badge-warn' : 'badge-accent'}`}>
            {isRunning ? 'Auto Mode Running' : study ? `Study: ${study.status}` : 'Idle'}
          </span>
          {autoMode?.turns_executed ? (
            <span className="badge">turns: {autoMode.turns_executed}</span>
          ) : null}
          {autoMode?.last_stopped_reason && !isRunning ? (
            <span className="muted">last stop: {autoMode.last_stopped_reason}</span>
          ) : null}
        </div>

        <div className="row">
          {!isRunning ? (
            <button
              type="button"
              className="btn-ok"
              disabled={busy || !canStart}
              title={canStart ? 'Start single-agent multi-GPU Auto Mode' : 'Study must be approved and ready'}
              onClick={() => void onStartAutoMode()}
            >
              Start Auto Mode
            </button>
          ) : (
            <button type="button" className="btn-danger" disabled={busy} onClick={() => void onStopAutoMode()}>
              Stop Auto Mode
            </button>
          )}
          <button
            type="button"
            className="btn-warn"
            disabled={busy || !study || study.status !== 'active'}
            onClick={() => void onPause()}
          >
            Pause
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={busy || !study || !isPaused}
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
            <span className="badge badge-accent">active runs: {slotPool.active_run_ids.join(', ')}</span>
          )}
        </div>
      )}

      {study && (
        <form onSubmit={e => void handleSteerSubmit(e)} className="row">
          <input
            type="text"
            value={steeringNote}
            onChange={e => setSteeringNote(e.target.value)}
            placeholder="Pause -> Steer -> Resume: add durable steering note for next agent turn..."
            style={{ flex: 1, minWidth: 240 }}
            disabled={busy}
          />
          <button type="submit" disabled={busy || !steeringNote.trim()}>
            Save Steering Note
          </button>
        </form>
      )}
    </div>
  );
};
