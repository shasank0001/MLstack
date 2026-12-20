/**
 * Pure 3-stage provider readiness state machine separating:
 *   1. installed (CLI binary discovered locally)
 *   2. signedIn  ('yes' | 'no' | 'unknown')
 *   3. verified  (non-billable auth/session probe completed successfully)
 *
 * Adapted from MIT-licensed pingdotgg/t3code (providerReadiness.logic.ts).
 */
import type { AntigravityConnectionState } from './acp/index.js';

export type ProviderSetupStage =
  | 'checking'
  | 'disabled'
  | 'install'
  | 'signIn'
  | 'attention'
  | 'ready';

export type ProviderSignedInState = 'yes' | 'no' | 'unknown';

export type ProviderAuthState = AntigravityConnectionState | 'unverified';

export type ProviderKind = 'acp' | 'codex' | 'claude' | 'mock';

export interface ProviderReadinessStages {
  installed: boolean;
  signedIn: ProviderSignedInState;
  verified: boolean;
}

export interface ProviderReadinessInput {
  providerId: string;
  label: string;
  kind: ProviderKind;
  installed: boolean;
  authState: ProviderAuthState;
  verified: boolean;
  checking?: boolean;
  disabled?: boolean;
  detail?: string | null;
  action?: string | null;
  signInCommand?: string | null;
}

export interface ProviderReadinessState {
  stage: ProviderSetupStage;
  stages: ProviderReadinessStages;
  summary: string;
  signInCommand: string | null;
  action: string | null;
  canVerify: boolean;
  canSend: boolean;
}

const SAFE_SHELL_TOKEN_RE = /^[A-Za-z0-9._/@:-]+$/;

/**
 * Quote a CLI executable path or binary name safely for copyable POSIX shell commands.
 */
export function quoteProviderBinary(binary: string): string {
  const trimmed = binary.trim();
  if (!trimmed) return "''";
  if (SAFE_SHELL_TOKEN_RE.test(trimmed)) return trimmed;
  return `'${trimmed.replaceAll("'", "'\\''")}'`;
}

/**
 * Return the verified CLI sign-in command for a provider, never inventing flags.
 * Verified against local CLI `--help`:
 * - antigravity: `agy login`
 * - claude:      `claude auth login`
 * - codex:       `codex login`
 * - mistral-vibe:`vibe-acp --setup` (if binary is vibe-acp) or `vibe --setup`
 * - gemini-cli:  `gemini`
 */
export function resolveVerifiedSignInCommand(
  providerId: string,
  executablePath?: string | null,
  explicitCommand?: string | null,
): string | null {
  const trimmedExplicit = explicitCommand?.trim();
  if (trimmedExplicit) return trimmedExplicit;

  const id = providerId.trim().toLowerCase();
  const base = executablePath
    ? executablePath.trim().split('/').at(-1)?.toLowerCase() ?? ''
    : '';

  switch (id) {
    case 'antigravity':
      return 'agy login';
    case 'claude':
      return 'claude auth login';
    case 'codex':
      return 'codex login';
    case 'mistral-vibe':
      return base === 'vibe-acp' ? 'vibe-acp --setup' : 'vibe --setup';
    case 'gemini-cli':
      return 'gemini';
    case 'mock':
      return null;
    default:
      return null;
  }
}

/**
 * Derive honest 3-stage readiness flags (`installed`, `signedIn`, `verified`).
 * Installed non-mock providers start as `signedIn: 'unknown', verified: false`
 * until a non-billable probe actually succeeds.
 */
export function deriveProviderStages(params: {
  kind: ProviderKind;
  installed: boolean;
  authState: ProviderAuthState;
  verified: boolean;
}): ProviderReadinessStages {
  if (!params.installed || params.authState === 'not_configured') {
    return { installed: false, signedIn: 'no', verified: false };
  }
  if (params.kind === 'mock') {
    return { installed: true, signedIn: 'yes', verified: true };
  }
  if (params.authState === 'auth_required') {
    return { installed: true, signedIn: 'no', verified: false };
  }
  if (params.authState === 'ready' && params.verified) {
    return { installed: true, signedIn: 'yes', verified: true };
  }
  return { installed: true, signedIn: 'unknown', verified: false };
}

/**
 * Pure mapping from provider discovery/auth/verification facts to the 6-value setup stage.
 */
export function getProviderReadinessState(input: ProviderReadinessInput): ProviderReadinessState {
  const signInCommand = input.signInCommand ?? null;
  const stages = deriveProviderStages({
    kind: input.kind,
    installed: input.installed,
    authState: input.authState,
    verified: input.verified,
  });

  if (input.disabled) {
    return {
      stage: 'disabled',
      stages,
      summary: input.detail?.trim() || `${input.label} is disabled.`,
      signInCommand,
      action: input.action ?? null,
      canVerify: false,
      canSend: false,
    };
  }

  if (input.checking) {
    return {
      stage: 'checking',
      stages,
      summary: `Checking ${input.label} connection and authentication…`,
      signInCommand,
      action: null,
      canVerify: false,
      canSend: false,
    };
  }

  if (!stages.installed) {
    return {
      stage: 'install',
      stages,
      summary: input.detail?.trim() || `${input.label} CLI is not installed.`,
      signInCommand,
      action: input.action ?? null,
      canVerify: false,
      canSend: false,
    };
  }

  if (input.authState === 'auth_required' || stages.signedIn === 'no') {
    const defaultAction = signInCommand
      ? `Run \`${signInCommand}\` in your terminal, then verify.`
      : `Sign in to ${input.label} in your terminal, then verify.`;
    return {
      stage: 'signIn',
      stages,
      summary: input.detail?.trim() || `${input.label} requires sign-in.`,
      signInCommand,
      action: input.action ?? defaultAction,
      canVerify: true,
      canSend: false,
    };
  }

  if (stages.verified && input.authState === 'ready') {
    return {
      stage: 'ready',
      stages,
      summary: input.detail?.trim() || `${input.label} connection verified.`,
      signInCommand,
      action: null,
      canVerify: true,
      canSend: true,
    };
  }

  const unverifiedHint =
    input.authState === 'unverified'
      ? input.detail?.trim() || `${input.label} is installed. Verify connection and sign-in status before use.`
      : input.detail?.trim() || `${input.label} verification failed. Check the CLI and retry.`;

  const fallbackAction =
    input.authState === 'unverified'
      ? 'Click Verify to run a non-billable connection check.'
      : input.action ?? (signInCommand ? `Run \`${signInCommand}\` if needed, then retry.` : 'Retry verification.');

  return {
    stage: 'attention',
    stages,
    summary: unverifiedHint,
    signInCommand,
    action: input.action ?? fallbackAction,
    canVerify: true,
    canSend: input.kind === 'mock',
  };
}
