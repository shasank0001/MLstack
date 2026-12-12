import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { helperPython } from '../src/helper-python.js';

const local = fileURLToPath(new URL('../../.venv/bin/python', import.meta.url));
const trackio = { kind: 'trackio', root: '/training' } as const;
const missing = () => false;

test('only dataset inspection falls back when the shared Python override is missing', () => {
  const env = { MLSTACK_PYTHON: '/custom/python' };
  assert.equal(helperPython('mlflow', env, missing), env.MLSTACK_PYTHON);
  assert.equal(helperPython(trackio, env, missing), env.MLSTACK_PYTHON);
  assert.equal(helperPython('inspect', env, missing), 'python3');
  assert.equal(helperPython('inspect', env, p => p === local), local);
  assert.equal(helperPython('inspect', env, () => true), env.MLSTACK_PYTHON);
});

test('Trackio prefers explicit config and its own override, then shared, local and project Python', () => {
  const env = { MLSTACK_TRACKIO_PYTHON: '/trackio', MLSTACK_PYTHON: '/shared' };
  assert.equal(helperPython({ ...trackio, python: '/config' }, env, missing), '/config');
  assert.equal(helperPython(trackio, env, missing), '/trackio');
  assert.equal(helperPython('mlflow', env, missing), '/shared');
  assert.equal(helperPython(trackio, {}, () => true), local);
  const projectOnly = (p: string) => p === '/training/.venv/bin/python';
  assert.equal(helperPython(trackio, {}, projectOnly), '/training/.venv/bin/python');
  assert.equal(helperPython('mlflow', {}, projectOnly), 'python3');
  assert.equal(helperPython(trackio, {}, missing), 'python3');
});
