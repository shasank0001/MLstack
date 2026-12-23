const RAW_ACP_FAILURE_RE =
  /ACP\s+(RPC|subprocess|process)\s+error|ACP\s+subprocess\s+exited|Antigravity\s+ACP\s+turn\s+failed/i;

/**
 * Redact common credential/token patterns (complete or tail-truncated PEM keys,
 * AWS/GCP/HF/GitHub/OpenAI/Anthropic/Slack/JWT tokens, Bearer/Authorization Basic auth,
 * structured JSON secrets, URL/DB userinfo, signed query params) without corrupting
 * normal ML/LLM log metrics (`pad_token=0`, `eos_token=2`, `loss_per_token=1.84`, `"basic benchmark"`).
 */
export function sanitizePublicSecrets(text: string): string {
  if (RAW_ACP_FAILURE_RE.test(text)) return '[Agent diagnostic withheld]';
  return text
    // Complete PEM private key blocks
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      '[redacted-private-key]',
    )
    // Truncated PEM private key start (cut off before END)
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g,
      '[redacted-private-key]',
    )
    // Truncated PEM private key end (cut off after BEGIN in tail-read logs)
    .replace(
      /(?:^|\n)(?:[A-Za-z0-9+/=]{16,}\r?\n)*-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      '\n[redacted-private-key]',
    )
    // Structured JSON secret fields
    .replace(
      /"(?:api[_-]?key|password|passwd|secret|token|client[_-]?secret|authorization|access[_-]?token|refresh[_-]?token|x-amz-signature|x-amz-credential)"\s*:\s*"[^"]*"/gi,
      '"[redacted]":"[redacted]"',
    )
    // Authorization headers (require explicit "authorization:" before "basic" so English "basic training/benchmark" is preserved)
    .replace(
      /\b(?:authorization\s*:\s*)?bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
      '[redacted]',
    )
    .replace(
      /\bauthorization\s*:\s*basic\s+[A-Za-z0-9+/=]{8,}/gi,
      '[redacted]',
    )
    // Named credential key=value / key:value pairs (word-bounded so pad_token=0 / loss_per_token=1.84 stay intact)
    .replace(
      /\b(?:api[_-]?key|password|passwd|secret|client[_-]?secret|access[_-]?key|(?:auth|access|refresh|session|csrf|id|api|hf|gh|github|openai|anthropic|slack|aws|gcp)[_-]?token)\s*[:=]\s*["']?[^\s"',;}{]+/gi,
      '[redacted]',
    )
    // Bare word-bounded token=<secret-like value> (skip short numeric/boolean values like token=0 or token=42)
    .replace(
      /\btoken\s*[:=]\s*["']?(?![0-9]+(?:\.[0-9]+)?(?:\s|$|[",;}{]))[A-Za-z0-9._~+/=-]{8,}/gi,
      '[redacted]',
    )
    // Provider-specific token formats
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\bhf_[A-Za-z0-9]{16,}\b/g, '[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[redacted]')
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[redacted]')
    .replace(/\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{12,}\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[redacted-jwt]')
    // HTTP(S) and database URL credentials
    .replace(
      /\b((?:https?|postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqp|amqps):\/\/)[^/\s@]+:[^/\s@]+@/gi,
      '$1[redacted]@',
    )
    // Signed query parameters
    .replace(
      /([?&](?:x-amz-signature|x-amz-credential|x-amz-security-token|sig|signature|token|api[_-]?key|access_token)=)[^&\s"'#]+/gi,
      '$1[redacted]',
    );
}

/**
 * Full log/diff redaction: strips secrets AND local absolute host paths.
 */
export function sanitizePublicLogText(text: string): string {
  return sanitizePublicSecrets(text).replace(
    /(?:file:\/\/)?\/(?:home|root|Users|tmp|var|etc|opt|mnt)\/[^\s"'`<>)}\],;]+/g,
    '[path]',
  );
}

export interface LogStreamPayload {
  text: string;
  truncated?: boolean;
  bytes?: number;
  error?: string;
}

export function sanitizeLogStream(stream: LogStreamPayload): LogStreamPayload {
  return {
    text: sanitizePublicLogText(stream.text),
    ...(stream.truncated !== undefined ? { truncated: stream.truncated } : {}),
    ...(stream.bytes !== undefined ? { bytes: stream.bytes } : {}),
    ...(stream.error ? { error: sanitizePublicLogText(stream.error) } : {}),
  };
}
