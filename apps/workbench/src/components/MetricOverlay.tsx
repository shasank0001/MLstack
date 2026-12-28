import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { MetricPointSummary, RunDetailResponse } from '../types.js';

export interface MetricOverlayProps {
  baseline: RunDetailResponse;
  candidate: RunDetailResponse;
}

export type StepProvenance = 'training_step' | 'observation_order';

export interface PreparedPoint {
  step: number;
  value: number;
}

export interface DecimatedSeries {
  points: PreparedPoint[];
  decimated: boolean;
  originalCount: number;
}

export interface OverlayGuard {
  kind: 'mismatch' | 'ingestion_error' | 'empty';
  title: string;
  reasons: string[];
}

const SVG_HEIGHT = 224;
const PAD = { l: 68, r: 29, t: 16, b: 44 };
const PLOT_H = SVG_HEIGHT - PAD.t - PAD.b;

const SPARSE_MARKER_LIMIT = 40;
const MAX_RENDER_POINTS = 400;
const DECIMATION_BUCKETS = 100;

function normalizeProvenance(raw: unknown): StepProvenance | 'invalid' {
  if (raw === 'training_step' || raw === 'observation_order') return raw;
  return 'invalid';
}

function isValidPoint(pt: unknown): pt is MetricPointSummary {
  if (!pt || typeof pt !== 'object') return false;
  const candidate = pt as Partial<MetricPointSummary>;
  return (
    typeof candidate.name === 'string' &&
    candidate.name.trim().length > 0 &&
    typeof candidate.step === 'number' &&
    Number.isFinite(candidate.step) && Math.abs(candidate.step) <= Number.MAX_SAFE_INTEGER &&
    typeof candidate.value === 'number' &&
    Number.isFinite(candidate.value)
  );
}

function cleanExponential(raw: string): string {
  return raw.replace(/\.?0+e/, 'e').replace('e+', 'e');
}

export function formatAxisValue(v: number): string {
  if (!Number.isFinite(v)) return '—';
  if (v === 0 || Object.is(v, -0)) return '0';
  const abs = Math.abs(v);
  if (abs >= 1e6 || abs < 1e-3) return cleanExponential(v.toExponential(2));
  if (abs >= 1000) return Number(v.toFixed(1)).toString();
  if (abs >= 10) return Number(v.toFixed(2)).toString();
  return Number(v.toFixed(4)).toString();
}

export function formatInspectValue(v: number): string {
  if (!Number.isFinite(v)) return '—';
  if (v === 0 || Object.is(v, -0)) return '0';
  const abs = Math.abs(v);
  if (abs >= 1e7 || abs < 1e-4) return cleanExponential(v.toExponential(4));
  if (abs >= 1000) return Number(v.toFixed(3)).toString();
  return Number(v.toFixed(6)).toString();
}

export function formatStepValue(step: number): string {
  if (!Number.isFinite(step)) return '—';
  if (step === 0 || Object.is(step, -0)) return '0';
  if (Number.isInteger(step)) return String(step);
  return Number(step.toFixed(4)).toString();
}

function extractValidMetrics(detail: RunDetailResponse): {
  byName: Map<string, PreparedPoint[]>;
  invalidCount: number;
} {
  const raw = Array.isArray(detail?.metrics) ? detail.metrics : [];
  const byName = new Map<string, PreparedPoint[]>();
  let invalidCount = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const pt = raw[i];
    if (!isValidPoint(pt)) {
      invalidCount += 1;
      continue;
    }
    const name = pt.name;
    let list = byName.get(name);
    if (!list) {
      list = [];
      byName.set(name, list);
    }
    list.push({ step: pt.step, value: pt.value });
  }

  for (const list of byName.values()) {
    list.sort((a, b) => a.step - b.step);
  }

  return { byName, invalidCount };
}

/**
 * Exact min-max bucket decimation for large series: preserves only real,
 * unmodified recorded points (first, min, max, last per bucket) with zero
 * smoothing or interpolation.
 */
export function decimateExactMinMax(
  sorted: PreparedPoint[],
  maxPoints = MAX_RENDER_POINTS,
  buckets = DECIMATION_BUCKETS,
): DecimatedSeries {
  const n = sorted.length;
  if (n <= maxPoints) {
    return { points: sorted, decimated: false, originalCount: n };
  }

  const firstStep = sorted[0]!.step;
  const lastStep = sorted[n - 1]!.step;
  const span = lastStep - firstStep;

  if (span <= 0) {
    let minIdx = 0;
    let maxIdx = 0;
    for (let i = 1; i < n; i += 1) {
      const val = sorted[i]!.value;
      if (val < sorted[minIdx]!.value) minIdx = i;
      if (val > sorted[maxIdx]!.value) maxIdx = i;
    }
    const indices = [...new Set([0, minIdx, maxIdx, n - 1])].sort((a, b) => a - b);
    return {
      points: indices.map(i => sorted[i]!),
      decimated: true,
      originalCount: n,
    };
  }

  const bucketCount = Math.max(1, Math.min(buckets, Math.floor(maxPoints / 4)));
  const bFirst = new Int32Array(bucketCount).fill(-1);
  const bLast = new Int32Array(bucketCount).fill(-1);
  const bMin = new Int32Array(bucketCount).fill(-1);
  const bMax = new Int32Array(bucketCount).fill(-1);

  for (let i = 0; i < n; i += 1) {
    const pt = sorted[i]!;
    const rawBucket = Math.floor(((pt.step - firstStep) / span) * bucketCount);
    const b = rawBucket < 0 ? 0 : rawBucket >= bucketCount ? bucketCount - 1 : rawBucket;
    if (bFirst[b] === -1) {
      bFirst[b] = i;
      bLast[b] = i;
      bMin[b] = i;
      bMax[b] = i;
    } else {
      bLast[b] = i;
      if (pt.value < sorted[bMin[b]!]!.value) bMin[b] = i;
      if (pt.value > sorted[bMax[b]!]!.value) bMax[b] = i;
    }
  }

  const kept = new Set<number>();
  for (let b = 0; b < bucketCount; b += 1) {
    if (bFirst[b] === -1) continue;
    kept.add(bFirst[b]!);
    kept.add(bMin[b]!);
    kept.add(bMax[b]!);
    kept.add(bLast[b]!);
  }
  kept.add(0);
  kept.add(n - 1);

  const ordered = [...kept].sort((a, b) => a - b);
  return {
    points: ordered.map(i => sorted[i]!),
    decimated: true,
    originalCount: n,
  };
}

function mergeUniqueSteps(a: PreparedPoint[], b: PreparedPoint[]): number[] {
  const out: number[] = [];
  let i = 0;
  let j = 0;
  let last = Number.NaN;

  while (i < a.length || j < b.length) {
    let next: number;
    if (i < a.length && (j >= b.length || a[i]!.step <= b[j]!.step)) {
      next = a[i]!.step;
      i += 1;
    } else {
      next = b[j]!.step;
      j += 1;
    }
    if (next !== last) {
      out.push(next);
      last = next;
    }
  }
  return out;
}

function findNearestStep(sortedSteps: number[], target: number): number | null {
  const n = sortedSteps.length;
  if (n === 0) return null;
  if (target <= sortedSteps[0]!) return sortedSteps[0]!;
  if (target >= sortedSteps[n - 1]!) return sortedSteps[n - 1]!;

  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedSteps[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  const right = sortedSteps[lo]!;
  const left = sortedSteps[lo - 1]!;
  return Math.abs(target - left) <= Math.abs(right - target) ? left : right;
}

function valuesAtStep(sorted: PreparedPoint[], step: number): number[] {
  const n = sorted.length;
  if (n === 0) return [];
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]!.step < step) lo = mid + 1;
    else hi = mid;
  }
  const values: number[] = [];
  for (let i = lo; i < n && sorted[i]!.step === step; i += 1) {
    values.push(sorted[i]!.value);
  }
  return values;
}

function formatValuesSummary(values: number[]): string {
  if (values.length === 0) return 'not recorded';
  if (values.length === 1) return formatInspectValue(values[0]!);
  if (values.length === 2) {
    return `${formatInspectValue(values[0]!)}, ${formatInspectValue(values[1]!)} (2 samples)`;
  }
  return `${formatInspectValue(values[0]!)} … ${formatInspectValue(values[values.length - 1]!)} (${values.length} samples)`;
}

function computeMinMax(points: PreparedPoint[]): { minX: number; maxX: number; minY: number; maxY: number } {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i]!;
    if (pt.step < minX) minX = pt.step;
    if (pt.step > maxX) maxX = pt.step;
    if (pt.value < minY) minY = pt.value;
    if (pt.value > maxY) maxY = pt.value;
  }
  return { minX, maxX, minY, maxY };
}

function buildXTicks(minX: number, maxX: number, allStepsInteger: boolean): number[] {
  if (minX === maxX) return [minX];
  const span = maxX - minX;
  if (allStepsInteger && span <= 4) {
    const out: number[] = [];
    for (let s = minX; s <= maxX; s += 1) out.push(s);
    return out;
  }
  const ticks: number[] = [];
  for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
    const raw = minX + frac * span;
    const val = allStepsInteger ? Math.round(raw) : raw;
    if (ticks.length === 0 || ticks[ticks.length - 1] !== val) {
      ticks.push(val);
    }
  }
  return ticks;
}

function evaluateGuards(baseline: RunDetailResponse, candidate: RunDetailResponse): {
  blocking: OverlayGuard | null;
  provenance: StepProvenance;
  caveats: string[];
} {
  const bRun = baseline?.run;
  const cRun = candidate?.run;
  const caveats: string[] = [];

  if (!bRun || !cRun || !bRun.spec || !cRun.spec) {
    return {
      blocking: {
        kind: 'empty',
        title: 'Overlay unavailable',
        reasons: ['Run detail metadata is incomplete for baseline or candidate.'],
      },
      provenance: 'training_step',
      caveats,
    };
  }

  const mismatchReasons: string[] = [];
  function affectedRuns(baselineMissing: boolean, candidateMissing: boolean) {
    return baselineMissing && candidateMissing ? 'both runs' : baselineMissing ? 'the baseline' : 'the candidate';
  }

  if (bRun.id === cRun.id) {
    mismatchReasons.push(`Baseline and candidate refer to the same run (${bRun.id}). Select two distinct runs.`);
  }

  if (bRun.study_id !== cRun.study_id) {
    mismatchReasons.push(`Study mismatch: baseline is in "${bRun.study_id}" while candidate is in "${cRun.study_id}".`);
  }

  const bEpoch = bRun.protocol_epoch ?? 1;
  const cEpoch = cRun.protocol_epoch ?? 1;
  if (bEpoch !== cEpoch) {
    mismatchReasons.push(`Protocol epoch mismatch: baseline is epoch ${bEpoch} while candidate is epoch ${cEpoch}.`);
  }

  const bProto = bRun.spec.protocol;
  const cProto = cRun.spec.protocol;
  for (const field of ['dataset', 'split', 'evaluation'] as const) {
    const bv = typeof bProto?.[field] === 'string' ? bProto[field].trim() : '';
    const cv = typeof cProto?.[field] === 'string' ? cProto[field].trim() : '';
    if (!bv || !cv) {
      mismatchReasons.push(`Missing protocol ${field} identity for ${affectedRuns(!bv, !cv)}.`);
    } else if (bv !== cv) {
      mismatchReasons.push(`Protocol ${field} mismatch: baseline "${bv}" vs candidate "${cv}".`);
    }
  }

  if (bRun.spec.split_digest && cRun.spec.split_digest && bRun.spec.split_digest !== cRun.spec.split_digest) {
    mismatchReasons.push(
      `Split digest mismatch: baseline "${bRun.spec.split_digest}" vs candidate "${cRun.spec.split_digest}".`,
    );
  } else if (Boolean(bRun.spec.split_digest) !== Boolean(cRun.spec.split_digest)) {
    caveats.push('Only one run declares a split_digest.');
  }

  if (bRun.spec.split_role && cRun.spec.split_role && bRun.spec.split_role !== cRun.spec.split_role) {
    mismatchReasons.push(
      `Split role mismatch: baseline "${bRun.spec.split_role}" vs candidate "${cRun.spec.split_role}".`,
    );
  }

  const bProv = normalizeProvenance(baseline.step_provenance);
  const cProv = normalizeProvenance(candidate.step_provenance);
  if (bProv === 'invalid' || cProv === 'invalid') {
    mismatchReasons.push(
      `Unknown horizontal axis for ${affectedRuns(bProv === 'invalid', cProv === 'invalid')}. Each run needs to identify training steps or observation order before the curves can be aligned.`,
    );
  } else if (bProv !== cProv) {
    mismatchReasons.push(
      `X-axis provenance mismatch: baseline uses ${bProv === 'observation_order' ? 'observation order' : 'training step'} while candidate uses ${cProv === 'observation_order' ? 'observation order' : 'training step'}.`,
    );
  }

  if (mismatchReasons.length > 0) {
    return {
      blocking: {
        kind: 'mismatch',
        title: 'Curves not overlaid due to run or axis mismatch',
        reasons: mismatchReasons,
      },
      provenance: bProv === 'observation_order' ? 'observation_order' : 'training_step',
      caveats,
    };
  }

  const ingestionReasons: string[] = [];
  if (bRun.ingestion === 'error' || baseline.metric_error) {
    ingestionReasons.push(
      `Baseline (${bRun.spec.name}, ${bRun.id}): ${bRun.ingestion_error ?? baseline.metric_error ?? 'metric ingestion error'}`,
    );
  }
  if (cRun.ingestion === 'error' || candidate.metric_error) {
    ingestionReasons.push(
      `Candidate (${cRun.spec.name}, ${cRun.id}): ${cRun.ingestion_error ?? candidate.metric_error ?? 'metric ingestion error'}`,
    );
  }
  if (ingestionReasons.length > 0) {
    return {
      blocking: {
        kind: 'ingestion_error',
        title: 'Curves unavailable due to metric ingestion error',
        reasons: ingestionReasons,
      },
      provenance: bProv === 'observation_order' ? 'observation_order' : 'training_step',
      caveats,
    };
  }

  return {
    blocking: null,
    provenance: bProv === 'observation_order' ? 'observation_order' : 'training_step',
    caveats,
  };
}

function diamondPath(cx: number, cy: number, r: number): string {
  return `M ${cx.toFixed(1)} ${(cy - r).toFixed(1)} L ${(cx + r).toFixed(1)} ${cy.toFixed(1)} L ${cx.toFixed(1)} ${(cy + r).toFixed(1)} L ${(cx - r).toFixed(1)} ${cy.toFixed(1)} Z`;
}

function truncateLabel(label: string, maxLen = 24): string {
  return label.length > maxLen ? `${label.slice(0, maxLen - 1)}…` : label;
}

const BaselineSwatch: React.FC = () => (
  <svg className="metric-overlay-swatch" width="22" height="12" viewBox="0 0 22 12" aria-hidden="true">
    <line
      x1="1"
      y1="6"
      x2="21"
      y2="6"
      className="metric-overlay-baseline-line"
      strokeWidth="2"
      strokeDasharray="4 3"
    />
    <path d={diamondPath(11, 6, 3.2)} className="metric-overlay-baseline-marker" strokeWidth="1.5" />
  </svg>
);

const CandidateSwatch: React.FC = () => (
  <svg className="metric-overlay-swatch" width="22" height="12" viewBox="0 0 22 12" aria-hidden="true">
    <line x1="1" y1="6" x2="21" y2="6" className="metric-overlay-candidate-line" strokeWidth="2.4" />
    <circle cx="11" cy="6" r="3.2" className="metric-overlay-candidate-marker" />
  </svg>
);

export const MetricOverlay: React.FC<MetricOverlayProps> = ({ baseline, candidate }) => {
  const pickerId = useId();
  const descId = useId();
  const svgRef = useRef<SVGSVGElement | null>(null);

  const [chartWidth, setChartWidth] = useState(560);
  const plotWidth = chartWidth - PAD.l - PAD.r;
  const guardResult = useMemo(() => evaluateGuards(baseline, candidate), [baseline, candidate]);
  const baseExtracted = useMemo(() => extractValidMetrics(baseline), [baseline]);
  const candExtracted = useMemo(() => extractValidMetrics(candidate), [candidate]);

  const sharedMetrics = useMemo(() => {
    const names: string[] = [];
    for (const name of baseExtracted.byName.keys()) {
      if (candExtracted.byName.has(name)) names.push(name);
    }
    const basePrimary = baseline?.run?.spec?.metric;
    const candPrimary = candidate?.run?.spec?.metric;
    const sharedPrimary = basePrimary && basePrimary === candPrimary ? basePrimary : null;

    names.sort((a, b) => {
      if (sharedPrimary) {
        if (a === sharedPrimary) return -1;
        if (b === sharedPrimary) return 1;
      }
      if (basePrimary) {
        if (a === basePrimary) return -1;
        if (b === basePrimary) return 1;
      }
      if (candPrimary) {
        if (a === candPrimary) return -1;
        if (b === candPrimary) return 1;
      }
      return a.localeCompare(b);
    });
    return names;
  }, [baseExtracted.byName, candExtracted.byName, baseline?.run?.spec?.metric, candidate?.run?.spec?.metric]);

  const [selectedMetric, setSelectedMetric] = useState<string>(() => sharedMetrics[0] ?? '');
  const activeMetric = sharedMetrics.includes(selectedMetric) ? selectedMetric : (sharedMetrics[0] ?? null);

  const [inspectedStep, setInspectedStep] = useState<number | null>(null);
  const [inspectSource, setInspectSource] = useState<'pointer' | 'keyboard' | null>(null);
  const [emaAlpha, setEmaAlpha] = useState<number>(0);
  const [logScale, setLogScale] = useState<boolean>(false);

  const baseRunId = baseline?.run?.id ?? '';
  const candRunId = candidate?.run?.id ?? '';

  useEffect(() => {
    setInspectedStep(null);
    setInspectSource(null);
  }, [baseRunId, candRunId, activeMetric]);

  const baseSorted = useMemo(
    () => (activeMetric ? (baseExtracted.byName.get(activeMetric) ?? []) : []),
    [activeMetric, baseExtracted.byName],
  );
  const candSorted = useMemo(
    () => (activeMetric ? (candExtracted.byName.get(activeMetric) ?? []) : []),
    [activeMetric, candExtracted.byName],
  );

  const baseDisplay = useMemo(() => decimateExactMinMax(baseSorted), [baseSorted]);
  const candDisplay = useMemo(() => decimateExactMinMax(candSorted), [candSorted]);

  const computeEma = (pts: PreparedPoint[], alpha: number): PreparedPoint[] => {
    if (alpha <= 0 || pts.length < 2) return pts;
    const out: PreparedPoint[] = [];
    let s = pts[0]!.value;
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i]!;
      s = i === 0 ? p.value : alpha * s + (1 - alpha) * p.value;
      out.push({ step: p.step, value: s });
    }
    return out;
  };
  const baseEmaPoints = useMemo(
    () => (emaAlpha > 0 ? decimateExactMinMax(computeEma(baseSorted, emaAlpha)).points : null),
    [baseSorted, emaAlpha],
  );
  const candEmaPoints = useMemo(
    () => (emaAlpha > 0 ? decimateExactMinMax(computeEma(candSorted, emaAlpha)).points : null),
    [candSorted, emaAlpha],
  );

  const allUniqueSteps = useMemo(() => mergeUniqueSteps(baseSorted, candSorted), [baseSorted, candSorted]);
  // Keep SVG units close to CSS pixels so labels stay readable on a narrow monitor.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width) setChartWidth(Math.max(275, Math.round(entry.contentRect.width)));
    });
    observer.observe(svg);
    return () => observer.disconnect();
  }, [activeMetric, guardResult.blocking]);

  const bBounds = useMemo(() => computeMinMax(baseSorted), [baseSorted]);
  const cBounds = useMemo(() => computeMinMax(candSorted), [candSorted]);
  const allStepsInteger = useMemo(() => allUniqueSteps.every(Number.isInteger), [allUniqueSteps]);

  // If inspected step vanished on a data update, clear it cleanly.
  const activeInspectedStep = useMemo(() => {
    if (inspectedStep === null) return null;
    const nearest = findNearestStep(allUniqueSteps, inspectedStep);
    return nearest === inspectedStep ? inspectedStep : null;
  }, [inspectedStep, allUniqueSteps]);

  const provenance = guardResult.provenance;
  const isObservationOrder = provenance === 'observation_order';
  const stepUnit = isObservationOrder ? 'observation' : 'step';
  const xAxisTitle = isObservationOrder ? 'Observation order (index)' : 'Training step';
  const provenanceLabel = isObservationOrder ? 'Observation order' : 'Training step';

  const baseName = baseline?.run?.spec?.name ?? 'Baseline';
  const candName = candidate?.run?.spec?.name ?? 'Candidate';

  const renderLegend = (showCounts: boolean) => (
    <div className="metric-overlay-legend" role="list" aria-label="Overlay legend">
      <div className="metric-overlay-legend-item" role="listitem" data-testid="metric-overlay-legend-baseline">
        <BaselineSwatch />
        <span className="metric-overlay-role">Baseline:</span>
        <strong>{baseName}</strong>
        {baseRunId && <span className="mono muted">{baseRunId}</span>}
        {showCounts && (
          <span className="mono muted">
            ({baseSorted.length} {baseSorted.length === 1 ? 'pt' : 'pts'})
          </span>
        )}
        {baseline?.live && <span className="badge badge-accent">snapshot of live run</span>}
      </div>
      <div className="metric-overlay-legend-item" role="listitem" data-testid="metric-overlay-legend-candidate">
        <CandidateSwatch />
        <span className="metric-overlay-role">Candidate:</span>
        <strong>{candName}</strong>
        {candRunId && <span className="mono muted">{candRunId}</span>}
        {showCounts && (
          <span className="mono muted">
            ({candSorted.length} {candSorted.length === 1 ? 'pt' : 'pts'})
          </span>
        )}
        {candidate?.live && <span className="badge badge-accent">snapshot of live run</span>}
      </div>
    </div>
  );

  // 1. Hard guard state: mismatch or ingestion error
  if (guardResult.blocking) {
    const isError = guardResult.blocking.kind === 'ingestion_error';
    return (
      <section
        className="metric-overlay"
        aria-label="Baseline and candidate metric overlay"
        data-testid="metric-overlay"
      >
        <div className="metric-overlay-header">
          <div className="metric-overlay-title-group">
            <h3 className="metric-overlay-title">Metric Overlay</h3>
            <span
              className={`badge ${isError ? 'badge-danger' : 'badge-warn'}`}
              data-testid="metric-overlay-guard-badge"
            >
              {isError ? 'Ingestion error' : 'Chart unavailable'}
            </span>
          </div>
        </div>
        {renderLegend(false)}
        <div
          className={`metric-overlay-guard ${isError ? 'metric-overlay-notice-danger' : 'metric-overlay-notice-warn'}`}
          role="status"
          data-testid="metric-overlay-guard"
        >
          <strong>{guardResult.blocking.title}</strong>
          <ul className="metric-overlay-guard-list">
            {guardResult.blocking.reasons.map(reason => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </div>
      </section>
    );
  }

  // 2. Empty / invalid / no shared named metrics guard
  if (!activeMetric || baseSorted.length === 0 || candSorted.length === 0) {
    const reasons: string[] = [];
    const baseMetricNames = [...baseExtracted.byName.keys()].sort();
    const candMetricNames = [...candExtracted.byName.keys()].sort();

    if (baseMetricNames.length === 0) {
      if (baseExtracted.invalidCount > 0) {
        reasons.push(
          `Baseline (${baseName}) has no valid finite metric samples (${baseExtracted.invalidCount} invalid excluded).`,
        );
      } else if (baseline.live) {
        reasons.push(`Baseline (${baseName}) is live and has not recorded metric samples yet.`);
      } else {
        reasons.push(`Baseline (${baseName}) has no recorded metric samples.`);
      }
    }

    if (candMetricNames.length === 0) {
      if (candExtracted.invalidCount > 0) {
        reasons.push(
          `Candidate (${candName}) has no valid finite metric samples (${candExtracted.invalidCount} invalid excluded).`,
        );
      } else if (candidate.live) {
        reasons.push(`Candidate (${candName}) is live and has not recorded metric samples yet.`);
      } else {
        reasons.push(`Candidate (${candName}) has no recorded metric samples.`);
      }
    }

    if (baseMetricNames.length > 0 && candMetricNames.length > 0) {
      const bList = baseMetricNames.slice(0, 6).join(', ') + (baseMetricNames.length > 6 ? ', …' : '');
      const cList = candMetricNames.slice(0, 6).join(', ') + (candMetricNames.length > 6 ? ', …' : '');
      reasons.push(`No shared named metrics between baseline ([${bList}]) and candidate ([${cList}]).`);
    }

    return (
      <section
        className="metric-overlay"
        aria-label="Baseline and candidate metric overlay"
        data-testid="metric-overlay"
      >
        <div className="metric-overlay-header">
          <div className="metric-overlay-title-group">
            <h3 className="metric-overlay-title">Metric Overlay</h3>
            <span
              className={`badge ${isObservationOrder ? 'badge-warn' : ''}`}
              data-testid="metric-overlay-provenance"
            >
              {provenanceLabel}
            </span>
          </div>
        </div>
        {renderLegend(false)}
        <div className="metric-overlay-guard" role="status" data-testid="metric-overlay-empty">
          <strong>No shared metric series available to overlay</strong>
          <ul className="metric-overlay-guard-list">
            {reasons.map(reason => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </div>
      </section>
    );
  }

  // 3. Compute true step & value domains without spreading large arrays
  const rawMinX = Math.min(bBounds.minX, cBounds.minX);
  const rawMaxX = Math.max(bBounds.maxX, cBounds.maxX);
  const rawMinY = Math.min(bBounds.minY, cBounds.minY);
  const rawMaxY = Math.max(bBounds.maxY, cBounds.maxY);
  const canUseLog = rawMinY > 0;
  const activeLog = logScale && canUseLog;
  const transformY = (v: number) => (activeLog ? Math.log10(v) : v);

  const rawSpanX = rawMaxX - rawMinX;
  const tMinY = transformY(rawMinY);
  const tMaxY = transformY(rawMaxY);
  const rawSpanY = tMaxY - tMinY;
  const isFlatY = rawMinY === rawMaxY;
  const isSingleX = rawMinX === rawMaxX;

  let domainMinY: number;
  let domainMaxY: number;
  if (isFlatY) {
    const center = tMinY;
    const halfSpan = center === 0 ? 1 : Math.max(1e-6, Math.abs(center) * 0.1);
    domainMinY = Math.max(-Number.MAX_VALUE, center - halfSpan);
    domainMaxY = Math.min(Number.MAX_VALUE, center + halfSpan);
  } else if (!Number.isFinite(rawSpanY)) {
    domainMinY = tMinY;
    domainMaxY = tMaxY;
  } else {
    domainMinY = tMinY - rawSpanY * 0.08;
    domainMaxY = tMaxY + rawSpanY * 0.08;
    if (!Number.isFinite(domainMinY)) domainMinY = tMinY;
    if (!Number.isFinite(domainMaxY)) domainMaxY = tMaxY;
  }

  const ticks = buildXTicks(rawMinX, rawMaxX, allStepsInteger);
  const xTicks = chartWidth < 400 && ticks.length > 3
    ? [ticks[0]!, ticks[Math.floor(ticks.length / 2)]!, ticks.at(-1)!] : ticks;
  const yDomainSpan = domainMaxY - domainMinY;
  const yTicks = Number.isFinite(yDomainSpan)
    ? [0, 0.25, 0.5, 0.75, 1].map(f => domainMinY + f * yDomainSpan)
    : [domainMinY, domainMinY / 2 + domainMaxY / 2, domainMaxY];

  const xOf = (step: number): number => {
    if (isSingleX) return PAD.l + plotWidth / 2;
    const frac = Number.isFinite(rawSpanX)
      ? (step - rawMinX) / rawSpanX
      : (step / 2 - rawMinX / 2) / (rawMaxX / 2 - rawMinX / 2);
    return PAD.l + Math.max(0, Math.min(1, frac)) * plotWidth;
  };

  const yOfTransformed = (tv: number): number => {
    const frac = Number.isFinite(yDomainSpan)
      ? (domainMaxY - tv) / yDomainSpan
      : (domainMaxY / 2 - tv / 2) / (domainMaxY / 2 - domainMinY / 2);
    return PAD.t + Math.max(0, Math.min(1, frac)) * PLOT_H;
  };

  const yOf = (val: number): number => yOfTransformed(transformY(val));

  const basePolyline =
    baseDisplay.points.length >= 2
      ? baseDisplay.points.map(p => `${xOf(p.step).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ')
      : null;

  const candPolyline =
    candDisplay.points.length >= 2
      ? candDisplay.points.map(p => `${xOf(p.step).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ')
      : null;

  const baseEmaPolyline =
    baseEmaPoints && baseEmaPoints.length >= 2
      ? baseEmaPoints.map(p => `${xOf(p.step).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ')
      : null;

  const candEmaPolyline =
    candEmaPoints && candEmaPoints.length >= 2
      ? candEmaPoints.map(p => `${xOf(p.step).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ')
      : null;

  const showAllBaseMarkers = baseSorted.length <= SPARSE_MARKER_LIMIT;
  const showAllCandMarkers = candSorted.length <= SPARSE_MARKER_LIMIT;

  const disjointStepRanges = bBounds.maxX < cBounds.minX || cBounds.maxX < bBounds.minX;
  const isSingleObsBoth = baseSorted.length === 1 && candSorted.length === 1;

  // Build factual notices (zero comparability claims)
  const notices: Array<{ id: string; tone: 'neutral' | 'warn'; text: string }> = [];
  if (isObservationOrder) {
    notices.push({
      id: 'obs-order',
      tone: 'warn',
      text: 'The x-axis shows observation order. Training steps are unavailable.',
    });
  }
  if (baseExtracted.invalidCount > 0 || candExtracted.invalidCount > 0) {
    const parts: string[] = [];
    if (baseExtracted.invalidCount > 0) parts.push(`${baseExtracted.invalidCount} from baseline`);
    if (candExtracted.invalidCount > 0) parts.push(`${candExtracted.invalidCount} from candidate`);
    notices.push({
      id: 'invalid-filtered',
      tone: 'warn',
      text: `Excluded non-finite or malformed samples (${parts.join(', ')}).`,
    });
  }
  if (isFlatY) {
    notices.push({
      id: 'flat-series',
      tone: 'neutral',
      text: `All recorded ${activeMetric} values equal ${formatInspectValue(rawMinY)}.`,
    });
  }
  if (isSingleObsBoth) {
    notices.push({
      id: 'single-obs',
      tone: 'neutral',
      text: 'Each run has a single recorded observation.',
    });
  } else if (baseSorted.length === 1 || candSorted.length === 1) {
    const singleWho = baseSorted.length === 1 ? 'Baseline' : 'Candidate';
    notices.push({
      id: 'single-obs-one',
      tone: 'neutral',
      text: `${singleWho} has a single recorded observation.`,
    });
  }
  if (disjointStepRanges) {
    notices.push({
      id: 'disjoint-steps',
      tone: 'neutral',
      text: `Recorded ${stepUnit} ranges do not overlap (baseline ${formatStepValue(bBounds.minX)}–${formatStepValue(bBounds.maxX)}, candidate ${formatStepValue(cBounds.minX)}–${formatStepValue(cBounds.maxX)}).`,
    });
  }
  if (baseDisplay.decimated || candDisplay.decimated) {
    const parts: string[] = [];
    if (baseDisplay.decimated) {
      parts.push(`baseline ${baseDisplay.originalCount.toLocaleString()} → ${baseDisplay.points.length}`);
    }
    if (candDisplay.decimated) {
      parts.push(`candidate ${candDisplay.originalCount.toLocaleString()} → ${candDisplay.points.length}`);
    }
    notices.push({
      id: 'large-decimated',
      tone: 'neutral',
      text: `Showing recorded endpoints and extrema per interval (${parts.join(', ')}). Inspect the chart for individual samples.`,
    });
  }
  for (let i = 0; i < guardResult.caveats.length; i += 1) {
    notices.push({
      id: `caveat-${i}`,
      tone: 'neutral',
      text: guardResult.caveats[i]!,
    });
  }

  // Inspection calculations
  const inspectedBaseValues = activeInspectedStep !== null ? valuesAtStep(baseSorted, activeInspectedStep) : [];
  const inspectedCandValues = activeInspectedStep !== null ? valuesAtStep(candSorted, activeInspectedStep) : [];

  const latestBase = baseSorted[baseSorted.length - 1]!;
  const latestCand = candSorted[candSorted.length - 1]!;

  const handlePointerInspect = (clientX: number) => {
    const svg = svgRef.current;
    if (!svg || allUniqueSteps.length === 0) return;
    const rect = svg.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const svgX = ((clientX - rect.left) / rect.width) * chartWidth;
    const clampedSvgX = Math.max(PAD.l, Math.min(chartWidth - PAD.r, svgX));
    const targetStep = isSingleX
      ? rawMinX
      : Number.isFinite(rawSpanX)
        ? rawMinX + ((clampedSvgX - PAD.l) / plotWidth) * rawSpanX
        : rawMinX + ((clampedSvgX - PAD.l) / plotWidth) * (rawMaxX / 2 - rawMinX / 2) * 2;
    const nearest = findNearestStep(allUniqueSteps, targetStep);
    if (nearest !== null) {
      setInspectedStep(nearest);
      setInspectSource('pointer');
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<SVGSVGElement>) => {
    if (allUniqueSteps.length === 0) return;
    const key = e.key;
    if (
      key !== 'ArrowLeft' &&
      key !== 'ArrowRight' &&
      key !== 'ArrowUp' &&
      key !== 'ArrowDown' &&
      key !== 'Home' &&
      key !== 'End' &&
      key !== 'PageUp' &&
      key !== 'PageDown' &&
      key !== 'Escape'
    ) {
      return;
    }

    e.preventDefault();

    if (key === 'Escape') {
      setInspectedStep(null);
      setInspectSource(null);
      return;
    }

    if (key === 'Home') {
      setInspectedStep(allUniqueSteps[0]!);
      setInspectSource('keyboard');
      return;
    }

    if (key === 'End') {
      setInspectedStep(allUniqueSteps[allUniqueSteps.length - 1]!);
      setInspectSource('keyboard');
      return;
    }

    const current = activeInspectedStep;
    const pageJump = Math.max(1, Math.round(allUniqueSteps.length / 10));
    const delta =
      key === 'ArrowRight' || key === 'ArrowUp'
        ? 1
        : key === 'ArrowLeft' || key === 'ArrowDown'
          ? -1
          : key === 'PageUp'
            ? pageJump
            : -pageJump;

    const nextIdx = current === null
      ? (delta > 0 ? 0 : allUniqueSteps.length - 1)
      : Math.max(0, Math.min(allUniqueSteps.length - 1, allUniqueSteps.indexOf(current) + delta));
    setInspectedStep(allUniqueSteps[nextIdx]!);
    setInspectSource('keyboard');
  };

  const handleFocus = () => {
    if (activeInspectedStep === null && allUniqueSteps.length > 0) {
      setInspectedStep(allUniqueSteps[allUniqueSteps.length - 1]!);
      setInspectSource('keyboard');
    }
  };

  const handleBlur = () => {
    if (inspectSource === 'keyboard') {
      setInspectedStep(null);
      setInspectSource(null);
    }
  };

  const sharedPrimaryMetric =
    baseline.run.spec.metric === candidate.run.spec.metric ? baseline.run.spec.metric : null;

  return (
    <section
      className="metric-overlay"
      aria-label="Baseline and candidate metric overlay"
      data-testid="metric-overlay"
    >
      <div className="metric-overlay-header">
        <div className="metric-overlay-title-group">
          <h3 className="metric-overlay-title">Metric Overlay</h3>
          <span
            className={`badge ${isObservationOrder ? 'badge-warn' : ''}`}
            data-testid="metric-overlay-provenance"
          >
            {provenanceLabel}
          </span>
        </div>

        <div className="metric-overlay-controls">
          <span className="chart-ctrl-group" role="group" aria-label="Overlay curve display">
            {([0, 0.6, 0.85] as const).map(alpha => (
              <button
                key={alpha}
                type="button"
                className={`seg-btn${emaAlpha === alpha ? ' active' : ''}`}
                aria-pressed={emaAlpha === alpha}
                onClick={() => setEmaAlpha(alpha)}
              >
                {alpha === 0 ? 'Raw' : `EMA ${alpha}`}
              </button>
            ))}
            <button
              type="button"
              className={`seg-btn${activeLog ? ' active' : ''}`}
              aria-pressed={activeLog}
              disabled={!canUseLog}
              title={canUseLog ? 'Toggle logarithmic Y-axis' : 'Log scale requires strictly positive values'}
              onClick={() => setLogScale(prev => !prev)}
            >
              Log
            </button>
          </span>
          <label className="metric-overlay-picker" htmlFor={pickerId}>
            <span className="muted">Metric</span>
            <select
              id={pickerId}
              aria-label="Overlay metric"
              value={activeMetric}
              onChange={e => setSelectedMetric(e.target.value)}
            >
              {sharedMetrics.map(name => (
                <option key={name} value={name}>
                  {name}
                  {name === sharedPrimaryMetric ? ' (primary)' : ''}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {renderLegend(true)}

      {notices.length > 0 && (
        <div className="metric-overlay-notices" data-testid="metric-overlay-notices">
          {notices.map(notice => (
            <div
              key={notice.id}
              className={`metric-overlay-notice ${notice.tone === 'warn' ? 'metric-overlay-notice-warn' : ''}`}
              role="note"
            >
              {notice.text}
            </div>
          ))}
        </div>
      )}

      <div className="metric-overlay-plot-wrap">
        <svg
          ref={svgRef}
          viewBox={`0 0 ${chartWidth} ${SVG_HEIGHT}`}
          className="metric-overlay-svg"
          role="group"
          tabIndex={0}
          aria-label={`${activeMetric} overlay: baseline ${baseName} and candidate ${candName} by ${xAxisTitle}`}
          aria-describedby={descId}
          data-testid="metric-overlay-svg"
          onClick={e => handlePointerInspect(e.clientX)}
          onMouseMove={e => handlePointerInspect(e.clientX)}
          onMouseLeave={() => {
            if (inspectSource === 'pointer') {
              setInspectedStep(null);
              setInspectSource(null);
            }
          }}
          onFocus={handleFocus}
          onBlur={handleBlur}
          onKeyDown={handleKeyDown}
        >
          {/* Horizontal gridlines + Y ticks */}
          {yTicks.map((tv, idx) => {
            const y = yOfTransformed(tv);
            const displayVal = activeLog ? 10 ** tv : tv;
            return (
              <g key={`y-${idx}`} className="metric-overlay-y-tick">
                <line
                  x1={PAD.l}
                  y1={y}
                  x2={chartWidth - PAD.r}
                  y2={y}
                  stroke="var(--grid, var(--border))"
                  strokeWidth={1}
                />
                <line x1={PAD.l - 4} y1={y} x2={PAD.l} y2={y} stroke="var(--border-strong, var(--muted))" />
                <text x={PAD.l - 7} y={y + 3.5} textAnchor="end" fill="var(--text-muted, var(--muted))" fontSize="10.5" fontFamily="var(--mono)">
                  {formatAxisValue(displayVal)}
                </text>
              </g>
            );
          })}

          {/* X ticks */}
          {xTicks.map((step, idx) => {
            const x = xOf(step);
            return (
              <g key={`x-${idx}-${step}`} className="metric-overlay-x-tick">
                <line x1={x} y1={SVG_HEIGHT - PAD.b} x2={x} y2={SVG_HEIGHT - PAD.b + 4} stroke="var(--muted)" />
                <text x={x} y={SVG_HEIGHT - PAD.b + 16} textAnchor="middle" fill="var(--muted)" fontSize="10.5">
                  {formatAxisValue(step)}
                </text>
              </g>
            );
          })}

          {/* Axis lines */}
          <line x1={PAD.l} y1={PAD.t} x2={PAD.l} y2={SVG_HEIGHT - PAD.b} stroke="var(--border)" strokeWidth={1.2} />
          <line
            x1={PAD.l}
            y1={SVG_HEIGHT - PAD.b}
            x2={chartWidth - PAD.r}
            y2={SVG_HEIGHT - PAD.b}
            stroke="var(--border)"
            strokeWidth={1.2}
          />

          {/* Axis labels */}
          <text
            x={14}
            y={PAD.t + PLOT_H / 2}
            textAnchor="middle"
            fill="var(--muted)"
            fontSize="11"
            transform={`rotate(-90 14 ${PAD.t + PLOT_H / 2})`}
          >
            {truncateLabel(activeMetric)}
            <title>{activeMetric}</title>
          </text>
          <text
            x={PAD.l + plotWidth / 2}
            y={SVG_HEIGHT - 8}
            textAnchor="middle"
            fill="var(--muted)"
            fontSize="11"
            data-testid="metric-overlay-x-axis-label"
          >
            {xAxisTitle}
          </text>

          {/* Baseline curve (dashed; raw dimmed when EMA is active) */}
          {basePolyline && (
            <polyline
              fill="none"
              className="metric-overlay-baseline-line"
              strokeWidth={baseEmaPolyline ? 1.1 : 1.75}
              strokeOpacity={baseEmaPolyline ? 0.28 : 1}
              strokeDasharray="5 4"
              strokeLinejoin="round"
              points={basePolyline}
              data-series="baseline"
            />
          )}
          {baseEmaPolyline && (
            <polyline
              fill="none"
              className="metric-overlay-baseline-line"
              strokeWidth={1.85}
              strokeDasharray="5 4"
              strokeLinejoin="round"
              points={baseEmaPolyline}
              data-series="baseline-ema"
            />
          )}

          {/* Candidate curve (solid; raw dimmed when EMA is active) */}
          {candPolyline && (
            <polyline
              fill="none"
              className="metric-overlay-candidate-line"
              strokeWidth={candEmaPolyline ? 1.1 : 2.1}
              strokeOpacity={candEmaPolyline ? 0.25 : 1}
              strokeLinejoin="round"
              strokeLinecap="round"
              points={candPolyline}
              data-series="candidate"
            />
          )}
          {candEmaPolyline && (
            <polyline
              fill="none"
              className="metric-overlay-candidate-line"
              strokeWidth={2.2}
              strokeLinejoin="round"
              strokeLinecap="round"
              points={candEmaPolyline}
              data-series="candidate-ema"
            />
          )}

          {/* Baseline point markers (all points when sparse, otherwise final endpoint) */}
          {showAllBaseMarkers ? (
            <g data-markers="baseline">
              {baseSorted.map((pt, i) => (
                <path
                  key={`b-${i}-${pt.step}`}
                  d={diamondPath(xOf(pt.step), yOf(pt.value), baseSorted.length === 1 ? 4.8 : 3.4)}
                  className="metric-overlay-baseline-marker"
                  strokeWidth={1.5}
                  data-step={pt.step}
                  onMouseEnter={() => {
                    setInspectedStep(pt.step);
                    setInspectSource('pointer');
                  }}
                >
                  <title>
                    Baseline ({baseName}) · {stepUnit} {formatStepValue(pt.step)}: {activeMetric}=
                    {formatInspectValue(pt.value)}
                  </title>
                </path>
              ))}
            </g>
          ) : (
            <g data-markers="baseline">
              <path
                d={diamondPath(xOf(latestBase.step), yOf(latestBase.value), 3.6)}
                className="metric-overlay-baseline-marker"
                strokeWidth={1.5}
                data-step={latestBase.step}
              >
                <title>
                  Baseline latest · {stepUnit} {formatStepValue(latestBase.step)}: {activeMetric}=
                  {formatInspectValue(latestBase.value)}
                </title>
              </path>
            </g>
          )}

          {/* Candidate point markers (all points when sparse, otherwise final endpoint) */}
          {showAllCandMarkers ? (
            <g data-markers="candidate">
              {candSorted.map((pt, i) => (
                <circle
                  key={`c-${i}-${pt.step}`}
                  cx={xOf(pt.step)}
                  cy={yOf(pt.value)}
                  r={candSorted.length === 1 ? 4.8 : 3.4}
                  className="metric-overlay-candidate-marker"
                  data-step={pt.step}
                  onMouseEnter={() => {
                    setInspectedStep(pt.step);
                    setInspectSource('pointer');
                  }}
                >
                  <title>
                    Candidate ({candName}) · {stepUnit} {formatStepValue(pt.step)}: {activeMetric}=
                    {formatInspectValue(pt.value)}
                  </title>
                </circle>
              ))}
            </g>
          ) : (
            <g data-markers="candidate">
              <circle
                cx={xOf(latestCand.step)}
                cy={yOf(latestCand.value)}
                r={3.8}
                className="metric-overlay-candidate-marker"
                data-step={latestCand.step}
              >
                <title>
                  Candidate latest · {stepUnit} {formatStepValue(latestCand.step)}: {activeMetric}=
                  {formatInspectValue(latestCand.value)}
                </title>
              </circle>
            </g>
          )}

          {/* Active inspection crosshair & exact recorded value highlights */}
          {activeInspectedStep !== null && (
            <g className="metric-overlay-inspection" data-testid="metric-overlay-crosshair">
              <line
                x1={xOf(activeInspectedStep)}
                y1={PAD.t}
                x2={xOf(activeInspectedStep)}
                y2={SVG_HEIGHT - PAD.b}
                stroke="var(--text)"
                strokeOpacity={0.45}
                strokeDasharray="2 2"
                strokeWidth={1.1}
              />
              {inspectedBaseValues.slice(0, SPARSE_MARKER_LIMIT).map((val, idx) => (
                <path
                  key={`ib-${idx}`}
                  d={diamondPath(xOf(activeInspectedStep), yOf(val), 5.4)}
                  className="metric-overlay-baseline-marker metric-overlay-active-marker"
                  strokeWidth={2}
                />
              ))}
              {inspectedCandValues.slice(0, SPARSE_MARKER_LIMIT).map((val, idx) => (
                <circle
                  key={`ic-${idx}`}
                  cx={xOf(activeInspectedStep)}
                  cy={yOf(val)}
                  r={5.4}
                  className="metric-overlay-candidate-marker metric-overlay-active-marker"
                  strokeWidth={2}
                />
              ))}
            </g>
          )}
        </svg>
      </div>

      {/* Inspection / resting readout bar (never obscures curves, accessible via aria-live) */}
      <div
        id={descId}
        className={`metric-overlay-readout ${activeInspectedStep !== null ? 'active' : ''}`}
        aria-live="polite"
        data-testid="metric-overlay-readout"
      >
        {activeInspectedStep !== null ? (
          <>
            <strong className="mono">
              {isObservationOrder ? 'Observation' : 'Step'} {formatStepValue(activeInspectedStep)}
            </strong>
            <div className="metric-overlay-readout-values mono">
              <span data-testid="metric-overlay-readout-baseline">
                Baseline: {formatValuesSummary(inspectedBaseValues)}
              </span>
              <span data-testid="metric-overlay-readout-candidate">
                Candidate: {formatValuesSummary(inspectedCandValues)}
              </span>
            </div>
          </>
        ) : (
          <>
            <span className="muted">Latest recorded</span>
            <div className="metric-overlay-readout-values mono">
              <span data-testid="metric-overlay-readout-baseline">
                Baseline: {formatInspectValue(latestBase.value)} @ {stepUnit} {formatStepValue(latestBase.step)}
              </span>
              <span data-testid="metric-overlay-readout-candidate">
                Candidate: {formatInspectValue(latestCand.value)} @ {stepUnit} {formatStepValue(latestCand.step)}
              </span>
            </div>
          </>
        )}
      </div>

      <div className="metric-overlay-footer">
        <span>This chart alone does not establish comparability.</span>
        <span className="mono">Tap a point or use ←/→, Home, End, Esc</span>
      </div>
    </section>
  );
};
