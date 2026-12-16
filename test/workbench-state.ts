// Keep workbench suites and any subprocesses out of the user's private registry.
import { beforeEach } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const state = mkdtempSync(join(tmpdir(), 'mlstack-private-'));
beforeEach(() => { process.env.XDG_STATE_HOME = mkdtempSync(join(state, 'case-')); });
process.once('exit', () => rmSync(state, { recursive: true, force: true }));
