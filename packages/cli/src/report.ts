import { randomUUID } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { Store } from '@mlstack/engine';
import {
  buildReportData,
  type ReportData,
  type ReportInput,
  type ReportParetoPoint,
  type ReportTrajectoryPoint,
} from '@mlstack/evaluate';
import {
  assembleStudyReportData,
  buildStructuredReportEvidence,
  REPORT_EVIDENCE_SECTIONS,
  type EnrichedStatisticalComparison,
  type StructuredReportEvidence,
} from '@mlstack/autonomy';
import { buildStudyReportThemeCss } from './design/tokens.js';
import { sanitizePublicLogText } from './log-sanitize.js';

export { buildReportData };
export type { ReportData, ReportInput };

const REPORT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const BOUNDED_PCT_METRIC_RE = /(?:^|_)(?:acc|accuracy|f1|auc|auroc|roc_auc|precision|recall|iou|dice|top1|top5)$/i;

function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function fmtNum(val: number | null | undefined, digits = 4): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return Number(val.toFixed(digits)).toString();
}

function isPctMetric(metric: string, sampleVals: readonly (number | null | undefined)[]): boolean {
  if (!BOUNDED_PCT_METRIC_RE.test(metric.trim())) return false;
  const nums = sampleVals.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (nums.length === 0) return false;
  return nums.every(v => v >= 0 && v <= 1);
}

function fmtMetricVal(val: number | null | undefined, asPct: boolean): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return asPct ? `${(val * 100).toFixed(2)}%` : fmtNum(val, 4);
}

function fmtDeltaVal(val: number | null | undefined, asPct: boolean): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const sign = val >= 0 ? '+' : '';
  return asPct ? `${sign}${(val * 100).toFixed(2)} pp` : `${sign}${fmtNum(val, 4)}`;
}

function humanizeTier(tier: string | null | undefined): string {
  switch (tier) {
    case 'strict_matched':
      return 'Fair comparison · same seeds & protocol';
    case 'label_matched_budget_differs':
      return 'Comparable labels · compute budget differs';
    case 'label_matched_unpaired':
      return 'Unpaired comparison · seed sets differ';
    case 'unverified_provenance':
      return 'Unverified provenance (reported/imported)';
    case 'incompatible':
      return 'Incompatible protocols';
    default:
      return tier ?? 'Pending comparison';
  }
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

function buildPairedDumbbellSvg(cmp: EnrichedStatisticalComparison, asPct: boolean): string {
  const baseVals = cmp.baseline_values;
  const candVals = cmp.candidate_values;
  const allNums = [...baseVals.map(v => v.value), ...candVals.map(v => v.value)].filter(Number.isFinite);
  if (allNums.length === 0) return '';

  const isPaired = cmp.paired === true && baseVals.length === candVals.length && baseVals.length > 0;
  const rows = isPaired ? baseVals.length : Math.max(baseVals.length, candVals.length);
  const W = 680;
  const left = 72;
  const right = 584;
  const top = 14;
  const rowH = 30;
  const H = top + rows * rowH + 28;

  let minV = Math.min(...allNums);
  let maxV = Math.max(...allNums);
  if (Math.abs(maxV - minV) < 1e-9) { minV -= 0.05; maxV += 0.05; }
  const padV = (maxV - minV) * 0.12;
  minV -= padV;
  maxV += padV;
  if (asPct) {
    minV = Math.max(0, minV);
    maxV = Math.min(1, maxV);
    if (maxV - minV < 1e-6) { minV = Math.max(0, minV - 0.05); maxV = Math.min(1, maxV + 0.05); }
  }
  const x = (v: number) => left + ((v - minV) / (maxV - minV)) * (right - left);

  let grid = '';
  for (let i = 0; i <= 4; i++) {
    const v = minV + (i / 4) * (maxV - minV);
    const px = x(v);
    grid += `<line x1="${px.toFixed(1)}" y1="${top}" x2="${px.toFixed(1)}" y2="${top + rows * rowH}" stroke="var(--grid)" stroke-dasharray="2 3"/>`;
    grid += `<text x="${px.toFixed(1)}" y="${top + rows * rowH + 17}" text-anchor="middle" font-size="10.5" fill="var(--text-muted)" font-family="var(--mono)">${esc(fmtMetricVal(v, asPct))}</text>`;
  }

  let body = '';
  for (let i = 0; i < rows; i++) {
    const b = baseVals[i];
    const c = candVals[i];
    const y = top + i * rowH + rowH / 2;
    const rawLabel = isPaired && b?.seed !== null && b?.seed !== undefined ? `s${b.seed}` : `#${i + 1}`;
    const label = rawLabel.length > 9 ? `${rawLabel.slice(0, 8)}…` : rawLabel;
    body += `<text x="4" y="${(y + 4).toFixed(1)}" font-size="11.5" fill="var(--text-muted)" font-family="var(--mono)">${esc(label)}</text>`;
    const seedsMatch = isPaired && Boolean(b && c && b.seed !== null && b.seed === c.seed);
    if (seedsMatch && b && c) {
      const delta = c.value - b.value;
      const improved = cmp.direction === 'maximize' ? delta > 0 : delta < 0;
      const deltaColor = delta === 0 ? 'var(--text-muted)' : improved ? 'var(--ok)' : 'var(--danger)';
      const barColor = delta === 0 ? 'var(--text-muted)' : improved ? 'var(--accent)' : 'var(--danger)';
      body += `<line x1="${x(b.value).toFixed(1)}" y1="${y.toFixed(1)}" x2="${x(c.value).toFixed(1)}" y2="${y.toFixed(1)}" stroke="${barColor}" stroke-width="2.75" stroke-linecap="round"/>`;
      body += `<text x="${W - 4}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11.5" font-weight="600" fill="${deltaColor}" font-family="var(--mono)">${esc(fmtDeltaVal(delta, asPct))}</text>`;
    } else {
      body += `<text x="${W - 4}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="var(--text-muted)" font-family="var(--mono)">unpaired</text>`;
    }
    if (b) {
      body += `<circle cx="${x(b.value).toFixed(1)}" cy="${y.toFixed(1)}" r="4.8" fill="var(--text-muted)"><title>Baseline ${esc(b.name ?? b.run_id)}: ${esc(fmtMetricVal(b.value, asPct))}</title></circle>`;
    }
    if (c) {
      body += `<circle cx="${x(c.value).toFixed(1)}" cy="${y.toFixed(1)}" r="5.5" fill="var(--accent)"><title>Candidate ${esc(c.name ?? c.run_id)}: ${esc(fmtMetricVal(c.value, asPct))}</title></circle>`;
    }
  }

  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="${isPaired ? 'Paired seed dumbbell comparison' : 'Unpaired replicate dot comparison'}">${grid}${body}</svg>`;
}

function buildCiStripSvg(cmp: EnrichedStatisticalComparison, asPct: boolean): string {
  const ci = cmp.bootstrap_ci;
  const delta = cmp.delta;
  if (
    !ci ||
    typeof delta !== 'number' ||
    !Number.isFinite(delta) ||
    !Number.isFinite(ci.lower) ||
    !Number.isFinite(ci.upper)
  ) {
    const reason = cmp.ci_omitted_reason ?? 'Confidence interval omitted (insufficient replicates).';
    return `<p class="muted" style="margin:6px 0 0">${esc(reason)}</p>`;
  }
  const W = 680;
  const H = 68;
  const left = 18;
  const right = 468;
  const y = 26;
  const lo = Math.min(0, ci.lower, delta);
  const hi = Math.max(0, ci.upper, delta);
  const span = Math.max(1e-6, hi - lo);
  const minV = lo - span * 0.12;
  const maxV = hi + span * 0.16;
  const x = (v: number) => left + ((v - minV) / (maxV - minV)) * (right - left);
  const improved = cmp.direction === 'maximize' ? delta > 0 : delta < 0;
  const col = delta === 0 ? 'var(--text-muted)' : improved ? 'var(--accent)' : 'var(--danger)';
  const ciKindLabel = cmp.paired ? '95% paired bootstrap confidence interval' : '95% unpaired bootstrap confidence interval';

  const x0 = x(0);
  const xLo = x(ci.lower);
  const xHi = x(ci.upper);
  const xD = x(delta);
  return `<svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="${ciKindLabel}">
    <line x1="${x0.toFixed(1)}" y1="6" x2="${x0.toFixed(1)}" y2="46" stroke="var(--text-muted)" stroke-width="1.4"/>
    <text x="${x0.toFixed(1)}" y="60" text-anchor="middle" font-size="10.5" fill="var(--text-muted)" font-family="var(--mono)">${asPct ? '0 pp' : '0'}</text>
    <line x1="${xLo.toFixed(1)}" y1="${y}" x2="${xHi.toFixed(1)}" y2="${y}" stroke="${col}" stroke-width="3.5" stroke-linecap="round"/>
    <line x1="${xLo.toFixed(1)}" y1="${y - 6}" x2="${xLo.toFixed(1)}" y2="${y + 6}" stroke="${col}" stroke-width="1.5"/>
    <line x1="${xHi.toFixed(1)}" y1="${y - 6}" x2="${xHi.toFixed(1)}" y2="${y + 6}" stroke="${col}" stroke-width="1.5"/>
    <circle cx="${xD.toFixed(1)}" cy="${y}" r="5.5" fill="${col}"/>
    <text x="${W - 4}" y="${y + 4}" text-anchor="end" font-size="11.5" font-weight="600" fill="var(--text)" font-family="var(--mono)">${esc(fmtDeltaVal(delta, asPct))}</text>
    <text x="${W - 4}" y="${y + 19}" text-anchor="end" font-size="10.5" fill="var(--text-muted)" font-family="var(--mono)">[${esc(fmtDeltaVal(ci.lower, asPct))}, ${esc(fmtDeltaVal(ci.upper, asPct))}]</text>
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
  evidence_digest?: string;
  name?: string;
}

export interface SavedStudyReportEntry {
  study_id: string;
  file_name: string;
  relative_path: string;
  bytes: number;
  generated_at: string | null;
  evidence_digest: string | null;
}

export interface WriteStudyReportOptions {
  /** Optional sanitized snapshot slug (saves under `.mlstack/reports/<study_id>/<ts>-<name>.html`). */
  name?: string;
}

export function validateReportNameSlug(name: string): string {
  const trimmed = name.trim();
  if (!REPORT_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid report name "${name}": must match ${REPORT_NAME_RE.source} (letters, digits, hyphens, underscores).`,
    );
  }
  return trimmed;
}

const SHARED_REPORT_STYLES = `
  * { box-sizing: border-box; }
  :root {
    --r-fg: var(--foreground, var(--text));
    --r-muted: var(--muted-foreground, var(--text-muted));
    --r-card: var(--card, var(--surface));
    --r-border: var(--border);
    --r-accent: var(--chart-1, var(--accent));
    --r-ok: var(--success, var(--ok));
    --r-warn: var(--warning, var(--warn));
    --r-danger: var(--destructive, var(--danger));
  }
  body {
    font-family: var(--font-sans, var(--sans));
    background: var(--background, var(--canvas));
    color: var(--r-fg);
    margin: 0;
    padding: 24px 20px 44px;
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }
  .wrap { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
  .report-head {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-bottom: 14px;
    border-bottom: 1px solid var(--r-border);
  }
  .brand-row {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 11.5px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--r-muted);
    font-family: var(--font-mono, var(--mono));
  }
  .brand-lamp {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--r-accent);
    display: inline-block;
  }
  h1 { margin: 0; font-size: 22px; font-weight: 650; letter-spacing: -0.015em; line-height: 1.25; }
  h2 { margin: 0; font-size: 14.5px; font-weight: 620; }
  .sub { color: var(--text-secondary, var(--r-muted)); font-size: 13px; }
  .hypothesis { margin: 2px 0 0; color: var(--text-secondary, var(--r-muted)); font-size: 13px; max-width: 82ch; }
  code {
    font-family: var(--font-mono, var(--mono));
    font-size: 12px;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--code-background, var(--surface-alt));
    border: 1px solid var(--r-border);
    color: var(--r-fg);
  }
  .callout-warn {
    padding: 10px 14px;
    border-radius: var(--radius, 6px);
    background: var(--warning-surface, var(--warn-tint));
    border: 1px solid var(--r-warn);
    font-size: 12.5px;
    line-height: 1.45;
  }
  .callout-warn strong { color: var(--r-warn); }
  .callout-warn ul { margin: 6px 0 0; padding-left: 18px; }
  .kpis {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(145px, 1fr));
    gap: 10px;
  }
  .kpi {
    padding: 12px 14px;
    border: 1px solid var(--r-border);
    border-radius: var(--radius, 6px);
    background: var(--r-card);
  }
  .kpi .label { font-size: 11.5px; font-weight: 500; color: var(--r-muted); }
  .kpi .val {
    font-family: var(--font-mono, var(--mono));
    font-size: 19px;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
    margin-top: 4px;
  }
  .kpi .kpi-sub { font-size: 11.5px; color: var(--r-muted); margin-top: 3px; }
  .kpi.kpi-primary .val { color: var(--r-accent); }
  .kpi.kpi-ok .val { color: var(--r-ok); }
  .charts { display: grid; grid-template-columns: 1.25fr 1fr; gap: 14px; }
  @media (max-width: 860px) { .charts { grid-template-columns: 1fr; } }
  .card {
    background: var(--r-card);
    border: 1px solid var(--r-border);
    border-radius: var(--radius, 6px);
    padding: 14px 16px;
  }
  .card-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .card-head .meta { font-family: var(--font-mono, var(--mono)); font-size: 11px; color: var(--r-muted); }
  .chart { width: 100%; height: auto; display: block; }
  .legend-inline { display: flex; flex-wrap: wrap; gap: 14px; font-size: 12px; color: var(--r-muted); margin-bottom: 8px; }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 6px; vertical-align: middle; }
  .table-wrap { width: 100%; overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { padding: 7px 10px; border-bottom: 1px solid var(--r-border); text-align: left; white-space: nowrap; }
  th { color: var(--r-muted); font-weight: 600; background: var(--surface-alt); font-size: 11px; text-transform: uppercase; letter-spacing: 0.03em; }
  tbody tr:last-child td { border-bottom: 0; }
  td.num, th.num { text-align: right; font-family: var(--font-mono, var(--mono)); font-variant-numeric: tabular-nums; }
  .badge {
    display: inline-block;
    font-family: var(--font-mono, var(--mono));
    font-size: 10.5px;
    padding: 1px 6px;
    border-radius: 4px;
    font-weight: 500;
    vertical-align: middle;
    margin-left: 4px;
    border: 1px solid var(--border-strong);
  }
  .badge.root { background: var(--accent-tint); color: var(--r-accent); border-color: var(--r-accent); }
  .badge.pareto { background: var(--ok-tint); color: var(--r-ok); border-color: var(--r-ok); }
  .status {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-family: var(--font-mono, var(--mono));
    font-size: 11.5px;
    padding: 1px 6px;
    border-radius: 4px;
    font-weight: 500;
  }
  .status.completed { background: var(--ok-tint); color: var(--r-ok); }
  .status.failed, .status.cancelled { background: var(--danger-tint); color: var(--r-danger); }
  .status.active, .status.running { background: var(--accent-tint); color: var(--r-accent); }
  .flags { font-family: var(--font-mono, var(--mono)); font-size: 11px; color: var(--r-muted); max-width: 240px; white-space: normal; }
  .muted { color: var(--r-muted); font-size: 12.5px; }
  .warn-note { color: var(--r-warn); font-size: 12.5px; margin: 10px 0 0; }
  .plain-list { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; }
  .plain-list li { padding: 6px 8px; border-radius: 4px; background: var(--surface-alt); border: 1px solid var(--r-border); }
  .num-inline { font-family: var(--font-mono, var(--mono)); color: var(--text-secondary, var(--r-muted)); margin-left: 6px; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  @media (max-width: 800px) { .grid2 { grid-template-columns: 1fr; } }
  details { border: 1px solid var(--r-border); border-radius: var(--radius, 6px); padding: 12px 14px; background: var(--r-card); }
  summary {
    cursor: pointer;
    font-size: 13.5px;
    font-weight: 600;
    list-style: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  summary::-webkit-details-marker { display: none; }
  summary::after { content: "Show"; font-size: 11.5px; color: var(--r-muted); font-weight: 500; flex-shrink: 0; }
  details[open] summary::after { content: "Hide"; }
  details[open] summary { margin-bottom: 10px; }
  pre.patch {
    margin: 8px 0 0;
    padding: 10px 12px;
    border-radius: 6px;
    background: var(--code-background, var(--surface-alt));
    border: 1px solid var(--r-border);
    font-family: var(--font-mono, var(--mono));
    font-size: 11.5px;
    overflow-x: auto;
    line-height: 1.45;
  }
  .diff-add { color: var(--r-ok); }
  .diff-del { color: var(--r-danger); }
  @media print {
    body { background: #fff; color: #111; padding: 0; }
    .card, .kpi, details { break-inside: avoid; }
  }
`;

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
      <td class="num">${row.seed !== undefined && row.seed !== null ? esc(row.seed) : '—'}</td>
      <td><code>${esc(row.parent_run_id ?? '—')}</code></td>
      <td class="num">${esc(row.protocol_epoch)}</td>
      <td><span class="status ${esc(row.status)}"><span aria-hidden="true">${statusGlyph(row.status)}</span> ${esc(row.status)}</span></td>
      <td class="num">${esc(fmtNum(row.value, 6))}</td>
      <td class="num">${row.delta_vs_parent === null ? '—' : esc(`${row.delta_vs_parent >= 0 ? '+' : ''}${fmtNum(row.delta_vs_parent, 6)}`)}</td>
      <td class="num">${esc(fmtNum(row.wall_time_sec, 1))}s</td>
      <td class="num">${esc(fmtNum(row.peak_vram_mib, 0))}</td>
      <td><code>${esc(row.source_digest ? row.source_digest.slice(0, 10) : '—')}</code></td>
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
<style>${buildStudyReportThemeCss()}${SHARED_REPORT_STYLES}</style>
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
    <div class="table-wrap">
      <table>
        <thead><tr><th>Run ID</th><th>Name</th><th class="num">Seed</th><th>Parent</th><th class="num">Epoch</th><th>Status</th><th class="num">${esc(metric)}</th><th class="num">Delta</th><th class="num">Wall</th><th class="num">Peak VRAM (MiB)</th><th>Digest</th><th>Diff</th><th>Flags</th></tr></thead>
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

/**
 * Render the upgraded editorial, publication-grade standalone HTML5 research report from
 * unified `StructuredReportEvidence` + `ReportData`.
 *
 * Strictly zero external URLs/CDNs, fully escaped untrusted inputs, host-themed + standalone
 * dark/light fallback, and embeds a machine-readable JSON provenance manifest.
 */
export function renderStudyReportHtmlFromEvidence(
  evidence: StructuredReportEvidence,
  data: ReportData,
): string {
  const { study } = data;
  const cmp = evidence.comparisons?.primary ?? null;
  const metric = cmp?.metric ?? data.metric;
  const direction = cmp?.direction ?? data.direction;
  const summary = evidence.summary;
  const compute = evidence.compute;
  const caveats = evidence.caveats;
  const repro = evidence.reproducibility;
  const runRows = evidence.runs?.rows ?? [];

  const sampleVals = [
    data.best_value,
    cmp?.baseline_mean,
    cmp?.candidate_mean,
    ...data.rows.map(r => r.value),
  ];
  const asPct = isPctMetric(metric, sampleVals);

  // Finding-first editorial headline derived deterministically from verified comparison evidence
  let headline = study.title;
  if (cmp && typeof cmp.delta === 'number' && Number.isFinite(cmp.delta)) {
    const improved = direction === 'maximize' ? cmp.delta > 0 : cmp.delta < 0;
    const verb = cmp.delta === 0 ? 'matched' : improved ? 'improved' : 'regressed';
    const seedScope = cmp.paired ? `across ${cmp.n} matched seeds` : `(${cmp.n_candidate} vs ${cmp.n_baseline} runs, unpaired)`;
    headline = `${study.title}: ${metric} ${verb} by ${fmtDeltaVal(cmp.delta, asPct)} ${seedScope}`;
  }

  if (evidence.evidence.decision === 'rejected') headline = study.title + ' · Promotion rejected';
  const eyebrowParts = [
    'MLStack Study Report',
    study.id,
    `epoch v${study.protocol_epoch}`,
    cmp ? humanizeTier(cmp.comparability_tier) : `${study.mode} · ${study.status}`,
  ];

  // Above-the-fold caveats & holdout callout
  const caveatItems: string[] = [...(caveats?.items ?? [])];
  if (caveats?.representative_vs_group_note) {
    caveatItems.push(caveats.representative_vs_group_note);
  }
  if (caveats?.exact_p_floor !== null && caveats?.exact_p_floor !== undefined && cmp?.paired) {
    caveatItems.push(
      `With n = ${cmp.n} matched seeds, the minimum achievable two-sided exact permutation p-value is ${caveats.exact_p_floor}.`,
    );
  }
  const caveatBannerHtml = caveatItems.length > 0
    ? `<div class="callout-warn" role="note">
    <strong>Scientific caveats &amp; holdout status${caveats && !caveats.holdout_evaluated ? ' (holdout pending)' : ''}:</strong>
    <ul>${caveatItems.map(c => `<li>${esc(c)}</li>`).join('')}</ul>
  </div>`
    : '';

  // 4-card Key Findings strip (all derived strictly from typed payload)
  const targetGroup = summary?.promoted_or_best_group ?? null;
  const headlineMetricVal =
    targetGroup && targetGroup.mean !== null
      ? fmtMetricVal(targetGroup.mean, asPct)
      : evidence.evidence.decision === 'rejected' ? '—' : fmtMetricVal(data.best_value, asPct);
  const headlineMetricSub =
    targetGroup && targetGroup.count > 1
      ? `${targetGroup.count}-seed mean${targetGroup.sample_sd !== null ? ` ± ${asPct ? `${(targetGroup.sample_sd * 100).toFixed(2)} pp` : fmtNum(targetGroup.sample_sd, 4)} SD (ddof=1)` : ''}`
      : `best observed (${direction})`;

  const deltaCardVal = cmp && typeof cmp.delta === 'number' ? fmtDeltaVal(cmp.delta, asPct) : '—';
  const deltaCardSub = cmp
    ? (cmp.bootstrap_ci
        ? `95% CI [${fmtDeltaVal(cmp.bootstrap_ci.lower, asPct)}, ${fmtDeltaVal(cmp.bootstrap_ci.upper, asPct)}]${cmp.paired_permutation_p_value !== null ? ` · p = ${cmp.paired_permutation_p_value}` : ''}`
        : (cmp.ci_omitted_reason ?? humanizeTier(cmp.comparability_tier)))
    : 'No baseline comparison yet';
  const deltaImproved = cmp && typeof cmp.delta === 'number'
    ? (direction === 'maximize' ? cmp.delta > 0 : cmp.delta < 0)
    : false;

  const computeVal = compute ? `${fmtNum(compute.total_wall_time_sec, 1)}s · ${compute.total_gpu_hours.toFixed(3)} GPU h` : `${fmtNum(data.total_wall_time_sec, 1)}s`;
  const computeSub = compute
    ? `${compute.integrity.completed_runs}/${compute.integrity.total_runs} completed${compute.mean_wall_time_sec !== null ? ` · ${compute.mean_wall_time_sec.toFixed(1)}s/run` : ''}${compute.overall_peak_vram_mib !== null ? ` · ${compute.overall_peak_vram_mib} MiB peak` : ''}`
    : `${data.runs_count} runs`;

  const integrityVal = compute
    ? `${compute.integrity.sandboxed_runs}/${compute.integrity.total_runs} sandboxed`
    : `${data.promotions_count} promotions`;
  const integritySub = compute
    ? `${compute.integrity.network_isolated_runs}/${compute.integrity.total_runs} net-isolated · ${compute.integrity.mlflow_synced_runs}/${compute.integrity.total_runs} MLflow · ${compute.integrity.capture_complete_runs}/${compute.integrity.total_runs} captured`
    : `stagnation streak: ${data.stagnation_count}`;

  // Comparison section (Paired Dumbbell + 95% CI strip)
  const comparisonSectionHtml = cmp
    ? `<section class="card">
    <div class="card-head">
      <div>
        <h2>1. ${cmp.paired ? 'Matched-Seed Comparison &amp; Reliability' : 'Replicate Comparison (Unpaired)'}</h2>
        <div class="sub">${esc(humanizeTier(cmp.comparability_tier))} · Baseline ${esc(fmtMetricVal(cmp.baseline_mean, asPct))} (n=${esc(cmp.n_baseline)}) → Candidate ${esc(fmtMetricVal(cmp.candidate_mean, asPct))} (n=${esc(cmp.n_candidate)})</div>
      </div>
      <span class="meta">P(improve)=${cmp.probability_of_improvement !== null ? `${(cmp.probability_of_improvement * 100).toFixed(1)}%` : '—'}${cmp.paired_permutation_p_value !== null ? ` · p=${cmp.paired_permutation_p_value}` : ''}</span>
    </div>
    <div class="legend-inline">
      <span><i class="dot" style="background:var(--text-muted)"></i>Baseline (${esc(fmtMetricVal(cmp.baseline_mean, asPct))})</span>
      <span><i class="dot" style="background:var(--r-accent)"></i>Candidate (${esc(fmtMetricVal(cmp.candidate_mean, asPct))})</span>
    </div>
    ${buildPairedDumbbellSvg(cmp, asPct)}
    <div style="margin-top:8px;padding-top:8px;border-top:1px solid var(--r-border)">
      <div class="sub" style="margin-bottom:4px"><strong>${cmp.paired ? '95% Paired Bootstrap Confidence Interval' : '95% Unpaired Bootstrap Confidence Interval'}</strong></div>
      ${buildCiStripSvg(cmp, asPct)}
    </div>
  </section>`
    : '';

  // Epoch-isolated Trajectory & Pareto charts (preserving R1 data-protocol-epoch isolation)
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

  // Role compute summary table (consistent scope across all rows)
  const roleTableHtml = compute && compute.by_role.length > 0
    ? `<section class="card">
    <div class="card-head">
      <h2>Compute &amp; Performance by Role</h2>
      <span class="meta">metric mean/SD over completed current-epoch runs · VRAM is role peak</span>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Role</th><th class="num">Runs</th><th class="num">Done</th><th class="num">Mean ${esc(metric)}</th><th class="num">SD</th><th class="num">Wall</th><th class="num">Peak VRAM</th><th class="num">GPU %</th></tr></thead>
        <tbody>${compute.by_role.map(r => `<tr>
          <td><code>${esc(r.role)}</code></td>
          <td class="num">${esc(r.runs_count)}</td>
          <td class="num">${esc(r.completed_count)}</td>
          <td class="num">${esc(fmtMetricVal(r.mean_value, asPct))}</td>
          <td class="num">${r.sample_sd !== null ? esc(asPct ? `${(r.sample_sd * 100).toFixed(2)} pp` : fmtNum(r.sample_sd, 4)) : '—'}</td>
          <td class="num">${r.mean_wall_time_sec !== null ? `${esc(r.mean_wall_time_sec.toFixed(1))}s` : '—'}</td>
          <td class="num">${r.peak_vram_mib !== null ? `${esc(r.peak_vram_mib)} MiB` : '—'}</td>
          <td class="num">${r.mean_gpu_util_pct !== null ? `${esc(r.mean_gpu_util_pct.toFixed(1))}%` : '—'}</td>
        </tr>`).join('')}</tbody>
      </table>
    </div>
  </section>`
    : '';

  // Reproducibility & full run table inside collapsible disclosure
  const diffHtml = repro?.patch_preview.text
    ? `<div style="margin-bottom:12px">
      <div class="sub">Winning code diff preview (<code>untrusted_output</code>${repro.patch_preview.truncated ? ' · truncated at 64 KiB' : ''}):</div>
      <pre class="patch">${repro.patch_preview.text.split('\n').map(line => {
        const safe = esc(line);
        if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${safe}</span>`;
        if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${safe}</span>`;
        return safe;
      }).join('\n')}</pre>
    </div>`
    : '';

  const rowsHtml = (runRows.length > 0 ? runRows : data.rows.map(r => ({
    ...r,
    seed: r.seed ?? null,
    role: r.is_root ? 'baseline' : 'trial',
    source_digest: r.source_digest ?? null,
    sandbox_mode: null,
    mlflow_status: null,
  }))).map(row => {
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
      <td><code>${esc(row.role)}</code></td>
      <td class="num">${row.seed !== null && row.seed !== undefined ? esc(row.seed) : '—'}</td>
      <td class="num">${esc(row.protocol_epoch)}</td>
      <td><span class="status ${esc(row.status)}"><span aria-hidden="true">${statusGlyph(row.status)}</span> ${esc(row.status)}</span></td>
      <td class="num">${esc(fmtMetricVal(row.value, asPct))}</td>
      <td class="num">${row.delta_vs_parent === null ? '—' : esc(fmtDeltaVal(row.delta_vs_parent, asPct))}</td>
      <td class="num">${row.wall_time_sec !== null ? `${esc(fmtNum(row.wall_time_sec, 1))}s` : '—'}</td>
      <td class="num">${row.peak_vram_mib !== null ? `${esc(fmtNum(row.peak_vram_mib, 0))} MiB` : '—'}</td>
      <td><code>${esc(row.source_digest ? row.source_digest.slice(0, 10) : '—')}</code></td>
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
      `<li><code>${esc(p.promoted_run_id)}</code> · seeds ${esc(p.observed_distinct_seeds)}/${esc(p.required_seeds)} · delta ${esc(p.delta !== null ? fmtDeltaVal(p.delta, asPct) : 'n/a')} <span class="muted">${esc(p.created_at)}</span></li>`,
    ).join('')}</ul>`;

  // Compact machine-readable provenance manifest embedded safely inside the HTML
  const manifest = {
    schema_version: evidence.schema_version,
    study_id: evidence.study_id,
    generated_at: evidence.generated_at,
    evidence_digest: evidence.evidence_digest,
    metric,
    direction,
    runs_count: data.runs_count,
    protocol_epoch: study.protocol_epoch,
    immutable_digest: repro?.immutable_digest ?? null,
    approval_digest: repro?.approval_digest ?? null,
    primary_comparison: cmp
      ? {
          comparability_tier: cmp.comparability_tier,
          paired: cmp.paired,
          n: cmp.n,
          baseline_mean: cmp.baseline_mean,
          candidate_mean: cmp.candidate_mean,
          delta: cmp.delta,
          bootstrap_ci: cmp.bootstrap_ci,
          paired_permutation_p_value: cmp.paired_permutation_p_value,
        }
      : null,
    integrity: compute?.integrity ?? null,
    holdout_evaluated: caveats?.holdout_evaluated ?? false,
    validation_peek_count: caveats?.validation_peek_count ?? 0,
  };

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="mlstack-study-id" content="${esc(study.id)}"/>
<meta name="mlstack-evidence-digest" content="${esc(evidence.evidence_digest)}"/>
<meta name="mlstack-generated-at" content="${esc(evidence.generated_at)}"/>
<title>MLStack Study Report — ${esc(study.title)}</title>
<style>${buildStudyReportThemeCss()}${SHARED_REPORT_STYLES}</style>
</head>
<body>
<div class="wrap">
  <header class="report-head">
    <div class="brand-row"><span class="brand-lamp" aria-hidden="true"></span>${esc(eyebrowParts.join(' · '))}</div>
    <h1>${esc(headline)}</h1>
    <p class="hypothesis">${esc(study.hypothesis)}</p>
  </header>

  ${caveatBannerHtml}

  <section class="kpis" aria-label="Key findings">
    <div class="kpi kpi-primary">
      <div class="label">${evidence.evidence.decision === 'rejected' ? 'Rejected treatment' : targetGroup && targetGroup.count > 1 ? `Group mean · ${esc(metric)}` : `Best ${esc(metric)}`}</div>
      <div class="val">${esc(headlineMetricVal)}</div>
      <div class="kpi-sub">${esc(headlineMetricSub)}</div>
    </div>
    <div class="kpi ${deltaImproved ? 'kpi-ok' : ''}">
      <div class="label">Delta vs Baseline</div>
      <div class="val">${esc(deltaCardVal)}</div>
      <div class="kpi-sub">${esc(deltaCardSub)}</div>
    </div>
    <div class="kpi">
      <div class="label">Total Compute</div>
      <div class="val">${esc(computeVal)}</div>
      <div class="kpi-sub">${esc(computeSub)}</div>
    </div>
    <div class="kpi">
      <div class="label">Execution Integrity</div>
      <div class="val" style="font-size:15px">${esc(integrityVal)}</div>
      <div class="kpi-sub">${esc(integritySub)}</div>
    </div>
  </section>

  ${comparisonSectionHtml}
  <details class="card"><summary>Decision, exclusions and measured costs</summary><pre>${esc(JSON.stringify(evidence.evidence, null, 2))}</pre></details>

  ${chartsHtml}

  ${roleTableHtml}

  <div class="grid2">
    <div class="card"><div class="card-head"><h2>Promotion History</h2><span class="meta">${esc(data.promotions_count)} recorded</span></div>${promoHtml}</div>
    <div class="card"><div class="card-head"><h2>Evaluation Split Peeks</h2></div>${peeksHtml}${data.eval_peeks_warning ? `<p class="warn-note">${esc(data.eval_peeks_warning)}</p>` : ''}</div>
  </div>

  <details>
    <summary>Reproducibility, Provenance &amp; ${evidence.runs?.truncated ? `First ${esc(evidence.runs.returned)} of ${esc(evidence.runs.total)}` : `All ${esc(data.rows.length)}`} Runs (digest ${esc(evidence.evidence_digest.slice(0, 12))})</summary>
    <ul class="plain-list" style="margin-bottom:12px">
      <li><strong>Evidence digest:</strong> <code>${esc(evidence.evidence_digest)}</code> · generated <code>${esc(evidence.generated_at)}</code></li>
      ${repro?.immutable_digest ? `<li><strong>Immutable digest:</strong> <code>${esc(repro.immutable_digest)}</code>${repro.base_ref ? ` · base ref <code>${esc(repro.base_ref)}</code>` : ''}</li>` : ''}
      ${repro?.apply_command ? `<li><strong>Human-only branch apply:</strong> <code>${esc(repro.apply_command)}</code></li>` : ''}
    </ul>
    ${diffHtml}
    <div class="table-wrap">
      <table>
        <thead><tr><th>Run ID</th><th>Name</th><th>Role</th><th class="num">Seed</th><th class="num">Epoch</th><th>Status</th><th class="num">${esc(metric)}</th><th class="num">Delta</th><th class="num">Wall</th><th class="num">Peak VRAM</th><th>Source Digest</th><th>Diff</th><th>Flags</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  </details>
</div>
<template id="mlstack-report-evidence" data-format="application/json">${esc(safeJsonScript(manifest))}</template>
</body>
</html>`;
}

/** Build the complete HTML + unified evidence digest for a study directly from `ledger.db`. */
export function buildStudyReportArtifact(
  store: Store,
  studyId: string,
): { html: string; evidence: StructuredReportEvidence; data: ReportData } {
  const data = assembleStudyReportData(store, studyId, { includeLiveMetrics: true });
  const evidence = buildStructuredReportEvidence(store, studyId, {
    sections: REPORT_EVIDENCE_SECTIONS,
    maxRuns: 200,
    includeLiveMetrics: true,
    sanitizeText: sanitizePublicLogText,
  });
  const html = renderStudyReportHtmlFromEvidence(evidence, data);
  return { html, evidence, data };
}

/** Generate a self-contained offline HTML5 study report directly from `ledger.db`. */
export function renderStudyReportHtml(store: Store, studyId: string): string {
  return buildStudyReportArtifact(store, studyId).html;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SAFE_STUDY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertNoSymlinkPath(absPath: string, stopAt?: string): void {
  const stop = stopAt ? resolve(stopAt) : null;
  let cur = resolve(absPath);
  const visited = new Set<string>();
  while (!visited.has(cur)) {
    visited.add(cur);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error('Refusing symlinked report path or ancestor directory');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    if (stop && cur === stop) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function assertValidStudyIdForPath(studyId: string): void {
  if (!SAFE_STUDY_ID_RE.test(studyId) || studyId === '.' || studyId === '..') {
    throw new Error('Invalid study ID for report path');
  }
}

function extractReportMeta(filePath: string): { generated_at: string | null; evidence_digest: string | null } {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(4096);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead).toString('utf8');
    const digestMatch = /<meta\s+name="mlstack-evidence-digest"\s+content="([^"]+)"/i.exec(head);
    const genMatch = /<meta\s+name="mlstack-generated-at"\s+content="([^"]+)"/i.exec(head);
    const rawDigest = digestMatch?.[1]?.trim() ?? null;
    const rawGen = genMatch?.[1]?.trim() ?? null;
    const validDigest = rawDigest && SHA256_HEX_RE.test(rawDigest) ? rawDigest.toLowerCase() : null;
    const validGen = rawGen && !Number.isNaN(Date.parse(rawGen)) ? new Date(rawGen).toISOString() : null;
    return {
      generated_at: validGen,
      evidence_digest: validDigest,
    };
  } catch {
    return { generated_at: null, evidence_digest: null };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** List saved offline HTML reports under `.mlstack/reports/` without following symlinks. */
export function listSavedStudyReports(store: Store, studyId?: string): SavedStudyReportEntry[] {
  const reportsRoot = resolve(store.state, 'reports');
  let rootStat;
  try {
    rootStat = lstatSync(reportsRoot);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
  const entries: SavedStudyReportEntry[] = [];

  const pushFile = (sid: string, absPath: string) => {
    try {
      const st = lstatSync(absPath);
      if (st.isSymbolicLink() || !st.isFile()) return;
      const meta = extractReportMeta(absPath);
      entries.push({
        study_id: sid,
        file_name: basename(absPath),
        relative_path: relative(store.root, absPath).split(sep).join('/'),
        bytes: st.size,
        generated_at: meta.generated_at ?? st.mtime.toISOString(),
        evidence_digest: meta.evidence_digest,
      });
    } catch {
      /* skip unreadable entries */
    }
  };

  for (const dirent of readdirSync(reportsRoot, { withFileTypes: true })) {
    const full = join(reportsRoot, dirent.name);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isFile() && dirent.name.endsWith('.html')) {
      const sid = dirent.name.slice(0, -'.html'.length);
      if (!studyId || sid === studyId) pushFile(sid, full);
    } else if (st.isDirectory()) {
      const sid = dirent.name;
      if (studyId && sid !== studyId) continue;
      for (const child of readdirSync(full, { withFileTypes: true })) {
        if (!child.name.endsWith('.html')) continue;
        pushFile(sid, join(full, child.name));
      }
    }
  }

  return entries.sort((a, b) => (b.generated_at ?? '').localeCompare(a.generated_at ?? ''));
}

export function writeStudyReportHtml(
  store: Store,
  studyId: string,
  outPath?: string,
  options: WriteStudyReportOptions = {},
): StudyReportResult {
  if (outPath && options.name) {
    throw new Error('Cannot specify both --out and --name when exporting a study report');
  }
  const safeName = options.name !== undefined ? validateReportNameSlug(options.name) : undefined;
  const managedPath = !outPath;
  if (managedPath) assertValidStudyIdForPath(studyId);

  const { html, evidence } = buildStudyReportArtifact(store, studyId);
  const reportsBase = resolve(store.state, 'reports');
  let target: string;
  if (outPath) {
    target = resolve(outPath);
  } else if (safeName) {
    const tsSlug = evidence.generated_at.replace(/[:.]/g, '-').slice(0, 19);
    const studyReportsDir = resolve(reportsBase, studyId);
    if (dirname(studyReportsDir) !== reportsBase) {
      throw new Error('Invalid study ID for report directory');
    }
    target = resolve(studyReportsDir, `${tsSlug}-${safeName}.html`);
  } else {
    target = resolve(reportsBase, `${studyId}.html`);
    if (dirname(target) !== reportsBase) {
      throw new Error('Invalid study ID for report file');
    }
  }

  // Reject symlinked target (including dangling symlinks) and any symlinked ancestor before mkdir.
  assertNoSymlinkPath(target, managedPath ? store.state : undefined);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  assertNoSymlinkPath(dir, managedPath ? store.state : undefined);
  if (managedPath) {
    const realState = realpathSync(store.state);
    const realDir = realpathSync(dir);
    if (realDir !== realState && !realDir.startsWith(realState + sep)) {
      throw new Error('Refusing to write report outside .mlstack state directory');
    }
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
    generated_at: evidence.generated_at,
    evidence_digest: evidence.evidence_digest,
    ...(safeName ? { name: safeName } : {}),
  };
}
