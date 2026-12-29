import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStudy, Store, propose } from '@mlstack/engine';
import { ContextMemory } from '../integrations/memory/memory.js';
import { rankResearch } from '../integrations/memory/recall.js';

const lesson = { category: 'lesson', title: 'Batch size', text: 'Check available VRAM.', pinned: false, revision: null } as const;

test('project research survives reopening, isolates scopes and forget removes correction history', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-library-'));
  const home = join(root, 'private');
  const stores = ['a', 'b'].map(name => { mkdirSync(join(root, name)); return new Store(join(root, name)); });
  t.after(() => { for (const s of stores) s.close(); rmSync(root, { recursive: true, force: true }); });
  const [a, b] = stores as [Store, Store];
  const one = createStudy(a, 'First', 'Predict loss').id, two = createStudy(a, 'Second', 'Check accuracy').id;
  const other = createStudy(b, 'Third', 'Other project').id;
  const memory = new ContextMemory(a, { home });
  assert.deepEqual(memory.research.library(one).cards, []);
  assert.throws(() => memory.research.forget(one, "missing", "missing"), /changed/);
  assert.equal(existsSync(home), false);
  memory.research.save(one, lesson);
  const local = new ContextMemory(a, { home }).research;
  const external = new ContextMemory(b, { home }).research;
  assert.deepEqual(external.library(other).cards, []);
  assert.deepEqual(await memory.list(), []);
  assert.throws(() => local.save(two, { ...lesson, title: 'BATCH   SIZE' }), /Already saved/);
  const original = local.library(two).cards[0]!;
  assert.throws(() => external.save(other, original), /changed/);
  assert.throws(() => external.forget(other, original.id, original.revision), /changed/);
  local.save(two, { ...original, text: 'Adjust VRAM allocation.', pinned: true });
  assert.throws(() => local.save(one, original), /changed/);
  assert.throws(() => local.forget(one, original.id, original.revision), /changed/);
  const latest = local.library(one).cards[0]!;
  assert.equal(latest.history[0]?.text, lesson.text);
  const preview = local.preview(two, 'pinned', '');
  const reviewed = new Set(preview.included.map(item => item.id));
  local.save(two, { ...lesson, title: 'New pin', pinned: true });
  assert.notEqual(local.preview(two, 'pinned', '').digest, preview.digest);
  assert.equal(local.preview(two, 'pinned', '', reviewed).digest, preview.digest);
  const extra = local.library(two).cards.find(c => c.title === 'New pin')!;
  local.forget(two, extra.id, extra.revision);
  assert.match(preview.block, /Adjust VRAM/);
  assert.ok(!preview.block.includes(lesson.text));
  local.forget(one, latest.id, latest.revision);
  assert.deepEqual(local.library(one).cards, []);
  assert.equal(local.preview(two, 'relevant', 'VRAM').block, '');
});

test('recall ranks pinned and relevant whole cards, even pinned stale data is excluded', () => {
  const base = { ...lesson, updatedAt: 'today', revision: '1', history: [], staleReasons: [] };
  const cards = [
    { ...base, id: '1' },
    { ...base, id: '2', title: 'Pinned', pinned: true },
    { ...base, id: '3', title: 'Irrelevant' },
    { ...base, id: '4', title: 'Old', pinned: true, staleReasons: ['Dataset changed'] },
    { ...base, id: '5', title: 'Overflow', pinned: true, text: 'z'.repeat(4000) },
  ];
  const checked: string[] = [];
  const result = rankResearch(cards, 's', 'relevant', 'batch', card => {
    checked.push(card.id);
    return card.staleReasons;
  });
  assert.deepEqual(checked.sort(), ['1', '2', '4']);
  assert.deepEqual(result.included.map(i => i.title), ['Pinned', 'Batch size']);
  assert.equal(result.omitted.length, 3);
  assert.ok(result.block.length < result.budget);
  assert.doesNotMatch(result.block, /Old|Overflow|Irrelevant/);
  assert.equal(rankResearch(cards, 's', 'pinned', 'batch', card => card.staleReasons).digest,
    rankResearch(cards, 's', 'pinned', '', card => card.staleReasons).digest);
});

test('saved evidence is immutable and checked against the current epoch on every recall', t => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-recall-'));
  const store = new Store(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const study = createStudy(store, 'Optimizer', 'Check learning rate');
  const library = new ContextMemory(store, { home: join(root, 'home') }).research;
  writeFileSync(join(root, 'model.py'), '# model');
  const run = propose(store, study.id, { command: ['python', 'model.py'], source_files: ['model.py'],
    direction: 'minimize', metric: 'loss', name: 'Training', timeout_seconds: 20,
    protocol: { dataset: 'data', split: 'val', evaluation: 'fixed' } });
  run.status = 'failed'; store.put('runs', run);
  const source = library.library(study.id).candidates[0]!;
  const input = { ...source, revision: null, category: source.outcome, pinned: true };
  assert.throws(() => library.save(study.id, { ...input, text: 'Invented' }), /Evidence changed/);
  library.save(study.id, input);
  const saved = library.library(study.id).cards[0]!;
  assert.throws(() => library.save(study.id, { ...saved, text: 'Invented' }), /Invalid/);
  assert.match(library.preview(study.id, 'pinned', '').block, /failure/);
  study.protocol_epoch = 2; store.put('studies', study);
  assert.equal(library.preview(study.id, 'pinned', '').block, '');
  assert.ok(library.library(study.id).cards[0]!.staleReasons.includes('Protocol epoch changed'));
});
