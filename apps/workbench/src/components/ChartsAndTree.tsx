import React, { useEffect, useState } from 'react';
import type { projectApi } from '../api.js';
import type { JobSummary, ReportDataResponse, ReportEpochSeries, RunListItem, RunTreeNode } from '../types.js';
import { LoadingState } from './ui/PanelState.js';
import { humanizeFlag, statusGlyphFor, statusToneFor } from './ui/format.js';

export interface ChartsAndTreeProps {
  reportData: ReportDataResponse | null;
  tree: RunTreeNode[] | null;
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
}

type StudyChartsProps = Pick<ChartsAndTreeProps, 'selectedRunId' | 'onSelectRun'> & {
  api: Pick<ReturnType<typeof projectApi>, 'fetchRunTree' | 'fetchReportData'>;
  studyId: string;
  runs: RunListItem[];
};

// Mounted per project and study. Only the visible panel needs the full metric history.
export default function StudyCharts({ api, studyId, runs, ...selection }: StudyChartsProps) {
  const [data, setData] = useState<Pick<ChartsAndTreeProps, 'tree' | 'reportData'> | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.allSettled([
      api.fetchRunTree(studyId, signal),
      api.fetchReportData(studyId, signal),
    ]).then(([lineage, metrics]) => {
      if (signal.aborted) return;
      setData({
        tree: lineage.status === 'fulfilled' && lineage.value.study_id === studyId ? lineage.value.tree : null,
        reportData: metrics.status === 'fulfilled' && metrics.value.report.study?.id === studyId ? metrics.value : null,
      });
    });
    return () => controller.abort();
  }, [api, studyId, runs, attempt]);

  if (!data) return <LoadingState label="Loading study charts…" />;
  return <>
    {(!data.tree || !data.reportData) && <div className="row" role="status">
      {!data.tree && <span>Run lineage unavailable.</span>}
      {!data.reportData && <span>Study metrics unavailable.</span>}
      <button type="button" className="btn-compact" onClick={() => { setData(null); setAttempt(n => n + 1); }}>Retry charts</button>
    </div>}
    {(data.tree || data.reportData) && <ChartsAndTree {...selection} {...data} />}
  </>;
}

function fmtNum(v: number | null | undefined, digits = 4): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return Number(v.toFixed(digits)).toString();
}

function fmtWallTick(sec: number): string {
  if (!Number.isFinite(sec)) return '0s';
  if (sec < 60) return `${Number(sec.toFixed(sec < 10 ? 1 : 0))}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s === 0 ? `${m}m` : `${m}m${s}s`;
}

function buildNiceAxis(rawMin: number, rawMax: number, count = 4): { min: number; max: number; ticks: number[] } {
  const span = Math.abs(rawMax - rawMin) < 1e-9 ? 1 : rawMax - rawMin;
  const rough = span / count;
  const pow10 = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / pow10;
  const step = (norm <= 1.2 ? 1 : norm <= 2.5 ? 2 : norm <= 6 ? 5 : 10) * pow10;
  let min = Math.floor((rawMin - span * 0.05) / step) * step;
  let max = Math.ceil((rawMax + span * 0.05) / step) * step;
  if (max <= min) {
    min = rawMin - 0.5;
    max = rawMax + 0.5;
  }
  const ticks: number[] = [];
  for (let v = min; v <= max + step * 0.01 && ticks.length < 7; v += step) {
    ticks.push(Number(v.toPrecision(6)));
  }
  return { min, max, ticks };
}

function buildIntegerTicks(maxIdx: number): number[] {
  if (maxIdx <= 1) return [1];
  if (maxIdx <= 6) return Array.from({ length: maxIdx }, (_, i) => i + 1);
  const steps = 4;
  const ticks = new Set<number>([1, maxIdx]);
  for (let i = 1; i < steps; i += 1) {
    ticks.add(Math.round(1 + ((maxIdx - 1) * i) / steps));
  }
  return [...ticks].sort((a, b) => a - b);
}

interface HoveredTrajectoryPoint {
  runId: string;
  name: string;
  epoch: number;
  idx: number;
  value: number;
  wallSec: number | null;
}

interface HoveredParetoPoint {
  runId: string;
  name: string;
  epoch: number;
  value: number;
  wallSec: number;
  isPareto: boolean;
  isRoot: boolean;
}

const TrajectoryChart: React.FC<{
  epochs: ReportEpochSeries[];
  metric: string;
  direction: 'maximize' | 'minimize';
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
}> = ({ epochs, metric, direction, selectedRunId, onSelectRun }) => {
  const [hovered, setHovered] = useState<HoveredTrajectoryPoint | null>(null);
  const W = 580;
  const H = 248;
  const pad = { l: 12, r: 62, t: 20, b: 34 };
  const allPts = epochs.flatMap(e => e.trajectory_points);

  if (allPts.length === 0) {
    return (
      <div className="chart-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label="Metric trajectory">
          <text x={W / 2} y={H / 2} textAnchor="middle" fill="var(--text-muted)" fontSize="12">
            No completed runs with primary metric yet
          </text>
        </svg>
      </div>
    );
  }

  const vals = allPts.map(p => p.value);
  const yAxis = buildNiceAxis(Math.min(...vals), Math.max(...vals), 4);
  const minY = yAxis.min;
  const maxY = yAxis.max;

  const maxIdx = Math.max(1, ...allPts.map(p => p.idx));
  const xTicks = buildIntegerTicks(maxIdx);
  const xOf = (idx: number) =>
    maxIdx === 1 ? (pad.l + (W - pad.r)) / 2 : pad.l + ((idx - 1) / (maxIdx - 1)) * (W - pad.l - pad.r);
  const yOf = (v: number) => pad.t + ((maxY - v) / (maxY - minY)) * (H - pad.t - pad.b);

  const selectedPt = selectedRunId
    ? epochs.flatMap(ep => ep.trajectory_points.map(p => ({ ...p, epoch: ep.protocol_epoch }))).find(p => p.runId === selectedRunId) ?? null
    : null;
  const readout = hovered ?? selectedPt;

  return (
    <div className="chart-wrap">
      <div
        className="chart-readout-bar mono"
        role={hovered ? 'tooltip' : undefined}
        data-testid={hovered ? 'trajectory-tooltip' : 'trajectory-readout'}
      >
        {readout ? (
          <>
            <span>
              Run #{readout.idx} · E{readout.epoch} · <strong>{readout.name}</strong>{' '}
              <span className="muted">({readout.runId})</span>
            </span>
            <span>
              {metric}=<strong>{fmtNum(readout.value, 6)}</strong>
              {readout.wallSec !== null ? ` · ${fmtWallTick(readout.wallSec)}` : ''}
            </span>
          </>
        ) : (
          <>
            <span>{metric} ({direction})</span>
            <span className="muted">{allPts.length} runs across {epochs.length} {epochs.length === 1 ? 'epoch' : 'epochs'}</span>
          </>
        )}
      </div>

      <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="group" aria-label="Epoch-separated metric trajectory">
        {/* Alternating neutral epoch bands (no rainbow epoch colors) */}
        {epochs.length > 1 && epochs.map((ep, ei) => {
          const pts = ep.trajectory_points;
          if (!pts.length) return null;
          const xStart = Math.max(pad.l, xOf(pts[0]!.idx) - 10);
          const xEnd = Math.min(W - pad.r, xOf(pts[pts.length - 1]!.idx) + 10);
          return (
            <g key={`band-${ep.protocol_epoch}`}>
              {ei % 2 === 1 && (
                <rect x={xStart} y={pad.t} width={Math.max(0, xEnd - xStart)} height={H - pad.t - pad.b} fill="var(--surface-alt)" />
              )}
              <text x={xStart + 4} y={pad.t - 6} fill="var(--text-muted)" fontSize="10.5" fontFamily="var(--mono)">
                E{ep.protocol_epoch}
              </text>
            </g>
          );
        })}

        {/* Solid horizontal gridlines + right-aligned mono Y ticks */}
        {yAxis.ticks.map(v => {
          const y = yOf(v);
          return (
            <g key={v} className="chart-y-tick">
              <line x1={pad.l} y1={y} x2={W - pad.r} y2={y} stroke="var(--grid)" strokeWidth={1} />
              <text x={W - pad.r + 8} y={y + 3.5} textAnchor="start" fill="var(--text-muted)" fontSize="11" fontFamily="var(--mono)">
                {fmtNum(v, 3)}
              </text>
            </g>
          );
        })}

        {/* Baseline axis + mono X ticks */}
        <line x1={pad.l} y1={H - pad.b} x2={W - pad.r} y2={H - pad.b} stroke="var(--border)" strokeWidth={1} />
        {xTicks.map(tick => {
          const x = xOf(tick);
          return (
            <g key={tick} className="chart-x-tick">
              <line x1={x} y1={H - pad.b} x2={x} y2={H - pad.b + 4} stroke="var(--border-strong)" />
              <text x={x} y={H - pad.b + 16} textAnchor="middle" fill="var(--text-muted)" fontSize="11" fontFamily="var(--mono)">
                #{tick}
              </text>
            </g>
          );
        })}

        {/* Vertical crosshair on hover */}
        {hovered && (
          <line
            x1={xOf(hovered.idx)}
            y1={pad.t}
            x2={xOf(hovered.idx)}
            y2={H - pad.b}
            stroke="var(--text-muted)"
            strokeWidth={1}
            strokeOpacity={0.5}
          />
        )}

        {epochs.map(ep => {
          const pts = ep.trajectory_points;
          if (pts.length === 0) return null;
          // Quiet neutral observed curve (1px, 35% opacity, solid — no dashed noise)
          const rawLine = pts.map(p => `${xOf(p.idx).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ');
          // Step-after best-so-far frontier in signal orange
          let best = pts[0]!.value;
          const stepParts: string[] = [];
          for (let i = 0; i < pts.length; i += 1) {
            const p = pts[i]!;
            const nextBest = direction === 'maximize' ? Math.max(best, p.value) : Math.min(best, p.value);
            const px = xOf(p.idx).toFixed(1);
            if (i === 0) {
              stepParts.push(`M ${px} ${yOf(nextBest).toFixed(1)}`);
            } else {
              stepParts.push(`H ${px}`);
              if (nextBest !== best) {
                stepParts.push(`V ${yOf(nextBest).toFixed(1)}`);
              }
            }
            best = nextBest;
          }
          const bestPath = stepParts.join(' ');
          return (
            <g key={ep.protocol_epoch}>
              <polyline fill="none" stroke="var(--series-baseline)" strokeOpacity={0.35} strokeWidth={1} points={rawLine} />
              <path fill="none" stroke="var(--accent)" strokeWidth={1.8} strokeLinejoin="miter" d={bestPath} />
              {pts.map(p => {
                const selected = selectedRunId === p.runId;
                const isHovered = hovered?.runId === p.runId;
                return (
                  <circle
                    key={p.runId}
                    cx={xOf(p.idx)}
                    cy={yOf(p.value)}
                    r={selected || isHovered ? 5 : 3.2}
                    fill={selected || isHovered ? 'var(--accent)' : 'var(--text-muted)'}
                    stroke={selected || isHovered ? 'var(--text)' : 'var(--surface)'}
                    strokeWidth={selected || isHovered ? 1.5 : 1}
                    style={{ cursor: 'pointer' }}
                    role="button"
                    tabIndex={0}
                    aria-label={`Select run ${p.name} (${p.runId}), epoch ${ep.protocol_epoch}, ${metric} ${p.value}`}
                    onClick={() => onSelectRun(p.runId)}
                    onMouseEnter={() =>
                      setHovered({
                        runId: p.runId,
                        name: p.name,
                        epoch: ep.protocol_epoch,
                        idx: p.idx,
                        value: p.value,
                        wallSec: p.wallSec,
                      })
                    }
                    onMouseLeave={() => setHovered(prev => (prev?.runId === p.runId ? null : prev))}
                    onFocus={() =>
                      setHovered({
                        runId: p.runId,
                        name: p.name,
                        epoch: ep.protocol_epoch,
                        idx: p.idx,
                        value: p.value,
                        wallSec: p.wallSec,
                      })
                    }
                    onBlur={() => setHovered(prev => (prev?.runId === p.runId ? null : prev))}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectRun(p.runId);
                      }
                    }}
                  >
                    <title>
                      Epoch {ep.protocol_epoch} · {p.name} ({p.runId}): {metric}={fmtNum(p.value, 6)}
                    </title>
                  </circle>
                );
              })}
            </g>
          );
        })}
      </svg>
    </div>
  );
};

const ParetoChart: React.FC<{
  epochs: ReportEpochSeries[];
  metric: string;
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
}> = ({ epochs, metric, selectedRunId, onSelectRun }) => {
  const [hovered, setHovered] = useState<HoveredParetoPoint | null>(null);
  const W = 440;
  const H = 248;
  const pad = { l: 12, r: 62, t: 20, b: 34 };
  const allPts = epochs.flatMap(e => e.pareto_points);

  if (allPts.length === 0) {
    return (
      <div className="chart-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label="Pareto frontier">
          <text x={W / 2} y={H / 2} textAnchor="middle" fill="var(--text-muted)" fontSize="12">
            No wall-time telemetry recorded yet
          </text>
        </svg>
      </div>
    );
  }

  let minX = Math.min(...allPts.map(p => p.wallSec));
  let maxX = Math.max(...allPts.map(p => p.wallSec));
  if (Math.abs(maxX - minX) < 1e-6) {
    minX = Math.max(0, minX - 1);
    maxX += 1;
  }
  const spanX = maxX - minX;
  minX = Math.max(0, minX - spanX * 0.06);
  maxX += spanX * 0.06;
  const yAxis = buildNiceAxis(Math.min(...allPts.map(p => p.value)), Math.max(...allPts.map(p => p.value)), 4);
  const minY = yAxis.min;
  const maxY = yAxis.max;

  const xOf = (x: number) => pad.l + ((x - minX) / (maxX - minX)) * (W - pad.l - pad.r);
  const yOf = (y: number) => pad.t + ((maxY - y) / (maxY - minY)) * (H - pad.t - pad.b);

  // Deterministic 2px micro-jitter for colliding wallSec/value points so rings never completely mask each other
  const seenCoords = new Map<string, number>();

  return (
    <div className="chart-wrap">
      <div
        className="chart-readout-bar mono"
        role={hovered ? 'tooltip' : undefined}
        data-testid={hovered ? 'pareto-tooltip' : 'pareto-readout'}
      >
        {hovered ? (
          <>
            <span>
              <strong>{hovered.name}</strong>
              {hovered.isPareto ? ' · Pareto' : ''}
              {hovered.isRoot ? ' · Baseline' : ''}
            </span>
            <span>
              {metric}=<strong>{fmtNum(hovered.value, 5)}</strong> · {fmtWallTick(hovered.wallSec)}
            </span>
          </>
        ) : (
          <>
            <span>Wall time vs {metric}</span>
            <span className="muted">
              {allPts.filter(p => p.isPareto).length} on frontier · {allPts.length} timed
            </span>
          </>
        )}
      </div>

      <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="group" aria-label="Pareto frontier">
        {/* Solid horizontal gridlines + right-aligned mono Y ticks */}
        {yAxis.ticks.map(v => {
          const y = yOf(v);
          return (
            <g key={`py-${v}`} className="chart-y-tick">
              <line x1={pad.l} y1={y} x2={W - pad.r} y2={y} stroke="var(--grid)" strokeWidth={1} />
              <text x={W - pad.r + 8} y={y + 3.5} textAnchor="start" fill="var(--text-muted)" fontSize="11" fontFamily="var(--mono)">
                {fmtNum(v, 3)}
              </text>
            </g>
          );
        })}

        {/* Baseline axis + mono X wall-time ticks */}
        <line x1={pad.l} y1={H - pad.b} x2={W - pad.r} y2={H - pad.b} stroke="var(--border)" strokeWidth={1} />
        {[0, 0.25, 0.5, 0.75, 1].map(f => {
          const v = minX + f * (maxX - minX);
          const x = xOf(v);
          return (
            <g key={`px-${f}`} className="chart-x-tick">
              <line x1={x} y1={H - pad.b} x2={x} y2={H - pad.b + 4} stroke="var(--border-strong)" />
              <text x={x} y={H - pad.b + 16} textAnchor="middle" fill="var(--text-muted)" fontSize="11" fontFamily="var(--mono)">
                {fmtWallTick(v)}
              </text>
            </g>
          );
        })}

        {epochs.map(ep => {
          const frontierPts = [...ep.pareto_points].filter(p => p.isPareto).sort((a, b) => a.wallSec - b.wallSec);
          const frontierPath = frontierPts.length > 1
            ? frontierPts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xOf(p.wallSec).toFixed(1)} ${yOf(p.value).toFixed(1)}`).join(' ')
            : null;
          return (
            <g key={ep.protocol_epoch}>
              {frontierPath && (
                <path fill="none" stroke="var(--accent)" strokeWidth={1.25} strokeOpacity={0.75} d={frontierPath} />
              )}
              {ep.pareto_points.map(p => {
                const selected = selectedRunId === p.runId;
                const isHovered = hovered?.runId === p.runId;
                const coordKey = `${Math.round(xOf(p.wallSec) / 3)}:${Math.round(yOf(p.value) / 3)}`;
                const dupeIdx = seenCoords.get(coordKey) ?? 0;
                seenCoords.set(coordKey, dupeIdx + 1);
                const jitterX = dupeIdx === 0 ? 0 : ((dupeIdx % 2 === 1 ? 1 : -1) * Math.ceil(dupeIdx / 2) * 2);
                const cx = xOf(p.wallSec) + jitterX;
                const cy = yOf(p.value);
                return (
                  <circle
                    key={p.runId}
                    cx={cx}
                    cy={cy}
                    r={selected || isHovered ? 5.5 : p.isPareto ? 4.2 : 3.2}
                    fill={p.isPareto ? 'var(--accent)' : 'var(--surface)'}
                    fillOpacity={p.isPareto ? 1 : 0.9}
                    stroke={selected || isHovered ? 'var(--text)' : p.isPareto ? 'var(--surface)' : 'var(--text-muted)'}
                    strokeOpacity={p.isPareto || selected || isHovered ? 1 : 0.55}
                    strokeWidth={selected || isHovered ? 1.8 : 1.25}
                    style={{ cursor: 'pointer' }}
                    role="button"
                    tabIndex={0}
                    aria-label={`Select Pareto run ${p.name} (${p.runId}), ${metric} ${p.value}, ${p.wallSec}s${p.isPareto ? ', on frontier' : ''}`}
                    onClick={() => onSelectRun(p.runId)}
                    onMouseEnter={() =>
                      setHovered({
                        runId: p.runId,
                        name: p.name,
                        epoch: ep.protocol_epoch,
                        value: p.value,
                        wallSec: p.wallSec,
                        isPareto: p.isPareto,
                        isRoot: p.isRoot,
                      })
                    }
                    onMouseLeave={() => setHovered(prev => (prev?.runId === p.runId ? null : prev))}
                    onFocus={() =>
                      setHovered({
                        runId: p.runId,
                        name: p.name,
                        epoch: ep.protocol_epoch,
                        value: p.value,
                        wallSec: p.wallSec,
                        isPareto: p.isPareto,
                        isRoot: p.isRoot,
                      })
                    }
                    onBlur={() => setHovered(prev => (prev?.runId === p.runId ? null : prev))}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectRun(p.runId);
                      }
                    }}
                  >
                    <title>
                      Epoch {ep.protocol_epoch} · {p.name} ({p.runId}): {metric}={fmtNum(p.value, 5)}, wall=
                      {fmtNum(p.wallSec, 1)}s{p.isPareto ? ' [Pareto]' : ''}
                    </title>
                  </circle>
                );
              })}
            </g>
          );
        })}
      </svg>
    </div>
  );
};

const TreeBranch: React.FC<{
  node: RunTreeNode;
  depth?: number;
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
}> = ({ node, depth = 0, selectedRunId, onSelectRun }) => {
  const metricValue = node.final_value !== undefined ? node.final_value : (node.value ?? null);
  const rawFlags = node.diagnostics_summary?.flags ?? node.diagnostics_flags ?? [];
  const anomalyLabels = rawFlags.map(f => humanizeFlag(f)).filter((label): label is string => Boolean(label));
  const tone = statusToneFor(node.status);

  return (
    <div className={depth === 0 ? 'tree-node-root' : 'tree-node'}>
      <div
        className={`tree-row ${selectedRunId === node.id ? 'selected' : ''}`}
        role="button"
        tabIndex={0}
        onClick={() => onSelectRun(node.id)}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectRun(node.id);
          }
        }}
      >
        <div className="row" style={{ gap: 8, minWidth: 0, flex: 1 }}>
          <span className={`status-glyph status-tone-${tone}`} aria-hidden="true">{statusGlyphFor(tone)}</span>
          <span className="mono muted" style={{ fontSize: 11.5 }}>{node.id}</span>
          <strong style={{ fontWeight: 500, fontSize: 13 }}>{node.name}</strong>
          <small className="muted mono" style={{ fontSize: 11 }}>E{node.protocol_epoch}</small>
          {rawFlags.length > 0 && <span className="sr-only">{rawFlags.join(' ')}</span>}
          {anomalyLabels.length > 0 && (
            <span
              className="lineage-flag-count"
              title={anomalyLabels.join(' · ')}
              aria-label={`Diagnostics: ${anomalyLabels.join(', ')}`}
            >
              ▲ {anomalyLabels.length}
            </span>
          )}
        </div>
        <span className="mono" style={{ fontSize: 12, flex: 'none' }}>
          <span className="metric-key">{node.metric}=</span>
          <span className="metric-val">{fmtNum(metricValue, 5)}</span>
        </span>
      </div>
      {node.children.map(child => (
        <TreeBranch key={child.id} node={child} depth={depth + 1} selectedRunId={selectedRunId} onSelectRun={onSelectRun} />
      ))}
    </div>
  );
};

const LiveTelemetryStrip: React.FC<{ jobs: JobSummary[]; onSelectRun: (runId: string) => void }> = ({
  jobs,
  onSelectRun,
}) => {
  const liveJobs = jobs.filter(j => ['queued', 'starting', 'running'].includes(j.status) || j.telemetry || j.watchdog_trigger);
  if (liveJobs.length === 0) return null;
  return (
    <div className="inspector-section">
      <span className="section-label">Recorded GPU &amp; job telemetry</span>
      <div className="telemetry-strip">
        {liveJobs.slice(-4).map(job => {
          const util = job.telemetry?.last_gpu_util_pct ?? job.telemetry?.mean_gpu_util_pct ?? job.telemetry?.gpu_util_pct ?? null;
          const vram = job.telemetry?.peak_vram_mib ?? job.telemetry?.gpu_mem_mb ?? null;
          const wall = job.telemetry?.wall_time_sec ?? job.telemetry?.elapsed_sec ?? null;
          const watchdogLabel = job.watchdog_trigger?.code ?? job.watchdog_trigger?.rule ?? null;
          const statParts = [
            util != null ? `${Math.round(util)}% util` : null,
            vram != null ? `${Math.round(vram)} MiB` : null,
            wall != null ? `${Math.round(wall)}s` : null,
          ].filter(Boolean);
          return (
            <button
              key={job.id}
              type="button"
              className="telemetry-row-btn"
              onClick={() => onSelectRun(job.run_id)}
            >
              <strong className="mono" style={{ fontWeight: 500 }}>{job.run_id}</strong>
              <span className="muted">
                {job.device_ids && job.device_ids.length > 0 ? `GPU ${job.device_ids.join(', ')}` : 'Device assignment unavailable'}
              </span>
              <span className="mono">
                {statParts.length > 0 ? statParts.join(' · ') : 'No telemetry samples'}
              </span>
              {watchdogLabel && (
                <span className="status-label status-tone-danger">■ {watchdogLabel}</span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
};

export const ChartsAndTree: React.FC<ChartsAndTreeProps> = ({
  reportData,
  tree,
  selectedRunId,
  onSelectRun,
}) => {
  const metric = reportData?.report.metric ?? 'metric';
  const direction = reportData?.report.direction ?? 'minimize';
  const epochs = reportData?.report.epochs ?? [];

  return (
    <div className="card">
      <div className="card-header">
        <h2 className="card-title">Study trajectory &amp; lineage</h2>
        {epochs.length > 0 && (
          <div className="row" style={{ gap: 12 }}>
            {epochs.map(ep => (
              <span key={ep.protocol_epoch} className="muted mono" style={{ fontSize: 12 }}>
                E{ep.protocol_epoch} · {ep.trajectory_points.length} runs
              </span>
            ))}
          </div>
        )}
      </div>

      {reportData && <div className="chart-grid">
        <section>
          <h3>Study trajectory</h3>
          <div className="plot-key"><span>Observed</span><span>Best so far</span></div>
          <TrajectoryChart
            epochs={epochs}
            metric={metric}
            direction={direction}
            selectedRunId={selectedRunId}
            onSelectRun={onSelectRun}
          />
        </section>
        <section>
          <h3>Pareto frontier</h3>
          <div className="plot-key points"><span>Dominated</span><span>On frontier</span></div>
          <ParetoChart
            epochs={epochs}
            metric={metric}
            selectedRunId={selectedRunId}
            onSelectRun={onSelectRun}
          />
        </section>
      </div>}

      {reportData && <LiveTelemetryStrip jobs={reportData.jobs} onSelectRun={onSelectRun} />}

      {tree && <div className="inspector-section">
        <span className="section-label">Experiment lineage</span>
        {tree.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>
            No runs recorded in this study yet.
          </p>
        ) : (
          tree.map(root => (
            <TreeBranch key={root.id} node={root} selectedRunId={selectedRunId} onSelectRun={onSelectRun} />
          ))
        )}
      </div>}
    </div>
  );
};
