import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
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

/** Present the complete review as plain text and accept only a successful checked confirmation. */
export async function invokeTrustedGuiApproval(message: string): Promise<boolean> {
  const env = buildSanitizedGuiEnv();
  const child = spawn(trustedZenity(), [
    '--text-info',
    '--title=MLStack Approval',
    '--width=840',
    '--height=620',
    '--ok-label=Confirm',
    '--cancel-label=Cancel',
    '--checkbox=I have reviewed the details and confirm this action',
    '--timeout=300',
  ], { cwd: '/', env, stdio: ['pipe', 'ignore', 'ignore'] });
  return new Promise((resolve, reject) => {
    let inputError = false;
    child.stdin.on('error', () => { inputError = true; });
    child.stdin.end(message, 'utf8');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 305_000);
    deadline.unref();
    child.once('error', error => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(deadline);
      if (code === 0 && !signal && !inputError) resolve(true);
      else if (!signal && (code === 1 || code === 5)) resolve(false);
      else reject(new Error('The approval dialog could not display and confirm the complete review.'));
    });
  });
}

/** Prompt the local human for a private-key passphrase using trusted system Zenity. */
export async function invokeTrustedGuiPasswordPrompt(
  title = 'MLStack Approver Key Passphrase',
): Promise<string | null> {
  const env = buildSanitizedGuiEnv();
  const child = spawn(
    trustedZenity(),
    ['--password', `--title=${title}`, '--timeout=120'],
    { cwd: '/', env, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    const deadline = setTimeout(() => child.kill('SIGKILL'), 125_000);
    deadline.unref();
    child.once('error', error => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(deadline);
      if (code === 0 && !signal) {
        const text = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
        resolve(text);
      } else if (!signal && (code === 1 || code === 5)) {
        resolve(null);
      } else {
        reject(new Error('Passphrase prompt could not complete via /usr/bin/zenity.'));
      }
    });
  });
}
