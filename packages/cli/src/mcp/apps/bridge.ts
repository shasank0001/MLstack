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

const BASE_CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f7f8fa;
  --surface-2: #eef1f6;
  --border: #d7dde6;
  --text: #141820;
  --muted: #576071;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.12);
  --ok: #15803d;
  --ok-soft: rgba(21, 128, 61, 0.12);
  --warn: #b45309;
  --warn-soft: rgba(180, 83, 9, 0.14);
  --err: #b91c1c;
  --err-soft: rgba(185, 28, 28, 0.12);
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
html[data-theme="dark"] {
  color-scheme: dark;
  --bg: #111318;
  --surface: #181b22;
  --surface-2: #222631;
  --border: #2e3443;
  --text: #eef2f8;
  --muted: #98a2b3;
  --accent: #60a5fa;
  --accent-soft: rgba(96, 165, 250, 0.16);
  --ok: #4ade80;
  --ok-soft: rgba(74, 222, 128, 0.14);
  --warn: #fbbf24;
  --warn-soft: rgba(251, 191, 36, 0.16);
  --err: #f87171;
  --err-soft: rgba(248, 113, 113, 0.15);
}
@media (prefers-color-scheme: dark) {
  html:not([data-theme="light"]) {
    color-scheme: dark;
    --bg: #111318;
    --surface: #181b22;
    --surface-2: #222631;
    --border: #2e3443;
    --text: #eef2f8;
    --muted: #98a2b3;
    --accent: #60a5fa;
    --accent-soft: rgba(96, 165, 250, 0.16);
    --ok: #4ade80;
    --ok-soft: rgba(74, 222, 128, 0.14);
    --warn: #fbbf24;
    --warn-soft: rgba(251, 191, 36, 0.16);
    --err: #f87171;
    --err-soft: rgba(248, 113, 113, 0.15);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 12px 14px 14px;
  font-family: var(--sans);
  font-size: 13px;
  line-height: 1.45;
  background: var(--bg);
  color: var(--text);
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
  font-size: 14px;
}
.hdr-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
}
.badge.ok { background: var(--ok-soft); color: var(--ok); border-color: transparent; }
.badge.warn { background: var(--warn-soft); color: var(--warn); border-color: transparent; }
.badge.err { background: var(--err-soft); color: var(--err); border-color: transparent; }
.badge.accent { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
.btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  border-radius: 6px;
  padding: 4px 9px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.btn:hover:not(:disabled) { background: var(--surface-2); }
.btn:disabled { opacity: 0.55; cursor: default; }
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 10px;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
  gap: 8px;
  margin-bottom: 10px;
}
.kpi {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
}
.kpi-label { font-size: 11px; color: var(--muted); }
.kpi-val { font-size: 16px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
.kpi-sub { font-size: 11px; color: var(--muted); margin-top: 2px; }
.mono { font-family: var(--mono); font-size: 12px; }
.muted { color: var(--muted); }
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); }
th { color: var(--muted); font-weight: 600; font-size: 11px; text-transform: uppercase; letter-spacing: 0.03em; }
tr:last-child td { border-bottom: none; }
.notice {
  font-size: 11.5px;
  padding: 6px 9px;
  border-radius: 6px;
  background: var(--surface-2);
  color: var(--muted);
  margin-bottom: 8px;
}
.notice.err { background: var(--err-soft); color: var(--err); }
.bar-track { height: 6px; border-radius: 999px; background: var(--surface-2); overflow: hidden; margin-top: 5px; }
.bar-fill { height: 100%; background: var(--accent); border-radius: 999px; }
select {
  background: var(--surface);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 3px 7px;
  font-size: 12px;
}
svg text { fill: var(--muted); font-family: var(--sans); font-size: 10px; }
`;

const BRIDGE_JS = `
const MLStackBridge = (() => {
  const PROTOCOL = ${JSON.stringify(MCP_APP_PROTOCOL_VERSION)};
  let nextId = 1;
  const pending = new Map();
  const listeners = { input: [], result: [], theme: [] };
  let lastInput = null;
  let lastResult = null;

  function applyTheme(theme) {
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.setAttribute('data-theme', theme);
      for (const fn of listeners.theme) fn(theme);
    }
  }

  try {
    const initial = new URLSearchParams(location.search).get('t3-color-scheme');
    if (initial === 'dark' || initial === 'light') applyTheme(initial);
  } catch {}

  function post(msg) {
    try { window.parent.postMessage(msg, '*'); } catch {}
  }

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Host request timed out: ' + method));
      }, 15000);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      post({ jsonrpc: '2.0', id, method, params });
    });
  }

  function notify(method, params) {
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

  window.addEventListener('message', (event) => {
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
    if (msg.method === 'ui/resource-teardown' && msg.id !== undefined) {
      post({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'ui/notifications/host-context-changed') {
      applyTheme(msg.params && msg.params.theme);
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
  });

  function reportHeight() {
    const h = Math.max(120, Math.min(1800, Math.ceil(document.documentElement.scrollHeight + 4)));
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
    if (status === 'completed' || status === 'active' || status === 'comparable' || status === 'pass') return 'ok';
    if (status === 'proposed' || status === 'paused' || status === 'pending' || status === 'approved') return 'warn';
    if (status === 'failed' || status === 'stopped' || status === 'cancelled' || status === 'error') return 'err';
    return 'accent';
  }

  async function init(appName) {
    try {
      const res = await request('ui/initialize', {
        protocolVersion: PROTOCOL,
        appInfo: { name: appName, version: '2.0.0' },
        appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
      });
      if (res && res.hostContext && res.hostContext.theme) {
        applyTheme(res.hostContext.theme);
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
    const ro = new ResizeObserver(() => reportHeight());
    ro.observe(document.documentElement);
  }

  return { init, callTool, onToolInput, onToolResult, reportHeight, esc, fmtNum, statusTone };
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
