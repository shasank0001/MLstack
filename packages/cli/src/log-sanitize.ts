const RAW_ACP_FAILURE_RE =
  /ACP\s+(RPC|subprocess|process)\s+error|ACP\s+subprocess\s+exited|Antigravity\s+ACP\s+turn\s+failed/i;

/**
 * Redact common credential/token patterns and raw host paths from log or diagnostic text
 * before returning it to an external UI or MCP client.
 */
export function sanitizePublicLogText(text: string): string {
  if (RAW_ACP_FAILURE_RE.test(text)) return '[Agent diagnostic withheld]';
  return text
    .replace(
      /(?:bearer\s+|(?:api[_-]?key|password|secret|token)\s*[:=]\s*["']?)[^\s"']+|(?:sk-|ghp_|github_pat_)[\w-]{12,}/gi,
      '[redacted]',
    )
    .replace(
      /"(?:api[_-]?key|password|secret|token|authorization|access[_-]?token|refresh[_-]?token|x-amz-signature|x-amz-credential)"\s*:\s*"[^"]*"/gi,
      '"[redacted]":"[redacted]"',
    )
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
