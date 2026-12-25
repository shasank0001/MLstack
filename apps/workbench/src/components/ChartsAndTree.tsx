import React, { useEffect, useState } from 'react';
import type { projectApi } from '../api.js';
import type { JobSummary, ReportDataResponse, ReportEpochSeries, RunListItem, RunTreeNode } from '../types.js';
import { LoadingState } from './ui/PanelState.js';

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
      <button type="button" onClick={() => { setData(null); setAttempt(n => n + 1); }}>Retry charts</button>
    </div>}
    {(data.tree || data.reportData) && <ChartsAndTree {...selection} {...data} />}
  </>;
}

const EPOCH_COLORS = ['light-dark(#0369a1, #38bdf8)', 'light-dark(#6d28d9, #a78bfa)', 'var(--warn)', 'light-dark(#be185d, #ec4899)'];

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
  const W = 520;
  const H = 228;
  const pad = { l: 64, r: 18, t: 18, b: 44 };
  const allPts = epochs.flatMap(e => e.trajectory_points);

  if (allPts.length === 0) {
    return (
      <div className="chart-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label="Metric trajectory">
          <text x={W / 2} y={H / 2} textAnchor="middle" fill="var(--muted)" fontSize="12">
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

  return (
    <div className="chart-wrap">
      <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="group" aria-label="Epoch-separated metric trajectory">
        <defs>
          <linearGradient id="ml-traj-best-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--ok)" stopOpacity="0.16" />
            <stop offset="100%" stopColor="var(--ok)" stopOpacity="0.0" />
          </linearGradient>
        </defs>
        {/* Horizontal gridlines + Y ticks */}
        {yAxis.ticks.map(v => {
          const y = yOf(v);
          return (
            <g key={v} className="chart-y-tick">
              <line x1={pad.l} y1={y} x2={W - pad.r} y2={y} stroke="var(--border)" strokeOpacity="0.65" strokeDasharray="2,3" />
              <text x={pad.l - 8} y={y + 3.5} textAnchor="end" fill="var(--muted)" fontSize="11.5">
                {fmtNum(v, 3)}
              </text>
            </g>
          );
        })}
        {/* X-axis ticks */}
        {xTicks.map(tick => {
          const x = xOf(tick);
          return (
            <g key={tick} className="chart-x-tick">
              <line x1={x} y1={H - pad.b} x2={x} y2={H - pad.b + 4} stroke="var(--muted)" />
              <text x={x} y={H - pad.b + 15} textAnchor="middle" fill="var(--muted)" fontSize="12">
                #{tick}
              </text>
            </g>
          );
        })}
        {/* Axis lines */}
        <line x1={pad.l} y1={pad.t} x2={pad.l} y2={H - pad.b} stroke="var(--border)" strokeWidth={1.2} />
        <line x1={pad.l} y1={H - pad.b} x2={W - pad.r} y2={H - pad.b} stroke="var(--border)" strokeWidth={1.2} />

        {/* Rotated Y-axis label */}
        <text
          x={14}
          y={(pad.t + (H - pad.b)) / 2}
          textAnchor="middle"
          fill="var(--muted)"
          fontSize="12"
          transform={`rotate(-90 14 ${(pad.t + (H - pad.b)) / 2})`}
        >
          {metric} ({direction})
        </text>

        {epochs.map((ep, ei) => {
          const color = EPOCH_COLORS[ei % EPOCH_COLORS.length]!;
          const pts = ep.trajectory_points;
          if (pts.length === 0) return null;
          const rawLine = pts.map(p => `${xOf(p.idx).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ');
          let best = pts[0]!.value;
          const bestCoords = pts.map(p => {
            best = direction === 'maximize' ? Math.max(best, p.value) : Math.min(best, p.value);
            return `${xOf(p.idx).toFixed(1)},${yOf(best).toFixed(1)}`;
          });
          const bestLine = bestCoords.join(' ');
          const bestArea = pts.length > 1
            ? `${xOf(pts[0]!.idx).toFixed(1)},${(H - pad.b).toFixed(1)} ${bestLine} ${xOf(pts[pts.length - 1]!.idx).toFixed(1)},${(H - pad.b).toFixed(1)}`
            : null;
          return (
            <g key={ep.protocol_epoch}>
              {bestArea && <polygon fill="url(#ml-traj-best-grad)" points={bestArea} />}
              <polyline fill="none" stroke={color} strokeDasharray="4 4" strokeOpacity={0.85} strokeWidth={1.5} points={rawLine} />
              <polyline fill="none" stroke="var(--ok)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" points={bestLine} />
              {pts.map(p => {
                const selected = selectedRunId === p.runId;
                const isHovered = hovered?.runId === p.runId;
                return (
                  <circle
                    key={p.runId}
                    cx={xOf(p.idx)}
                    cy={yOf(p.value)}
                    r={selected || isHovered ? 6 : 4.2}
                    fill={color}
                    stroke={selected || isHovered ? 'var(--text)' : 'none'}
                    strokeWidth={selected || isHovered ? 2 : 0}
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
        <text x={(pad.l + (W - pad.r)) / 2} y={H - 8} textAnchor="middle" fill="var(--muted)" fontSize="12">
          Run Order (#) · Study Trajectory ({metric}, {direction})
        </text>
      </svg>
      {hovered && (
        <div className="chart-tooltip" role="tooltip" data-testid="trajectory-tooltip">
          <strong>{hovered.name}</strong> <span className="mono muted">({hovered.runId})</span>
          <div className="mono">
            Run #{hovered.idx} · ep {hovered.epoch} · {metric}={fmtNum(hovered.value, 6)}
            {hovered.wallSec !== null ? ` · ${fmtWallTick(hovered.wallSec)}` : ''}
          </div>
        </div>
      )}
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
  const W = 520;
  const H = 228;
  const pad = { l: 64, r: 18, t: 18, b: 44 };
  const allPts = epochs.flatMap(e => e.pareto_points);

  if (allPts.length === 0) {
    return (
      <div className="chart-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label="Pareto frontier">
          <text x={W / 2} y={H / 2} textAnchor="middle" fill="var(--muted)" fontSize="12">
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
  minX = Math.max(0, minX - spanX * 0.05);
  maxX += spanX * 0.05;
  const yAxis = buildNiceAxis(Math.min(...allPts.map(p => p.value)), Math.max(...allPts.map(p => p.value)), 4);
  const minY = yAxis.min;
  const maxY = yAxis.max;

  const xOf = (x: number) => pad.l + ((x - minX) / (maxX - minX)) * (W - pad.l - pad.r);
  const yOf = (y: number) => pad.t + ((maxY - y) / (maxY - minY)) * (H - pad.t - pad.b);

  return (
    <div className="chart-wrap">
      <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="group" aria-label="Pareto frontier">
        {/* Horizontal gridlines + Y ticks */}
        {yAxis.ticks.map(v => {
          const y = yOf(v);
          return (
            <g key={`py-${v}`} className="chart-y-tick">
              <line x1={pad.l} y1={y} x2={W - pad.r} y2={y} stroke="var(--border)" strokeOpacity="0.65" strokeDasharray="2,3" />
              <text x={pad.l - 8} y={y + 3.5} textAnchor="end" fill="var(--muted)" fontSize="11.5">
                {fmtNum(v, 3)}
              </text>
            </g>
          );
        })}
        {/* Vertical gridlines + X ticks */}
        {[0, 0.25, 0.5, 0.75, 1].map(f => {
          const v = minX + f * (maxX - minX);
          const x = xOf(v);
          return (
            <g key={`px-${f}`} className="chart-x-tick">
              <line x1={x} y1={pad.t} x2={x} y2={H - pad.b} stroke="var(--border)" strokeDasharray="3,3" strokeOpacity={0.6} />
              <line x1={x} y1={H - pad.b} x2={x} y2={H - pad.b + 4} stroke="var(--muted)" />
              <text x={x} y={H - pad.b + 15} textAnchor="middle" fill="var(--muted)" fontSize="12">
                {fmtWallTick(v)}
              </text>
            </g>
          );
        })}
        {/* Axis lines */}
        <line x1={pad.l} y1={pad.t} x2={pad.l} y2={H - pad.b} stroke="var(--border)" strokeWidth={1.2} />
        <line x1={pad.l} y1={H - pad.b} x2={W - pad.r} y2={H - pad.b} stroke="var(--border)" strokeWidth={1.2} />

        {/* Rotated Y-axis label */}
        <text
          x={14}
          y={(pad.t + (H - pad.b)) / 2}
          textAnchor="middle"
          fill="var(--muted)"
          fontSize="12"
          transform={`rotate(-90 14 ${(pad.t + (H - pad.b)) / 2})`}
        >
          {metric}
        </text>

        {epochs.map((ep, ei) => {
          const color = EPOCH_COLORS[ei % EPOCH_COLORS.length]!;
          return (
            <g key={ep.protocol_epoch}>
              {ep.pareto_points.map(p => {
                const selected = selectedRunId === p.runId;
                const isHovered = hovered?.runId === p.runId;
                return (
                  <circle
                    key={p.runId}
                    cx={xOf(p.wallSec)}
                    cy={yOf(p.value)}
                    r={selected || isHovered ? 6.5 : p.isPareto ? 5.5 : 3.8}
                    fill={p.isPareto ? 'var(--ok)' : 'var(--bg)'}
                    stroke={selected || isHovered ? 'var(--text)' : p.isRoot ? 'var(--warn)' : p.isPareto ? 'none' : color}
                    strokeWidth={selected || isHovered ? 2.2 : 2}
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
        <text x={(pad.l + (W - pad.r)) / 2} y={H - 8} textAnchor="middle" fill="var(--muted)" fontSize="12">
          Wall Time (s) · Per-Epoch Pareto Frontier vs {metric}
        </text>
      </svg>
      {hovered && (
        <div className="chart-tooltip" role="tooltip" data-testid="pareto-tooltip">
          <strong>{hovered.name}</strong> <span className="mono muted">({hovered.runId})</span>
          {hovered.isPareto && <span className="badge badge-ok" style={{ marginLeft: 6 }}>Pareto</span>}
          {hovered.isRoot && <span className="badge badge-warn" style={{ marginLeft: 6 }}>Baseline</span>}
          <div className="mono">
            ep {hovered.epoch} · {metric}={fmtNum(hovered.value, 5)} · wall={fmtWallTick(hovered.wallSec)}
          </div>
        </div>
      )}
    </div>
  );
};

const TreeBranch: React.FC<{
  node: RunTreeNode;
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
}> = ({ node, selectedRunId, onSelectRun }) => {
  const metricValue = node.final_value !== undefined ? node.final_value : (node.value ?? null);
  const diagnosticFlags = node.diagnostics_summary?.flags ?? node.diagnostics_flags ?? [];

  return (
    <div className="tree-node">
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
        <div className="row">
          <span className={`status-dot status-dot-${node.status}`} aria-hidden="true" />
          <span className="run-row-status">{node.status}</span>
          <strong>{node.name}</strong>
          <span className="mono muted" style={{ fontSize: 11.5 }}>
            {node.id}
          </span>
          <small className="muted">Epoch {node.protocol_epoch}</small>
          {diagnosticFlags.map(flag => (
            <span key={flag} className={flag === 'loss_decreasing' ? 'muted' : 'badge badge-warn'}>
              {flag}
            </span>
          ))}
        </div>
        <span className="mono" style={{ fontSize: 12.5 }}>
          <span className="metric-key">{node.metric}=</span>
          <span className="metric-val">{fmtNum(metricValue, 5)}</span>
        </span>
      </div>
      {node.children.map(child => (
        <TreeBranch key={child.id} node={child} selectedRunId={selectedRunId} onSelectRun={onSelectRun} />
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
    <div style={{ marginTop: 12 }}>
      <div className="muted" style={{ marginBottom: 6 }}>
        Recorded GPU / Job Telemetry
      </div>
      <div className="telemetry-grid">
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
              className="telemetry-card"
              onClick={() => onSelectRun(job.run_id)}
            >
              <div className="telemetry-card-head">
                <strong className="mono">{job.run_id}</strong>
                <span className="muted">{job.status}</span>
              </div>
              <div className="telemetry-card-device muted">
                {job.device_ids && job.device_ids.length > 0 ? `GPU ${job.device_ids.join(', ')}` : 'Device assignment unavailable'}
              </div>
              <div className="telemetry-card-stats mono">
                {statParts.length > 0 ? statParts.join(' · ') : 'No telemetry samples'}
              </div>
              {watchdogLabel && (
                <span className="badge badge-danger" style={{ marginTop: 4 }}>watchdog: {watchdogLabel}</span>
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
        <h2 className="card-title">Live Metrics, Pareto Frontier &amp; Experiment Lineage Tree</h2>
        {epochs.length > 0 && (
          <div className="row">
            {epochs.map((ep, idx) => (
              <span key={ep.protocol_epoch} className="badge" style={{ borderColor: EPOCH_COLORS[idx % EPOCH_COLORS.length] }}>
                Epoch {ep.protocol_epoch} ({ep.trajectory_points.length})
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
          <div className="plot-key points"><span>Other runs</span><span>On frontier</span></div>
          <ParetoChart
            epochs={epochs}
            metric={metric}
            selectedRunId={selectedRunId}
            onSelectRun={onSelectRun}
          />
        </section>
      </div>}

      {reportData && <LiveTelemetryStrip jobs={reportData.jobs} onSelectRun={onSelectRun} />}

      {tree && <div style={{ marginTop: 14 }}>
        <div className="muted" style={{ marginBottom: 6 }}>
          Experiment Lineage Tree (click any run to inspect diff &amp; logs)
        </div>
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
