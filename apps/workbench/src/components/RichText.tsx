import { Children, isValidElement, memo, useEffect, useState, type ReactNode } from 'react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import highlight from 'highlight.js/lib/core';
import python from 'highlight.js/lib/languages/python';
import bash from 'highlight.js/lib/languages/bash';
import json from 'highlight.js/lib/languages/json';
import typescript from 'highlight.js/lib/languages/typescript';
import { IsolatedHtmlFrame } from './IsolatedHtmlFrame.js';

highlight.registerLanguage('python', python);
highlight.registerLanguage('bash', bash);
highlight.registerLanguage('json', json);
highlight.registerLanguage('typescript', typescript);
highlight.registerAliases(['js', 'javascript'], { languageName: 'typescript' });

function readActiveTheme(): 'dark' | 'light' {
  if (typeof document === 'undefined') return 'dark';
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

function MlstackHtmlBlock({ html }: { html: string }) {
  const [theme, setTheme] = useState<'dark' | 'light'>(readActiveTheme);
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const obs = new MutationObserver(() => setTheme(readActiveTheme()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);
  return (
    <div style={{ margin: '10px 0' }}>
      <IsolatedHtmlFrame
        html={html}
        title="MLStack Visualization"
        theme={theme}
        allowScripts={true}
        downloadVerbatim={false}
        defaultHeight={420}
        downloadFileName="mlstack-visualization.html"
        showSourceToggle={true}
      />
    </div>
  );
}

export function Copy({ text }: { text: string }) {
  const [label, setLabel] = useState('Copy');
  useEffect(() => {
    if (label === 'Copy') return;
    const timer = setTimeout(() => setLabel('Copy'), 2500);
    return () => clearTimeout(timer);
  }, [label]);
  return <button type="button" aria-live="polite" onClick={async () => {
    try {
      await navigator.clipboard.writeText(text);
      setLabel('Copied');
    } catch {
      setLabel('Select and copy manually');
    }
  }}>{label}</button>;
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const code = Children.only(children);
  if (!isValidElement<{ className?: string; children?: string }>(code)) return <pre>{children}</pre>;
  const language = /^language-([a-z0-9_-]+)$/i.exec(code.props.className ?? '')?.[1];
  const text = String(code.props.children ?? '').replace(/\n$/, '');

  // Render agent-generated `mlstack-html` visualizations in a zero-network, opaque-origin sandboxed iframe.
  if (language?.toLowerCase() === 'mlstack-html') {
    return <MlstackHtmlBlock html={text} />;
  }

  // Only highlight.js escaped output for registered grammars reaches this sink.
  const html = language && text.length < 32000 && highlight.getLanguage(language)
    ? highlight.highlight(text, { language, ignoreIllegals: true }).value : null;
  return <section className="snippet">
    <div>{language ?? 'text'}<Copy text={text} /></div>
    <pre>{html ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{text}</code>}</pre>
  </section>;
}

const plugins = [gfm];
export const RichText = memo(function RichText({ text }: { text: string }) {
  return <Markdown skipHtml remarkPlugins={plugins}
    allowedElements={['p','strong','em','del','ul','ol','li','blockquote','pre','code','br','hr',
      'h1','h2','h3','h4','h5','h6','table','thead','tbody','th','tr','td']}
    unwrapDisallowed components={{ pre: CodeBlock }}>{text}</Markdown>;
});
