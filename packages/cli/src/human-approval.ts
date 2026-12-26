import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { HumanApprovalDecision } from '@mlstack/contracts';
import { MAX_IMMUTABLE_FILE_BYTES } from '@mlstack/engine';

const ZENITY = '/usr/bin/zenity';
const MAX_REVIEW_BYTES = MAX_IMMUTABLE_FILE_BYTES + 64 * 1024;

export function validateHumanApprovalMessage(message: string): void {
  if (!message.trim()) throw new Error('Approval review must include the action details.');
  if (Buffer.byteLength(message, 'utf8') > MAX_REVIEW_BYTES) {
    throw new Error('Approval review exceeds the display limit. Open MLStack Desktop to review the action.');
  }
  if (/[\p{Cc}\p{Cf}\p{Cs}\uFFFD]/u.test(message.replace(/[\n\t]/g, ''))) {
    throw new Error('Approval review contains disallowed control or direction characters.');
  }
}

function trustedZenity(): string {
  try {
    if (realpathSync(ZENITY) !== ZENITY) throw new Error();
    const executable = statSync(ZENITY);
    if (!executable.isFile() || !(executable.mode & 0o111) || executable.uid !== 0 || (executable.mode & 0o022)) {
      throw new Error();
    }
    for (const directory of [dirname(ZENITY), '/usr', '/']) {
      const info = statSync(directory);
      if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) throw new Error();
    }
    return ZENITY;
  } catch {
    throw new Error('Approval with --dialog requires a trusted system executable at /usr/bin/zenity. Use MLStack Desktop if it is unavailable.');
  }
}

function ownedDisplayPath(path: string | undefined, directory: boolean): path is string {
  if (!path?.startsWith('/')) return false;
  try {
    const info = statSync(path);
    return realpathSync(path) === path && info.uid === process.getuid?.() &&
      (directory ? info.isDirectory() && !(info.mode & 0o077) : info.isFile() && !(info.mode & 0o022));
  } catch {
    return false;
  }
}

export function buildSanitizedGuiEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    NO_AT_BRIDGE: '1',
    GTK_A11Y: 'none',
    GSETTINGS_BACKEND: 'memory',
  };
  if (source.DISPLAY && /^:[0-9]+(?:\.[0-9]+)?$/.test(source.DISPLAY)) {
    env.DISPLAY = source.DISPLAY;
    if (ownedDisplayPath(source.XAUTHORITY, false)) env.XAUTHORITY = source.XAUTHORITY;
  }
  if (ownedDisplayPath(source.XDG_RUNTIME_DIR, true)) {
    env.XDG_RUNTIME_DIR = source.XDG_RUNTIME_DIR;
    if (source.WAYLAND_DISPLAY && /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(source.WAYLAND_DISPLAY)) {
      env.WAYLAND_DISPLAY = source.WAYLAND_DISPLAY;
    }
  }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    throw new Error('Approval with --dialog requires a local DISPLAY or WAYLAND_DISPLAY session.');
  }
  return env;
}

/**
 * Map a `/usr/bin/zenity --text-info --checkbox --timeout=...` exit status to a distinct
 * human approval outcome.
 * - Exit 0 (clean stdin, no signal): approved
 * - Exit 1 (no signal): explicit human refusal (Cancel / Close)
 * - Exit 5 (no signal): dialog timeout / expiry (never accepted, never treated as refusal)
 * - SIGINT / SIGTERM: cancelled before confirmation
 * - Any other exit code, signal, or stdin/display failure: display_failed
 */
export function classifyZenityApprovalExit(
  code: number | null,
  signal: NodeJS.Signals | null,
  inputError: boolean,
): HumanApprovalDecision {
  if (code === 0 && !signal && !inputError) {
    return { outcome: 'approved', exit_code: 0 };
  }
  if (!signal && code === 1 && !inputError) {
    return {
      outcome: 'refused',
      exit_code: 1,
      reason: 'Human explicitly refused the approval dialog.',
    };
  }
  if (!signal && code === 5 && !inputError) {
    return {
      outcome: 'expired',
      exit_code: 5,
      reason: 'Approval dialog expired without confirmation. Revalidate and reopen the request to review again.',
    };
  }
  if (signal === 'SIGINT' || signal === 'SIGTERM') {
    return {
      outcome: 'cancelled',
      exit_code: code,
      reason: `Approval dialog was cancelled (${signal}) before confirmation.`,
    };
  }
  return {
    outcome: 'display_failed',
    exit_code: code,
    reason: 'The approval dialog could not display and confirm the complete review.',
  };
}

/** Present the complete review as plain text and return a structured HumanApprovalDecision. */
export async function invokeTrustedGuiApprovalDecision(message: string): Promise<HumanApprovalDecision> {
  let env: NodeJS.ProcessEnv;
  let zenityPath: string;
  try {
    env = buildSanitizedGuiEnv();
    zenityPath = trustedZenity();
  } catch (error) {
    return {
      outcome: 'display_failed',
      exit_code: null,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const child = spawn(zenityPath, [
    '--text-info',
    '--title=MLStack Approval',
    '--width=840',
    '--height=620',
    '--ok-label=Confirm',
    '--cancel-label=Cancel',
    '--checkbox=I have reviewed the details and confirm this action',
    '--timeout=300',
  ], { cwd: '/', env, stdio: ['pipe', 'ignore', 'ignore'] });
  return new Promise((resolve) => {
    let inputError = false;
    let settled = false;
    let timedOutHard = false;
    const finish = (decision: HumanApprovalDecision) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(decision);
    };
    child.stdin.on('error', () => { inputError = true; });
    child.stdin.end(message, 'utf8');
    const deadline = setTimeout(() => {
      timedOutHard = true;
      child.kill('SIGKILL');
    }, 305_000);
    deadline.unref();
    child.once('error', error => {
      finish({
        outcome: 'display_failed',
        exit_code: null,
        reason: `The approval dialog could not start: ${error instanceof Error ? error.message : String(error)}`,
      });
    });
    child.once('close', (code, signal) => {
      if (timedOutHard) {
        finish({
          outcome: 'expired',
          exit_code: code,
          reason: 'Approval dialog exceeded the display deadline and expired without confirmation.',
        });
        return;
      }
      finish(classifyZenityApprovalExit(code, signal, inputError));
    });
  });
}

/** Present the complete review as plain text and accept only a successful checked confirmation. */
export async function invokeTrustedGuiApproval(message: string): Promise<boolean> {
  const decision = await invokeTrustedGuiApprovalDecision(message);
  if (decision.outcome === 'display_failed') {
    throw new Error(decision.reason || 'The approval dialog could not display and confirm the complete review.');
  }
  return decision.outcome === 'approved';
}

export interface TrustedPasswordPromptResult {
  outcome: 'entered' | 'refused' | 'expired' | 'cancelled' | 'display_failed';
  passphrase: string | null;
  reason?: string;
}

/** Prompt the local human for a private-key passphrase with distinct refusal vs expiry outcomes. */
export async function invokeTrustedGuiPasswordPromptDecision(
  title = 'MLStack Approver Key Passphrase',
): Promise<TrustedPasswordPromptResult> {
  let env: NodeJS.ProcessEnv;
  let zenityPath: string;
  try {
    env = buildSanitizedGuiEnv();
    zenityPath = trustedZenity();
  } catch (error) {
    return {
      outcome: 'display_failed',
      passphrase: null,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const child = spawn(
    zenityPath,
    ['--password', `--title=${title}`, '--timeout=120'],
    { cwd: '/', env, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let timedOutHard = false;
    const finish = (res: TrustedPasswordPromptResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(res);
    };
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    const deadline = setTimeout(() => {
      timedOutHard = true;
      child.kill('SIGKILL');
    }, 125_000);
    deadline.unref();
    child.once('error', error => {
      finish({
        outcome: 'display_failed',
        passphrase: null,
        reason: error instanceof Error ? error.message : String(error),
      });
    });
    child.once('close', (code, signal) => {
      if (timedOutHard) {
        finish({ outcome: 'expired', passphrase: null, reason: 'Passphrase prompt expired.' });
        return;
      }
      if (code === 0 && !signal) {
        const text = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
        finish({ outcome: 'entered', passphrase: text });
      } else if (!signal && code === 1) {
        finish({ outcome: 'refused', passphrase: null, reason: 'Passphrase prompt cancelled by user.' });
      } else if (!signal && code === 5) {
        finish({ outcome: 'expired', passphrase: null, reason: 'Passphrase prompt timed out and expired.' });
      } else if (signal === 'SIGINT' || signal === 'SIGTERM') {
        finish({ outcome: 'cancelled', passphrase: null, reason: `Passphrase prompt interrupted (${signal}).` });
      } else {
        finish({
          outcome: 'display_failed',
          passphrase: null,
          reason: 'Passphrase prompt could not complete via /usr/bin/zenity.',
        });
      }
    });
  });
}

/** Prompt the local human for a private-key passphrase using trusted system Zenity. */
export async function invokeTrustedGuiPasswordPrompt(
  title = 'MLStack Approver Key Passphrase',
): Promise<string | null> {
  const res = await invokeTrustedGuiPasswordPromptDecision(title);
  if (res.outcome === 'display_failed') {
    throw new Error(res.reason || 'Passphrase prompt could not complete via /usr/bin/zenity.');
  }
  return res.outcome === 'entered' ? res.passphrase : null;
}
