import { renderMcpAppDocument } from './bridge.js';

export const RUN_CARD_URI = 'ui://mlstack/run-card';

export function renderRunCardHtml(): string {
  return renderMcpAppDocument({
    title: 'MLStack Run Lifecycle Card',
    appName: 'mlstack-run-card',
    styles: `
.meta-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 11px;
  font-family: var(--mono);
  color: var(--text-secondary);
  margin-bottom: 8px;
}
.meta-k { color: var(--muted); }
.argv-box {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--r-1);
  padding: 6px 8px;
  font-family: var(--mono);
  font-size: 11px;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-all;
  color: var(--text);
}
.gate-stack { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
.countdown {
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.countdown.ok { color: var(--ok); }
.countdown.warn { color: var(--warn); }
.countdown.err { color: var(--danger); }
`,
    bodyHtml: `
<div class="hdr">
  <div class="hdr-title">
    <span id="title">Run Lifecycle</span>
    <span id="status-badge" class="badge accent">waiting</span>
    <span id="host-chip" class="badge" style="display:none">local</span>
  </div>
  <div class="hdr-actions">
    <button id="inspect-btn" class="btn" type="button" style="display:none">Inspect Run</button>
    <button id="refresh-btn" class="btn" type="button">Refresh</button>
    <button id="expand-btn" class="btn btn-icon" type="button" aria-label="Toggle fullscreen">⤢</button>
  </div>
</div>
<div id="notice" class="notice" style="display:none"></div>
<div id="meta-strip" class="meta-strip" style="display:none"></div>
<div id="argv-wrap" class="card" style="display:none">
  <div class="hdr" style="margin-bottom:4px">
    <span class="sec-title">Bound Command (argv)</span>
    <span id="digest-chip" class="mono muted" style="font-size:11px"></span>
  </div>
  <div id="argv-box" class="argv-box"></div>
</div>
<div id="gate-card" class="card" style="display:none">
  <div class="gate">
    <div class="gate-head">
      <span id="gate-title">Human Approval Required</span>
      <span id="challenge-countdown" class="countdown" style="display:none"></span>
    </div>
    <div id="gate-note" class="muted" style="font-size:11.5px;margin-bottom:6px"></div>
    <div id="gate-commands" class="gate-stack"></div>
  </div>
</div>
<div id="outcomes-card" class="card" style="display:none">
  <div class="hdr" style="margin-bottom:4px">
    <span class="sec-title">Independent Outcomes</span>
    <span id="ev-ticks-slot"></span>
  </div>
  <div id="outcomes-body"></div>
</div>
<div id="curve-card" class="card" style="display:none">
  <div class="hdr" style="margin-bottom:4px">
    <span class="sec-title">Metric Curve</span>
    <span id="curve-sub" class="muted mono" style="font-size:11px"></span>
  </div>
  <div id="curve-body"></div>
</div>
`,
    scriptBody: `
let projectRoot = null;
let runId = null;
let renderedRunId = null;
let renderedKind = null;
let studyId = null;
let challengeId = null;
let challengeExpiresAt = null;
let boundSourceDigest = null;
let currentStatus = null;
let stopPoll = null;
let pollReqSeq = 0;
let curveReqSeq = 0;
let refreshReqSeq = 0;
const $ = (id) => document.getElementById(id);

function resetCardState() {
  stopActivePolling();
  pollReqSeq += 1;
  curveReqSeq += 1;
  refreshReqSeq += 1;
  challengeId = null;
  challengeExpiresAt = null;
  boundSourceDigest = null;
  showNotice('', '');
  const gateCard = $('gate-card');
  if (gateCard) gateCard.style.display = 'none';
  const gateCmds = $('gate-commands');
  if (gateCmds) gateCmds.innerHTML = '';
  const cd = $('challenge-countdown');
  if (cd) { cd.style.display = 'none'; cd.textContent = ''; }
  const btn = $('refresh-btn');
  if (btn) { btn.disabled = false; btn.textContent = 'Refresh'; }
}

function showNotice(msg, tone) {
  const el = $('notice');
  if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
  el.style.display = 'block';
  el.className = tone === 'err' ? 'notice err' : (tone === 'warn' ? 'notice warn' : 'notice');
  el.textContent = msg;
}

function stopActivePolling() {
  if (typeof stopPoll === 'function') {
    stopPoll();
    stopPoll = null;
  }
}

function fmtRemaining(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return { text: 'EXPIRED', tone: 'err', expired: true };
  const totalSec = Math.ceil(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return {
    text: (m > 0 ? m + 'm ' : '') + String(s).padStart(2, '0') + 's left',
    tone: totalSec <= 60 ? 'warn' : 'ok',
    expired: false,
  };
}

function updateCountdown(stateOverride) {
  const el = $('challenge-countdown');
  if (!el) return;
  if (stateOverride === 'consumed') {
    el.style.display = 'inline';
    el.className = 'countdown ok';
    el.textContent = '● approved';
    return;
  }
  if (stateOverride === 'superseded') {
    el.style.display = 'inline';
    el.className = 'countdown warn';
    el.textContent = '○ superseded';
    return;
  }
  if (!challengeExpiresAt) {
    el.style.display = 'none';
    return;
  }
  const rem = fmtRemaining(challengeExpiresAt);
  if (!rem) { el.style.display = 'none'; return; }
  el.style.display = 'inline';
  el.className = 'countdown ' + rem.tone;
  el.textContent = rem.text;
}

function renderMiniCurve(seriesList) {
  const valid = (seriesList || []).filter(s => Array.isArray(s.points) && s.points.length > 0);
  if (valid.length === 0) {
    $('curve-card').style.display = 'none';
    return;
  }
  const s = valid[0];
  $('curve-card').style.display = 'block';
  const W = 520, H = 140, PL = 12, PR = 56, PT = 10, PB = 22;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of s.points) {
    if (p.step < minX) minX = p.step;
    if (p.step > maxX) maxX = p.step;
    if (p.value < minY) minY = p.value;
    if (p.value > maxY) maxY = p.value;
  }
  if (minX === maxX) { minX -= 1; maxX += 1; }
  if (minY === maxY) { minY -= 0.1; maxY += 0.1; }
  const padY = (maxY - minY) * 0.08;
  minY -= padY; maxY += padY;
  const sx = (x) => PL + ((x - minX) / (maxX - minX)) * (W - PL - PR);
  const sy = (y) => PT + (1 - (y - minY) / (maxY - minY)) * (H - PT - PB);
  let grid = '';
  for (let i = 0; i <= 3; i++) {
    const val = minY + ((maxY - minY) * i) / 3;
    const y = sy(val).toFixed(1);
    grid += '<line x1="' + PL + '" y1="' + y + '" x2="' + (W - PR) + '" y2="' + y + '" stroke="var(--grid)" />';
    grid += '<text x="' + (W - PR + 6) + '" y="' + (Number(y) + 3) + '" text-anchor="start">' + MLStackBridge.fmtNum(val, 3) + '</text>';
  }
  const pts = s.points.map(p => sx(p.step).toFixed(1) + ',' + sy(p.value).toFixed(1)).join(' ');
  const last = s.points[s.points.length - 1];
  $('curve-sub').textContent = (s.metric || 'metric') + ' · ' + MLStackBridge.fmtNum(last.value, 4) + ' @ step ' + last.step;
  $('curve-body').innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block">'
    + grid
    + '<polyline fill="none" stroke="var(--accent)" stroke-width="2" points="' + pts + '" />'
    + '<circle cx="' + sx(last.step).toFixed(1) + '" cy="' + sy(last.value).toFixed(1) + '" r="3" fill="var(--accent)" />'
    + '</svg>';
}

function wireCopyButtons() {
  const wrap = $('gate-commands');
  if (!wrap || typeof wrap.querySelectorAll !== 'function') return;
  wrap.querySelectorAll('button[data-copy]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const text = btn.getAttribute('data-copy') || '';
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = orig; }, 1400);
      } catch {
        showNotice('Copy blocked by host clipboard policy — select the command manually.', 'warn');
      }
    });
  });
}

function renderGate(humanApproval, label) {
  if (!humanApproval || typeof humanApproval !== 'object') {
    $('gate-card').style.display = 'none';
    return;
  }
  $('gate-card').style.display = 'block';
  $('gate-title').textContent = label || 'Human Approval Required';
  $('gate-note').textContent = humanApproval.note || 'MLStack never auto-approves. Copy and confirm via local Zenity or remote Ed25519 signing.';

  const rows = [];
  if (Array.isArray(humanApproval.argv) && humanApproval.argv.length > 0) {
    const cmd = MLStackBridge.shellQuoteArgv(humanApproval.argv);
    rows.push({ kind: 'Local Zenity', cmd });
  }
  const ra = humanApproval.remote_approval;
  if (ra && typeof ra === 'object') {
    challengeId = ra.challenge_id || challengeId;
    challengeExpiresAt = ra.expires_at || challengeExpiresAt;
    if (Array.isArray(ra.local_approve_argv) && ra.local_approve_argv.length > 0) {
      rows.push({ kind: 'Remote Ed25519', cmd: MLStackBridge.shellQuoteArgv(ra.local_approve_argv) });
    }
  }
  const raStatus = humanApproval.remote_approval_status;
  if (!ra && raStatus && raStatus.reason) {
    rows.push({ kind: 'Remote note', note: raStatus.reason });
  }

  $('gate-commands').innerHTML = rows.map(r => {
    if (r.note) {
      return '<div class="muted mono" style="font-size:11px">' + MLStackBridge.esc(r.kind + ': ' + r.note) + '</div>';
    }
    return '<div><div class="muted mono" style="font-size:10px;margin-bottom:2px">' + MLStackBridge.esc(r.kind) + '</div>'
      + '<div class="gate-row"><code>' + MLStackBridge.esc(r.cmd) + '</code>'
      + '<button class="btn" type="button" data-copy="' + MLStackBridge.esc(r.cmd) + '">Copy</button></div></div>';
  }).join('');
  wireCopyButtons();
  updateCountdown();
}

function renderPayload(data) {
  if (!data || typeof data !== 'object') return;
  if (data.project_root) projectRoot = data.project_root;

  // Protocol change unlock proposal payload
  if (data.pending_unlock && !data.run) {
    resetCardState();
    renderedKind = 'unlock';
    renderedRunId = null;
    studyId = data.study_id || studyId;
    runId = null;
    currentStatus = data.status || 'paused_awaiting_approval';
    $('title').textContent = 'Protocol Unlock · ' + (studyId || 'study');
    const sb = $('status-badge');
    sb.textContent = MLStackBridge.glyph(currentStatus) + ' ' + currentStatus;
    sb.className = 'badge ' + MLStackBridge.statusTone(currentStatus);
    $('inspect-btn').style.display = 'none';
    const u = data.pending_unlock;
    $('meta-strip').style.display = 'flex';
    $('meta-strip').innerHTML =
      '<span><span class="meta-k">unlock:</span> ' + MLStackBridge.esc(u.id || '—') + '</span>'
      + '<span><span class="meta-k">patch:</span> ' + MLStackBridge.esc(u.patch_path || '—') + '</span>'
      + '<span><span class="meta-k">sha256:</span> ' + MLStackBridge.esc(String(u.patch_sha256 || '').slice(0, 12)) + '</span>';
    $('argv-wrap').style.display = 'none';
    $('outcomes-card').style.display = 'none';
    $('curve-card').style.display = 'none';
    renderGate(data.human_approval, 'Protocol Change Approval');
    ensurePolling();
    MLStackBridge.reportHeight();
    return;
  }

  const run = data.run || (data.run_id ? {
    id: data.run_id,
    study_id: data.study_id || studyId,
    status: data.status || 'proposed',
    protocol_epoch: data.protocol_epoch || 1,
    spec: {
      name: data.name || data.run_id,
      command: data.command,
      eval_command: data.eval_command,
      metric: data.metric,
      direction: data.direction,
    },
    provenance: data.source_digest ? { source_digest: data.source_digest } : null,
  } : null);
  const job = data.job || null;
  if (run) {
    const nextRunId = run.id || data.run_id || runId;
    if (renderedKind !== 'run' || (nextRunId && nextRunId !== renderedRunId)) {
      resetCardState();
    }
    renderedKind = 'run';
    renderedRunId = nextRunId;
    runId = nextRunId;
    studyId = run.study_id || studyId;
    currentStatus = run.status || 'proposed';
    const name = (run.spec && run.spec.name) || run.id;
    $('title').textContent = name;
    const sb = $('status-badge');
    sb.textContent = MLStackBridge.glyph(currentStatus) + ' ' + currentStatus;
    sb.className = 'badge ' + MLStackBridge.statusTone(currentStatus);

    const inspectBtn = $('inspect-btn');
    if (inspectBtn) inspectBtn.style.display = runId ? 'inline-block' : 'none';

    const hostEl = $('host-chip');
    const hostLabel = (run.provenance && run.provenance.hostname) || (job && job.host) || 'local';
    if (hostEl) { hostEl.style.display = 'inline-flex'; hostEl.textContent = hostLabel; }

    const digest = (run.provenance && run.provenance.source_digest) || data.source_digest || null;
    if (boundSourceDigest && digest && boundSourceDigest !== digest && currentStatus === 'proposed') {
      showNotice('Approval invalidated: source digest changed (' + boundSourceDigest.slice(0, 8) + ' -> ' + digest.slice(0, 8) + '). Re-propose or re-approve.', 'warn');
    } else if (digest && !boundSourceDigest) {
      boundSourceDigest = digest;
    }

    $('meta-strip').style.display = 'flex';
    $('meta-strip').innerHTML =
      '<span><span class="meta-k">run:</span> ' + MLStackBridge.esc(run.id) + '</span>'
      + '<span><span class="meta-k">study:</span> ' + MLStackBridge.esc(run.study_id || '—') + '</span>'
      + '<span><span class="meta-k">epoch:</span> v' + MLStackBridge.esc(run.protocol_epoch || 1) + '</span>'
      + (run.spec && run.spec.metric ? '<span><span class="meta-k">metric:</span> ' + MLStackBridge.esc(run.spec.metric) + ' (' + MLStackBridge.esc(run.spec.direction || '') + ')</span>' : '');

    const cmd = run.spec && Array.isArray(run.spec.command) ? run.spec.command : null;
    if (cmd) {
      $('argv-wrap').style.display = 'block';
      $('argv-box').textContent = MLStackBridge.shellQuoteArgv(cmd);
      $('digest-chip').textContent = digest ? ('digest ' + String(digest).slice(0, 8)) : '';
    } else {
      $('argv-wrap').style.display = 'none';
    }

    if (currentStatus === 'proposed' && data.human_approval) {
      renderGate(data.human_approval, 'Run Approval Gate');
    } else if (currentStatus !== 'proposed') {
      $('gate-card').style.display = 'none';
    } else if (!challengeId) {
      $('gate-card').style.display = 'none';
    }

    if (currentStatus !== 'proposed') {
      $('outcomes-card').style.display = 'block';
      $('outcomes-body').innerHTML = MLStackBridge.outcomesHtml(run, job, data.outcomes);
      const artFailed = Boolean(run.capture_error || (run.capture && run.capture.status === 'error'));
      const artState = artFailed ? 'fail' : (run.capture ? 'pass' : '');
      $('ev-ticks-slot').innerHTML = MLStackBridge.ticksHtml([
        { label: 'Process', state: currentStatus === 'completed' ? 'pass' : (currentStatus === 'failed' ? 'fail' : 'warn') },
        { label: 'Ingestion', state: run.ingestion === 'complete' ? 'pass' : (run.ingestion === 'error' ? 'fail' : '') },
        { label: 'Artifacts', state: artState },
        { label: 'Diagnostics', state: (run.diagnostics && (!run.diagnostics.flags || run.diagnostics.flags.length === 0)) ? 'pass' : 'warn' },
      ]);
      void loadCurve();
    } else {
      $('outcomes-card').style.display = 'none';
      $('curve-card').style.display = 'none';
    }

    ensurePolling();
    MLStackBridge.reportHeight();
  }
}

async function loadCurve() {
  if (!runId) return;
  const targetRunId = runId;
  const cSeq = ++curveReqSeq;
  try {
    const args = { run_ids: [targetRunId], max_points: 120 };
    if (projectRoot) args.project_root = projectRoot;
    const res = await MLStackBridge.callTool('mlstack_run_metrics', args);
    if (cSeq !== curveReqSeq || targetRunId !== runId) return;
    renderMiniCurve(res && res.series);
    MLStackBridge.reportHeight();
  } catch {}
}

async function pollTick() {
  const seq = ++pollReqSeq;
  try {
    if (challengeId && (currentStatus === 'proposed' || currentStatus === 'paused_awaiting_approval')) {
      const chArgs = { challenge_id: challengeId };
      if (projectRoot) chArgs.project_root = projectRoot;
      const st = await MLStackBridge.callTool('mlstack_challenge_status', chArgs);
      if (seq !== pollReqSeq) return;
      if (st && st.found) {
        if (st.expires_at) challengeExpiresAt = st.expires_at;
        updateCountdown(st.state);
        if (st.state === 'expired') {
          showNotice('Remote approval challenge expired. Mint or propose a fresh challenge to continue.', 'warn');
          stopActivePolling();
          return;
        }
        if (st.state === 'superseded') {
          showNotice('This challenge was superseded by ' + (st.superseded_by_challenge_id || 'a newer challenge') + '.', 'warn');
          stopActivePolling();
          return;
        }
        if (st.state === 'consumed') {
          if (runId) {
            showNotice('Approved and verified — syncing live run status…', '');
            await refreshRun();
          } else {
            const nextStatus = st.target_status || 'active';
            currentStatus = nextStatus;
            const sb = $('status-badge');
            if (sb) {
              sb.textContent = MLStackBridge.glyph(nextStatus) + ' ' + nextStatus;
              sb.className = 'badge ' + MLStackBridge.statusTone(nextStatus);
            }
            $('gate-card').style.display = 'none';
            showNotice('Protocol unlock approved and applied (study status: ' + nextStatus + ').', '');
            stopActivePolling();
            MLStackBridge.reportHeight();
          }
          return;
        }
      }
    }
    if (runId && (currentStatus === 'active' || currentStatus === 'proposed')) {
      await refreshRun();
    }
  } catch {}
}

function ensurePolling() {
  const needsPoll = Boolean(
    (currentStatus === 'active' && runId)
    || (currentStatus === 'proposed' && (runId || challengeId))
    || (currentStatus === 'paused_awaiting_approval' && challengeId),
  );
  if (!needsPoll) {
    stopActivePolling();
    return;
  }
  if (!stopPoll) {
    stopPoll = MLStackBridge.startVisibilityPoll(() => pollTick(), currentStatus === 'active' ? 5000 : 4000);
  }
}

async function refreshRun() {
  if (!runId) {
    if (challengeId) await pollTick();
    return;
  }
  const targetRunId = runId;
  const rSeq = ++refreshReqSeq;
  const btn = $('refresh-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Refreshing…'; }
  try {
    const args = { run_id: targetRunId };
    if (projectRoot) args.project_root = projectRoot;
    const res = await MLStackBridge.callTool('mlstack_run_show', args);
    if (rSeq !== refreshReqSeq || targetRunId !== runId) return;
    renderPayload(res);
  } catch (err) {
    if (rSeq !== refreshReqSeq || targetRunId !== runId) return;
    showNotice('Refresh unavailable: ' + ((err && err.message) || String(err)), 'err');
  } finally {
    if (rSeq === refreshReqSeq && btn) { btn.disabled = false; btn.textContent = 'Refresh'; }
  }
}

$('refresh-btn').addEventListener('click', () => void refreshRun());
$('inspect-btn').addEventListener('click', () => {
  if (runId) void MLStackBridge.inspectRun(runId, { projectRoot });
});
MLStackBridge.bindExpandButton('expand-btn');
MLStackBridge.onToolInput((args) => {
  if (args && args.project_root) projectRoot = args.project_root;
  if (args && args.run_id) {
    if (renderedRunId && args.run_id !== renderedRunId) {
      resetCardState();
      renderedRunId = null;
    }
    runId = args.run_id;
  }
  if (args && args.study_id) studyId = args.study_id;
});
MLStackBridge.onToolResult((payload) => {
  if (payload) renderPayload(payload);
});
`,
  });
}
