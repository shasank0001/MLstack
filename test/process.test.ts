import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test, type TestContext } from 'node:test';
import { alive, identity } from '../src/process.js';
import { groupMembers, sameProcess } from '../src/supervisor.js';
import { collectProcessTreePids, readProcessCpuTicks, readProcessGroupCpuTicks } from '../src/watchdogs.js';

function mockProc(t: TestContext) {
  const files: Record<string, string> = {
    '/proc/sys/kernel/random/boot_id': 'boot-id\n',
    '/proc/101/stat': '101 (a (b) worker)) S 1 101 101 0 0 0 0 0 0 0 7 3 5 2 0 0 1 0 9007199254740993\n',
    '/proc/102/stat': '102 (group member) S 1 101 101 0 0 0 0 0 0 0 1 2 0 0 0 0 1 0 40\n',
    '/proc/103/stat': '103 (detached child) S 102 103 103 0 0 0 0 0 0 0 3 4 0 0 0 0 1 0 42\n',
    '/proc/104/stat': '104 (zombie) Z 101 101 101 0 0 0 0 0 0 0 20 30 0 0 0 0 1 0 43\n',
    '/proc/105/stat': '105 (short stat) S 1 105 105 0 0 0 0 0 0 0 8 4\n',
    '/proc/106/stat': '106 (bad ticks) S 1 106 106 0 0 0 0 0 0 0 broken 4 0 0\n',
  };
  const entries = ['103', '101', '102', '104', '105', '106', '107', 'self'];
  const bootPath = '/proc/sys/kernel/random/boot_id';
  const readFile = t.mock.method(fs, 'readFileSync', (path: string) => {
    if (Object.hasOwn(files, path)) return files[path];
    throw new Error(`Unavailable: ${path}`);
  });
  const readDir = t.mock.method(fs, 'readdirSync', () => entries);
  syncBuiltinESMExports();
  t.after(() => {
    readFile.mock.restore();
    readDir.mock.restore();
    syncBuiltinESMExports();
  });
  return { files, bootPath, readDir };
}

test('process identity checks the PID, exact start time, and boot ID', t => {
  const { files, bootPath } = mockProc(t);
  const ref = { pid: 101, start: '9007199254740993', boot: 'boot-id' };
  assert.deepEqual(identity(101), ref);
  assert.equal(alive(ref), true);
  assert.equal(alive({ ...ref, pid: 102 }), false);
  assert.equal(alive({ ...ref, start: '9007199254740992' }), false);
  assert.equal(alive({ ...ref, boot: 'other-boot' }), false);
  assert.equal(sameProcess(ref, { ...ref, pid: 102 }), false);
  assert.equal(identity(104), null);
  assert.equal(identity(105), null);
  assert.equal(identity(107), null);
  delete files[bootPath];
  assert.equal(alive(ref), false);
});

test('supervisor group membership and watchdog tree sampling exclude zombie members', t => {
  mockProc(t);
  assert.deepEqual(groupMembers(101), [
    { pid: 101, start: '9007199254740993', boot: 'boot-id', group: 101, session: 101 },
    { pid: 102, start: '40', boot: 'boot-id', group: 101, session: 101 },
  ]);
  assert.deepEqual(collectProcessTreePids(101), [101, 102, 103]);
});

test('CPU samples include child ticks and fall back to the root if the scan fails', t => {
  const { readDir } = mockProc(t);
  assert.equal(readProcessCpuTicks(101), 17);
  assert.equal(readProcessCpuTicks(104), 50);
  assert.equal(readProcessCpuTicks(105), 12);
  assert.equal(readProcessCpuTicks(106), null);
  assert.equal(readProcessCpuTicks(107), null);
  assert.equal(readProcessGroupCpuTicks(101), 27);
  readDir.mock.mockImplementation(() => { throw new Error('Unavailable: /proc'); });
  assert.equal(readProcessGroupCpuTicks(101), 17);
  assert.equal(readProcessGroupCpuTicks(107), null);
});
