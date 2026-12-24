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
    <button id="refresh-btn" class="btn" type="button">Refresh</button>
  </div>
</div>
<div id="notice" class="notice" style="display:none"></div>
<div id="kpis" class="grid"></div>
<div id="ci-card" class="card" style="display:none">
  <div class="hdr" style="margin-bottom:4px">
    <span style="font-weight:600;font-size:12.5px">Effect Size &amp; 95% Bootstrap CI</span>
    <span id="ci-sub" class="muted" style="font-size:11px"></span>
  </div>
  <div id="ci-plot" class="ci-wrap"></div>
</div>
<div id="warn-card" class="card" style="display:none">
  <div style="font-weight:600;font-size:12px">Comparability Notes</div>
  <ul id="warn-list" class="warn-list"></ul>
</div>
<div class="card">
  <div style="font-weight:600;font-size:12.5px;margin-bottom:6px">Matched Replicates</div>
  <div id="runs-table" class="muted">Waiting for comparison result...</div>
</div>
`,
    scriptBody: `
let lastArgs = null;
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
  const lo = ci.lower, hi = ci.upper, pt = typeof delta === 'number' ? delta : (lo + hi) / 2;
  $('ci-sub').textContent = '[' + MLStackBridge.fmtNum(lo, 4) + ', ' + MLStackBridge.fmtNum(hi, 4) + ']';
  const minV = Math.min(0, lo, pt);
  const maxV = Math.max(0, hi, pt);
  const span = Math.max(1e-6, maxV - minV);
  const pad = span * 0.15;
  const domMin = minV - pad, domMax = maxV + pad;
  const W = 520, H = 68, PL = 28, PR = 28;
  const sx = (v) => PL + ((v - domMin) / (domMax - domMin)) * (W - PL - PR);
  const xZero = sx(0).toFixed(1), xLo = sx(lo).toFixed(1), xHi = sx(hi).toFixed(1), xPt = sx(pt).toFixed(1);
  const improved = data.direction === 'minimize' ? pt < 0 : pt > 0;
  const col = improved ? 'var(--ok)' : 'var(--err)';
  $('ci-plot').innerHTML =
    '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block">'
    + '<line x1="' + PL + '" y1="30" x2="' + (W - PR) + '" y2="30" stroke="var(--border)" stroke-width="1.5" />'
    + '<line x1="' + xZero + '" y1="10" x2="' + xZero + '" y2="48" stroke="var(--muted)" stroke-dasharray="3,3" stroke-width="1.2" />'
    + '<text x="' + xZero + '" y="62" text-anchor="middle">0</text>'
    + '<line x1="' + xLo + '" y1="30" x2="' + xHi + '" y2="30" stroke="' + col + '" stroke-width="5" stroke-linecap="round" />'
    + '<circle cx="' + xPt + '" cy="30" r="5.5" fill="' + col + '" stroke="var(--bg)" stroke-width="1.5" />'
    + '<text x="' + xLo + '" y="16" text-anchor="middle">' + MLStackBridge.fmtNum(lo, 3) + '</text>'
    + '<text x="' + xHi + '" y="16" text-anchor="middle">' + MLStackBridge.fmtNum(hi, 3) + '</text>'
    + '</svg>';
}

function renderData(data) {
  if (!data || typeof data !== 'object') return;
  $('title').textContent = 'Comparison · ' + (data.metric || 'metric') + ' (' + (data.direction || '') + ')';
  const cb = $('compat-badge');
  cb.textContent = data.compatibility || 'unknown';
  cb.className = 'badge ' + MLStackBridge.statusTone(data.compatibility === 'comparable' ? 'ok' : (data.compatibility === 'incompatible' ? 'err' : 'warn'));
  if (data.comparability_tier) {
    const tb = $('tier-badge');
    tb.style.display = 'inline-flex';
    tb.textContent = data.comparability_tier;
    tb.className = 'badge accent';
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
  const rows = Math.max(baseVals.length, candVals.length);
  if (rows === 0) {
    $('runs-table').innerHTML = '<div class="muted">No numeric replicate values recorded.</div>';
  } else {
    let html = '<table><thead><tr><th>#</th><th>Baseline Run</th><th>Base Val</th><th>Candidate Run</th><th>Cand Val</th><th>Delta</th></tr></thead><tbody>';
    for (let i = 0; i < rows; i++) {
      const b = baseVals[i], c = candVals[i];
      const d = b && c && typeof b.value === 'number' && typeof c.value === 'number' ? c.value - b.value : null;
      html += '<tr><td>' + (i + 1) + '</td>'
        + '<td class="mono">' + MLStackBridge.esc(b ? (b.run_id || b.id) : '—') + '</td>'
        + '<td class="mono">' + MLStackBridge.fmtNum(b && b.value, 4) + '</td>'
        + '<td class="mono">' + MLStackBridge.esc(c ? (c.run_id || c.id) : '—') + '</td>'
        + '<td class="mono">' + MLStackBridge.fmtNum(c && c.value, 4) + '</td>'
        + '<td class="mono">' + (d != null ? (d >= 0 ? '+' : '') + MLStackBridge.fmtNum(d, 4) : '—') + '</td></tr>';
    }
    html += '</tbody></table>';
    $('runs-table').innerHTML = html;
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
MLStackBridge.onToolInput((args) => { if (args) lastArgs = args; });
MLStackBridge.onToolResult((payload) => { if (payload) renderData(payload); });
`,
  });
}
