import { renderMcpAppDocument } from './bridge.js';

export const LINEAGE_TREE_URI = 'ui://mlstack/lineage-tree';

export function renderLineageTreeHtml(): string {
  return renderMcpAppDocument({
    title: 'MLStack Experiment Lineage Tree',
    appName: 'mlstack-lineage-tree',
    styles: `
.tree-wrap { width: 100%; overflow-x: auto; padding-bottom: 4px; }
.node-rect { cursor: pointer; transition: stroke-width 120ms ease; }
.node-rect:hover { stroke: var(--accent); stroke-width: 2; }
.node-rect.selected { stroke: var(--accent); stroke-width: 2.2; }
.detail-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; margin-top: 6px; }
.flag { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; background: var(--warn-soft); color: var(--warn); margin-right: 4px; }
`,
    bodyHtml: `
<div class="hdr">
  <div class="hdr-title">
    <span id="title">Experiment Lineage Tree</span>
    <span id="count-badge" class="badge accent">0 runs</span>
  </div>
  <div class="hdr-actions">
    <button id="refresh-btn" class="btn" type="button">Refresh</button>
  </div>
</div>
<div id="notice" class="notice" style="display:none"></div>
<div class="card">
  <div id="tree-wrap" class="tree-wrap"><div class="muted">Waiting for lineage tree...</div></div>
</div>
<div id="detail-card" class="card" style="display:none">
  <div class="hdr" style="margin-bottom:4px">
    <span id="detail-name" style="font-weight:600"></span>
    <span id="detail-status" class="badge"></span>
  </div>
  <div id="detail-body"></div>
</div>
`,
    scriptBody: `
let projectRoot = null;
let studyId = null;
let selectedId = null;
let flatNodes = new Map();
const $ = (id) => document.getElementById(id);

function showNotice(msg, isErr) {
  const el = $('notice');
  if (!msg) { el.style.display = 'none'; el.textContent = ''; return; }
  el.style.display = 'block';
  el.className = isErr ? 'notice err' : 'notice';
  el.textContent = msg;
}

function layoutForest(roots) {
  const NODE_W = 178, NODE_H = 62, GAP_X = 28, GAP_Y = 18;
  const placed = [];
  const edges = [];
  let row = 0;

  function walk(node, depth, parentPos) {
    const startRow = row;
    const kids = Array.isArray(node.children) ? node.children : [];
    const childPositions = [];
    if (kids.length === 0) {
      row += 1;
    } else {
      for (const child of kids) {
        childPositions.push(walk(child, depth + 1, null));
      }
    }
    const endRow = Math.max(startRow, row - 1);
    const centerRow = (startRow + endRow) / 2;
    const x = 14 + depth * (NODE_W + GAP_X);
    const y = 14 + centerRow * (NODE_H + GAP_Y);
    const pos = { node, x, y, w: NODE_W, h: NODE_H };
    placed.push(pos);
    flatNodes.set(node.id, node);
    for (const cpos of childPositions) {
      edges.push({ from: pos, to: cpos });
    }
    if (parentPos) edges.push({ from: parentPos, to: pos });
    return pos;
  }

  for (const root of roots) {
    walk(root, 0, null);
  }
  const maxX = placed.reduce((m, p) => Math.max(m, p.x + p.w + 16), 320);
  const maxY = placed.reduce((m, p) => Math.max(m, p.y + p.h + 16), 120);
  return { placed, edges, width: maxX, height: maxY };
}

function statusStroke(status) {
  if (status === 'completed') return 'var(--ok)';
  if (status === 'active') return 'var(--accent)';
  if (status === 'failed' || status === 'cancelled') return 'var(--err)';
  return 'var(--border)';
}

function renderDetail(id) {
  const n = flatNodes.get(id);
  if (!n) { $('detail-card').style.display = 'none'; return; }
  selectedId = id;
  $('detail-card').style.display = 'block';
  $('detail-name').textContent = (n.name || n.id) + ' (' + n.id + ')';
  const sb = $('detail-status');
  sb.textContent = n.status || 'unknown';
  sb.className = 'badge ' + MLStackBridge.statusTone(n.status);
  const diag = n.diagnostics_summary || {};
  const flags = Array.isArray(diag.flags) ? diag.flags : [];
  const deltaStr = typeof n.delta_vs_parent === 'number'
    ? (n.delta_vs_parent >= 0 ? '+' : '') + MLStackBridge.fmtNum(n.delta_vs_parent, 4)
    : '—';
  const diffStr = n.diff_stats
    ? '+' + (n.diff_stats.insertions || 0) + ' / -' + (n.diff_stats.deletions || 0) + ' (' + (n.diff_stats.files_changed || 0) + ' files)'
    : '—';
  $('detail-body').innerHTML =
    '<div class="detail-grid">'
    + '<div><div class="kpi-label">Metric (' + MLStackBridge.esc(n.metric || '—') + ')</div><div class="mono">' + MLStackBridge.fmtNum(n.final_value, 4) + '</div></div>'
    + '<div><div class="kpi-label">Delta vs Parent</div><div class="mono">' + MLStackBridge.esc(deltaStr) + '</div></div>'
    + '<div><div class="kpi-label">Protocol Epoch</div><div class="mono">v' + MLStackBridge.esc(n.protocol_epoch || 1) + '</div></div>'
    + '<div><div class="kpi-label">Diff Stats</div><div class="mono">' + MLStackBridge.esc(diffStr) + '</div></div>'
    + '<div><div class="kpi-label">Peak VRAM / Wall</div><div class="mono">'
      + (diag.peak_vram_mib != null ? diag.peak_vram_mib + ' MiB' : '—') + ' · '
      + (diag.wall_time_sec != null ? MLStackBridge.fmtNum(diag.wall_time_sec, 1) + 's' : '—') + '</div></div>'
    + '<div><div class="kpi-label">Branch</div><div class="mono">' + MLStackBridge.esc(n.worktree_branch || 'main/local') + '</div></div>'
    + '</div>'
    + (flags.length > 0
      ? '<div style="margin-top:8px">' + flags.map(f => '<span class="flag">' + MLStackBridge.esc(f) + '</span>').join('') + '</div>'
      : '');
  MLStackBridge.reportHeight();
}

function renderData(data) {
  if (!data || typeof data !== 'object') return;
  if (data.project_root) projectRoot = data.project_root;
  if (data.study_id) studyId = data.study_id;
  const roots = Array.isArray(data.tree) ? data.tree : [];
  flatNodes = new Map();

  if (roots.length === 0) {
    $('count-badge').textContent = '0 runs';
    $('tree-wrap').innerHTML = '<div class="muted">No runs in this lineage tree yet.</div>';
    $('detail-card').style.display = 'none';
    MLStackBridge.reportHeight();
    return;
  }

  const { placed, edges, width, height } = layoutForest(roots);
  $('count-badge').textContent = placed.length + ' run' + (placed.length === 1 ? '' : 's');
  if (!selectedId || !flatNodes.has(selectedId)) {
    selectedId = placed[placed.length - 1].node.id;
  }

  const edgeSvg = edges.map(e => {
    const x1 = e.from.x + e.from.w, y1 = e.from.y + e.from.h / 2;
    const x2 = e.to.x, y2 = e.to.y + e.to.h / 2;
    const mx = ((x1 + x2) / 2).toFixed(1);
    return '<path d="M ' + x1 + ' ' + y1 + ' C ' + mx + ' ' + y1 + ', ' + mx + ' ' + y2 + ', ' + x2 + ' ' + y2
      + '" fill="none" stroke="var(--border)" stroke-width="1.6" />';
  }).join('');

  const nodeSvg = placed.map(p => {
    const n = p.node;
    const isSel = n.id === selectedId;
    const title = (n.name || n.id).slice(0, 22);
    const val = n.final_value != null ? MLStackBridge.fmtNum(n.final_value, 4) : '—';
    const delta = typeof n.delta_vs_parent === 'number'
      ? ' (' + (n.delta_vs_parent >= 0 ? '+' : '') + MLStackBridge.fmtNum(n.delta_vs_parent, 3) + ')'
      : '';
    const flags = (n.diagnostics_summary && Array.isArray(n.diagnostics_summary.flags) && n.diagnostics_summary.flags.length)
      ? ' · ⚠ ' + n.diagnostics_summary.flags[0]
      : '';
    return '<g data-run-id="' + MLStackBridge.esc(n.id) + '">'
      + '<rect class="node-rect' + (isSel ? ' selected' : '') + '" x="' + p.x + '" y="' + p.y
      + '" width="' + p.w + '" height="' + p.h + '" rx="8" fill="var(--bg)" stroke="' + statusStroke(n.status) + '" stroke-width="1.4" />'
      + '<text x="' + (p.x + 10) + '" y="' + (p.y + 19) + '" style="fill:var(--text);font-size:11.5px;font-weight:600">' + MLStackBridge.esc(title) + '</text>'
      + '<text x="' + (p.x + 10) + '" y="' + (p.y + 36) + '" style="fill:var(--accent);font-family:var(--mono);font-size:11px">' + MLStackBridge.esc(val + delta) + '</text>'
      + '<text x="' + (p.x + 10) + '" y="' + (p.y + 52) + '" style="fill:var(--muted);font-size:10px">' + MLStackBridge.esc((n.status || '') + flags) + '</text>'
      + '</g>';
  }).join('');

  $('tree-wrap').innerHTML = '<svg viewBox="0 0 ' + width + ' ' + height + '" style="min-width:' + Math.min(width, 640) + 'px;width:100%;height:auto;display:block">'
    + edgeSvg + nodeSvg + '</svg>';

  $('tree-wrap').querySelectorAll('g[data-run-id]').forEach(el => {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-run-id');
      if (id) {
        selectedId = id;
        $('tree-wrap').querySelectorAll('.node-rect').forEach(r => r.classList.remove('selected'));
        const rect = el.querySelector('.node-rect');
        if (rect) rect.classList.add('selected');
        renderDetail(id);
      }
    });
  });

  renderDetail(selectedId);
}

async function refresh() {
  const btn = $('refresh-btn');
  btn.disabled = true; btn.textContent = 'Refreshing…';
  showNotice('', false);
  try {
    const args = {};
    if (projectRoot) args.project_root = projectRoot;
    if (studyId) args.study_id = studyId;
    const res = await MLStackBridge.callTool('mlstack_run_tree', args);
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
});
MLStackBridge.onToolResult((payload) => { if (payload) renderData(payload); });
`,
  });
}
