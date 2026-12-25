/**
 * Canonical MLStack design tokens — warm-graphite dark + warm-paper light + signal-orange.
 * Shared across offline HTML5 study reports (`report.ts`) and MCP App widgets (`mcp/apps/`).
 * Verified for parity with `apps/workbench/src/workspace.css` via `test/design-tokens-parity.test.ts`.
 */

export interface ThemeTokens {
  readonly canvas: string;
  readonly surface: string;
  readonly surfaceRaised: string;
  readonly surfaceAlt: string;
  readonly border: string;
  readonly borderStrong: string;
  readonly grid: string;
  readonly wash: string;
  readonly text: string;
  readonly textSecondary: string;
  readonly textMuted: string;
  readonly accent: string;
  readonly accentFg: string;
  readonly accentTint: string;
  readonly ok: string;
  readonly okTint: string;
  readonly warn: string;
  readonly warnTint: string;
  readonly danger: string;
  readonly dangerTint: string;
  readonly seriesBaseline: string;
  readonly seriesCool: string;
  readonly seriesViolet: string;
  readonly seriesTeal: string;
}

export const MLSTACK_TOKENS = {
  radii: {
    r1: '4px',
    r2: '6px',
    r3: '10px',
  },
  fonts: {
    sans: '"IBM Plex Sans", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    mono: '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  },
  light: {
    canvas: '#f6f5f1',
    surface: '#fbfaf8',
    surfaceRaised: '#ffffff',
    surfaceAlt: '#efeee9',
    border: '#e2e0d9',
    borderStrong: '#c9c6bc',
    grid: '#e9e7e1',
    wash: '#efeee9',
    text: '#1b1a17',
    textSecondary: '#4a4842',
    textMuted: '#646259',
    accent: '#b8461b',
    accentFg: '#ffffff',
    accentTint: '#f8e9e1',
    ok: '#26683f',
    okTint: '#e8f1ea',
    warn: '#835900',
    warnTint: '#f7efd9',
    danger: '#b42a1f',
    dangerTint: '#f9e6e3',
    seriesBaseline: '#6b6960',
    seriesCool: '#336b87',
    seriesViolet: '#75508e',
    seriesTeal: '#1e7173',
  },
  dark: {
    canvas: '#111110',
    surface: '#161615',
    surfaceRaised: '#1d1d1b',
    surfaceAlt: '#1a1a18',
    border: '#2b2a27',
    borderStrong: '#3d3c37',
    grid: '#232320',
    wash: '#1f1f1d',
    text: '#ecebe5',
    textSecondary: '#b4b2a9',
    textMuted: '#949288',
    accent: '#ff7a3d',
    accentFg: '#1a0d05',
    accentTint: '#2a1a12',
    ok: '#7cc492',
    okTint: '#17211a',
    warn: '#e0b343',
    warnTint: '#262113',
    danger: '#f07167',
    dangerTint: '#2a1716',
    seriesBaseline: '#8a8880',
    seriesCool: '#78aec9',
    seriesViolet: '#b490cf',
    seriesTeal: '#5fb8b6',
  },
} as const satisfies {
  radii: { r1: string; r2: string; r3: string };
  fonts: { sans: string; mono: string };
  light: ThemeTokens;
  dark: ThemeTokens;
};

function renderThemeVarDecls(t: ThemeTokens): string {
  return [
    `--canvas: ${t.canvas};`,
    `--bg: ${t.canvas};`,
    `--surface: ${t.surface};`,
    `--surface-raised: ${t.surfaceRaised};`,
    `--surface-alt: ${t.surfaceAlt};`,
    `--surface-2: ${t.surfaceAlt};`,
    `--border: ${t.border};`,
    `--border-strong: ${t.borderStrong};`,
    `--grid: ${t.grid};`,
    `--wash: ${t.wash};`,
    `--text: ${t.text};`,
    `--text-secondary: ${t.textSecondary};`,
    `--text-muted: ${t.textMuted};`,
    `--muted: ${t.textMuted};`,
    `--accent: ${t.accent};`,
    `--accent-fg: ${t.accentFg};`,
    `--accent-tint: ${t.accentTint};`,
    `--accent-soft: ${t.accentTint};`,
    `--ok: ${t.ok};`,
    `--ok-tint: ${t.okTint};`,
    `--ok-soft: ${t.okTint};`,
    `--warn: ${t.warn};`,
    `--warn-tint: ${t.warnTint};`,
    `--warn-soft: ${t.warnTint};`,
    `--danger: ${t.danger};`,
    `--danger-tint: ${t.dangerTint};`,
    `--err: ${t.danger};`,
    `--err-soft: ${t.dangerTint};`,
    `--series-baseline: ${t.seriesBaseline};`,
    `--series-1: ${t.accent};`,
    `--series-2: ${t.ok};`,
    `--series-3: ${t.seriesCool};`,
    `--series-4: ${t.warn};`,
    `--series-5: ${t.seriesViolet};`,
    `--series-6: ${t.seriesTeal};`,
  ].join('\n  ');
}

/**
 * Emit CSS variables for MCP App widgets (light default, dark via `data-theme="dark"` or OS dark media query).
 */
export function buildMcpAppThemeCss(): string {
  return `
:root {
  color-scheme: light dark;
  --r-1: ${MLSTACK_TOKENS.radii.r1};
  --r-2: ${MLSTACK_TOKENS.radii.r2};
  --r-3: ${MLSTACK_TOKENS.radii.r3};
  --sans: ${MLSTACK_TOKENS.fonts.sans};
  --mono: ${MLSTACK_TOKENS.fonts.mono};
  ${renderThemeVarDecls(MLSTACK_TOKENS.light)}
}
html[data-theme="dark"] {
  color-scheme: dark;
  ${renderThemeVarDecls(MLSTACK_TOKENS.dark)}
}
@media (prefers-color-scheme: dark) {
  html:not([data-theme="light"]) {
    color-scheme: dark;
    ${renderThemeVarDecls(MLSTACK_TOKENS.dark)}
  }
}
`;
}

/**
 * Emit CSS variables for offline HTML5 study reports (dark default, light via OS light media query).
 */
export function buildStudyReportThemeCss(): string {
  return `
  :root {
    color-scheme: dark light;
    --r-1: ${MLSTACK_TOKENS.radii.r1};
    --r-2: ${MLSTACK_TOKENS.radii.r2};
    --r-3: ${MLSTACK_TOKENS.radii.r3};
    --sans: ${MLSTACK_TOKENS.fonts.sans};
    --mono: ${MLSTACK_TOKENS.fonts.mono};
    ${renderThemeVarDecls(MLSTACK_TOKENS.dark)}
  }
  html[data-theme="light"] {
    color-scheme: light;
    ${renderThemeVarDecls(MLSTACK_TOKENS.light)}
  }
  html[data-theme="dark"] {
    color-scheme: dark;
    ${renderThemeVarDecls(MLSTACK_TOKENS.dark)}
  }
  @media (prefers-color-scheme: light), print {
    :root:not([data-theme="dark"]) {
      color-scheme: light;
      ${renderThemeVarDecls(MLSTACK_TOKENS.light)}
    }
  }
`;
}
