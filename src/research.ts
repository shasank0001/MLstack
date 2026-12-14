import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Store } from './store.js';
import { projectPath } from './provenance.js';
import { exportLegacyResearchFromRecords, readLegacyMemoriesFromSqlite } from '@mlstack/engine';

export { exportLegacyResearchFromRecords, readLegacyMemoriesFromSqlite } from '@mlstack/engine';

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

/** Discovery only: research documents remain ordinary, user-editable Markdown. */
export function researchIndex(store: Store, limit = 30) {
  const files: { path: string; title: string; sha256: string; modified_at: string }[] = [];
  const queue = ['research']; let visited = 0; let bounded = false;
  try {
    while (queue.length && visited < 2000) {
      const next = queue.shift()!;
      const path = projectPath(store.root, next);
      if (!existsSync(path) || lstatSync(join(store.root, next)).isSymbolicLink()) continue;
      for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (++visited > 2000) { bounded = true; break; }
        if (entry.isSymbolicLink()) continue;
        const item = join(next, entry.name);
        if (entry.isDirectory()) { if (item.split('/').length < 8) queue.push(item); else bounded = true; continue; }
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const info = statSync(projectPath(store.root, item));
        // Oversized documents remain discoverable without loading their contents.
        const text = info.size <= 1024 * 1024 ? readFileSync(projectPath(store.root, item), 'utf8') : '';
        files.push({ path: item, title: text.match(/^#\s+(.+)$/m)?.[1]?.slice(0, 120) ?? basename(item),
          sha256: info.size <= 1024 * 1024 ? digest(text) : 'not-hashed:size-limit', modified_at: info.mtime.toISOString() });
      }
    }
    files.sort((a, b) => b.modified_at.localeCompare(a.modified_at) || a.path.localeCompare(b.path));
    const shown = Math.max(1, Math.min(60, limit));
    return { files: files.slice(0, shown), total: files.length, omitted: Math.max(0, files.length - shown), bounded: bounded || queue.length > 0 };
  } catch (error) {
    return { files: [], total: null, omitted: null, bounded, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Explicit, restartable export from legacy state.sqlite backup (if present) and notes. */
export function exportLegacyResearch(store: Store) {
  const backupPath = join(store.state, 'state.sqlite.v05.bak');
  const legacyPath = existsSync(backupPath) ? backupPath : join(store.state, 'state.sqlite');
  const memories = readLegacyMemoriesFromSqlite(legacyPath);
  return exportLegacyResearchFromRecords(store.root, store.state, memories);
}
