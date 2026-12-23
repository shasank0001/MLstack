import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, existsSync, readFileSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { approve, approveWithConfirmation, assertApproval, propose, ingest, compare, runDirectory, validateMetrics } from '../src/core.js';
import { validateSpec, projectPath } from '../src/provenance.js';
import { fixture, spec } from './fixtures.js';

test('approval is bound to source and the approved command, not a reusable boolean', () => {
  const f = fixture();
  try {
    const run = propose(f.store, f.study.id, spec());
    assert.throws(() => assertApproval(f.store, run), /approval/i);
    const approved = approve(f.store, run.id);
    assert.doesNotThrow(() => assertApproval(f.store, approved));
    writeFileSync(join(f.root, 'model.py'), '# modified after approval\n');
    assert.throws(() => assertApproval(f.store, approved), /changed/);
    const refreshed = approve(f.store, run.id);
    assert.notEqual(refreshed.approval_digest, approved.approval_digest);
    refreshed.spec.command.push('changed');
    assert.throws(() => assertApproval(f.store, refreshed), /changed/);
  } finally { f.cleanup(); }
});

test('bad metrics do not turn a successful process into fabricated evidence', () => {
  const f = fixture();
  try {
    const run = propose(f.store, f.study.id, spec()); run.status = 'completed'; f.store.put('runs', run);
    mkdirSync(runDirectory(f.store, run.id), { recursive: true });
    assert.equal(ingest(f.store, run.id).status, 'not_available');
    writeFileSync(join(runDirectory(f.store, run.id), 'metrics.json'), '{broken');
    assert.equal(ingest(f.store, run.id).status, 'error');
    assert.equal(f.store.run(run.id).status, 'completed');
    assert.throws(() => validateMetrics({ schema_version: 1, metrics: [{ name: 'loss', value: Infinity, step: 0 }] }), /finite/);
    assert.throws(() => validateMetrics({ schema_version: 1, metrics: [{ name: 'a', value: 1, step: 0 }, { name: 'a', value: 2, step: 0 }] }), /Duplicate/);
  } finally { f.cleanup(); }
});

test('comparisons label changed protocols, protocol_epoch, and unknown provenance rather than declare improvement', () => {
  const f = fixture();
  try {
    function completed(value: number, dataset: string | null, epoch = 1) {
      const s = spec(); s.protocol.dataset = dataset;
      const run = propose(f.store, f.study.id, s); run.status = 'completed'; run.protocol_epoch = epoch; f.store.put('runs', run);
      mkdirSync(runDirectory(f.store, run.id), { recursive: true });
      writeFileSync(join(runDirectory(f.store, run.id), 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'accuracy', value, step: 1 }] }));
      ingest(f.store, run.id); return run;
    }
    const baseline = completed(0.8, 'v1', 1);
    const candidate = completed(0.9, 'v1', 1);
    assert.equal(compare(f.store, baseline.id, candidate.id).compatibility, 'comparable');
    const changed = completed(0.99, 'v2', 1);
    const invalid = compare(f.store, baseline.id, changed.id);
    assert.equal(invalid.compatibility, 'not_directly_comparable');
    assert.match(invalid.interpretation, /does not support/);
    const nextEpoch = completed(0.95, 'v1', 2);
    const crossEpoch = compare(f.store, baseline.id, nextEpoch.id);
    assert.equal(crossEpoch.compatibility, 'not_directly_comparable');
    assert.ok(crossEpoch.reasons.some(r => r.includes('protocol_epoch')));
    const unknown = completed(1, null);
    assert.equal(compare(f.store, baseline.id, unknown.id).compatibility, 'insufficient_information');
  } finally { f.cleanup(); }
});

test('ledger migrates v0.5 state.sqlite to ledger.db, exports legacy memories first, drops memories FTS5, and supports read-only WAL reads', () => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-migrate-'));
  try {
    const stateDir = join(root, '.mlstack');
    mkdirSync(stateDir, { recursive: true });
    const legacyDb = new DatabaseSync(join(stateDir, 'state.sqlite'));
    legacyDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE studies (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE jobs (id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
      CREATE TABLE memories (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE VIRTUAL TABLE memory_fts USING fts5(id UNINDEXED, claim, limitations);
      CREATE TABLE comparisons (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, type TEXT NOT NULL, aggregate_id TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO meta VALUES ('schema_version', '1');
      INSERT INTO meta VALUES ('project', '{"id":"project-legacy","name":"legacy","root_at_creation":"/tmp","created_at":"2026-01-01T00:00:00.000Z"}');
    `);
    const legacyStudy = { id: 'study-1', title: 'Legacy', hypothesis: 'Works', created_at: '2026-01-01T00:00:00.000Z' };
    const legacyMem = { id: 'memory-1', kind: 'finding', claim: 'Legacy finding preserved', run_ids: [], limitations: 'One seed', author: 'user', status: 'current', superseded_by: null, created_at: '2026-01-01T00:00:00.000Z' };
    legacyDb.prepare('INSERT INTO studies VALUES (?,?)').run(legacyStudy.id, JSON.stringify(legacyStudy));
    legacyDb.prepare('INSERT INTO memories VALUES (?,?)').run(legacyMem.id, JSON.stringify(legacyMem));
    legacyDb.prepare('INSERT INTO memory_fts VALUES (?,?,?)').run(legacyMem.id, legacyMem.claim, legacyMem.limitations);
    legacyDb.close();

    const store = new Store(root);
    try {
      assert.equal(store.project.id, 'project-legacy');
      assert.ok(existsSync(join(stateDir, 'ledger.db')));
      assert.ok(existsSync(join(stateDir, 'state.sqlite.v05.bak')));
      assert.ok(!existsSync(join(stateDir, 'state.sqlite')));
      // Verify legacy memories and memory_fts tables do not exist in ledger.db.
      const tables = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(r => r.name);
      assert.ok(!tables.includes('memories'));
      assert.ok(!tables.includes('memory_fts'));
      assert.ok(tables.includes('eval_peeks'));
      // Verify legacy study was migrated with v0.6 defaults.
      const migratedStudy = store.study('study-1');
      assert.equal(migratedStudy.mode, 'interactive');
      assert.equal(migratedStudy.protocol_epoch, 1);
      // Verify legacy memory was exported to research/legacy before dropping.
      const manifest = JSON.parse(readFileSync(join(stateDir, 'research-export.json'), 'utf8')) as Record<string, { path: string }>;
      assert.ok(manifest['memory-1']?.path);
      assert.match(readFileSync(join(root, manifest['memory-1']!.path), 'utf8'), /Legacy finding preserved/);
      // Verify read-only WAL store reads without modifying the DB.
      const ro = new Store(root, { readOnly: true });
      try {
        assert.equal(ro.project.id, 'project-legacy');
        assert.equal(ro.study('study-1').title, 'Legacy');
        assert.throws(() => ro.event('test', 'x', {}), /read-only/);
      } finally { ro.close(); }
    } finally { store.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('eval-peek counter tracks validation vs holdout separately and survives protocol_epoch bumps', () => {
  const f = fixture();
  try {
    function finishRun(split: string, splitDigest: string, splitRole: 'validation' | 'holdout', epoch: number) {
      const s = spec();
      s.protocol.dataset = 'cifar10-v1';
      s.protocol.split = split;
      s.split_digest = splitDigest;
      s.split_role = splitRole;
      const run = propose(f.store, f.study.id, s);
      run.status = 'completed';
      run.protocol_epoch = epoch;
      f.store.put('runs', run);
      mkdirSync(runDirectory(f.store, run.id), { recursive: true });
      writeFileSync(join(runDirectory(f.store, run.id), 'metrics.json'), JSON.stringify({ schema_version: 1, metrics: [{ name: 'accuracy', value: 0.85, step: 1 }] }));
      ingest(f.store, run.id);
      return run;
    }
    const r1 = finishRun('val', 'sha256:val-split-1', 'validation', 1);
    // Re-ingesting the same run does not double-count.
    ingest(f.store, r1.id);
    // Simulate a protocol_epoch bump on the study.
    const study = f.store.study(f.study.id);
    study.protocol_epoch = 2;
    f.store.put('studies', study);
    const r2 = finishRun('val', 'sha256:val-split-1', 'validation', 2);
    const r3 = finishRun('test', 'sha256:test-split-1', 'holdout', 2);

    const valPeek = f.store.getEvalPeek('cifar10-v1', 'sha256:val-split-1', 'validation');
    const holdoutPeek = f.store.getEvalPeek('cifar10-v1', 'sha256:test-split-1', 'holdout');
    assert.equal(valPeek?.peek_count, 2);
    assert.deepEqual(valPeek?.run_ids, [r1.id, r2.id]);
    assert.equal(holdoutPeek?.peek_count, 1);
    assert.deepEqual(holdoutPeek?.run_ids, [r3.id]);
  } finally { f.cleanup(); }
});

test('run specifications reject ambiguous settings and escaped project paths', () => {
  const f = fixture();
  try {
    assert.throws(() => validateSpec({ ...spec(), timeout_seconds: -1 }), /timeout/);
    assert.throws(() => validateSpec({ ...spec(), command: 'python train.py' }), /array/);
    assert.throws(() => validateSpec({ ...spec(), protocol: {} }), /protocol/);
    assert.throws(() => projectPath(f.root, '../outside.py'), /inside/);
    symlinkSync('/etc', join(f.root, 'outside-link'));
    assert.throws(() => projectPath(f.root, 'outside-link/passwd'), /Symlink escapes project/);
  } finally { f.cleanup(); }
});

test('changes while approval is pending require review again', async () => {
  const f = fixture();
  try {
    const run = propose(f.store, f.study.id, spec());
    await assert.rejects(approveWithConfirmation(f.store, run.id, async () => {
      writeFileSync(join(f.root, 'model.py'), '# source changed during confirmation');
      return true;
    }), /pending/);
    assert.equal(f.store.run(run.id).status, 'proposed');
  } finally { f.cleanup(); }
});

test('explicit source lists still bind training, evaluation and config arguments', () => {
  const f = fixture();
  try {
    const files = ['train.py', 'eval.py', 'settings.yaml'];
    for (const file of files) writeFileSync(join(f.root, file), '# original');
    const run = propose(f.store, f.study.id, {
      ...spec(), command: ['python3', 'train.py', '--config=settings.yaml'], eval_command: ['python3', 'eval.py'],
    });
    assert.deepEqual(run.provenance?.files, [...files, 'model.py'].sort());
    for (const file of files) {
      const approved = approve(f.store, run.id);
      writeFileSync(join(f.root, file), '# edited');
      assert.throws(() => assertApproval(f.store, approved), /changed/);
    }
    symlinkSync('train.py', join(f.root, 'alias.py'));
    assert.throws(() => propose(f.store, f.study.id, { ...spec(), source_files: ['alias.py'] }), /symlink/);
  } finally { f.cleanup(); }
});
