import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildIsolatedCsp,
  buildIsolatedVisualizationSrcDoc,
  IsolatedHtmlFrame,
  MAX_ISOLATED_HTML_BYTES,
} from '../src/components/IsolatedHtmlFrame.js';
import { RichText } from '../src/components/RichText.js';
import { StudyReportHost } from '../src/components/StudyReportHost.js';

test('buildIsolatedVisualizationSrcDoc enforces strict zero-network CSP, strips untrusted CSP/base tags, and injects host theme variables', () => {
  const malicious = `<!doctype html><html><head>
    <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'">
    <base href="https://evil.example/">
    <title>Chart</title>
  </head><body><h1>Hello</h1></body></html>`;

  const staticDoc = buildIsolatedVisualizationSrcDoc(malicious, { theme: 'dark', allowScripts: false });
  assert.equal(staticDoc.error, undefined);
  assert.doesNotMatch(staticDoc.srcDoc, /unsafe-eval/i, 'untrusted CSP meta must be stripped');
  assert.doesNotMatch(staticDoc.srcDoc, /<base\b/i, 'untrusted <base> tag must be stripped');
  assert.match(staticDoc.srcDoc, /default-src 'none'/);
  assert.doesNotMatch(staticDoc.srcDoc, /script-src/, 'static CSP must forbid scripts');
  assert.match(staticDoc.srcDoc, /data-mlstack-host-theme="dark"/);
  assert.match(staticDoc.srcDoc, /--chart-1:\s*#ff7a3d/);

  const interactiveDoc = buildIsolatedVisualizationSrcDoc(malicious, {
    theme: 'light',
    allowScripts: true,
    nonce: 'nonce123',
  });
  assert.equal(interactiveDoc.error, undefined);
  assert.match(interactiveDoc.srcDoc, /script-src 'unsafe-inline'/);
  assert.match(interactiveDoc.srcDoc, /data-mlstack-host-theme="light"/);
  assert.match(interactiveDoc.srcDoc, /--chart-1:\s*#b8461b/);
  assert.match(interactiveDoc.srcDoc, /mlstack:html-height/);

  const empty = buildIsolatedVisualizationSrcDoc('   ');
  assert.match(empty.error ?? '', /Empty HTML/i);

  const oversized = buildIsolatedVisualizationSrcDoc('a'.repeat(MAX_ISOLATED_HTML_BYTES + 16));
  assert.match(oversized.error ?? '', /exceeds 512 KiB/i);
  assert.equal(buildIsolatedCsp(false).includes('script-src'), false);
  assert.equal(buildIsolatedCsp(true).includes("default-src 'none'"), true);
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

test('StudyReportHost renders collapsed lazily by default without eager fetch', () => {
  let called = 0;
  const markup = renderToStaticMarkup(
    <StudyReportHost
      studyId="study-1"
      theme="dark"
      onFetchStudyReportHtml={async () => {
        called += 1;
        return {
          study_id: 'study-1',
          html: '<!doctype html><html><body>ok</body></html>',
          evidence_digest: 'a'.repeat(64),
          generated_at: '2026-12-25T00:00:00.000Z',
          saved_reports: [],
        };
      }}
    />,
  );
  assert.match(markup, /Standalone HTML Research Report/);
  assert.equal(called, 0);
});
