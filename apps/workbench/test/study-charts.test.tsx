import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { act } from 'react';
import StudyCharts from '../src/components/ChartsAndTree.js';
import type { ReportDataResponse } from '../src/types.js';

test('study charts isolate failures, retry on demand and cancel hidden requests', async () => {
  const { window } = new JSDOM('<main></main>', { pretendToBeVisual: true });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import('react-dom/client');
  const host = window.document.querySelector('main')!;
  const root = createRoot(host);
  const signals: AbortSignal[] = [];
  const api = {
    async fetchRunTree(studyId: string, signal?: AbortSignal) {
      assert.ok(signal);
      signals.push(signal);
      if (signals.length === 1) throw new Error('offline');
      return { study_id: studyId, tree: [] };
    },
    async fetchReportData(studyId: string): Promise<ReportDataResponse> {
      const id = signals.length === 2 ? 'other' : studyId;
      return { report: { study: { id, protocol_epoch: 1 }, metric: 'loss', direction: 'minimize',
        epochs: [], rows: [] }, jobs: [] };
    },
  };
  try {
    await act(async () => root.render(<StudyCharts api={api} studyId="s" runs={[]}
      selectedRunId={null} onSelectRun={() => {}} />));
    assert.match(host.textContent!, /lineage unavailable/);
    assert.doesNotMatch(host.textContent!, /No runs recorded/);
    assert.ok(host.querySelector('svg'));
    const retry = () => act(async () => host.querySelector('button')!.click());
    await retry();
    assert.match(host.textContent!, /metrics unavailable/);
    assert.match(host.textContent!, /No runs recorded/);
    assert.equal(Boolean(host.querySelector('.chart-grid')), false);
    await retry();
    assert.doesNotMatch(host.textContent!, /unavailable/);
    assert.ok(host.querySelector('.chart-grid'));
    assert.deepEqual(signals.map(s => s.aborted), [true, true, false]);
  } finally {
    await act(async () => root.unmount());
    window.close();
  }
  assert.ok(signals.every(s => s.aborted));
});
