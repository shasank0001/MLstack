import { execFile } from 'node:child_process';

export interface TailscaleExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type TailscaleRunner = (args: string[], timeoutMs?: number) => Promise<TailscaleExecResult>;

export interface TailscaleServeStatus {
  available: boolean;
  running: boolean;
  tailscale_state: string | null;
  dns_host: string | null;
  https_url: string | null;
  local_port: number | null;
  https_port: number;
  owned_by_mlstack: boolean;
  last_checked_at: string | null;
  last_error: string | null;
}

export interface TailscaleServeOptions {
  /** Injectable `tailscale` command runner for deterministic offline tests. */
  runner?: TailscaleRunner;
  /** HTTPS port exposed on Tailscale Serve (default 443). */
  httpsPort?: number;
  /** Periodic route health-check / repair interval in ms (default 30_000). */
  healthIntervalMs?: number;
}

export const defaultTailscaleRunner: TailscaleRunner = (args, timeoutMs = 8000) =>
  new Promise<TailscaleExecResult>(resolveExec => {
    execFile('tailscale', args, { timeout: timeoutMs, maxBuffer: 256 * 1024 }, (error, stdout, stderr) => {
      if (!error) {
        resolveExec({ ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 });
        return;
      }
      const err = error as { code?: number | string | null };
      resolveExec({
        ok: false,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? error.message),
        exitCode: typeof err.code === 'number' ? err.code : null,
      });
    });
  });

function cleanDnsName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\.$/, '').toLowerCase();
  if (!trimmed || !/^[a-z0-9.-]{1,253}$/.test(trimmed)) return null;
  return trimmed;
}

function inspectServeOwner(serveJsonRaw: string, httpsPort: number, expectedTarget: string): 'none' | 'ours' | 'other' {
  if (!serveJsonRaw.trim()) return 'none';
  try {
    const parsed = JSON.parse(serveJsonRaw) as Record<string, unknown>;
    const web = parsed.Web && typeof parsed.Web === 'object' ? (parsed.Web as Record<string, unknown>) : null;
    if (!web) return 'none';
    const portSuffix = `:${httpsPort}`;
    for (const [hostPort, cfg] of Object.entries(web)) {
      if (!hostPort.endsWith(portSuffix)) continue;
      if (!cfg || typeof cfg !== 'object') continue;
      const handlers = (cfg as Record<string, unknown>).Handlers;
      if (!handlers || typeof handlers !== 'object') continue;
      const rootHandler = (handlers as Record<string, unknown>)['/'];
      if (!rootHandler || typeof rootHandler !== 'object') continue;
      const proxy = (rootHandler as Record<string, unknown>).Proxy;
      if (typeof proxy === 'string' && proxy.trim()) {
        const normalizedProxy = proxy.trim().replace(/\/+$/, '');
        if (normalizedProxy === expectedTarget || normalizedProxy === expectedTarget.replace('127.0.0.1', 'localhost')) {
          return 'ours';
        }
        return 'other';
      }
    }
    return 'none';
  } catch {
    return 'none';
  }
}

/**
 * Manages Tailscale Serve (`tailscale serve --bg --https=443 http://127.0.0.1:<port>`)
 * with route ownership verification, 30s periodic health repair, and clean teardown.
 * Modeled after MIT `pingdotgg/t3code` `packages/tailscale`.
 */
export class TailscaleServeManager {
  private readonly runner: TailscaleRunner;
  private readonly httpsPort: number;
  private readonly healthIntervalMs: number;
  private localPort: number | null = null;
  private ownedByMlstack = false;
  private dnsHost: string | null = null;
  private tailscaleState: string | null = null;
  private available = false;
  private running = false;
  private lastCheckedAt: string | null = null;
  private lastError: string | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: TailscaleServeOptions = {}) {
    this.runner = options.runner ?? defaultTailscaleRunner;
    this.httpsPort = options.httpsPort ?? 443;
    this.healthIntervalMs = Math.max(1000, options.healthIntervalMs ?? 30_000);
  }

  getAllowedHost(): string | null {
    return this.running ? this.dnsHost : null;
  }

  getStatus(): TailscaleServeStatus {
    const httpsUrl =
      this.running && this.dnsHost
        ? this.httpsPort === 443
          ? `https://${this.dnsHost}`
          : `https://${this.dnsHost}:${this.httpsPort}`
        : null;
    return {
      available: this.available,
      running: this.running,
      tailscale_state: this.tailscaleState,
      dns_host: this.dnsHost,
      https_url: httpsUrl,
      local_port: this.localPort,
      https_port: this.httpsPort,
      owned_by_mlstack: this.ownedByMlstack,
      last_checked_at: this.lastCheckedAt,
      last_error: this.lastError,
    };
  }

  async probe(): Promise<TailscaleServeStatus> {
    this.lastCheckedAt = new Date().toISOString();
    const res = await this.runner(['status', '--json']);
    if (!res.ok) {
      this.available = false;
      this.tailscaleState = null;
      this.dnsHost = null;
      this.lastError = res.stderr.trim().slice(0, 180) || 'tailscale CLI not available or daemon stopped';
      return this.getStatus();
    }
    try {
      const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
      this.available = true;
      this.tailscaleState = typeof parsed.BackendState === 'string' ? parsed.BackendState : null;
      const self = parsed.Self && typeof parsed.Self === 'object' ? (parsed.Self as Record<string, unknown>) : null;
      this.dnsHost = cleanDnsName(self?.DNSName);
      this.lastError = this.tailscaleState === 'Running' ? null : `Tailscale state is "${this.tailscaleState ?? 'unknown'}"`;
    } catch {
      this.available = false;
      this.lastError = 'Failed to parse `tailscale status --json` output';
    }
    return this.getStatus();
  }

  async start(localPort: number): Promise<TailscaleServeStatus> {
    if (!Number.isInteger(localPort) || localPort <= 0 || localPort > 65535) {
      throw new Error(`Invalid local port for Tailscale Serve: ${String(localPort)}`);
    }
    const probed = await this.probe();
    if (!probed.available || probed.tailscale_state !== 'Running' || !probed.dns_host) {
      throw new Error(
        probed.last_error ??
          'Tailscale must be installed, signed in, and Running with MagicDNS enabled before starting Tailscale Serve.',
      );
    }

    const target = `http://127.0.0.1:${localPort}`;
    const serveStatus = await this.runner(['serve', 'status', '--json']);
    if (serveStatus.ok) {
      const owner = inspectServeOwner(serveStatus.stdout, this.httpsPort, target);
      if (owner === 'other') {
        throw new Error(
          `Tailscale Serve port ${this.httpsPort} is already configured for another local service. Refusing to overwrite an unowned route.`,
        );
      }
    }

    const apply = await this.runner(['serve', '--bg', `--https=${this.httpsPort}`, target]);
    if (!apply.ok) {
      this.lastError = apply.stderr.trim().slice(0, 180) || 'Failed to configure Tailscale Serve';
      throw new Error(this.lastError);
    }

    this.localPort = localPort;
    this.ownedByMlstack = true;
    this.running = true;
    this.lastError = null;
    this.lastCheckedAt = new Date().toISOString();

    if (!this.healthTimer) {
      this.healthTimer = setInterval(() => {
        void this.checkAndRepair().catch(() => {});
      }, this.healthIntervalMs);
      this.healthTimer.unref?.();
    }

    return this.getStatus();
  }

  async checkAndRepair(): Promise<TailscaleServeStatus> {
    if (!this.running || !this.ownedByMlstack || !this.localPort) return this.getStatus();
    this.lastCheckedAt = new Date().toISOString();
    const target = `http://127.0.0.1:${this.localPort}`;
    const serveStatus = await this.runner(['serve', 'status', '--json']);
    if (!serveStatus.ok) {
      this.lastError = serveStatus.stderr.trim().slice(0, 180) || 'Tailscale Serve health check failed';
      return this.getStatus();
    }
    const owner = inspectServeOwner(serveStatus.stdout, this.httpsPort, target);
    if (owner === 'ours') {
      this.lastError = null;
      return this.getStatus();
    }
    if (owner === 'other') {
      this.running = false;
      this.ownedByMlstack = false;
      this.lastError = `Tailscale Serve port ${this.httpsPort} was reassigned to another service; stopping repair.`;
      if (this.healthTimer) {
        clearInterval(this.healthTimer);
        this.healthTimer = null;
      }
      return this.getStatus();
    }
    // Route vanished; re-apply cleanly
    const repair = await this.runner(['serve', '--bg', `--https=${this.httpsPort}`, target]);
    if (!repair.ok) {
      this.lastError = repair.stderr.trim().slice(0, 180) || 'Tailscale Serve repair failed';
    } else {
      this.lastError = null;
    }
    return this.getStatus();
  }

  async stop(): Promise<TailscaleServeStatus> {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    if (this.ownedByMlstack && this.localPort !== null) {
      const target = `http://127.0.0.1:${this.localPort}`;
      const serveStatus = await this.runner(['serve', 'status', '--json']);
      const owner = serveStatus.ok ? inspectServeOwner(serveStatus.stdout, this.httpsPort, target) : 'ours';
      if (owner === 'ours') {
        await this.runner(['serve', `--https=${this.httpsPort}`, 'off']).catch(() => {});
      }
    }
    this.running = false;
    this.ownedByMlstack = false;
    this.localPort = null;
    this.lastCheckedAt = new Date().toISOString();
    return this.getStatus();
  }
}

export function manageTailscaleServe(options: TailscaleServeOptions = {}): TailscaleServeManager {
  return new TailscaleServeManager(options);
}
