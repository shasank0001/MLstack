export type ThemePreference = 'system' | 'light' | 'dark';

export interface WorkbenchPreferences {
  theme: ThemePreference;
  sidebarHidden: boolean | null;
  experimentsWidth: number;
  notificationsEnabled: boolean;
}

export const PREFERENCES_STORAGE_KEY = 'mlstack.workbench.prefs.v1';
export const DEFAULT_EXPERIMENTS_WIDTH = 460;
export const MIN_EXPERIMENTS_WIDTH = 340;
export const MAX_EXPERIMENTS_WIDTH = 1000;

export const DEFAULT_PREFERENCES: WorkbenchPreferences = {
  theme: 'system',
  sidebarHidden: null,
  experimentsWidth: DEFAULT_EXPERIMENTS_WIDTH,
  notificationsEnabled: true,
};

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getSafeStorage(override?: StorageLike | null): StorageLike | null {
  if (override !== undefined) return override;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage ?? null;
  } catch {
    // Opaque-origin contexts (e.g. default JSDOM without url) throw SecurityError on localStorage.
    return null;
  }
}

export function clampExperimentsWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_EXPERIMENTS_WIDTH;
  return Math.min(MAX_EXPERIMENTS_WIDTH, Math.max(MIN_EXPERIMENTS_WIDTH, Math.round(width)));
}

export function loadPreferences(storageOverride?: StorageLike | null): WorkbenchPreferences {
  const storage = getSafeStorage(storageOverride);
  if (!storage) return { ...DEFAULT_PREFERENCES };
  let raw: string | null = null;
  try {
    raw = storage.getItem(PREFERENCES_STORAGE_KEY);
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
  if (!raw) return { ...DEFAULT_PREFERENCES };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid preferences object');
    }
    const obj = parsed as Record<string, unknown>;
    const theme: ThemePreference =
      obj.theme === 'light' || obj.theme === 'dark' || obj.theme === 'system'
        ? obj.theme
        : DEFAULT_PREFERENCES.theme;
    const sidebarHidden =
      typeof obj.sidebarHidden === 'boolean' ? obj.sidebarHidden : DEFAULT_PREFERENCES.sidebarHidden;
    const experimentsWidth =
      typeof obj.experimentsWidth === 'number'
        ? clampExperimentsWidth(obj.experimentsWidth)
        : DEFAULT_PREFERENCES.experimentsWidth;
    const notificationsEnabled =
      typeof obj.notificationsEnabled === 'boolean'
        ? obj.notificationsEnabled
        : DEFAULT_PREFERENCES.notificationsEnabled;
    return { theme, sidebarHidden, experimentsWidth, notificationsEnabled };
  } catch {
    try {
      storage.removeItem(PREFERENCES_STORAGE_KEY);
    } catch {
      /* ignore */
    }
    return { ...DEFAULT_PREFERENCES };
  }
}

export function savePreferences(
  prefs: WorkbenchPreferences,
  storageOverride?: StorageLike | null,
): boolean {
  const storage = getSafeStorage(storageOverride);
  if (!storage) return false;
  try {
    const normalized: WorkbenchPreferences = {
      theme: prefs.theme === 'light' || prefs.theme === 'dark' ? prefs.theme : 'system',
      sidebarHidden: typeof prefs.sidebarHidden === 'boolean' ? prefs.sidebarHidden : null,
      experimentsWidth: clampExperimentsWidth(prefs.experimentsWidth),
      notificationsEnabled: Boolean(prefs.notificationsEnabled),
    };
    storage.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify(normalized));
    return true;
  } catch {
    return false;
  }
}

export function resolveIsDark(theme: ThemePreference, systemDark: boolean): boolean {
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  return systemDark;
}

export function nextThemePreference(current: ThemePreference): ThemePreference {
  if (current === 'system') return 'light';
  if (current === 'light') return 'dark';
  return 'system';
}

export function applyDocumentTheme(theme: ThemePreference, isDark: boolean): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
  document.documentElement.dataset.themePref = theme;
}

const PREVIEW_LAYOUT_KEY = 'mlstack.adaptive';
const layoutKey = (mock: boolean) => mock ? 'mlstack.adaptive.mock' : 'mlstack.adaptive.live';

// Preserve both choices from the opt-in preview. Visiting a link never writes a preference.
export function readAdaptiveChoice(mock: boolean): boolean | undefined {
  if (typeof window === 'undefined') return;
  const ui = new URLSearchParams(window.location.search).get('ui');
  if (ui === 'adaptive' || ui === 'classic') return ui === 'adaptive';
  try {
    const storage = getSafeStorage();
    const saved = storage?.getItem(layoutKey(mock)) ?? storage?.getItem(PREVIEW_LAYOUT_KEY);
    if (saved === 'true' || saved === 'false') return saved === 'true';
  } catch { /* Use the session default when storage is blocked. */ }
  return undefined;
}

export function saveAdaptiveChoice(adaptive: boolean, mock: boolean) {
  try { getSafeStorage()?.setItem(layoutKey(mock), String(adaptive)); } catch { /* Keep the in-memory choice. */ }
  // Reconcile explicit bookmarks without reloading the composer. Desktop also
  // uses this parameter to restore layout on a new loopback port.
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('ui', adaptive ? 'adaptive' : 'classic');
    window.history.replaceState(window.history.state, '', url);
  } catch { /* Some hosts disallow history changes. */ }
}
