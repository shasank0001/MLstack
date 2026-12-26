import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '@mlstack/engine';

test('future ledger refusal preserves the database and directory before enabling WAL', t => {
  const root = mkdtempSync(join(tmpdir(), 'mlstack-future-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, '.mlstack');
  mkdirSync(state);
  const file = join(state, 'ledger.db');
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=DELETE;
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES('schema_version', '4');`);
  db.close();
  const before = readFileSync(file);
  for (const options of [{ readOnly: true }, { snapshot: true }, {}]) {
    assert.throws(() => new Store(root, options), /Unsupported ledger schema version 4/);
    assert.ok(readFileSync(file).equals(before), 'ledger bytes changed on refusal');
    assert.deepEqual(readdirSync(state), ['ledger.db']);
  }
});
