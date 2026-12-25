import { renderMcpAppDocument } from './bridge.js';

export const STUDY_DASHBOARD_URI = 'ui://mlstack/study-dashboard';

export function renderStudyDashboardHtml(): string {
  return renderMcpAppDocument({
    title: 'MLStack Study Dashboard',
    appName: 'mlstack-study-dashboard',
    styles: `
.chart-wrap { width: 100%; overflow-x: auto; }
.legend { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 6px; font-size: 11px; color: var(--muted); font-family: var(--mono); }
.legend-item { display: inline-flex; align-items: center; gap: 5px; }
.swatch { width: 8px; height: 2px; border-radius: 1px; display: inline-block; }
.runs-table td.num { font-variant-numeric: tabular-nums; font-family: var(--mono); }
.primary-strip {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.operations summary { cursor: pointer; font-weight: 600; font-size: 12px; color: var(--text-secondary); }
.operations ul { margin: 6px 0 0; padding-left: 18px; font-size: 11.5px; color: var(--text-secondary); }
`,
    bodyHtml: `
<div class="hdr">
  <div class="hdr-title">
    <span id="title">MLStack Study Dashboard</span>
    <span id="mode-badge" class="badge accent">waiting</span>
  </div>
  <div class="hdr-actions">
    <select id="study-select" style="display:none" aria-label="Select study"></select>
    <button id="refresh-btn" class="btn" type="button">Refresh</button>
    <button id="expand-btn" class="btn btn-icon" type="button" aria-label="Toggle fullscreen">⤢</button>
  </div>
</div>
<div id="notice" class="notice" style="display:none"></div>
<div id="primary-result" class="card" style="display:none">
  <div id="primary-label" class="kpi-label"></div>
  <div class="primary-strip">
    <div id="primary-value" class="kpi-val"></div>
    <div id="primary-context" class="kpi-sub"></div>
  </div>
</div>
<div id="runs-card" class="card">
  <div class="hdr" style="margin-bottom:6px">
    <span class="sec-title">Recent Runs</span>
    <span id="runs-sub" class="muted mono" style="font-size:11px"></span>
  </div>
  <div id="run-counts" class="muted mono" style="font-size:11px;margin-bottom:6px"></div>
  <div id="runs-body" class="muted">Waiting for study snapshot...</div>
</div>
<div id="chart-card" class="card" style="display:none">
  <div class="hdr" style="margin-bottom:6px">
    <span class="sec-title">Live Metric Curves</span>
    <div class="hdr-actions">
      <span id="chart-sub" class="muted mono" style="font-size:11px"></span>
      <select id="metric-select" style="display:none" aria-label="Select metric"></select>
    </div>
  </div>
  <div id="chart" class="chart-wrap"></div>
  <div id="legend" class="legend"></div>
</div>
<details id="operations" class="card operations" style="display:none">
  <summary id="operations-title">Study operations</summary>
  <ul id="operations-items"></ul>
</details>
`,
    scriptBody: `
const PALETTE = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)', 'var(--series-5)', 'var(--series-6)'];
const formatMetric = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 });
const formatDelta = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5, signDisplay: 'exceptZero' });
const MAX_VISIBLE_RUNS = 12;
let projectRoot = null;
let currentStudyId = null;
let runsLimit = null;
let runsOffset = null;
let selectedMetric = null;
let latestData = null;
let knownStudies = [];
let refreshReqSeq = 0;
let metricsReqSeq = 0;

const $ = (id) => document.getElementById(id);

function showNotice(msg, isErr) {
  const el = $('notice');
  if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
  el.style.display = 'block';
  el.className = isErr ? 'notice err' : 'notice';
  el.textContent = msg;
}

function runEvidenceChecks(r) {
  const hasMetric = Boolean(r.final_metric && typeof r.final_metric.value === 'number');
  const doneState = r.status === 'completed' ? 'pass' : (r.status === 'failed' ? 'fail' : (r.status === 'active' ? 'warn' : ''));
  const ingState = r.ingestion === 'complete' ? 'pass' : (r.ingestion === 'failed' ? 'fail' : (r.ingestion ? 'warn' : ''));
  const cleanState = r.status === 'completed' && r.ingestion === 'complete' ? 'pass' : (r.status === 'failed' ? 'fail' : '');
  return [
    { label: 'Status', state: doneState || 'pending' },
    { label: 'Metric', state: hasMetric ? 'pass' : '' },
    { label: 'Ingestion', state: ingState },
    { label: 'Verified', state: cleanState },
  ];
}

function renderSvgChart(seriesList, canSwitchMetric) {
  const valid = (seriesList || []).filter(s => Array.isArray(s.points) && s.points.length > 0);
  if (valid.length === 0) {
    $('chart-card').style.display = canSwitchMetric ? 'block' : 'none';
    $('chart-sub').textContent = '';
    $('chart').innerHTML = canSwitchMetric ? '<div class="muted">No samples for this metric. Select another metric to plot.</div>' : '';
    $('legend').innerHTML = '';
    return;
  }
  $('chart-card').style.display = 'block';
  const W = 560, H = 184, PL = 12, PR = 58, PT = 12, PB = 24;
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
    grid += '<line x1="' + PL + '" y1="' + y + '" x2="' + (W - PR) + '" y2="' + y + '" stroke="var(--grid)" />';
    grid += '<text x="' + (W - PR + 6) + '" y="' + (Number(y) + 3) + '" text-anchor="start">' + MLStackBridge.fmtNum(val, 3) + '</text>';
  }
  grid += '<text x="' + PL + '" y="' + (H - 6) + '">step ' + Math.round(minX) + '</text>';
  grid += '<text x="' + (W - PR) + '" y="' + (H - 6) + '" text-anchor="end">step ' + Math.round(maxX) + '</text>';

  let paths = '';
  let legend = '';
  valid.forEach((s, idx) => {
    const color = PALETTE[idx % PALETTE.length];
    const pts = s.points.map(p => sx(p.step).toFixed(1) + ',' + sy(p.value).toFixed(1)).join(' ');
    paths += '<polyline fill="none" stroke="' + color + '" stroke-width="1.8" points="' + pts + '" />';
    const last = s.points[s.points.length - 1];
    paths += '<circle cx="' + sx(last.step).toFixed(1) + '" cy="' + sy(last.value).toFixed(1) + '" r="3" fill="' + color + '" />';
    legend += '<span class="legend-item"><span class="swatch" style="background:' + color + '"></span>'
      + MLStackBridge.esc(s.name || s.run_id) + ' ' + MLStackBridge.fmtNum(last.value, 4) + '</span>';
  });

  $('chart-sub').textContent = (valid[0].metric || '') + ' · ' + valid.length + ' run(s)';
  $('chart').innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block">' + grid + paths + '</svg>';
  $('legend').innerHTML = legend;
}

function wireRunInspectLinks() {
  const body = $('runs-body');
  if (!body || typeof body.querySelectorAll !== 'function') return;
  body.querySelectorAll('button[data-run-id]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-run-id');
      if (id) void MLStackBridge.inspectRun(id, { projectRoot, studyId: currentStudyId });
    });
  });
}

function renderData(data) {
  latestData = data;
  if (!data || typeof data !== 'object') return;
  if (data.project_root) projectRoot = data.project_root;
  if (typeof data.runs_limit === 'number') runsLimit = data.runs_limit;
  if (typeof data.runs_offset === 'number') runsOffset = data.runs_offset;

  if (data.initialized === false) {
    MLStackBridge.closeDrawer();
    $('title').textContent = 'MLStack (Uninitialized)';
    $('mode-badge').textContent = 'uninitialized';
    $('mode-badge').className = 'badge warn';
    showNotice(data.hint || 'Project is not initialized yet. Run mlctl init.', false);
    $('primary-result').style.display = 'none';
    $('operations').style.display = 'none';
    $('runs-sub').textContent = '';
    $('run-counts').textContent = '';
    $('runs-body').innerHTML = '<div class="muted">No ledger initialized yet.</div>';
    $('chart-card').style.display = 'none';
    MLStackBridge.reportHeight();
    return;
  }

  const isStudyScoped = Boolean(data.study)
    || (data.scope === 'study' && Array.isArray(data.studies) && data.studies.length === 1);
  const study = data.study || (isStudyScoped && Array.isArray(data.studies) ? data.studies[0] : null);
  if (Array.isArray(data.studies)) {
    knownStudies = data.studies;
  }
  const sel = $('study-select');
  if (knownStudies.length > 1 || (!isStudyScoped && knownStudies.length === 1)) {
    sel.style.display = 'inline-block';
    sel.innerHTML = '<option value="">All studies (Project Overview)</option>'
      + knownStudies.map(s => '<option value="' + MLStackBridge.esc(s.id) + '">' + MLStackBridge.esc(s.title || s.id) + '</option>').join('');
    sel.value = isStudyScoped && study && study.id ? study.id : '';
  } else {
    sel.style.display = 'none';
  }
  currentStudyId = isStudyScoped && study && study.id ? study.id : null;
  if (currentStudyId) {
    void MLStackBridge.updateModelContext({ view: 'study-dashboard', study_id: currentStudyId });
  }

  const stateSummary = data.state_summary || null;
  const badge = $('mode-badge');
  if (isStudyScoped && study) {
    $('title').textContent = study.title || study.id;
    const studyStatus = (stateSummary && stateSummary.study_status) || study.status || 'active';
    const studyMode = (stateSummary && stateSummary.study_mode) || study.mode || 'interactive';
    badge.textContent = studyMode + ' · ' + studyStatus;
    badge.className = 'badge ' + MLStackBridge.statusTone(studyStatus);
  } else {
    const projName = data.project && data.project.name ? data.project.name : 'MLStack';
    $('title').textContent = projName + ' · Project Overview';
    const studyCount = Array.isArray(data.studies) ? data.studies.length : knownStudies.length;
    badge.textContent = 'project overview · ' + studyCount + (studyCount === 1 ? ' study' : ' studies');
    badge.className = 'badge accent';
  }

  const runs = Array.isArray(data.recent_runs) ? data.recent_runs : [];
  const totalRuns = typeof data.total_runs === 'number'
    ? data.total_runs
    : (typeof data.runs_count === 'number' ? data.runs_count : runs.length);
  const sc = data.run_status_counts && typeof data.run_status_counts === 'object' ? data.run_status_counts : null;
  const activeCount = sc && typeof sc.active === 'number'
    ? sc.active
    : (Array.isArray(data.active_runs) ? data.active_runs.length : runs.filter(r => r.status === 'active').length);
  const completedCount = sc && typeof sc.completed === 'number'
    ? sc.completed
    : runs.filter(r => r.status === 'completed').length;
  const proposedCount = sc && typeof sc.proposed === 'number'
    ? sc.proposed
    : runs.filter(r => r.status === 'proposed').length;
  $('run-counts').textContent = activeCount + ' active · ' + proposedCount + ' proposed · ' + completedCount + ' done';

  const primary = data.primary_result;
  $('primary-result').style.display = primary ? 'block' : 'none';
  if (primary) {
    const delta = primary.delta_vs_baseline;
    $('primary-label').textContent = 'Primary metric · ' + primary.metric;
    $('primary-value').textContent = formatMetric.format(primary.value);
    $('primary-context').textContent = 'Latest completed result · ' + primary.run_name +
      (Number.isFinite(delta) ? ' · ' + formatDelta.format(delta) + ' vs baseline' : '');
  }

  const studyMode = (stateSummary && stateSummary.study_mode) || study?.mode;
  const slots = data.slot_pool;
  const operations = [];
  if (slots?.active_job_ids?.length > 0 || stateSummary?.controller_loop_active) {
    if (slots) operations.push(String(slots.mode || 'cpu').toUpperCase() + ' capacity: ' + slots.free_slots + ' of ' +
      slots.effective_max_concurrent_runs + ' slots free');
    if (stateSummary?.controller_loop_active) operations.push('Auto Mode is running');
    const budget = data.budget_usage;
    if (studyMode === 'autonomous' && budget?.max_runs) {
      operations.push('Run budget: ' + budget.runs_used + ' of ' + budget.max_runs + ' used');
    }
  }
  const blockers = study && studyMode === 'autonomous' ?
    (data.readiness?.checks || []).filter(check => check.status === 'fail') : [];
  for (const blocker of blockers) operations.push(blocker.label + ': ' + blocker.message);
  $('operations').style.display = operations.length > 0 ? 'block' : 'none';
  $('operations-title').textContent = blockers.length ?
    'Study operations · ' + blockers.length + (blockers.length === 1 ? ' setup blocker' : ' setup blockers') :
    'Study operations';
  $('operations-items').innerHTML = operations.map(item => '<li>' + MLStackBridge.esc(item) + '</li>').join('');

  const visibleRuns = runs.slice(0, MAX_VISIBLE_RUNS);
  $('runs-sub').textContent = visibleRuns.length === totalRuns
    ? (visibleRuns.length + (visibleRuns.length === 1 ? ' run' : ' runs'))
    : (visibleRuns.length + ' of ' + totalRuns + ' runs');
  if (visibleRuns.length === 0) {
    $('runs-body').innerHTML = '<div class="muted">No runs recorded yet. Propose a run to begin.</div>';
  } else {
    $('runs-body').innerHTML = '<table class="runs-table"><thead><tr><th>Run</th><th>Status</th><th>Metric</th><th>Value</th><th>Evidence</th></tr></thead><tbody>'
      + visibleRuns.map(r => {
        const val = r.final_metric && typeof r.final_metric.value === 'number' ? MLStackBridge.fmtNum(r.final_metric.value, 4) : '—';
        return '<tr><td><button class="run-link" type="button" data-run-id="' + MLStackBridge.esc(r.id) + '">'
          + '<div class="run-link-name"><strong>' + MLStackBridge.esc(r.name) + '</strong></div>'
          + '<div class="mono muted">' + MLStackBridge.esc(r.id) + '</div></button></td>'
          + '<td>' + MLStackBridge.statusHtml(r.status, r.status) + '</td>'
          + '<td class="mono">' + MLStackBridge.esc(r.metric || '—') + '</td>'
          + '<td class="num">' + val + '</td>'
          + '<td>' + MLStackBridge.ticksHtml(runEvidenceChecks(r)) + ' <span class="mono muted" style="margin-left:4px">' + MLStackBridge.esc(r.ingestion || '—') + '</span></td></tr>';
      }).join('')
      + '</tbody></table>';
    wireRunInspectLinks();
  }

  MLStackBridge.reportHeight();
  void loadMetrics(runs);
}

async function loadMetrics(runs) {
  const mSeq = ++metricsReqSeq;
  const targetStudyId = currentStudyId;
  const targetMetric = selectedMetric;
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
    if (targetMetric) args.metric = targetMetric;
    const res = await MLStackBridge.callTool('mlstack_run_metrics', args);
    if (mSeq !== metricsReqSeq || targetStudyId !== currentStudyId || targetMetric !== selectedMetric) return;
    const series = (res && res.series) || [];
    const allMetrics = [...new Set(series.flatMap(s => s.available_metrics || []))].sort();
    const displayedMetric = targetMetric || series[0]?.metric || allMetrics[0];
    const options = displayedMetric && allMetrics.length > 0 && !allMetrics.includes(displayedMetric)
      ? [displayedMetric, ...allMetrics] : allMetrics;
    const canSwitchMetric = options.length > 1;
    const sel = $('metric-select');
    sel.style.display = canSwitchMetric ? 'inline-block' : 'none';
    sel.innerHTML = canSwitchMetric
      ? options.map(m => '<option value="' + MLStackBridge.esc(m) + '">' + MLStackBridge.esc(m) + '</option>').join('') : '';
    if (canSwitchMetric) sel.value = displayedMetric;
    renderSvgChart(series, canSwitchMetric);
    MLStackBridge.reportHeight();
  } catch (err) {
    if (mSeq !== metricsReqSeq || targetStudyId !== currentStudyId || targetMetric !== selectedMetric) return;
    const msg = String((err && err.message) || err || '');
    if (/stopped|unavailable/i.test(msg)) {
      showNotice('Session stopped — displaying captured study snapshot.', false);
    }
  }
}

async function refresh() {
  const targetStudyId = currentStudyId;
  const reqSeq = ++refreshReqSeq;
  const btn = $('refresh-btn');
  btn.disabled = true;
  btn.textContent = 'Refreshing…';
  showNotice('', false);
  try {
    const args = {};
    if (projectRoot) args.project_root = projectRoot;
    let res;
    if (targetStudyId) {
      args.study_id = targetStudyId;
      if (typeof runsLimit === 'number') args.runs_limit = runsLimit;
      if (typeof runsOffset === 'number') args.runs_offset = runsOffset;
      res = await MLStackBridge.callTool('mlstack_study_show', args);
    } else {
      res = await MLStackBridge.callTool('mlstack_status', args);
    }
    if (reqSeq !== refreshReqSeq || targetStudyId !== currentStudyId) return;
    renderData(res);
  } catch (err) {
    if (reqSeq !== refreshReqSeq || targetStudyId !== currentStudyId) return;
    showNotice('Refresh unavailable: ' + ((err && err.message) || String(err)), true);
  } finally {
    if (reqSeq === refreshReqSeq) {
      btn.disabled = false;
      btn.textContent = 'Refresh';
    }
  }
}

$('refresh-btn').addEventListener('click', () => void refresh());
MLStackBridge.bindExpandButton('expand-btn');
$('study-select').addEventListener('change', (e) => {
  MLStackBridge.closeDrawer();
  currentStudyId = e.target.value || null;
  runsOffset = 0;
  selectedMetric = null;
  metricsReqSeq += 1;
  void refresh();
});
$('metric-select').addEventListener('change', (e) => {
  selectedMetric = e.target.value || null;
  if (latestData && Array.isArray(latestData.recent_runs)) void loadMetrics(latestData.recent_runs);
});

MLStackBridge.onToolInput((args) => {
  if (args && args.project_root) projectRoot = args.project_root;
  currentStudyId = args && args.study_id ? args.study_id : null;
  runsLimit = args && typeof args.runs_limit === 'number' ? args.runs_limit : null;
  runsOffset = args && typeof args.runs_offset === 'number' ? args.runs_offset : null;
});
MLStackBridge.onToolResult((payload) => {
  if (payload) {
    refreshReqSeq += 1;
    const btn = $('refresh-btn');
    if (btn) { btn.disabled = false; btn.textContent = 'Refresh'; }
    renderData(payload);
  }
});
`,
  });
}
