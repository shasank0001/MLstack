export type ThemePreference = 'system' | 'light' | 'dark';
export type DensityPreference = 'comfortable' | 'compact';
export type FontScalePreference = 'sm' | 'md' | 'lg';

export interface WorkbenchPreferences {
  theme: ThemePreference;
  sidebarHidden: boolean | null;
  notificationsEnabled: boolean;
  density?: DensityPreference;
  fontScale?: FontScalePreference;
}

export const PREFERENCES_STORAGE_KEY = 'mlstack.workbench.prefs.v1';

export const DEFAULT_PREFERENCES: WorkbenchPreferences = {
  theme: 'system',
  sidebarHidden: null,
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
    const notificationsEnabled =
      typeof obj.notificationsEnabled === 'boolean'
        ? obj.notificationsEnabled
        : DEFAULT_PREFERENCES.notificationsEnabled;
    const density: DensityPreference | undefined = obj.density === 'compact' ? 'compact' : undefined;
    const fontScale: FontScalePreference | undefined =
      obj.fontScale === 'sm' || obj.fontScale === 'lg' ? obj.fontScale : undefined;
    return {
      theme,
      sidebarHidden,
      notificationsEnabled,
      ...(density ? { density } : {}),
      ...(fontScale ? { fontScale } : {}),
    };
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
      notificationsEnabled: Boolean(prefs.notificationsEnabled),
      ...(prefs.density === 'compact' ? { density: 'compact' as const } : {}),
      ...(prefs.fontScale === 'sm' || prefs.fontScale === 'lg' ? { fontScale: prefs.fontScale } : {}),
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

export function resolveDensity(prefs: Pick<WorkbenchPreferences, 'density'>): DensityPreference {
  return prefs.density === 'compact' ? 'compact' : 'comfortable';
}

export function resolveFontScale(prefs: Pick<WorkbenchPreferences, 'fontScale'>): FontScalePreference {
  return prefs.fontScale === 'sm' || prefs.fontScale === 'lg' ? prefs.fontScale : 'md';
}

export function applyDocumentTheme(
  theme: ThemePreference,
  isDark: boolean,
  density: DensityPreference = 'comfortable',
  fontScale: FontScalePreference = 'md',
): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
  document.documentElement.dataset.themePref = theme;
  document.documentElement.dataset.density = density;
  document.documentElement.dataset.fontScale = fontScale;
}
