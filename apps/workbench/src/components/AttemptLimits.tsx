import { useState } from 'react';
import type { AutoModeLimits } from '../types.js';

const defaults: AutoModeLimits = { maxTurns: 10, maxTransientRetries: 2, turnTimeoutSec: 120, waitOnPause: true };

function valid(n: number, min: number, max: number) {
  return Number.isInteger(n) && n >= min && n <= max;
}

function draft(limits: AutoModeLimits) {
  return {
    turns: String(limits.maxTurns), retries: String(limits.maxTransientRetries),
    timeout: String(limits.turnTimeoutSec), wait: limits.waitOnPause,
    strategy: limits.searchStrategy === 'none' ? 'none' : 'default',
    stagnation: typeof limits.maxStagnation === 'number' ? String(limits.maxStagnation) : '',
  };
}

// The parent is keyed by project and study. Never inherit an unsaved draft on navigation.
export function useAttemptLimits(saved?: AutoModeLimits | null) {
  const [fields, setFields] = useState(() => draft(saved ?? defaults));
  const rawStag = fields.stagnation.trim();
  const parsedStag = rawStag === '' ? null : Number(rawStag);
  const stagnationInvalid = rawStag !== '' && !valid(parsedStag!, 1, 50);
  const limits: AutoModeLimits = {
    maxTurns: Number(fields.turns), maxTransientRetries: Number(fields.retries),
    turnTimeoutSec: Number(fields.timeout), waitOnPause: fields.wait,
    ...(fields.strategy === 'none' ? { searchStrategy: 'none' as const } : {}),
    ...(typeof parsedStag === 'number' && !stagnationInvalid ? { maxStagnation: parsedStag } : {}),
  };
  const invalid = !valid(limits.maxTurns, 1, 200) || !fields.retries ||
    !valid(limits.maxTransientRetries, 0, 3) || !valid(limits.turnTimeoutSec, 1, 3600) || stagnationInvalid;

  function change(patch: Partial<typeof fields>) {
    setFields(prev => ({ ...prev, ...patch }));
  }
  const base = saved ?? defaults;
  const dirty =
    base.maxTurns !== limits.maxTurns ||
    base.maxTransientRetries !== limits.maxTransientRetries ||
    base.turnTimeoutSec !== limits.turnTimeoutSec ||
    base.waitOnPause !== limits.waitOnPause ||
    (base.searchStrategy ?? 'default') !== (limits.searchStrategy ?? 'default') ||
    (base.maxStagnation ?? null) !== (limits.maxStagnation ?? null);
  return { limits, invalid, fields, change, dirty, saved };
}

export function AttemptLimits({ settings, busy, onSave }: {
  settings: ReturnType<typeof useAttemptLimits>;
  busy: boolean;
  onSave?: (limits: AutoModeLimits | null) => void;
}) {
  const { fields, change, invalid, limits, saved, dirty } = settings;
  return <fieldset className="attempt-limits" disabled={busy}>
    <legend>Next Auto Mode attempt</legend>
    <div className="attempt-fields">
      <label>Turn limit
        <input aria-label="Turn limit" type="number" min={1} max={200} required value={fields.turns}
          onChange={e => change({ turns: e.target.value })} />
      </label>
      <label>Transient retries
        <select aria-label="Transient retries" value={fields.retries} onChange={e => change({ retries: e.target.value })}>
          {[0, 1, 2, 3].map(n => <option value={n} key={n}>{n || 'Off'}</option>)}
        </select>
      </label>
      <label>Timeout per turn (s)
        <input aria-label="Turn timeout in seconds" type="number" min={1} max={3600} required value={fields.timeout}
          onChange={e => change({ timeout: e.target.value })} />
      </label>
      <label>When paused
        <select aria-label="When paused" value={fields.wait ? 'wait' : 'stop'}
          onChange={e => change({ wait: e.target.value === 'wait' })}>
          <option value="wait">Wait for resume</option>
          <option value="stop">Stop coordinator</option>
        </select>
      </label>
      <label>Search guidance
        <select aria-label="Search guidance" value={fields.strategy}
          onChange={e => change({ strategy: e.target.value === 'none' ? 'none' : 'default' })}>
          <option value="default">Branch-aware (default)</option>
          <option value="none">Disabled</option>
        </select>
      </label>
      <label>Stop after stagnation
        <input aria-label="Stop after stagnation" type="number" min={1} max={50} placeholder="Off"
          value={fields.stagnation} onChange={e => change({ stagnation: e.target.value })} />
      </label>
    </div>
    {invalid ? <small role="alert">Use whole numbers: 1–200 turns, 1–3,600 seconds, and optional 1–50 stagnation runs.</small>
      : <small>Retries count toward the turn limit. The approved run and wall time budgets still apply.</small>}
    {onSave && <div className="row">
      <button type="button" className="btn-compact" disabled={invalid || !dirty}
        onClick={() => onSave(limits)}>Save study defaults</button>
      <button type="button" className="btn-compact btn-ghost" disabled={!saved && !dirty && !invalid}
        onClick={() => { change(draft(defaults)); if (saved) onSave(null); }}>Reset defaults</button>
      <small role="status">{dirty || invalid ? 'Unsaved changes' : saved ? 'Saved for this study' : 'Workbench defaults'}</small>
    </div>}
  </fieldset>;
}
