import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '');
  assert.equal(clean.length, 6, `Expected 6-digit hex color, got: ${hex}`);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(hexA: string, hexB: string): number {
  const lumA = relativeLuminance(hexToRgb(hexA));
  const lumB = relativeLuminance(hexToRgb(hexB));
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractLightDarkTokens(css: string): Map<string, { light: string; dark: string }> {
  const tokens = new Map<string, { light: string; dark: string }>();
  const blockMatch = css.match(/\.version-a\s*\{([\s\S]*?)\}/);
  assert.ok(blockMatch, 'Expected .version-a token block in workspace.css');
  const body = blockMatch[1] ?? '';

  for (const line of body.split('\n')) {
    const ldMatch = line.match(/(--[a-z0-9-]+)\s*:\s*light-dark\(\s*(#[0-9a-fA-F]{6})\s*,\s*(#[0-9a-fA-F]{6})\s*\)\s*;/);
    if (ldMatch && ldMatch[1] && ldMatch[2] && ldMatch[3]) {
      tokens.set(ldMatch[1], { light: ldMatch[2], dark: ldMatch[3] });
      continue;
    }
    const solidMatch = line.match(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/);
    if (solidMatch && solidMatch[1] && solidMatch[2]) {
      tokens.set(solidMatch[1], { light: solidMatch[2], dark: solidMatch[2] });
    }
  }
  return tokens;
}

test('workspace.css light-dark() tokens meet WCAG AA contrast for text and semantic buttons', () => {
  const workspaceCss = readFileSync(resolve(process.cwd(), 'src/workspace.css'), 'utf8');
  const tokens = extractLightDarkTokens(workspaceCss);

  const requireToken = (name: string) => {
    const val = tokens.get(name);
    assert.ok(val, `Missing CSS token ${name} in .version-a`);
    return val;
  };

  const pairs: Array<{ label: string; fg: string; bg: string; min: number }> = [
    { label: 'primary text on canvas', fg: '--text', bg: '--canvas', min: 4.5 },
    { label: 'primary text on surface', fg: '--text', bg: '--surface', min: 4.5 },
    { label: 'primary text on surface-alt', fg: '--text', bg: '--surface-alt', min: 4.5 },
    { label: 'muted text on canvas', fg: '--text-muted', bg: '--canvas', min: 4.5 },
    { label: 'muted text on surface', fg: '--text-muted', bg: '--surface', min: 4.5 },
    { label: 'btn-primary label on bg', fg: '--btn-primary-fg', bg: '--btn-primary-bg', min: 4.5 },
    { label: 'btn-ok label on bg', fg: '--ok-fg', bg: '--ok-bg', min: 4.5 },
    { label: 'btn-warn label on bg', fg: '--warn-fg', bg: '--warn-bg', min: 4.5 },
    { label: 'btn-danger label on bg', fg: '--danger-fg', bg: '--danger-bg', min: 4.5 },
    { label: 'send button icon on bg', fg: '--accent-fg', bg: '--send-bg', min: 4.5 },
    { label: 'ok banner text on surface', fg: '--ok-text', bg: '--surface', min: 4.5 },
    { label: 'warn banner text on surface', fg: '--warn-text', bg: '--surface', min: 4.5 },
    { label: 'danger banner text on surface', fg: '--danger-text', bg: '--surface', min: 4.5 },
  ];

  for (const mode of ['light', 'dark'] as const) {
    for (const pair of pairs) {
      const fg = requireToken(pair.fg)[mode];
      const bg = requireToken(pair.bg)[mode];
      const ratio = contrastRatio(fg, bg);
      assert.ok(
        ratio >= pair.min,
        `${mode} mode "${pair.label}" (${pair.fg}=${fg} on ${pair.bg}=${bg}) has contrast ${ratio.toFixed(2)}:1 < ${pair.min}:1`,
      );
    }
  }
});

test('workspace.css does not override .btn-* or .study-dashboard buttons with transparent chrome reset', () => {
  const workspaceCss = readFileSync(resolve(process.cwd(), 'src/workspace.css'), 'utf8');
  assert.doesNotMatch(
    workspaceCss,
    /\.version-a\s+button:not\(\.experiments\s+\*\)\s*[,{]/,
    'High-specificity .version-a button:not(.experiments *) reset must be replaced with :where(...) excluding .study-dashboard and .btn-*',
  );
  assert.match(
    workspaceCss,
    /\.version-a\s+:where\(button:not\(\.experiments\s+\*\):not\(\.study-dashboard\s+\*\):not\(\[class\*="btn-"\]\)\)/,
  );
});
