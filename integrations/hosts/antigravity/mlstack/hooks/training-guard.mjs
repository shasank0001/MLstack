#!/usr/bin/env node
/**
 * Advisory Antigravity PreToolUse hook for `run_command`.
 * Evaluates each subcommand independently (splitting on &&, ||, ;, |, newline) and
 * prompts ("ask") when any subcommand looks like unmanaged ML training or evaluation,
 * nudging toward `mlstack_run_propose` without hard-blocking benign commands.
 * Ships disabled by default in `hooks.json` ("enabled": false).
 */
import { readFileSync } from 'node:fs';

const ALLOW_RESPONSE = JSON.stringify({ decision: 'allow' });

// Anchored per-subcommand exclusions: never match "mlstack" inside arbitrary paths/args.
const SUBCOMMAND_SAFE_EXCLUSION_RE = [
  /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)(?:(?:env\s+(?:-\S+\s+)*)?(?:\/\S*\/)?node(?:\s+--\S+)*\s+["']?[^\s"']*mlctl\.js["']?|(?:\S*\/)?mlctl)\b/,
  /(?:^|\s)(?:--help|-h|--version|-V)(?:\s|$)/,
  /^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*)(?:pytest|mypy|ruff|flake8|black|python(?:\d+(?:\.\d+)*)?\s+-m\s+(?:pytest|unittest))\b/,
  /^\s*(?:node\s+--test|npm\s+(?:run\s+)?(?:test|check|build))\b/,
  /^\s*(?:git|ls|cat|head|tail|rg|grep|find|wc|stat|ps|nvidia-smi|which|echo|cd|pwd|mkdir|rm)\b/,
];

const TRAINING_HEURISTIC_RE = [
  /\b(?:torchrun|accelerate\s+launch|deepspeed|lightning\s+fit|trl\s+\w+|axolotl\s+train)\b/,
  /\bnohup\b[^|;&]*\bpython(?:\d+(?:\.\d+)*)?\b/,
  /\b(?:python(?:\d+(?:\.\d+)*)?|uv\s+run|conda\s+run)\b[^|;&]*(?:^|[\s/])(?:train|finetune|fine_tune|pretrain|evaluate|eval|benchmark)[a-zA-Z0-9_-]*\.py\b/,
];

function splitShellSubcommands(commandLine) {
  return commandLine
    .split(/(?:&&|\|\||;|\||\r?\n)/)
    .map(part => part.trim())
    .filter(Boolean);
}

export function evaluateTrainingGuardCommand(commandLine) {
  if (typeof commandLine !== 'string') return { decision: 'allow' };
  const subcommands = splitShellSubcommands(commandLine);
  if (subcommands.length === 0) return { decision: 'allow' };

  for (const sub of subcommands) {
    if (SUBCOMMAND_SAFE_EXCLUSION_RE.some(safe => safe.test(sub))) {
      continue;
    }
    if (TRAINING_HEURISTIC_RE.some(pat => pat.test(sub))) {
      return {
        decision: 'ask',
        reason:
          'Command looks like ML training or evaluation. Prefer mlstack_run_propose so MLStack captures provenance, metrics, and human approval binding.',
      };
    }
  }
  return { decision: 'allow' };
}

function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    process.stdout.write(`${ALLOW_RESPONSE}\n`);
    return;
  }
  try {
    const payload = JSON.parse(raw);
    const args = payload?.toolCall?.args ?? {};
    const cmd = args.CommandLine ?? args.commandLine ?? args.command ?? '';
    const verdict = evaluateTrainingGuardCommand(cmd);
    process.stdout.write(`${JSON.stringify(verdict)}\n`);
  } catch {
    process.stdout.write(`${ALLOW_RESPONSE}\n`);
  }
}

main();
