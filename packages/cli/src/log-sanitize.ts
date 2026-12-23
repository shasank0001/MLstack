const RAW_ACP_FAILURE_RE =
  /ACP\s+(RPC|subprocess|process)\s+error|ACP\s+subprocess\s+exited|Antigravity\s+ACP\s+turn\s+failed/i;

/**
 * Redact common credential/token patterns (PEM keys, AWS/GCP/HF/GitHub/OpenAI/Anthropic/Slack/JWT,
 * bearer/basic auth, structured JSON secrets, URL userinfo, signed query params) and raw host paths
 * from log or diagnostic text before returning it to an external UI or MCP client.
 */
export function sanitizePublicLogText(text: string): string {
  if (RAW_ACP_FAILURE_RE.test(text)) return '[Agent diagnostic withheld]';
  return text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      '[redacted-private-key]',
    )
    .replace(
      /\b(?:authorization\s*:\s*)?(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
      '[redacted]',
    )
    .replace(
      /(?:(?:api[_-]?key|password|passwd|secret|token|client[_-]?secret|access[_-]?key)\s*[:=]\s*["']?)[^\s"',;}{]+/gi,
      '[redacted]',
    )
    .replace(
      /"(?:api[_-]?key|password|secret|token|authorization|access[_-]?token|refresh[_-]?token|x-amz-signature|x-amz-credential)"\s*:\s*"[^"]*"/gi,
      '"[redacted]":"[redacted]"',
    )
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\bhf_[A-Za-z0-9]{16,}\b/g, '[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{30,}\b/g, '[redacted]')
    .replace(/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, '[redacted]')
    .replace(/\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{12,}\b/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[redacted-jwt]')
    .replace(/\b(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi, '$1[redacted]@')
    .replace(
      /([?&](?:x-amz-signature|x-amz-credential|x-amz-security-token|sig|signature|token|api[_-]?key|access_token)=)[^&\s"'#]+/gi,
      '$1[redacted]',
    )
    .replace(/(?:file:\/\/)?\/(?:home|root|Users|tmp|var|etc|opt|mnt)\/[^\s"'`<>)}\],;]+/g, '[path]');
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
