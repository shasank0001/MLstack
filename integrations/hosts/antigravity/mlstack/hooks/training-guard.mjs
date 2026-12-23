#!/usr/bin/env node
/**
 * Advisory Antigravity PreToolUse hook for `run_command`.
 * Prompts ("ask") when a shell command looks like an unmanaged ML training or evaluation run,
 * nudging the user/agent toward `mlstack_run_propose` without hard-blocking benign commands.
 * Ships disabled by default in `hooks.json` ("enabled": false).
 */
import { readFileSync } from 'node:fs';

const ALLOW_RESPONSE = JSON.stringify({ decision: 'allow' });

const SAFE_EXCLUSION_RE = [
  /\b(?:mlctl|mlstack)(?:\.js)?\b/,
  /(?:^|\s)(?:--help|-h|--version|-V)(?:\s|$)/,
  /\b(?:pytest|unittest|mypy|ruff|flake8|black)\b/,
  /\b(?:node\s+--test|npm\s+(?:run\s+)?(?:test|check|build))\b/,
  /^\s*(?:git|ls|cat|head|tail|rg|grep|find|wc|stat|ps|nvidia-smi|which|echo)\b/,
];

const TRAINING_HEURISTIC_RE = [
  /\b(?:torchrun|accelerate\s+launch|deepspeed|lightning\s+fit|trl\s+\w+|axolotl\s+train)\b/,
  /\bnohup\b[^|;&]*\bpython(?:\d+(?:\.\d+)*)?\b/,
  /\b(?:python(?:\d+(?:\.\d+)*)?|uv\s+run|conda\s+run)\b[^|;&]*(?:^|[\s/])(?:train|finetune|fine_tune|pretrain|evaluate|eval|benchmark)[a-zA-Z0-9_-]*\.py\b/,
];

export function evaluateTrainingGuardCommand(commandLine) {
  if (typeof commandLine !== 'string') return { decision: 'allow' };
  const trimmed = commandLine.trim();
  if (!trimmed) return { decision: 'allow' };
  for (const safe of SAFE_EXCLUSION_RE) {
    if (safe.test(trimmed)) return { decision: 'allow' };
  }
  for (const pat of TRAINING_HEURISTIC_RE) {
    if (pat.test(trimmed)) {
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
