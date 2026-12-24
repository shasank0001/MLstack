import { renderMcpAppDocument } from './bridge.js';

export const DECISION_REPORT_URI = 'ui://mlstack/decision-report';

export function renderDecisionReportHtml(): string {
  return renderMcpAppDocument({
    title: 'MLStack Morning-After Decision Report',
    appName: 'mlstack-decision-report',
    styles: `
.patch-box {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 8px;
  max-height: 260px;
  overflow: auto;
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 1.45;
  white-space: pre;
}
.diff-add { color: var(--ok); }
.diff-del { color: var(--err); }
.diff-hunk { color: var(--accent); font-weight: 600; }
.cmd-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 6px 9px;
  margin-top: 6px;
}
.caveat-list { margin: 4px 0 0; padding-left: 18px; font-size: 12px; color: var(--warn); }
`,
    bodyHtml: `
<div class="hdr">
  <div class="hdr-title">
    <span id="title">Morning-After Decision Report</span>
    <span id="status-badge" class="badge accent">loading</span>
  </div>
  <div class="hdr-actions">
    <button id="refresh-btn" class="btn" type="button">Refresh</button>
  </div>
</div>
<div id="notice" class="notice" style="display:none"></div>
<div id="kpis" class="grid"></div>
<div id="caveats-card" class="card" style="display:none">
  <div style="font-weight:600;font-size:12px">Caveats &amp; Scientific Guardrails</div>
  <ul id="caveats-list" class="caveat-list"></ul>
</div>
<div id="apply-card" class="card" style="display:none">
  <div style="font-weight:600;font-size:12.5px">Human-Only Branch Apply</div>
  <div id="apply-note" class="muted" style="font-size:11.5px;margin-top:2px"></div>
  <div id="apply-cmd-row" class="cmd-row" style="display:none">
    <code id="apply-cmd" class="mono" style="overflow-x:auto"></code>
    <button id="copy-btn" class="btn" type="button">Copy</button>
  </div>
</div>
<div id="patch-card" class="card" style="display:none">
  <div class="hdr" style="margin-bottom:6px">
    <span style="font-weight:600;font-size:12.5px">Winner Code Diff Preview</span>
    <span id="patch-sub" class="muted" style="font-size:11px">untrusted_output</span>
  </div>
  <div id="patch-box" class="patch-box"></div>
</div>
`,
    scriptBody: `
let projectRoot = null;
let studyId = null;
let candidateRunId = null;
let applyCommandText = '';
const $ = (id) => document.getElementById(id);

function showNotice(msg, isErr) {
  const el = $('notice');
  if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
  el.style.display = 'block';
  el.className = isErr ? 'notice err' : 'notice';
  el.textContent = msg;
}

function renderPatch(patch) {
  if (!patch) { $('patch-card').style.display = 'none'; return; }
  $('patch-card').style.display = 'block';
  const lines = String(patch).split('\\n').slice(0, 400);
  $('patch-box').innerHTML = lines.map(line => {
    const safe = MLStackBridge.esc(line);
    if (line.startsWith('+') && !line.startsWith('+++')) return '<div class="diff-add">' + safe + '</div>';
    if (line.startsWith('-') && !line.startsWith('---')) return '<div class="diff-del">' + safe + '</div>';
    if (line.startsWith('@@')) return '<div class="diff-hunk">' + safe + '</div>';
    return '<div>' + safe + '</div>';
  }).join('');
}

function renderData(data) {
  if (!data || typeof data !== 'object') return;
  if (data.project_root) projectRoot = data.project_root;
  const rep = data.report;
  if (!rep || typeof rep !== 'object') return;
  studyId = rep.study_id || studyId;

  $('title').textContent = 'Decision · ' + (rep.title || rep.study_id);
  const sb = $('status-badge');
  sb.textContent = rep.recommended_run ? 'winner candidate' : (rep.status || 'no winner');
  sb.className = 'badge ' + (rep.recommended_run ? 'ok' : 'warn');

  const base = rep.baseline_run;
  const rec = rep.recommended_run;
  const cmp = rep.comparison;
  const delta = rec && typeof rec.delta_vs_baseline === 'number'
    ? (rec.delta_vs_baseline >= 0 ? '+' : '') + MLStackBridge.fmtNum(rec.delta_vs_baseline, 4)
    : '—';

  const kpis = [
    {
      label: 'Baseline',
      val: base ? MLStackBridge.fmtNum(base.value, 4) : '—',
      sub: base ? (base.name + ' (' + base.provenance + ')') : 'No baseline',
    },
    {
      label: 'Recommended',
      val: rec ? MLStackBridge.fmtNum(rec.value, 4) : 'None yet',
      sub: rec ? (rec.name + ' · Δ ' + delta) : 'No eligible winner',
    },
    {
      label: 'Statistical Proof',
      val: cmp && typeof cmp.probability_of_improvement === 'number'
        ? 'P=' + (cmp.probability_of_improvement * 100).toFixed(1) + '%'
        : '—',
      sub: cmp ? (cmp.comparability_tier || cmp.compatibility) : 'Pending comparison',
    },
    {
      label: 'Completed Runs',
      val: (rep.runs_completed ?? 0) + ' / ' + (rep.runs_total ?? 0),
      sub: 'epoch v' + (rep.protocol_epoch ?? 1) + ' · ' + (rep.runs_failed ?? 0) + ' failed',
    },
  ];
  $('kpis').innerHTML = kpis.map(k =>
    '<div class="kpi"><div class="kpi-label">' + MLStackBridge.esc(k.label) + '</div>'
    + '<div class="kpi-val">' + MLStackBridge.esc(k.val) + '</div>'
    + '<div class="kpi-sub">' + MLStackBridge.esc(k.sub) + '</div></div>'
  ).join('');

  const caveats = Array.isArray(rep.caveats) ? rep.caveats : [];
  if (caveats.length > 0) {
    $('caveats-card').style.display = 'block';
    $('caveats-list').innerHTML = caveats.map(c => '<li>' + MLStackBridge.esc(c) + '</li>').join('');
  } else {
    $('caveats-card').style.display = 'none';
  }

  const applyCmd = rep.apply_command || (data.human_apply && Array.isArray(data.human_apply.argv) ? data.human_apply.argv.join(' ') : '');
  applyCommandText = applyCmd || '';
  $('apply-card').style.display = 'block';
  if (applyCommandText) {
    $('apply-note').textContent = 'MLStack never auto-applies branches. Run this human-gated command to review and apply the winner to a new branch:';
    $('apply-cmd-row').style.display = 'flex';
    $('apply-cmd').textContent = applyCommandText;
  } else {
    $('apply-note').textContent = 'Branch apply requires an autonomous study with a Git base_ref and a recommended candidate worktree branch.';
    $('apply-cmd-row').style.display = 'none';
  }

  renderPatch(data.patch || null);
  MLStackBridge.reportHeight();
}

$('copy-btn').addEventListener('click', async () => {
  if (!applyCommandText) return;
  try {
    await navigator.clipboard.writeText(applyCommandText);
    $('copy-btn').textContent = 'Copied';
    setTimeout(() => { $('copy-btn').textContent = 'Copy'; }, 1500);
  } catch {
    showNotice('Copy blocked by host clipboard policy — select the command text manually.', false);
  }
});

async function refresh() {
  if (!studyId) return;
  const btn = $('refresh-btn');
  btn.disabled = true; btn.textContent = 'Refreshing…';
  showNotice('', false);
  try {
    const args = { study_id: studyId };
    if (projectRoot) args.project_root = projectRoot;
    if (candidateRunId) args.candidate_run_id = candidateRunId;
    const res = await MLStackBridge.callTool('mlstack_decision_preview', args);
    renderData(res);
  } catch (err) {
    showNotice('Refresh unavailable: ' + ((err && err.message) || String(err)), true);
  } finally {
    btn.disabled = false; btn.textContent = 'Refresh';
  }
}

$('refresh-btn').addEventListener('click', () => void refresh());
MLStackBridge.onToolInput((args) => {
  if (args && args.project_root) projectRoot = args.project_root;
  if (args && args.study_id) studyId = args.study_id;
  if (args && args.candidate_run_id) candidateRunId = args.candidate_run_id;
});
MLStackBridge.onToolResult((payload) => { if (payload) renderData(payload); });
`,
  });
}
