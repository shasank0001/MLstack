/**
 * Provider-scoped model/effort state helpers and picker visibility tracking.
 * Adapted from MIT-licensed pingdotgg/t3code patterns (modelOrdering.ts,
 * modelPickerVisibility.ts, composerDraftStore.ts, ChatView.logic.ts).
 */
import type { AgentSessionConfig, ProviderSummary } from './types.js';

export interface ProviderModelPick {
  model: string;
  effort: string;
}

export type ProviderModelMemory = Record<string, ProviderModelPick>;

export function providerModelKey(providerId: string, modelSlug: string): string {
  return `${providerId || 'default'}:${modelSlug}`;
}

export function providerMemoryKey(providerId: string | null | undefined, defaultProvider?: string | null): string {
  const trimmed = (providerId ?? '').trim();
  if (trimmed) return trimmed;
  const def = (defaultProvider ?? '').trim();
  return def || '__default__';
}

export function recallProviderPick(
  memory: ProviderModelMemory,
  providerId: string | null | undefined,
  defaultProvider?: string | null,
): ProviderModelPick {
  const key = providerMemoryKey(providerId, defaultProvider);
  const saved = memory[key];
  return saved ? { model: saved.model, effort: saved.effort } : { model: '', effort: '' };
}

export function rememberProviderPick(
  memory: ProviderModelMemory,
  providerId: string | null | undefined,
  defaultProvider: string | null | undefined,
  pick: ProviderModelPick,
): ProviderModelMemory {
  const key = providerMemoryKey(providerId, defaultProvider);
  const existing = memory[key];
  if (existing && existing.model === pick.model && existing.effort === pick.effort) {
    return memory;
  }
  return {
    ...memory,
    [key]: { model: pick.model, effort: pick.effort },
  };
}

export function sanitizePickForConfig(
  pick: ProviderModelPick,
  config: AgentSessionConfig | null,
): ProviderModelPick {
  if (!config) return pick;
  let model = pick.model;
  if (model && config.models.length > 0 && !config.models.some(m => m.value === model)) {
    model = '';
  }
  let effort = pick.effort;
  if (effort) {
    const effModel = model || config.currentModel || '';
    const allowed =
      effModel && Object.prototype.hasOwnProperty.call(config.effortsByModel, effModel)
        ? config.effortsByModel[effModel]
        : null;
    if (allowed && !allowed.includes(effort)) {
      effort = '';
    } else if (config.efforts.length > 0 && !config.efforts.some(e => e.value === effort)) {
      effort = '';
    }
  }
  return { model, effort };
}

// Only a populated catalog can tell us that a previously selected ID disappeared.
// Providers without discovery still receive the original explicit selection.
export function unavailableChoice(
  selection: { provider?: string | null; model?: string | null; effort?: string | null },
  providers: ProviderSummary[] | undefined,
  config: AgentSessionConfig | null | undefined,
) {
  const { provider, model, effort } = selection;
  if (provider && providers?.length && !providers.some(p => p.id === provider)) {
    return { field: 'provider', message: `Provider “${provider}” is unavailable. Choose a provider to continue.` };
  }
  const valid = sanitizePickForConfig({ model: model ?? '', effort: effort ?? '' }, config ?? null);
  if (model && !valid.model) {
    return { field: 'model', message: `Model “${model}” is unavailable. Choose a model to continue.` };
  }
  if (effort && !valid.effort) {
    return { field: 'effort', message: `Effort “${effort}” is unavailable. Choose an effort level to continue.` };
  }
  return null;
}

export function getChatSendBlockReason(params: {
  archived?: boolean;
  available: boolean;
  activeProvider: ProviderSummary | null;
  providerLabel: string;
  draft: string;
  busy: boolean;
}): string | null {
  if (params.busy) return 'Waiting for the current response to finish.';
  if (params.archived) return 'This thread is archived. Reopen it to send messages.';
  if (params.activeProvider && !params.activeProvider.available) {
    return params.activeProvider.action
      ? `${params.providerLabel} unavailable. ${params.activeProvider.action}`
      : `${params.providerLabel} unavailable. ${params.activeProvider.detail}`;
  }
  if (params.activeProvider?.authState === 'auth_required') {
    return params.activeProvider.action
      ? `${params.providerLabel} requires sign-in. ${params.activeProvider.action}`
      : `${params.providerLabel} requires sign-in before sending.`;
  }
  if (!params.available) {
    return `${params.providerLabel} is offline. Check the connection before sending.`;
  }
  if (!params.draft.trim()) {
    return 'Enter a message to send.';
  }
  return null;
}

const openModelPickerCounts = new WeakMap<Document, number>();

export function incrementOpenModelPickerCount(doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): void {
  if (!doc) return;
  openModelPickerCounts.set(doc, (openModelPickerCounts.get(doc) ?? 0) + 1);
}

export function decrementOpenModelPickerCount(doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): void {
  if (!doc) return;
  const next = Math.max(0, (openModelPickerCounts.get(doc) ?? 0) - 1);
  if (next === 0) openModelPickerCounts.delete(doc);
  else openModelPickerCounts.set(doc, next);
}

export function hasOpenModelPicker(doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): boolean {
  if (!doc) return false;
  return (openModelPickerCounts.get(doc) ?? 0) > 0;
}
