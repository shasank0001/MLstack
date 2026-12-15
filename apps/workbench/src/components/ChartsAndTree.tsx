import React from 'react';
import type { JobSummary, ReportDataResponse, ReportEpochSeries, RunTreeNode } from '../types';

export interface ChartsAndTreeProps {
  reportData: ReportDataResponse | null;
  tree: RunTreeNode[];
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
}

const EPOCH_COLORS = ['#38bdf8', '#a78bfa', '#f59e0b', '#ec4899'];

function fmtNum(v: number | null | undefined, digits = 4): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return Number(v.toFixed(digits)).toString();
}

const TrajectoryChart: React.FC<{
  epochs: ReportEpochSeries[];
  metric: string;
  direction: 'maximize' | 'minimize';
}> = ({ epochs, metric, direction }) => {
  const W = 520;
  const H = 210;
  const pad = { l: 54, r: 18, t: 18, b: 32 };
  const allPts = epochs.flatMap(e => e.trajectory_points);

  if (allPts.length === 0) {
    return (
      <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label="Metric trajectory">
        <text x={W / 2} y={H / 2} textAnchor="middle" fill="#94a3b8" fontSize="12">
          No completed runs with primary metric yet
        </text>
      </svg>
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
  const xOf = (idx: number) =>
    maxIdx === 1 ? (pad.l + (W - pad.r)) / 2 : pad.l + ((idx - 1) / (maxIdx - 1)) * (W - pad.l - pad.r);
  const yOf = (v: number) => pad.t + ((maxY - v) / (maxY - minY)) * (H - pad.t - pad.b);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label="Epoch-separated metric trajectory">
      {[0, 0.25, 0.5, 0.75, 1].map(f => {
        const v = minY + f * (maxY - minY);
        const y = yOf(v);
        return (
          <g key={f}>
            <line x1={pad.l} y1={y} x2={W - pad.r} y2={y} stroke="#1e293b" strokeDasharray="3,3" />
            <text x={pad.l - 6} y={y + 4} textAnchor="end" fill="#94a3b8" fontSize="10">
              {fmtNum(v, 3)}
            </text>
          </g>
        );
      })}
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
            {pts.map(p => (
              <circle key={p.runId} cx={xOf(p.idx)} cy={yOf(p.value)} r={4} fill={color}>
                <title>
                  Epoch {ep.protocol_epoch} · {p.name} ({p.runId}): {metric}={fmtNum(p.value, 6)}
                </title>
              </circle>
            ))}
          </g>
        );
      })}
      <text x={W / 2} y={H - 8} textAnchor="middle" fill="#94a3b8" fontSize="10.5">
        Epoch-Separated Trajectory ({metric}, {direction})
      </text>
    </svg>
  );
};

const ParetoChart: React.FC<{
  epochs: ReportEpochSeries[];
  metric: string;
}> = ({ epochs, metric }) => {
  const W = 520;
  const H = 210;
  const pad = { l: 54, r: 18, t: 18, b: 32 };
  const allPts = epochs.flatMap(e => e.pareto_points);

  if (allPts.length === 0) {
    return (
      <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label="Pareto frontier">
        <text x={W / 2} y={H / 2} textAnchor="middle" fill="#94a3b8" fontSize="12">
          No wall-time telemetry recorded yet
        </text>
      </svg>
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

  const xOf = (x: number) => pad.l + ((x - minX) / (maxX - minX)) * (W - pad.l - pad.r);
  const yOf = (y: number) => pad.t + ((maxY - y) / (maxY - minY)) * (H - pad.t - pad.b);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart-svg" role="img" aria-label="Pareto frontier">
      {epochs.map((ep, ei) => {
        const color = EPOCH_COLORS[ei % EPOCH_COLORS.length]!;
        return (
          <g key={ep.protocol_epoch}>
            {ep.pareto_points.map(p => (
              <circle
                key={p.runId}
                cx={xOf(p.wallSec)}
                cy={yOf(p.value)}
                r={p.isPareto ? 5.5 : 3.5}
                fill={p.isPareto ? '#22c55e' : color}
                stroke={p.isRoot ? '#f59e0b' : 'none'}
                strokeWidth={2}
              >
                <title>
                  Epoch {ep.protocol_epoch} · {p.name} ({p.runId}): {metric}={fmtNum(p.value, 5)}, wall=
                  {fmtNum(p.wallSec, 1)}s{p.isPareto ? ' [Pareto]' : ''}
                </title>
              </circle>
            ))}
          </g>
        );
      })}
      <text x={W / 2} y={H - 8} textAnchor="middle" fill="#94a3b8" fontSize="10.5">
        Pareto Frontier: Wall Time (s) vs {metric}
      </text>
    </svg>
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

  return (
    <div className="tree-node">
      <div
        className={`tree-row ${selectedRunId === node.id ? 'selected' : ''}`}
        onClick={() => onSelectRun(node.id)}
      >
        <div className="row">
          <span className={`badge ${statusClass}`}>{node.status}</span>
          <strong>{node.name}</strong>
          <span className="mono muted" style={{ fontSize: 11.5 }}>
            {node.id}
          </span>
          <span className="badge">ep {node.protocol_epoch}</span>
          {node.diagnostics_flags?.map(flag => (
            <span key={flag} className="badge badge-warn">
              {flag}
            </span>
          ))}
        </div>
        <span className="mono" style={{ fontSize: 12.5 }}>
          {node.metric}={fmtNum(node.value, 5)}
        </span>
      </div>
      {node.children.map(child => (
        <TreeBranch key={child.id} node={child} selectedRunId={selectedRunId} onSelectRun={onSelectRun} />
      ))}
    </div>
  );
};

const LiveTelemetryStrip: React.FC<{ jobs: JobSummary[] }> = ({ jobs }) => {
  const liveJobs = jobs.filter(j => ['queued', 'starting', 'running'].includes(j.status) || j.telemetry || j.watchdog_trigger);
  if (liveJobs.length === 0) return null;
  return (
    <div style={{ marginTop: 12 }}>
      <div className="muted" style={{ marginBottom: 6 }}>
        Live GPU / Job Telemetry
      </div>
      <div className="row">
        {liveJobs.slice(-4).map(job => (
          <div key={job.id} className="check-item" style={{ flex: '1 1 200px' }}>
            <div>
              <div className="mono" style={{ fontSize: 12 }}>
                <strong>{job.run_id}</strong> ({job.status})
              </div>
              <div className="muted mono" style={{ fontSize: 11.5 }}>
                {job.device_ids && job.device_ids.length > 0 ? `GPU [${job.device_ids.join(',')}]` : 'CPU'} ·{' '}
                {job.telemetry?.gpu_util_pct != null ? `util=${job.telemetry.gpu_util_pct}% ` : ''}
                {job.telemetry?.gpu_mem_mb != null ? `vram=${Math.round(job.telemetry.gpu_mem_mb)}MB ` : ''}
                {job.telemetry?.elapsed_sec != null ? `t=${Math.round(job.telemetry.elapsed_sec)}s` : ''}
              </div>
              {job.watchdog_trigger && (
                <span className="badge badge-danger">watchdog: {job.watchdog_trigger.rule}</span>
              )}
            </div>
          </div>
        ))}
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

      <div className="chart-grid">
        <TrajectoryChart epochs={epochs} metric={metric} direction={direction} />
        <ParetoChart epochs={epochs} metric={metric} />
      </div>

      {reportData && <LiveTelemetryStrip jobs={reportData.jobs} />}

      <div style={{ marginTop: 14 }}>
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
      </div>
    </div>
  );
};
