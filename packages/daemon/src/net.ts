import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';

/**
 * Strip IPv6 zone IDs (`%eth0`) and unwrap IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`).
 * Returns null for empty or syntactically invalid addresses.
 */
export function normalizeIpAddress(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  const zoneIdx = value.indexOf('%');
  if (zoneIdx !== -1) value = value.slice(0, zoneIdx);
  if (value.startsWith('::ffff:')) {
    const mapped = value.slice('::ffff:'.length);
    if (isIP(mapped) === 4) return mapped;
  }
  return isIP(value) !== 0 ? value : null;
}

function parseIpv4Octets(addr: string): [number, number, number, number] | null {
  if (isIP(addr) !== 4) return null;
  const parts = addr.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  const norm = normalizeIpAddress(remoteAddress);
  if (!norm) return false;
  if (norm === '::1') return true;
  const v4 = parseIpv4Octets(norm);
  return v4 !== null && v4[0] === 127;
}

/**
 * Accept only loopback, RFC1918, Tailscale/CGNAT (100.64.0.0/10), IPv4 link-local (169.254.0.0/16),
 * IPv6 ULA (fc00::/7), and IPv6 link-local (fe80::/10). Rejects wildcard (0.0.0.0, ::) and public IPs.
 */
export function isPrivateIpAddress(remoteAddress: string | undefined): boolean {
  const norm = normalizeIpAddress(remoteAddress);
  if (!norm) return false;
  if (norm === '::' || norm === '0.0.0.0') return false;
  if (norm === '::1') return true;

  const v4 = parseIpv4Octets(norm);
  if (v4) {
    const [a, b] = v4;
    if (a === 127) return true; // Loopback 127.0.0.0/8
    if (a === 10) return true; // RFC1918 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
    if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true; // Link-local 169.254.0.0/16
    return false;
  }

  // IPv6 normalized (no zone id, not :: or ::1)
  const firstHextet = norm.split(':')[0] ?? '';
  if (!firstHextet) return false;
  const val = Number.parseInt(firstHextet, 16);
  if (!Number.isFinite(val)) return false;
  if ((val & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((val & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
  return false;
}

/**
 * Socket-level remote peer filter closing direct non-private exposure.
 * Defaults to strict loopback-only; expands to RFC1918/Tailscale/ULA/link-local only when opted in.
 */
export function acceptsPrivateNetworkConnection(
  remoteAddress: string | undefined,
  options: { allowPrivateNetwork?: boolean } = {},
): boolean {
  return options.allowPrivateNetwork
    ? isPrivateIpAddress(remoteAddress)
    : isLoopbackAddress(remoteAddress);
}

function splitHostAndPort(rawHost: string): { hostname: string; port: number | null } | null {
  if (!rawHost || /\s/.test(rawHost)) return null;
  if (rawHost.startsWith('[')) {
    const close = rawHost.indexOf(']');
    if (close === -1) return null;
    const hostname = rawHost.slice(1, close).toLowerCase();
    const rest = rawHost.slice(close + 1);
    if (!rest) return { hostname, port: null };
    if (!/^:[0-9]{1,5}$/.test(rest)) return null;
    const port = Number(rest.slice(1));
    if (port <= 0 || port > 65535) return null;
    return { hostname, port };
  }
  const colon = rawHost.indexOf(':');
  if (colon === -1) return { hostname: rawHost.toLowerCase(), port: null };
  if (rawHost.indexOf(':', colon + 1) !== -1) return null; // Unbracketed IPv6 or malformed multi-colon
  const hostname = rawHost.slice(0, colon).toLowerCase();
  const portStr = rawHost.slice(colon + 1);
  if (!/^[0-9]{1,5}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (port <= 0 || port > 65535) return null;
  return { hostname, port };
}

/**
 * Validate HTTP `Host` header against DNS-rebinding attacks.
 * Rejects duplicate `Host` headers, malformed authorities, and arbitrary public domains.
 */
export function isAllowedHostHeader(
  req: IncomingMessage,
  options: { allowPrivateNetwork?: boolean; allowedHosts?: readonly string[] } = {},
): boolean {
  const hosts = req.headersDistinct.host;
  if (hosts?.length !== 1) return false;
  const parsed = splitHostAndPort(hosts[0]!);
  if (!parsed) return false;
  const { hostname } = parsed;

  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') {
    return true;
  }
  if (!options.allowPrivateNetwork) return false;

  if (isPrivateIpAddress(hostname)) return true;
  if (options.allowedHosts && options.allowedHosts.some(h => h.trim().toLowerCase() === hostname)) {
    return true;
  }
  return false;
}
