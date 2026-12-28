import { createHash } from 'node:crypto';
import type { StudyAttempt } from '@mlstack/autonomy';
import { limit, parseMaxStagnation, parseSearchStrategy, type AutoModeSearchStrategy } from './auto-limits.js';
import { conflict, type History } from './history.js';

interface Settings {
  provider: string;
  model: string | null;
  effort: string | null;
  turn_timeout_sec: number;
  wait_on_pause: boolean;
  search_strategy: AutoModeSearchStrategy;
  max_stagnation: number | null;
}

interface Binding extends Settings {
  turn_limit?: number;
  retry_limit?: number;
  checkpoint?: string;
}

// Check only the versioned attempt fields, in a stable order. Keep this in the
// private registry so an earlier copy of the project can't restore spent turns.
export function attemptCheckpoint(a: Readonly<StudyAttempt>): string {
  return createHash('sha256').update(JSON.stringify([
    a.version, a.study_id, a.attempt_id, a.transition_id, a.grant_id, a.protocol_epoch,
    a.provider, a.model, a.effort, a.phase, a.turn_limit, a.turns_started, a.retry_limit,
    a.retry_count, a.event_cursor, a.stop_reason, a.updated_at,
  ])).digest('hex');
}

export function saveBinding(db: History['db'], projectId: string, a: Readonly<StudyAttempt>, settings: Settings) {
  const { provider, model, effort, turn_timeout_sec, wait_on_pause, search_strategy, max_stagnation } = settings;
  const snapshot = {
    turn_limit: a.turn_limit, retry_limit: a.retry_limit, turn_timeout_sec, wait_on_pause,
    search_strategy, max_stagnation,
    checkpoint: attemptCheckpoint(a),
  };
  db.prepare(`INSERT OR REPLACE INTO study_recovery_config
    (project_id, study_id, attempt_id, provider, model, effort, limits_v1) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(projectId, a.study_id, a.attempt_id, provider, model, effort, JSON.stringify(snapshot));
}

export function readBinding(db: History['db'], projectId: string, studyId: string, attemptId: string): Binding {
  const row = db.prepare(
    'SELECT provider, model, effort, limits_v1 FROM study_recovery_config WHERE project_id=? AND study_id=? AND attempt_id=?',
  ).get(projectId, studyId, attemptId) as Pick<Settings, 'provider' | 'model' | 'effort'> & { limits_v1: string | null } | undefined;
  if (!row) conflict('Missing private recovery binding for this attempt');
  const { limits_v1, ...identity } = row;
  // Pre-limits daemons waited on pause and allowed 120 seconds per turn on recovery.
  if (limits_v1 === null) {
    return { ...identity, turn_timeout_sec: 120, wait_on_pause: true, search_strategy: 'default', max_stagnation: null };
  }
  try {
    const raw = JSON.parse(limits_v1) as Record<string, unknown>;
    const turn_limit = limit(raw.turn_limit, 'turn_limit', 1, 200);
    const retry_limit = limit(raw.retry_limit, 'retry_limit', 0, 3);
    const turn_timeout_sec = limit(raw.turn_timeout_sec, 'turn_timeout_sec', 1, 3600);
    const search_strategy = parseSearchStrategy(raw.search_strategy) ?? 'default';
    const max_stagnation = parseMaxStagnation(raw.max_stagnation) ?? null;
    if (turn_limit && retry_limit !== undefined && turn_timeout_sec && typeof raw.wait_on_pause === 'boolean' &&
        (raw.checkpoint === undefined || (typeof raw.checkpoint === 'string' && /^[a-f0-9]{64}$/.test(raw.checkpoint)))) {
      return {
        ...identity, turn_limit, retry_limit, turn_timeout_sec, wait_on_pause: raw.wait_on_pause,
        search_strategy, max_stagnation, checkpoint: raw.checkpoint,
      };
    }
  } catch { /* Invalid private state must never be interpreted as default settings. */ }
  conflict('Invalid private Auto Mode recovery settings');
}

export function verifyBinding(a: Readonly<StudyAttempt>, binding: Binding): void {
  if (binding.model !== a.model || binding.effort !== a.effort ||
      (binding.turn_limit !== undefined && binding.turn_limit !== a.turn_limit) ||
      (binding.retry_limit !== undefined && binding.retry_limit !== a.retry_limit) ||
      (binding.checkpoint !== undefined && binding.checkpoint !== attemptCheckpoint(a))) {
    conflict('Saved attempt no longer matches private progress. Review the study before starting another attempt.');
  }
}
