/**
 * Singleton ref-counted Pierre Diffs worker pool provider and WCAG-readable light syntax theme.
 * Adapted from MIT-licensed pingdotgg/t3code (`DiffWorkerPoolProvider.tsx`,
 * `lib/readableSyntaxTheme.ts`, `lib/diffRendering.ts`, `StyledDiffCodeView.tsx`).
 *
 * All `@pierre/diffs` runtime imports are lazy-loaded only in capable browser environments so
 * Node SSR / JSDOM environments without `customElements` stay fast and crash-free, and Vite
 * keeps `@pierre/diffs` cleanly code-split out of the initial bundle.
 */
import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { DiffsTheme } from '@pierre/diffs';
import type { WorkerPoolManager } from '@pierre/diffs/worker';

export const DIFF_WORKER_IDLE_TTL_MS = 120_000;
export const READABLE_LIGHT_THEME_NAME = 'mlstack-light';

const MIN_CONTRAST = 4.5;
// Darkest light diff highlight surface (changed token on deleted line, luminance ~0.71), rounded down for safety.
const DARKEST_SURFACE_LUMINANCE = 0.69;
// Darker members of close lightness pairs get pushed further to keep syntax hierarchy distinct.
const FURTHER_COLORS = new Set(['#1ca1c7', '#636363', '#1a85d4']);
const FURTHER_MIN_CONTRAST = 6;

function channelLuminance(channel: number): number {
  const value = channel / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function contrastOnLightCode(rgb: readonly [number, number, number]): number {
  const [r, g, b] = rgb.map(channelLuminance) as [number, number, number];
  return (DARKEST_SURFACE_LUMINANCE + 0.05) / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05);
}

/**
 * Darkens a #rrggbb(aa) hex color proportionally (preserving hue) until it reaches
 * WCAG AA contrast against light diff surfaces.
 */
export function readableOnLightCode(color: string, minContrast = MIN_CONTRAST): string {
  const match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color);
  if (!match) return color;
  let rgb = [0, 2, 4].map(start => Number.parseInt(match[1]!.slice(start, start + 2), 16)) as [
    number,
    number,
    number,
  ];
  if (contrastOnLightCode(rgb) >= minContrast) return color;
  while (contrastOnLightCode(rgb) < minContrast && (rgb[0] > 0 || rgb[1] > 0 || rgb[2] > 0)) {
    rgb = rgb.map(channel => Math.floor(channel * 0.96)) as [number, number, number];
  }
  return `#${rgb.map(channel => channel.toString(16).padStart(2, '0')).join('')}${match[2] ?? ''}`;
}

function readableSyntaxColor(color: string): string {
  return readableOnLightCode(
    color,
    FURTHER_COLORS.has(color.toLowerCase()) ? FURTHER_MIN_CONTRAST : MIN_CONTRAST,
  );
}

type ZedTheme = NonNullable<DiffsTheme['zed']>;
type TextmateTheme = NonNullable<DiffsTheme['textmate']>;

function withReadableZedSyntax(theme: ZedTheme): ZedTheme {
  const syntax = Object.fromEntries(
    Object.entries(theme.style.syntax ?? {}).map(([scope, style]) => [
      scope,
      typeof style === 'string'
        ? readableSyntaxColor(style)
        : style.color
          ? { ...style, color: readableSyntaxColor(style.color) }
          : style,
    ]),
  );
  return { ...theme, name: READABLE_LIGHT_THEME_NAME, style: { ...theme.style, syntax } };
}

function withReadableTextmateSyntax(theme: TextmateTheme): TextmateTheme {
  const tokenColors = (theme.tokenColors ?? []).map(rule => {
    const fg = rule.settings?.foreground;
    if (typeof fg !== 'string') return rule;
    return {
      ...rule,
      settings: {
        ...rule.settings,
        foreground: readableSyntaxColor(fg),
      },
    };
  });
  return {
    ...theme,
    name: READABLE_LIGHT_THEME_NAME,
    fg: typeof theme.fg === 'string' ? readableSyntaxColor(theme.fg) : theme.fg,
    tokenColors,
  };
}

export function withReadableDiffsLightTheme(base: DiffsTheme): DiffsTheme {
  return {
    ...base,
    name: READABLE_LIGHT_THEME_NAME,
    type: 'light',
    fg: readableSyntaxColor(base.fg),
    ...(base.textmate ? { textmate: withReadableTextmateSyntax(base.textmate) } : {}),
    ...(base.zed ? { zed: withReadableZedSyntax(base.zed) } : {}),
  };
}

export function resolveDiffThemeName(theme: 'dark' | 'light'): string {
  return theme === 'light' ? READABLE_LIGHT_THEME_NAME : 'pierre-dark';
}

/**
 * Shadow-DOM CSS injected into Pierre's `<diffs-container>` via `unsafeCSS`.
 * Avoids `light-dark()` inside shadow DOM and instead uses `var(--code-bg)` with an explicit
 * theme-matched fallback plus `minmax(0, 1fr)` split-column sizing so long lines never clip.
 */
export function buildPierreUnsafeCss(theme: 'dark' | 'light'): string {
  const fallbackBg = theme === 'light' ? '#f1f1f5' : '#18181d';
  const fallbackHeaderBg = theme === 'light' ? '#e8e9f0' : '#141418';
  const fallbackBorder = theme === 'light' ? '#d5d7e0' : '#282830';
  return [
    `:host { --diffs-bg: var(--code-bg, ${fallbackBg}); }`,
    `[data-diffs-header] { position: sticky; top: 0; z-index: 2; background: var(--surface-alt, ${fallbackHeaderBg}); border-bottom: 1px solid var(--border, ${fallbackBorder}); }`,
    `[data-diffs][data-type="split"] [data-code] { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }`,
  ].join('\n');
}

export function resolveDiffWorkerPoolSize(): number {
  const cores = typeof navigator === 'undefined' ? 4 : Math.max(1, navigator.hardwareConcurrency || 4);
  return Math.max(2, Math.min(6, Math.floor(cores / 2)));
}

export function canSpawnDiffWorkers(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof Worker === 'undefined' ||
    typeof customElements === 'undefined' ||
    typeof HTMLElement === 'undefined'
  ) {
    return false;
  }
  if (!('attachShadow' in HTMLElement.prototype)) return false;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return false;
  return true;
}

interface PierreRuntimeModules {
  registerCustomTheme: typeof import('@pierre/diffs').registerCustomTheme;
  getResolvedOrResolveTheme: typeof import('@pierre/diffs').getResolvedOrResolveTheme;
  WorkerPoolContext: typeof import('@pierre/diffs/react').WorkerPoolContext;
  WorkerPoolManager: typeof import('@pierre/diffs/worker').WorkerPoolManager;
}

let pierreModulesPromise: Promise<PierreRuntimeModules | null> | null = null;
let customLightThemeRegistered = false;

async function loadPierreRuntimeModules(): Promise<PierreRuntimeModules | null> {
  if (!canSpawnDiffWorkers()) return null;
  if (!pierreModulesPromise) {
    pierreModulesPromise = Promise.all([
      import('@pierre/diffs'),
      import('@pierre/diffs/react'),
      import('@pierre/diffs/worker'),
    ])
      .then(([diffsMod, reactMod, workerMod]) => ({
        registerCustomTheme: diffsMod.registerCustomTheme,
        getResolvedOrResolveTheme: diffsMod.getResolvedOrResolveTheme,
        WorkerPoolContext: reactMod.WorkerPoolContext,
        WorkerPoolManager: workerMod.WorkerPoolManager,
      }))
      .catch(() => null);
  }
  return pierreModulesPromise;
}

function ensureReadableLightThemeRegistered(mods: PierreRuntimeModules): void {
  if (customLightThemeRegistered) return;
  customLightThemeRegistered = true;
  try {
    mods.registerCustomTheme(
      READABLE_LIGHT_THEME_NAME,
      async () => {
        const shikiBase = await Promise.resolve(mods.getResolvedOrResolveTheme('pierre-light'));
        const highlightsBase = await Promise.resolve(
          mods.getResolvedOrResolveTheme('pierre-light', 'highlights'),
        ).catch(() => null);
        const merged: DiffsTheme = {
          ...shikiBase,
          ...(highlightsBase?.zed ? { zed: highlightsBase.zed } : {}),
        };
        return withReadableDiffsLightTheme(merged);
      },
      'diffs',
    );
  } catch {
    /* Already registered. */
  }
}

export interface ManagedPoolLike {
  terminate(): void;
}

/**
 * Pure ref-counted singleton manager (120s idle TTL) reusable in unit tests and browser pool lifecycle.
 */
export class RefCountedSingletonPool<T extends ManagedPoolLike> {
  private entry: {
    readonly pool: T;
    consumers: number;
    idleTimer: ReturnType<typeof setTimeout> | undefined;
  } | undefined;

  constructor(private readonly idleTtlMs: number = DIFF_WORKER_IDLE_TTL_MS) {}

  acquire(factory: () => T): T {
    const entry = (this.entry ??= { pool: factory(), consumers: 0, idleTimer: undefined });
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.consumers += 1;
    return entry.pool;
  }

  release(): void {
    const entry = this.entry;
    if (!entry) return;
    entry.consumers = Math.max(0, entry.consumers - 1);
    if (entry.consumers > 0) return;
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (this.entry === entry && entry.consumers === 0) {
        this.entry = undefined;
        try {
          entry.pool.terminate();
        } catch {
          /* ignore */
        }
      }
    }, this.idleTtlMs);
  }

  stats(): { active: boolean; consumers: number; idleScheduled: boolean } {
    return {
      active: Boolean(this.entry),
      consumers: this.entry?.consumers ?? 0,
      idleScheduled: Boolean(this.entry?.idleTimer),
    };
  }

  disposeNow(): void {
    const entry = this.entry;
    if (!entry) return;
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
    this.entry = undefined;
    try {
      entry.pool.terminate();
    } catch {
      /* ignore */
    }
  }
}

const browserWorkerPool = new RefCountedSingletonPool<WorkerPoolManager>(DIFF_WORKER_IDLE_TTL_MS);

function applyPoolTheme(pool: WorkerPoolManager, theme: 'dark' | 'light'): void {
  const themeName = resolveDiffThemeName(theme);
  void (async () => {
    try {
      const current = pool.getDiffRenderOptions();
      if (current.theme === themeName) return;
      await pool.setRenderOptions({
        ...current,
        theme: themeName as NonNullable<Parameters<WorkerPoolManager['setRenderOptions']>[0]['theme']>,
      });
    } catch {
      /* Pool terminated or worker unavailable; PatchDiff falls back cleanly. */
    }
  })();
}

/** Test/diagnostic inspection of singleton ref-count state. */
export function getDiffWorkerPoolStats(): { active: boolean; consumers: number; idleScheduled: boolean } {
  return browserWorkerPool.stats();
}

interface DiffWorkerState {
  pierreContext?: PierreRuntimeModules['WorkerPoolContext'] | null;
  pool: WorkerPoolManager | undefined;
  ready: boolean;
}

const DiffWorkerStateContext = createContext<DiffWorkerState>({ pool: undefined, ready: true });

export function useDiffWorkerPoolState(): DiffWorkerState {
  return useContext(DiffWorkerStateContext);
}

export interface DiffWorkerPoolProviderProps {
  theme: 'dark' | 'light';
  children: React.ReactNode;
}

export const DiffWorkerPoolProvider: React.FC<DiffWorkerPoolProviderProps> = ({ theme, children }) => {
  const [pierreContext, setPierreContext] = useState<PierreRuntimeModules['WorkerPoolContext'] | null>(null);
  const [pool, setPool] = useState<WorkerPoolManager | undefined>(undefined);
  const [ready, setReady] = useState<boolean>(true);
  const acquiredRef = useRef(false);
  const themeRef = useRef(theme);
  themeRef.current = theme;

  useEffect(() => {
    if (!canSpawnDiffWorkers()) return;
    let active = true;
    void loadPierreRuntimeModules().then(mods => {
      if (!active || !mods) return;
      ensureReadableLightThemeRegistered(mods);
      let nextPool: WorkerPoolManager;
      try {
        nextPool = browserWorkerPool.acquire(() => {
          const themeName = resolveDiffThemeName(themeRef.current);
          return new mods.WorkerPoolManager(
            {
              workerFactory: () =>
                new Worker(new URL('@pierre/diffs/worker/worker.js', import.meta.url), {
                  type: 'module',
                }),
              poolSize: resolveDiffWorkerPoolSize(),
              totalASTLRUCacheSize: 240,
            },
            {
              theme: themeName as ConstructorParameters<typeof WorkerPoolManager>[1]['theme'],
              tokenizeMaxLineLength: 1_000,
              useTokenTransformer: true,
            },
          );
        });
      } catch {
        return;
      }
      acquiredRef.current = true;
      applyPoolTheme(nextPool, themeRef.current);
      setPierreContext(() => mods.WorkerPoolContext);
      setPool(nextPool);
      if (nextPool.isInitialized() || !nextPool.isWorkingPool()) {
        setReady(true);
      } else {
        setReady(false);
        void nextPool
          .initialize()
          .catch(() => {})
          .finally(() => {
            if (active) setReady(true);
          });
      }
    });
    return () => {
      active = false;
      if (acquiredRef.current) {
        acquiredRef.current = false;
        browserWorkerPool.release();
      }
    };
  }, []);

  useEffect(() => {
    if (!pool) return;
    applyPoolTheme(pool, theme);
  }, [pool, theme]);

  // Installing the lazy Pierre provider around the workspace would remount
  // every conversation and discard any attachments staged during startup.
  return (
    <DiffWorkerStateContext.Provider value={{ pool, ready, pierreContext }}>
      {children}
    </DiffWorkerStateContext.Provider>
  );
};
