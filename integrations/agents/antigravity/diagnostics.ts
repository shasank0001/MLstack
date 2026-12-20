import { execFile } from 'node:child_process';
import {
  inspectAntigravityAcpDiscovery,
  type AntigravityBinaryDiscoveryOptions,
  type AntigravityDiscoveryReport,
} from './discovery.js';
import {
  AcpProtocolError,
  AcpRpcError,
  AcpStdioClient,
  AcpTimeoutError,
  AcpTransportClosedError,
  DEFAULT_ACP_CLIENT_CAPABILITIES,
  SUPPORTED_ACP_PROTOCOL_VERSION,
  parseAcpSessionConfig,
  validateAcpInitializeResult,
  type AcpAgentCapabilitiesSummary,
  type AcpAuthMethodInfo,
  type AcpSessionConfigSummary,
} from './protocol.js';

export type AntigravityConnectionState =
  | 'ready'
  | 'not_configured'
  | 'auth_required'
  | 'protocol_error'
  | 'timeout'
  | 'failed';

export type AntigravityDiagnosticCode =
  | 'ok'
  | 'not_installed'
  | 'snap_ide_blocked'
  | 'invalid_executable'
  | 'spawn_failed'
  | 'protocol_mismatch'
  | 'auth_required'
  | 'timeout'
  | 'cancelled'
  | 'process_exited'
  | 'rpc_error'
  | 'unknown_error';

export interface SanitizedAcpFailure {
  state: AntigravityConnectionState;
  code: AntigravityDiagnosticCode;
  summary: string;
  action: string | null;
  authRequired: boolean;
}

export interface AntigravityAcpDiagnostics {
  ok: boolean;
  state: AntigravityConnectionState;
  code: AntigravityDiagnosticCode;
  /** Safe, bounded, secret-free human summary suitable for UI display. */
  summary: string;
  /** Actionable setup/remediation instruction (never silent provider fallback). */
  action: string | null;
  discovery: AntigravityDiscoveryReport;
  initialization: {
    attempted: boolean;
    succeeded: boolean;
    protocolVersion: number | null;
    supportedProtocolVersion: number;
    agentInfo: { name: string | null; version: string | null } | null;
    capabilities: AcpAgentCapabilitiesSummary | null;
    authMethods: AcpAuthMethodInfo[];
    authRequired: boolean;
  };
  checkedAt: string;
  sessionConfig?: AcpSessionConfigSummary | null;
}

export interface AntigravityProbeOptions extends AntigravityBinaryDiscoveryOptions {
  /** Working directory for spawning the ACP probe process (defaults to `process.cwd()`). */
  cwd?: string;
  /** Timeout in ms for the ACP initialization probe (default 5000ms). */
  timeoutMs?: number;
  /** Client metadata advertised in `initialize`. */
  clientInfo?: { name: string; version: string };
  /**
   * When true, also sends a non-prompting `session/new` after `initialize` to check
   * whether cached credentials are accepted (never sends `session/prompt`). Default: false.
   */
  verifySession?: boolean;
  /** Optional AbortSignal to cancel the probe promptly. */
  signal?: AbortSignal;
}

const AUTH_SIGNAL_PATTERN =
  /\b(auth(?:entication|orization)?\s+required|unauthenticated|unauthorized|not\s+(?:logged|signed)\s+in|sign\s*in\s+required|login\s+required|invalid[_\s-]?credentials?|oauth|token\s+expired|expired\s+token|missing\s+(?:credentials?|token|auth))\b/i;

const AUTH_RPC_CODES = new Set([-32001, -32002, 401, 403]);

/**
 * Redact bearer tokens, OAuth/API keys, JWTs, query secrets, and credential file paths
 * so diagnostic text is always safe and bounded for UI or API surfaces.
 */
export function sanitizeDiagnosticText(raw: string, maxChars = 220): string {
  let out = raw;
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]');
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[REDACTED_JWT]');
  out = out.replace(/\bya29\.[A-Za-z0-9._-]{8,}/g, '[REDACTED_TOKEN]');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{16,}/g, '[REDACTED_API_KEY]');
  out = out.replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|xox[baprs])[-_][A-Za-z0-9_-]{10,}/gi, '[REDACTED_SECRET]');
  out = out.replace(
    /(\b(?:access_token|refresh_token|id_token|api[_-]?key|client_secret|authorization|cookie|set-cookie|password|passwd|secret|token)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
    '$1[REDACTED]',
  );
  out = out.replace(
    /([?&](?:token|code|key|access_token|refresh_token|client_secret|state|sig|signature)=)[^&\s]+/gi,
    '$1[REDACTED]',
  );
  out = out.replace(
    /(?:\/[^\s:'"]*\/)?(?:antigravity-oauth-token|acp_token\.json|oauth_creds\.json|credentials\.json|\.netrc)\b/gi,
    '[REDACTED_CREDENTIAL_PATH]',
  );
  out = out.replace(/[\x00-\x1F\x7F]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!out) return '';
  return out.length > maxChars ? `${out.slice(0, maxChars - 3)}...` : out;
}

export function isAuthFailureSignal(error: unknown, stderrTail: string[] = []): boolean {
  if (error instanceof AcpRpcError) {
    if (AUTH_RPC_CODES.has(error.code)) return true;
    if (AUTH_SIGNAL_PATTERN.test(error.rpcMessage)) return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  if (AUTH_SIGNAL_PATTERN.test(msg)) return true;
  for (const line of stderrTail) {
    if (AUTH_SIGNAL_PATTERN.test(line)) return true;
  }
  return false;
}

function formatSafeAuthMethodsSuffix(authMethods: AcpAuthMethodInfo[] | undefined): string {
  if (!authMethods || authMethods.length === 0) return '';
  const ids = authMethods
    .map(m => m.id)
    .filter(id => /^[A-Za-z0-9._:/-]{1,64}$/.test(id))
    .slice(0, 4);
  return ids.length > 0 ? ` (advertised methods: ${ids.join(', ')})` : '';
}

/**
 * Classify any ACP transport, protocol, auth, or timeout failure into a bounded,
 * secret-free diagnostic object suitable for UI/API surfaces.
 */
export function classifyAcpFailure(
  error: unknown,
  context: {
    stderrTail?: string[];
    authMethods?: AcpAuthMethodInfo[];
    timedOut?: boolean;
    cancelled?: boolean;
  } = {},
): SanitizedAcpFailure {
  const combinedStderr = [
    ...(context.stderrTail ?? []),
    ...(error instanceof AcpTransportClosedError ? error.stderrTail : []),
  ];

  if (context.timedOut || error instanceof AcpTimeoutError) {
    return {
      state: 'timeout',
      code: 'timeout',
      summary: 'Antigravity ACP did not respond before the timeout elapsed.',
      action:
        'Check that `agy acp` starts cleanly in a terminal without blocking on interactive sign-in, then retry.',
      authRequired: false,
    };
  }

  if (context.cancelled) {
    return {
      state: 'failed',
      code: 'cancelled',
      summary: 'Antigravity ACP operation was cancelled.',
      action: null,
      authRequired: false,
    };
  }

  if (error instanceof AcpProtocolError) {
    const versionNote =
      error.code === 'protocol_mismatch' && typeof error.receivedVersion === 'number'
        ? ` (server returned v${error.receivedVersion}, expected v${SUPPORTED_ACP_PROTOCOL_VERSION})`
        : '';
    return {
      state: 'protocol_error',
      code: 'protocol_mismatch',
      summary: `Antigravity ACP initialization failed due to protocol incompatibility${versionNote}.`,
      action:
        'Update the Antigravity CLI (`agy`) or verify MLSTACK_ANTIGRAVITY_ACP_BIN points to an ACP v1 stdio server.',
      authRequired: false,
    };
  }

  if (isAuthFailureSignal(error, combinedStderr)) {
    const suffix = formatSafeAuthMethodsSuffix(context.authMethods);
    return {
      state: 'auth_required',
      code: 'auth_required',
      summary: `Antigravity ACP authentication is required before creating a session${suffix}.`,
      action:
        'Run `agy login` in your terminal to sign in to your Antigravity account, then retry. MLStack will not silently substitute another provider.',
      authRequired: true,
    };
  }

  const msg = error instanceof Error ? error.message : String(error ?? '');

  if (error instanceof AcpRpcError) {
    return {
      state: 'failed',
      code: 'rpc_error',
      summary: `Antigravity ACP returned JSON-RPC error (${error.code}).`,
      action: 'Check your local Antigravity CLI configuration and retry, or use `--mock-acp` for offline work.',
      authRequired: false,
    };
  }

  if (error instanceof AcpTransportClosedError || /subprocess exited unexpectedly/i.test(msg)) {
    const codePart =
      error instanceof AcpTransportClosedError && error.exitCode !== null ? ` (exit code ${error.exitCode})` : '';
    return {
      state: 'failed',
      code: 'process_exited',
      summary: `Antigravity ACP subprocess exited before completing initialization${codePart}.`,
      action:
        'Run `agy acp` directly in a terminal to verify the CLI is installed and signed in, or use `--mock-acp` for offline work.',
      authRequired: false,
    };
  }

  if (/ACP process error:|ENOENT|EACCES|spawn/i.test(msg)) {
    return {
      state: 'failed',
      code: 'spawn_failed',
      summary: 'Failed to launch the configured Antigravity ACP executable.',
      action:
        'Verify the executable path and permissions (`agy` on PATH or MLSTACK_ANTIGRAVITY_ACP_BIN), then retry.',
      authRequired: false,
    };
  }

  return {
    state: 'failed',
    code: 'unknown_error',
    summary: 'Antigravity ACP connection failed due to an unexpected transport error.',
    action: 'Verify your local `agy acp` setup and retry, or launch with `--mock-acp` for offline mode.',
    authRequired: false,
  };
}

/**
 * Non-billable `agy login --status` pre-check (exit 0 = signed in, exit 1 = not signed in).
 * Invoked only for the real `agy` CLI running the `acp` subcommand — never on mock scripts.
 */
async function checkAntigravityCliLoginStatus(
  executable: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs: number,
): Promise<'signed_in' | 'not_signed_in' | 'unknown'> {
  return new Promise(resolveStatus => {
    execFile(
      executable,
      ['login', '--status'],
      { cwd, env, timeout: Math.min(3000, timeoutMs), maxBuffer: 16 * 1024 },
      error => {
        if (!error) {
          resolveStatus('signed_in');
          return;
        }
        const code = (error as { code?: number | string | null }).code;
        if (code === 1) {
          resolveStatus('not_signed_in');
          return;
        }
        resolveStatus('unknown');
      },
    );
  });
}

/**
 * Separately check Antigravity ACP executable discovery and ACP `initialize` handshake
 * (protocol version, capabilities, and sanitized auth diagnostics) without sending any prompt
 * and without ever silently substituting another provider.
 */
export async function probeAntigravityAcp(
  options: AntigravityProbeOptions = {},
): Promise<AntigravityAcpDiagnostics> {
  const checkedAt = new Date().toISOString();
  const discovery = inspectAntigravityAcpDiscovery(options);

  const emptyInit = {
    attempted: false,
    succeeded: false,
    protocolVersion: null,
    supportedProtocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
    agentInfo: null,
    capabilities: null,
    authMethods: [] as AcpAuthMethodInfo[],
    authRequired: false,
  };

  if (!discovery.found || !discovery.resolution) {
    return {
      ok: false,
      state: 'not_configured',
      code: discovery.code === 'ok' ? 'not_installed' : discovery.code,
      summary: sanitizeDiagnosticText(discovery.error ?? 'Antigravity ACP binary not found.'),
      action: discovery.action,
      discovery,
      initialization: emptyInit,
      checkedAt,
    };
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      state: 'failed',
      code: 'cancelled',
      summary: 'Antigravity ACP probe cancelled before start.',
      action: null,
      discovery,
      initialization: emptyInit,
      checkedAt,
    };
  }

  const timeoutMs = Math.max(250, Math.floor(options.timeoutMs ?? 5000));
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(100, deadline - Date.now());

  if (
    /(?:^|\/)agy$/i.test(discovery.resolution.executable) &&
    discovery.resolution.args[0] === 'acp'
  ) {
    const loginStatus = await checkAntigravityCliLoginStatus(
      discovery.resolution.executable,
      options.env ?? process.env,
      options.cwd ?? process.cwd(),
      remainingMs(),
    );
    if (loginStatus === 'not_signed_in') {
      return {
        ok: false,
        state: 'auth_required',
        code: 'auth_required',
        summary: 'Antigravity CLI is installed but not signed in.',
        action:
          'Run `agy login` in your terminal to sign in to your Antigravity account, then retry. MLStack will not silently substitute another provider.',
        discovery,
        initialization: { ...emptyInit, authRequired: true },
        checkedAt,
      };
    }
  }

  const client = new AcpStdioClient({
    executable: discovery.resolution.executable,
    args: discovery.resolution.args,
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    closeGraceMs: 400,
  });

  let timedOut = false;
  let cancelled = false;
  let initResult: ReturnType<typeof validateAcpInitializeResult> | null = null;

  const onAbort = () => {
    cancelled = true;
    void client.close();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const totalTimer = setTimeout(() => {
    timedOut = true;
    void client.close();
  }, timeoutMs);
  totalTimer.unref?.();

  try {
    const rawInit = await client.request(
      'initialize',
      {
        protocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
        clientCapabilities: DEFAULT_ACP_CLIENT_CAPABILITIES,
        clientInfo: options.clientInfo ?? { name: 'mlstack', version: '2.0.0-rc.1' },
      },
      remainingMs(),
    );

    initResult = validateAcpInitializeResult(rawInit);

    if (initResult.authRequired) {
      const suffix = formatSafeAuthMethodsSuffix(initResult.authMethods);
      return {
        ok: false,
        state: 'auth_required',
        code: 'auth_required',
        summary: `Antigravity ACP initialized (v${initResult.protocolVersion}) but requires authentication${suffix}.`,
        action:
          'Run `agy login` in your terminal to sign in to your Antigravity account, then retry. MLStack will not silently substitute another provider.',
        discovery,
        initialization: {
          attempted: true,
          succeeded: true,
          protocolVersion: initResult.protocolVersion,
          supportedProtocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
          agentInfo: initResult.agentInfo,
          capabilities: initResult.capabilities,
          authMethods: initResult.authMethods,
          authRequired: true,
        },
        checkedAt,
      };
    }

    let sessionConfig: AcpSessionConfigSummary | null = null;
    if (options.verifySession) {
      const sessionRes = await client.request<{ sessionId?: unknown }>(
        'session/new',
        {
          cwd: options.cwd ?? process.cwd(),
          mcpServers: [],
        },
        remainingMs(),
      );
      if (!sessionRes || typeof sessionRes.sessionId !== 'string' || !sessionRes.sessionId.trim()) {
        throw new AcpProtocolError('invalid_response', 'ACP session/new returned missing sessionId');
      }
      sessionConfig = parseAcpSessionConfig(sessionRes);
    }

    const agentLabel = initResult.agentInfo?.name
      ? `${initResult.agentInfo.name}${initResult.agentInfo.version ? ` ${initResult.agentInfo.version}` : ''}`
      : 'Antigravity ACP';

    return {
      ok: true,
      state: 'ready',
      code: 'ok',
      summary: `Connected to ${agentLabel} (ACP v${initResult.protocolVersion}, ${discovery.resolution.invocation}).`,
      action: null,
      discovery,
      initialization: {
        attempted: true,
        succeeded: true,
        protocolVersion: initResult.protocolVersion,
        supportedProtocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
        agentInfo: initResult.agentInfo,
        capabilities: initResult.capabilities,
        authMethods: initResult.authMethods,
        authRequired: false,
      },
      ...(sessionConfig ? { sessionConfig } : {}),
      checkedAt,
    };
  } catch (error) {
    const failure = classifyAcpFailure(error, {
      stderrTail: client.getStderrTail(),
      authMethods: initResult?.authMethods,
      timedOut,
      cancelled: cancelled || Boolean(options.signal?.aborted),
    });

    return {
      ok: false,
      state: failure.state,
      code: failure.code,
      summary: failure.summary,
      action: failure.action,
      discovery,
      initialization: {
        attempted: true,
        succeeded: initResult !== null,
        protocolVersion: initResult?.protocolVersion ?? null,
        supportedProtocolVersion: SUPPORTED_ACP_PROTOCOL_VERSION,
        agentInfo: initResult?.agentInfo ?? null,
        capabilities: initResult?.capabilities ?? null,
        authMethods: initResult?.authMethods ?? [],
        authRequired: failure.authRequired || Boolean(initResult?.authRequired),
      },
      checkedAt,
    };
  } finally {
    clearTimeout(totalTimer);
    options.signal?.removeEventListener('abort', onAbort);
    await client.close();
  }
}
