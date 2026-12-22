import React, { useEffect, useMemo, useState } from 'react';
import { Check, Columns2, Copy as CopyIcon, FileCode2, Rows2 } from 'lucide-react';
import {
  buildPierreUnsafeCss,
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

interface PierrePatchDiffProps {
  patch: string;
  disableWorkerPool?: boolean;
  options?: {
    diffStyle?: 'unified' | 'split';
    theme?: string;
    themeType?: 'dark' | 'light';
    overflow?: 'scroll' | 'wrap';
    unsafeCSS?: string;
  };
}

type PierrePatchDiffComponent = React.ComponentType<PierrePatchDiffProps>;

let cachedPierrePatchDiff: PierrePatchDiffComponent | null | undefined;
let pierreLoadPromise: Promise<PierrePatchDiffComponent | null> | null = null;

export function supportsPierreDiffsBrowser(): boolean {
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

function loadPierrePatchDiff(): Promise<PierrePatchDiffComponent | null> {
  if (cachedPierrePatchDiff !== undefined) return Promise.resolve(cachedPierrePatchDiff);
  if (!pierreLoadPromise) {
    pierreLoadPromise = import('@pierre/diffs/react')
      .then(mod => {
        const comp = mod.PatchDiff as unknown as PierrePatchDiffComponent;
        cachedPierrePatchDiff = typeof comp === 'function' ? comp : null;
        return cachedPierrePatchDiff;
      })
      .catch(() => {
        cachedPierrePatchDiff = null;
        return null;
      });
  }
  return pierreLoadPromise;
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
  const [copied, setCopied] = useState(false);
  const [PierreDiff, setPierreDiff] = useState<PierrePatchDiffComponent | null>(
    () => (supportsPierreDiffsBrowser() && cachedPierrePatchDiff ? cachedPierrePatchDiff : null),
  );
  const isDiff = useMemo(() => isUnifiedDiffText(patch), [patch]);
  const resolvedTheme = theme ?? detectThemeFromDocument();
  const { pool: workerPool, ready: workerReady, pierreContext } = useDiffWorkerPoolState();

  useEffect(() => {
    if (!isDiff || !supportsPierreDiffsBrowser() || cachedPierrePatchDiff !== undefined) return;
    let active = true;
    void loadPierrePatchDiff().then(comp => {
      if (active && comp) setPierreDiff(() => comp);
    });
    return () => {
      active = false;
    };
  }, [isDiff]);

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
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const fallback = <FallbackDiff patch={patch} mode={mode} maxHeight={maxHeight} />;
  const PierreProvider = pierreContext?.Provider;
  const usePierre = Boolean(PierreDiff && isDiff && mode !== 'raw');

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
            onClick={() => void handleCopy()}
          >
            {copied ? <Check size={13} aria-hidden="true" /> : <CopyIcon size={13} aria-hidden="true" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      )}
      {usePierre && PierreDiff && workerReady ? (
        <ErrorBoundary title="Syntax diff renderer" fallback={fallback} resetKey={`${mode}-${resolvedTheme}-${patch.length}`}>
          <div className="diff-pierre-wrap" data-testid="diff-view-pierre" data-theme={resolvedTheme} style={{ maxHeight }}>
            {PierreProvider && workerPool ? (
              <PierreProvider value={workerPool}>
                <PierreDiff patch={patch} disableWorkerPool={false} options={pierreOptions} />
              </PierreProvider>
            ) : <PierreDiff patch={patch} disableWorkerPool options={pierreOptions} />}
          </div>
        </ErrorBoundary>
      ) : (
        fallback
      )}
    </div>
  );
};
