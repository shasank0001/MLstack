export function limit(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw Object.assign(new Error(`${name} must be an integer from ${min} to ${max}`), { statusCode: 400 });
  }
  return value;
}

export type AutoModeSearchStrategy = 'default' | 'none';

export function parseSearchStrategy(value: unknown): AutoModeSearchStrategy | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === 'default' || value === 'none') return value;
  throw Object.assign(new Error('searchStrategy must be "default" or "none"'), { statusCode: 400 });
}

export function parseMaxStagnation(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return limit(value, 'maxStagnation', 1, 50);
}

export interface AutoModeLimits {
  maxTurns: number;
  maxTransientRetries: number;
  turnTimeoutSec: number;
  waitOnPause: boolean;
  searchStrategy?: AutoModeSearchStrategy;
  maxStagnation?: number | null;
}

export function parseStudyLimits(raw: unknown): AutoModeLimits {
  const input = raw as Partial<AutoModeLimits> | null;
  const maxTurns = limit(input?.maxTurns, 'maxTurns', 1, 200);
  const maxTransientRetries = limit(input?.maxTransientRetries, 'maxTransientRetries', 0, 3);
  const turnTimeoutSec = limit(input?.turnTimeoutSec, 'turnTimeoutSec', 1, 3600);
  const searchStrategy = parseSearchStrategy(input?.searchStrategy);
  const maxStagnation = parseMaxStagnation(input?.maxStagnation);
  if (!maxTurns || maxTransientRetries === undefined || !turnTimeoutSec || typeof input?.waitOnPause !== 'boolean') {
    throw Object.assign(new Error('Expected all Auto Mode limits.'), { statusCode: 400 });
  }
  return {
    maxTurns,
    maxTransientRetries,
    turnTimeoutSec,
    waitOnPause: input.waitOnPause,
    ...(searchStrategy === 'none' ? { searchStrategy: 'none' as const } : {}),
    ...(typeof maxStagnation === 'number' ? { maxStagnation } : {}),
  };
}
