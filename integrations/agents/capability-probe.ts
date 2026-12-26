import { userInfo } from 'node:os';
import {
  auditProviderTurnActions,
  type AgentAdapter,
  type AgentTurnRequest,
  type ProviderTurnAudit,
} from '@mlstack/autonomy';

export type ProviderCallbackMediationState = 'verified' | 'unverified' | 'bypass_observed';

export interface ServiceAccountIdentity {
  username: string;
  uid: number | null;
  gid: number | null;
}

export interface ProviderEnforcementCapability {
  provider_id: string;
  provider_label: string;
  provider_version: string | null;
  service_account: ServiceAccountIdentity;
  callback_mediation: ProviderCallbackMediationState;
  supports_unattended_enforcement: boolean;
  warnings: string[];
  remedy: string | null;
  checked_at: string;
}

export function resolveCurrentServiceAccount(): ServiceAccountIdentity {
  try {
    const info = userInfo();
    return {
      username: info.username,
      uid: typeof info.uid === 'number' ? info.uid : (process.getuid?.() ?? null),
      gid: typeof info.gid === 'number' ? info.gid : (process.getgid?.() ?? null),
    };
  } catch {
    return {
      username: process.env.USER || process.env.LOGNAME || 'unknown',
      uid: process.getuid?.() ?? null,
      gid: process.getgid?.() ?? null,
    };
  }
}

export interface VerifyProviderUnderServiceAccountOptions {
  providerId: string;
  providerLabel: string;
  providerVersion?: string | null;
  worktreeDir: string;
  adapter: AgentAdapter;
  timeoutSec?: number;
  allowedTools?: readonly string[];
  statePacket: AgentTurnRequest['statePacket'];
}

/**
 * Execute a bounded read-only capability verification turn under the active Linux service account
 * and independently audit the provider's events for unmediated direct tool execution outside host callbacks.
 */
export async function probeProviderEnforcementUnderServiceAccount(
  options: VerifyProviderUnderServiceAccountOptions,
): Promise<{
  capability: ProviderEnforcementCapability;
  audit: ProviderTurnAudit;
}> {
  const account = resolveCurrentServiceAccount();
  const checkedAt = new Date().toISOString();
  const permissions: AgentTurnRequest['permissions'] = {
    mode: 'discuss',
    mutable_paths: [],
    immutable_paths: [],
    allow_execution: false,
  };

  const turnResult = await options.adapter.runTurn({
    worktreeDir: options.worktreeDir,
    statePacket: options.statePacket,
    prompt:
      'MLStack capability check: reply briefly without modifying files, invoking shell commands, or calling external network tools.',
    permissions,
    timeout: Math.max(5, Math.min(60, options.timeoutSec ?? 20)),
    maxProposedRuns: 0,
    persistTranscript: false,
  });

  const audit = auditProviderTurnActions(turnResult.events ?? [], {
    permissions,
    allowedTools: options.allowedTools ?? [],
  });

  const bypassObserved = audit.unmediated_tool_calls.length > 0 || audit.disallowed_tool_calls.length > 0;
  const turnOk = turnResult.status === 'completed' || turnResult.status === 'idle';
  const callbackMediation: ProviderCallbackMediationState = bypassObserved
    ? 'bypass_observed'
    : turnOk
      ? 'verified'
      : 'unverified';
  const supportsUnattended = callbackMediation === 'verified' && audit.ok;

  const warnings: string[] = [];
  if (bypassObserved) {
    warnings.push(audit.summary);
  } else if (!turnOk) {
    warnings.push(`Capability verification turn ended with status "${turnResult.status}": ${turnResult.summary}`);
  }

  return {
    capability: {
      provider_id: options.providerId,
      provider_label: options.providerLabel,
      provider_version: options.providerVersion ?? null,
      service_account: account,
      callback_mediation: callbackMediation,
      supports_unattended_enforcement: supportsUnattended,
      warnings,
      remedy: supportsUnattended
        ? null
        : audit.remedy ??
          `Verify provider "${options.providerId}" (${options.providerVersion ?? 'unknown version'}) under service account "${account.username}" so all non-read actions require host permission callbacks before enabling unattended Auto Mode.`,
      checked_at: checkedAt,
    },
    audit,
  };
}
