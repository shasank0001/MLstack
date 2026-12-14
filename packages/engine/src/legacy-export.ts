import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { projectPath } from './provenance.js';
import type { Memory } from './types.js';

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function readLegacyMemoriesFromSqlite(dbPath: string): Memory[] {
  if (!existsSync(dbPath)) return [];
  const legacy = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const table = legacy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memories'").get() as { name: string } | undefined;
    if (!table) return [];
    return (legacy.prepare('SELECT data FROM memories ORDER BY rowid').all() as { data: string }[]).map(row => JSON.parse(row.data) as Memory);
  } finally {
    legacy.close();
  }
}

/** Export legacy v0.5 memory records and notes into research/legacy without overwriting user edits. */
export function exportLegacyResearchFromRecords(root: string, stateDir: string, memories: Memory[]) {
  const folder = projectPath(root, 'research/legacy');
  // Research paths may not redirect exports through a symlink/alias (including dangling symlinks).
  for (const part of ['research', 'research/legacy']) {
    const file = join(root, part);
    try {
      if (lstatSync(file).isSymbolicLink()) throw new Error('Research export needs real project-local directories');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  mkdirSync(folder, { recursive: true });
  const manifestPath = join(stateDir, 'research-export.json');
  type Entry = { path: string; source_sha256: string; exported_sha256: string };
  const manifest: Record<string, Entry> = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {};
  const exported: string[] = [], unchanged: string[] = [], preserved_edits: string[] = [];
  function publish(key: string, source: string, content: string, filename: string) {
    const sourceHash = digest(source); const previous = manifest[key];
    if (previous?.source_sha256 === sourceHash && existsSync(projectPath(root, previous.path))) {
      const target = projectPath(root, previous.path);
      if (lstatSync(join(root, previous.path)).isSymbolicLink()) throw new Error('Export document cannot be a symlink');
      if (digest(readFileSync(target)) !== previous.exported_sha256) preserved_edits.push(previous.path);
      else unchanged.push(previous.path);
      return;
    }
    // A later legacy revision receives a distinct file, preserving earlier citations.
    const output = join('research/legacy', `${filename}-${sourceHash.slice(0, 12)}.md`);
    const target = projectPath(root, output);
    if (existsSync(target)) {
      if (lstatSync(join(root, output)).isSymbolicLink() || digest(readFileSync(target)) !== digest(content)) {
        preserved_edits.push(output); return;
      }
      unchanged.push(output);
    } else { writeFileSync(target, content, { flag: 'wx', mode: 0o600 }); exported.push(output); }
    manifest[key] = { path: output, source_sha256: sourceHash, exported_sha256: digest(content) };
  }
  for (const memory of memories) {
    const identity = /^[a-zA-Z0-9_-]+$/.test(memory.id) ? memory.id : digest(memory.id).slice(0, 24);
    const links = (memory.evidence ?? []).map(ref => `- [${ref.kind}: ${ref.run_id}](${relative(folder, join(root, ref.artifact))}) — SHA-256 ${ref.sha256}`);
    const text = `# Imported research record ${memory.id}\n\n${memory.claim}\n\nKind: ${memory.kind}. Status: ${memory.status}. Author: ${memory.author}. Created: ${memory.created_at}.\n\n${memory.limitations ? `Limitations: ${memory.limitations}\n\n` : ''}${memory.superseded_by ? `Corrected by: ${memory.superseded_by}\n\n` : ''}Runs: ${memory.run_ids.join(', ') || 'none'}\n\n${links.join('\n')}\n\nOriginal record (exported from legacy v0.5 archive):\n\n\`\`\`json\n${JSON.stringify(memory, null, 2)}\n\`\`\`\n`;
    publish(memory.id, JSON.stringify(memory), text, identity);
  }
  for (const name of ['project.md', 'research.md']) {
    const path = projectPath(root, `.mlstack/${name}`);
    if (!existsSync(path)) continue;
    const source = readFileSync(path, 'utf8');
    publish(`notes:${name}`, source, source, `legacy-${name.slice(0, -3)}`);
  }
  const temporary = join(stateDir, `.research-export-${randomUUID()}.tmp`);
  writeFileSync(temporary, JSON.stringify(manifest, null, 2), { mode: 0o600 }); renameSync(temporary, manifestPath);
  return { legacy_records: memories.length, exported, unchanged, preserved_edits, originals_retained: true, directory: 'research/legacy' };
}
