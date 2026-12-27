import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const DESKTOP_ROOT = resolve(import.meta.dirname, '..', '..', '..');
const BUILDER_CONFIG = resolve(DESKTOP_ROOT, 'electron-builder.yml');

function parseDebDepends(yaml: string): string[] {
  const lines = yaml.split(/\r?\n/);
  let inDeb = false;
  let inDepends = false;
  const deps: string[] = [];

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^\S/.test(raw)) {
      inDeb = trimmed === 'deb:';
      inDepends = false;
      continue;
    }
    if (!inDeb) continue;
    if (/^\s{2}[a-zA-Z0-9_-]+:/.test(raw)) {
      inDepends = trimmed === 'depends:';
      continue;
    }
    if (inDepends) {
      const match = /^\s{4}-\s+(\S+)\s*$/.exec(raw);
      if (match?.[1]) deps.push(match[1]);
    }
  }
  return deps;
}

test('Debian package config declares baseline Electron deps plus libgbm1 and libasound2', () => {
  const yaml = readFileSync(BUILDER_CONFIG, 'utf8');
  const deps = parseDebDepends(yaml);

  // electron-builder replaces its default Debian dependencies when deb.depends is set,
  // so keep the baseline alongside the GBM and ALSA libraries required on clean Debian.
  for (const required of [
    'libgtk-3-0',
    'libnotify4',
    'libnss3',
    'libxss1',
    'libxtst6',
    'xdg-utils',
    'libatspi2.0-0',
    'libuuid1',
    'libsecret-1-0',
    'libgbm1',
    'libasound2',
  ]) {
    assert.ok(deps.includes(required), `Missing required deb.depends entry: ${required}`);
  }

  assert.match(yaml, /^\s{2}packageName:\s*mlstack-desktop$/m);
  assert.match(yaml, /^\s{2}artifactName:\s*mlstack-desktop_\$\{version\}_\$\{arch\}\.deb$/m);
  assert.match(yaml, /from:\s*\.\.\/\.\.\/LICENSE/m);
  assert.match(yaml, /from:\s*\.\.\/\.\.\/THIRD_PARTY_NOTICES\.md/m);
  assert.match(yaml, /from:\s*\.\.\/\.\.\/integrations\/hosts/m);
  assert.doesNotMatch(yaml, /^\s*-\s*target:\s*(snap|flatpak)\b/im);
});
