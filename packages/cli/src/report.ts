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
  const pad = { l: 58, r: 22, t: 22, b: 36 };
  if (points.length === 0) {
    return `<svg viewBox="0 0 ${W} ${H}" class="chart"><text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="#94a3b8">No completed runs with primary metric</text></svg>`;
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

  // Best-so-far envelope
  let best = points[0]!.value;
  const bestLine = points.map((p, i) => {
    best = direction === 'maximize' ? Math.max(best, p.value) : Math.min(best, p.value);
    return `${xOf(i).toFixed(1)},${yOf(best).toFixed(1)}`;
  }).join(' ');
  const rawLine = points.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.value).toFixed(1)}`).join(' ');

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map(f => {
    const v = minY + f * (maxY - minY);
    const y = yOf(v);
    return `<line x1="${pad.l}" y1="${y.toFixed(1)}" x2="${W - pad.r}" y2="${y.toFixed(1)}" stroke="#1e293b" stroke-dasharray="3,3"/>` +
      `<text x="${pad.l - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#94a3b8" font-size="11">${esc(fmtNum(v, 3))}</text>`;
  }).join('');

  const dots = points.map((p, i) =>
    `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(p.value).toFixed(1)}" r="4" fill="#38bdf8"><title>#${p.idx} ${esc(p.name)} (${esc(p.runId)}): ${esc(metric)}=${esc(fmtNum(p.value, 6))}</title></circle>`,
  ).join('');

  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="Metric trajectory">
    ${yTicks}
    <polyline fill="none" stroke="#38bdf8" stroke-opacity="0.45" stroke-width="1.5" points="${rawLine}"/>
    <polyline fill="none" stroke="#22c55e" stroke-width="2.5" points="${bestLine}"/>
    ${dots}
    <text x="${W / 2}" y="${H - 8}" text-anchor="middle" fill="#94a3b8" font-size="11">Completed Run Index (${esc(metric)}, ${esc(direction)})</text>
  </svg>`;
}

function buildParetoSvg(
  points: ReportParetoPoint[],
  metric: string,
): string {
  const W = 520;
  const H = 240;
  const pad = { l: 58, r: 22, t: 22, b: 36 };
  if (points.length === 0) {
    return `<svg viewBox="0 0 ${W} ${H}" class="chart"><text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="#94a3b8">No wall-time telemetry recorded</text></svg>`;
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

  const circles = points.map(p => {
    const fill = p.isRoot ? '#f59e0b' : p.isPareto ? '#22c55e' : '#64748b';
    const r = p.isRoot ? 6 : p.isPareto ? 5 : 3.5;
    return `<circle cx="${xOf(p.wallSec).toFixed(1)}" cy="${yOf(p.value).toFixed(1)}" r="${r}" fill="${fill}" stroke="#0f172a" stroke-width="1"><title>${esc(p.name)} (${esc(p.runId)}): ${esc(metric)}=${esc(fmtNum(p.value, 6))}, wall=${esc(fmtNum(p.wallSec, 1))}s</title></circle>`;
  }).join('');

  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="Pareto frontier scatter">
    <line x1="${pad.l}" y1="${H - pad.b}" x2="${W - pad.r}" y2="${H - pad.b}" stroke="#334155"/>
    <line x1="${pad.l}" y1="${pad.t}" x2="${pad.l}" y2="${H - pad.b}" stroke="#334155"/>
    ${circles}
    <text x="${W / 2}" y="${H - 8}" text-anchor="middle" fill="#94a3b8" font-size="11">Wall Time (sec) — green=Pareto, amber=promoted root</text>
  </svg>`;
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
    <div class="card"><h2>Metric Trajectory${esc(epochLabel)}</h2>${trajSvg}</div>
    <div class="card"><h2>Pareto Frontier (${esc(metric)} vs Wall Time)${esc(epochLabel)}</h2>${paretoSvg}</div>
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
      <td>${esc(row.protocol_epoch)}</td>
      <td><span class="status ${esc(row.status)}">${esc(row.status)}</span></td>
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
    : `<ul>${data.eval_peeks.map(p => `<li><strong>${esc(p.dataset_version)}</strong> / ${esc(p.split_role)}: ${esc(p.peek_count)} peeks</li>`).join('')}</ul>`;

  const promoHtml = data.promotions.length === 0
    ? '<p class="muted">No candidate promotions recorded yet.</p>'
    : `<ul>${data.promotions.map(p =>
      `<li><code>${esc(p.promoted_run_id)}</code> (seeds=${esc(p.observed_distinct_seeds)}/${esc(p.required_seeds)}, delta=${esc(p.delta ?? 'n/a')}) at ${esc(p.created_at)}</li>`,
    ).join('')}</ul>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>MLStack Study Report — ${esc(study.title)}</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, -apple-system, sans-serif; background: #0b1120; color: #e2e8f0; margin: 0; padding: 24px; line-height: 1.5; }
  .wrap { max-width: 1260px; margin: 0 auto; }
  h1, h2 { margin: 0 0 8px; color: #f8fafc; }
  .sub { color: #94a3b8; margin-bottom: 20px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .kpi { background: #111827; border: 1px solid #1e293b; border-radius: 10px; padding: 14px; }
  .kpi .label { font-size: 12px; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi .val { font-size: 22px; font-weight: 700; color: #38bdf8; margin-top: 4px; }
  .charts { display: grid; grid-template-columns: 1.3fr 1fr; gap: 16px; margin-bottom: 24px; }
  @media (max-width: 900px) { .charts { grid-template-columns: 1fr; } }
  .card { background: #111827; border: 1px solid #1e293b; border-radius: 10px; padding: 16px; margin-bottom: 20px; }
  .chart { width: 100%; height: auto; display: block; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { padding: 8px 10px; border-bottom: 1px solid #1e293b; text-align: left; }
  th { color: #94a3b8; font-weight: 600; background: #0f172a; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .badge { font-size: 10px; padding: 2px 6px; border-radius: 999px; font-weight: 600; vertical-align: middle; }
  .badge.root { background: #78350f; color: #fcd34d; }
  .badge.pareto { background: #14532d; color: #86efac; }
  .status { font-size: 11px; padding: 2px 7px; border-radius: 6px; font-weight: 600; }
  .status.completed { background: #14532d; color: #86efac; }
  .status.failed, .status.cancelled { background: #7f1d1d; color: #fca5a5; }
  .status.active { background: #1e3a8a; color: #93c5fd; }
  .flags { font-size: 11px; color: #cbd5e1; max-width: 240px; }
  .muted { color: #94a3b8; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  @media (max-width: 800px) { .grid2 { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<div class="wrap">
  <h1>${esc(study.title)}</h1>
  <div class="sub">Study <code>${esc(study.id)}</code> · Mode: <strong>${esc(study.mode)}</strong> · Status: <strong>${esc(study.status)}</strong> · Epoch: <strong>${esc(study.protocol_epoch)}</strong><br/>Hypothesis: ${esc(study.hypothesis)}</div>

  <div class="kpis">
    <div class="kpi"><div class="label">Best ${esc(metric)}</div><div class="val">${esc(fmtNum(data.best_value, 6))}</div></div>
    <div class="kpi"><div class="label">Runs</div><div class="val">${esc(data.runs_count)}</div></div>
    <div class="kpi"><div class="label">Total Wall Time</div><div class="val">${esc(fmtNum(data.total_wall_time_sec, 1))}s</div></div>
    <div class="kpi"><div class="label">Promoted Root</div><div class="val" style="font-size:15px"><code>${esc(study.root_run_id ?? 'none')}</code></div></div>
    <div class="kpi"><div class="label">Promotions</div><div class="val">${esc(data.promotions_count)}</div></div>
    <div class="kpi"><div class="label">Stagnation Streak</div><div class="val">${esc(data.stagnation_count)}</div></div>
  </div>

  ${chartsHtml}

  <div class="card">
    <h2>Run Lineage &amp; Diagnostics</h2>
    <div style="overflow-x:auto">
      <table>
        <thead><tr><th>Run ID</th><th>Name</th><th>Parent</th><th>Epoch</th><th>Status</th><th class="num">${esc(metric)}</th><th class="num">Delta</th><th class="num">Wall</th><th class="num">Peak VRAM (MiB)</th><th>Diff</th><th>Flags</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  </div>

  <div class="grid2">
    <div class="card"><h2>Promotion History</h2>${promoHtml}</div>
    <div class="card"><h2>Evaluation Split Peeks</h2>${peeksHtml}${data.eval_peeks_warning ? `<p style="color:#fbbf24">${esc(data.eval_peeks_warning)}</p>` : ''}</div>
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
    pareto_run_ids: packet.search_guidance.pareto_frontier.map(p => p.run_id),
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
