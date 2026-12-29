import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from '@mlstack/engine';
import type { EvidenceCandidate, RecallScope, ResearchCard, ResearchInput } from '@mlstack/contracts';
import { evidenceCandidates, evidenceContext, resolveEvidence } from './evidence.js';
import { rankResearch } from './recall.js';

interface SavedCard extends Omit<ResearchCard, 'staleReasons'> { digest?: string }
const normalize = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const conflict = (message: string): never => { throw Object.assign(new Error(message), { statusCode: 409 }); };
const invalid = (): never => { throw Object.assign(new Error('Invalid research memory.'), { statusCode: 400 }); };

function readCards(db: DatabaseSync, project: string): SavedCard[] {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='research_v1'").get()) return [];
  const rows = db.prepare('SELECT payload FROM research_v1 WHERE project=? ORDER BY rowid DESC').all(project);
  return rows.map(r => JSON.parse(String(r.payload)) as SavedCard);
}

function present({ digest, ...saved }: SavedCard, evidence?: EvidenceCandidate): ResearchCard {
  const staleReasons = !saved.runId ? [] : !evidence ? ['Source evidence unavailable'] :
    evidence.digest !== digest || saved.studyId !== evidence.studyId ? ['Source evidence changed'] : evidence.staleReasons;
  return { ...saved, staleReasons };
}

export class ResearchMemory {
  constructor(private store: Store, private open: (write: boolean) => DatabaseSync | undefined) {}

  private read() {
    const db = this.open(false);
    try { return db ? readCards(db, this.store.project.id) : []; }
    finally { db?.close(); }
  }

  library(studyId: string) {
    const study = this.store.study(studyId);
    const saved = this.read();
    const sources = new Set(saved.flatMap(c => c.runId ? [c.runId] : []));
    const context = evidenceContext(this.store, study);
    const evidence = evidenceCandidates(this.store, studyId, context);
    const byRun = new Map(evidence.map(e => [e.runId, e]));
    const missing = new Set([...sources].filter(id => !byRun.has(id)));
    for (const candidate of resolveEvidence(this.store, studyId, missing, context)) byRun.set(candidate.runId, candidate);
    const cards = saved.map(card => present(card, card.runId ? byRun.get(card.runId) : undefined));
    return { cards, candidates: evidence.filter(e => !sources.has(e.runId)) };
  }

  preview(studyId: string, scope: RecallScope, query: string, allowed?: ReadonlySet<string>) {
    const study = this.store.study(studyId);
    const cards = this.read().filter(card => !allowed || allowed.has(card.id));
    let context: ReturnType<typeof evidenceContext> | undefined;
    return rankResearch(cards, studyId, scope, [query, study.title, study.hypothesis].join(' '), card => {
      if (!card.runId) return [];
      context ??= evidenceContext(this.store, study);
      const [source] = resolveEvidence(this.store, studyId, new Set([card.runId]), context);
      return present(card, source).staleReasons;
    });
  }

  save(studyId: string, input: ResearchInput) {
    this.store.study(studyId);
    if (!input || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 240 ||
        /[\p{Cc}\p{Cf}]/u.test(input.title) || typeof input.text !== 'string' || !input.text.trim() ||
        input.text.length > 4000 || input.text.includes('\0') || typeof input.pinned !== 'boolean' ||
        (input.runId !== undefined && (typeof input.runId !== 'string' || !input.runId)) ||
        (input.revision === null ? input.id !== undefined : typeof input.revision !== 'string' || typeof input.id !== 'string' || !input.id)) invalid();
    const project = this.store.project.id;
    const candidate = input.runId && !input.id ?
      resolveEvidence(this.store, studyId, new Set([input.runId]))[0] : undefined;
    if (input.runId && !input.id && (!candidate || candidate.digest !== input.digest ||
        input.category !== candidate.outcome || input.text !== candidate.text || input.title !== candidate.title)) {
      conflict('Evidence changed. Reload the suggestions before saving.');
    }
    if (!input.runId && !['lesson', 'hypothesis', 'constraint'].includes(input.category)) invalid();
    const db = this.open(true)!;
    try {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS research_v1 (
          project TEXT NOT NULL, id TEXT PRIMARY KEY, payload TEXT NOT NULL
        )`);
      const cards = readCards(db, project);
      const old = cards.find(c => c.id === input.id);
      if ((old?.revision ?? null) !== input.revision) conflict('Memory changed. Reload before editing.');
      if (old && (input.title !== old.title || input.category !== old.category || input.runId !== old.runId ||
          (old.runId && old.text !== input.text))) invalid();
      if (cards.some(c => c.id !== input.id && (input.runId ? c.runId === input.runId :
          !c.runId && normalize(c.title) === normalize(input.title)))) conflict('Already saved. Edit the existing memory instead.');
      const history = old && old.text !== input.text.trim() ?
        [{ text: old.text, updatedAt: old.updatedAt }, ...old.history].slice(0, 5) : old?.history ?? [];
      const card: SavedCard = {
        id: old?.id ?? randomUUID(), revision: randomUUID(), updatedAt: new Date().toISOString(),
        title: candidate?.title ?? input.title.trim(), text: candidate?.text ?? input.text.trim(),
        category: input.category, pinned: input.pinned, history,
        runId: input.runId, studyId: candidate?.studyId ?? old?.studyId,
        digest: candidate?.digest ?? old?.digest, conditions: candidate?.conditions ?? old?.conditions,
      };
      if (old) db.prepare('UPDATE research_v1 SET payload=? WHERE project=? AND id=?').run(JSON.stringify(card), project, old.id);
      else db.prepare('INSERT INTO research_v1 VALUES (?,?,?)').run(project, card.id, JSON.stringify(card));
      db.exec('COMMIT');
    } finally { db.close(); }
  }

  forget(studyId: string, id: string, revision: string) {
    this.store.study(studyId);
    if (!id || !revision || typeof id !== 'string' || typeof revision !== 'string') invalid();
    const existing = this.open(false);
    if (!existing) return conflict('Memory changed. Reload before forgetting.');
    existing.close();
    const db = this.open(true)!;
    try {
      db.exec('BEGIN IMMEDIATE');
      const project = this.store.project.id;
      const current = readCards(db, project).find(c => c.id === id);
      if (!current || current.revision !== revision) conflict('Memory changed. Reload before forgetting.');
      db.prepare('DELETE FROM research_v1 WHERE project=? AND id=?').run(project, id);
      db.exec('COMMIT');
    } finally { db.close(); }
  }
}
