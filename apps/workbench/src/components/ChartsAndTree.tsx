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

const EPOCH_COLORS = ['#38bdf8', '#a78bfa', '#f59e0b', '#ec4899'];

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
  let minY = Math.min(...vals);
  let maxY = Math.max(...vals);
  if (Math.abs(maxY - minY) < 1e-9) {
    minY -= 0.5;
    maxY += 0.5;
  }
  const spanY = maxY - minY;
  minY -= spanY * 0.1;
  maxY += spanY * 0.1;

  const maxIdx = Math.max(1, ...allPts.map(p => p.idx));
  const xTicks = buildIntegerTicks(maxIdx);
  const xOf = (idx: number) =>
    maxIdx === 1 ? (pad.l + (W - pad.r)) / 2 : pad.l + ((idx - 1) / (maxIdx - 1)) * (W - pad.l - pad.r);
  const yOf = (v: number) => pad.t + ((maxY - v) / (maxY - minY)) * (H - pad.t - pad.b);

  return (
    <div className="chart-wrap">
      <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="group" aria-label="Epoch-separated metric trajectory">
        {/* Horizontal gridlines + Y ticks */}
        {[0, 0.25, 0.5, 0.75, 1].map(f => {
          const v = minY + f * (maxY - minY);
          const y = yOf(v);
          return (
            <g key={f} className="chart-y-tick">
              <line x1={pad.l} y1={y} x2={W - pad.r} y2={y} stroke="var(--border)" strokeDasharray="3,3" />
              <line x1={pad.l - 4} y1={y} x2={pad.l} y2={y} stroke="var(--muted)" />
              <text x={pad.l - 7} y={y + 3.5} textAnchor="end" fill="var(--muted)" fontSize="10">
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
              <text x={x} y={H - pad.b + 15} textAnchor="middle" fill="var(--muted)" fontSize="10">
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
          fontSize="10.5"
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
          const bestLine = pts
            .map(p => {
              best = direction === 'maximize' ? Math.max(best, p.value) : Math.min(best, p.value);
              return `${xOf(p.idx).toFixed(1)},${yOf(best).toFixed(1)}`;
            })
            .join(' ');
          return (
            <g key={ep.protocol_epoch}>
              <polyline fill="none" stroke={color} strokeOpacity={0.45} strokeWidth={1.5} points={rawLine} />
              <polyline fill="none" stroke="#22c55e" strokeWidth={2.2} points={bestLine} />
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
                    aria-label={`Select run ${p.name} (${p.runId})`}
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
        <text x={(pad.l + (W - pad.r)) / 2} y={H - 8} textAnchor="middle" fill="var(--muted)" fontSize="10.5">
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
  let minY = Math.min(...allPts.map(p => p.value));
  let maxY = Math.max(...allPts.map(p => p.value));
  if (Math.abs(maxX - minX) < 1e-6) {
    minX = Math.max(0, minX - 1);
    maxX += 1;
  }
  if (Math.abs(maxY - minY) < 1e-9) {
    minY -= 0.5;
    maxY += 0.5;
  }
  const spanX = maxX - minX;
  minX = Math.max(0, minX - spanX * 0.05);
  maxX += spanX * 0.05;
  const spanY = maxY - minY;
  minY -= spanY * 0.1;
  maxY += spanY * 0.1;

  const xOf = (x: number) => pad.l + ((x - minX) / (maxX - minX)) * (W - pad.l - pad.r);
  const yOf = (y: number) => pad.t + ((maxY - y) / (maxY - minY)) * (H - pad.t - pad.b);

  return (
    <div className="chart-wrap">
      <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="group" aria-label="Pareto frontier">
        {/* Horizontal gridlines + Y ticks */}
        {[0, 0.25, 0.5, 0.75, 1].map(f => {
          const v = minY + f * (maxY - minY);
          const y = yOf(v);
          return (
            <g key={`py-${f}`} className="chart-y-tick">
              <line x1={pad.l} y1={y} x2={W - pad.r} y2={y} stroke="var(--border)" strokeDasharray="3,3" />
              <line x1={pad.l - 4} y1={y} x2={pad.l} y2={y} stroke="var(--muted)" />
              <text x={pad.l - 7} y={y + 3.5} textAnchor="end" fill="var(--muted)" fontSize="10">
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
              <text x={x} y={H - pad.b + 15} textAnchor="middle" fill="var(--muted)" fontSize="10">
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
          fontSize="10.5"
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
                    fill={p.isPareto ? '#22c55e' : color}
                    stroke={selected || isHovered ? 'var(--text)' : p.isRoot ? '#f59e0b' : 'none'}
                    strokeWidth={selected || isHovered ? 2.2 : 2}
                    style={{ cursor: 'pointer' }}
                    role="button"
                    tabIndex={0}
                    aria-label={`Select Pareto run ${p.name} (${p.runId})`}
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
        <text x={(pad.l + (W - pad.r)) / 2} y={H - 8} textAnchor="middle" fill="var(--muted)" fontSize="10.5">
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
  const statusClass =
    node.status === 'completed'
      ? 'badge-ok'
      : node.status === 'active'
        ? 'badge-accent'
        : node.status === 'failed'
          ? 'badge-danger'
          : 'badge-warn';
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
          <span className={`badge ${statusClass}`}>{node.status}</span>
          <strong>{node.name}</strong>
          <span className="mono muted" style={{ fontSize: 11.5 }}>
            {node.id}
          </span>
          <span className="badge">ep {node.protocol_epoch}</span>
          {diagnosticFlags.map(flag => (
            <span key={flag} className="badge badge-warn">
              {flag}
            </span>
          ))}
        </div>
        <span className="mono" style={{ fontSize: 12.5 }}>
          {node.metric}={fmtNum(metricValue, 5)}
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
      <div className="row">
        {liveJobs.slice(-4).map(job => {
          const util = job.telemetry?.last_gpu_util_pct ?? job.telemetry?.mean_gpu_util_pct ?? job.telemetry?.gpu_util_pct ?? null;
          const vram = job.telemetry?.peak_vram_mib ?? job.telemetry?.gpu_mem_mb ?? null;
          const wall = job.telemetry?.wall_time_sec ?? job.telemetry?.elapsed_sec ?? null;
          const watchdogLabel = job.watchdog_trigger?.code ?? job.watchdog_trigger?.rule ?? null;
          return (
            <button
              key={job.id}
              type="button"
              className="check-item"
              style={{ flex: '1 1 200px', textAlign: 'left' }}
              onClick={() => onSelectRun(job.run_id)}
            >
              <div>
                <div className="mono" style={{ fontSize: 12 }}>
                  <strong>{job.run_id}</strong> ({job.status})
                </div>
                <div className="muted mono" style={{ fontSize: 11.5 }}>
                  {job.device_ids && job.device_ids.length > 0 ? `GPU [${job.device_ids.join(',')}]` : 'CPU'} ·{' '}
                  {util != null ? `util=${Math.round(util)}% ` : ''}
                  {vram != null ? `vram=${Math.round(vram)}MiB ` : ''}
                  {wall != null ? `t=${Math.round(wall)}s` : ''}
                  {util == null && vram == null && wall == null ? 'no telemetry samples' : ''}
                </div>
                {watchdogLabel && (
                  <span className="badge badge-danger">watchdog: {watchdogLabel}</span>
                )}
              </div>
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
        <TrajectoryChart
          epochs={epochs}
          metric={metric}
          direction={direction}
          selectedRunId={selectedRunId}
          onSelectRun={onSelectRun}
        />
        <ParetoChart
          epochs={epochs}
          metric={metric}
          selectedRunId={selectedRunId}
          onSelectRun={onSelectRun}
        />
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
