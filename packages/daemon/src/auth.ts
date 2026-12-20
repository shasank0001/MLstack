import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { isLoopbackAddress } from './net.js';
import type { AuthenticatedSession, DaemonScope, DaemonTokenRole } from './types.js';

export const DAEMON_AUTH_VERSION = 1 as const;
export const DEFAULT_REMOTE_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export const ALL_DAEMON_SCOPES: readonly DaemonScope[] = [
  'read',
  'write',
  'pause',
  'steer',
  'resume',
  'stop',
  'auto_start',
  'approve',
  'unlock',
  'apply',
  'projects',
] as const;

export const ROLE_SCOPES: Record<DaemonTokenRole, ReadonlySet<DaemonScope>> = {
  'desktop-admin': new Set<DaemonScope>(ALL_DAEMON_SCOPES),
  // Anyone on loopback can fetch the HTML token. Give it no human decision scopes.
  'browser-local': new Set<DaemonScope>(['read', 'write', 'pause', 'steer', 'resume', 'stop', 'auto_start', 'projects']),
  'remote-monitor': new Set<DaemonScope>(['read', 'pause', 'steer', 'resume', 'stop']),
  coordinator: new Set<DaemonScope>(['read', 'pause', 'steer', 'resume', 'stop', 'auto_start', 'projects']),
};

export function tokensMatch(expected: string, actual: string | undefined): boolean {
  if (!actual || !expected) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function tokenId(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 12);
}

export function validateSecretString(raw: string, label: string): string {
  const cleaned = raw.replace(/\r?\n$/, '');
  if (!cleaned || cleaned.length < 16) {
    throw new Error(`${label} must be at least 16 characters`);
  }
  if (/[\s\p{Cc}\p{Cf}]/u.test(cleaned)) {
    throw new Error(`${label} must not contain whitespace or control characters`);
  }
  return cleaned;
}

/**
 * Read a daemon auth secret from a numeric file descriptor (e.g. stdin=0 or an inherited pipe FD).
 * Avoids exposing `desktop-admin` secrets on argv, public env vars, or disk.
 */
export function readSecretFromFd(fd: number, label = 'secret'): string {
  if (!Number.isInteger(fd) || fd < 0) {
    throw new Error(`Invalid file descriptor for ${label}: ${String(fd)}`);
  }
  const raw = readFileSync(fd, 'utf8');
  return validateSecretString(raw, label);
}

/**
 * Extract bearer or `X-MLStack-Token` credential from an HTTP request.
 * Returns `{ conflict: true }` if duplicate or conflicting credential headers are supplied.
 */
export function extractRequestToken(
  req: IncomingMessage,
): { token: string | undefined; conflict: boolean } {
  const xHeaders = req.headersDistinct['x-mlstack-token'];
  const authHeaders = req.headersDistinct.authorization;

  let xTok: string | undefined;
  if (xHeaders && xHeaders.length > 0) {
    if (xHeaders.length > 1) return { token: undefined, conflict: true };
    const trimmed = xHeaders[0]!.trim();
    if (trimmed) xTok = trimmed;
  }

  let bearerTok: string | undefined;
  if (authHeaders && authHeaders.length > 0) {
    if (authHeaders.length > 1) return { token: undefined, conflict: true };
    const rawAuth = authHeaders[0]!.trim();
    const match = /^Bearer\s+(\S+)$/i.exec(rawAuth);
    if (!match) return { token: undefined, conflict: true };
    bearerTok = match[1]!;
  }

  if (xTok && bearerTok && !tokensMatch(xTok, bearerTok)) {
    return { token: undefined, conflict: true };
  }
  return { token: xTok ?? bearerTok, conflict: false };
}

export function remoteMonitorCookieName(port: number): string {
  return `mlstack_remote_${port}`;
}

export function extractRemoteMonitorCookie(req: IncomingMessage, expectedPort: number): string | undefined {
  if (!Number.isInteger(expectedPort) || expectedPort <= 0) return undefined;
  const rawCookies = req.headersDistinct.cookie;
  if (!rawCookies || rawCookies.length === 0) return undefined;
  const targetName = remoteMonitorCookieName(expectedPort);
  let matched: string | undefined;
  for (const header of rawCookies) {
    for (const part of header.split(';')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const name = part.slice(0, eq).trim();
      if (name !== targetName) continue;
      const val = part.slice(eq + 1).trim();
      if (matched !== undefined && matched !== val) return undefined;
      if (val) matched = val;
    }
  }
  return matched;
}

export function hasReverseProxyHeaders(req: IncomingMessage): boolean {
  return Boolean(
    req.headers['x-forwarded-for'] !== undefined ||
    req.headers['x-forwarded-host'] !== undefined ||
    req.headers['x-forwarded-proto'] !== undefined ||
    req.headers.forwarded !== undefined ||
    req.headers['tailscale-user-login'] !== undefined,
  );
}

export function isLoopbackHostHeader(req: IncomingMessage): boolean {
  const hosts = req.headersDistinct.host;
  if (!hosts || hosts.length !== 1) return false;
  const raw = hosts[0]!.trim().toLowerCase();
  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    if (close === -1) return false;
    return raw.slice(1, close) === '::1';
  }
  const hostOnly = raw.split(':', 1)[0] ?? '';
  return hostOnly === '127.0.0.1' || hostOnly === 'localhost';
}

export function validateRemoteCookieCsrfHeaders(
  req: IncomingMessage,
): { ok: true } | { ok: false; reason: string } {
  const method = (req.method ?? 'GET').toUpperCase();
  const isMutation = method !== 'GET' && method !== 'HEAD';

  const fetchSites = req.headersDistinct['sec-fetch-site'];
  let verifiedSameOriginFetchSite = false;
  if (fetchSites && fetchSites.length > 0) {
    if (fetchSites.length !== 1) {
      return { ok: false, reason: 'Duplicate Sec-Fetch-Site header rejected' };
    }
    const site = fetchSites[0]!.trim().toLowerCase();
    if (isMutation) {
      if (site !== 'same-origin') {
        return { ok: false, reason: `Cross-site remote mutation blocked (Sec-Fetch-Site: ${site})` };
      }
      verifiedSameOriginFetchSite = true;
    } else if (site !== 'same-origin' && site !== 'none') {
      return { ok: false, reason: `Cross-site remote request blocked (Sec-Fetch-Site: ${site})` };
    }
  }

  const origins = req.headersDistinct.origin;
  let verifiedMatchingOrigin = false;
  if (origins && origins.length > 0) {
    if (origins.length !== 1) {
      return { ok: false, reason: 'Duplicate Origin header rejected' };
    }
    const rawOrigin = origins[0]!.trim();
    if (!rawOrigin || rawOrigin.toLowerCase() === 'null') {
      return { ok: false, reason: 'Opaque Origin: null rejected' };
    }
    let parsed: URL;
    try {
      parsed = new URL(rawOrigin);
    } catch {
      return { ok: false, reason: 'Malformed Origin header rejected' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, reason: 'Origin protocol must be http: or https:' };
    }
    const hosts = req.headersDistinct.host;
    const reqHost = hosts?.length === 1 ? hosts[0]!.trim().toLowerCase() : '';
    const originHost = parsed.host.toLowerCase();
    const originDefaultPort = parsed.protocol === 'https:' ? '443' : '80';
    const normalizedReqHost = reqHost.includes(':') ? reqHost : `${reqHost}:${originDefaultPort}`;
    const normalizedOriginHost = originHost.includes(':') ? originHost : `${originHost}:${originDefaultPort}`;
    if (!reqHost || normalizedOriginHost !== normalizedReqHost) {
      return { ok: false, reason: `Origin host mismatch (expected ${reqHost}, received ${originHost})` };
    }
    verifiedMatchingOrigin = true;
  }

  // Positive CSRF verification on cookie-authenticated mutations: do not allow omitting both headers.
  if (isMutation && !verifiedSameOriginFetchSite && !verifiedMatchingOrigin) {
    return {
      ok: false,
      reason: 'Cookie-authenticated mutations require Origin or Sec-Fetch-Site: same-origin',
    };
  }

  return { ok: true };
}

/**
 * Validate browser CSRF headers (`Sec-Fetch-Site` and `Origin`) on loopback browser requests.
 * Rejects cross-site/same-site requests, `Origin: null`, non-http origins, non-loopback hosts, and mismatched ports.
 */
export function validateBrowserCsrfHeaders(
  req: IncomingMessage,
  expectedPort: number,
): { ok: true } | { ok: false; reason: string } {
  const fetchSites = req.headersDistinct['sec-fetch-site'];
  if (fetchSites && fetchSites.length > 0) {
    if (fetchSites.length !== 1) {
      return { ok: false, reason: 'Duplicate Sec-Fetch-Site header rejected' };
    }
    const site = fetchSites[0]!.trim().toLowerCase();
    if (site !== 'same-origin' && site !== 'none') {
      return { ok: false, reason: `Cross-site browser request blocked (Sec-Fetch-Site: ${site})` };
    }
  }

  const origins = req.headersDistinct.origin;
  if (origins && origins.length > 0) {
    if (origins.length !== 1) {
      return { ok: false, reason: 'Duplicate Origin header rejected' };
    }
    const rawOrigin = origins[0]!.trim();
    if (!rawOrigin || rawOrigin.toLowerCase() === 'null') {
      return { ok: false, reason: 'Opaque Origin: null rejected' };
    }
    let parsed: URL;
    try {
      parsed = new URL(rawOrigin);
    } catch {
      return { ok: false, reason: 'Malformed Origin header rejected' };
    }
    if (parsed.protocol !== 'http:') {
      return { ok: false, reason: 'Origin protocol must be http: for local loopback session' };
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
      return { ok: false, reason: `Non-loopback Origin rejected (${host})` };
    }
    if (expectedPort > 0) {
      const originPort = parsed.port ? Number(parsed.port) : 80;
      if (originPort !== expectedPort) {
        return { ok: false, reason: `Origin port mismatch (expected ${expectedPort}, received ${originPort})` };
      }
    }
  }

  return { ok: true };
}

interface RegisteredCredential {
  secret: string;
  session: AuthenticatedSession;
  expiresAtMs?: number;
}

export type AuthResult =
  | { ok: true; session: AuthenticatedSession | null }
  | { ok: false; statusCode: 403; error: string };

export interface DaemonAuthManagerOptions {
  adminToken?: string;
  browserLocal?: boolean;
  remoteMonitorTokens?: string[];
  coordinatorToken?: string;
  requireAuthForReads?: boolean;
  onRemoteSessionsRevoked?: () => void;
}

/**
 * Versioned, scope-based daemon auth manager.
 * - `desktop-admin`: full scopes (`approve`, `unlock`, `apply`, etc.), never injected into HTML.
 * - `browser-local`: no human decision scopes, strictly loopback-only + `Origin`/`Sec-Fetch-Site` CSRF enforcement.
 * - `remote-monitor`: `read`, `pause`, `steer`, `resume`, `stop` only (`approve`/`unlock`/`apply` return 403).
 * - `coordinator`: `read`, `pause`, `steer`, `resume`, `stop`, `auto_start`, `projects` (no `approve`/`unlock`/`apply`).
 */
export class DaemonAuthManager {
  readonly authVersion = DAEMON_AUTH_VERSION;
  readonly browserLocalToken: string | null;
  readonly adminToken: string | null;
  readonly coordinatorToken: string;
  readonly requireAuthForReads: boolean;
  private readonly credentials: RegisteredCredential[] = [];
  private readonly streamKeyToCred = new Map<string, RegisteredCredential>();
  private readonly revokeListeners = new Set<() => void>();

  constructor(options: DaemonAuthManagerOptions = {}) {
    this.requireAuthForReads = Boolean(options.requireAuthForReads);
    if (options.onRemoteSessionsRevoked) {
      this.revokeListeners.add(options.onRemoteSessionsRevoked);
    }

    this.adminToken = options.adminToken ? validateSecretString(options.adminToken, 'adminToken') : null;
    if (this.adminToken) {
      this.registerToken('desktop-admin', this.adminToken);
    }

    const enableBrowserLocal = options.browserLocal ?? true;
    if (enableBrowserLocal) {
      this.browserLocalToken = randomBytes(32).toString('hex');
      this.registerToken('browser-local', this.browserLocalToken);
    } else {
      this.browserLocalToken = null;
    }

    this.coordinatorToken = options.coordinatorToken
      ? validateSecretString(options.coordinatorToken, 'coordinatorToken')
      : randomBytes(32).toString('hex');
    this.registerToken('coordinator', this.coordinatorToken);

    for (const remoteTok of options.remoteMonitorTokens ?? []) {
      this.registerToken('remote-monitor', validateSecretString(remoteTok, 'remoteMonitorToken'));
    }
  }

  onRemoteSessionsRevoked(listener: () => void): () => void {
    this.revokeListeners.add(listener);
    return () => this.revokeListeners.delete(listener);
  }

  private pruneExpiredCredentials(nowMs = Date.now()): void {
    for (let i = this.credentials.length - 1; i >= 0; i--) {
      const cred = this.credentials[i]!;
      if (cred.expiresAtMs !== undefined && nowMs >= cred.expiresAtMs) {
        this.streamKeyToCred.delete(cred.session.streamKey);
        this.credentials.splice(i, 1);
      }
    }
  }

  private registerToken(role: DaemonTokenRole, secret: string, ttlMs?: number): AuthenticatedSession {
    this.pruneExpiredCredentials();
    const existing = this.credentials.find(c => tokensMatch(c.secret, secret));
    if (existing) {
      throw new Error(`Duplicate daemon auth token registered (conflicts with role ${existing.session.role})`);
    }
    const streamKey = randomBytes(32).toString('hex');
    const expiresAtMs = ttlMs !== undefined ? Date.now() + Math.max(1000, Math.floor(ttlMs)) : undefined;
    const session: AuthenticatedSession = {
      authVersion: DAEMON_AUTH_VERSION,
      role,
      scopes: ROLE_SCOPES[role],
      tokenId: tokenId(secret),
      streamKey,
      ...(expiresAtMs !== undefined ? { expiresAt: new Date(expiresAtMs).toISOString() } : {}),
    };
    const cred: RegisteredCredential = { secret, session, expiresAtMs };
    this.credentials.push(cred);
    this.streamKeyToCred.set(streamKey, cred);
    return session;
  }

  issueRemoteMonitorToken(
    explicitToken?: string,
    options: { ttlMs?: number } = {},
  ): {
    token: string;
    streamKey: string;
    role: 'remote-monitor';
    scopes: DaemonScope[];
    expiresAt?: string;
  } {
    const token = explicitToken
      ? validateSecretString(explicitToken, 'remoteMonitorToken')
      : randomBytes(32).toString('hex');
    const session = this.registerToken('remote-monitor', token, options.ttlMs);
    return {
      token,
      streamKey: session.streamKey,
      role: 'remote-monitor',
      scopes: [...session.scopes],
      ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
    };
  }

  activeRemoteMonitorCount(): number {
    this.pruneExpiredCredentials();
    return this.credentials.filter(c => c.session.role === 'remote-monitor').length;
  }

  isSessionActive(id: string): boolean {
    this.pruneExpiredCredentials();
    return this.credentials.some(c => c.session.tokenId === id);
  }

  revokeRemoteMonitorSessions(): number {
    this.pruneExpiredCredentials();
    let removed = 0;
    for (let i = this.credentials.length - 1; i >= 0; i--) {
      const cred = this.credentials[i]!;
      if (cred.session.role === 'remote-monitor') {
        this.streamKeyToCred.delete(cred.session.streamKey);
        this.credentials.splice(i, 1);
        removed++;
      }
    }
    for (const listener of this.revokeListeners) {
      try {
        listener();
      } catch {
        /* ignore listener errors */
      }
    }
    return removed;
  }

  /** Primary token returned by `DaemonServerHandle.token` (browser-local first for UI compatibility). */
  primaryToken(): string {
    return this.browserLocalToken ?? this.adminToken ?? this.coordinatorToken;
  }

  /** Stream key associated with the primary token (used in `GET /api/projects`). */
  primaryStreamKey(): string {
    const primary = this.primaryToken();
    const match = this.credentials.find(c => tokensMatch(c.secret, primary));
    return match?.session.streamKey ?? this.credentials[0]!.session.streamKey;
  }

  /** All secret tokens and stream keys, used to redact leaks from chat/thread persistence. */
  allSecrets(): string[] {
    const secrets: string[] = [];
    for (const c of this.credentials) {
      secrets.push(c.secret, c.session.streamKey);
    }
    return secrets;
  }

  matchToken(raw: string | undefined): AuthenticatedSession | null {
    if (!raw) return null;
    this.pruneExpiredCredentials();
    for (const cred of this.credentials) {
      if (tokensMatch(cred.secret, raw)) return cred.session;
    }
    return null;
  }

  matchStreamKey(raw: string | undefined): AuthenticatedSession | null {
    if (!raw) return null;
    this.pruneExpiredCredentials();
    for (const [key, cred] of this.streamKeyToCred.entries()) {
      if (tokensMatch(key, raw)) return cred.session;
    }
    return null;
  }

  /**
   * Authenticate an incoming HTTP request.
   * Returns `{ ok: true, session: null }` only for unauthenticated loopback requests when no token is supplied
   * (callers still enforce `requireScope` for mutations and protected routes).
   */
  authenticate(
    req: IncomingMessage,
    options: { expectedPort: number; allowStreamAccessParam?: string | null },
  ): AuthResult {
    const loopback = isLoopbackAddress(req.socket.remoteAddress);
    const proxied = hasReverseProxyHeaders(req);
    const loopbackHost = isLoopbackHostHeader(req);
    const { token, conflict } = extractRequestToken(req);
    if (conflict) {
      return { ok: false, statusCode: 403, error: 'Conflicting or malformed authorization headers' };
    }

    if (token !== undefined) {
      const session = this.matchToken(token);
      if (!session) {
        return { ok: false, statusCode: 403, error: 'Missing or invalid session token (X-MLStack-Token)' };
      }
      if (session.role === 'browser-local') {
        if (!loopback || proxied || !loopbackHost) {
          return { ok: false, statusCode: 403, error: 'browser-local session tokens are restricted to direct loopback connections' };
        }
        const csrf = validateBrowserCsrfHeaders(req, options.expectedPort);
        if (!csrf.ok) {
          return { ok: false, statusCode: 403, error: csrf.reason };
        }
      }
      return { ok: true, session };
    }

    // Check port-scoped HttpOnly cookie STRICTLY for paired `remote-monitor` sessions.
    const cookieToken = extractRemoteMonitorCookie(req, options.expectedPort);
    if (cookieToken !== undefined) {
      const cookieSession = this.matchToken(cookieToken);
      if (cookieSession && cookieSession.role === 'remote-monitor') {
        const csrf = validateRemoteCookieCsrfHeaders(req);
        if (!csrf.ok) {
          return { ok: false, statusCode: 403, error: csrf.reason };
        }
        return { ok: true, session: cookieSession };
      }
    }

    if (options.allowStreamAccessParam) {
      const streamSession = this.matchStreamKey(options.allowStreamAccessParam);
      if (!streamSession) {
        return { ok: false, statusCode: 403, error: 'Invalid stream access key' };
      }
      if (streamSession.role === 'browser-local' && (!loopback || proxied || !loopbackHost)) {
        return { ok: false, statusCode: 403, error: 'browser-local stream access is restricted to direct loopback connections' };
      }
      return {
        ok: true,
        session: {
          ...streamSession,
          scopes: new Set<DaemonScope>(['read']),
        },
      };
    }

    if (!loopback || proxied || !loopbackHost) {
      return { ok: false, statusCode: 403, error: 'Authentication required for non-loopback or proxied requests' };
    }

    // Even unauthenticated loopback requests must fail closed on cross-site browser headers.
    const csrf = validateBrowserCsrfHeaders(req, options.expectedPort);
    if (!csrf.ok) {
      return { ok: false, statusCode: 403, error: csrf.reason };
    }

    return { ok: true, session: null };
  }

  /** Enforce that an authenticated session holds the requested scope. */
  requireScope(session: AuthenticatedSession | null, scope: DaemonScope): AuthenticatedSession {
    if (!session) {
      throw Object.assign(new Error('Missing or invalid session token (X-MLStack-Token)'), { statusCode: 403 });
    }
    if (!session.scopes.has(scope)) {
      if (session.role === 'browser-local' && ['approve', 'unlock', 'apply'].includes(scope)) {
        throw Object.assign(new Error('Use MLStack Desktop or mlctl with --dialog to review this action.'), { statusCode: 403 });
      }
      throw Object.assign(
        new Error(`Forbidden: role "${session.role}" lacks required scope "${scope}"`),
        { statusCode: 403 },
      );
    }
    return session;
  }
}
