import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface WindowBoundsRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PersistedWindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized: boolean;
  liveLayout?: 'adaptive' | 'classic';
  mockLayout?: 'adaptive' | 'classic';
}

export function layoutPreferences({ liveLayout, mockLayout }: Partial<PersistedWindowState>) {
  return {
    ...(liveLayout === 'adaptive' || liveLayout === 'classic' ? { liveLayout } : {}),
    ...(mockLayout === 'adaptive' || mockLayout === 'classic' ? { mockLayout } : {}),
  };
}

const DEFAULT_WIDTH = 1400;
const DEFAULT_HEIGHT = 900;
const MIN_WIDTH = 720;
const MAX_WIDTH = 4096;
const MIN_HEIGHT = 520;
const MAX_HEIGHT = 2160;

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function intersectsAnyDisplay(
  x: number,
  y: number,
  width: number,
  height: number,
  displays: readonly WindowBoundsRect[],
): boolean {
  if (displays.length === 0) return true;
  return displays.some(d => {
    const overlapX = Math.min(x + width, d.x + d.width) - Math.max(x, d.x);
    const overlapY = Math.min(y + height, d.y + d.height) - Math.max(y, d.y);
    return overlapX >= 100 && overlapY >= 80;
  });
}

export function resolveWindowStatePath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME?.trim() || join(homedir(), '.local', 'state');
  return join(base, 'mlstack', 'desktop-window.json');
}

export function loadWindowState(
  filePath: string = resolveWindowStatePath(),
  visibleDisplays: readonly WindowBoundsRect[] = [],
): PersistedWindowState {
  const fallback: PersistedWindowState = {
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    isMaximized: false,
  };
  if (!existsSync(filePath)) return fallback;

  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedWindowState> | null;
    if (!parsed || typeof parsed !== 'object') return fallback;
    const width =
      typeof parsed.width === 'number' && Number.isFinite(parsed.width)
        ? clampInt(parsed.width, MIN_WIDTH, MAX_WIDTH)
        : DEFAULT_WIDTH;
    const height =
      typeof parsed.height === 'number' && Number.isFinite(parsed.height)
        ? clampInt(parsed.height, MIN_HEIGHT, MAX_HEIGHT)
        : DEFAULT_HEIGHT;
    const state = { width, height, isMaximized: Boolean(parsed.isMaximized), ...layoutPreferences(parsed) };

    const hasCoords =
      typeof parsed.x === 'number' &&
      Number.isFinite(parsed.x) &&
      typeof parsed.y === 'number' &&
      Number.isFinite(parsed.y);
    if (hasCoords) {
      const x = Math.round(parsed.x!);
      const y = Math.round(parsed.y!);
      if (intersectsAnyDisplay(x, y, width, height, visibleDisplays)) {
        return { ...state, x, y };
      }
    }
    return state;
  } catch {
    return fallback;
  }
}

export function saveWindowState(
  state: PersistedWindowState,
  filePath: string = resolveWindowStatePath(),
): void {
  const sanitized: PersistedWindowState = {
    width: clampInt(state.width, MIN_WIDTH, MAX_WIDTH),
    height: clampInt(state.height, MIN_HEIGHT, MAX_HEIGHT),
    ...(typeof state.x === 'number' && Number.isFinite(state.x) ? { x: Math.round(state.x) } : {}),
    ...(typeof state.y === 'number' && Number.isFinite(state.y) ? { y: Math.round(state.y) } : {}),
    isMaximized: Boolean(state.isMaximized),
    ...layoutPreferences(state),
  };

  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(sanitized, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
}
