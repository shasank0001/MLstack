/**
 * Pure 6-step guided onboarding state machine and structured Study Contract form helpers.
 * Adapted from MIT-licensed pingdotgg/t3code onboarding logic patterns
 * (welcomeSetup.logic.ts, welcomePage.logic.ts, firstRun.logic.ts).
 */
import type { ProviderSummary, StudyOverviewItem } from './types.js';

export type OnboardingStepId =
  | 'project'
  | 'setup'
  | 'provider'
  | 'study'
  | 'baseline'
  | 'approval';

export type OnboardingStepStatus = 'done' | 'current' | 'pending' | 'blocked';

export interface OnboardingStepState {
  id: OnboardingStepId;
  order: number;
  title: string;
  description: string;
  status: OnboardingStepStatus;
  detail: string;
}

export interface OnboardingChecklistInput {
  hasProject: boolean;
  projectOnline: boolean;
  initialized: boolean;
  acpMode: 'antigravity' | 'mock';
  providers: readonly ProviderSummary[];
  studies: readonly StudyOverviewItem[];
  approvalReviewed?: boolean;
}

export interface OnboardingChecklistState {
  steps: OnboardingStepState[];
  completedCount: number;
  totalCount: 6;
  currentStepId: OnboardingStepId | null;
  allComplete: boolean;
  progressPct: number;
}

export function isAnyProviderVerified(
  providers: readonly ProviderSummary[],
  acpMode: 'antigravity' | 'mock',
): boolean {
  if (acpMode === 'mock') return true;
  return providers.some(
    p =>
      (p.kind === 'mock' && p.available) ||
      (p.available && p.verified === true && p.authState === 'ready'),
  );
}

/**
 * Derive the 6-step guided setup checklist:
 *   1. Choose project
 *   2. Set up project (.mlstack ledger)
 *   3. Connect & verify coding agent provider (honest: unverified != done)
 *   4. Create a study
 *   5. Define or adopt a baseline run
 *   6. Review what requires human approval (Desktop / mlctl --dialog boundary)
 */
export function deriveOnboardingChecklist(
  input: OnboardingChecklistInput,
): OnboardingChecklistState {
  const projectDone = input.hasProject && input.projectOnline;
  const setupDone = projectDone && input.initialized;
  const providerDone = isAnyProviderVerified(input.providers, input.acpMode);
  const studyDone = setupDone && input.studies.length > 0;
  const baselineDone = studyDone && input.studies.some(s => Boolean(s.baseline));
  const approvalDone = Boolean(input.approvalReviewed);

  const raw: Array<{
    id: OnboardingStepId;
    title: string;
    description: string;
    done: boolean;
    blocked: boolean;
    detail: string;
  }> = [
    {
      id: 'project',
      title: 'Choose project',
      description: 'Add a local Git repository containing your training and evaluation code.',
      done: projectDone,
      blocked: input.hasProject && !input.projectOnline,
      detail: projectDone
        ? 'Repository is online and tracked.'
        : input.hasProject
          ? 'Project checkout is offline — relink it to continue.'
          : 'No project selected yet.',
    },
    {
      id: 'setup',
      title: 'Set up project',
      description: 'Initialize the local .mlstack directory and SQLite experiment ledger. No training runs start.',
      done: setupDone,
      blocked: !projectDone,
      detail: setupDone
        ? 'Local .mlstack ledger is initialized.'
        : projectDone
          ? 'Repository is not initialized yet.'
          : 'Add an online project first.',
    },
    {
      id: 'provider',
      title: 'Connect agent',
      description: 'Verify a subscription-backed coding agent CLI with a non-billable auth check.',
      done: providerDone,
      blocked: false,
      detail:
        input.acpMode === 'mock'
          ? 'Offline mock ACP mode is active.'
          : providerDone
            ? 'At least one provider passed live verification.'
            : input.providers.some(p => p.installed ?? p.available)
              ? 'Installed provider has not been verified yet.'
              : 'Install and verify a coding agent CLI.',
    },
    {
      id: 'study',
      title: 'Create study',
      description: 'Pin your command, evaluation metric, immutable files, mutable files, and budget.',
      done: studyDone,
      blocked: !setupDone,
      detail: studyDone
        ? `${input.studies.length} stud${input.studies.length === 1 ? 'y' : 'ies'} created.`
        : setupDone
          ? 'Create an interactive or autonomous draft study.'
          : 'Set up the project ledger first.',
    },
    {
      id: 'baseline',
      title: 'Define or adopt baseline',
      description: 'Record or adopt a completed non-reported baseline run so candidates stay comparable.',
      done: baselineDone,
      blocked: !studyDone,
      detail: baselineDone
        ? 'Baseline run is attached to a study.'
        : studyDone
          ? 'Start an onboarding chat or adopt an existing completed run.'
          : 'Create a study first.',
    },
    {
      id: 'approval',
      title: 'Review approval boundary',
      description:
        'Approving a study contract, unlocking immutable paths, or applying a candidate branch always requires explicit human approval in MLStack Desktop or via `mlctl --dialog` (Zenity).',
      done: approvalDone,
      blocked: false,
      detail: approvalDone
        ? 'Approval boundary reviewed.'
        : 'Browser sessions monitor, steer, and chat; approvals stay strictly human-gated.',
    },
  ];

  let currentStepId: OnboardingStepId | null = null;
  for (const item of raw) {
    if (!item.done) {
      currentStepId = item.id;
      break;
    }
  }

  const steps: OnboardingStepState[] = raw.map((item, idx) => ({
    id: item.id,
    order: idx + 1,
    title: item.title,
    description: item.description,
    detail: item.detail,
    status: item.done
      ? 'done'
      : item.id === currentStepId
        ? 'current'
        : item.blocked
          ? 'blocked'
          : 'pending',
  }));

  const completedCount = steps.filter(s => s.status === 'done').length;
  return {
    steps,
    completedCount,
    totalCount: 6,
    currentStepId,
    allComplete: completedCount === 6,
    progressPct: Math.round((completedCount / 6) * 100),
  };
}

export interface StructuredStudyFormDraft {
  commandTemplate: string;
  evalCommandTemplate: string;
  metric: string;
  direction: 'minimize' | 'maximize';
  dataset: string;
  split: string;
  evaluation: string;
  immutablePaths: string;
  mutablePaths: string;
  allowedOutputPaths: string;
  maxRuns: string;
  maxWallTimeSec: string;
  maxTotalWallTimeSec: string;
  maxConcurrentRuns: string;
  promoteAfterSeeds: string;
  promoteRequireCi: boolean;
  sandboxMode: 'auto' | 'required' | 'off';
}

export const DEFAULT_STRUCTURED_STUDY_DRAFT: StructuredStudyFormDraft = {
  commandTemplate: 'python3 train.py',
  evalCommandTemplate: '',
  metric: 'val_loss',
  direction: 'minimize',
  dataset: '',
  split: '',
  evaluation: '',
  immutablePaths: 'eval.py',
  mutablePaths: 'train.py',
  allowedOutputPaths: 'results',
  maxRuns: '10',
  maxWallTimeSec: '300',
  maxTotalWallTimeSec: '1800',
  maxConcurrentRuns: '1',
  promoteAfterSeeds: '1',
  promoteRequireCi: false,
  sandboxMode: 'auto',
};

const KNOWN_STRUCTURED_CONFIG_KEYS = new Set([
  'command_template',
  'eval_command_template',
  'metric',
  'direction',
  'protocol',
  'immutable_paths',
  'mutable_paths',
  'allowed_output_paths',
  'max_runs',
  'max_wall_time_sec',
  'max_total_wall_time_sec',
  'max_concurrent_runs',
  'promote_after_seeds',
  'promote_require_ci',
  'sandbox',
]);

/**
 * Split a command line into an argv array (never executed via a shell).
 */
export function splitCommandTokens(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (escaping || quote) {
    return [];
  }
  if (current) tokens.push(current);
  return tokens;
}

export function formatCommandTokens(tokens: readonly string[]): string {
  return tokens
    .map(tok => (/^[A-Za-z0-9._/@:=-]+$/.test(tok) ? tok : `"${tok.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`))
    .join(' ');
}

export function parsePathListInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,\n]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parsePositiveInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

export type BuildAutonomousConfigResult =
  | { ok: true; config: Record<string, unknown> }
  | { ok: false; errors: string[] };

/**
 * Validate structured Study Contract form values and build a `CreateAutonomousStudyInput` config
 * payload while preserving any extra fields from Advanced JSON (e.g. `watchdogs`, `symlink_caches`, `sinks`).
 */
export function buildAutonomousConfigFromForm(
  draft: StructuredStudyFormDraft,
  extraFields: Record<string, unknown> = {},
): BuildAutonomousConfigResult {
  const errors: string[] = [];

  const commandTemplate = splitCommandTokens(draft.commandTemplate);
  if (commandTemplate.length === 0) {
    errors.push('Command template must be a valid non-empty command (check quotes).');
  }

  const evalRaw = draft.evalCommandTemplate.trim();
  let evalCommandTemplate: string[] | undefined;
  if (evalRaw) {
    const parsedEval = splitCommandTokens(evalRaw);
    if (parsedEval.length === 0) {
      errors.push('Eval command template has unbalanced quotes or escaping.');
    } else {
      evalCommandTemplate = parsedEval;
    }
  }

  const immutablePaths = parsePathListInput(draft.immutablePaths);
  const mutablePaths = parsePathListInput(draft.mutablePaths);
  const allowedOutputPaths = parsePathListInput(draft.allowedOutputPaths);
  if (immutablePaths.length === 0) {
    errors.push('Add at least one immutable path (e.g. eval.py).');
  }
  if (mutablePaths.length === 0) {
    errors.push('Add at least one mutable path (e.g. train.py).');
  }

  const overlap = immutablePaths.filter(p => mutablePaths.includes(p));
  if (overlap.length > 0) {
    errors.push(`Paths cannot be both immutable and mutable: ${overlap.join(', ')}.`);
  }

  const maxRuns = parsePositiveInt(draft.maxRuns);
  if (maxRuns === null) errors.push('Max runs must be a positive integer.');

  const maxWall = parsePositiveInt(draft.maxWallTimeSec);
  if (maxWall === null) errors.push('Max wall time per run (s) must be a positive integer.');

  const maxTotalWall = parsePositiveInt(draft.maxTotalWallTimeSec);
  if (maxTotalWall === null) errors.push('Total wall-time budget (s) must be a positive integer.');

  if (maxWall !== null && maxTotalWall !== null && maxTotalWall < maxWall) {
    errors.push('Total wall-time budget must be greater than or equal to max wall time per run.');
  }

  const maxConcurrent = parsePositiveInt(draft.maxConcurrentRuns);
  if (maxConcurrent === null) errors.push('Max concurrent runs must be a positive integer.');

  const promoteSeeds = parsePositiveInt(draft.promoteAfterSeeds);
  if (promoteSeeds === null) errors.push('Promote after seeds must be a positive integer.');

  const dataset = draft.dataset.trim();
  const split = draft.split.trim();
  const evaluation = draft.evaluation.trim();
  const protocolValues = [dataset, split, evaluation];
  const filledProtocolCount = protocolValues.filter(Boolean).length;
  if (filledProtocolCount > 0 && filledProtocolCount < 3) {
    errors.push('Protocol requires all three fields (dataset, split, evaluation) or leave all three blank.');
  }

  if (draft.promoteRequireCi && promoteSeeds !== null && promoteSeeds < 5) {
    errors.push('Enabling require 95% bootstrap CI needs at least 5 seeds.');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const config: Record<string, unknown> = { ...extraFields };
  config.command_template = commandTemplate;
  if (evalCommandTemplate) config.eval_command_template = evalCommandTemplate;
  else delete config.eval_command_template;

  const metric = draft.metric.trim();
  if (metric) {
    config.metric = metric;
    config.direction = draft.direction;
  } else {
    delete config.metric;
    delete config.direction;
  }

  if (filledProtocolCount === 3) {
    config.protocol = { dataset, split, evaluation };
  } else {
    delete config.protocol;
  }

  config.immutable_paths = immutablePaths;
  config.mutable_paths = mutablePaths;
  if (allowedOutputPaths.length > 0) config.allowed_output_paths = allowedOutputPaths;
  else delete config.allowed_output_paths;

  config.max_runs = maxRuns!;
  config.max_wall_time_sec = maxWall!;
  config.max_total_wall_time_sec = maxTotalWall!;
  config.max_concurrent_runs = maxConcurrent!;
  config.promote_after_seeds = promoteSeeds!;
  config.promote_require_ci = draft.promoteRequireCi;

  const prevSandbox =
    extraFields.sandbox && typeof extraFields.sandbox === 'object' && !Array.isArray(extraFields.sandbox)
      ? (extraFields.sandbox as Record<string, unknown>)
      : {};
  config.sandbox = {
    ...prevSandbox,
    mode: draft.sandboxMode,
  };

  return { ok: true, config };
}

export function hydrateStructuredDraftFromConfig(config: Record<string, unknown>): {
  draft: StructuredStudyFormDraft;
  extraFields: Record<string, unknown>;
} {
  const extraFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    if (!KNOWN_STRUCTURED_CONFIG_KEYS.has(k)) {
      extraFields[k] = v;
    }
  }

  const proto =
    config.protocol && typeof config.protocol === 'object' && !Array.isArray(config.protocol)
      ? (config.protocol as Record<string, unknown>)
      : null;
  const sb =
    config.sandbox && typeof config.sandbox === 'object' && !Array.isArray(config.sandbox)
      ? (config.sandbox as Record<string, unknown>)
      : null;

  if (sb) {
    const extraSandbox: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(sb)) {
      if (k !== 'mode') extraSandbox[k] = v;
    }
    if (Object.keys(extraSandbox).length > 0) {
      extraFields.sandbox = extraSandbox;
    }
  }

  const sbMode = sb?.mode;
  const direction = config.direction === 'maximize' ? 'maximize' : 'minimize';

  return {
    draft: {
      commandTemplate: Array.isArray(config.command_template)
        ? formatCommandTokens(config.command_template.filter((x): x is string => typeof x === 'string'))
        : DEFAULT_STRUCTURED_STUDY_DRAFT.commandTemplate,
      evalCommandTemplate: Array.isArray(config.eval_command_template)
        ? formatCommandTokens(config.eval_command_template.filter((x): x is string => typeof x === 'string'))
        : '',
      metric: typeof config.metric === 'string' ? config.metric : '',
      direction,
      dataset: typeof proto?.dataset === 'string' ? proto.dataset : '',
      split: typeof proto?.split === 'string' ? proto.split : '',
      evaluation: typeof proto?.evaluation === 'string' ? proto.evaluation : '',
      immutablePaths: Array.isArray(config.immutable_paths)
        ? config.immutable_paths.filter((x): x is string => typeof x === 'string').join(', ')
        : DEFAULT_STRUCTURED_STUDY_DRAFT.immutablePaths,
      mutablePaths: Array.isArray(config.mutable_paths)
        ? config.mutable_paths.filter((x): x is string => typeof x === 'string').join(', ')
        : DEFAULT_STRUCTURED_STUDY_DRAFT.mutablePaths,
      allowedOutputPaths: Array.isArray(config.allowed_output_paths)
        ? config.allowed_output_paths.filter((x): x is string => typeof x === 'string').join(', ')
        : '',
      maxRuns: typeof config.max_runs === 'number' ? String(config.max_runs) : DEFAULT_STRUCTURED_STUDY_DRAFT.maxRuns,
      maxWallTimeSec:
        typeof config.max_wall_time_sec === 'number'
          ? String(config.max_wall_time_sec)
          : DEFAULT_STRUCTURED_STUDY_DRAFT.maxWallTimeSec,
      maxTotalWallTimeSec:
        typeof config.max_total_wall_time_sec === 'number'
          ? String(config.max_total_wall_time_sec)
          : DEFAULT_STRUCTURED_STUDY_DRAFT.maxTotalWallTimeSec,
      maxConcurrentRuns:
        typeof config.max_concurrent_runs === 'number'
          ? String(config.max_concurrent_runs)
          : DEFAULT_STRUCTURED_STUDY_DRAFT.maxConcurrentRuns,
      promoteAfterSeeds:
        typeof config.promote_after_seeds === 'number'
          ? String(config.promote_after_seeds)
          : DEFAULT_STRUCTURED_STUDY_DRAFT.promoteAfterSeeds,
      promoteRequireCi: config.promote_require_ci === true,
      sandboxMode: sbMode === 'required' || sbMode === 'off' ? sbMode : 'auto',
    },
    extraFields,
  };
}

// Compare the serialized contract before leaving JSON. The structured editor
// supplies defaults and normalizes lists, which can change an explicit contract.
export function checkStructuredConversion(config: Record<string, unknown>) {
  const { draft, extraFields } = hydrateStructuredDraftFromConfig(config);
  const rebuilt = buildAutonomousConfigFromForm(draft, extraFields);
  if (!rebuilt.ok) return { ok: false, error: rebuilt.errors.join(' ') } as const;
  const fields = new Set([...Object.keys(config), ...Object.keys(rebuilt.config)]);
  const changed = [...fields].filter(key => {
    const before = config[key];
    const after = rebuilt.config[key];
    if (before === after) return false;
    if (!before || !after || typeof before !== 'object' || typeof after !== 'object'
        || Array.isArray(before) !== Array.isArray(after)) return true;
    // Only the first level of protocol, sandbox and array fields is reconstructed.
    return Object.keys(before).length !== Object.keys(after).length ||
      Object.entries(before).some(([name, value]) => !Object.hasOwn(after, name) || Reflect.get(after, name) !== value);
  });
  if (changed.length) {
    return { ok: false, error: `Switching to the structured form would change ${changed.join(', ')}. Keep editing JSON or adjust these fields first.` } as const;
  }
  return { ok: true, draft, extraFields } as const;
}

export function parseAdvancedStudyConfigJson(raw: string):
  | { ok: true; config: Record<string, unknown> }
  | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Study contract JSON cannot be empty.' };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Study contract JSON must be a JSON object.' };
    }
    return { ok: true, config: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
}
