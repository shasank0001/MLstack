#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runMlctlCli } from '@mlstack/cli';
// Side-effect import registers the detached worker comparator, built-in sinks,
// profiles, dataset inspector, and Workbench UI without invoking mlctl's CLI guard.
import './mlctl.js';
import { workflowHelp } from './workflows/index.js';
import { runMemoryCli } from './integrations/memory/cli.js';

const VALUE_FLAGS = new Set(['--project', '-p', '--scope', '--key', '--text', '--query']);

function extractPositionals(argv: readonly string[]): string[] {
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (VALUE_FLAGS.has(token)) {
      i++;
      continue;
    }
    if (token.startsWith('-')) continue;
    positionals.push(token);
  }
  return positionals;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (process.platform !== 'linux') {
    throw new Error('MLStack currently supports Linux only');
  }
  const positionals = extractPositionals(argv);
  if (positionals[0] === 'ml') {
    if (positionals.length > 1 && !(positionals.length === 2 && positionals[1] === 'help')) {
      throw new Error('Use `mlctl ui` for workflow chats, or `mlstack ml --help` to list workflows.');
    }
    process.stdout.write(workflowHelp);
    return;
  }
  if (positionals[0] === 'chat') {
    throw new Error(
      'The legacy Pi terminal (`mlstack chat`) has been retired. Use `mlctl ui` (or `mlstack ui`) for the Antigravity ACP Workbench.',
    );
  }
  if (positionals[0] === 'memory') {
    await runMemoryCli(argv);
    return;
  }
  await runMlctlCli(argv);
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();

if (isEntrypoint) {
  main().catch(error => {
    console.error(`MLStack: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
