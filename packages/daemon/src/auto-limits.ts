export function limit(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw Object.assign(new Error(`${name} must be an integer from ${min} to ${max}`), { statusCode: 400 });
  }
  return value;
}

export interface AutoModeLimits {
  maxTurns: number;
  maxTransientRetries: number;
  turnTimeoutSec: number;
  waitOnPause: boolean;
}

export function parseStudyLimits(raw: unknown): AutoModeLimits {
  const input = raw as Partial<AutoModeLimits> | null;
  const maxTurns = limit(input?.maxTurns, 'maxTurns', 1, 200);
  const maxTransientRetries = limit(input?.maxTransientRetries, 'maxTransientRetries', 0, 3);
  const turnTimeoutSec = limit(input?.turnTimeoutSec, 'turnTimeoutSec', 1, 3600);
  if (!maxTurns || maxTransientRetries === undefined || !turnTimeoutSec || typeof input?.waitOnPause !== 'boolean') {
    throw Object.assign(new Error('Expected all Auto Mode limits.'), { statusCode: 400 });
  }
  return { maxTurns, maxTransientRetries, turnTimeoutSec, waitOnPause: input.waitOnPause };
}
