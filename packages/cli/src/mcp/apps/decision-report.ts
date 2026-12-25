import { renderMcpAppDocument } from './bridge.js';

export const DECISION_REPORT_URI = 'ui://mlstack/decision-report';

export function renderDecisionReportHtml(): string {
  return renderMcpAppDocument({
    title: 'MLStack Morning-After Decision Report',
    appName: 'mlstack-decision-report',
    styles: `
.patch-box {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--r-1);
  padding: 8px;
  max-height: 250px;
  overflow: auto;
  font-family: var(--mono);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre;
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
    <button id="ask-review-btn" class="btn" type="button" style="display:none">Ask agent to review</button>
    <button id="ask-replicate-btn" class="btn" type="button" style="display:none">Replicate candidate</button>
    <button id="inspect-winner-btn" class="btn" type="button" style="display:none">Inspect Winner</button>
    <button id="refresh-btn" class="btn" type="button">Refresh</button>
    <button id="expand-btn" class="btn btn-icon" type="button" aria-label="Toggle fullscreen">⤢</button>
  </div>
</div>
<div id="notice" class="notice" style="display:none"></div>
<div id="kpis" class="grid"></div>
<div id="ci-card" class="card" style="display:none">
  <div class="hdr" style="margin-bottom:4px">
    <span class="sec-title">Winner vs Baseline · 95% CI</span>
    <span id="ci-sub" class="muted mono" style="font-size:11px"></span>
  </div>
  <div id="ci-plot"></div>
</div>
<div id="caveats-card" class="card" style="display:none">
  <div class="sec-title">Caveats &amp; Scientific Guardrails</div>
  <ul id="caveats-list" class="caveat-list"></ul>
</div>
<div id="apply-card" class="card" style="display:none">
  <div class="gate">
    <div class="gate-head">
      <span>Human-Only Branch Apply</span>
      <span class="mono muted">copy &amp; run locally</span>
    </div>
    <div id="apply-note" class="muted" style="font-size:11.5px;margin-bottom:6px"></div>
    <div id="apply-cmd-row" class="gate-row" style="display:none">
      <code id="apply-cmd"></code>
      <button id="copy-btn" class="btn" type="button">Copy</button>
    </div>
  </div>
</div>
<div id="patch-card" class="card" style="display:none">
  <div class="hdr" style="margin-bottom:6px">
    <span class="sec-title">Winner Code Diff Preview</span>
    <span id="patch-sub" class="muted mono" style="font-size:11px">untrusted_output</span>
  </div>
  <div id="patch-trunc" class="notice" style="display:none;margin-bottom:6px"></div>
  <div id="patch-box" class="patch-box"></div>
</div>
`,
    scriptBody: `
const PATCH_PREVIEW_LINES = 400;
let projectRoot = null;
let studyId = null;
let candidateRunId = null;
let targetDiffRunId = null;
let applyCommandText = '';
let currentPatchText = null;
let currentPatchTruncated = false;
let currentPatchBytes = 0;
let currentPatchReturnedBytes = 0;
let expandAllPatchLines = false;
let fullPatchExhausted = false;
let patchReqSeq = 0;
let refreshReqSeq = 0;
const $ = (id) => document.getElementById(id);

function showNotice(msg, isErr) {
  const el = $('notice');
  if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
  el.style.display = 'block';
  el.className = isErr ? 'notice err' : 'notice';
  el.textContent = msg;
}

function fmtBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0 B';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MiB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KiB';
  return n + ' B';
}

function renderPatch(patch, opts) {
  const options = opts || {};
  if (patch !== undefined) {
    currentPatchText = patch;
    currentPatchTruncated = Boolean(options.truncated);
    currentPatchBytes = typeof options.totalBytes === 'number' ? options.totalBytes : 0;
    currentPatchReturnedBytes = typeof options.returnedBytes === 'number' ? options.returnedBytes : 0;
  }
  if (!currentPatchText) {
    $('patch-card').style.display = 'none';
    $('patch-trunc').style.display = 'none';
    return;
  }
  $('patch-card').style.display = 'block';
  const allLines = String(currentPatchText).split('\\n');
  const totalLines = allLines.length;
  const shownLines = expandAllPatchLines ? allLines : allLines.slice(0, PATCH_PREVIEW_LINES);
  const omittedLines = Math.max(0, totalLines - shownLines.length);

  const subParts = ['untrusted_output'];
  if (omittedLines > 0) {
    subParts.push('showing ' + shownLines.length + ' of ' + totalLines + ' lines');
  } else {
    subParts.push(totalLines + ' lines');
  }
  if (currentPatchTruncated) {
    subParts.push(
      currentPatchBytes > 0
        ? 'truncated (' + fmtBytes(currentPatchReturnedBytes) + ' / ' + fmtBytes(currentPatchBytes) + ')'
        : 'truncated'
    );
  }
  $('patch-sub').textContent = subParts.join(' · ');

  const truncEl = $('patch-trunc');
  if (omittedLines > 0 || currentPatchTruncated) {
    truncEl.style.display = 'flex';
    truncEl.style.alignItems = 'center';
    truncEl.style.justifyContent = 'space-between';
    truncEl.style.gap = '8px';
    truncEl.style.flexWrap = 'wrap';
    const notes = [];
    if (omittedLines > 0) {
      notes.push(omittedLines + ' line(s) omitted in preview (showing first ' + shownLines.length + ' of ' + totalLines + ').');
    }
    if (currentPatchTruncated) {
      notes.push(
        currentPatchBytes > 0
          ? 'Patch truncated at ' + fmtBytes(currentPatchReturnedBytes) + ' of ' + fmtBytes(currentPatchBytes) + '.'
          : 'Patch preview was truncated by server size limit.'
      );
    }
    let actions = '';
    if (omittedLines > 0) {
      actions += '<button id="expand-patch-btn" class="btn" type="button">Show all ' + totalLines + ' lines</button>';
    }
    if (currentPatchTruncated && studyId && !fullPatchExhausted) {
      actions += '<button id="load-full-patch-btn" class="btn" type="button">Load full patch</button>';
    }
    truncEl.innerHTML = '<span>' + MLStackBridge.esc(notes.join(' ')) + '</span>'
      + (actions ? '<span style="display:inline-flex;gap:6px">' + actions + '</span>' : '');
    const expBtn = $('expand-patch-btn');
    if (expBtn) {
      expBtn.addEventListener('click', () => {
        expandAllPatchLines = true;
        renderPatch(undefined);
        MLStackBridge.reportHeight();
      });
    }
    const fullBtn = $('load-full-patch-btn');
    if (fullBtn) {
      fullBtn.addEventListener('click', () => void loadFullPatch());
    }
  } else {
    truncEl.style.display = 'none';
    truncEl.innerHTML = '';
  }

  $('patch-box').innerHTML = shownLines.map(line => {
    const safe = MLStackBridge.esc(line);
    if (line.startsWith('+') && !line.startsWith('+++')) return '<div class="diff-add">' + safe + '</div>';
    if (line.startsWith('-') && !line.startsWith('---')) return '<div class="diff-del">' + safe + '</div>';
    if (line.startsWith('@@')) return '<div class="diff-hunk">' + safe + '</div>';
    return '<div>' + safe + '</div>';
  }).join('');
}

async function loadFullPatch() {
  if (!studyId) return;
  const targetStudyId = studyId;
  const reqId = ++patchReqSeq;
  const btn = $('load-full-patch-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Loading…'; }
  try {
    const args = { study_id: targetStudyId, full_patch: true };
    if (projectRoot) args.project_root = projectRoot;
    const pinnedCandidate = candidateRunId || targetDiffRunId;
    if (pinnedCandidate) args.candidate_run_id = pinnedCandidate;
    const res = await MLStackBridge.callTool('mlstack_decision_preview', args);
    if (reqId !== patchReqSeq || targetStudyId !== studyId) return;
    if (!res || typeof res.patch !== 'string') {
      const curBtn = $('load-full-patch-btn');
      if (curBtn) { curBtn.disabled = false; curBtn.textContent = 'Load full patch'; }
      showNotice('Full cumulative patch is unavailable for this study.', true);
      return;
    }
    expandAllPatchLines = true;
    fullPatchExhausted = Boolean(res.patch_truncated);
    renderPatch(res.patch, {
      truncated: Boolean(res.patch_truncated),
      totalBytes: typeof res.patch_bytes === 'number' ? res.patch_bytes : currentPatchBytes,
      returnedBytes: typeof res.patch_returned_bytes === 'number' ? res.patch_returned_bytes : currentPatchReturnedBytes,
    });
    if (res.patch_truncated) {
      showNotice(
        'Cumulative patch exceeds MCP response cap. Run "mlctl study report --study ' + targetStudyId + '" or inspect the candidate branch locally for the complete diff.',
        false
      );
    }
    MLStackBridge.reportHeight();
  } catch (err) {
    if (reqId !== patchReqSeq) return;
    const curBtn = $('load-full-patch-btn');
    if (curBtn) { curBtn.disabled = false; curBtn.textContent = 'Load full patch'; }
    showNotice('Failed to load full patch: ' + ((err && err.message) || String(err)), true);
  }
}

function renderData(data) {
  if (!data || typeof data !== 'object') return;
  if (data.project_root) projectRoot = data.project_root;
  const rep = data.report;
  if (!rep || typeof rep !== 'object') return;
  studyId = rep.study_id || studyId;

  $('title').textContent = 'Decision · ' + (rep.title || rep.study_id);
  const sb = $('status-badge');
  sb.textContent = (rep.recommended_run ? '● winner candidate' : ('○ ' + (rep.status || 'no winner')));
  sb.className = 'badge ' + (rep.recommended_run ? 'ok' : 'warn');

  const base = rep.baseline_run;
  const rec = rep.recommended_run;
  const cmp = rep.comparison;
  const delta = rec && typeof rec.delta_vs_baseline === 'number'
    ? (rec.delta_vs_baseline >= 0 ? '+' : '') + MLStackBridge.fmtNum(rec.delta_vs_baseline, 4)
    : '—';

  const evTicks = MLStackBridge.ticksHtml([
    { label: 'Baseline', state: base ? 'pass' : 'warn' },
    { label: 'Candidate', state: rec ? 'pass' : '' },
    { label: 'Comparable', state: cmp && cmp.compatibility === 'comparable' ? 'pass' : (cmp ? 'warn' : '') },
    { label: 'Caveats', state: (!rep.caveats || rep.caveats.length === 0) ? 'pass' : 'warn' },
  ]);

  const recIsGroup = rec && typeof rec.replicate_count === 'number' && rec.replicate_count > 1;
  const recSub = rec
    ? (recIsGroup
        ? (rec.replicate_count + '-seed mean · Δ ' + delta + ' · branch ' + rec.name
            + (typeof rec.representative_value === 'number' ? ' (' + MLStackBridge.fmtNum(rec.representative_value, 4) + ')' : ''))
        : (rec.name + ' · Δ ' + delta))
    : 'No eligible winner';
  const baseIsGroup = base && typeof base.replicate_count === 'number' && base.replicate_count > 1;
  const baseSub = base
    ? (baseIsGroup
        ? (base.replicate_count + '-seed mean · ' + base.name + ' (' + base.provenance + ')')
        : (base.name + ' (' + base.provenance + ')'))
    : 'No baseline';

  const kpis = [
    {
      label: baseIsGroup ? ('Baseline (' + base.replicate_count + ' seeds)') : 'Baseline',
      val: base ? MLStackBridge.fmtNum(base.value, 4) : '—',
      sub: baseSub,
    },
    {
      label: recIsGroup ? ('Recommended (' + rec.replicate_count + ' seeds)') : 'Recommended',
      val: rec ? MLStackBridge.fmtNum(rec.value, 4) : 'None yet',
      sub: recSub,
    },
    {
      label: 'Statistical Evidence',
      val: cmp && typeof cmp.probability_of_improvement === 'number'
        ? 'P=' + (cmp.probability_of_improvement * 100).toFixed(1) + '%'
        : '—',
      sub: cmp ? (cmp.comparability_tier || cmp.compatibility) : 'Pending comparison',
      extraHtml: evTicks,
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
    + '<div class="kpi-sub">' + MLStackBridge.esc(k.sub) + (k.extraHtml ? ' ' + k.extraHtml : '') + '</div></div>'
  ).join('');

  if (cmp && cmp.bootstrap_ci) {
    $('ci-card').style.display = 'block';
    $('ci-sub').textContent = '[' + MLStackBridge.fmtNum(cmp.bootstrap_ci.lower, 4) + ', ' + MLStackBridge.fmtNum(cmp.bootstrap_ci.upper, 4) + ']';
    $('ci-plot').innerHTML = MLStackBridge.forestPlotSvg({
      ci: cmp.bootstrap_ci,
      delta: cmp.delta,
      direction: cmp.direction,
    });
  } else {
    $('ci-card').style.display = 'none';
  }

  const caveats = Array.isArray(rep.caveats) ? rep.caveats : [];
  if (caveats.length > 0) {
    $('caveats-card').style.display = 'block';
    $('caveats-list').innerHTML = caveats.map(c => '<li>' + MLStackBridge.esc(c) + '</li>').join('');
  } else {
    $('caveats-card').style.display = 'none';
  }

  const applyCmd = rep.apply_command || (data.human_apply && Array.isArray(data.human_apply.argv) ? MLStackBridge.shellQuoteArgv(data.human_apply.argv) : '');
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

  targetDiffRunId = (rec && rec.id) || candidateRunId || null;
  const inspectBtn = $('inspect-winner-btn');
  if (inspectBtn) inspectBtn.style.display = targetDiffRunId ? 'inline-block' : 'none';
  const reviewBtn = $('ask-review-btn');
  if (reviewBtn) reviewBtn.style.display = studyId ? 'inline-block' : 'none';
  const repBtn = $('ask-replicate-btn');
  if (repBtn) repBtn.style.display = targetDiffRunId ? 'inline-block' : 'none';
  void MLStackBridge.updateModelContext({ view: 'decision-report', study_id: studyId, run_id: targetDiffRunId });
  expandAllPatchLines = false;
  fullPatchExhausted = false;
  patchReqSeq += 1;
  renderPatch(data.patch || null, {
    truncated: Boolean(data.patch_truncated),
    totalBytes: typeof data.patch_bytes === 'number' ? data.patch_bytes : 0,
    returnedBytes: typeof data.patch_returned_bytes === 'number' ? data.patch_returned_bytes : 0,
  });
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
  const targetStudyId = studyId;
  const reqSeq = ++refreshReqSeq;
  const btn = $('refresh-btn');
  btn.disabled = true; btn.textContent = 'Refreshing…';
  showNotice('', false);
  try {
    const args = { study_id: targetStudyId };
    if (projectRoot) args.project_root = projectRoot;
    if (candidateRunId) args.candidate_run_id = candidateRunId;
    const res = await MLStackBridge.callTool('mlstack_decision_preview', args);
    if (reqSeq !== refreshReqSeq || targetStudyId !== studyId) return;
    renderData(res);
  } catch (err) {
    if (reqSeq !== refreshReqSeq || targetStudyId !== studyId) return;
    showNotice('Refresh unavailable: ' + ((err && err.message) || String(err)), true);
  } finally {
    if (reqSeq === refreshReqSeq) {
      btn.disabled = false; btn.textContent = 'Refresh';
    }
  }
}

$('refresh-btn').addEventListener('click', () => void refresh());
if ($('ask-review-btn')) {
  $('ask-review-btn').addEventListener('click', async () => {
    const res = await MLStackBridge.sendTemplatedMessage(
      'review_decision',
      { study_id: studyId, run_id: targetDiffRunId },
      $('ask-review-btn'),
    );
    if (!res.sent && !res.copied && res.text) showNotice('Prompt: ' + res.text, false);
  });
}
if ($('ask-replicate-btn')) {
  $('ask-replicate-btn').addEventListener('click', async () => {
    const res = await MLStackBridge.sendTemplatedMessage(
      'replicate_candidate',
      { study_id: studyId, run_id: targetDiffRunId },
      $('ask-replicate-btn'),
    );
    if (!res.sent && !res.copied && res.text) showNotice('Prompt: ' + res.text, false);
  });
}
if ($('inspect-winner-btn')) {
  $('inspect-winner-btn').addEventListener('click', () => {
    if (targetDiffRunId) void MLStackBridge.inspectRun(targetDiffRunId, { projectRoot, studyId });
  });
}
MLStackBridge.bindExpandButton('expand-btn');
MLStackBridge.onToolInput((args) => {
  if (args && args.project_root) projectRoot = args.project_root;
  if (args && args.study_id) studyId = args.study_id;
  if (args && args.candidate_run_id) candidateRunId = args.candidate_run_id;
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
