import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import {
  MetricOverlay,
  decimateExactMinMax,
  type PreparedPoint,
} from '../src/components/MetricOverlay.js';
import type { MetricPointSummary, RunDetailResponse } from '../src/types.js';

function installDom() {
  const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>', {
    pretendToBeVisual: true,
    url: 'http://127.0.0.1:4173/',
  });
  const prev: Record<string, PropertyDescriptor | undefined> = {};
  const keys = [
    'window',
    'document',
    'Node',
    'Element',
    'HTMLElement',
    'SVGElement',
    'HTMLSelectElement',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'FocusEvent',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  for (const k of keys) prev[k] = Object.getOwnPropertyDescriptor(globalThis, k);

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    FocusEvent: dom.window.FocusEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    dom,
    host: dom.window.document.querySelector('main')!,
    restore() {
      dom.window.close();
      for (const k of keys) {
        if (prev[k]) Object.defineProperty(globalThis, k, prev[k]!);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

function makeRunDetail(
  overrides: {
    id?: string;
    name?: string;
    study_id?: string;
    protocol_epoch?: number;
    metric?: string;
    direction?: 'maximize' | 'minimize';
    dataset?: string;
    split?: string;
    evaluation?: string;
    split_digest?: string;
    split_role?: 'validation' | 'holdout' | 'test';
    ingestion?: 'pending' | 'complete' | 'error' | 'not_available';
    ingestion_error?: string | null;
    metric_error?: string;
    live?: boolean;
    step_provenance?: 'training_step' | 'observation_order';
    metrics?: MetricPointSummary[];
  } = {},
): RunDetailResponse {
  return {
    run: {
      id: overrides.id ?? 'run-base',
      study_id: overrides.study_id ?? 'study-1',
      kind: 'managed',
      evidence_provenance: 'managed',
      spec: {
        name: overrides.name ?? 'baseline-v1',
        metric: overrides.metric ?? 'val_loss',
        direction: overrides.direction ?? 'minimize',
        protocol: {
          dataset: overrides.dataset ?? 'cifar10',
          split: overrides.split ?? 'val',
          evaluation: overrides.evaluation ?? 'cross_entropy',
        },
        ...(overrides.split_digest !== undefined ? { split_digest: overrides.split_digest } : {}),
        ...(overrides.split_role !== undefined ? { split_role: overrides.split_role } : {}),
      },
      provenance: null,
      status: overrides.live ? 'active' : 'completed',
      ingestion: overrides.ingestion ?? 'complete',
      ingestion_error: overrides.ingestion_error ?? null,
      created_at: '2026-12-22T00:00:00.000Z',
      protocol_epoch: overrides.protocol_epoch ?? 1,
    },
    job: null,
    metrics: overrides.metrics ?? [],
    ...(overrides.metric_error !== undefined ? { metric_error: overrides.metric_error } : {}),
    live: overrides.live ?? false,
    step_provenance: overrides.step_provenance ?? 'training_step',
  };
}

function parsePolylinePoints(polyline: Element | null): Array<[number, number]> {
  assert.ok(polyline, 'Expected polyline element');
  const raw = polyline.getAttribute('points') ?? '';
  return raw
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(pair => {
      const [xStr, yStr] = pair.split(',');
      const x = Number(xStr);
      const y = Number(yStr);
      assert.ok(Number.isFinite(x) && Number.isFinite(y), `Expected finite SVG coords, got ${pair}`);
      return [x, y];
    });
}

test('MetricOverlay plots shared named metrics with sorted true step spacing, legend, axes, and metric picker', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);

  try {
    // Deliberately unsorted input and uneven step spacing [0, 10, 100]
    const baseline = makeRunDetail({
      id: 'run-base-01',
      name: 'Baseline ResNet',
      step_provenance: 'training_step',
      metrics: [
        { name: 'val_loss', step: 100, value: 0.4 },
        { name: 'val_loss', step: 0, value: 1.2 },
        { name: 'val_loss', step: 10, value: 0.8 },
        { name: 'train_loss', step: 0, value: 1.5 },
        { name: 'train_loss', step: 100, value: 0.25 },
        { name: 'baseline_only', step: 0, value: 99 },
      ],
    });
    const candidate = makeRunDetail({
      id: 'run-cand-02',
      name: 'Candidate Cosine',
      step_provenance: 'training_step',
      metrics: [
        { name: 'val_loss', step: 100, value: 0.3 },
        { name: 'val_loss', step: 50, value: 0.55 },
        { name: 'val_loss', step: 0, value: 1.15 },
        { name: 'train_loss', step: 0, value: 1.4 },
        { name: 'train_loss', step: 100, value: 0.2 },
        { name: 'candidate_only', step: 50, value: 42 },
      ],
    });

    await act(async () => {
      root.render(React.createElement(MetricOverlay, { baseline, candidate }));
    });

    // Legend identifies both runs by name, id, and count
    const baseLegend = env.host.querySelector('[data-testid="metric-overlay-legend-baseline"]')!.textContent ?? '';
    const candLegend = env.host.querySelector('[data-testid="metric-overlay-legend-candidate"]')!.textContent ?? '';
    assert.match(baseLegend, /Baseline ResNet/);
    assert.match(baseLegend, /run-base-01/);
    assert.match(baseLegend, /3 pts/);
    assert.match(candLegend, /Candidate Cosine/);
    assert.match(candLegend, /run-cand-02/);
    assert.match(candLegend, /3 pts/);

    // Picker contains ONLY shared named metrics, with shared primary first
    const select = env.host.querySelector<HTMLSelectElement>('select[aria-label="Overlay metric"]')!;
    assert.ok(select);
    const optionValues = [...select.options].map(o => o.value);
    assert.deepEqual(optionValues, ['val_loss', 'train_loss']);
    assert.equal(select.value, 'val_loss');

    // True step spacing: baseline steps [0, 10, 100] must place step 10 at 10% of the X range, not 50%
    const basePts = parsePolylinePoints(env.host.querySelector('polyline[data-series="baseline"]'));
    assert.equal(basePts.length, 3);
    assert.ok(basePts[0]![0] < basePts[1]![0] && basePts[1]![0] < basePts[2]![0], 'Points must be sorted ascending by step');
    const ratioStep10 = (basePts[1]![0] - basePts[0]![0]) / (basePts[2]![0] - basePts[0]![0]);
    assert.ok(Math.abs(ratioStep10 - 0.1) < 0.01, `Expected step 10 at ~10% of X span, got ${ratioStep10}`);

    const candPts = parsePolylinePoints(env.host.querySelector('polyline[data-series="candidate"]'));
    assert.equal(candPts.length, 3);
    const ratioStep50 = (candPts[1]![0] - candPts[0]![0]) / (candPts[2]![0] - candPts[0]![0]);
    assert.ok(Math.abs(ratioStep50 - 0.5) < 0.01, `Expected step 50 at ~50% of X span, got ${ratioStep50}`);

    // Axes and disclaimer present, no comparability verdicts
    assert.ok(env.host.querySelectorAll('.metric-overlay-y-tick').length >= 3);
    assert.ok(env.host.querySelectorAll('.metric-overlay-x-tick').length >= 2);
    assert.equal(env.host.querySelector('[data-testid="metric-overlay-x-axis-label"]')?.textContent, 'Training step');
    assert.match(env.host.textContent ?? '', /does not establish comparability/i);

    // Switch metric via picker to train_loss
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(env.dom.window.HTMLSelectElement.prototype, 'value')!.set!;
      setter.call(select, 'train_loss');
      select.dispatchEvent(new env.dom.window.Event('change', { bubbles: true }));
    });
    assert.equal(select.value, 'train_loss');
    const switchedBasePts = parsePolylinePoints(env.host.querySelector('polyline[data-series="baseline"]'));
    assert.equal(switchedBasePts.length, 2);
    assert.match(env.host.querySelector('[data-testid="metric-overlay-readout"]')?.textContent ?? '', /0\.25/);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('MetricOverlay supports hover and keyboard inspection without fabricating missing steps or smoothing duplicates', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);

  try {
    // Baseline has steps [0, 10, 20] (with duplicate at step 10); candidate has steps [0, 15, 20]
    const baseline = makeRunDetail({
      id: 'run-b',
      name: 'Base',
      metrics: [
        { name: 'val_loss', step: 0, value: 1.0 },
        { name: 'val_loss', step: 10, value: 0.7 },
        { name: 'val_loss', step: 10, value: 0.65 },
        { name: 'val_loss', step: 20, value: 0.5 },
      ],
    });
    const candidate = makeRunDetail({
      id: 'run-c',
      name: 'Cand',
      metrics: [
        { name: 'val_loss', step: 0, value: 0.95 },
        { name: 'val_loss', step: 15, value: 0.52 },
        { name: 'val_loss', step: 20, value: 0.41 },
      ],
    });

    await act(async () => {
      root.render(React.createElement(MetricOverlay, { baseline, candidate }));
    });

    const svg = env.host.querySelector<SVGSVGElement>('[data-testid="metric-overlay-svg"]')!;
    const readout = () => env.host.querySelector('[data-testid="metric-overlay-readout"]')!.textContent ?? '';
    const baseReadout = () => env.host.querySelector('[data-testid="metric-overlay-readout-baseline"]')!.textContent ?? '';
    const candReadout = () => env.host.querySelector('[data-testid="metric-overlay-readout-candidate"]')!.textContent ?? '';

    // Focus activates keyboard inspection at the last recorded step (20)
    assert.equal(svg.getAttribute('tabindex'), '0');
    await act(async () => {
      svg.dispatchEvent(new env.dom.window.FocusEvent('focusin', { bubbles: true }));
    });
    assert.ok(env.host.querySelector('[data-testid="metric-overlay-crosshair"]'));
    assert.match(readout(), /Step 20/);
    assert.match(baseReadout(), /0\.5/);
    assert.match(candReadout(), /0\.41/);

    // ArrowLeft moves to step 15 where ONLY candidate recorded a measurement
    await act(async () => {
      svg.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    });
    assert.match(readout(), /Step 15/);
    assert.match(baseReadout(), /not recorded/);
    assert.match(candReadout(), /0\.52/);

    // ArrowLeft moves to step 10 where ONLY baseline recorded (2 duplicate samples, shown without averaging)
    await act(async () => {
      svg.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    });
    assert.match(readout(), /Step 10/);
    assert.match(baseReadout(), /0\.7, 0\.65 \(2 samples\)/);
    assert.match(candReadout(), /not recorded/);

    // Home jumps to step 0, Escape clears active inspection
    await act(async () => {
      svg.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    });
    assert.match(readout(), /Step 0/);

    await act(async () => {
      svg.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    assert.equal(Boolean(env.host.querySelector('[data-testid="metric-overlay-crosshair"]')), false);
    assert.match(readout(), /Latest recorded/);

    // Pointer hover with mocked bounding rect snaps to step 15 (~75% across plot width)
    svg.getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 560,
        height: 224,
        right: 560,
        bottom: 224,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    const xForStep15 = 68 + 0.75 * (560 - 68 - 18);
    await act(async () => {
      svg.dispatchEvent(new env.dom.window.MouseEvent('mousemove', { clientX: xForStep15, bubbles: true }));
    });
    assert.match(readout(), /Step 15/);
    assert.match(baseReadout(), /not recorded/);
    assert.match(candReadout(), /0\.52/);

    await act(async () => {
      svg.dispatchEvent(new env.dom.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: env.host }));
    });
    assert.equal(Boolean(env.host.querySelector('[data-testid="metric-overlay-crosshair"]')), false);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('MetricOverlay distinguishes observation_order from training_step and blocks mismatched provenance', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);

  try {
    const obsBase = makeRunDetail({
      id: 'run-obs-1',
      name: 'Regex Base',
      step_provenance: 'observation_order',
      metrics: [
        { name: 'val_loss', step: 1, value: 0.9 },
        { name: 'val_loss', step: 2, value: 0.7 },
      ],
    });
    const obsCand = makeRunDetail({
      id: 'run-obs-2',
      name: 'Regex Cand',
      step_provenance: 'observation_order',
      metrics: [
        { name: 'val_loss', step: 1, value: 0.85 },
        { name: 'val_loss', step: 2, value: 0.62 },
      ],
    });

    await act(async () => {
      root.render(React.createElement(MetricOverlay, { baseline: obsBase, candidate: obsCand }));
    });

    assert.equal(env.host.querySelector('[data-testid="metric-overlay-provenance"]')?.textContent, 'Observation order');
    assert.equal(
      env.host.querySelector('[data-testid="metric-overlay-x-axis-label"]')?.textContent,
      'Observation order (index)',
    );
    assert.match(env.host.querySelector('[data-testid="metric-overlay-notices"]')?.textContent ?? '', /observation order/i);
    assert.match(env.host.querySelector('[data-testid="metric-overlay-readout"]')?.textContent ?? '', /@ observation 2/);

    // Mismatched step_provenance must block overlay
    const stepCand = makeRunDetail({
      id: 'run-step-2',
      name: 'Structured Cand',
      step_provenance: 'training_step',
      metrics: [
        { name: 'val_loss', step: 1, value: 0.85 },
        { name: 'val_loss', step: 2, value: 0.62 },
      ],
    });

    await act(async () => {
      root.render(React.createElement(MetricOverlay, { baseline: obsBase, candidate: stepCand }));
    });
    assert.equal(Boolean(env.host.querySelector('[data-testid="metric-overlay-svg"]')), false);
    assert.match(env.host.querySelector('[data-testid="metric-overlay-guard"]')?.textContent ?? '', /X-axis provenance mismatch/i);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('MetricOverlay guards mismatched study, protocol, epoch, split_digest, same-run, and ingestion errors', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);

  const pts: MetricPointSummary[] = [
    { name: 'val_loss', step: 0, value: 1.0 },
    { name: 'val_loss', step: 10, value: 0.5 },
  ];

  const cases: Array<{ label: string; baseline: RunDetailResponse; candidate: RunDetailResponse; expectPattern: RegExp }> = [
    {
      label: 'same run',
      baseline: makeRunDetail({ id: 'run-1', metrics: pts }),
      candidate: makeRunDetail({ id: 'run-1', metrics: pts }),
      expectPattern: /same run/i,
    },
    {
      label: 'unknown step provenance',
      baseline: { ...makeRunDetail({ id: 'a', metrics: pts }), step_provenance: undefined },
      candidate: makeRunDetail({ id: 'b', metrics: pts }),
      expectPattern: /axis for the baseline/i,
    },
    {
      label: 'both axes unknown',
      baseline: { ...makeRunDetail({ id: 'a', metrics: pts }), step_provenance: undefined },
      candidate: { ...makeRunDetail({ id: 'b', metrics: pts }), step_provenance: undefined },
      expectPattern: /axis for both runs/i,
    },
    {
      label: 'mismatched study',
      baseline: makeRunDetail({ id: 'run-1', study_id: 'study-a', metrics: pts }),
      candidate: makeRunDetail({ id: 'run-2', study_id: 'study-b', metrics: pts }),
      expectPattern: /Study mismatch/i,
    },
    {
      label: 'mismatched protocol_epoch',
      baseline: makeRunDetail({ id: 'run-1', protocol_epoch: 1, metrics: pts }),
      candidate: makeRunDetail({ id: 'run-2', protocol_epoch: 2, metrics: pts }),
      expectPattern: /Protocol epoch mismatch/i,
    },
    {
      label: 'mismatched protocol dataset/split/eval',
      baseline: makeRunDetail({ id: 'run-1', dataset: 'cifar10', split: 'val', evaluation: 'top1', metrics: pts }),
      candidate: makeRunDetail({ id: 'run-2', dataset: 'cifar100', split: 'val', evaluation: 'top1', metrics: pts }),
      expectPattern: /Protocol dataset mismatch/i,
    },
    {
      label: 'mismatched split_digest',
      baseline: makeRunDetail({ id: 'run-1', split_digest: 'aaa111', metrics: pts }),
      candidate: makeRunDetail({ id: 'run-2', split_digest: 'bbb222', metrics: pts }),
      expectPattern: /Split digest mismatch/i,
    },
    {
      label: 'ingestion error',
      baseline: makeRunDetail({ id: 'run-1', metrics: pts }),
      candidate: makeRunDetail({ id: 'run-2', ingestion: 'error', ingestion_error: 'Malformed JSONL at line 4', metrics: pts }),
      expectPattern: /Malformed JSONL at line 4/,
    },
  ];

  try {
    for (const c of cases) {
      await act(async () => {
        root.render(React.createElement(MetricOverlay, { baseline: c.baseline, candidate: c.candidate }));
      });
      assert.equal(Boolean(env.host.querySelector('[data-testid="metric-overlay-svg"]')), false, `${c.label} must not render chart SVG`);
      const guard = env.host.querySelector('[data-testid="metric-overlay-guard"]');
      assert.ok(guard, `${c.label} must render guard block`);
      assert.match(guard.textContent ?? '', c.expectPattern, `${c.label} guard message mismatch`);
    }
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('MetricOverlay guards empty, invalid, flat (including zero), and sparse single-point / disjoint series', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);

  try {
    // 1. Disjoint metric names (empty shared set)
    await act(async () => {
      root.render(
        React.createElement(MetricOverlay, {
          baseline: makeRunDetail({ id: 'r1', metrics: [{ name: 'val_loss', step: 1, value: 0.5 }] }),
          candidate: makeRunDetail({ id: 'r2', metrics: [{ name: 'val_acc', step: 1, value: 0.9 }] }),
        }),
      );
    });
    assert.equal(Boolean(env.host.querySelector('[data-testid="metric-overlay-svg"]')), false);
    assert.match(env.host.querySelector('[data-testid="metric-overlay-empty"]')?.textContent ?? '', /No shared named metrics/i);

    // 2. All-invalid points
    await act(async () => {
      root.render(
        React.createElement(MetricOverlay, {
          baseline: makeRunDetail({
            id: 'r1',
            metrics: [{ name: 'val_loss', step: Number.NaN, value: 0.5 }, { name: 'val_loss', step: 1, value: Number.POSITIVE_INFINITY }],
          }),
          candidate: makeRunDetail({
            id: 'r2',
            metrics: [{ name: 'val_loss', step: 1, value: 0.4 }],
          }),
        }),
      );
    });
    assert.equal(Boolean(env.host.querySelector('[data-testid="metric-overlay-svg"]')), false);
    assert.match(env.host.querySelector('[data-testid="metric-overlay-empty"]')?.textContent ?? '', /2 invalid excluded/i);

    // 3. Flat series with genuine 0 + mixed invalid point filtered
    await act(async () => {
      root.render(
        React.createElement(MetricOverlay, {
          baseline: makeRunDetail({
            id: 'r1',
            metrics: [
              { name: 'val_loss', step: 0, value: 0 },
              { name: 'val_loss', step: 10, value: 0 },
              { name: 'val_loss', step: 20, value: Number.NaN },
            ],
          }),
          candidate: makeRunDetail({
            id: 'r2',
            metrics: [
              { name: 'val_loss', step: 0, value: 0 },
              { name: 'val_loss', step: 10, value: 0 },
            ],
          }),
        }),
      );
    });
    const flatBasePts = parsePolylinePoints(env.host.querySelector('polyline[data-series="baseline"]'));
    assert.equal(flatBasePts.length, 2);
    assert.equal(flatBasePts[0]![1], flatBasePts[1]![1]);
    const notices = env.host.querySelector('[data-testid="metric-overlay-notices"]')?.textContent ?? '';
    assert.match(notices, /All recorded val_loss values equal 0/i);
    assert.match(notices, /Excluded non-finite or malformed samples \(1 from baseline\)/i);

    // 4. Sparse single-point runs at identical step (must not fabricate polylines or fake neighbor X ticks)
    await act(async () => {
      root.render(
        React.createElement(MetricOverlay, {
          baseline: makeRunDetail({ id: 'r1', metrics: [{ name: 'val_loss', step: 50, value: 0.6 }] }),
          candidate: makeRunDetail({ id: 'r2', metrics: [{ name: 'val_loss', step: 50, value: 0.45 }] }),
        }),
      );
    });
    assert.equal(Boolean(env.host.querySelector('polyline[data-series="baseline"]')), false);
    assert.equal(Boolean(env.host.querySelector('polyline[data-series="candidate"]')), false);
    assert.equal(env.host.querySelectorAll('.metric-overlay-x-tick').length, 1);
    assert.equal(env.host.querySelector('.metric-overlay-x-tick text')?.textContent, '50');
    assert.match(env.host.querySelector('[data-testid="metric-overlay-notices"]')?.textContent ?? '', /single recorded observation/i);

    // 5. Disjoint step ranges (baseline 0..10, candidate 100..120)
    await act(async () => {
      root.render(
        React.createElement(MetricOverlay, {
          baseline: makeRunDetail({
            id: 'r1',
            metrics: [
              { name: 'val_loss', step: 0, value: 1.0 },
              { name: 'val_loss', step: 10, value: 0.8 },
            ],
          }),
          candidate: makeRunDetail({
            id: 'r2',
            metrics: [
              { name: 'val_loss', step: 100, value: 0.4 },
              { name: 'val_loss', step: 120, value: 0.35 },
            ],
          }),
        }),
      );
    });
    assert.match(
      env.host.querySelector('[data-testid="metric-overlay-notices"]')?.textContent ?? '',
      /ranges do not overlap/i,
    );
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});

test('MetricOverlay bounds DOM and preserves exact extrema on large series without smoothing or fabricated values', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(env.host);

  try {
    const N = 12_000;
    const baseMetrics: MetricPointSummary[] = [];
    const candMetrics: MetricPointSummary[] = [];
    const candPointSet = new Set<string>();

    for (let i = 0; i < N; i += 1) {
      const bVal = 1.0 + (i % 7) * 0.01;
      let cVal = 0.8 + (i % 5) * 0.01;
      if (i === 3210) cVal = 0.001; // exact trough
      if (i === 6543) cVal = 99.75; // exact spike
      baseMetrics.push({ name: 'train_loss', step: i, value: bVal });
      candMetrics.push({ name: 'train_loss', step: i, value: cVal });
      candPointSet.add(`${i}:${cVal}`);
    }

    // Verify pure decimation function directly: only exact input points, preserves spike/trough/endpoints
    const sortedCand: PreparedPoint[] = candMetrics.map(p => ({ step: p.step, value: p.value }));
    const decimated = decimateExactMinMax(sortedCand);
    assert.equal(decimated.decimated, true);
    assert.ok(decimated.points.length <= 400, `Expected <= 400 decimated vertices, got ${decimated.points.length}`);
    assert.equal(decimated.points[0]!.step, 0);
    assert.equal(decimated.points[decimated.points.length - 1]!.step, N - 1);
    assert.ok(
      decimated.points.some(p => p.step === 6543 && p.value === 99.75),
      'Exact spike must be preserved without smoothing',
    );
    assert.ok(
      decimated.points.some(p => p.step === 3210 && p.value === 0.001),
      'Exact trough must be preserved without smoothing',
    );
    for (const pt of decimated.points) {
      assert.ok(candPointSet.has(`${pt.step}:${pt.value}`), `Decimated point (${pt.step}, ${pt.value}) must be an exact recorded input point`);
    }

    await act(async () => {
      root.render(
        React.createElement(MetricOverlay, {
          baseline: makeRunDetail({ id: 'r-large-b', name: 'Large Base', metrics: baseMetrics }),
          candidate: makeRunDetail({ id: 'r-large-c', name: 'Large Cand', metrics: candMetrics }),
        }),
      );
    });

    const baseRendered = parsePolylinePoints(env.host.querySelector('polyline[data-series="baseline"]'));
    const candRendered = parsePolylinePoints(env.host.querySelector('polyline[data-series="candidate"]'));
    assert.ok(baseRendered.length <= 400);
    assert.ok(candRendered.length <= 400);
    // Markers stay bounded (only latest endpoint marker per dense series)
    assert.equal(env.host.querySelectorAll('[data-markers="baseline"] path').length, 1);
    assert.equal(env.host.querySelectorAll('[data-markers="candidate"] circle').length, 1);
    assert.match(
      env.host.querySelector('[data-testid="metric-overlay-notices"]')?.textContent ?? '',
      /recorded endpoints and extrema/i,
    );

    // Keyboard navigation still reaches first and last exact steps cleanly
    const svg = env.host.querySelector<SVGSVGElement>('[data-testid="metric-overlay-svg"]')!;
    await act(async () => {
      svg.dispatchEvent(new env.dom.window.FocusEvent('focusin', { bubbles: true }));
      svg.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    });
    assert.match(env.host.querySelector('[data-testid="metric-overlay-readout"]')?.textContent ?? '', /Step 0/);

    await act(async () => {
      svg.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    });
    assert.match(env.host.querySelector('[data-testid="metric-overlay-readout"]')?.textContent ?? '', /Step 11999/);
    await act(async () => {
      svg.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    assert.match(env.host.querySelector('[data-testid="metric-overlay-readout"]')?.textContent ?? '', /Step 11998/);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
