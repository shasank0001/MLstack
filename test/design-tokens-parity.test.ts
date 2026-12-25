import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCoreMcpTools } from '@mlstack/cli/mcp';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function extractLightDarkHex(css: string, varName: string): { light: string; dark: string } {
  const re = new RegExp(
    `--${varName}:\\s*light-dark\\(\\s*(#[0-9a-fA-F]{6})\\s*,\\s*(#[0-9a-fA-F]{6})\\s*\\)`,
  );
  const m = css.match(re);
  assert.ok(m, `Expected light-dark() declaration for --${varName} in apps/workbench/src/workspace.css`);
  return { light: m[1]!.toLowerCase(), dark: m[2]!.toLowerCase() };
}

function extractTokenHex(tokensTs: string, section: 'light' | 'dark', key: string): string {
  const secRe = new RegExp(`${section}:\\s*\\{([\\s\\S]*?)\\n  \\},`);
  const secMatch = tokensTs.match(secRe);
  assert.ok(secMatch, `Expected ${section} block in packages/cli/src/design/tokens.ts`);
  const keyRe = new RegExp(`\\b${key}:\\s*'(#[0-9a-fA-F]{6})'`);
  const keyMatch = secMatch[1]!.match(keyRe);
  assert.ok(keyMatch, `Expected ${section}.${key} hex token in packages/cli/src/design/tokens.ts`);
  return keyMatch[1]!.toLowerCase();
}

test('design tokens parity: packages/cli/src/design/tokens.ts matches apps/workbench/src/workspace.css', () => {
  const workspaceCss = readFileSync(join(ROOT, 'apps/workbench/src/workspace.css'), 'utf8');
  const tokensTs = readFileSync(join(ROOT, 'packages/cli/src/design/tokens.ts'), 'utf8');

  const pairs: Array<[cssVar: string, tokenKey: string]> = [
    ['canvas', 'canvas'],
    ['surface', 'surface'],
    ['surface-raised', 'surfaceRaised'],
    ['surface-alt', 'surfaceAlt'],
    ['border', 'border'],
    ['border-strong', 'borderStrong'],
    ['grid', 'grid'],
    ['wash', 'wash'],
    ['text', 'text'],
    ['text-secondary', 'textSecondary'],
    ['text-muted', 'textMuted'],
    ['accent', 'accent'],
    ['accent-fg', 'accentFg'],
    ['accent-tint', 'accentTint'],
    ['ok', 'ok'],
    ['ok-tint', 'okTint'],
    ['warn', 'warn'],
    ['warn-tint', 'warnTint'],
    ['danger', 'danger'],
    ['danger-tint', 'dangerTint'],
    ['series-baseline', 'seriesBaseline'],
  ];

  for (const [cssVar, tokenKey] of pairs) {
    const wb = extractLightDarkHex(workspaceCss, cssVar);
    const cliLight = extractTokenHex(tokensTs, 'light', tokenKey);
    const cliDark = extractTokenHex(tokensTs, 'dark', tokenKey);
    assert.equal(cliLight, wb.light, `Light token mismatch for --${cssVar} (${tokenKey})`);
    assert.equal(cliDark, wb.dark, `Dark token mismatch for --${cssVar} (${tokenKey})`);
  }

  for (const [radiusVar, expected] of [
    ['r-1', '4px'],
    ['r-2', '6px'],
    ['r-3', '10px'],
  ] as const) {
    assert.match(workspaceCss, new RegExp(`--${radiusVar}:\\s*${expected};`));
    assert.match(tokensTs, new RegExp(`${radiusVar.replace('-', '')}:\\s*'${expected}'`));
  }
});

test('MCP App widgets static safety & visual hygiene scan', () => {
  const appsDir = join(ROOT, 'packages/cli/src/mcp/apps');
  const files = readdirSync(appsDir).filter(f => f.endsWith('.ts'));
  assert.ok(files.length >= 6, 'Expected bridge, index, and 5 MCP App widgets');

  const toolsByName = new Map(
    buildCoreMcpTools({ requireProjectRoot: true }).map(t => [t.name, t]),
  );

  for (const file of files) {
    const src = readFileSync(join(appsDir, file), 'utf8');

    assert.doesNotMatch(
      src,
      /#2563eb/i,
      `${file} must not contain legacy generic blue #2563eb`,
    );
    assert.doesNotMatch(
      src,
      /border-radius:\s*999px/i,
      `${file} must not use 999px pill badges`,
    );
    assert.doesNotMatch(
      src,
      /https?:\/\//i,
      `${file} must not embed external http(s) URLs (offline CSP invariant)`,
    );

    for (const match of src.matchAll(/\bcallTool\(\s*['"]([^'"]+)['"]/g)) {
      const toolName = match[1]!;
      const def = toolsByName.get(toolName);
      assert.ok(def, `${file} calls unknown MCP tool "${toolName}"`);
      assert.equal(
        def.requiredScope,
        'read',
        `${file} widget tool "${toolName}" must have requiredScope === "read"`,
      );
      assert.equal(
        def.annotations.readOnlyHint,
        true,
        `${file} widget tool "${toolName}" must have readOnlyHint === true`,
      );
      assert.ok(
        def._meta.ui.visibility.includes('app'),
        `${file} widget tool "${toolName}" must include "app" in _meta.ui.visibility`,
      );
    }
  }
});
