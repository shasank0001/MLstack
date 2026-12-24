import { renderMcpAppDocument } from './bridge.js';

export const STUDY_DASHBOARD_URI = 'ui://mlstack/study-dashboard';

export function renderStudyDashboardHtml(): string {
  return renderMcpAppDocument({
    title: 'MLStack Study Dashboard',
    appName: 'mlstack-study-dashboard',
    styles: `
.chart-wrap { width: 100%; overflow-x: auto; }
.legend { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 6px; font-size: 11px; color: var(--muted); }
.legend-item { display: inline-flex; align-items: center; gap: 5px; }
.swatch { width: 9px; height: 9px; border-radius: 2px; display: inline-block; }
.runs-table td.num { font-variant-numeric: tabular-nums; font-family: var(--mono); }
`,
    bodyHtml: `
<div class="hdr">
  <div class="hdr-title">
    <span id="title">MLStack Study Dashboard</span>
    <span id="mode-badge" class="badge accent">waiting</span>
  </div>
  <div class="hdr-actions">
    <select id="study-select" style="display:none" aria-label="Select study"></select>
    <select id="metric-select" style="display:none" aria-label="Select metric"></select>
    <button id="refresh-btn" class="btn" type="button">Refresh</button>
  </div>
</div>
<div id="notice" class="notice" style="display:none"></div>
<div id="kpis" class="grid"></div>
<div id="chart-card" class="card" style="display:none">
  <div class="hdr" style="margin-bottom:6px">
    <span style="font-weight:600;font-size:12.5px">Live Metric Curves</span>
    <span id="chart-sub" class="muted" style="font-size:11px"></span>
  </div>
  <div id="chart" class="chart-wrap"></div>
  <div id="legend" class="legend"></div>
</div>
<div id="runs-card" class="card">
  <div class="hdr" style="margin-bottom:6px">
    <span style="font-weight:600;font-size:12.5px">Recent Runs</span>
    <span id="runs-sub" class="muted" style="font-size:11px"></span>
  </div>
  <div id="runs-body" class="muted">Waiting for study snapshot...</div>
</div>
`,
    scriptBody: `
const PALETTE = ['#2563eb', '#16a34a', '#d97706', '#dc2626', '#7c3aed', '#0891b2'];
let projectRoot = null;
let currentStudyId = null;
let selectedMetric = null;
let latestData = null;
let latestSeries = [];

const $ = (id) => document.getElementById(id);

function showNotice(msg, isErr) {
  const el = $('notice');
  if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
  el.style.display = 'block';
  el.className = isErr ? 'notice err' : 'notice';
  el.textContent = msg;
}

function renderSvgChart(seriesList) {
  const valid = (seriesList || []).filter(s => Array.isArray(s.points) && s.points.length > 0);
  if (valid.length === 0) {
    $('chart-card').style.display = 'none';
    return;
  }
  $('chart-card').style.display = 'block';
  const W = 560, H = 190, PL = 46, PR = 14, PT = 12, PB = 26;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const s of valid) {
    for (const p of s.points) {
      if (p.step < minX) minX = p.step;
      if (p.step > maxX) maxX = p.step;
      if (p.value < minY) minY = p.value;
      if (p.value > maxY) maxY = p.value;
    }
  }
  if (minX === maxX) { minX -= 1; maxX += 1; }
  if (minY === maxY) { minY -= 0.1; maxY += 0.1; }
  const padY = (maxY - minY) * 0.08;
  minY -= padY; maxY += padY;
  const sx = (x) => PL + ((x - minX) / (maxX - minX)) * (W - PL - PR);
  const sy = (y) => PT + (1 - (y - minY) / (maxY - minY)) * (H - PT - PB);

  let grid = '';
  for (let i = 0; i <= 4; i++) {
    const val = minY + ((maxY - minY) * i) / 4;
    const y = sy(val).toFixed(1);
    grid += '<line x1="' + PL + '" y1="' + y + '" x2="' + (W - PR) + '" y2="' + y + '" stroke="var(--border)" stroke-dasharray="2,2" />';
    grid += '<text x="' + (PL - 6) + '" y="' + (Number(y) + 3) + '" text-anchor="end">' + MLStackBridge.fmtNum(val, 3) + '</text>';
  }
  grid += '<text x="' + PL + '" y="' + (H - 6) + '">step ' + Math.round(minX) + '</text>';
  grid += '<text x="' + (W - PR) + '" y="' + (H - 6) + '" text-anchor="end">step ' + Math.round(maxX) + '</text>';

  let paths = '';
  let legend = '';
  valid.forEach((s, idx) => {
    const color = PALETTE[idx % PALETTE.length];
    const pts = s.points.map(p => sx(p.step).toFixed(1) + ',' + sy(p.value).toFixed(1)).join(' ');
    paths += '<polyline fill="none" stroke="' + color + '" stroke-width="2" points="' + pts + '" />';
    const last = s.points[s.points.length - 1];
    paths += '<circle cx="' + sx(last.step).toFixed(1) + '" cy="' + sy(last.value).toFixed(1) + '" r="3.2" fill="' + color + '" />';
    legend += '<span class="legend-item"><span class="swatch" style="background:' + color + '"></span>'
      + MLStackBridge.esc(s.name || s.run_id) + ' (' + MLStackBridge.fmtNum(last.value, 4) + ')</span>';
  });

  $('chart-sub').textContent = (valid[0].metric || '') + ' · ' + valid.length + ' run(s)';
  $('chart').innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block">' + grid + paths + '</svg>';
  $('legend').innerHTML = legend;
}

function renderData(data) {
  latestData = data;
  if (!data || typeof data !== 'object') return;
  if (data.project_root) projectRoot = data.project_root;

  if (data.initialized === false) {
    $('title').textContent = 'MLStack (Uninitialized)';
    $('mode-badge').textContent = 'uninitialized';
    $('mode-badge').className = 'badge warn';
    showNotice(data.hint || 'Project is not initialized yet. Run mlctl init.', false);
    $('kpis').innerHTML = '';
    $('runs-body').innerHTML = '<div class="muted">No ledger initialized yet.</div>';
    $('chart-card').style.display = 'none';
    MLStackBridge.reportHeight();
    return;
  }

  const study = data.study || (Array.isArray(data.studies) && data.studies[0]) || null;
  if (Array.isArray(data.studies) && data.studies.length > 1) {
    const sel = $('study-select');
    sel.style.display = 'inline-block';
    sel.innerHTML = data.studies.map(s => '<option value="' + MLStackBridge.esc(s.id) + '">' + MLStackBridge.esc(s.title || s.id) + '</option>').join('');
    if (currentStudyId) sel.value = currentStudyId;
  }
  if (study && study.id) currentStudyId = study.id;

  const titleText = study ? (study.title || study.id) : 'MLStack Project';
  $('title').textContent = titleText;

  const stateSummary = data.state_summary || null;
  const studyStatus = (stateSummary && stateSummary.study_status) || (study && study.status) || 'active';
  const studyMode = (stateSummary && stateSummary.study_mode) || (study && study.mode) || 'interactive';
  const badge = $('mode-badge');
  badge.textContent = studyMode + ' · ' + studyStatus;
  badge.className = 'badge ' + MLStackBridge.statusTone(studyStatus);

  const runs = Array.isArray(data.recent_runs) ? data.recent_runs : [];
  const activeCount = runs.filter(r => r.status === 'active').length;
  const completedCount = runs.filter(r => r.status === 'completed').length;
  const proposedCount = runs.filter(r => r.status === 'proposed').length;
  const budget = data.budget_usage || null;
  const slots = data.slot_pool || null;

  const kpis = [];
  kpis.push({
    label: 'Runs',
    val: String(data.total_runs != null ? data.total_runs : runs.length),
    sub: activeCount + ' active · ' + proposedCount + ' proposed · ' + completedCount + ' done',
  });
  if (stateSummary) {
    kpis.push({
      label: 'Auto Controller',
      val: stateSummary.controller_loop_active ? 'Running' : (stateSummary.controller_daemon_running ? 'Idle' : 'Offline'),
      sub: stateSummary.controller_daemon_running ? 'mlstackd reachable' : 'No live daemon',
    });
  }
  if (budget && budget.max_runs) {
    const pct = Math.min(100, Math.round(((budget.runs_used || 0) / budget.max_runs) * 100));
    kpis.push({
      label: 'Run Budget',
      val: (budget.runs_used || 0) + ' / ' + budget.max_runs,
      sub: pct + '% used',
      bar: pct,
    });
  }
  if (slots && typeof slots.max_slots === 'number') {
    kpis.push({
      label: 'GPU / Exec Slots',
      val: (slots.occupied_slots || 0) + ' / ' + slots.max_slots,
      sub: (slots.available_slots != null ? slots.available_slots : 0) + ' free',
    });
  }
  if (study && study.protocol_epoch) {
    kpis.push({ label: 'Protocol Epoch', val: 'v' + study.protocol_epoch, sub: study.id });
  }

  $('kpis').innerHTML = kpis.map(k =>
    '<div class="kpi"><div class="kpi-label">' + MLStackBridge.esc(k.label) + '</div>'
    + '<div class="kpi-val">' + MLStackBridge.esc(k.val) + '</div>'
    + '<div class="kpi-sub">' + MLStackBridge.esc(k.sub || '') + '</div>'
    + (k.bar != null ? '<div class="bar-track"><div class="bar-fill" style="width:' + k.bar + '%"></div></div>' : '')
    + '</div>'
  ).join('');

  $('runs-sub').textContent = runs.length + ' shown';
  if (runs.length === 0) {
    $('runs-body').innerHTML = '<div class="muted">No runs recorded yet. Propose a run to begin.</div>';
  } else {
    $('runs-body').innerHTML = '<table class="runs-table"><thead><tr><th>Run</th><th>Status</th><th>Metric</th><th>Value</th><th>Ingestion</th></tr></thead><tbody>'
      + runs.slice(0, 12).map(r => {
        const val = r.final_metric && typeof r.final_metric.value === 'number' ? MLStackBridge.fmtNum(r.final_metric.value, 4) : '—';
        return '<tr><td><div><strong>' + MLStackBridge.esc(r.name) + '</strong></div><div class="mono muted">' + MLStackBridge.esc(r.id) + '</div></td>'
          + '<td><span class="badge ' + MLStackBridge.statusTone(r.status) + '">' + MLStackBridge.esc(r.status) + '</span></td>'
          + '<td class="mono">' + MLStackBridge.esc(r.metric || '—') + '</td>'
          + '<td class="num">' + val + '</td>'
          + '<td class="muted">' + MLStackBridge.esc(r.ingestion || '—') + '</td></tr>';
      }).join('')
      + '</tbody></table>';
  }

  MLStackBridge.reportHeight();
  void loadMetrics(runs);
}

async function loadMetrics(runs) {
  const candidates = (runs || [])
    .filter(r => r.status === 'completed' || r.status === 'active' || r.status === 'failed')
    .slice(0, 6)
    .map(r => r.id);
  if (candidates.length === 0) {
    $('chart-card').style.display = 'none';
    return;
  }
  try {
    const args = { run_ids: candidates, max_points: 120 };
    if (projectRoot) args.project_root = projectRoot;
    if (selectedMetric) args.metric = selectedMetric;
    const res = await MLStackBridge.callTool('mlstack_run_metrics', args);
    const series = (res && res.series) || [];
    latestSeries = series;
    const allMetrics = [...new Set(series.flatMap(s => s.available_metrics || []))].sort();
    const sel = $('metric-select');
    if (allMetrics.length > 1) {
      sel.style.display = 'inline-block';
      sel.innerHTML = allMetrics.map(m => '<option value="' + MLStackBridge.esc(m) + '">' + MLStackBridge.esc(m) + '</option>').join('');
      sel.value = selectedMetric || (series[0] && series[0].metric) || allMetrics[0];
    }
    renderSvgChart(series);
    MLStackBridge.reportHeight();
  } catch (err) {
    const msg = String((err && err.message) || err || '');
    if (/stopped|unavailable/i.test(msg)) {
      showNotice('Session stopped — displaying captured study snapshot.', false);
    }
  }
}

async function refresh() {
  const btn = $('refresh-btn');
  btn.disabled = true;
  btn.textContent = 'Refreshing…';
  showNotice('', false);
  try {
    const args = {};
    if (projectRoot) args.project_root = projectRoot;
    let res;
    if (currentStudyId) {
      args.study_id = currentStudyId;
      res = await MLStackBridge.callTool('mlstack_study_show', args);
    } else {
      res = await MLStackBridge.callTool('mlstack_status', args);
    }
    renderData(res);
  } catch (err) {
    showNotice('Refresh unavailable: ' + ((err && err.message) || String(err)), true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh';
  }
}

$('refresh-btn').addEventListener('click', () => void refresh());
$('study-select').addEventListener('change', (e) => {
  currentStudyId = e.target.value || null;
  selectedMetric = null;
  void refresh();
});
$('metric-select').addEventListener('change', (e) => {
  selectedMetric = e.target.value || null;
  if (latestData && Array.isArray(latestData.recent_runs)) void loadMetrics(latestData.recent_runs);
});

MLStackBridge.onToolInput((args) => {
  if (args && args.project_root) projectRoot = args.project_root;
  if (args && args.study_id) currentStudyId = args.study_id;
});
MLStackBridge.onToolResult((payload) => {
  if (payload) renderData(payload);
});
`,
  });
}
