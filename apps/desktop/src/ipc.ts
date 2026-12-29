import { isLoginProvider, type LoginProvider } from './provider-login.js';
import { isAbsolute } from 'node:path';
import { isEditorId, type EditorId, type EditorInfo, type OpenInEditorResult } from './editors.js';

export const IPC_CHANNELS = {
  getBootstrap: 'mlstack:get-bootstrap',
  pickFolder: 'mlstack:pick-folder',
  probeEditors: 'mlstack:probe-editors',
  openProviderLogin: 'mlstack:open-provider-login',
  openInEditor: 'mlstack:open-in-editor',
  notify: 'mlstack:notify',
} as const;

export interface DesktopBootstrapPayload {
  apiBaseUrl: string;
  token: string;
  role: 'desktop-admin';
  version: string;
}

export interface PickFolderOptions {
  title?: string;
  initialPath?: string;
}

export interface PickFolderResult {
  cancelled: boolean;
  path: string | null;
}

export interface OpenInEditorOptions {
  editorId: EditorId;
  path: string;
}

export interface DesktopNotificationPayload {
  title: string;
  body: string;
}

export interface IpcInvokeEventLike {
  senderFrame?: {
    url?: string | null;
    parent?: unknown;
  } | null;
}

export interface IpcMainLike {
  handle: (channel: string, listener: (event: IpcInvokeEventLike, ...args: unknown[]) => unknown) => void;
  removeHandler: (channel: string) => void;
}

export interface DesktopIpcDeps {
  getAllowedOrigin: () => string;
  getBootstrap: () => DesktopBootstrapPayload;
  pickFolder: (options: PickFolderOptions) => Promise<PickFolderResult>;
  probeEditors: () => Promise<EditorInfo[]>;
  openProviderLogin: (id: LoginProvider) => Promise<void>;
  openInEditor: (options: OpenInEditorOptions) => Promise<OpenInEditorResult>;
  notify: (payload: DesktopNotificationPayload) => Promise<void> | void;
}

const CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}]/u;
const BODY_CONTROL_CHAR_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}]/u;
const MAX_PATH_LENGTH = 4096;
const MAX_TITLE_LENGTH = 120;
const MAX_BODY_LENGTH = 500;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseAllowedLoopbackOrigin(raw: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' || !parsed.port) return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') return null;
  return parsed;
}

/**
 * Fail-closed IPC sender check requiring a top-level frame whose exact URL
 * origin matches the running local loopback daemon origin.
 */
export function isTrustedSender(event: IpcInvokeEventLike | null | undefined, allowedOrigin: string): boolean {
  const expected = parseAllowedLoopbackOrigin(allowedOrigin);
  if (!expected) return false;
  const frame = event?.senderFrame;
  if (!frame || frame.parent !== null && frame.parent !== undefined) return false;
  if (typeof frame.url !== 'string' || !frame.url) return false;

  let actual: URL;
  try {
    actual = new URL(frame.url);
  } catch {
    return false;
  }
  if (actual.protocol !== 'http:') return false;
  return actual.origin === expected.origin;
}

function validateSafeAbsolutePath(raw: unknown, label: string): string {
  if (typeof raw !== 'string') {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) {
    throw new Error(`${label} must be a non-empty path up to ${MAX_PATH_LENGTH} characters`);
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`${label} contains invalid control characters`);
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`${label} must be an absolute path`);
  }
  if (trimmed.split('/').includes('..')) {
    throw new Error(`${label} must not contain traversal segments`);
  }
  return trimmed;
}

export function validatePickFolderOptions(raw: unknown): PickFolderOptions {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw new Error('pickFolder options must be an object');
  }
  const out: PickFolderOptions = {};
  if (raw.title !== undefined) {
    if (typeof raw.title !== 'string') throw new Error('pickFolder title must be a string');
    const title = raw.title.trim();
    if (title.length > MAX_TITLE_LENGTH || CONTROL_CHAR_RE.test(title)) {
      throw new Error(`pickFolder title must be at most ${MAX_TITLE_LENGTH} printable characters`);
    }
    if (title) out.title = title;
  }
  if (raw.initialPath !== undefined && raw.initialPath !== null && raw.initialPath !== '') {
    out.initialPath = validateSafeAbsolutePath(raw.initialPath, 'pickFolder initialPath');
  }
  return out;
}

export function validateOpenInEditorOptions(raw: unknown): OpenInEditorOptions {
  if (!isPlainObject(raw)) {
    throw new Error('openInEditor options must be an object');
  }
  if (!isEditorId(raw.editorId)) {
    throw new Error(`Invalid editorId: ${String(raw.editorId)}`);
  }
  return {
    editorId: raw.editorId,
    path: validateSafeAbsolutePath(raw.path, 'openInEditor path'),
  };
}

export function validateNotificationPayload(raw: unknown): DesktopNotificationPayload {
  if (!isPlainObject(raw)) {
    throw new Error('Notification payload must be an object');
  }
  if (typeof raw.title !== 'string' || typeof raw.body !== 'string') {
    throw new Error('Notification title and body must be strings');
  }
  const title = raw.title.trim();
  const body = raw.body.trim();
  if (!title || title.length > MAX_TITLE_LENGTH || CONTROL_CHAR_RE.test(title)) {
    throw new Error(`Notification title must be 1..${MAX_TITLE_LENGTH} printable characters`);
  }
  if (body.length > MAX_BODY_LENGTH || BODY_CONTROL_CHAR_RE.test(body)) {
    throw new Error(`Notification body must be at most ${MAX_BODY_LENGTH} printable characters`);
  }
  return { title, body };
}

function assertTrusted(event: IpcInvokeEventLike, deps: DesktopIpcDeps): void {
  if (!isTrustedSender(event, deps.getAllowedOrigin())) {
    throw new Error('Forbidden: untrusted IPC sender');
  }
}

export function registerDesktopIpcHandlers(ipcMain: IpcMainLike, deps: DesktopIpcDeps): void {
  ipcMain.handle(IPC_CHANNELS.getBootstrap, event => {
    assertTrusted(event, deps);
    return deps.getBootstrap();
  });

  ipcMain.handle(IPC_CHANNELS.pickFolder, (event, rawOptions) => {
    assertTrusted(event, deps);
    return deps.pickFolder(validatePickFolderOptions(rawOptions));
  });

  ipcMain.handle(IPC_CHANNELS.probeEditors, event => {
    assertTrusted(event, deps);
    return deps.probeEditors();
  });

  ipcMain.handle(IPC_CHANNELS.openInEditor, (event, rawOptions) => {
    assertTrusted(event, deps);
    return deps.openInEditor(validateOpenInEditorOptions(rawOptions));
  });

  ipcMain.handle(IPC_CHANNELS.openProviderLogin, (event, id) => {
    assertTrusted(event, deps);
    if (!isLoginProvider(id)) throw new Error('Unsupported provider login');
    return deps.openProviderLogin(id);
  });

  ipcMain.handle(IPC_CHANNELS.notify, async (event, rawPayload) => {
    assertTrusted(event, deps);
    await deps.notify(validateNotificationPayload(rawPayload));
  });
}

export function unregisterDesktopIpcHandlers(ipcMain: IpcMainLike): void {
  for (const channel of Object.values(IPC_CHANNELS)) {
    ipcMain.removeHandler(channel);
  }
}
