import assert from 'node:assert/strict';
import test from 'node:test';
import { loadComparisonMetrics } from '../src/components/ComparisonMetrics.js';
import type { RunDetailResponse } from '../src/types.js';

const detail = (id: string, study_id = 'study') => ({ run: { id, study_id } } as RunDetailResponse);

test('curve requests validate both run identities and study ownership', async () => {
  const { signal } = new AbortController();
  const pair = await loadComparisonMetrics(async id => detail(id), 'study', 'a', 'b', signal);
  assert.deepEqual(pair, { baseline: detail('a'), candidate: detail('b') });
  const loadAdopted = async (id: string) => detail(id, id === 'a' ? 'source' : 'study');
  for (const [left, right] of [['a', 'b'], ['b', 'a']] as const) {
    const adopted = await loadComparisonMetrics(loadAdopted, 'study', left, right, signal, 'a');
    assert.equal(adopted.baseline.run.id, left);
    await assert.rejects(loadComparisonMetrics(loadAdopted, 'study', left, right, signal, 'unrelated'), /do not match/);
  }
  for (const wrong of [detail('a'), detail('b', 'other')]) {
    await assert.rejects(loadComparisonMetrics(async id => id === 'a' ? detail(id) : wrong,
      'study', 'a', 'b', signal), /do not match/);
  }
});

test('a late response cannot restore a comparison after navigation', async () => {
  const controller = new AbortController();
  const result = loadComparisonMetrics(async (id, signal) => {
    assert.equal(signal, controller.signal);
    return detail(id);
  }, 'study', 'a', 'b', controller.signal);
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
});
