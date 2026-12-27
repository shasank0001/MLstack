import { useState } from 'react';
import type { AutoModeLimits } from '../types.js';

const defaults: AutoModeLimits = { maxTurns: 10, maxTransientRetries: 2, turnTimeoutSec: 120, waitOnPause: true };

function valid(n: number, min: number, max: number) {
  return Number.isInteger(n) && n >= min && n <= max;
}

function load(key: string): AutoModeLimits {
  try {
    const data = JSON.parse(window.localStorage.getItem(key) ?? 'null');
    if (data && valid(data.maxTurns, 1, 200) && valid(data.maxTransientRetries, 0, 3) &&
        valid(data.turnTimeoutSec, 1, 3600) && typeof data.waitOnPause === 'boolean') {
      return data;
    }
  } catch { /* Storage can be disabled. Starting with explicit limits still works. */ }
  return defaults;
}

function draft(limits: AutoModeLimits) {
  return {
    turns: String(limits.maxTurns), retries: String(limits.maxTransientRetries),
    timeout: String(limits.turnTimeoutSec), wait: limits.waitOnPause,
  };
}

// The parent is keyed by project and study. Never inherit an unsaved draft on navigation.
export function useAttemptLimits(project: string | null, study?: string) {
  const key = 'mlstack.auto.limits.v1.' + JSON.stringify([project, study]);
  const [fields, setFields] = useState(() => draft(load(key)));
  const [message, setMessage] = useState('');
  const limits: AutoModeLimits = {
    maxTurns: Number(fields.turns), maxTransientRetries: Number(fields.retries),
    turnTimeoutSec: Number(fields.timeout), waitOnPause: fields.wait,
  };
  const invalid = !valid(limits.maxTurns, 1, 200) || !fields.retries ||
    !valid(limits.maxTransientRetries, 0, 3) || !valid(limits.turnTimeoutSec, 1, 3600);

  function change(patch: Partial<typeof fields>) {
    setFields(prev => ({ ...prev, ...patch }));
    setMessage('');
  }
  function persist(reset: boolean) {
    if (reset) change(draft(defaults));
    try {
      if (reset) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, JSON.stringify(limits));
      setMessage(reset ? 'Study defaults reset.' : 'Saved for this study on this device.');
    } catch {
      setMessage('Local storage unavailable. These limits apply to this start only.');
    }
  }

  return { limits, invalid, fields, change, persist, message };
}

export function AttemptLimits({ settings, busy }: { settings: ReturnType<typeof useAttemptLimits>; busy: boolean }) {
  const { fields, change, persist, invalid, message } = settings;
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
    </div>
    {invalid ? <small role="alert">Use whole numbers from 1 to 200 turns and 1 to 3,600 seconds.</small>
      : <small>Retries count toward the turn limit. The approved run and wall time budgets still apply.</small>}
    <div className="row">
      <button type="button" className="btn-compact" disabled={invalid} onClick={() => persist(false)}>Save study defaults</button>
      <button type="button" className="btn-compact btn-ghost" onClick={() => persist(true)}>Reset defaults</button>
      {message && <small role="status">{message}</small>}
    </div>
  </fieldset>;
}
