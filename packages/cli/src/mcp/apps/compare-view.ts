import { renderMcpAppDocument } from './bridge.js';

export const COMPARE_VIEW_URI = 'ui://mlstack/compare-view';

export function renderCompareViewHtml(): string {
  return renderMcpAppDocument({
    title: 'MLStack Statistical Comparison',
    appName: 'mlstack-compare-view',
    styles: `
.warn-list { margin: 4px 0 0; padding-left: 18px; font-size: 12px; color: var(--warn); }
.ci-wrap { padding: 4px 0; }
`,
    bodyHtml: `
<div class="hdr">
  <div class="hdr-title">
    <span id="title">Statistical Comparison</span>
    <span id="compat-badge" class="badge accent">pending</span>
    <span id="tier-badge" class="badge" style="display:none"></span>
  </div>
  <div class="hdr-actions">
    <button id="ask-compare-btn" class="btn" type="button" style="display:none">Ask agent to review</button>
    <button id="refresh-btn" class="btn" type="button">Refresh</button>
    <button id="expand-btn" class="btn btn-icon" type="button" aria-label="Toggle fullscreen">⤢</button>
  </div>
</div>
<div id="notice" class="notice" style="display:none"></div>
<div id="kpis" class="grid"></div>
<div id="ci-card" class="card" style="display:none">
  <div class="hdr" style="margin-bottom:4px">
    <span class="sec-title">Effect Size &amp; 95% Bootstrap CI</span>
    <span id="ci-sub" class="muted mono" style="font-size:11px"></span>
  </div>
  <div id="ci-plot" class="ci-wrap"></div>
</div>
<div id="warn-card" class="card" style="display:none">
  <div class="sec-title">Comparability Notes</div>
  <ul id="warn-list" class="warn-list"></ul>
</div>
<div class="card">
  <div class="sec-title" style="margin-bottom:6px">Matched Replicates</div>
  <div id="runs-table" class="muted">Waiting for comparison result...</div>
</div>
`,
    scriptBody: `
let lastArgs = null;
let projectRoot = null;
let lastCompareIds = { studyId: null, baselineIds: [], candidateIds: [], aggregation: null };
const $ = (id) => document.getElementById(id);

function showNotice(msg, isErr) {
  const el = $('notice');
  if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
  el.style.display = 'block';
  el.className = isErr ? 'notice err' : 'notice';
  el.textContent = msg;
}

function renderCiPlot(data) {
  const ci = data.bootstrap_ci;
  const delta = data.delta;
  if (!ci && typeof delta !== 'number') {
    $('ci-card').style.display = 'none';
    return;
  }
  $('ci-card').style.display = 'block';
  if (!ci) {
    $('ci-sub').textContent = data.ci_omitted_reason || 'CI omitted';
    $('ci-plot').innerHTML = '<div class="muted">' + MLStackBridge.esc(data.ci_omitted_reason || 'Insufficient replicates for 95% CI (point delta: ' + MLStackBridge.fmtNum(delta, 4) + ')') + '</div>';
    return;
  }
  $('ci-sub').textContent = '[' + MLStackBridge.fmtNum(ci.lower, 4) + ', ' + MLStackBridge.fmtNum(ci.upper, 4) + ']';
  $('ci-plot').innerHTML = MLStackBridge.forestPlotSvg({ ci, delta, direction: data.direction });
}

function wireReplicateLinks() {
  const tbl = $('runs-table');
  if (!tbl || typeof tbl.querySelectorAll !== 'function') return;
  tbl.querySelectorAll('button[data-run-id]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-run-id');
      if (id) void MLStackBridge.inspectRun(id, { projectRoot });
    });
  });
}

function renderData(data) {
  if (!data || typeof data !== 'object') return;
  if (data.project_root) projectRoot = data.project_root;
  $('title').textContent = 'Comparison · ' + (data.metric || 'metric') + ' (' + (data.direction || '') + ')';
  const cb = $('compat-badge');
  cb.textContent = MLStackBridge.glyph(data.compatibility) + ' ' + (data.compatibility || 'unknown');
  cb.className = 'badge ' + MLStackBridge.statusTone(data.compatibility === 'comparable' ? 'ok' : (data.compatibility === 'incompatible' ? 'err' : 'warn'));
  if (data.comparability_tier) {
    const tb = $('tier-badge');
    tb.style.display = 'inline-flex';
    tb.textContent = data.comparability_tier;
    tb.className = 'badge ' + (data.comparability_tier === 'strict_matched' ? 'accent' : 'warn');
  }

  const deltaText = typeof data.delta === 'number'
    ? (data.delta >= 0 ? '+' : '') + MLStackBridge.fmtNum(data.delta, 4)
    : '—';
  const probText = typeof data.probability_of_improvement === 'number'
    ? (data.probability_of_improvement * 100).toFixed(1) + '%'
    : '—';
  const pvalText = typeof data.paired_permutation_p_value === 'number'
    ? MLStackBridge.fmtNum(data.paired_permutation_p_value, 4)
    : '—';

  const kpis = [
    { label: 'Baseline Mean', val: MLStackBridge.fmtNum(data.baseline_mean, 4), sub: 'n=' + (data.n_baseline ?? 0) },
    { label: 'Candidate Mean', val: MLStackBridge.fmtNum(data.candidate_mean, 4), sub: 'n=' + (data.n_candidate ?? 0) },
    { label: 'Delta', val: deltaText, sub: data.paired ? 'paired' : 'unpaired' },
    { label: 'P(Improve)', val: probText, sub: 'exact p=' + pvalText },
  ];
  $('kpis').innerHTML = kpis.map(k =>
    '<div class="kpi"><div class="kpi-label">' + MLStackBridge.esc(k.label) + '</div>'
    + '<div class="kpi-val">' + MLStackBridge.esc(k.val) + '</div>'
    + '<div class="kpi-sub">' + MLStackBridge.esc(k.sub) + '</div></div>'
  ).join('');

  renderCiPlot(data);

  const notes = [...(data.reasons || []), ...(data.warnings || [])];
  if (notes.length > 0) {
    $('warn-card').style.display = 'block';
    $('warn-list').innerHTML = notes.map(w => '<li>' + MLStackBridge.esc(w) + '</li>').join('');
  } else {
    $('warn-card').style.display = 'none';
  }

  const baseVals = Array.isArray(data.baseline_values) ? data.baseline_values : [];
  const candVals = Array.isArray(data.candidate_values) ? data.candidate_values : [];
  lastCompareIds = {
    studyId: (lastArgs && lastArgs.study_id) || null,
    baselineIds: (lastArgs && Array.isArray(lastArgs.baseline_run_ids) && lastArgs.baseline_run_ids.length > 0)
      ? lastArgs.baseline_run_ids
      : baseVals.map(v => v && (v.run_id || v.id)).filter(Boolean),
    candidateIds: (lastArgs && Array.isArray(lastArgs.candidate_run_ids) && lastArgs.candidate_run_ids.length > 0)
      ? lastArgs.candidate_run_ids
      : candVals.map(v => v && (v.run_id || v.id)).filter(Boolean),
    aggregation: data.aggregation_point || (lastArgs && lastArgs.aggregation) || null,
  };
  const askCmpBtn = $('ask-compare-btn');
  if (askCmpBtn) {
    askCmpBtn.style.display = (lastCompareIds.baselineIds.length > 0 && lastCompareIds.candidateIds.length > 0) ? 'inline-block' : 'none';
  }
  void MLStackBridge.updateModelContext({
    view: 'compare-view',
    study_id: lastCompareIds.studyId,
    run_id: lastCompareIds.candidateIds[0] || null,
    metric: data.metric || null,
  });
  const rows = Math.max(baseVals.length, candVals.length);
  if (rows === 0) {
    $('runs-table').innerHTML = '<div class="muted">No numeric replicate values recorded.</div>';
  } else {
    const runBtn = (entry) => {
      const id = entry && (entry.run_id || entry.id);
      if (!id) return '—';
      const label = (entry && entry.name) ? entry.name : id;
      const seedTag = (entry && typeof entry.seed === 'number') ? (' (s' + entry.seed + ')') : '';
      return '<button class="run-link mono" type="button" data-run-id="' + MLStackBridge.esc(id) + '" title="' + MLStackBridge.esc(id) + '"><span class="run-link-name">' + MLStackBridge.esc(label + seedTag) + '</span></button>';
    };
    const isPaired = data.paired === true;
    let html = '<table><thead><tr><th>' + (isPaired ? 'Seed' : '#') + '</th><th>Baseline Run</th><th>Base Val</th><th>Candidate Run</th><th>Cand Val</th><th>' + (isPaired ? 'Paired Delta' : 'Delta (unpaired)') + '</th></tr></thead><tbody>';
    for (let i = 0; i < rows; i++) {
      const b = baseVals[i], c = candVals[i];
      const seedsMatch = isPaired && b && c && (b.seed === c.seed || (b.seed == null && c.seed == null));
      const d = seedsMatch && typeof b.value === 'number' && typeof c.value === 'number' ? c.value - b.value : null;
      const keyLabel = isPaired && b && typeof b.seed === 'number' ? String(b.seed) : String(i + 1);
      html += '<tr><td class="num">' + MLStackBridge.esc(keyLabel) + '</td>'
        + '<td>' + runBtn(b) + '</td>'
        + '<td class="num">' + MLStackBridge.fmtNum(b && b.value, 4) + '</td>'
        + '<td>' + runBtn(c) + '</td>'
        + '<td class="num">' + MLStackBridge.fmtNum(c && c.value, 4) + '</td>'
        + '<td class="num">' + (d != null ? (d >= 0 ? '+' : '') + MLStackBridge.fmtNum(d, 4) : '—') + '</td></tr>';
    }
    html += '</tbody></table>';
    $('runs-table').innerHTML = html;
    wireReplicateLinks();
  }
  MLStackBridge.reportHeight();
}

async function refresh() {
  if (!lastArgs) return;
  const btn = $('refresh-btn');
  btn.disabled = true; btn.textContent = 'Refreshing…';
  showNotice('', false);
  try {
    const res = await MLStackBridge.callTool('mlstack_compare', lastArgs);
    renderData(res);
  } catch (err) {
    showNotice('Refresh unavailable: ' + ((err && err.message) || String(err)), true);
  } finally {
    btn.disabled = false; btn.textContent = 'Refresh';
  }
}

$('refresh-btn').addEventListener('click', () => void refresh());
if ($('ask-compare-btn')) {
  $('ask-compare-btn').addEventListener('click', async () => {
    const res = await MLStackBridge.sendTemplatedMessage('explain_comparison', {
      study_id: lastCompareIds.studyId,
      baseline_run_ids: lastCompareIds.baselineIds,
      candidate_run_ids: lastCompareIds.candidateIds,
      aggregation: lastCompareIds.aggregation,
    }, $('ask-compare-btn'));
    if (!res.sent && !res.copied && res.text) {
      showNotice('Prompt: ' + res.text, false);
    }
  });
}
MLStackBridge.bindExpandButton('expand-btn');
MLStackBridge.onToolInput((args) => {
  if (args) {
    lastArgs = args;
    if (args.project_root) projectRoot = args.project_root;
  }
});
MLStackBridge.onToolResult((payload) => { if (payload) renderData(payload); });
`,
  });
}
