import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Columns2, Copy as CopyIcon, FileCode2, Rows2 } from 'lucide-react';
import {
  buildPierreUnsafeCss,
  getPierreBrowserSupportOverride,
  resolveDiffThemeName,
  useDiffWorkerPoolState,
} from './DiffWorkerPoolProvider.js';
import { ErrorBoundary } from './ui/ErrorBoundary.js';

export interface DiffViewProps {
  patch: string;
  defaultStyle?: 'unified' | 'split';
  theme?: 'dark' | 'light';
  maxHeight?: number | string;
  label?: string;
  showControls?: boolean;
}

type DiffViewMode = 'unified' | 'split' | 'raw';

export function supportsPierreDiffsBrowser(): boolean {
  const override = getPierreBrowserSupportOverride();
  if (override !== undefined) return override;
  if (typeof window === 'undefined' || typeof customElements === 'undefined' || typeof HTMLElement === 'undefined') {
    return false;
  }
  if (!('attachShadow' in HTMLElement.prototype)) return false;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return false;
  return true;
}

export function isUnifiedDiffText(text: string): boolean {
  if (!text.trim()) return false;
  return (
    /^diff --git /m.test(text) ||
    (/^--- /m.test(text) && /^\+\+\+ /m.test(text)) ||
    /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(text)
  );
}

// PatchDiff accepts exactly one file. Keep original byte boundaries for Raw
// and Copy, and only split canonical Git patches (never infer from hunk text).
function gitFiles(patch: string) {
  if (!patch.startsWith('diff --git ')) return [];
  const headers = [...patch.matchAll(/^diff --git (.+)$/gm)];
  if (headers.length < 2) return [];
  return headers.map((header, index) => {
    const text = patch.slice(header.index, headers[index + 1]?.index);
    const metadata = text.split(/^@@ /m, 1)[0]!;
    const target = /^\+\+\+ (.+)$/m.exec(metadata)?.[1];
    const path = target && target.trimEnd() !== '/dev/null' ? target : /^--- (.+)$/m.exec(metadata)?.[1];
    return { text, name: path?.replace(/^[ab]\//, '').trimEnd() ?? header[1]! };
  });
}

function classifyDiffLine(line: string): string {
  if (line.startsWith('diff --git ') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
    return 'diff-line diff-line-meta';
  }
  if (line.startsWith('@@')) return 'diff-line diff-line-hunk';
  if (line.startsWith('+')) return 'diff-line diff-line-add';
  if (line.startsWith('-')) return 'diff-line diff-line-del';
  return 'diff-line';
}

interface SplitRow {
  left: string | null;
  leftClass: string;
  right: string | null;
  rightClass: string;
}

function buildSplitRows(patch: string): SplitRow[] {
  const lines = patch.split('\n');
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('@@')
    ) {
      const cls = classifyDiffLine(line);
      rows.push({ left: line, leftClass: cls, right: line, rightClass: cls });
      i += 1;
      continue;
    }
    if (line.startsWith('-')) {
      const dels: string[] = [];
      const adds: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('-') && !lines[i]!.startsWith('--- ')) {
        dels.push(lines[i]!);
        i += 1;
      }
      while (i < lines.length && lines[i]!.startsWith('+') && !lines[i]!.startsWith('+++ ')) {
        adds.push(lines[i]!);
        i += 1;
      }
      const maxLen = Math.max(dels.length, adds.length);
      for (let k = 0; k < maxLen; k += 1) {
        rows.push({
          left: dels[k] ?? null,
          leftClass: dels[k] !== undefined ? 'diff-line diff-line-del' : 'diff-line diff-line-empty',
          right: adds[k] ?? null,
          rightClass: adds[k] !== undefined ? 'diff-line diff-line-add' : 'diff-line diff-line-empty',
        });
      }
      continue;
    }
    if (line.startsWith('+')) {
      rows.push({
        left: null,
        leftClass: 'diff-line diff-line-empty',
        right: line,
        rightClass: 'diff-line diff-line-add',
      });
      i += 1;
      continue;
    }
    rows.push({
      left: line,
      leftClass: 'diff-line',
      right: line,
      rightClass: 'diff-line',
    });
    i += 1;
  }
  return rows;
}

function detectThemeFromDocument(): 'dark' | 'light' {
  if (typeof document === 'undefined') return 'dark';
  return document.documentElement?.dataset?.theme === 'light' ? 'light' : 'dark';
}

const FallbackDiff: React.FC<{ patch: string; mode: DiffViewMode; maxHeight: number | string }> = ({
  patch,
  mode,
  maxHeight,
}) => {
  const splitRows = useMemo(() => (mode === 'split' ? buildSplitRows(patch) : []), [patch, mode]);

  if (mode === 'raw') {
    return (
      <pre
        className="diff-box diff-raw"
        data-testid="diff-view-raw"
        style={{ maxHeight }}
      >
        {patch}
      </pre>
    );
  }

  if (mode === 'split') {
    return (
      <div
        className="diff-fallback diff-split-wrap"
        data-testid="diff-view-fallback"
        data-diff-style="split"
        style={{ maxHeight }}
      >
        <table className="diff-split-table mono">
          <tbody>
            {splitRows.map((row, idx) => (
              <tr key={idx}>
                <td className={row.leftClass}>{row.left ?? ''}</td>
                <td className={row.rightClass}>{row.right ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  const lines = patch.split('\n');
  return (
    <div
      className="diff-fallback mono"
      data-testid="diff-view-fallback"
      data-diff-style="unified"
      style={{ maxHeight }}
    >
      {lines.map((line, idx) => (
        <div key={idx} className={classifyDiffLine(line)}>
          {line}
        </div>
      ))}
    </div>
  );
};

export const DiffView: React.FC<DiffViewProps> = ({
  patch,
  defaultStyle = 'unified',
  theme,
  maxHeight = 320,
  label = 'Diff preview',
  showControls = true,
}) => {
  const [mode, setMode] = useState<DiffViewMode>(defaultStyle);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const fileList = useRef<HTMLDivElement>(null);
  const files = useMemo(() => gitFiles(patch), [patch]);
  useEffect(() => {
    setCopyStatus('idle');
    if (fileList.current) fileList.current.scrollTop = 0;
  }, [patch]);
  useEffect(() => {
    if (copyStatus !== 'copied') return;
    const timer = setTimeout(() => setCopyStatus('idle'), 1500);
    return () => clearTimeout(timer);
  }, [copyStatus]);
  const isDiff = useMemo(() => isUnifiedDiffText(patch), [patch]);
  const resolvedTheme = theme ?? detectThemeFromDocument();
  const hasHunks = useMemo(() => /^@@ /m.test(patch), [patch]);
  const renderer = useDiffWorkerPoolState(isDiff && hasHunks && mode !== 'raw' && supportsPierreDiffsBrowser());
  const PierreDiff = renderer?.patchDiff;
  const PierreProvider = renderer?.pierreContext.Provider;
  const workerPool = renderer?.pool;

  const pierreOptions = useMemo(
    () => ({
      diffStyle: (mode === 'split' ? 'split' : 'unified') as 'unified' | 'split',
      theme: resolveDiffThemeName(resolvedTheme),
      themeType: resolvedTheme,
      overflow: 'scroll' as const,
      unsafeCSS: buildPierreUnsafeCss(resolvedTheme),
    }),
    [mode, resolvedTheme],
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(patch);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('failed');
    }
  };

  const renderFile = (text: string, height: number | string) => {
    const fallback = <FallbackDiff patch={text} mode={mode} maxHeight={height}/>;
    if (!PierreDiff || mode === 'raw' || !isDiff || !/^@@ /m.test(text)) return fallback;
    return (
      <ErrorBoundary title="Syntax diff renderer" fallback={fallback} resetKey={text}>
        <div className="diff-pierre-wrap" data-testid="diff-view-pierre" data-theme={resolvedTheme} style={{ maxHeight: height }}>
          {PierreProvider && workerPool ? (
            <PierreProvider value={workerPool}>
              <PierreDiff patch={text} disableWorkerPool={false} options={pierreOptions} />
            </PierreProvider>
          ) : <PierreDiff patch={text} disableWorkerPool options={pierreOptions} />}
        </div>
      </ErrorBoundary>
    );
  };

  return (
    <div className="diff-view" role="region" aria-label={label}>
      {showControls && (
        <div className="diff-toolbar">
          <div className="diff-toolbar-modes" role="group" aria-label="Diff layout">
            <button
              type="button"
              className={`diff-tool-btn ${mode === 'unified' ? 'active' : ''}`}
              aria-pressed={mode === 'unified'}
              onClick={() => setMode('unified')}
            >
              <Rows2 size={13} aria-hidden="true" /> Unified
            </button>
            <button
              type="button"
              className={`diff-tool-btn ${mode === 'split' ? 'active' : ''}`}
              aria-pressed={mode === 'split'}
              onClick={() => setMode('split')}
            >
              <Columns2 size={13} aria-hidden="true" /> Split
            </button>
            <button
              type="button"
              className={`diff-tool-btn ${mode === 'raw' ? 'active' : ''}`}
              aria-pressed={mode === 'raw'}
              onClick={() => setMode('raw')}
            >
              <FileCode2 size={13} aria-hidden="true" /> Raw
            </button>
          </div>
          <button
            type="button"
            className="diff-tool-btn"
            aria-label="Copy diff"
            title="Copy the entire displayed patch"
            onClick={() => void handleCopy()}
          >
            {copyStatus === 'copied' ? <Check size={13} aria-hidden="true" /> : <CopyIcon size={13} aria-hidden="true" />}
            {copyStatus === 'copied' ? 'Copied' : 'Copy'}
          </button>
        </div>
      )}
      {copyStatus === 'failed' && <small role="status">Clipboard unavailable. Select Raw to copy the patch manually.</small>}
      {files.length > 0 && mode !== 'raw' ? <>
        {showControls && <div className="diff-file-jump">
          <select aria-label="Jump to changed file" value="" onChange={event => {
            const list = fileList.current;
            const section = list?.children[Number(event.target.value)];
            if (list && section) list.scrollTop += section.getBoundingClientRect().top - list.getBoundingClientRect().top;
          }}>
            <option value="" disabled>Jump to file · {files.length} files</option>
            {files.map((file, index) => <option key={index} value={index}>{index + 1}. {file.name}</option>)}
          </select>
        </div>}
        <div className="diff-files" ref={fileList} tabIndex={0} role="group" aria-label="Patch files" style={{ maxHeight }}>
          {files.map((file, index) => <section key={index} aria-label={file.name}>
            {renderFile(file.text, 'none')}
          </section>)}
        </div>
      </> : renderFile(patch, maxHeight)}
    </div>
  );
};
