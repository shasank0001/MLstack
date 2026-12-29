type ChatPresetMode = 'discuss' | 'plan' | 'act';

export interface ChatWorkflowPreset {
  id: 'define' | 'onboard' | 'experiment' | 'review' | 'resume';
  label: string;
  description: string;
  recommended_mode: 'discuss' | 'plan';
  guidance: string;
}

export interface ChatProfilePreset {
  id: 'researcher' | 'perf-optimizer' | 'data-curator';
  label: string;
  description: string;
  guidance: string;
}

export const CHAT_WORKFLOW_PRESETS: readonly ChatWorkflowPreset[] = [
  {
    id: 'define',
    label: 'Define',
    description: 'Define study goal, invariant metric, budget, mutable/immutable paths and keep/discard rules.',
    recommended_mode: 'discuss',
    guidance:
      'Focus on drafting a falsifiable ML Study Contract: invariant primary metric, split hygiene, mutable vs immutable paths, compute budget, and explicit keep/discard rules.',
  },
  {
    id: 'onboard',
    label: 'Onboard',
    description: 'Map repo entrypoint, connect metrics capture and run ordered baseline sanity checks.',
    recommended_mode: 'discuss',
    guidance:
      'Focus on repository onboarding: identify training/evaluation entrypoints, progressive metrics capture, and ordered baseline verification without unnecessary rewrites.',
  },
  {
    id: 'experiment',
    label: 'Experiment',
    description: 'Propose or run a single controlled experiment; launch only in act mode after host approval.',
    recommended_mode: 'plan',
    guidance:
      'Focus on designing a single controlled experiment against the active baseline with a clear hypothesis, isolated variable change, and expected diagnostic outcome.',
  },
  {
    id: 'review',
    label: 'Review',
    description: 'Audit leakage, comparison fairness, multi-seed statistical validity and evidence-linked reports.',
    recommended_mode: 'discuss',
    guidance:
      'Focus on pre-promotion and morning-after study review: audit diffs, simplicity, holdout peeks, comparability tiers, multi-seed statistical significance, and error slices.',
  },
  {
    id: 'resume',
    label: 'Resume',
    description: 'Recover current research state, active runs and the next unresolved decision.',
    recommended_mode: 'discuss',
    guidance:
      'Focus on recovering current study state, active or interrupted runs, recent findings, and identifying the next unresolved decision.',
  },
] as const;

export const CHAT_PROFILE_PRESETS: readonly ChatProfilePreset[] = [
  {
    id: 'researcher',
    label: 'Researcher',
    description: 'Scientific ML experiment researcher prioritizing falsifiable hypotheses and statistical rigor.',
    guidance:
      'Adopt the ML Researcher perspective: prioritize controlled single-variable experiments, statistical comparability, simplicity, and reproducible evidence over ad-hoc tweaks.',
  },
  {
    id: 'perf-optimizer',
    label: 'Perf Optimizer',
    description: 'Throughput and VRAM optimizer with strict metric-parity guards.',
    guidance:
      'Adopt the Performance Optimizer perspective: target throughput, latency, and VRAM efficiency while strictly verifying primary metric parity and numerical stability.',
  },
  {
    id: 'data-curator',
    label: 'Data Curator',
    description: 'Dataset quality, leakage auditing, and split-integrity specialist.',
    guidance:
      'Adopt the Data Curator perspective: audit dataset distributions, label noise, duplicates, preprocessing leakage, and strict train/val/test split integrity.',
  },
] as const;

export function parseChatWorkflowPreset(raw: unknown): ChatWorkflowPreset | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('Invalid workflow preset'), { statusCode: 400 });
  }
  const found = CHAT_WORKFLOW_PRESETS.find(item => item.id === raw.trim());
  if (!found) {
    throw Object.assign(
      new Error(`Unknown workflow preset "${raw.trim()}". Available: ${CHAT_WORKFLOW_PRESETS.map(w => w.id).join(', ')}`),
      { statusCode: 400 },
    );
  }
  return found;
}

export function parseChatProfilePreset(raw: unknown): ChatProfilePreset | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error('Invalid profile preset'), { statusCode: 400 });
  }
  const found = CHAT_PROFILE_PRESETS.find(item => item.id === raw.trim());
  if (!found) {
    throw Object.assign(
      new Error(`Unknown profile preset "${raw.trim()}". Available: ${CHAT_PROFILE_PRESETS.map(p => p.id).join(', ')}`),
      { statusCode: 400 },
    );
  }
  return found;
}

export function listPublicChatPresets() {
  return {
    workflows: CHAT_WORKFLOW_PRESETS.map(({ id, label, description, recommended_mode }) => ({
      id,
      label,
      description,
      recommended_mode,
    })),
    profiles: CHAT_PROFILE_PRESETS.map(({ id, label, description }) => ({
      id,
      label,
      description,
    })),
  };
}

/**
 * Formats non-escalating prompt context for a selected workflow and/or specialist profile.
 * Never alters host-enforced workflow modes or execution permissions.
 */
export function formatChatPresetPrefix(
  mode: ChatPresetMode,
  workflow: ChatWorkflowPreset | null,
  profile: ChatProfilePreset | null,
  automatic = false,
): string {
  if (!workflow && !profile && !automatic) return '';
  const lines = [
    `[MLStack guidance · host mode: ${mode}]`,
    'Host permissions remain strictly enforced; workflow or profile guidance never widens edit or execution authority.',
  ];
  if (automatic) {
    lines.push(
      'For this request, silently choose the most relevant workflow and specialist profile below. Apply only the matching guidance. Skip either if unrelated. Respect explicit requests and the current host mode.',
      ...CHAT_WORKFLOW_PRESETS.map(w => `Workflow (${w.id}): ${w.guidance}`),
      ...CHAT_PROFILE_PRESETS.map(p => `Profile (${p.id}): ${p.guidance}`),
      '[End of guidance]',
    );
  }
  if (workflow) {
    lines.push(`Workflow (${workflow.id}): ${workflow.guidance}`);
  }
  if (profile) {
    lines.push(`Profile (${profile.id}): ${profile.guidance}`);
  }
  return `${lines.join('\n')}\n\n`;
}
