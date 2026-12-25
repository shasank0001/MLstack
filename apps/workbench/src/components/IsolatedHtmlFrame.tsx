import React, { useEffect, useId, useMemo, useRef, useState } from 'react';

export const MAX_ISOLATED_HTML_BYTES = 512 * 1024;
export const MIN_ISOLATED_FRAME_HEIGHT = 160;
export const MAX_ISOLATED_FRAME_HEIGHT = 2400;

export interface IsolatedHtmlBuildOptions {
  theme?: 'dark' | 'light';
  allowScripts?: boolean;
  nonce?: string;
}

export interface IsolatedHtmlBuildResult {
  srcDoc: string;
  bytes: number;
  csp: string;
  error?: string;
}

export function buildIsolatedCsp(allowScripts: boolean): string {
  return allowScripts
    ? "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none';"
    : "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none';";
}

/**
 * T3-compatible `:root` theme CSS variables mapped to MLStack's Warm-Graphite (dark)
 * and Warm-Paper (light) design tokens so `ml-visualization` HTML pages render identically
 * in both T3 Code (`html_render`) and MLStack Desktop / Workbench.
 */
function buildHostThemeStyleTag(theme: 'dark' | 'light'): string {
  const vars =
    theme === 'light'
      ? `
  color-scheme: light;
  --background: #f6f5f1;
  --foreground: #1b1a17;
  --muted: #efeee9;
  --muted-foreground: #646259;
  --card: #fbfaf8;
  --card-foreground: #1b1a17;
  --popover: #ffffff;
  --popover-foreground: #1b1a17;
  --secondary: #efeee9;
  --secondary-foreground: #1b1a17;
  --border: #e2e0d9;
  --ring: #b8461b;
  --primary: #b8461b;
  --primary-foreground: #ffffff;
  --accent: #b8461b;
  --accent-foreground: #ffffff;
  --accent-surface: #f8e9e1;
  --destructive: #b42a1f;
  --destructive-foreground: #ffffff;
  --destructive-surface: #f9e6e3;
  --warning: #835900;
  --warning-foreground: #1b1a17;
  --warning-surface: #f7efd9;
  --success: #26683f;
  --success-foreground: #ffffff;
  --info: #336b87;
  --code-background: #efeee9;
  --chart-1: #b8461b;
  --chart-2: #336b87;
  --chart-3: #26683f;
  --chart-4: #835900;
  --chart-5: #75508e;
  --chart-6: #1e7173;
  --radius: 8px;
  --font-sans: "IBM Plex Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;`
      : `
  color-scheme: dark;
  --background: #111110;
  --foreground: #ecebe5;
  --muted: #1a1a18;
  --muted-foreground: #949288;
  --card: #161615;
  --card-foreground: #ecebe5;
  --popover: #1d1d1b;
  --popover-foreground: #ecebe5;
  --secondary: #1a1a18;
  --secondary-foreground: #ecebe5;
  --border: #2b2a27;
  --ring: #ff7a3d;
  --primary: #ff7a3d;
  --primary-foreground: #1a0d05;
  --accent: #ff7a3d;
  --accent-foreground: #1a0d05;
  --accent-surface: #2a1a12;
  --destructive: #f07167;
  --destructive-foreground: #1a0d05;
  --destructive-surface: #2a1716;
  --warning: #e0b343;
  --warning-foreground: #1a0d05;
  --warning-surface: #262113;
  --success: #7cc492;
  --success-foreground: #111110;
  --info: #78aec9;
  --code-background: #1a1a18;
  --chart-1: #ff7a3d;
  --chart-2: #78aec9;
  --chart-3: #7cc492;
  --chart-4: #e0b343;
  --chart-5: #b490cf;
  --chart-6: #5fb8b6;
  --radius: 8px;
  --font-sans: "IBM Plex Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono: "IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;`;

  return `<style data-mlstack-host-theme="${theme}">:root{${vars}}html,body{margin:0;background:var(--background);color:var(--foreground);font-family:var(--font-sans);}</style>`;
}

function buildHeightReporterScript(nonce: string): string {
  const safeNonce = JSON.stringify(nonce).replace(/</g, '\\u003c');
  return `<script>(function(){var n=${safeNonce};function post(){try{var h=Math.max(document.documentElement?document.documentElement.scrollHeight:0,document.body?document.body.scrollHeight:0);if(h>0&&window.parent&&window.parent!==window){window.parent.postMessage({type:"mlstack:html-height",nonce:n,height:h},"*");}}catch(e){}}if(typeof ResizeObserver==="function"){try{var ro=new ResizeObserver(post);if(document.documentElement)ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}catch(e){}}window.addEventListener("load",post);setTimeout(post,40);setTimeout(post,250);})();</script>`;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * Strip any untrusted CSP or `<base>` overrides, prepend MLStack's strict zero-network
 * CSP + host theme tokens, and optionally append a nonce-bound height reporter.
 */
export function buildIsolatedVisualizationSrcDoc(
  rawHtml: string,
  options: IsolatedHtmlBuildOptions = {},
): IsolatedHtmlBuildResult {
  const theme = options.theme === 'light' ? 'light' : 'dark';
  const allowScripts = options.allowScripts === true;
  const csp = buildIsolatedCsp(allowScripts);
  const bytes = utf8ByteLength(rawHtml);

  if (!rawHtml || !rawHtml.trim()) {
    return { srcDoc: '', bytes: 0, csp, error: 'Empty HTML visualization payload.' };
  }
  if (bytes > MAX_ISOLATED_HTML_BYTES) {
    return {
      srcDoc: '',
      bytes,
      csp,
      error: `HTML visualization exceeds ${Math.round(MAX_ISOLATED_HTML_BYTES / 1024)} KiB safety limit (${Math.round(bytes / 1024)} KiB).`,
    };
  }

  // Strip untrusted <meta http-equiv="Content-Security-Policy"> and <base> tags before injecting ours.
  const cleaned = rawHtml
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*content-security-policy\s*["']?[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '');

  const headInject =
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    buildHostThemeStyleTag(theme);
  const heightScript =
    allowScripts && options.nonce ? buildHeightReporterScript(options.nonce) : '';

  let srcDoc: string;
  if (/<head\b[^>]*>/i.test(cleaned)) {
    srcDoc = cleaned.replace(/<head\b[^>]*>/i, match => `${match}\n${headInject}`);
    if (heightScript) {
      srcDoc = /<\/body>/i.test(srcDoc)
        ? srcDoc.replace(/<\/body>/i, `${heightScript}\n</body>`)
        : `${srcDoc}\n${heightScript}`;
    }
  } else if (/<html\b[^>]*>/i.test(cleaned)) {
    srcDoc = cleaned.replace(/<html\b[^>]*>/i, match => `${match}\n<head>${headInject}</head>`);
    if (heightScript) {
      srcDoc = /<\/body>/i.test(srcDoc)
        ? srcDoc.replace(/<\/body>/i, `${heightScript}\n</body>`)
        : `${srcDoc}\n${heightScript}`;
    }
  } else {
    srcDoc = `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>${headInject}</head><body>${cleaned}${heightScript}</body></html>`;
  }

  return { srcDoc, bytes, csp };
}

export interface IsolatedHtmlFrameProps {
  html: string;
  title: string;
  theme?: 'dark' | 'light';
  /** Default false (strictest `sandbox=""` for static reports). Set true for interactive `mlstack-html` charts (`sandbox="allow-scripts"`, never `allow-same-origin`). */
  allowScripts?: boolean;
  defaultHeight?: number;
  downloadFileName?: string;
  showSourceToggle?: boolean;
  badgeText?: string;
}

export const IsolatedHtmlFrame: React.FC<IsolatedHtmlFrameProps> = ({
  html,
  title,
  theme = 'dark',
  allowScripts = false,
  defaultHeight = 460,
  downloadFileName,
  showSourceToggle = false,
  badgeText,
}) => {
  const rawId = useId();
  const nonce = useMemo(() => `mlh-${rawId.replace(/[^A-Za-z0-9]/g, '')}`, [rawId]);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [height, setHeight] = useState<number>(
    Math.max(MIN_ISOLATED_FRAME_HEIGHT, Math.min(MAX_ISOLATED_FRAME_HEIGHT, defaultHeight)),
  );
  const [showSource, setShowSource] = useState(false);

  const built = useMemo(
    () => buildIsolatedVisualizationSrcDoc(html, { theme, allowScripts, nonce }),
    [html, theme, allowScripts, nonce],
  );

  useEffect(() => {
    if (!allowScripts) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown; nonce?: unknown; height?: unknown } | null;
      if (!data || data.type !== 'mlstack:html-height' || data.nonce !== nonce) return;
      if (typeof data.height !== 'number' || !Number.isFinite(data.height)) return;
      const next = Math.max(
        MIN_ISOLATED_FRAME_HEIGHT,
        Math.min(MAX_ISOLATED_FRAME_HEIGHT, Math.ceil(data.height) + 12),
      );
      setHeight(next);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [allowScripts, nonce]);

  const handleDownload = () => {
    if (!downloadFileName || typeof URL === 'undefined' || typeof Blob === 'undefined') return;
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = downloadFileName;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (built.error) {
    return (
      <div className="panel" role="alert">
        <strong>Visualization blocked:</strong> {built.error}
      </div>
    );
  }

  // CRITICAL: NEVER add `allow-same-origin`, `allow-top-navigation`, `allow-popups`, or `allow-forms`.
  const sandboxAttr = allowScripts ? 'allow-scripts' : '';

  return (
    <section
      className="isolated-html-host"
      style={{
        border: '1px solid var(--border)',
        borderRadius: 'var(--r-2, 6px)',
        overflow: 'hidden',
        background: 'var(--surface)',
      }}
    >
      <div
        className="row"
        style={{
          justifyContent: 'space-between',
          padding: '6px 10px',
          borderBottom: '1px solid var(--border)',
          background: 'var(--surface-alt)',
          fontSize: 12,
        }}
      >
        <div className="row" style={{ gap: 8 }}>
          <strong>{title}</strong>
          <span className="badge" title="Sandboxed opaque-origin iframe with zero network access and zero Electron/API privileges">
            {badgeText ?? (allowScripts ? 'Isolated · Offline' : 'Static · Offline')}
          </span>
        </div>
        <div className="row" style={{ gap: 6 }}>
          {showSourceToggle && (
            <button
              type="button"
              className="btn-compact"
              onClick={() => setShowSource(s => !s)}
            >
              {showSource ? 'Hide HTML' : 'View HTML'}
            </button>
          )}
          {downloadFileName && (
            <button type="button" className="btn-compact" onClick={handleDownload}>
              Download HTML
            </button>
          )}
        </div>
      </div>

      <iframe
        ref={iframeRef}
        title={title}
        sandbox={sandboxAttr}
        referrerPolicy="no-referrer"
        srcDoc={built.srcDoc}
        style={{
          width: '100%',
          height: `${height}px`,
          border: 0,
          display: 'block',
          background: 'transparent',
        }}
      />

      {showSource && (
        <pre
          className="diff-box"
          style={{
            margin: 0,
            borderTop: '1px solid var(--border)',
            maxHeight: 240,
            overflow: 'auto',
          }}
        >
          {html}
        </pre>
      )}
    </section>
  );
};
