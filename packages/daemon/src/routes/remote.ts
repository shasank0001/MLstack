import type { IncomingMessage, ServerResponse } from 'node:http';
import { DEFAULT_REMOTE_SESSION_TTL_MS, remoteMonitorCookieName } from '../auth.js';
import { readJsonBody, sendJson } from '../http-utils.js';
import { renderQrSvg } from '../remote/qr.js';
import type { AuthenticatedSession } from '../types.js';
import type { DaemonRouteContext } from './context.js';

function requireDesktopAdmin(session: AuthenticatedSession | null): AuthenticatedSession {
  if (!session || session.role !== 'desktop-admin') {
    throw Object.assign(
      new Error('Mobile pairing and Tailscale Serve management require MLStack Desktop (desktop-admin).'),
      { statusCode: 403 },
    );
  }
  return session;
}

function isHttpsRequest(req: IncomingMessage, tailscaleRunning: boolean): boolean {
  if (tailscaleRunning) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0]?.trim().toLowerCase() === 'https') return true;
  return false;
}

/**
 * Self-contained HTML redemption page served at `GET /pair?code=...`.
 * Automatically POSTs the single-use pairing code to `/api/remote/pair/redeem` (setting the
 * port-scoped `HttpOnly; SameSite=Lax` cookie) and redirects to `/` upon success.
 * Never embeds or exposes any secret tokens in HTML.
 */
export function renderPairingLandingHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>MLStack · Pair Mobile Monitor</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1117; color: #e6edf3; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { max-width: 420px; width: 100%; background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 24px; box-sizing: border-box; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 14px; color: #9da7b3; line-height: 1.5; margin: 0 0 16px; }
    .status { font-size: 14px; padding: 10px 12px; border-radius: 8px; background: #21262d; }
    .ok { border: 1px solid #2ea043; color: #7ee787; }
    .err { border: 1px solid #f85149; color: #ffa198; }
  </style>
</head>
<body>
  <main class="card">
    <h1>MLStack Mobile Supervision</h1>
    <p>Pairing grants <strong>monitor &amp; steer</strong> scopes only (read, pause, steer, resume, stop). Approvals, unlocks, and applies stay Desktop-only.</p>
    <div id="status" class="status" role="status">Completing secure pairing…</div>
  </main>
  <script>
    (async () => {
      const el = document.getElementById('status');
      const code = new URLSearchParams(window.location.search).get('code') || '';
      if (!code) {
        el.className = 'status err';
        el.textContent = 'Missing pairing code. Scan a fresh QR code from MLStack Desktop.';
        return;
      }
      try {
        const res = await fetch('/api/remote/pair/redeem', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          el.className = 'status err';
          el.textContent = data.error || 'Pairing failed. Generate a new QR code on Desktop.';
          return;
        }
        el.className = 'status ok';
        el.textContent = 'Paired as remote-monitor. Redirecting to MLStack…';
        window.location.replace('/');
      } catch {
        el.className = 'status err';
        el.textContent = 'Network error while pairing. Verify Tailscale or LAN connectivity.';
      }
    })();
  </script>
</body>
</html>`;
}

/**
 * Daemon-level routes for Tailscale Serve & single-use 5-min QR mobile pairing:
 * - `GET  /api/remote/status`          (`read` scope)
 * - `POST /api/remote/tailscale/start` (`desktop-admin` only)
 * - `POST /api/remote/tailscale/stop`  (`desktop-admin` only)
 * - `POST /api/remote/pairing`         (`desktop-admin` only)
 * - `POST /api/remote/sessions/revoke` (`desktop-admin` only)
 * - `POST /api/remote/pair/redeem`     (single-use code -> `remote-monitor` HttpOnly cookie)
 */
export async function handleRemoteRoutes(
  daemon: DaemonRouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  urlObj: URL,
  session: AuthenticatedSession | null,
): Promise<boolean> {
  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = urlObj.pathname;

  if (pathname === '/api/remote/status' && method === 'GET') {
    if (daemon.auth.requireAuthForReads || session) {
      daemon.auth.requireScope(session, 'read');
    }
    const probeParam = urlObj.searchParams.get('probe') === '1';
    const tsStatus = probeParam
      ? await daemon.tailscale.probe()
      : daemon.tailscale.getStatus();
    sendJson(res, 200, {
      tailscale: tsStatus,
      active_remote_sessions: daemon.auth.activeRemoteMonitorCount(),
      pending_pairing_grants: daemon.pairingGrants.pendingCount(),
      can_manage: session?.role === 'desktop-admin',
      remote_scopes: ['read', 'pause', 'steer', 'resume', 'stop'],
      desktop_only_scopes: ['approve', 'unlock', 'apply'],
    });
    return true;
  }

  if (pathname === '/api/remote/tailscale/start' && method === 'POST') {
    requireDesktopAdmin(session);
    // Tailscale Serve proxies external peers over loopback; refuse unless browser-local HTML
    // token injection is disabled and read authentication is enforced.
    if (daemon.auth.browserLocalToken !== null || !daemon.auth.requireAuthForReads) {
      sendJson(res, 409, {
        error:
          'Tailscale Serve requires `--no-browser-local` and `--require-auth-for-reads` (standard MLStack Desktop mode) so remote peers cannot obtain browser-local privileges over loopback.',
      });
      return true;
    }
    const port = daemon.getPort();
    try {
      const status = await daemon.tailscale.start(port);
      sendJson(res, 200, { tailscale: status });
    } catch (error) {
      sendJson(res, 503, {
        error: error instanceof Error ? error.message : String(error),
        tailscale: daemon.tailscale.getStatus(),
      });
    }
    return true;
  }

  if (pathname === '/api/remote/tailscale/stop' && method === 'POST') {
    requireDesktopAdmin(session);
    const status = await daemon.tailscale.stop();
    sendJson(res, 200, { tailscale: status });
    return true;
  }

  if (pathname === '/api/remote/pairing' && method === 'POST') {
    const admin = requireDesktopAdmin(session);
    const tsStatus = daemon.tailscale.getStatus();
    const hasHttpsServe = tsStatus.running && Boolean(tsStatus.https_url);
    const hasLanEndpoint = daemon.isLanReachable();
    if (!hasHttpsServe && !hasLanEndpoint) {
      sendJson(res, 409, {
        error:
          'Cannot issue a phone pairing QR code on a loopback-only listener (127.0.0.1). Start Tailscale Serve or bind mlstackd to a local LAN IP with --allow-private-network first.',
      });
      return true;
    }
    const grant = daemon.pairingGrants.createGrant({
      createdBy: admin.tokenId,
      ttlMs: daemon.pairingTtlMs,
    });
    const baseUrl = hasHttpsServe ? tsStatus.https_url! : daemon.getBaseUrl();
    const pairingUrl = `${baseUrl.replace(/\/+$/, '')}/pair?code=${encodeURIComponent(grant.code)}`;
    const qrSvg = renderQrSvg(pairingUrl);

    sendJson(res, 201, {
      pairing_url: pairingUrl,
      code: grant.code,
      qr_svg: qrSvg,
      created_at: grant.created_at,
      expires_at: grant.expires_at,
      ttl_seconds: grant.ttl_seconds,
      tailscale_active: tsStatus.running,
      scopes: ['read', 'pause', 'steer', 'resume', 'stop'],
      desktop_only_scopes: ['approve', 'unlock', 'apply'],
      active_remote_sessions: daemon.auth.activeRemoteMonitorCount(),
    });
    return true;
  }

  if (pathname === '/api/remote/sessions/revoke' && method === 'POST') {
    requireDesktopAdmin(session);
    const revokedSessions = daemon.auth.revokeRemoteMonitorSessions();
    const revokedGrants = daemon.pairingGrants.revokeAllPending();
    sendJson(res, 200, {
      revoked_sessions: revokedSessions,
      revoked_grants: revokedGrants,
      active_remote_sessions: daemon.auth.activeRemoteMonitorCount(),
    });
    return true;
  }

  if (pathname === '/api/remote/pair/redeem' && method === 'POST') {
    const body = await readJsonBody(req);
    const code = typeof body.code === 'string' ? body.code : '';
    const redeemed = daemon.pairingGrants.redeemGrant(code);
    if (!redeemed.ok) {
      sendJson(res, 403, { error: redeemed.reason ?? 'Invalid or expired pairing code.' });
      return true;
    }
    const sessionTtlMs = daemon.remoteSessionTtlMs ?? DEFAULT_REMOTE_SESSION_TTL_MS;
    const issued = daemon.auth.issueRemoteMonitorToken(undefined, { ttlMs: sessionTtlMs });
    const port = daemon.getPort();
    const cookieName = remoteMonitorCookieName(port);
    const maxAgeSec = Math.max(1, Math.floor(sessionTtlMs / 1000));
    const secureFlag = isHttpsRequest(req, daemon.tailscale.getStatus().running) ? '; Secure' : '';
    const cookieHeader = `${cookieName}=${issued.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secureFlag}`;
    res.setHeader('Set-Cookie', cookieHeader);
    sendJson(res, 200, {
      paired: true,
      role: issued.role,
      scopes: issued.scopes,
      expires_at: issued.expiresAt,
      cookie_name: cookieName,
      desktop_only_scopes: ['approve', 'unlock', 'apply'],
    });
    return true;
  }

  return false;
}
