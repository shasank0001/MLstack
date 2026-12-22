import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DRAFT_STORAGE_KEY,
  MAX_DRAFT_CHARS,
  MAX_DRAFT_ENTRIES,
  clearDrafts,
  loadDrafts,
  storeDrafts,
} from '../src/draft-session.js';
import { conversationKey } from '../src/state.js';

interface MemoryStorageOptions {
  failGet?: boolean;
  failSet?: boolean;
  failRemove?: boolean;
  maxValueLength?: number;
}

function createMemoryStorage(
  initial: Record<string, string> = {},
  options: MemoryStorageOptions = {},
): Storage & { data: Map<string, string>; options: MemoryStorageOptions } {
  const data = new Map<string, string>(Object.entries(initial));
  const opts: MemoryStorageOptions = { ...options };
  return {
    data,
    options: opts,
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      if (opts.failGet) throw new Error('SecurityError');
      return data.has(key) ? (data.get(key) ?? null) : null;
    },
    key(index: number) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key: string) {
      if (opts.failRemove) throw new Error('SecurityError');
      data.delete(key);
    },
    setItem(key: string, value: string) {
      if (opts.failSet) throw new Error('QuotaExceededError');
      if (opts.maxValueLength !== undefined && value.length > opts.maxValueLength) {
        throw new Error('QuotaExceededError');
      }
      data.set(key, String(value));
    },
  };
}

function keyFor(project: string, study: string | null, thread: string): string {
  return conversationKey({ project_id: project, study_id: study, id: thread });
}

test('round-trips valid prompt strings including intentional empty drafts under one versioned key', () => {
  const storage = createMemoryStorage({ 'mlstack.restoreDrafts.v1': 'yes' });
  const k1 = keyFor('proj-1', null, 'thread-a');
  const k2 = keyFor('proj-1', 'study-2', 'thread-b');
  const input = new Map<string, string>([
    [k1, 'Compare baseline vs cosine schedule'],
    [k2, ''],
  ]);

  assert.equal(storeDrafts(storage, input), true);
  assert.deepEqual([...storage.data.keys()].sort(), [DRAFT_STORAGE_KEY, 'mlstack.restoreDrafts.v1']);
  assert.equal(DRAFT_STORAGE_KEY, 'mlstack.drafts.v1');

  const raw = storage.getItem(DRAFT_STORAGE_KEY);
  assert.ok(raw);
  const parsed = JSON.parse(raw) as { version: number; entries: unknown[] };
  assert.equal(parsed.version, 1);
  assert.deepEqual(parsed.entries, [
    [k1, 'Compare baseline vs cosine schedule'],
    [k2, ''],
  ]);

  const loaded = loadDrafts(storage);
  assert.deepEqual([...loaded.entries()], [...input.entries()]);
  assert.equal(loaded.get(k2), '');
});

test('clearDrafts removes only the versioned draft key and handles null or throwing storage', () => {
  const storage = createMemoryStorage({ other: 'keep' });
  assert.equal(storeDrafts(storage, new Map([[keyFor('p', null, 't'), 'hello']])), true);
  assert.equal(clearDrafts(storage), true);
  assert.equal(storage.getItem(DRAFT_STORAGE_KEY), null);
  assert.equal(storage.getItem('other'), 'keep');

  assert.equal(clearDrafts(null), false);
  storage.options.failRemove = true;
  assert.equal(clearDrafts(storage), false);
});

test('validates conversationKey on both storeDrafts and loadDrafts and rejects non-prompt payloads', () => {
  const storage = createMemoryStorage();
  const validNullStudy = keyFor('p1', null, 't1');
  const validStudy = keyFor('p1', 's1', 't2');
  const invalidKeys = [
    '',
    'study-only:p1:s1',
    '__proto__',
    '["p1", null, "t1"]', // non-canonical whitespace
    JSON.stringify(['p1', null]),
    JSON.stringify(['p1', null, 't1', 'extra']),
    JSON.stringify(['', null, 't1']),
    JSON.stringify(['p1', '', 't1']),
    JSON.stringify(['p1', null, '   ']),
    JSON.stringify(['p1', 42, 't1']),
    JSON.stringify({ project: 'p1', study: null, thread: 't1' }),
  ];

  const input = new Map<string, string>([
    [validNullStudy, 'prompt 1'],
    ...invalidKeys.map((k): [string, string] => [k, 'should drop']),
    [validStudy, 'prompt 2'],
  ]);

  assert.equal(storeDrafts(storage, input), true);
  assert.deepEqual([...loadDrafts(storage).entries()], [
    [validNullStudy, 'prompt 1'],
    [validStudy, 'prompt 2'],
  ]);

  // Tampered storage with invalid keys, mode metadata, and byte-like objects
  storage.setItem(
    DRAFT_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      entries: [
        [validNullStudy, { draft: 'nested', mode: 'act' }],
        [validStudy, 'kept prompt'],
        [validNullStudy, 'with extra field', 'act'],
        [keyFor('p2', null, 't3'), [1, 2, 3]],
        ['["p1", null, "t1"]', 'non-canonical'],
        [keyFor('p2', 's2', 't4'), ''],
      ],
    }),
  );

  assert.deepEqual([...loadDrafts(storage).entries()], [
    [validStudy, 'kept prompt'],
    [keyFor('p2', 's2', 't4'), ''],
  ]);
});

test('enforces 50-entry limit keeping most recent entries on store and load', () => {
  const storage = createMemoryStorage();
  const drafts = new Map<string, string>();
  for (let i = 0; i < MAX_DRAFT_ENTRIES + 10; i++) {
    drafts.set(keyFor('p', 's', `t-${i}`), `draft-${i}`);
  }

  assert.equal(storeDrafts(storage, drafts), true);
  const loaded = loadDrafts(storage);
  assert.equal(loaded.size, MAX_DRAFT_ENTRIES);
  assert.equal(loaded.has(keyFor('p', 's', 't-0')), false);
  assert.equal(loaded.has(keyFor('p', 's', 't-9')), false);
  assert.equal(loaded.get(keyFor('p', 's', 't-10')), 'draft-10');
  assert.equal(loaded.get(keyFor('p', 's', `t-${MAX_DRAFT_ENTRIES + 9}`)), `draft-${MAX_DRAFT_ENTRIES + 9}`);

  // Also caps tampered storage payloads with > 50 entries on load
  const oversizedEntries = [...drafts.entries()];
  storage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ version: 1, entries: oversizedEntries }));
  const loadedTampered = loadDrafts(storage);
  assert.equal(loadedTampered.size, MAX_DRAFT_ENTRIES);
  assert.equal(loadedTampered.has(keyFor('p', 's', 't-9')), false);
  assert.equal(loadedTampered.get(keyFor('p', 's', 't-10')), 'draft-10');
});

test('enforces 64K character limit per draft without silent truncation or stale entries', () => {
  const storage = createMemoryStorage();
  const k1 = keyFor('p', null, 't1');
  const k2 = keyFor('p', 's', 't2');

  const exactMax = 'a'.repeat(MAX_DRAFT_CHARS);
  assert.equal(MAX_DRAFT_CHARS, 65_536);
  assert.equal(storeDrafts(storage, new Map([[k1, exactMax], [k2, 'old-k2']])), true);
  assert.equal(loadDrafts(storage).get(k1), exactMax);

  // Oversized draft (>64K) is omitted (not truncated), removes stale old-k2, preserves k1, and returns false
  const tooLarge = 'b'.repeat(MAX_DRAFT_CHARS + 1);
  assert.equal(storeDrafts(storage, new Map([[k1, 'still-valid'], [k2, tooLarge]])), false);
  const after = loadDrafts(storage);
  assert.deepEqual([...after.entries()], [[k1, 'still-valid']]);

  // Oversized-only map clears previous backup rather than leaving stale drafts behind
  assert.equal(storeDrafts(storage, new Map([[k2, tooLarge]])), false);
  assert.equal(storage.getItem(DRAFT_STORAGE_KEY), null);
  assert.equal(loadDrafts(storage).size, 0);

  // Tampered storage entry > 64K is dropped on load
  storage.setItem(
    DRAFT_STORAGE_KEY,
    JSON.stringify({ version: 1, entries: [[k1, 'ok'], [k2, tooLarge]] }),
  );
  assert.deepEqual([...loadDrafts(storage).entries()], [[k1, 'ok']]);
});

test('fails gracefully on null storage, exceptions, corruption, and avoids stale storage on failed save', () => {
  assert.equal(loadDrafts(null).size, 0);
  assert.equal(storeDrafts(null, new Map([[keyFor('p', null, 't'), 'x']])), false);

  // Corrupt payloads are ignored and cleaned up
  for (const corrupt of ['{bad-json', '', 'null', '[]', '{"version":2,"entries":[]}', '{"version":1,"entries":{}}']) {
    const storage = createMemoryStorage({ [DRAFT_STORAGE_KEY]: corrupt });
    assert.equal(loadDrafts(storage).size, 0);
    assert.equal(storage.getItem(DRAFT_STORAGE_KEY), null);
  }

  // Throwing getItem or removeItem on corrupt payload fails gracefully
  const blockedRead = createMemoryStorage({ [DRAFT_STORAGE_KEY]: '{}' }, { failGet: true });
  assert.equal(loadDrafts(blockedRead).size, 0);
  const blockedCleanup = createMemoryStorage({ [DRAFT_STORAGE_KEY]: '{bad' }, { failRemove: true });
  assert.equal(loadDrafts(blockedCleanup).size, 0);

  // Failed save removes previous backup so stale drafts are not restored later
  const quotaStorage = createMemoryStorage({}, { maxValueLength: 120 });
  const k = keyFor('p', null, 't');
  assert.equal(storeDrafts(quotaStorage, new Map([[k, 'stale draft']])), true);
  assert.equal(loadDrafts(quotaStorage).get(k), 'stale draft');

  assert.equal(storeDrafts(quotaStorage, new Map([[k, 'x'.repeat(200)]])), false);
  assert.equal(quotaStorage.getItem(DRAFT_STORAGE_KEY), null);
  assert.equal(loadDrafts(quotaStorage).size, 0);

  // Both setItem and removeItem throwing still returns false without throwing
  const fullyBlocked = createMemoryStorage({}, { failSet: true, failRemove: true });
  assert.equal(storeDrafts(fullyBlocked, new Map([[k, 'x']])), false);

  // Empty map clears existing storage key cleanly
  const cleanStorage = createMemoryStorage();
  assert.equal(storeDrafts(cleanStorage, new Map([[k, 'draft']])), true);
  assert.equal(storeDrafts(cleanStorage, new Map()), true);
  assert.equal(cleanStorage.getItem(DRAFT_STORAGE_KEY), null);
});
