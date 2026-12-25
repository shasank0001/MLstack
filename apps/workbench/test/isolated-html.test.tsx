import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import {
  buildIsolatedCsp,
  buildIsolatedVisualizationSrcDoc,
  IsolatedHtmlFrame,
  MAX_ISOLATED_HTML_BYTES,
  sanitizeDownloadFilename,
} from '../src/components/IsolatedHtmlFrame.js';
import { RichText } from '../src/components/RichText.js';
import { StudyReportHost } from '../src/components/StudyReportHost.js';
import type { StudyReportHtmlResponse } from '../src/types.js';

test('buildIsolatedVisualizationSrcDoc enforces strict zero-network CSP, strips untrusted meta/base tags, and prevents comment/script smuggling', () => {
  const malicious = `<!doctype html><html><head>
    <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'">
    <meta content=">" http-equiv="refresh"
      content="0;url=https://evil.example/">
    <base href="https://evil.example/">
    <title>Chart</title>
  </head><body><h1>Hello</h1></body></html>`;

  const staticDoc = buildIsolatedVisualizationSrcDoc(malicious, { theme: 'dark', allowScripts: false });
  assert.equal(staticDoc.error, undefined);
  assert.doesNotMatch(staticDoc.srcDoc, /unsafe-eval/i, 'untrusted CSP meta must be stripped');
  assert.doesNotMatch(staticDoc.srcDoc, /http-equiv\s*=\s*["']?refresh/i, 'meta refresh must be stripped');
  assert.doesNotMatch(staticDoc.srcDoc, /<base\b/i, 'untrusted <base> tag must be stripped');
  assert.match(staticDoc.srcDoc, /default-src 'none'/);
  assert.doesNotMatch(staticDoc.srcDoc, /script-src/, 'static CSP must forbid scripts');
  assert.match(staticDoc.srcDoc, /<html\b[^>]*data-theme="dark"/i);
  assert.match(staticDoc.srcDoc, /--chart-1:\s*#ff7a3d/);

  // Comment-smuggled <head> must NOT capture CSP injection inside the HTML comment
  const commentSmuggled = '<!-- <head> --><!doctype html><html><body><p>ok</p></body></html>';
  const commentOut = buildIsolatedVisualizationSrcDoc(commentSmuggled, { theme: 'light', allowScripts: false });
  const commentEnd = commentOut.srcDoc.indexOf('-->');
  const cspIdx = commentOut.srcDoc.indexOf('http-equiv="Content-Security-Policy"');
  assert.ok(cspIdx > commentEnd, 'CSP meta must be injected outside leading HTML comments');

  // Script-literal <head> and </body> smuggling must wrap safely and insert height reporter at the final </body>
  const scriptSmuggled = '<script>const s = "<head></body>";</script><p>hi</p>';
  const scriptOut = buildIsolatedVisualizationSrcDoc(scriptSmuggled, {
    theme: 'light',
    allowScripts: true,
    nonce: 'nonce123',
  });
  assert.ok(scriptOut.srcDoc.startsWith('<!doctype html><html lang="en" data-theme="light"><head>'));
  assert.ok(scriptOut.srcDoc.includes('const s = "<head></body>";'), 'inline JS string literal must not be corrupted');
  assert.doesNotMatch(scriptOut.srcDoc, /ro\.observe\(document\.documentElement\)/, 'must observe body only to avoid resize loop');
  assert.match(scriptOut.srcDoc, /ro\.observe\(document\.body\)/);
  assert.match(scriptOut.srcDoc, /mlstack:html-height/);

  const empty = buildIsolatedVisualizationSrcDoc('   ');
  assert.match(empty.error ?? '', /Empty HTML/i);

  const oversized = buildIsolatedVisualizationSrcDoc('a'.repeat(MAX_ISOLATED_HTML_BYTES + 16));
  assert.match(oversized.error ?? '', /exceeds 512 KiB/i);
  assert.equal(buildIsolatedCsp(false).includes('script-src'), false);
  assert.equal(buildIsolatedCsp(true).includes("default-src 'none'"), true);
  assert.equal(sanitizeDownloadFilename('../../evil:name.html'), 'evil-name.html');
});

test('IsolatedHtmlFrame renders opaque-origin sandboxed iframe without allow-same-origin or popups', () => {
  const staticMarkup = renderToStaticMarkup(
    <IsolatedHtmlFrame
      html="<!doctype html><html><body><p>Report</p></body></html>"
      title="Study Report"
      theme="dark"
      allowScripts={false}
      downloadFileName="report.html"
    />,
  );
  assert.match(staticMarkup, /<iframe\b/);
  assert.match(staticMarkup, /sandbox=""/);
  assert.match(staticMarkup, /referrerPolicy="no-referrer"|referrerpolicy="no-referrer"/i);
  assert.doesNotMatch(staticMarkup, /allow-same-origin/i);
  assert.doesNotMatch(staticMarkup, /allow-top-navigation/i);
  assert.doesNotMatch(staticMarkup, /allow-popups/i);
  assert.doesNotMatch(staticMarkup, /allow-forms/i);
  assert.match(staticMarkup, /Download HTML/);

  const interactiveMarkup = renderToStaticMarkup(
    <IsolatedHtmlFrame
      html="<div>Interactive</div>"
      title="Agent Visual"
      theme="light"
      allowScripts={true}
      showSourceToggle={true}
    />,
  );
  assert.match(interactiveMarkup, /sandbox="allow-scripts"/);
  assert.doesNotMatch(interactiveMarkup, /allow-same-origin/i);
  assert.match(interactiveMarkup, /View HTML/);
});

test('RichText renders fenced mlstack-html blocks via IsolatedHtmlFrame while stripping raw HTML', () => {
  const md = [
    'Here is the paired comparison:',
    '',
    '```mlstack-html',
    '<!doctype html><html><body><h1>+2.89 pp</h1></body></html>',
    '```',
    '',
    '<script>window.pwned = true;</script>',
  ].join('\n');

  const markup = renderToStaticMarkup(<RichText text={md} />);
  assert.match(markup, /isolated-html-host/);
  assert.match(markup, /sandbox="allow-scripts"/);
  assert.doesNotMatch(markup, /allow-same-origin/i);
  assert.doesNotMatch(markup, /<script>window\.pwned/i);
});

test('StudyReportHost avoids refetch on parent re-render, drops stale responses across study switches, and hides save in remoteMonitor', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevAct = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;
  (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = dom.window.HTMLElement;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    let fetchCount = 0;
    const pending: Array<{ studyId: string; resolve: (v: StudyReportHtmlResponse) => void; signal?: AbortSignal }> = [];
    const makeFetcher = () => (studyId: string, signal?: AbortSignal) => {
      fetchCount += 1;
      return new Promise<StudyReportHtmlResponse>(resolve => {
        pending.push({ studyId, resolve, signal });
      });
    };

    await act(async () => {
      root.render(
        <StudyReportHost
          studyId="study-A"
          theme="dark"
          remoteMonitor={true}
          onFetchStudyReportHtml={makeFetcher()}
          onSaveStudyReportSnapshot={async () => {
            throw new Error('should not be available in remoteMonitor');
          }}
        />,
      );
    });
    assert.equal(fetchCount, 0, 'collapsed StudyReportHost must not fetch eagerly');

    // Open <details>
    const details = container.querySelector('details')!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new dom.window.Event('toggle'));
    });
    assert.equal(fetchCount, 1);

    // Resolve study-A
    await act(async () => {
      pending[0]!.resolve({
        study_id: 'study-A',
        html: '<!doctype html><html><body>Report A</body></html>',
        evidence_digest: 'a'.repeat(64),
        generated_at: '2026-12-25T00:00:00.000Z',
        saved_reports: [],
      });
    });
    assert.match(container.textContent ?? '', /aaaaaaaaaaaa/);
    assert.equal(container.querySelector('input[aria-label="Snapshot name"]'), null, 'remoteMonitor must hide snapshot save input');

    // Re-render parent with a brand-new callback reference: MUST NOT refetch or unmount iframe!
    await act(async () => {
      root.render(
        <StudyReportHost
          studyId="study-A"
          theme="light"
          remoteMonitor={true}
          onFetchStudyReportHtml={makeFetcher()}
        />,
      );
    });
    assert.equal(fetchCount, 1, 'fresh callback prop must not trigger refetch loop');

    // Trigger manual Refresh on study-A, then switch immediately to study-B before study-A settles
    const refreshBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.includes('Refresh'))!;
    await act(async () => {
      refreshBtn.click();
    });
    assert.equal(fetchCount, 2);

    await act(async () => {
      root.render(
        <StudyReportHost
          studyId="study-B"
          theme="light"
          remoteMonitor={false}
          onFetchStudyReportHtml={makeFetcher()}
        />,
      );
    });
    assert.equal(fetchCount, 3);
    assert.equal(pending[1]!.signal?.aborted, true, 'manual refresh for study-A must be aborted on switch to study-B');

    // Late resolution of study-A must be dropped; study-B renders cleanly
    await act(async () => {
      pending[1]!.resolve({
        study_id: 'study-A',
        html: '<!doctype html><html><body>Stale A</body></html>',
        evidence_digest: 'a'.repeat(64),
        generated_at: '2026-12-25T00:00:00.000Z',
        saved_reports: [],
      });
      pending[2]!.resolve({
        study_id: 'study-B',
        html: '<!doctype html><html><body>Fresh B</body></html>',
        evidence_digest: 'b'.repeat(64),
        generated_at: '2026-12-25T00:00:00.000Z',
        saved_reports: [],
      });
    });
    assert.match(container.textContent ?? '', /bbbbbbbbbbbb/);
    assert.doesNotMatch(container.textContent ?? '', /aaaaaaaaaaaa/);
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
    (globalThis as unknown as { HTMLElement: unknown }).HTMLElement = prevHTMLElement;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevAct;
    dom.window.close();
  }
});
