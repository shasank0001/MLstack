/**
 * Singleton ref-counted Pierre Diffs worker pool provider and WCAG-readable light syntax theme.
 * Adapted from MIT-licensed pingdotgg/t3code (`DiffWorkerPoolProvider.tsx`,
 * `lib/readableSyntaxTheme.ts`, `lib/diffRendering.ts`, `StyledDiffCodeView.tsx`).
 *
 * All `@pierre/diffs` runtime imports and worker pool acquisitions are deferred until a mounted
 * `DiffView` actually renders a real unified diff patch in `unified` or `split` mode in a capable
 * browser environment, keeping initial Monitor loads lightweight and Node SSR / JSDOM crash-free.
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
  if (testHooks?.canSpawnWorkers) return testHooks.canSpawnWorkers();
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

export function getPierreBrowserSupportOverride(): boolean | undefined {
  return testHooks?.canUsePierre ? testHooks.canUsePierre() : undefined;
}

export interface PierrePatchDiffProps {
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

export type PierrePatchDiffComponent = React.ComponentType<PierrePatchDiffProps>;

export interface PierreRuntimeModules {
  registerCustomTheme: typeof import('@pierre/diffs').registerCustomTheme;
  getResolvedOrResolveTheme: typeof import('@pierre/diffs').getResolvedOrResolveTheme;
  PatchDiff: PierrePatchDiffComponent | null;
  WorkerPoolContext: typeof import('@pierre/diffs/react').WorkerPoolContext;
  WorkerPoolManager: typeof import('@pierre/diffs/worker').WorkerPoolManager;
}

export interface DiffRuntimeTestHooks {
  canUsePierre?: () => boolean;
  canSpawnWorkers?: () => boolean;
  loadRuntime?: () => Promise<PierreRuntimeModules | null>;
  createPool?: (mods: PierreRuntimeModules, themeName: string) => WorkerPoolManager;
  idleTtlMs?: number;
}

let testHooks: DiffRuntimeTestHooks | null = null;
let pierreModulesPromise: Promise<PierreRuntimeModules | null> | null = null;
let customLightThemeRegistered = false;

async function importPierre(): Promise<PierreRuntimeModules> {
  const [diffs, react, worker] = await Promise.all([
    import('@pierre/diffs'),
    import('@pierre/diffs/react'),
    import('@pierre/diffs/worker'),
  ]);
  return {
    registerCustomTheme: diffs.registerCustomTheme,
    getResolvedOrResolveTheme: diffs.getResolvedOrResolveTheme,
    PatchDiff: react.PatchDiff as unknown as PierrePatchDiffComponent,
    WorkerPoolContext: react.WorkerPoolContext,
    WorkerPoolManager: worker.WorkerPoolManager,
  };
}

function loadPierreRuntimeModules() {
  return pierreModulesPromise ??= (testHooks?.loadRuntime ?? importPierre)().then(mods => {
    if (mods) ensureReadableLightThemeRegistered(mods);
    return mods;
  }).catch(() => null);
}

function ensureReadableLightThemeRegistered(
  mods: Pick<PierreRuntimeModules, 'registerCustomTheme' | 'getResolvedOrResolveTheme'>,
): void {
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

let browserWorkerPool = new RefCountedSingletonPool<WorkerPoolManager>(DIFF_WORKER_IDLE_TTL_MS);

function createWorkerPool(mods: PierreRuntimeModules, theme: 'dark' | 'light'): WorkerPoolManager {
  const themeName = resolveDiffThemeName(theme);
  if (testHooks?.createPool) {
    return testHooks.createPool(mods, themeName);
  }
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
}

/** Test-only runtime override and clean state reset. Pass `null` in `finally` blocks. */
export function __setDiffRuntimeForTests(hooks: DiffRuntimeTestHooks | null): void {
  browserWorkerPool.disposeNow();
  testHooks = hooks;
  pierreModulesPromise = null;
  customLightThemeRegistered = false;
  browserWorkerPool = new RefCountedSingletonPool<WorkerPoolManager>(
    hooks?.idleTtlMs ?? DIFF_WORKER_IDLE_TTL_MS,
  );
}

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

type Theme = 'dark' | 'light';
const DiffTheme = createContext<Theme | null>(null);

export function DiffWorkerPoolProvider({ theme, children }: { theme: Theme; children: React.ReactNode }) {
  return <DiffTheme.Provider value={theme}>{children}</DiffTheme.Provider>;
}

interface Renderer {
  patchDiff: PierrePatchDiffComponent | null;
  pierreContext: PierreRuntimeModules['WorkerPoolContext'];
  pool?: WorkerPoolManager;
}

// Concurrent views share initialization as well as the underlying worker pool.
const initializing = new WeakMap<WorkerPoolManager, Promise<unknown>>();
function initializePool(pool: WorkerPoolManager) {
  if (pool.isInitialized() || !pool.isWorkingPool()) return;
  let pending = initializing.get(pool);
  if (!pending) {
    pending = pool.initialize().finally(() => initializing.delete(pool));
    initializing.set(pool, pending);
  }
  return pending;
}

// Each visible patch owns one lease. Keep the asynchronous renderer state local
// to the diff so loading it cannot remount the workspace or its composer.
export function useDiffWorkerPoolState(enabled: boolean) {
  const theme = useContext(DiffTheme);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const useWorkers = theme !== null && canSpawnDiffWorkers();
  const [renderer, setRenderer] = useState<Renderer | null>(null);
  useEffect(() => {
    if (!enabled) {
      setRenderer(null);
      return;
    }
    let active = true;
    let acquired = false;
    const manager = browserWorkerPool;
    void loadPierreRuntimeModules().then(async mods => {
      if (!active || !mods) return;
      const view: Renderer = { patchDiff: mods.PatchDiff, pierreContext: mods.WorkerPoolContext };
      const currentTheme = themeRef.current;
      if (useWorkers && currentTheme) {
        try {
          const pool = manager.acquire(() => createWorkerPool(mods, currentTheme));
          acquired = true;
          await initializePool(pool);
          if (active && pool.isWorkingPool()) view.pool = pool;
        } catch {
          // The local renderer can still display patches if workers are unavailable.
        }
        if (active && acquired && !view.pool) {
          manager.release();
          acquired = false;
        }
      }
      if (active) setRenderer(view);
    });
    return () => {
      active = false;
      if (acquired) manager.release();
    };
  }, [enabled, useWorkers]);

  const pool = renderer?.pool;
  useEffect(() => {
    if (enabled && pool && theme) applyPoolTheme(pool, theme);
  }, [enabled, pool, theme]);
  return enabled ? renderer : null;
}
