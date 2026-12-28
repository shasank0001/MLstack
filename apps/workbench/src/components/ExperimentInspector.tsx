import { ArrowLeftRight, ArrowUp, GitCompareArrows } from 'lucide-react';
import React, { useEffect, useMemo, useState } from 'react';
import { LIVE_RUN_POLL_INTERVAL_MS, type ScopedComparisonState, type ScopedRunDetailState } from '../state.js';
import type {
  AggregationPoint,
  JobSummary, SlotPoolStatus,
  MetricPointSummary,
  RunDetailResponse,
  RunListItem,
  RunWatchdogEvent,
} from '../types.js';
import { groupVisibleRuns, matchesRunTerm, primaryValue } from '../run-groups.js';
import { ConfirmModal } from './ConfirmModal.js';
import { RunOverview } from './RunOverview.js';
import { RunEvidence, type RunEvidenceProps } from './RunEvidence.js';
import { findInPanel } from './ui/find-in-panel.js';
import { Copy } from './ui/Copy.js';
import { EmptyState } from './ui/PanelState.js';
import { humanizeComparability, statusGlyphFor, statusToneFor } from './ui/format.js';

type ComparisonRun = Pick<RunListItem, 'id' | 'name' | 'metric' | 'status' | 'protocol_epoch' | 'seed' | 'split_role' | 'job_kind'>;

function searchRuns<T extends ComparisonRun>(runs: T[], search: string, baselineRunId: string | null, recommendedRunId: string | null) {
  const terms = search.split(/\s+/);
  if (!search) return runs;
  return runs.filter(run => {
    const fields = [run.id, run.name, run.metric, run.status, run.split_role, run.job_kind, run.seed != null ? `seed ${run.seed}` : '',
      run.id === baselineRunId ? 'baseline' : '', run.id === recommendedRunId ? 'recommended' : ''].join(' ').toLowerCase();
    return terms.every(term => matchesRunTerm(term, fields, run));
  });
}

function ComparisonPicker({ label, choices, selected, onChange }: {
  label: string;
  choices: ComparisonRun[];
  selected?: ComparisonRun;
  onChange: (id: string) => void;
}) {
  const pinned = selected && !choices.includes(selected);
  return <label>
    <span className="muted">{label} run</span>
    <select aria-label={`Comparison ${label.toLowerCase()} run`} value={selected?.id ?? ''}
      onChange={event => onChange(event.target.value)}>
      <option value="">Select {label.toLowerCase()}…</option>
      {pinned && <option value={selected.id}>{selected.name} ({selected.id}) · outside search</option>}
      {choices.map(run => <option key={run.id} value={run.id}>
        {run.name} ({run.id}){run.seed != null && ` · seed ${run.seed}`} · ep {run.protocol_epoch} · {run.status}
      </option>)}
    </select>
    {selected && <small>{selected.metric} · {selected.seed != null ? `seed ${selected.seed}` : 'no seed'} · ep {selected.protocol_epoch}
      {selected.split_role && selected.split_role !== 'validation' && ` · Protected ${selected.split_role}`}
      {pinned && ' · outside search'}</small>}
  </label>;
}

export interface ExperimentInspectorProps {
  inspectionRequest?: { target: 'run' | 'overview' | 'comparison' } | null;
  slotPool?: SlotPoolStatus;
  projectId?: string | null;
  projectRoot?: string | null;
  studyId: string | null;
  runs: RunListItem[];
  jobs?: JobSummary[];
  runsError?: string | null;
  busy?: boolean;
  selectedRunId: string | null;
  baselineRunId: string | null;
  adoptedBaseline?: ComparisonRun | null;
  recommendedRunId: string | null;
  runDetailState: ScopedRunDetailState;
  runEvidence?: Omit<RunEvidenceProps, 'runId' | 'metrics'>;
  comparisonState: ScopedComparisonState;
  launchAction?: React.ReactNode;
  comparisonMetrics?: React.ReactNode;
  compareBaselineId: string;
  compareCandidateId: string;
  compareAggregation: AggregationPoint;
  onSelectRun: (runId: string) => void;
  onShowOverview?: () => void;
  onRefreshRun: () => void;
  onRetryRuns?: () => void;
  onOpenNewThread?: () => void;
  onCancelRun?: (runId: string) => Promise<void>;
  onCompareBaselineChange: (runId: string) => void;
  onCompareCandidateChange: (runId: string) => void;
  onCompareAggregationChange: (agg: AggregationPoint) => void;
  onRunCompare: (baselineIds: string[], candidateIds: string[], aggregation: AggregationPoint) => void;
}

function fmtNum(v: number | null | undefined, digits = 6): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const rounded = Number(v.toFixed(digits));
  return rounded === 0 && v !== 0 ? Number(v.toPrecision(4)).toString() : rounded.toString();
}

function hasMatchingEvaluation(run: RunListItem, baseline: RunListItem): boolean {
  const protocol = run.protocol;
  return Boolean(protocol && (['dataset', 'split', 'evaluation'] as const).every(field =>
    protocol[field] && protocol[field] === baseline.protocol?.[field]) &&
    (!run.split_digest || !baseline.split_digest || run.split_digest === baseline.split_digest));
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function shortHash(sha: string | null | undefined): string {
  if (!sha) return '—';
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

function statusBadgeClass(status: string | undefined): string {
  switch (status) {
    case 'completed':
    case 'complete':
    case 'synced':
    case 'comparable':
    case 'exited':
      return 'badge-ok';
    case 'active':
    case 'running':
    case 'starting':
    case 'queued':
      return 'badge-accent';
    case 'failed':
    case 'error':
    case 'not_directly_comparable':
      return 'badge-danger';
    default:
      return 'badge-warn';
  }
}

function RunEvent({ event }: { event: RunWatchdogEvent }) {
  return (
    <div className="check-item">
      <span className="mono muted">#{event.seq}</span>
      <span className={`badge ${event.type === 'checkpoint_saved' ? '' : 'badge-warn'}`}>
        {event.type === 'checkpoint_saved' ? 'Checkpoint saved' : event.code ?? event.type}
      </span>
      <span>{event.reason ?? (event.step !== undefined ? `step ${event.step}` : event.type)}</span>
      {event.sha256 && <span className="mono muted" title={event.sha256}>{shortHash(event.sha256)}</span>}
    </div>
  );
}

export const RunMeasurementsChart: React.FC<{
  points: MetricPointSummary[];
  metricName: string;
  direction?: 'maximize' | 'minimize';
  live: boolean;
  stepProvenance?: 'training_step' | 'observation_order';
  emaAlpha?: number;
  logScale?: boolean;
}> = ({ points, metricName, direction, live, stepProvenance = 'training_step', emaAlpha = 0, logScale = false }) => {
  const stepUnit = stepProvenance === 'observation_order' ? 'observation' : 'step';
  const axisLabel = stepProvenance === 'observation_order' ? 'Observation index' : 'Training step';
  const [cursor, setCursor] = useState<{ metric: string; index: number; step: number; hover: boolean } | null>(null);
  const chartRef = React.useRef<SVGSVGElement>(null);
  const [compact, setCompact] = useState(false);
  const sorted = useMemo(
    () => [...points].filter(p => Number.isFinite(p.step) && Number.isFinite(p.value)).sort((a, b) => a.step - b.step),
    [points],
  );
  const hasCurve = sorted.length > 1;
  useEffect(() => {
    if (!hasCurve || !chartRef.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width;
      if (width) setCompact(width < 460);
    });
    observer.observe(chartRef.current);
    return () => observer.disconnect();
  }, [hasCurve]);
  const emaPoints = useMemo(() => {
    if (emaAlpha <= 0 || sorted.length < 2) return null;
    const out: MetricPointSummary[] = [];
    let smoothed = sorted[0]!.value;
    for (let i = 0; i < sorted.length; i += 1) {
      const pt = sorted[i]!;
      smoothed = i === 0 ? pt.value : emaAlpha * smoothed + (1 - emaAlpha) * pt.value;
      out.push({ ...pt, value: smoothed });
    }
    return out;
  }, [sorted, emaAlpha]);

  if (sorted.length === 0) {
    return null;
  }

  // Single final observation: render a labeled value/point without fabricating intermediate samples.
  if (sorted.length === 1) {
    const pt = sorted[0]!;
    return (
      <div className="single-observation" data-testid="single-observation">
        <div className="row">
          <span className="badge badge-accent">Single observation</span>
          <strong className="mono">
            {metricName} = {fmtNum(pt.value, 6)}
          </strong>
          <span className="mono muted">{stepUnit} {pt.step}</span>
          {direction && <span className="muted">({direction})</span>}
        </div>
        <div className="muted" style={{ marginTop: 4 }}>
          1 recorded measurement at {stepUnit} {pt.step}. No intermediate samples were fabricated.
        </div>
      </div>
    );
  }

  const W = compact ? 340 : 560;
  const H = compact ? 188 : 216;
  const pad = { l: 12, r: 68, t: 14, b: 26 };
  const steps = sorted.map(p => p.step);
  const canLog = logScale && sorted.every(p => p.value > 0);
  const transformY = (v: number) => (canLog ? Math.log10(v) : v);
  const vals = sorted.map(p => transformY(p.value));
  let minX = steps[0]!;
  let maxX = steps[steps.length - 1]!;
  const rawMinY = vals.reduce((a, b) => Math.min(a, b));
  const rawMaxY = vals.reduce((a, b) => Math.max(a, b));
  if (maxX === minX) {
    minX = minX - 1;
    maxX = maxX + 1;
  }
  const rawSpan = Math.abs(rawMaxY - rawMinY) < 1e-12 ? 1 : rawMaxY - rawMinY;
  const roughStep = rawSpan / 3;
  const pow10 = 10 ** Math.floor(Math.log10(roughStep));
  const norm = roughStep / pow10;
  const niceStep = (norm <= 1.2 ? 1 : norm <= 2.5 ? 2 : norm <= 6 ? 5 : 10) * pow10;
  let minY = Math.floor((rawMinY - rawSpan * 0.05) / niceStep) * niceStep;
  let maxY = Math.ceil((rawMaxY + rawSpan * 0.05) / niceStep) * niceStep;
  if (maxY <= minY) {
    minY = rawMinY - 0.5;
    maxY = rawMaxY + 0.5;
  }
  const yTicks: number[] = [];
  for (let v = minY; v <= maxY + niceStep * 0.01 && yTicks.length < 6; v += niceStep) {
    yTicks.push(v);
  }

  const xOf = (step: number) => pad.l + ((step - minX) / (maxX - minX)) * (W - pad.l - pad.r);
  const yOf = (val: number) => pad.t + ((maxY - transformY(val)) / (maxY - minY)) * (H - pad.t - pad.b);
  const yTickPos = (tv: number) => pad.t + ((maxY - tv) / (maxY - minY)) * (H - pad.t - pad.b);
  const rawLine = sorted.map(p => `${xOf(p.step).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ');
  const emaLine = emaPoints ? emaPoints.map(p => `${xOf(p.step).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ') : null;

  // Pick up to 5 actual step tick labels from the observed domain without inventing points.
  const xTicks =
    sorted.length <= 5
      ? sorted.map(p => p.step)
      : [0, 0.25, 0.5, 0.75, 1].map(f => {
          const idx = Math.min(sorted.length - 1, Math.round(f * (sorted.length - 1)));
          return sorted[idx]!.step;
        });
  const uniqueXTicks: number[] = [];
  for (const step of new Set(xTicks)) {
    const previous = uniqueXTicks.at(-1);
    if (previous !== undefined && xOf(step) - xOf(previous) < 54) continue;
    if (step !== maxX && step !== minX && xOf(maxX) - xOf(step) < 54) continue;
    uniqueXTicks.push(step);
  }
  const lastIndex = sorted.length - 1;
  const inspecting = cursor?.metric === metricName && sorted[cursor.index]?.step === cursor.step;
  const activeIndex = inspecting ? cursor.index : lastIndex;
  const activePt = sorted[activeIndex]!;
  const readout = `${stepUnit} ${activePt.step} · ${metricName}=${fmtNum(activePt.value)}`;
  const selectPoint = (index: number, hover = false) => {
    const point = sorted[index];
    if (point && (!inspecting || activeIndex !== index || cursor.hover !== hover)) {
      setCursor({ metric: metricName, index, step: point.step, hover });
    }
  };
  function inspectPointer(event: React.PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = (event.clientX - rect.left) * W / rect.width;
    const y = (event.clientY - rect.top) * H / rect.height;
    // Snap horizontally to a recorded step. Use vertical distance to disambiguate repeated steps.
    let nearest = 0;
    let dx = Infinity;
    let dy = Infinity;
    sorted.forEach((point, index) => {
      const distance = Math.abs(xOf(point.step) - x);
      if (distance > dx) return;
      const vertical = Math.abs(yOf(point.value) - y);
      if (distance < dx || vertical < dy) {
        nearest = index;
        dx = distance;
        dy = vertical;
      }
    });
    selectPoint(nearest, event.pointerType === 'mouse');
  }

  return <>
    <svg
      ref={chartRef}
      viewBox={`0 0 ${W} ${H}`}
      className="chart-svg measurement-plot"
      role="slider"
      tabIndex={0}
      aria-valuemin={1}
      aria-valuemax={sorted.length}
      aria-valuenow={activeIndex + 1}
      aria-valuetext={readout}
      aria-label={`${metricName} by ${axisLabel.toLowerCase()}`}
      data-testid="run-measurements-chart"
      onPointerMove={inspectPointer}
      onPointerDown={inspectPointer}
      onPointerLeave={event => { if (cursor?.hover && event.pointerType === 'mouse') setCursor(null); }}
      onBlur={e => { if (!e.relatedTarget?.closest?.('.measurement-readout')) setCursor(null); }}
      onKeyDown={event => {
        switch (event.key) {
          case 'Home': selectPoint(0); break;
          case 'End':
          case 'Escape': setCursor(null); break;
          case 'ArrowLeft':
          case 'ArrowDown': selectPoint(Math.max(0, activeIndex - 1)); break;
          case 'ArrowRight':
          case 'ArrowUp': selectPoint(Math.min(lastIndex, activeIndex + 1)); break;
          default: return;
        }
        event.preventDefault();
      }}
    >
      {yTicks.map(tv => {
        const y = yTickPos(tv);
        const displayVal = canLog ? 10 ** tv : tv;
        return (
          <g key={tv}>
            <line x1={pad.l} y1={y} x2={W - pad.r} y2={y} stroke="var(--grid)" strokeWidth={1} />
            <text x={W - pad.r + 8} y={y + 3.5} textAnchor="start" fill="var(--text-muted)" fontSize="10.5" fontFamily="var(--mono)">
              {Number(displayVal.toPrecision(5))}
            </text>
          </g>
        );
      })}
      {uniqueXTicks.map(step => {
        const x = xOf(step);
        return (
          <g key={step}>
            <line x1={x} y1={H - pad.b} x2={x} y2={H - pad.b + 4} stroke="var(--border-strong)" />
            <text x={x} y={H - pad.b + 15} textAnchor={x <= pad.l + 10 ? 'start' : 'middle'} fill="var(--text-muted)" fontSize="10.5" fontFamily="var(--mono)">
              {step}
            </text>
          </g>
        );
      })}
      <line x1={pad.l} y1={H - pad.b} x2={W - pad.r} y2={H - pad.b} stroke="var(--border)" strokeWidth={1} />
      {inspecting && (
        <line
          x1={xOf(activePt.step)}
          y1={pad.t}
          x2={xOf(activePt.step)}
          y2={H - pad.b}
          stroke="var(--text-muted)"
          strokeWidth={1}
          strokeOpacity={0.5}
        />
      )}
      {emaLine ? (
        <>
          <polyline fill="none" stroke="var(--series-baseline)" strokeOpacity={0.3} strokeWidth={1} points={rawLine} />
          <polyline fill="none" stroke="var(--accent)" strokeWidth={1.85} strokeLinejoin="round" strokeLinecap="round" points={emaLine} />
        </>
      ) : (
        <polyline fill="none" stroke="var(--accent)" strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" points={rawLine} />
      )}
      {sorted.map((p, index) => {
        const isHov = inspecting && activeIndex === index;
        if (!isHov && sorted.length > (compact ? 40 : 80)) return null;
        return (
          <circle
            key={index}
            cx={xOf(p.step)}
            cy={yOf(p.value)}
            r={isHov ? 4.5 : sorted.length <= 24 ? 2.6 : 1.8}
            fill={emaLine && !isHov ? 'var(--series-baseline)' : 'var(--accent)'}
            fillOpacity={emaLine && !isHov ? 0.45 : 1}
            stroke={isHov ? 'var(--text)' : 'var(--surface)'}
            strokeWidth={isHov ? 1.5 : 1}
          >
            <title>
              {stepUnit} {p.step}: {metricName}={fmtNum(p.value, 6)}
            </title>
          </circle>
        );
      })}
    </svg>
    <div className="measurement-readout">
      <span className="mono">{readout}</span>
      {emaPoints && <span className="mono">EMA {emaAlpha} = {fmtNum(emaPoints[activeIndex]!.value)}</span>}
      <small>{axisLabel} · {activeIndex + 1} of {sorted.length} samples{canLog ? ' · log' : ''}{live ? ' · live' : ''}</small>
      {inspecting && !cursor.hover && <button type="button" className="btn-ghost btn-compact"
        onClick={() => { setCursor(null); chartRef.current?.focus(); }}>Latest</button>}
    </div>
  </>;
};

const RunDetailView: React.FC<{
  detail: RunDetailResponse;
  refreshing: boolean;
  pollingPaused: boolean;
  error: string | null;
  onRefreshRun: () => void;
}> = ({ detail, refreshing, pollingPaused, error, onRefreshRun }) => {
  const { run, job, metrics, metric_error: metricError, live } = detail;
  const metricNames = useMemo(() => {
    const names = new Set<string>();
    if (run.spec.metric) names.add(run.spec.metric);
    for (const pt of metrics) names.add(pt.name);
    return [...names];
  }, [metrics, run.spec.metric]);

  const [activeMetric, setActiveMetric] = useState<string>(run.spec.metric);
  const [emaAlpha, setEmaAlpha] = useState<number>(0);
  const [logScale, setLogScale] = useState<boolean>(false);
  useEffect(() => {
    setActiveMetric(run.spec.metric);
  }, [run.id, run.spec.metric]);

  const selectedMetricName = metricNames.includes(activeMetric) ? activeMetric : (metricNames[0] ?? run.spec.metric);
  const selectedPoints = useMemo(
    () => metrics.filter(p => p.name === selectedMetricName).sort((a, b) => a.step - b.step),
    [metrics, selectedMetricName],
  );
  const canUseLog = selectedPoints.length >= 2 && selectedPoints.every(p => p.value > 0);

  const provenanceLabel = run.evidence_provenance ?? (run.kind === 'imported' ? 'imported' : 'managed');
  const telemetry = job?.telemetry ?? null;
  const diag = run.diagnostics ?? null;
  const watchdogTrigger = job?.watchdog_trigger ?? diag?.watchdog_trigger ?? null;
  const watchdogEvents = (detail.watchdog_events ?? []).filter(event => event.type !== 'checkpoint_saved');
  const checkpointEvents = (detail.watchdog_events ?? []).filter(event => event.type === 'checkpoint_saved');
  const checkpoints = run.checkpoints ?? [];
  const capturedFiles = detail.captured_files ?? [];
  const sinkEntries = Object.entries(run.sink_status ?? {});
  const sinkFailures = sinkEntries.filter(([, info]) => info.status === 'error' || info.error);
  const sinkOutcomes = sinkEntries.filter(([, info]) => info.status !== 'error' && !info.error);
  const hasIngestionError = run.ingestion === 'error' || Boolean(run.ingestion_error);
  const captureErrors = [...new Set([run.capture_error, ...(run.capture?.errors ?? [])].filter(Boolean))];
  const exceptionalRunStatus = run.status === 'failed' || run.status === 'cancelled' || run.status === 'unknown';
  const hasProcessException = exceptionalRunStatus ||
    job?.status === 'failed' || job?.status === 'terminated' || job?.status === 'unreconciled' ||
    Boolean(job?.cancel_requested || job?.signal || job?.reason) ||
    (job?.exit_code != null && job.exit_code !== 0);

  const peakVram = telemetry?.peak_vram_mib ?? diag?.peak_vram_mib ?? null;
  const totalVram = telemetry?.total_vram_mib ?? null;
  const gpuUtil = telemetry?.last_gpu_util_pct ?? telemetry?.mean_gpu_util_pct ?? diag?.mean_gpu_util_pct ?? null;
  const stepsPerSec = telemetry?.steps_per_sec ?? diag?.steps_per_sec ?? null;
  const wallSec = telemetry?.wall_time_sec ?? diag?.wall_time_sec ?? run.summary_metrics?.wall_time_sec ?? null;
  const hasTelemetrySamples =
    (telemetry !== null && telemetry.samples > 0) ||
    peakVram !== null ||
    gpuUtil !== null ||
    stepsPerSec !== null ||
    wallSec !== null;

  const latestSelectedPoint = selectedPoints.at(-1) ?? null;
  const processOutcome = (
    <div className="check-item">
      <strong>Process</strong>
      <div className="row">
        <span className={`badge ${statusBadgeClass(job?.status ?? run.status)}`}>{job?.status ?? run.status}</span>
        {job && exceptionalRunStatus && job.status !== run.status && (
          <span className={`badge ${statusBadgeClass(run.status)}`}>Run {run.status}</span>
        )}
        {job?.cancel_requested && (
          <span className="badge badge-warn">
            {run.status === 'cancelled' || job.status === 'terminated'
              ? 'confirmed terminated'
              : 'cancellation requested'}
          </span>
        )}
        {job?.exit_code !== null && job?.exit_code !== undefined && (
          <span className="mono muted">exit {job.exit_code}</span>
        )}
        {job?.signal && <span className="mono muted">sig {job.signal}</span>}
      </div>
      {job?.reason && <span className="muted">{job.reason}</span>}
      {!job && run.kind === 'imported' && <span className="muted">External / imported run</span>}
    </div>
  );

  return (
    <div className="inspector-detail" data-testid="run-detail-view">
      {live && (
        <span className={`badge ${pollingPaused ? 'badge-warn' : 'badge-accent'}`}>
          {pollingPaused ? 'Live paused' : refreshing ? 'Refreshing…' : `Live (${LIVE_RUN_POLL_INTERVAL_MS / 1000}s)`}
        </span>
      )}

      {error && (
        <div className="banner banner-warn banner-with-actions" role="status" style={{ marginBottom: 8, borderRadius: 6 }}>
          <span>
            {pollingPaused
              ? `Live refresh paused after repeated errors: ${error}`
              : `Transient refresh error (retrying): ${error}`}
          </span>
          {pollingPaused && (
            <button
              type="button"
              className="btn-primary btn-compact"
              onClick={onRefreshRun}
              disabled={refreshing}
            >
              Resume live refresh
            </button>
          )}
        </div>
      )}

      <div className="inspector-section">
        <div className="row" style={{ marginBottom: 6 }}>
          <strong>Measurements</strong>
          {metricNames.length > 1 && (
            <label className="push row" style={{ fontSize: 12 }}>
              <span className="muted">Metric</span>
              <select
                aria-label="Inspect metric"
                value={selectedMetricName}
                onChange={e => setActiveMetric(e.target.value)}
              >
                {metricNames.map(m => (
                  <option key={m} value={m}>
                    {m}
                    {m === run.spec.metric ? ' (primary)' : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {hasIngestionError || metricError ? (
          <div className="check-list" data-testid="metrics-error-state">
            {hasIngestionError && (
              <div className="check-item">
                <span className="badge badge-danger">Ingestion error</span>
                {run.ingestion_error && <span>{run.ingestion_error}</span>}
              </div>
            )}
            {metricError && (
              <div className="check-item">
                <span className="badge badge-danger">Metric read error</span>
                <span>{metricError}</span>
              </div>
            )}
          </div>
        ) : selectedPoints.length === 0 ? (
          live ? (
            <div className="check-item" data-testid="metrics-waiting-state">
              <span className="badge badge-accent">Waiting</span>
              <span>Run is active; waiting for structured metric samples for {selectedMetricName}.</span>
            </div>
          ) : (
            <div className="check-item" data-testid="metrics-unavailable-state">
              <span className="badge badge-warn">Unavailable</span>
              <span>
                {run.ingestion === 'not_available'
                  ? 'No structured metrics were recorded (log-only capture).'
                  : run.status === 'failed'
                    ? 'Process failed before recording structured metrics.'
                    : `No measurements recorded for ${selectedMetricName}.`}
              </span>
            </div>
          )
        ) : (
          <>
            {latestSelectedPoint && (
              <div className="row metric-latest" style={{ justifyContent: 'space-between' }}>
                <span>
                  Latest ({selectedMetricName}): <strong className="mono">{fmtNum(latestSelectedPoint.value, 6)}</strong>{' '}
                  at {detail.step_provenance === 'observation_order' ? 'observation' : 'step'}{' '}
                  <span className="mono">{latestSelectedPoint.step}</span>
                  <span> · {selectedPoints.length} point{selectedPoints.length === 1 ? '' : 's'}</span>
                </span>
                {selectedPoints.length >= 2 && (
                  <span className="chart-ctrl-group" role="group" aria-label="Curve display controls">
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
                      className={`seg-btn${logScale && canUseLog ? ' active' : ''}`}
                      aria-pressed={logScale && canUseLog}
                      disabled={!canUseLog}
                      title={canUseLog ? 'Toggle logarithmic Y-axis' : 'Log scale requires strictly positive values'}
                      onClick={() => setLogScale(prev => !prev)}
                    >
                      Log
                    </button>
                  </span>
                )}
              </div>
            )}
            <RunMeasurementsChart
              key={selectedMetricName}
              points={selectedPoints}
              metricName={selectedMetricName}
              direction={selectedMetricName === run.spec.metric ? run.spec.direction : undefined}
              live={live}
              stepProvenance={detail.step_provenance}
              emaAlpha={emaAlpha}
              logScale={logScale && canUseLog}
            />
          </>
        )}
      </div>

      <div className="check-list run-exceptions">
        {hasProcessException && processOutcome}
        {(run.capture?.status === 'error' || captureErrors.length > 0) && (
          <div className="check-item">
            <span className="badge badge-danger">Artifact capture error</span>
            {captureErrors.map(message => <span key={message}>{message}</span>)}
          </div>
        )}
        {detail.capture_manifest_error && (
          <div className="check-item">
            <span className="badge badge-danger">Capture manifest error</span>
            <span>{detail.capture_manifest_error}</span>
          </div>
        )}
        {run.mlflow_error && (
          <div className="check-item">
            <span className="badge badge-danger">mlflow: error</span>
            <span>{run.mlflow_error}</span>
          </div>
        )}
        {sinkFailures.map(([name, info]) => (
          <div className="check-item" key={name}>
            <span className="badge badge-danger">{name}: error</span>
            {info.error && <span>{info.error}</span>}
          </div>
        ))}
      </div>

      {diag?.error_slices && (diag.error_slices.worst_slices.length > 0 || diag.error_slices.slices.length > 0) && (() => {
        const ranked = diag.error_slices.worst_slices.length > 0 ? diag.error_slices.worst_slices : diag.error_slices.slices;
        return (
          <div className="inspector-section" data-testid="error-slices-panel">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <span className="section-label" style={{ margin: 0 }}>Error slices</span>
              <span className="muted mono" style={{ fontSize: 11.5 }}>
                {diag.error_slices.slices.length} slices · {diag.error_slices.source_path}
              </span>
            </div>
            <table className="kv-table error-slices-table">
              <thead>
                <tr>
                  <th>Slice</th>
                  <th style={{ textAlign: 'right' }}>Count</th>
                  <th style={{ textAlign: 'right' }}>Metric</th>
                  <th style={{ textAlign: 'right' }}>Value</th>
                </tr>
              </thead>
              <tbody>
                {ranked.slice(0, 8).map((entry, idx) => (
                  <tr key={`${entry.slice}-${entry.metric}-${idx}`}>
                    <td>
                      <span className="mono">{entry.slice}</span>
                      {entry.worst_examples && entry.worst_examples.length > 0 && (
                        <div className="muted mono" style={{ fontSize: 11 }}>
                          {entry.worst_examples.slice(0, 2).join(' · ')}
                        </div>
                      )}
                    </td>
                    <td className="mono">{entry.count}</td>
                    <td className="mono muted">{entry.metric}</td>
                    <td className="mono">{fmtNum(entry.value, 4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })()}

      {(watchdogTrigger || watchdogEvents.length > 0) && (
        <div className="inspector-section">
          <strong style={{ display: 'block', marginBottom: 4 }}>Watchdog Events</strong>
          <div className="check-list">
            {watchdogTrigger && (
              <div className="check-item">
                <span className="badge badge-danger">
                  tier {watchdogTrigger.tier} · {watchdogTrigger.code}
                </span>
                <span>{watchdogTrigger.reason}</span>
              </div>
            )}
            {watchdogEvents.map(event => <RunEvent key={event.seq} event={event} />)}
          </div>
        </div>
      )}

      <details className="inspector-section run-details">
        <summary>Details</summary>

        {/* Independent 4-cell outcomes strip (Process, Ingestion, Capture, Publication) */}
        <div className="outcomes-grid" data-testid="run-outcomes">
          <div className="outcome-cell">
            <span className="outcome-cell-label">Process</span>
            <span className={`status-label status-tone-${statusToneFor(job?.status ?? run.status)}`}>
              <span className="status-glyph" aria-hidden="true">{statusGlyphFor(statusToneFor(job?.status ?? run.status))}</span>
              {job?.status ?? run.status}
            </span>
            <span className="outcome-cell-detail mono">
              {job?.exit_code != null ? `exit ${job.exit_code}` : run.kind === 'imported' ? 'imported' : '—'}
              {job?.signal ? ` · sig ${job.signal}` : ''}
              {job?.cancel_requested ? (run.status === 'cancelled' || job.status === 'terminated' ? ' · confirmed terminated' : ' · cancellation requested') : ''}
            </span>
          </div>
          <div className="outcome-cell">
            <span className="outcome-cell-label">Metric ingestion</span>
            <span className={`status-label status-tone-${statusToneFor(run.ingestion)}`}>
              <span className="status-glyph" aria-hidden="true">{statusGlyphFor(statusToneFor(run.ingestion))}</span>
              {run.ingestion}
            </span>
            <span className="outcome-cell-detail mono">{metrics.length} pts</span>
          </div>
          <div className="outcome-cell">
            <span className="outcome-cell-label">Artifact capture</span>
            <span className={`status-label status-tone-${run.capture?.status === 'complete' ? 'ok' : run.capture?.status === 'error' ? 'danger' : 'neutral'}`}>
              <span className="status-glyph" aria-hidden="true">{statusGlyphFor(run.capture?.status === 'complete' ? 'ok' : run.capture?.status === 'error' ? 'danger' : 'neutral')}</span>
              {run.capture ? run.capture.status : 'Not captured'}
            </span>
            <span className="outcome-cell-detail mono" title={run.capture?.sha256}>
              {run.capture ? shortHash(run.capture.sha256) : '—'}
            </span>
          </div>
          <div className="outcome-cell">
            <span className="outcome-cell-label">Publication</span>
            <span className={`status-label status-tone-${run.mlflow ? 'ok' : sinkOutcomes.length > 0 ? statusToneFor(sinkOutcomes[0]![1].status) : 'neutral'}`}>
              <span className="status-glyph" aria-hidden="true">{statusGlyphFor(run.mlflow ? 'ok' : sinkOutcomes.length > 0 ? statusToneFor(sinkOutcomes[0]![1].status) : 'neutral')}</span>
              {run.mlflow
                ? `mlflow: ${shortHash(run.mlflow.run_id)}`
                : sinkOutcomes.length > 0
                  ? sinkOutcomes.map(([name, info]) => `${name}: ${info.status}`).join(', ')
                  : 'Not published'}
            </span>
            <span className="outcome-cell-detail mono" title={run.mlflow?.uri}>
              {run.mlflow ? 'synced' : sinkOutcomes.length > 0 ? 'configured' : '—'}
            </span>
          </div>
        </div>

        {/* Key-value metadata & resource table */}
        <div className="inspector-section">
          <span className="section-label">Resources &amp; provenance</span>
          <table className="kv-table">
            <tbody>
              <tr>
                <th>Run ID<span className="sr-only">: </span></th>
                <td className="mono">{run.id}</td>
              </tr>
              <tr>
                <th>Protocol<span className="sr-only">: </span></th>
                <td>{run.spec.protocol.dataset} · {run.spec.protocol.split} · {run.spec.protocol.evaluation} · Epoch {run.protocol_epoch ?? 1}</td>
              </tr>
              <tr>
                <th>Provenance<span className="sr-only">: </span></th>
                <td>
                  {provenanceLabel}
                  {run.spec.job_kind ? ` · ${run.spec.job_kind}` : ''}
                  {run.spec.seed != null ? ` · Seed ${run.spec.seed}` : ''}
                </td>
              </tr>
              <tr>
                <th>Compute &amp; sandbox</th>
                <td className="mono">
                  {job?.device_ids && job.device_ids.length > 0 ? `GPU [${job.device_ids.join(',')}]` : 'CPU / unspecified'}
                  {job?.sandbox ? ` · sandbox: ${job.sandbox.effective_mode}` : ''}
                </td>
              </tr>
              {(run.provenance?.git_commit || run.provenance?.source_digest) && (
                <tr>
                  <th>Source binding</th>
                  <td className="mono">
                    {run.provenance.git_commit ? `git ${shortHash(run.provenance.git_commit)}${run.provenance.git_dirty ? ' (dirty)' : ''}` : ''}
                    {run.provenance.git_commit && run.provenance.source_digest ? ' · ' : ''}
                    {run.provenance.source_digest ? `src ${shortHash(run.provenance.source_digest)}` : ''}
                  </td>
                </tr>
              )}
              <tr>
                <th>Telemetry</th>
                <td className="mono">
                  {hasTelemetrySamples
                    ? `wall: ${wallSec !== null ? `${fmtNum(wallSec, 2)}s` : 'n/a'} · vram: ${peakVram !== null ? `${Math.round(peakVram)} MiB${totalVram ? ` / ${Math.round(totalVram)} MiB` : ''}` : 'n/a'} · gpu util: ${gpuUtil !== null ? `${fmtNum(gpuUtil, 1)}%` : 'n/a'} · steps/s: ${stepsPerSec !== null ? fmtNum(stepsPerSec, 2) : 'n/a'}${telemetry ? ` · samples: ${telemetry.samples}` : ''}`
                    : 'No CPU/GPU telemetry samples recorded for this run.'}
                </td>
              </tr>
              {run.import_source && (
                <tr>
                  <th>Import source</th>
                  <td className="mono">source: {run.import_source.uri} · external_id: {run.import_source.run_id}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Checkpoints & Captured Artifacts */}
        <div className="inspector-section">
          <span className="section-label">Checkpoints &amp; artifacts</span>
          {job?.checkpoint_ref && (
            <div className="check-item" style={{ marginBottom: 6 }}>
              <span className="badge badge-accent">Eval input checkpoint</span>
              <span className="mono">
                source {job.checkpoint_ref.run_id} · step {job.checkpoint_ref.step} · {job.checkpoint_ref.path} ·{' '}
                <span title={job.checkpoint_ref.sha256}>{shortHash(job.checkpoint_ref.sha256)}</span>
              </span>
            </div>
          )}
          {checkpoints.length > 0 ? (
            <div className="check-list" style={{ marginBottom: 6 }}>
              {checkpoints.map(ckpt => (
                <div key={`${ckpt.step}-${ckpt.sha256}`} className="check-item">
                  <span className="badge">checkpoint</span>
                  <span className="mono">
                    step {ckpt.step} · {ckpt.path} · src {ckpt.run_id} ·{' '}
                    <span title={ckpt.sha256}>{shortHash(ckpt.sha256)}</span>
                  </span>
                </div>
              ))}
            </div>
          ) : checkpointEvents.length === 0 && (
            <p className="muted" style={{ margin: '0 0 6px' }}>
              No checkpoints recorded.
            </p>
          )}
          {checkpointEvents.length > 0 && (
            <div className="check-list" style={{ marginBottom: 6 }}>
              {checkpointEvents.map(event => <RunEvent key={event.seq} event={event} />)}
            </div>
          )}

          {run.metrics_evidence && (
            <div className="check-item" style={{ marginBottom: 6 }}>
              <span className="badge">metrics evidence</span>
              <span className="mono">
                {run.metrics_evidence.artifact} ·{' '}
                <span title={run.metrics_evidence.sha256}>{shortHash(run.metrics_evidence.sha256)}</span>
              </span>
            </div>
          )}

          {capturedFiles.length > 0 ? (
            <div className="check-list">
              {capturedFiles.map(file => (
                <div key={`${file.role}-${file.path}`} className="check-item">
                  <span className="badge">{file.role}</span>
                  <span className="mono">{file.path}</span>
                  <span className="muted">{fmtBytes(file.size_bytes)}</span>
                  <span className="mono muted" title={file.sha256}>
                    {shortHash(file.sha256)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="muted" style={{ margin: 0 }}>
              No captured artifact files recorded.
            </p>
          )}
        </div>
      </details>
    </div>
  );
};

export const ExperimentInspector: React.FC<ExperimentInspectorProps> = ({
  inspectionRequest,
  slotPool,
  projectId = null,
  projectRoot = null,
  studyId,
  runs,
  jobs = [],
  runsError = null,
  busy = false,
  selectedRunId,
  baselineRunId,
  adoptedBaseline,
  recommendedRunId,
  launchAction,
  runDetailState,
  runEvidence,
  comparisonState,
  comparisonMetrics,
  compareBaselineId,
  compareCandidateId,
  compareAggregation,
  onSelectRun,
  onShowOverview,
  onRefreshRun,
  onRetryRuns,
  onOpenNewThread,
  onCancelRun,
  onCompareBaselineChange,
  onCompareCandidateChange,
  onCompareAggregationChange,
  onRunCompare,
}) => {
  const [query, setQuery] = useState('');
  const [comparisonQuery, setComparisonQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [groupReplicates, setGroupReplicates] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const search = query.trim().toLowerCase();
  const [order, setOrder] = useState('default');
  const searchInput = React.useRef<HTMLInputElement>(null);
  const runList = React.useRef<HTMLDivElement>(null);
  function clearFilters() {
    setQuery('');
    setFilter('all');
    searchInput.current?.focus();
  }
  useEffect(() => {
    setQuery('');
    setFilter('all');
    setExpandedGroups(new Set());
    setComparisonQuery('');
  }, [projectId, studyId]);
  const searched = useMemo(() => searchRuns(runs, search, baselineRunId, recommendedRunId),
    [runs, search, baselineRunId, recommendedRunId]);
  const comparisonRuns = useMemo<ComparisonRun[]>(() =>
    adoptedBaseline && !runs.some(run => run.id === adoptedBaseline.id) ? [adoptedBaseline, ...runs] : runs,
    [runs, adoptedBaseline]);
  const choices = useMemo(() => searchRuns(comparisonRuns, comparisonQuery.trim().toLowerCase(), baselineRunId, recommendedRunId),
    [comparisonRuns, comparisonQuery, baselineRunId, recommendedRunId]);
  const visible = useMemo(() => {
    const result = searched.filter(run => filter === 'all' || run.status === filter);
    if (order === 'seed') result.sort((a, b) => (a.seed ?? Infinity) - (b.seed ?? Infinity));
    if (order === 'name') result.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    if (order === 'newest' || order === 'oldest') {
      const timestamp = (run: RunListItem) => {
        const time = Date.parse(run.created_at ?? '');
        return Number.isFinite(time) ? (order === 'newest' ? -time : time) : Infinity;
      };
      result.sort((a, b) => timestamp(a) - timestamp(b));
    }
    return result;
  }, [searched, filter, order]);
  const selectedHidden = selectedRunId && runs.some(run => run.id === selectedRunId) &&
    !visible.some(run => run.id === selectedRunId);
  const replicateGroups = useMemo(() => groupVisibleRuns(visible), [visible]);
  const hasReplicates = replicateGroups.some(g => g.count > 1);
  const selectedGroup = groupReplicates && selectedRunId
    ? replicateGroups.find(g => g.count > 1 && g.items.some(r => r.id === selectedRunId))?.key
    : undefined;
  useEffect(() => {
    if (!selectedGroup) return;
    setExpandedGroups(prev => (prev.has(selectedGroup) ? prev : new Set([...prev, selectedGroup])));
  }, [selectedRunId, selectedGroup, projectId, studyId]);
  const [cancelTarget, setCancelTarget] = useState<RunListItem | null>(null);
  useEffect(() => {
    setCancelTarget(null);
  }, [projectId, studyId]);

  const jobByRunId = useMemo(() => new Map(jobs.map(j => [j.run_id, j])), [jobs]);
  const baseline = runs.find(run => run.id === baselineRunId);
  const baselineInStudy = Boolean(baseline);
  const baselineValue = baseline?.status === 'completed' && baseline.ingestion === 'complete' ? primaryValue(baseline) : null;
  const comparisonBaseline = comparisonRuns.find(run => run.id === compareBaselineId);
  const comparisonCandidate = comparisonRuns.find(run => run.id === compareCandidateId);
  const canCompare =
    Boolean(studyId) &&
    Boolean(comparisonBaseline) &&
    Boolean(comparisonCandidate) &&
    compareBaselineId !== compareCandidateId;

  const comparisonPanel = React.useRef<HTMLDivElement>(null);
  const inspectionRef = React.useRef<HTMLElement>(null);
  useEffect(() => {
    if (!inspectionRequest) return;
    const node = inspectionRequest.target === 'comparison' ? comparisonPanel.current : inspectionRef.current;
    if (inspectionRequest.target === 'overview') node?.focus({ preventScroll: true });
    node?.scrollIntoView?.({ block: 'start' });
  }, [inspectionRequest]);
  const advanced = React.useRef<HTMLDetailsElement>(null);
  function chooseComparison() {
    if (!advanced.current) return;
    advanced.current.open = true;
    advanced.current.querySelector<HTMLInputElement>('input[type="search"]')?.focus({ preventScroll: true });
    comparisonPanel.current?.scrollIntoView?.({ block: 'start' });
  }
  function backToRuns() {
    const target = runList.current?.querySelector<HTMLButtonElement>('.run-list-row[aria-current=true]') ?? searchInput.current;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'center' });
  }
  useEffect(() => {
    if (comparisonState.loading) comparisonPanel.current?.scrollIntoView?.({ block: 'start' });
  }, [comparisonState.loading]);

  function compareToBaseline(candidate: string) {
    if (!baselineInStudy || !baselineRunId || candidate === baselineRunId) return;
    onCompareBaselineChange(baselineRunId);
    onCompareCandidateChange(candidate);
    onCompareAggregationChange('final');
    onRunCompare([baselineRunId], [candidate], 'final');
  }
  const selected = runs.find(run => run.id === selectedRunId);
  const protectedRole = selected?.split_role === 'holdout' || selected?.split_role === 'test' ? selected.split_role : null;
  const parentId = selected?.parent_run_id;
  const parent = parentId && parentId !== selectedRunId ? runs.find(run => run.id === parentId) : null;
  const runName = (id: string) => runs.find(run => run.id === id)?.name ?? id;
  const diffParentId = runEvidence?.evidence.diff?.parent_run_id;
  const header = (
    <div className="row selected-run">
      <div className="run-name">
        <strong>{selected?.name ?? selectedRunId}</strong>
        {selected && selectedRunId && <div className="run-identifier">
          <code>{selectedRunId}</code>
          <Copy key={selectedRunId} text={selectedRunId} label="Copy run ID" className="btn-ghost btn-compact"/>
        </div>}
        {protectedRole && <small>Protected {protectedRole} · Excluded from validation summaries</small>}
        {parentId && <small title={parentId}>Parent · {parent
          ? <button type="button" className="run-parent" onClick={() => onSelectRun(parent.id)}>{parent.name}</button>
          : parentId}</small>}
      </div>
      {selected && (
        <span className={`status-label status-tone-${statusToneFor(selected.status)}`}>
          <span className="status-glyph" aria-hidden="true">{statusGlyphFor(statusToneFor(selected.status))}</span>
          {selected.status}
        </span>
      )}
      <div className="row run-actions">
        {onShowOverview && <button type="button" className="btn-ghost btn-compact" onClick={onShowOverview}>
          Run overview
        </button>}
        {!protectedRole && selectedRunId && baselineRunId && selectedRunId !== baselineRunId && (
          <button
            type="button"
            className="btn-primary btn-compact"
            disabled={!baselineInStudy || busy || comparisonState.loading}
            aria-describedby={!baselineInStudy ? 'external-baseline-note' : undefined}
            onClick={() => compareToBaseline(selectedRunId)}
          >
            Compare with baseline
          </button>
        )}
        <button type="button" className="btn-compact" onClick={onRefreshRun} disabled={runDetailState.loading || runDetailState.refreshing}>
          Refresh run
        </button>
      </div>
    </div>
  );
  const cmp = comparisonState.result;
  const metrics = runDetailState.loading && !runDetailState.detail ? (
    <p className="muted" style={{ margin: 0 }}>
      Loading run detail for {selectedRunId}…
    </p>
  ) : runDetailState.error && !runDetailState.detail ? (
    <div className="check-item">
      <span className="badge badge-danger">Error</span>
      <span>Failed to load {selectedRunId}: {runDetailState.error}</span>
      <button type="button" onClick={onRefreshRun}>Retry</button>
    </div>
  ) : runDetailState.detail ? (
    <RunDetailView
      key={JSON.stringify(runDetailState.owner)}
      detail={runDetailState.detail}
      refreshing={runDetailState.refreshing}
      pollingPaused={runDetailState.pollingPaused}
      error={runDetailState.error}
      onRefreshRun={onRefreshRun}
    />
  ) : null;

  return (
    <div className="card run-workspace" data-testid="experiment-inspector">
      <section className="run-browser" onKeyDown={findInPanel} aria-label="Run browser">
        <div className="card-header">
          <h2 className="card-title">Experiment Inspector</h2>
          <small role="status">{filter !== 'all' || search ? `${visible.length} of ` : ''}{runs.length} run{runs.length === 1 ? '' : 's'}</small>
        </div>

        {slotPool && <div className="pool-summary">
          <b>{slotPool.mode === 'gpu' ? 'GPU' : 'CPU'} pool</b>
          <span>{slotPool.free_slots} of {slotPool.effective_max_concurrent_runs} {slotPool.effective_max_concurrent_runs === 1 ? 'slot' : 'slots'} free</span>
          <span>{slotPool.active_job_ids.length} active {slotPool.active_job_ids.length === 1 ? 'job' : 'jobs'}</span>
          {slotPool.leased_device_ids.length > 0 && <span>Leased {slotPool.leased_device_ids.join(', ')}</span>}
        </div>}
        <div className="run-filters">
          <input ref={searchInput} type="search" placeholder="Run, metric, or seed:42" aria-label="Find a run or metric"
            aria-keyshortcuts="Control+f Meta+f" title="Find a run or metric (Ctrl+F)"
            value={query} onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                runList.current?.querySelector<HTMLButtonElement>('.run-list-row')?.focus();
              }
              if (e.key === 'Escape' && query) {
                e.preventDefault();
                e.stopPropagation();
                setQuery('');
              }
            }}/>
          <select aria-label="Run status" value={filter} onChange={e => setFilter(e.target.value)}>
            <option value="all">All statuses</option>
            {[...new Set([...runs.map(r => r.status), filter])].filter(v => v !== 'all').map(v => <option key={v}>{v}</option>)}
          </select>
          <select aria-label="Sort runs" value={order} onChange={e => setOrder(e.target.value)}>
            <option value="default">Default order</option>
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
            <option value="name">Name A–Z</option>
            <option value="seed">Seed ↑</option>
          </select>
          {(search || filter !== 'all') && <div className="run-filter-summary">
            <span>{!visible.length ? 'No matching runs' : selectedHidden ? 'Selected run hidden' : ''}</span>
            <button type="button" className="btn-ghost btn-compact" aria-label="Clear run filters" onClick={clearFilters}>Clear filters</button>
          </div>}
        </div>
        {runs.length > 1 && <div className="row run-list-tools">
            {hasReplicates && <button
              type="button"
              className={`seg-btn${groupReplicates ? ' active' : ''}`}
              aria-pressed={groupReplicates}
              onClick={() => setGroupReplicates(prev => !prev)}
            >
              {groupReplicates ? `Grouped (${replicateGroups.length})` : 'Group replicates'}
            </button>}
            <button type="button" className="btn-ghost btn-compact" onClick={chooseComparison}>
              <GitCompareArrows size={14} aria-hidden="true"/> Choose runs to compare
            </button>
        </div>}
        {groupReplicates && hasReplicates && <p className="group-note muted">
          Mean ± sample SD uses measured runs in this view. Use Compare to check matched seeds.
        </p>}
        {/* Run summary list */}
        <div className="inspector-section" style={{ marginTop: 0, paddingTop: 10 }}>
          {runsError && (
            <div className="check-item" role="alert" style={{ marginBottom: 8 }}>
              <span className="badge badge-danger">Runs error</span>
              <span>Failed to refresh run list: {runsError}</span>
              {onRetryRuns && (
                <button type="button" onClick={onRetryRuns}>
                  Retry
                </button>
              )}
            </div>
          )}
          {runs.length === 0 && !runsError ? (
            <EmptyState
              title="No runs recorded in this study yet"
              description="Start a study thread to propose and run a baseline, or refresh if a run was started from mlctl."
              action={
                <div className="row" style={{ gap: 6 }}>
                  {onOpenNewThread && (
                    <button type="button" className="btn-primary btn-compact" onClick={onOpenNewThread}>
                      Open study thread
                    </button>
                  )}
                  {onRetryRuns && (
                    <button type="button" className="btn-ghost btn-compact" onClick={onRetryRuns}>
                      Refresh runs
                    </button>
                  )}
                </div>
              }
            />
          ) : runs.length > 0 ? (
            <div className="run-list" role="list" aria-label="Study runs" ref={runList}
              onKeyDown={e => {
                if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
                const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.run-list-row')];
                const index = rows.findIndex(row => row === e.target);
                if (index < 0) return;
                e.preventDefault();
                if (index === 0 && e.key === 'ArrowUp') searchInput.current?.focus();
                else rows[index + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
              }}>
              {(() => {
                const isComparableToBaseline = (candidate: RunListItem): boolean =>
                  Boolean(
                    baseline &&
                    baselineValue !== null &&
                    candidate.study_id === baseline.study_id &&
                    candidate.protocol_epoch === baseline.protocol_epoch &&
                    candidate.metric === baseline.metric &&
                    candidate.direction === baseline.direction &&
                    hasMatchingEvaluation(candidate, baseline),
                  );
                const renderRunRow = (run: RunListItem, indented = false) => {
                  const isSelected = selectedRunId === run.id;
                  const isBaseline = baselineRunId === run.id;
                  const isRecommended = recommendedRunId === run.id;
                  const value = primaryValue(run);
                  const delta = !isBaseline && run.status === 'completed' && run.ingestion === 'complete' &&
                    value !== null && baselineValue !== null && isComparableToBaseline(run)
                    ? value - baselineValue : null;
                  const runJob = jobByRunId.get(run.id);
                  const cancelRequested = Boolean(
                    runJob?.cancel_requested ||
                      (runDetailState.detail?.run.id === run.id && runDetailState.detail.job?.cancel_requested),
                  );
                  const eligibleForCancel = run.status === 'active' || run.status === 'queued' || run.status === 'starting' || run.status === 'running';
                  return (
                    <div key={run.id} role="listitem" className={`run-list-item${indented ? ' run-list-item-nested' : ''}`}>
                      <button
                        type="button"
                        title={`${run.name} · ${run.id}`}
                        aria-current={isSelected ? 'true' : undefined}
                        className={`run-list-row ${isSelected ? 'selected' : ''}`}
                        onClick={() => onSelectRun(run.id)}
                      >
                        <span className="run-row-top">
                          <span className={`status-dot status-dot-${run.status}`} aria-hidden="true" />
                          <strong className="run-row-name">{run.name}</strong>
                        </span>
                        <span className="run-row-meta">
                          {run.seed != null && <span className="run-row-seed mono">Seed {run.seed}</span>}
                          <span className="run-row-status">{run.status}</span>
                          {cancelRequested && eligibleForCancel && !onCancelRun && (
                            <span className="muted">cancel requested</span>
                          )}
                          {isBaseline && <span className="run-tag">Baseline</span>}
                          {isRecommended && <span className="run-tag run-tag-ok">Recommended</span>}
                        </span>
                        <span className="run-list-metric mono">
                          {value !== null ? (
                            <>
                              <span className="metric-key">{run.metric}=</span>
                              <span className="metric-val">{fmtNum(value, 5)}</span>
                            </>
                          ) : run.split_role && run.split_role !== 'validation'
                            ? `Protected ${run.split_role}${run.ingestion === 'error' ? ' · metrics error' : ''}`
                            : run.ingestion === 'error' ? 'metrics error' : eligibleForCancel ? 'waiting…' : 'no metrics'}
                          {delta !== null && Number.isFinite(delta) && (
                            <span className={`run-delta ${(run.direction === 'minimize' ? delta < 0 : delta > 0) ? 'run-delta-good' : 'muted'}`}>
                              {' '}· {delta > 0 ? '+' : ''}{fmtNum(delta, 5)} vs baseline
                            </span>
                          )}
                        </span>
                      </button>
                      {onCancelRun && eligibleForCancel && (
                        <button
                          type="button"
                          className="btn-danger"
                          aria-label={`Cancel run ${run.id}`}
                          disabled={busy || cancelRequested}
                          onClick={() => setCancelTarget(run)}
                        >
                          {cancelRequested ? 'Requested' : 'Cancel'}
                        </button>
                      )}
                    </div>
                  );
                };

                if (!groupReplicates) {
                  return visible.map(run => renderRunRow(run, false));
                }

                return replicateGroups.map(group => {
                  if (group.count === 1) return renderRunRow(group.lead, false);
                  const isOpen = expandedGroups.has(group.key);
                  const hasRecommended = group.items.some(r => r.id === recommendedRunId);
                  const hasBaseline = group.items.some(r => r.id === baselineRunId);
                  const groupDelta = !hasBaseline && group.completedCount > 0 && group.mean !== null &&
                    baselineValue !== null && isComparableToBaseline(group.lead)
                    ? group.mean - baselineValue : null;
                  return (
                    <div key={group.key} role="listitem" className="replicate-group">
                      <button
                        type="button"
                        className="run-list-row replicate-group-row"
                        aria-expanded={isOpen}
                        onClick={() => {
                          setExpandedGroups(prev => {
                            const next = new Set(prev);
                            if (next.has(group.key)) next.delete(group.key);
                            else next.add(group.key);
                            return next;
                          });
                        }}
                      >
                        <span className="run-row-top">
                          <span className="muted mono" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                          <strong className="run-row-name">{group.baseName}</strong>
                        </span>
                        <span className="run-row-meta">
                          <span className="run-tag mono">n={group.completedCount}</span>
                          <small>{group.completedCount} of {group.count} measured</small>
                          {hasBaseline && <span className="run-tag">Baseline</span>}
                          {hasRecommended && <span className="run-tag run-tag-ok">Recommended</span>}
                        </span>
                        <span className="run-list-metric mono">
                          {group.mean !== null ? (
                            <>
                              <span className="metric-key">{group.lead.metric}=</span>
                              <span className="metric-val">{fmtNum(group.mean, 4)}</span>
                              {group.std !== null && <span className="muted"> ± {fmtNum(group.std, 4)}</span>}
                            </>
                          ) : group.lead.split_role && group.lead.split_role !== 'validation'
                            ? `Protected ${group.lead.split_role}` : 'no completed metrics'}
                          {groupDelta !== null && Number.isFinite(groupDelta) && (
                            <span className={`run-delta ${(group.lead.direction === 'minimize' ? groupDelta < 0 : groupDelta > 0) ? 'run-delta-good' : 'muted'}`}>
                              {' '}· {groupDelta > 0 ? '+' : ''}{fmtNum(groupDelta, 4)} vs baseline
                            </span>
                          )}
                        </span>
                      </button>
                      {isOpen && <div role="list" aria-label={`Replicates of ${group.baseName}`}>
                        {group.items.map(run => renderRunRow(run, true))}
                      </div>}
                    </div>
                  );
                });
              })()}
            </div>
          ) : null}
        </div>
      </section>
      <section ref={inspectionRef} tabIndex={-1} className="run-inspection" aria-label="Run inspection">
        {selectedRunId && runs.length > 0 && <button type="button" className="btn-ghost btn-compact return-to-runs" onClick={backToRuns}>
          <ArrowUp size={14} aria-hidden="true"/> Back to runs
        </button>}
        {launchAction}
        {!selectedRunId ? (
          !runsError && searched.length > 0 && <RunOverview runs={searched} search={Boolean(search)} filter={filter}
            baselineRunId={baselineRunId} recommendedRunId={recommendedRunId} onSelect={onSelectRun}
            onFilter={status => {
              setFilter(status);
              if (runList.current) runList.current.scrollTop = 0;
              searchInput.current?.scrollIntoView?.({ block: 'nearest' });
            }}/>
        ) : runEvidence ? (
          <RunEvidence {...runEvidence} runId={selectedRunId} metrics={metrics} header={header}
            runName={selected?.name} parentName={diffParentId ? runName(diffParentId) : undefined} />
        ) : <><div className="run-heading">{header}</div>{metrics}</>}

        {/* Explicit Run Comparison */}
        <div ref={comparisonPanel} className="inspector-section" data-testid="run-comparison-panel">
          <div className="row" style={{ marginBottom: 8 }}>
            <strong>Compare Runs</strong>
          </div>
          {baselineRunId && !baselineInStudy && (
            <p id="external-baseline-note" className="muted" style={{ margin: '0 0 8px' }}>
              Adopted baseline ({baselineRunId}) belongs to another study; scoped comparison is restricted to runs within this study.
            </p>
          )}

          <details ref={advanced} onKeyDown={event => { if (event.currentTarget.open) findInPanel(event); }}>
            <summary>Advanced comparison</summary>
            <div className="row compare-shortcuts">
              {selected && <>
                <button type="button" className="btn-ghost btn-compact" disabled={selected.id === compareBaselineId}
                  onClick={() => onCompareBaselineChange(selected.id)}>Use selected as baseline</button>
                <button type="button" className="btn-ghost btn-compact" disabled={selected.id === compareCandidateId}
                  onClick={() => onCompareCandidateChange(selected.id)}>Use selected as candidate</button>
              </>}
              <button type="button" className="btn-ghost btn-compact" disabled={!canCompare}
                onClick={() => {
                  onCompareBaselineChange(compareCandidateId);
                  onCompareCandidateChange(compareBaselineId);
                }}><ArrowLeftRight size={14} aria-hidden="true"/> Swap runs</button>
            </div>
            <div className="comparison-search">
              <input type="search" aria-label="Search comparison runs"
                aria-keyshortcuts="Control+f Meta+f" title="Search comparison runs (Ctrl+F)" placeholder="Filter by name, ID, seed:1 or epoch:2"
                value={comparisonQuery} onChange={event => setComparisonQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key !== 'Escape' || event.nativeEvent.isComposing || !comparisonQuery) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setComparisonQuery('');
                }}/>
              <small role="status">{choices.length} of {comparisonRuns.length} runs</small>
            </div>
            <div className="compare-controls">
              <ComparisonPicker label="Baseline" choices={choices} selected={comparisonBaseline} onChange={onCompareBaselineChange}/>
              <ComparisonPicker label="Candidate" choices={choices} selected={comparisonCandidate} onChange={onCompareCandidateChange}/>
              <label>
                <span className="muted">Aggregation</span>
                <select
                  aria-label="Comparison aggregation"
                  value={compareAggregation}
                  onChange={e => onCompareAggregationChange(e.target.value as AggregationPoint)}
                >
                  <option value="final">final</option>
                  <option value="best">best</option>
                  <option value="mean">mean</option>
                </select>
              </label>
              <button
                type="button"
                className="btn-primary"
                disabled={busy || !canCompare || comparisonState.loading}
                onClick={() => onRunCompare([compareBaselineId], [compareCandidateId], compareAggregation)}
              >
                {comparisonState.loading ? 'Comparing…' : 'Compare'}
              </button>
            </div>

            {comparisonBaseline && comparisonCandidate && comparisonBaseline.protocol_epoch !== comparisonCandidate.protocol_epoch &&
              <p role="status" className="muted">Different protocol epochs. The comparison will flag a protocol mismatch.</p>}
            {compareBaselineId && compareCandidateId && compareBaselineId === compareCandidateId && (
              <p className="muted" style={{ margin: '6px 0 0' }}>
                Choose two distinct runs to compare.
              </p>
            )}
          </details>
          {comparisonState.loading && <p role="status" className="muted">Comparing runs…</p>}

          {comparisonState.error && (
            <div className="check-item" style={{ marginTop: 8, justifyContent: 'space-between', flexWrap: 'wrap' }} role="alert">
              <div className="row" style={{ gap: 6 }}>
                <span className="badge badge-danger">Comparison error</span>
                <span>{comparisonState.error}</span>
              </div>
              {canCompare && (
                <button
                  type="button"
                  className="btn-ghost btn-compact"
                  onClick={() => onRunCompare([compareBaselineId], [compareCandidateId], compareAggregation)}
                >
                  Retry comparison
                </button>
              )}
            </div>
          )}

          {cmp && (
            <div className="compare-result" style={{ marginTop: 10 }} data-testid="comparison-result">
              <div className="comparison-context">
                <strong>{cmp.metric}</strong>
                <span>{cmp.direction === 'minimize' ? 'Lower is better' : 'Higher is better'}</span>
                <span>Epoch {cmp.protocol_epoch} · {cmp.aggregation_point}</span>
              </div>
              <dl className="comparison-values">
                <div>
                  <dt>Baseline</dt>
                  <dd>{fmtNum(cmp.baseline_mean, 6)}</dd>
                  <dd>{runName(compareBaselineId)}</dd>
                  <dd className="mono">{compareBaselineId}</dd>
                </div>
                <div>
                  <dt>Candidate</dt>
                  <dd>{fmtNum(cmp.candidate_mean, 6)}</dd>
                  <dd>{runName(compareCandidateId)}</dd>
                  <dd className="mono">{compareCandidateId}</dd>
                </div>
                <div>
                  <dt>Difference</dt>
                  <dd>{cmp.delta !== null ? `${cmp.delta > 0 ? '+' : ''}${fmtNum(cmp.delta, 6)}` : '—'}</dd>
                  <dd>Candidate − baseline</dd>
                </div>
              </dl>
              <div className="comparison-context">
                <span className={`badge ${cmp.compatibility !== 'comparable' ? statusBadgeClass(cmp.compatibility)
                  : cmp.comparability_tier === 'strict_matched' ? 'badge-ok' : 'badge-warn'}`}>
                  {humanizeComparability(cmp.compatibility === 'comparable' && cmp.comparability_tier ? cmp.comparability_tier : cmp.compatibility)}
                </span>
                <span>n={cmp.n_baseline} vs {cmp.n_candidate} · {cmp.paired ? 'paired' : 'unpaired'}</span>
              </div>
              <div className="row mono" style={{ fontSize: 12.5, marginBottom: 6 }}>
                {cmp.probability_of_improvement !== null && (
                  <span>Observed pairwise win rate · P(improve)={fmtNum(cmp.probability_of_improvement, 3)}</span>
                )}
                {cmp.paired_permutation_p_value !== null && (
                  <span>p={fmtNum(cmp.paired_permutation_p_value, 4)}</span>
                )}
              </div>

              {cmp.bootstrap_ci ? (
                <div className="muted mono" style={{ fontSize: 12, marginBottom: 6 }}>
                  {(cmp.bootstrap_ci.level * 100).toFixed(0)}% bootstrap CI: [{fmtNum(cmp.bootstrap_ci.lower, 6)},{' '}
                  {fmtNum(cmp.bootstrap_ci.upper, 6)}] ({cmp.bootstrap_ci.resamples} resamples)
                </div>
              ) : cmp.ci_omitted_reason ? (
                <div className="check-item" style={{ marginBottom: 6 }}>
                  <span className="badge badge-warn">Uncertainty omitted</span>
                  <span>{cmp.ci_omitted_reason}</span>
                </div>
              ) : null}

              {cmp.tie_breaker_diff && (
                <div className="muted mono" style={{ fontSize: 12, marginBottom: 6 }}>
                  mutable diff: {cmp.tie_breaker_diff.files_changed} {cmp.tie_breaker_diff.files_changed === 1 ? 'file' : 'files'} (+{cmp.tie_breaker_diff.lines_added}/-
                  {cmp.tie_breaker_diff.lines_removed})
                </div>
              )}

              {cmp.reasons.length > 0 && (
                <div className="check-list" style={{ marginBottom: 6 }}>
                  {cmp.reasons.map((reason, idx) => (
                    <div key={idx} className="check-item">
                      <span className="badge badge-danger">reason</span>
                      <span>{reason}</span>
                    </div>
                  ))}
                </div>
              )}

              {cmp.warnings.length > 0 && (
                <div className="check-list">
                  {cmp.warnings.map((warning, idx) => (
                    <div key={idx} className="check-item">
                      <span className="badge badge-warn">warning</span>
                      <span>{warning}</span>
                    </div>
                  ))}
                </div>
              )}
              {comparisonMetrics}
            </div>
          )}
        </div>
      </section>
      <ConfirmModal
        open={Boolean(cancelTarget)}
        title="Cancel Individual Active Run"
        description="Request cancellation for this specific owned run. Cancellation requested is distinct from confirmed termination. Stopping an orphaned process group requires explicit CLI confirmation (mlctl cancel <run_id> --orphan)."
        details={
          cancelTarget
            ? [
                `Project: ${projectRoot ?? projectId ?? '(current project)'}${projectId ? ` (${projectId})` : ''}`,
                `Study ID: ${cancelTarget.study_id}`,
                `Run: ${cancelTarget.name} (${cancelTarget.id})`,
              ]
            : []
        }
        confirmLabel="Request Run Cancellation"
        variant="danger"
        busy={busy}
        onCancel={() => setCancelTarget(null)}
        onConfirm={() => {
          const target = cancelTarget;
          if (!target || !onCancelRun) return;
          void onCancelRun(target.id).finally(() => setCancelTarget(null));
        }}
      />
    </div>
  );
};
