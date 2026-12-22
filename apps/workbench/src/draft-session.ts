export const DRAFT_STORAGE_KEY = 'mlstack.drafts.v1';
export const MAX_DRAFT_ENTRIES = 50;
export const MAX_DRAFT_CHARS = 64 * 1024;

function isNonEmptyId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isValidConversationKey(key: unknown): key is string {
  if (typeof key !== 'string' || key.length === 0) return false;
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 3) return false;
    const [project, study, thread] = parsed as [unknown, unknown, unknown];
    if (!isNonEmptyId(project)) return false;
    if (study !== null && !isNonEmptyId(study)) return false;
    if (!isNonEmptyId(thread)) return false;
    return JSON.stringify([project, study, thread]) === key;
  } catch {
    return false;
  }
}

function removeKeySafely(storage: Storage): void {
  try {
    storage.removeItem(DRAFT_STORAGE_KEY);
  } catch {
    /* ignore cleanup errors */
  }
}

export function loadDrafts(storage: Storage | null): Map<string, string> {
  const drafts = new Map<string, string>();
  if (!storage) return drafts;

  let raw: string | null;
  try {
    raw = storage.getItem(DRAFT_STORAGE_KEY);
  } catch {
    return drafts;
  }
  if (raw === null) return drafts;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    removeKeySafely(storage);
    return drafts;
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).version !== 1 ||
    !Array.isArray((parsed as Record<string, unknown>).entries)
  ) {
    removeKeySafely(storage);
    return drafts;
  }

  for (const item of (parsed as { entries: unknown[] }).entries) {
    if (!Array.isArray(item) || item.length !== 2) continue;
    const [key, value] = item as [unknown, unknown];
    if (!isValidConversationKey(key)) continue;
    if (typeof value !== 'string' || value.length > MAX_DRAFT_CHARS) continue;
    drafts.delete(key);
    drafts.set(key, value);
    if (drafts.size > MAX_DRAFT_ENTRIES) {
      const oldest = drafts.keys().next().value;
      if (oldest !== undefined) drafts.delete(oldest);
    }
  }

  return drafts;
}

export function storeDrafts(
  storage: Storage | null,
  drafts: ReadonlyMap<string, string>,
): boolean {
  if (!storage) return false;

  try {
    const validKeyEntries: Array<[string, string]> = [];
    for (const [key, value] of drafts) {
      if (!isValidConversationKey(key) || typeof value !== 'string') continue;
      validKeyEntries.push([key, value]);
    }

    const recent = validKeyEntries.slice(-MAX_DRAFT_ENTRIES);
    const entries: Array<[string, string]> = [];
    let oversized = false;
    for (const [key, value] of recent) {
      if (value.length > MAX_DRAFT_CHARS) {
        oversized = true;
        continue;
      }
      entries.push([key, value]);
    }

    if (entries.length === 0) {
      storage.removeItem(DRAFT_STORAGE_KEY);
    } else {
      storage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ version: 1, entries }));
    }
    return !oversized;
  } catch {
    removeKeySafely(storage);
    return false;
  }
}

export function clearDrafts(storage: Storage | null): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(DRAFT_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}
