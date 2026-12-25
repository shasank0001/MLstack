import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { MetricPoint } from '@mlstack/contracts';
import { metricPoints, Store, studyBudgetUsage, type Run } from '@mlstack/engine';
import {
  buildReportData,
  type ExperimentResult,
  type ReportData,
  type ReportInput,
  type ReportParetoPoint,
  type ReportPromotionRecord,
  type ReportTrajectoryPoint,
} from '@mlstack/evaluate';
import { buildStudyStatePacket } from '@mlstack/autonomy';

export { buildReportData };
export type { ReportData, ReportInput };

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(val: number | null | undefined, digits = 4): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return Number(val.toFixed(digits)).toString();
}

function buildTrajectorySvg(
  points: ReportTrajectoryPoint[],
  metric: string,
  direction: 'maximize' | 'minimize',
): string {
  const W = 680;
  const H = 240;
  const pad = { l: 16, r: 68, t: 18, b: 36 };
  if (points.length === 0) {
    return `<svg viewBox="0 0 ${W} ${H}" class="chart"><text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="var(--text-muted)" font-size="12">No completed runs with primary metric</text></svg>`;
  }
  const vals = points.map(p => p.value);
  let minY = Math.min(...vals);
  let maxY = Math.max(...vals);
  if (Math.abs(maxY - minY) < 1e-9) { minY -= 0.5; maxY += 0.5; }
  const spanY = maxY - minY;
  minY -= spanY * 0.08;
  maxY += spanY * 0.08;

  const xOf = (i: number) => points.length === 1
    ? (pad.l + (W - pad.r)) / 2
    : pad.l + (i / (points.length - 1)) * (W - pad.l - pad.r);
  const yOf = (v: number) => pad.t + ((maxY - v) / (maxY - minY)) * (H - pad.t - pad.b);

  // Step-after best-so-far frontier envelope
  let best = points[0]!.value;
  const frontierPts: string[] = [];
  points.forEach((p, i) => {
    const prevBest = best;
    best = direction === 'maximize' ? Math.max(best, p.value) : Math.min(best, p.value);
    const x = xOf(i).toFixed(1);
    if (i > 0) frontierPts.push(`${x},${yOf(prevBest).toFixed(1)}`);
    frontierPts.push(`${x},${yOf(best).toFixed(1)}`);
  });
  const bestLine = frontierPts.join(' ');
  const rawLine = points.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ');

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map(f => {
    const v = minY + f * (maxY - minY);
    const y = yOf(v);
    return `<line x1="${pad.l}" y1="${y.toFixed(1)}" x2="${W - pad.r}" y2="${y.toFixed(1)}" stroke="var(--grid)"/>` +
      `<text x="${W - pad.r + 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="start" fill="var(--text-muted)" font-size="10.5" font-family="var(--mono)">${esc(fmtNum(v, 3))}</text>`;
  }).join('');

  let runningBest = points[0]!.value;
  const dots = points.map((p, i) => {
    const isBest = i === 0 || (direction === 'maximize' ? p.value >= runningBest : p.value <= runningBest);
    runningBest = direction === 'maximize' ? Math.max(runningBest, p.value) : Math.min(runningBest, p.value);
    const cx = xOf(i).toFixed(1);
    const cy = yOf(p.value).toFixed(1);
    const fill = isBest ? 'var(--accent)' : 'var(--text-secondary)';
    const r = isBest ? 4 : 3;
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="var(--surface)" stroke-width="1.25"><title>#${p.idx} ${esc(p.name)} (${esc(p.runId)}): ${esc(metric)}=${esc(fmtNum(p.value, 6))}</title></circle>`;
  }).join('');

  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="Metric trajectory">
    ${yTicks}
    <line x1="${pad.l}" y1="${H - pad.b}" x2="${W - pad.r}" y2="${H - pad.b}" stroke="var(--border-strong)"/>
    <polyline fill="none" stroke="var(--text-muted)" stroke-opacity="0.45" stroke-width="1.25" points="${rawLine}"/>
    <polyline fill="none" stroke="var(--accent)" stroke-width="2" points="${bestLine}"/>
    ${dots}
    <text x="${(pad.l + (W - pad.r)) / 2}" y="${H - 8}" text-anchor="middle" fill="var(--text-muted)" font-size="10.5" font-family="var(--mono)">Completed Run Index (${esc(metric)}, ${esc(direction)})</text>
  </svg>`;
}

function buildParetoSvg(
  points: ReportParetoPoint[],
  metric: string,
): string {
  const W = 520;
  const H = 240;
  const pad = { l: 16, r: 68, t: 18, b: 36 };
  if (points.length === 0) {
    return `<svg viewBox="0 0 ${W} ${H}" class="chart"><text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="var(--text-muted)" font-size="12">No wall-time telemetry recorded</text></svg>`;
  }
  const xs = points.map(p => p.wallSec);
  const ys = points.map(p => p.value);
  let minX = Math.min(...xs), maxX = Math.max(...xs);
  let minY = Math.min(...ys), maxY = Math.max(...ys);
  if (Math.abs(maxX - minX) < 1e-6) { minX = Math.max(0, minX - 1); maxX += 1; }
  if (Math.abs(maxY - minY) < 1e-9) { minY -= 0.5; maxY += 0.5; }
  const sx = maxX - minX, sy = maxY - minY;
  minX = Math.max(0, minX - sx * 0.08); maxX += sx * 0.08;
  minY -= sy * 0.08; maxY += sy * 0.08;

  const xOf = (v: number) => pad.l + ((v - minX) / (maxX - minX)) * (W - pad.l - pad.r);
  const yOf = (v: number) => pad.t + ((maxY - v) / (maxY - minY)) * (H - pad.t - pad.b);

  const yTicks = [0, 0.5, 1].map(f => {
    const v = minY + f * (maxY - minY);
    const y = yOf(v);
    return `<line x1="${pad.l}" y1="${y.toFixed(1)}" x2="${W - pad.r}" y2="${y.toFixed(1)}" stroke="var(--grid)"/>` +
      `<text x="${W - pad.r + 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="start" fill="var(--text-muted)" font-size="10.5" font-family="var(--mono)">${esc(fmtNum(v, 3))}</text>`;
  }).join('');

  const paretoSorted = points.filter(p => p.isPareto).sort((a, b) => a.wallSec - b.wallSec);
  const frontierPolyline = paretoSorted.length >= 2
    ? `<polyline fill="none" stroke="var(--ok)" stroke-width="1.75" stroke-dasharray="4,3" points="${paretoSorted.map(p => `${xOf(p.wallSec).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ')}"/>`
    : '';

  const circles = points.map(p => {
    const fill = p.isRoot ? 'var(--accent)' : p.isPareto ? 'var(--ok)' : 'var(--text-muted)';
    const r = p.isRoot ? 5.5 : p.isPareto ? 4.5 : 3;
    return `<circle cx="${xOf(p.wallSec).toFixed(1)}" cy="${yOf(p.value).toFixed(1)}" r="${r}" fill="${fill}" stroke="var(--surface)" stroke-width="1.25"><title>${esc(p.name)} (${esc(p.runId)}): ${esc(metric)}=${esc(fmtNum(p.value, 6))}, wall=${esc(fmtNum(p.wallSec, 1))}s</title></circle>`;
  }).join('');

  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="Pareto frontier scatter">
    ${yTicks}
    <line x1="${pad.l}" y1="${H - pad.b}" x2="${W - pad.r}" y2="${H - pad.b}" stroke="var(--border-strong)"/>
    ${frontierPolyline}
    ${circles}
    <text x="${(pad.l + (W - pad.r)) / 2}" y="${H - 8}" text-anchor="middle" fill="var(--text-muted)" font-size="10.5" font-family="var(--mono)">Wall time (s) · green=Pareto · orange=promoted root</text>
  </svg>`;
}

function statusGlyph(status: string): string {
  switch (status) {
    case 'completed':
      return '●';
    case 'failed':
    case 'cancelled':
      return '▲';
    case 'active':
    case 'running':
      return '◉';
    default:
      return '○';
  }
}

export interface StudyReportResult {
  study_id: string;
  out_path: string;
  bytes: number;
  runs_included: number;
  generated_at: string;
}

/** Render a self-contained offline HTML5 study report from structured `@mlstack/evaluate` `ReportData`. */
export function renderStudyReportHtmlFromData(data: ReportData): string {
  const { study, metric, direction } = data;
  const epochSeries = data.epochs && data.epochs.length > 0
    ? data.epochs
    : [{ protocol_epoch: study.protocol_epoch, trajectory_points: data.trajectory_points, pareto_points: data.pareto_points }];
  const chartsHtml = epochSeries.map(ep => {
    const epochLabel = epochSeries.length > 1 ? ` — Protocol Epoch ${ep.protocol_epoch}` : '';
    const trajSvg = buildTrajectorySvg(ep.trajectory_points, metric, direction);
    const paretoSvg = buildParetoSvg(ep.pareto_points, metric);
    return `<div class="charts" data-protocol-epoch="${esc(ep.protocol_epoch)}">
    <div class="card"><div class="card-head"><h2>Metric Trajectory${esc(epochLabel)}</h2><span class="meta">step-after frontier</span></div>${trajSvg}</div>
    <div class="card"><div class="card-head"><h2>Pareto Frontier (${esc(metric)} vs Wall Time)${esc(epochLabel)}</h2><span class="meta">quality vs cost</span></div>${paretoSvg}</div>
  </div>`;
  }).join('\n  ');

  const rowsHtml = data.rows.map(row => {
    const diffStr = row.diff_stats ? `+${row.diff_stats.lines_added}/-${row.diff_stats.lines_removed}` : '—';
    const flags = row.flags.join(', ') || '—';
    const badge = row.is_root
      ? ' <span class="badge root">root</span>'
      : row.is_pareto
        ? ' <span class="badge pareto">pareto</span>'
        : '';
    return `<tr>
      <td><code>${esc(row.id)}</code>${badge}</td>
      <td>${esc(row.name)}</td>
      <td><code>${esc(row.parent_run_id ?? '—')}</code></td>
      <td class="num">${esc(row.protocol_epoch)}</td>
      <td><span class="status ${esc(row.status)}"><span aria-hidden="true">${statusGlyph(row.status)}</span> ${esc(row.status)}</span></td>
      <td class="num">${esc(fmtNum(row.value, 6))}</td>
      <td class="num">${row.delta_vs_parent === null ? '—' : esc(`${row.delta_vs_parent >= 0 ? '+' : ''}${fmtNum(row.delta_vs_parent, 6)}`)}</td>
      <td class="num">${esc(fmtNum(row.wall_time_sec, 1))}s</td>
      <td class="num">${esc(fmtNum(row.peak_vram_mib, 0))}</td>
      <td><code>${esc(diffStr)}</code></td>
      <td class="flags">${esc(flags)}</td>
    </tr>`;
  }).join('\n');

  const peeksHtml = data.eval_peeks.length === 0
    ? '<p class="muted">No evaluation peeks recorded.</p>'
    : `<ul class="plain-list">${data.eval_peeks.map(p => `<li><strong>${esc(p.dataset_version)}</strong> · ${esc(p.split_role)} <span class="num-inline">${esc(p.peek_count)} peeks</span></li>`).join('')}</ul>`;

  const promoHtml = data.promotions.length === 0
    ? '<p class="muted">No candidate promotions recorded yet.</p>'
    : `<ul class="plain-list">${data.promotions.map(p =>
      `<li><code>${esc(p.promoted_run_id)}</code> · seeds ${esc(p.observed_distinct_seeds)}/${esc(p.required_seeds)} · delta ${esc(p.delta ?? 'n/a')} <span class="muted">${esc(p.created_at)}</span></li>`,
    ).join('')}</ul>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>MLStack Study Report — ${esc(study.title)}</title>
<style>
  :root {
    color-scheme: dark light;
    --canvas: #111110;
    --surface: #161615;
    --surface-alt: #1a1a18;
    --border: #2b2a27;
    --border-strong: #3d3c37;
    --grid: #232320;
    --text: #ecebe5;
    --text-secondary: #b4b2a9;
    --text-muted: #949288;
    --accent: #ff7a3d;
    --accent-tint: rgba(255, 122, 61, 0.14);
    --ok: #7cc492;
    --ok-tint: rgba(124, 196, 146, 0.14);
    --warn: #e0b343;
    --warn-tint: rgba(224, 179, 67, 0.14);
    --danger: #f07167;
    --danger-tint: rgba(240, 113, 103, 0.14);
    --sans: "IBM Plex Sans", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    --mono: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --canvas: #f6f5f1;
      --surface: #fbfaf8;
      --surface-alt: #efeee9;
      --border: #e2e0d9;
      --border-strong: #c9c6bc;
      --grid: #e9e7e1;
      --text: #1b1a17;
      --text-secondary: #4a4842;
      --text-muted: #646259;
      --accent: #b8461b;
      --accent-tint: rgba(184, 70, 27, 0.1);
      --ok: #26683f;
      --ok-tint: rgba(38, 104, 63, 0.1);
      --warn: #835900;
      --warn-tint: rgba(131, 89, 0, 0.1);
      --danger: #b42a1f;
      --danger-tint: rgba(180, 42, 31, 0.1);
    }
  }
  * { box-sizing: border-box; }
  body {
    font-family: var(--sans);
    background: var(--canvas);
    color: var(--text);
    margin: 0;
    padding: 28px 24px 48px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  .wrap { max-width: 1200px; margin: 0 auto; }
  .report-head {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-bottom: 18px;
    margin-bottom: 20px;
    border-bottom: 1px solid var(--border);
  }
  .brand-row {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    font-weight: 500;
    color: var(--text-muted);
    font-family: var(--mono);
  }
  .brand-lamp {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent);
    display: inline-block;
  }
  h1 {
    margin: 0;
    font-size: 24px;
    font-weight: 600;
    letter-spacing: -0.015em;
    color: var(--text);
  }
  h2 {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    color: var(--text);
  }
  .sub {
    color: var(--text-secondary);
    font-size: 13px;
  }
  .hypothesis {
    margin: 4px 0 0;
    color: var(--text-secondary);
    font-size: 13.5px;
    max-width: 78ch;
  }
  code {
    font-family: var(--mono);
    font-size: 12px;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--surface-alt);
    border: 1px solid var(--border);
    color: var(--text);
  }
  .kpis {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface);
    margin-bottom: 20px;
    overflow: hidden;
  }
  .kpi {
    padding: 12px 14px;
    border-right: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
  }
  .kpi:last-child { border-right: 0; }
  .kpi .label {
    font-size: 11.5px;
    font-weight: 500;
    color: var(--text-muted);
  }
  .kpi .val {
    font-family: var(--mono);
    font-size: 18px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    color: var(--text);
    margin-top: 4px;
  }
  .kpi.kpi-primary .val { color: var(--accent); }
  .charts {
    display: grid;
    grid-template-columns: 1.3fr 1fr;
    gap: 14px;
    margin-bottom: 16px;
  }
  @media (max-width: 900px) { .charts { grid-template-columns: 1fr; } }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 14px 16px;
    margin-bottom: 16px;
  }
  .card-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 10px;
  }
  .card-head .meta {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-muted);
  }
  .chart { width: 100%; height: auto; display: block; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; }
  th {
    color: var(--text-muted);
    font-weight: 500;
    background: var(--surface-alt);
    font-size: 11.5px;
  }
  tbody tr:last-child td { border-bottom: 0; }
  td:first-child code, td:nth-child(3) code { white-space: nowrap; }
  td.num, th.num {
    text-align: right;
    font-family: var(--mono);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .badge {
    display: inline-block;
    font-family: var(--mono);
    font-size: 10.5px;
    padding: 1px 6px;
    border-radius: 4px;
    font-weight: 500;
    vertical-align: middle;
    margin-left: 4px;
    border: 1px solid var(--border-strong);
  }
  .badge.root { background: var(--accent-tint); color: var(--accent); border-color: var(--accent); }
  .badge.pareto { background: var(--ok-tint); color: var(--ok); border-color: var(--ok); }
  .status {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-family: var(--mono);
    font-size: 11.5px;
    padding: 1px 6px;
    border-radius: 4px;
    font-weight: 500;
    white-space: nowrap;
  }
  .status.completed { background: var(--ok-tint); color: var(--ok); }
  .status.failed, .status.cancelled { background: var(--danger-tint); color: var(--danger); }
  .status.active, .status.running { background: var(--accent-tint); color: var(--accent); }
  .flags { font-family: var(--mono); font-size: 11px; color: var(--text-muted); max-width: 240px; }
  .muted { color: var(--text-muted); font-size: 12.5px; }
  .warn-note { color: var(--warn); font-size: 12.5px; margin: 10px 0 0; }
  .plain-list { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; }
  .plain-list li { padding: 6px 8px; border-radius: 4px; background: var(--surface-alt); border: 1px solid var(--border); }
  .num-inline { font-family: var(--mono); color: var(--text-secondary); margin-left: 6px; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  @media (max-width: 800px) { .grid2 { grid-template-columns: 1fr; } }
  @media print {
    body { background: #fff; color: #111; padding: 0; }
    .card, .kpis { break-inside: avoid; }
  }
</style>
</head>
<body>
<div class="wrap">
  <header class="report-head">
    <div class="brand-row"><span class="brand-lamp" aria-hidden="true"></span>MLStack Study Report · ${esc(study.id)}</div>
    <h1>${esc(study.title)}</h1>
    <div class="sub">Mode: <strong>${esc(study.mode)}</strong> · Status: <strong>${esc(study.status)}</strong> · Protocol epoch: <strong>${esc(study.protocol_epoch)}</strong></div>
    <p class="hypothesis">${esc(study.hypothesis)}</p>
  </header>

  <div class="kpis">
    <div class="kpi kpi-primary"><div class="label">Best ${esc(metric)}</div><div class="val">${esc(fmtNum(data.best_value, 6))}</div></div>
    <div class="kpi"><div class="label">Runs</div><div class="val">${esc(data.runs_count)}</div></div>
    <div class="kpi"><div class="label">Total wall time</div><div class="val">${esc(fmtNum(data.total_wall_time_sec, 1))}s</div></div>
    <div class="kpi"><div class="label">Promoted root</div><div class="val" style="font-size:13.5px"><code>${esc(study.root_run_id ?? 'none')}</code></div></div>
    <div class="kpi"><div class="label">Promotions</div><div class="val">${esc(data.promotions_count)}</div></div>
    <div class="kpi"><div class="label">Stagnation streak</div><div class="val">${esc(data.stagnation_count)}</div></div>
  </div>

  ${chartsHtml}

  <div class="card">
    <div class="card-head"><h2>Run Lineage &amp; Diagnostics</h2><span class="meta">${esc(data.rows.length)} runs</span></div>
    <div style="overflow-x:auto">
      <table>
        <thead><tr><th>Run ID</th><th>Name</th><th>Parent</th><th class="num">Epoch</th><th>Status</th><th class="num">${esc(metric)}</th><th class="num">Delta</th><th class="num">Wall</th><th class="num">Peak VRAM (MiB)</th><th>Diff</th><th>Flags</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  </div>

  <div class="grid2">
    <div class="card"><div class="card-head"><h2>Promotion History</h2></div>${promoHtml}</div>
    <div class="card"><div class="card-head"><h2>Evaluation Split Peeks</h2></div>${peeksHtml}${data.eval_peeks_warning ? `<p class="warn-note">${esc(data.eval_peeks_warning)}</p>` : ''}</div>
  </div>
</div>
</body>
</html>`;
}

/** Generate a self-contained offline HTML5 study report directly from `ledger.db`. */
export function renderStudyReportHtml(store: Store, studyId: string): string {
  const study = store.study(studyId);
  const runs = store.runsForStudy(studyId);
  const usage = studyBudgetUsage(store, studyId);
  const packet = buildStudyStatePacket(store, studyId);

  const results: ExperimentResult[] = runs.map((run: Run) => {
    const hasSummary = run.summary_metrics && run.summary_metrics.primary_final !== undefined;
    let metrics: MetricPoint[] | undefined;
    if (!hasSummary && run.ingestion === 'complete') {
      try { metrics = metricPoints(store, run); } catch { metrics = []; }
    }
    return { run, ...(metrics !== undefined ? { metrics } : {}) };
  });

  const promotions: ReportPromotionRecord[] = store
    .events({ aggregate_id: studyId, type: 'study.candidate_promoted', limit: 50 })
    .map(e => {
      const p = (e.payload ?? {}) as Record<string, unknown>;
      return {
        promoted_run_id: typeof p.promoted_run_id === 'string' ? p.promoted_run_id : null,
        observed_distinct_seeds: typeof p.observed_distinct_seeds === 'number' ? p.observed_distinct_seeds : null,
        required_seeds: typeof p.required_seeds === 'number' ? p.required_seeds : null,
        delta: typeof p.delta === 'number' ? p.delta : null,
        created_at: e.created_at,
      };
    });

  const data = buildReportData({
    study,
    results,
    total_wall_time_sec: usage.total_wall_time_sec,
    best_run: packet.best_run ? { metric: packet.best_run.metric, value: packet.best_run.value } : null,
    stagnation_count: packet.search_guidance.stagnation_count,
    eval_peeks: packet.eval_peeks,
    eval_peeks_warning: packet.search_guidance.eval_peeks_warning,
    promotions,
  });

  return renderStudyReportHtmlFromData(data);
}

export function writeStudyReportHtml(store: Store, studyId: string, outPath?: string): StudyReportResult {
  const html = renderStudyReportHtml(store, studyId);
  const target = resolve(outPath ?? `${store.state}/reports/${studyId}.html`);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlinked report path: ${target}`);
  }
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  if (lstatSync(dir).isSymbolicLink()) {
    throw new Error(`Refusing to write report into symlinked directory: ${dir}`);
  }
  const tmp = join(dir, `.report-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, html, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return {
    study_id: studyId,
    out_path: target,
    bytes: Buffer.byteLength(html, 'utf8'),
    runs_included: store.runsForStudy(studyId).length,
    generated_at: new Date().toISOString(),
  };
}
