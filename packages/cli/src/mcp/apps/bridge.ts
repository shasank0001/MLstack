import { buildMcpAppThemeCss } from '../../design/tokens.js';

export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const MCP_APP_EXTENSION_ID = 'io.modelcontextprotocol/ui';
export const MCP_APP_PROTOCOL_VERSION = '2026-01-26';

export interface McpAppResourceMeta {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpAppRenderOptions {
  title: string;
  appName: string;
  bodyHtml: string;
  styles?: string;
  scriptBody: string;
}

const BASE_CSS = `${buildMcpAppThemeCss()}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 12px 14px 14px;
  font-family: var(--sans);
  font-size: 12.5px;
  line-height: 1.48;
  background: var(--canvas);
  color: var(--text);
  -webkit-font-smoothing: antialiased;
}
.hdr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.hdr-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  font-size: 13.5px;
  letter-spacing: -0.01em;
}
.hdr-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: var(--r-1);
  font-size: 10.5px;
  font-weight: 600;
  font-family: var(--mono);
  letter-spacing: 0.02em;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--text-secondary);
}
.badge.ok { background: var(--ok-tint); color: var(--ok); border-color: transparent; }
.badge.warn { background: var(--warn-tint); color: var(--warn); border-color: transparent; }
.badge.err { background: var(--danger-tint); color: var(--danger); border-color: transparent; }
.badge.accent { background: var(--accent-tint); color: var(--accent); border-color: transparent; }
.status-glyph {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-family: var(--mono);
  font-weight: 500;
}
.status-glyph.ok { color: var(--ok); }
.status-glyph.warn { color: var(--warn); }
.status-glyph.err { color: var(--danger); }
.status-glyph.accent { color: var(--accent); }
.btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  border-radius: var(--r-1);
  padding: 3px 8px;
  font-size: 11.5px;
  font-family: var(--sans);
  font-weight: 500;
  cursor: pointer;
  line-height: 1.4;
}
.btn:hover:not(:disabled) { background: var(--surface-alt); border-color: var(--border-strong); }
.btn:disabled { opacity: 0.5; cursor: default; }
.btn-icon {
  padding: 3px 6px;
  font-family: var(--mono);
  font-size: 11.5px;
  min-width: 24px;
  text-align: center;
}
.run-link {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--text);
  padding: 0;
  margin: 0;
  text-align: left;
  cursor: pointer;
  font: inherit;
}
.run-link:hover .run-link-name,
.run-link:focus-visible .run-link-name {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.card {
  border-top: 1px solid var(--border);
  padding: 10px 0 8px;
  margin-bottom: 4px;
  background: transparent;
}
.sec-title {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(128px, 1fr));
  gap: 8px;
  margin-bottom: 10px;
}
.kpi {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--r-2);
  padding: 8px 10px;
}
.kpi-label {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
}
.kpi-val {
  font-size: 16px;
  font-weight: 600;
  font-family: var(--mono);
  margin-top: 2px;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.02em;
}
.kpi-sub { font-size: 11px; color: var(--text-secondary); margin-top: 2px; }
.mono { font-family: var(--mono); font-size: 11.5px; }
.muted { color: var(--muted); }
.num { font-variant-numeric: tabular-nums; font-family: var(--mono); }
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th, td { text-align: left; padding: 5px 7px; border-bottom: 1px solid var(--border); vertical-align: middle; }
th {
  color: var(--muted);
  font-weight: 600;
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  font-family: var(--mono);
}
tr:last-child td { border-bottom: none; }
tbody tr:hover td { background: var(--wash); }
.notice {
  font-size: 11.5px;
  padding: 6px 9px;
  border-radius: var(--r-1);
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--text-secondary);
  margin-bottom: 8px;
}
.notice.err { background: var(--danger-tint); border-color: transparent; color: var(--danger); }
.notice.warn { background: var(--warn-tint); border-color: transparent; color: var(--warn); }
select {
  background: var(--surface);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: var(--r-1);
  padding: 3px 7px;
  font-size: 11.5px;
  font-family: var(--sans);
}
.ev-ticks {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  vertical-align: middle;
}
.ev-tick {
  width: 4px;
  height: 11px;
  border-radius: 1px;
  background: var(--border-strong);
  display: inline-block;
}
.ev-tick.pass { background: var(--ok); }
.ev-tick.warn { background: var(--warn); }
.ev-tick.fail { background: var(--danger); }
.gate {
  border: 1px dashed var(--border-strong);
  border-radius: var(--r-2);
  background: var(--surface-alt);
  padding: 8px 10px;
  margin-top: 6px;
}
.gate-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 5px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
}
.gate-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--r-1);
  padding: 5px 8px;
}
.gate-row code {
  overflow-x: auto;
  white-space: nowrap;
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--text);
}
.outcomes-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  margin: 8px 0;
}
.outcome-cell {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--r-1);
  padding: 5px 7px;
}
.outcome-k {
  font-size: 9.5px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
  font-family: var(--mono);
}
.outcome-v {
  font-size: 11px;
  font-family: var(--mono);
  margin-top: 2px;
  font-weight: 600;
}
.untrusted-frame {
  border: 1px solid var(--border);
  border-radius: var(--r-1);
  background: var(--surface);
  overflow: hidden;
}
.untrusted-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 8px;
  background: var(--surface-alt);
  border-bottom: 1px solid var(--border);
  font-family: var(--mono);
  font-size: 10.5px;
  color: var(--muted);
}
.untrusted-pre {
  margin: 0;
  padding: 8px;
  max-height: 220px;
  overflow: auto;
  font-family: var(--mono);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre;
  color: var(--text);
}
.diff-add { color: var(--ok); }
.diff-del { color: var(--danger); }
.diff-hunk { color: var(--accent); font-weight: 600; }
.mlstack-drawer {
  margin-top: 10px;
  border: 1px solid var(--border-strong);
  border-radius: var(--r-2);
  background: var(--surface);
  padding: 10px 12px;
}
.drawer-tabs {
  display: flex;
  gap: 4px;
  border-bottom: 1px solid var(--border);
  margin: 8px 0;
  padding-bottom: 6px;
  flex-wrap: wrap;
}
.drawer-tab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
  border-radius: var(--r-1);
  padding: 3px 8px;
  font-size: 11.5px;
  font-family: var(--mono);
  cursor: pointer;
}
.drawer-tab:hover { color: var(--text); background: var(--surface-alt); }
.drawer-tab.active {
  color: var(--accent);
  background: var(--accent-tint);
  border-color: var(--border);
  font-weight: 600;
}
svg text { fill: var(--muted); font-family: var(--mono); font-size: 10px; }
`;

const BRIDGE_JS = `
const MLStackBridge = (() => {
  const PROTOCOL = ${JSON.stringify(MCP_APP_PROTOCOL_VERSION)};
  const INLINE_MAX_HEIGHT = 480;
  const FULLSCREEN_MAX_HEIGHT = 1800;
  let nextId = 1;
  const pending = new Map();
  const listeners = { input: [], result: [], theme: [], context: [] };
  const cleanups = new Set();
  const activeTimers = new Set();
  let lastInput = null;
  let lastResult = null;
  let hostContext = { displayMode: 'inline', availableDisplayModes: [] };
  let tornDown = false;
  let resizeObserver = null;
  let lastReportedHeight = null;

  function notifyContext() {
    for (const fn of listeners.context) fn(hostContext);
  }

  function applyTheme(theme) {
    if (theme === 'dark' || theme === 'light') {
      try {
        if (document.documentElement && typeof document.documentElement.setAttribute === 'function') {
          document.documentElement.setAttribute('data-theme', theme);
        }
      } catch {}
      for (const fn of listeners.theme) fn(theme);
    }
  }

  function applyDisplayMode(mode) {
    if (mode !== 'inline' && mode !== 'fullscreen') return;
    hostContext.displayMode = mode;
    try {
      if (document.documentElement && typeof document.documentElement.setAttribute === 'function') {
        document.documentElement.setAttribute('data-display-mode', mode);
      }
    } catch {}
    lastReportedHeight = null;
    notifyContext();
    reportHeight();
  }

  try {
    const initial = new URLSearchParams(location.search).get('t3-color-scheme');
    if (initial === 'dark' || initial === 'light') applyTheme(initial);
  } catch {}

  function post(msg) {
    try { window.parent.postMessage(msg, '*'); } catch {}
  }

  function registerCleanup(fn) {
    if (typeof fn === 'function') cleanups.add(fn);
    return () => cleanups.delete(fn);
  }

  function teardownAll() {
    if (tornDown) return;
    tornDown = true;
    for (const t of activeTimers) {
      try { clearTimeout(t); } catch {}
    }
    activeTimers.clear();
    for (const fn of cleanups) {
      try { fn(); } catch {}
    }
    cleanups.clear();
    if (resizeObserver) {
      try { resizeObserver.disconnect(); } catch {}
      resizeObserver = null;
    }
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      try { entry.reject(new Error('Widget torn down')); } catch {}
    }
  }

  function request(method, params) {
    if (tornDown) return Promise.reject(new Error('Widget torn down'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        activeTimers.delete(timer);
        pending.delete(id);
        reject(new Error('Host request timed out: ' + method));
      }, 15000);
      activeTimers.add(timer);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); activeTimers.delete(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); activeTimers.delete(timer); reject(e); },
      });
      post({ jsonrpc: '2.0', id, method, params });
    });
  }

  function notify(method, params) {
    if (tornDown) return;
    post({ jsonrpc: '2.0', method, params });
  }

  function parseToolPayload(toolResult) {
    if (!toolResult || typeof toolResult !== 'object') return null;
    if (toolResult.structuredContent && typeof toolResult.structuredContent === 'object') {
      return toolResult.structuredContent;
    }
    if (Array.isArray(toolResult.content)) {
      for (const block of toolResult.content) {
        if (block && block.type === 'text' && typeof block.text === 'string') {
          try { return JSON.parse(block.text); } catch {}
        }
      }
    }
    return null;
  }

  function onHostMessage(event) {
    if (tornDown) return;
    if (event.source !== window.parent) return;
    const msg = event.data;
    if (!msg || msg.jsonrpc !== '2.0') return;
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'Host RPC error'));
        else entry.resolve(msg.result);
      }
      return;
    }
    if (msg.method === 'ui/resource-teardown') {
      teardownAll();
      if (msg.id !== undefined) {
        post({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
      return;
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      const p = msg.params || {};
      if (p.theme) applyTheme(p.theme);
      let contextChanged = false;
      if (Array.isArray(p.availableDisplayModes)) {
        hostContext.availableDisplayModes = p.availableDisplayModes;
        contextChanged = true;
      }
      if (p.displayMode) {
        applyDisplayMode(p.displayMode);
      } else if (contextChanged) {
        notifyContext();
      }
      return;
    }
    if (msg.method === 'ui/notifications/tool-input') {
      lastInput = (msg.params && msg.params.arguments) || {};
      for (const fn of listeners.input) fn(lastInput);
      return;
    }
    if (msg.method === 'ui/notifications/tool-result') {
      lastResult = msg.params || null;
      const parsed = parseToolPayload(lastResult);
      for (const fn of listeners.result) fn(parsed, lastResult);
    }
  }
  window.addEventListener('message', onHostMessage);
  registerCleanup(() => {
    try {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('message', onHostMessage);
      }
    } catch {}
  });

  function reportHeight() {
    if (tornDown) return;
    const maxH = hostContext.displayMode === 'fullscreen' ? FULLSCREEN_MAX_HEIGHT : INLINE_MAX_HEIGHT;
    let rawH = 240;
    try {
      if (document.body && typeof document.body.getBoundingClientRect === 'function') {
        rawH = Math.ceil(document.body.getBoundingClientRect().height);
      } else if (document.body && typeof document.body.offsetHeight === 'number' && document.body.offsetHeight > 0) {
        rawH = Math.ceil(document.body.offsetHeight);
      } else if (document.body && typeof document.body.scrollHeight === 'number' && document.body.scrollHeight > 0) {
        rawH = Math.ceil(document.body.scrollHeight);
      } else if (document.documentElement && typeof document.documentElement.scrollHeight === 'number') {
        rawH = Math.ceil(document.documentElement.scrollHeight);
      }
    } catch {}
    const h = Math.max(120, Math.min(maxH, rawH));
    if (h === lastReportedHeight) return;
    lastReportedHeight = h;
    notify('ui/notifications/size-changed', { height: h });
  }

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtNum(v, digits = 4) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
    return Math.abs(v) >= 100 ? v.toFixed(2) : v.toFixed(digits);
  }

  function statusTone(status) {
    if (status === 'completed' || status === 'active' || status === 'comparable' || status === 'pass' || status === 'complete' || status === 'ok' || status === 'published' || status === 'captured' || status === 'consumed') return 'ok';
    if (status === 'proposed' || status === 'paused' || status === 'paused_awaiting_approval' || status === 'pending' || status === 'approved' || status === 'partial' || status === 'skipped' || status === 'warning') return 'warn';
    if (status === 'failed' || status === 'stopped' || status === 'cancelled' || status === 'error' || status === 'incompatible' || status === 'expired' || status === 'superseded') return 'err';
    return 'accent';
  }

  function glyph(status) {
    if (status === 'completed' || status === 'complete' || status === 'ok' || status === 'comparable' || status === 'pass' || status === 'published' || status === 'captured' || status === 'consumed') return '●';
    if (status === 'active' || status === 'running') return '◉';
    if (status === 'failed' || status === 'error' || status === 'incompatible' || status === 'expired' || status === 'superseded') return '▲';
    if (status === 'cancelled' || status === 'stopped') return '■';
    return '○';
  }

  function statusHtml(status, label) {
    const tone = statusTone(status);
    return '<span class="status-glyph ' + tone + '"><span aria-hidden="true">' + glyph(status) + '</span><span>' + esc(label || status || 'unknown') + '</span></span>';
  }

  function ticksHtml(checks) {
    const items = Array.isArray(checks) ? checks.slice(0, 4) : [];
    if (items.length === 0) return '';
    const title = items.map(c => (c.label || '') + ': ' + (c.state || 'unknown')).join(' · ');
    return '<span class="ev-ticks" title="' + esc(title) + '">'
      + items.map(c => '<span class="ev-tick ' + esc(c.state || '') + '"></span>').join('')
      + '</span>';
  }

  function forestPlotSvg(opts) {
    const o = opts || {};
    const ci = o.ci;
    const delta = o.delta;
    if (!ci || typeof ci.lower !== 'number' || typeof ci.upper !== 'number' || !Number.isFinite(ci.lower) || !Number.isFinite(ci.upper)) return '';
    const lo = ci.lower, hi = ci.upper, pt = (typeof delta === 'number' && Number.isFinite(delta)) ? delta : (lo + hi) / 2;
    const minV = Math.min(0, lo, pt);
    const maxV = Math.max(0, hi, pt);
    const span = Math.max(1e-6, maxV - minV);
    const pad = span * 0.16;
    const domMin = minV - pad, domMax = maxV + pad;
    const W = o.width || 520, H = o.height || 66, PL = 28, PR = 28;
    const sx = (v) => PL + ((v - domMin) / (domMax - domMin)) * (W - PL - PR);
    const xZero = sx(0).toFixed(1), xLo = sx(lo).toFixed(1), xHi = sx(hi).toFixed(1), xPt = sx(pt).toFixed(1);
    const improved = o.direction === 'minimize' ? pt < 0 : pt > 0;
    const col = improved ? 'var(--ok)' : 'var(--danger)';
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block">'
      + '<line x1="' + PL + '" y1="30" x2="' + (W - PR) + '" y2="30" stroke="var(--grid)" stroke-width="1.5" />'
      + '<line x1="' + xZero + '" y1="10" x2="' + xZero + '" y2="48" stroke="var(--border-strong)" stroke-dasharray="3,3" stroke-width="1.2" />'
      + '<text x="' + xZero + '" y="61" text-anchor="middle">0</text>'
      + '<line x1="' + xLo + '" y1="30" x2="' + xHi + '" y2="30" stroke="' + col + '" stroke-width="4" stroke-linecap="round" />'
      + '<line x1="' + xLo + '" y1="24" x2="' + xLo + '" y2="36" stroke="' + col + '" stroke-width="1.5" />'
      + '<line x1="' + xHi + '" y1="24" x2="' + xHi + '" y2="36" stroke="' + col + '" stroke-width="1.5" />'
      + '<circle cx="' + xPt + '" cy="30" r="4.5" fill="' + col + '" stroke="var(--canvas)" stroke-width="1.5" />'
      + '<text x="' + xLo + '" y="16" text-anchor="middle">' + fmtNum(lo, 3) + '</text>'
      + '<text x="' + xHi + '" y="16" text-anchor="middle">' + fmtNum(hi, 3) + '</text>'
      + '</svg>';
  }

  function shellQuoteArgv(argv) {
    if (!Array.isArray(argv)) return '';
    return argv.map(arg => {
      const s = String(arg == null ? '' : arg);
      if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
      return "'" + s.replace(/'/g, "'\\''") + "'";
    }).join(' ');
  }

  function outcomesHtml(run, job, outcomes) {
    const r = run || {};
    const j = job || {};
    const out = outcomes || {};
    const procObj = out.process || {};
    const ingObj = out.ingestion || out.metric_ingestion || out.metrics || {};
    const capObj = out.capture || out.artifact_capture || out.artifacts || {};
    const pubObj = out.publication || out.sink || {};

    const procState = procObj.run_status || procObj.status || r.status || j.status || 'unknown';
    const exitCode = procObj.exit_code != null ? procObj.exit_code : j.exit_code;
    const procLabel = exitCode != null ? procState + ' (' + exitCode + ')' : procState;

    const ingErr = ingObj.error || r.ingestion_error;
    const ingState = ingErr ? 'error' : (ingObj.status || ingObj.ingestion || r.ingestion || 'none');

    const capErr = capObj.error || r.capture_error;
    const rawCapStatus = capObj.status || (r.capture && r.capture.status) || null;
    const capState = (capErr || rawCapStatus === 'error' || rawCapStatus === 'failed')
      ? 'failed'
      : (rawCapStatus || ((capObj.captured || r.capture) ? 'captured' : 'none'));

    const sinkMap = pubObj.sinks || pubObj.sink_status || r.sink_status || {};
    const sinkStatuses = Object.values(sinkMap).map(v => (v && typeof v === 'object' ? v.status : v)).filter(Boolean);
    const mlflowErr = pubObj.mlflow_error || r.mlflow_error;
    const mlflowState = pubObj.mlflow || r.mlflow;
    let pubState = 'none';
    if (mlflowErr || mlflowState === 'error' || mlflowState === 'failed' || sinkStatuses.some(s => s === 'error' || s === 'failed')) {
      pubState = 'failed';
    } else if (mlflowState === 'published' || mlflowState === 'synced' || mlflowState === 'ok' || sinkStatuses.some(s => s === 'published' || s === 'synced' || s === 'ok')) {
      pubState = 'published';
    } else if (mlflowState && mlflowState !== 'disabled' && mlflowState !== 'skipped' && mlflowState !== 'none') {
      pubState = String(mlflowState);
    } else if (sinkStatuses.length > 0) {
      pubState = String(sinkStatuses[0]);
    }

    const cells = [
      { k: 'Process', s: procState, l: procLabel },
      { k: 'Metrics', s: ingState, l: ingState },
      { k: 'Artifacts', s: capState, l: capState },
      { k: 'Sink', s: pubState, l: pubState },
    ];
    return '<div class="outcomes-strip">'
      + cells.map(c =>
        '<div class="outcome-cell"><div class="outcome-k">' + esc(c.k) + '</div>'
        + '<div class="outcome-v">' + statusHtml(c.s, c.l) + '</div></div>'
      ).join('')
      + '</div>';
  }

  function startVisibilityPoll(fn, intervalMs) {
    let timer = null;
    let stopped = false;
    let inFlight = false;
    const isHidden = () => {
      try { return typeof document !== 'undefined' && document.visibilityState === 'hidden'; } catch { return false; }
    };
    const runOnce = async () => {
      if (stopped || tornDown || isHidden() || inFlight) return;
      inFlight = true;
      try { await fn(); } catch {}
      finally { inFlight = false; }
      schedule();
    };
    const schedule = () => {
      if (stopped || tornDown || inFlight) return;
      if (timer) { clearTimeout(timer); activeTimers.delete(timer); timer = null; }
      if (isHidden()) return;
      timer = setTimeout(() => {
        activeTimers.delete(timer);
        timer = null;
        void runOnce();
      }, intervalMs);
      activeTimers.add(timer);
    };
    const onVis = () => {
      if (stopped || tornDown) return;
      if (!isHidden() && !timer && !inFlight) {
        void runOnce();
      }
    };
    try {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVis);
      }
    } catch {}
    let unreg = () => {};
    const stop = () => {
      stopped = true;
      unreg();
      if (timer) { clearTimeout(timer); activeTimers.delete(timer); timer = null; }
      try {
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVis);
        }
      } catch {}
    };
    unreg = registerCleanup(stop);
    schedule();
    return stop;
  }

  async function requestDisplayMode(mode) {
    const nextMode = mode || (hostContext.displayMode === 'fullscreen' ? 'inline' : 'fullscreen');
    try {
      const res = await request('ui/request-display-mode', { mode: nextMode });
      applyDisplayMode((res && res.mode) || nextMode);
      return true;
    } catch {
      return false;
    }
  }

  function bindExpandButton(btnId) {
    const btn = document.getElementById(btnId);
    if (!btn || typeof btn.addEventListener !== 'function') return;
    const sync = () => {
      const modes = hostContext.availableDisplayModes || [];
      const supported = modes.length === 0 || modes.includes('fullscreen');
      btn.style.display = supported ? 'inline-block' : 'none';
      const isFull = hostContext.displayMode === 'fullscreen';
      btn.textContent = isFull ? '⤡' : '⤢';
      try { btn.title = isFull ? 'Exit fullscreen' : 'Expand fullscreen'; } catch {}
    };
    listeners.context.push(sync);
    btn.addEventListener('click', () => { void requestDisplayMode(); });
    sync();
  }

  // Shared Zero-Token Run Drawer (strictly read-only app-visible tools)
  let drawerSeq = 0;
  let drawerState = { runId: null, studyId: null, projectRoot: null, tab: 'overview', showData: null };
  let lastModelContextText = null;

  function sanitizeScalarId(v) {
    if (typeof v !== 'string' && typeof v !== 'number') return '';
    const cleaned = String(v).trim().replace(/[^A-Za-z0-9._:-]/g, '');
    return cleaned.slice(0, 96);
  }

  function sanitizeIdList(list, maxItems) {
    if (!Array.isArray(list)) return { ids: [], omitted: 0 };
    const cap = maxItems || 64;
    const out = [];
    const seen = new Set();
    let totalUnique = 0;
    for (const item of list) {
      const id = sanitizeScalarId(item);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      totalUnique += 1;
      if (out.length < cap) out.push(id);
    }
    return { ids: out, omitted: Math.max(0, totalUnique - out.length) };
  }

  async function updateModelContext(ctx) {
    if (tornDown || !ctx || typeof ctx !== 'object') return false;
    const parts = [];
    const view = sanitizeScalarId(ctx.view);
    const studyId = sanitizeScalarId(ctx.study_id);
    const runId = sanitizeScalarId(ctx.run_id);
    const tab = sanitizeScalarId(ctx.tab);
    const metric = sanitizeScalarId(ctx.metric);
    if (view) parts.push('view=' + view);
    if (studyId) parts.push('study_id=' + studyId);
    if (runId) parts.push('run_id=' + runId);
    if (tab) parts.push('tab=' + tab);
    if (metric) parts.push('metric=' + metric);
    if (parts.length === 0) return false;
    const text = 'MLStack UI focus: ' + parts.join(' ');
    if (text === lastModelContextText) return true;
    lastModelContextText = text;
    try {
      await request('ui/update-model-context', { content: [{ type: 'text', text }] });
      return true;
    } catch {
      return false;
    }
  }

  function buildTemplatedPrompt(templateKey, params) {
    const p = params || {};
    const runId = sanitizeScalarId(p.run_id);
    const studyId = sanitizeScalarId(p.study_id);
    const baseInfo = sanitizeIdList(p.baseline_run_ids, 64);
    const candInfo = sanitizeIdList(p.candidate_run_ids, 64);
    const agg = sanitizeScalarId(p.aggregation);
    switch (templateKey) {
      case 'diagnose_run':
        if (!runId) return null;
        return 'Diagnose run ' + runId + (studyId ? ' in study ' + studyId : '')
          + ' using mlstack_run_diagnostics and mlstack_logs.';
      case 'replicate_candidate':
        if (!runId) return null;
        return 'Propose paired confirmation replicates for candidate run ' + runId
          + (studyId ? ' in study ' + studyId : '') + ' to strengthen statistical evidence.';
      case 'explain_comparison': {
        if (baseInfo.ids.length === 0 || candInfo.ids.length === 0) return null;
        const baseStr = baseInfo.ids.join(', ') + (baseInfo.omitted > 0 ? ' [+' + baseInfo.omitted + ' more omitted; fetch full groups first]' : '');
        const candStr = candInfo.ids.join(', ') + (candInfo.omitted > 0 ? ' [+' + candInfo.omitted + ' more omitted; fetch full groups first]' : '');
        return 'Review the statistical comparison' + (studyId ? ' in study ' + studyId : '')
          + (agg ? ' (aggregation=' + agg + ')' : '')
          + ' (baseline: ' + baseStr + ' vs candidate: ' + candStr
          + ') and recommend whether to promote, run more paired seeds, or discard.';
      }
      case 'review_decision':
        if (!studyId) return null;
        return 'Review the morning-after decision report for study ' + studyId
          + (runId ? ' (candidate ' + runId + ')' : '')
          + ' and summarize evidence, caveats, and trade-offs before I decide on apply.';
      default:
        return null;
    }
  }

  async function sendTemplatedMessage(templateKey, params, btnEl) {
    const text = buildTemplatedPrompt(templateKey, params);
    if (!text) return { sent: false, copied: false, text: null };
    const origLabel = btnEl ? btnEl.textContent : '';
    if (btnEl) { btnEl.disabled = true; btnEl.textContent = 'Sending…'; }
    try {
      const res = await request('ui/message', { role: 'user', content: [{ type: 'text', text }] });
      if (res && res.isError === true) {
        throw new Error('Host rejected ui/message');
      }
      if (btnEl) {
        btnEl.textContent = 'Sent';
        setTimeout(() => { btnEl.textContent = origLabel; btnEl.disabled = false; }, 1400);
      }
      return { sent: true, copied: false, text };
    } catch {
      let copied = false;
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
          copied = true;
        }
      } catch {}
      if (btnEl) {
        btnEl.textContent = copied ? 'Copied prompt' : origLabel;
        setTimeout(() => { btnEl.textContent = origLabel; btnEl.disabled = false; }, 1600);
      }
      return { sent: false, copied, text };
    }
  }

  function ensureDrawerEl() {
    let el = document.getElementById('mlstack-run-drawer');
    if (!el && typeof document.createElement === 'function' && document.body && typeof document.body.appendChild === 'function') {
      el = document.createElement('section');
      el.id = 'mlstack-run-drawer';
      el.className = 'mlstack-drawer';
      el.style.display = 'none';
      document.body.appendChild(el);
    }
    return el;
  }

  function closeDrawer() {
    drawerSeq += 1;
    drawerState.runId = null;
    const el = document.getElementById('mlstack-run-drawer');
    if (el) { el.style.display = 'none'; el.innerHTML = ''; }
    reportHeight();
  }

  function renderDrawerMiniCurve(seriesList) {
    const valid = (seriesList || []).filter(s => Array.isArray(s.points) && s.points.length > 0);
    if (valid.length === 0) return '<div class="muted">No metric points recorded yet.</div>';
    const s = valid[0];
    const W = 500, H = 135, PL = 12, PR = 54, PT = 10, PB = 22;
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
      grid += '<text x="' + (W - PR + 6) + '" y="' + (Number(y) + 3) + '" text-anchor="start">' + fmtNum(val, 3) + '</text>';
    }
    const pts = s.points.map(p => sx(p.step).toFixed(1) + ',' + sy(p.value).toFixed(1)).join(' ');
    const last = s.points[s.points.length - 1];
    return '<div class="muted mono" style="margin-bottom:4px">' + esc(s.metric || 'metric') + ' · latest ' + fmtNum(last.value, 4) + ' @ step ' + esc(last.step) + '</div>'
      + '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;display:block">'
      + grid
      + '<polyline fill="none" stroke="var(--accent)" stroke-width="2" points="' + pts + '" />'
      + '<circle cx="' + sx(last.step).toFixed(1) + '" cy="' + sy(last.value).toFixed(1) + '" r="3" fill="var(--accent)" />'
      + '</svg>';
  }

  async function renderDrawerTab(tab, seq) {
    const bodyEl = document.getElementById('mlstack-drawer-body');
    if (!bodyEl || seq !== drawerSeq) return;
    drawerState.tab = tab;
    const drawerEl = ensureDrawerEl();
    if (drawerEl && typeof drawerEl.querySelectorAll === 'function') {
      drawerEl.querySelectorAll('.drawer-tab').forEach(b => {
        if (b.getAttribute('data-tab') === tab) b.classList.add('active');
        else b.classList.remove('active');
      });
    }
    const runId = drawerState.runId;
    const baseArgs = drawerState.projectRoot ? { project_root: drawerState.projectRoot } : {};
    bodyEl.innerHTML = '<div class="muted mono">Loading ' + esc(tab) + '…</div>';
    try {
      if (tab === 'overview') {
        const show = drawerState.showData || await callTool('mlstack_run_show', { ...baseArgs, run_id: runId });
        if (seq !== drawerSeq) return;
        drawerState.showData = show;
        if (!drawerState.studyId && show && (show.study_id || (show.run && show.run.study_id))) {
          drawerState.studyId = show.study_id || show.run.study_id;
        }
        const run = (show && show.run) || {};
        const job = (show && show.job) || null;
        const diag = run.diagnostics || {};
        const flags = Array.isArray(diag.flags) ? diag.flags : [];
        const cmd = run.spec && Array.isArray(run.spec.command) ? shellQuoteArgv(run.spec.command) : '—';
        bodyEl.innerHTML =
          outcomesHtml(run, job, show && show.outcomes)
          + '<div class="mono muted" style="margin:4px 0">cmd: ' + esc(cmd) + '</div>'
          + (run.provenance && run.provenance.source_digest
            ? '<div class="mono muted">digest: ' + esc(String(run.provenance.source_digest).slice(0, 12)) + ' · epoch v' + esc(run.protocol_epoch || 1) + '</div>'
            : '')
          + (flags.length > 0
            ? '<div style="margin-top:6px">' + flags.map(f => '<span class="badge warn" style="margin-right:4px">' + esc(f) + '</span>').join('') + '</div>'
            : '');
      } else if (tab === 'curve') {
        const res = await callTool('mlstack_run_metrics', { ...baseArgs, run_ids: [runId], max_points: 120 });
        if (seq !== drawerSeq) return;
        bodyEl.innerHTML = renderDrawerMiniCurve(res && res.series);
      } else if (tab === 'diagnostics') {
        const res = await callTool('mlstack_run_diagnostics', { ...baseArgs, run_id: runId });
        if (seq !== drawerSeq) return;
        const diag = (res && res.diagnostics) || {};
        const flags = Array.isArray(diag.flags) ? diag.flags : [];
        const slices = res && res.error_slices_summary && Array.isArray(res.error_slices_summary.slices)
          ? res.error_slices_summary.slices
          : [];
        let html = flags.length > 0
          ? '<div style="margin-bottom:6px">' + flags.map(f => '<span class="badge warn" style="margin-right:4px">' + esc(f) + '</span>').join('') + '</div>'
          : '<div class="muted" style="margin-bottom:6px">No diagnostic warning flags.</div>';
        if (slices.length > 0) {
          html += '<table><thead><tr><th>Slice</th><th>Metric</th><th>Value</th><th>Count</th></tr></thead><tbody>'
            + slices.slice(0, 8).map(s =>
              '<tr><td class="mono">' + esc(s.slice || s.name || '—') + '</td><td class="mono">' + esc(s.metric || '—') + '</td><td class="num">' + fmtNum(s.value, 4) + '</td><td class="num">' + esc(s.count ?? '—') + '</td></tr>'
            ).join('')
            + '</tbody></table>';
        } else {
          html += '<div class="muted mono">No error slices recorded for this run.</div>';
        }
        bodyEl.innerHTML = html;
      } else if (tab === 'logs') {
        const res = await callTool('mlstack_logs', { ...baseArgs, run_id: runId, tail_bytes: 16384 });
        if (seq !== drawerSeq) return;
        const parts = [];
        if (res && res.stdout && res.stdout.text) parts.push('=== stdout ===\\n' + res.stdout.text);
        if (res && res.stderr && res.stderr.text) parts.push('=== stderr ===\\n' + res.stderr.text);
        if (res && res.supervisor && res.supervisor.text) parts.push('=== supervisor ===\\n' + res.supervisor.text);
        const txt = parts.length > 0 ? parts.join('\\n\\n') : '(no logs yet)';
        bodyEl.innerHTML = '<div class="untrusted-frame"><div class="untrusted-bar"><span>untrusted_output · run logs</span><span>' + esc(runId) + '</span></div>'
          + '<pre class="untrusted-pre">' + esc(txt) + '</pre></div>';
      } else if (tab === 'diff') {
        const res = await callTool('mlstack_run_diff', { ...baseArgs, run_id: runId });
        if (seq !== drawerSeq) return;
        const patch = (res && res.patch) || '';
        const lines = patch ? String(patch).split('\\n').slice(0, 200) : [];
        const rendered = lines.length === 0
          ? '<div class="muted" style="padding:8px">No diff captured for this run.</div>'
          : '<pre class="untrusted-pre">' + lines.map(l => {
              const s = esc(l);
              if (l.startsWith('+') && !l.startsWith('+++')) return '<span class="diff-add">' + s + '</span>';
              if (l.startsWith('-') && !l.startsWith('---')) return '<span class="diff-del">' + s + '</span>';
              if (l.startsWith('@@')) return '<span class="diff-hunk">' + s + '</span>';
              return s;
            }).join('\\n') + '</pre>';
        bodyEl.innerHTML = '<div class="untrusted-frame"><div class="untrusted-bar"><span>untrusted_output · run diff</span><span>' + esc(runId) + '</span></div>' + rendered + '</div>';
      } else if (tab === 'events') {
        const res = await callTool('mlstack_events', { ...baseArgs, aggregate_id: runId, run_id: runId, limit: 25 });
        if (seq !== drawerSeq) return;
        const evs = (res && Array.isArray(res.events) ? res.events : []);
        bodyEl.innerHTML = evs.length === 0
          ? '<div class="muted">No events recorded for this run.</div>'
          : '<div class="untrusted-frame"><div class="untrusted-bar"><span>untrusted_output · run events</span><span>' + esc(runId) + '</span></div>'
            + '<table><thead><tr><th>Seq</th><th>Type</th><th>Time</th></tr></thead><tbody>'
            + evs.map(e => '<tr><td class="num">' + esc(e.seq) + '</td><td class="mono">' + esc(e.type || e.kind || '') + '</td><td class="mono muted">' + esc(e.created_at || e.ts || '') + '</td></tr>').join('')
            + '</tbody></table></div>';
      }
    } catch (err) {
      if (seq !== drawerSeq) return;
      bodyEl.innerHTML = '<div class="notice err">' + esc((err && err.message) || String(err)) + '</div>';
    }
    reportHeight();
  }

  async function inspectRun(runId, opts) {
    if (!runId) return;
    const el = ensureDrawerEl();
    if (!el) return;
    const seq = ++drawerSeq;
    const o = opts || {};
    drawerState = { runId, studyId: o.studyId || null, projectRoot: o.projectRoot || null, tab: o.tab || 'overview', showData: null };
    void updateModelContext({ view: 'run-drawer', study_id: drawerState.studyId, run_id: runId, tab: drawerState.tab });
    el.style.display = 'block';
    el.innerHTML =
      '<div class="hdr" style="margin-bottom:4px">'
      + '<div class="hdr-title"><span class="sec-title">Run Inspector</span> <span class="mono">' + esc(runId) + '</span></div>'
      + '<div class="hdr-actions">'
      + '<button id="mlstack-drawer-ask" class="btn" type="button">Ask agent to diagnose</button>'
      + '<button id="mlstack-drawer-close" class="btn btn-icon" type="button" aria-label="Close run inspector">×</button>'
      + '</div>'
      + '</div>'
      + '<div class="drawer-tabs">'
      + ['overview', 'curve', 'diagnostics', 'logs', 'diff', 'events'].map(t =>
          '<button class="drawer-tab' + (t === drawerState.tab ? ' active' : '') + '" data-tab="' + t + '" type="button">' + t + '</button>'
        ).join('')
      + '</div>'
      + '<div id="mlstack-drawer-body"><div class="muted mono">Loading…</div></div>';
    const closeBtn = document.getElementById('mlstack-drawer-close');
    if (closeBtn) closeBtn.addEventListener('click', () => closeDrawer());
    const askBtn = document.getElementById('mlstack-drawer-ask');
    if (askBtn) {
      askBtn.addEventListener('click', () => {
        void sendTemplatedMessage('diagnose_run', { run_id: drawerState.runId, study_id: drawerState.studyId }, askBtn);
      });
    }
    if (typeof el.querySelectorAll === 'function') {
      el.querySelectorAll('.drawer-tab').forEach(btn => {
        btn.addEventListener('click', () => {
          const t = btn.getAttribute('data-tab');
          if (t) {
            const tabSeq = ++drawerSeq;
            void updateModelContext({ view: 'run-drawer', study_id: drawerState.studyId, run_id: drawerState.runId, tab: t });
            void renderDrawerTab(t, tabSeq);
          }
        });
      });
    }
    try { if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' }); } catch {}
    reportHeight();
    await renderDrawerTab(drawerState.tab, seq);
  }

  async function init(appName) {
    try {
      const res = await request('ui/initialize', {
        protocolVersion: PROTOCOL,
        appInfo: { name: appName, version: '2.0.0' },
        appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
      });
      if (res && res.hostContext) {
        if (res.hostContext.theme) applyTheme(res.hostContext.theme);
        let contextChanged = false;
        if (Array.isArray(res.hostContext.availableDisplayModes)) {
          hostContext.availableDisplayModes = res.hostContext.availableDisplayModes;
          contextChanged = true;
        }
        if (res.hostContext.displayMode) {
          applyDisplayMode(res.hostContext.displayMode);
        } else if (contextChanged) {
          notifyContext();
        }
      }
      notify('ui/notifications/initialized', {});
    } catch {}
    reportHeight();
  }

  async function callTool(name, args) {
    const res = await request('tools/call', { name, arguments: args });
    if (res && res.isError) {
      const parsed = parseToolPayload(res);
      throw new Error((parsed && parsed.error) || 'Tool call failed');
    }
    return parseToolPayload(res);
  }

  function onToolInput(fn) {
    listeners.input.push(fn);
    if (lastInput) fn(lastInput);
  }
  function onToolResult(fn) {
    listeners.result.push(fn);
    if (lastResult) fn(parseToolPayload(lastResult), lastResult);
  }

  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => reportHeight());
    const target = document.body || document.documentElement;
    if (target) resizeObserver.observe(target);
  }

  return {
    init,
    callTool,
    onToolInput,
    onToolResult,
    reportHeight,
    requestDisplayMode,
    bindExpandButton,
    registerCleanup,
    startVisibilityPoll,
    updateModelContext,
    sendTemplatedMessage,
    inspectRun,
    closeDrawer,
    esc,
    fmtNum,
    shellQuoteArgv,
    statusTone,
    glyph,
    statusHtml,
    ticksHtml,
    forestPlotSvg,
    outcomesHtml,
  };
})();
`;

export function renderMcpAppDocument(options: McpAppRenderOptions): string {
  const safeTitle = options.title
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safeTitle}</title>
<style>${BASE_CSS}${options.styles ?? ''}</style>
</head>
<body>
${options.bodyHtml}
<script>
${BRIDGE_JS}
(() => {
${options.scriptBody}
MLStackBridge.init(${JSON.stringify(options.appName)});
})();
</script>
</body>
</html>`;
}
