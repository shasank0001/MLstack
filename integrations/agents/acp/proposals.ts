import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  isProposalCandidateObject,
  validateExperimentProposal,
  type ProposalValidationOptions,
  type ProposalValidationResult,
} from '@mlstack/contracts';
import {
  UnsupportedAttachmentError,
  type AgentTurnAttachment,
  type AgentTurnEvent,
  type AgentTurnRequest,
  type ProposedRunSpecInput,
} from '@mlstack/autonomy';
import { AcpProtocolError } from '../antigravity/protocol.js';

// Only fixed parser diagnostics can be shown to the user. Never include raw provider payloads.
export class ProposalEnvelopeError extends AcpProtocolError {
  constructor(message: string) {
    super('invalid_response', message);
  }
}

const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export function isProposedRunSpec(value: unknown): value is ProposedRunSpecInput {
  return isProposalCandidateObject(value);
}

/**
 * Validate a parsed proposal through the canonical `@mlstack/contracts` validator.
 */
export function validateAgentProposal(
  value: unknown,
  options?: ProposalValidationOptions,
): ProposalValidationResult {
  return validateExperimentProposal(value, options);
}

/**
 * Partition extracted proposals into accepted (up to `maxProposedRuns`) and excess
 * so callers report excess proposals explicitly instead of silently truncating them.
 */
export function partitionProposedRuns(
  runs: readonly ProposedRunSpecInput[],
  maxProposedRuns?: number,
): { accepted: ProposedRunSpecInput[]; excess: ProposedRunSpecInput[] } {
  if (maxProposedRuns === undefined || runs.length <= maxProposedRuns) {
    return { accepted: [...runs], excess: [] };
  }
  const limit = Math.max(0, maxProposedRuns);
  return {
    accepted: runs.slice(0, limit),
    excess: runs.slice(limit),
  };
}

/**
 * Extract fenced ```mlstack-proposal JSON blocks from an agent's final response text.
 * Throws `AcpProtocolError('invalid_response', ...)` if a proposal block is malformed,
 * if multiple proposal fences are present, or if a fence is incomplete (no closing).
 * Ordinary prose and non-proposal code fences return an empty array.
 */
export function extractProposedRunsFromText(text: string): ProposedRunSpecInput[] {
  return parseProposalBlock(text) ?? [];
}

function parseProposalBlock(text: string): ProposedRunSpecInput[] | undefined {
  const fenceOpenings = text.match(/```mlstack-proposal\b/gi);
  if (!fenceOpenings) return undefined;
  if (fenceOpenings.length > 1) {
    throw new ProposalEnvelopeError('Multiple proposal blocks. Use one block with an array of runs.');
  }
  const match = /```mlstack-proposal[ \t]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/im.exec(text);
  if (!match?.[1]) {
    throw new ProposalEnvelopeError('Incomplete proposal block: missing standalone closing fence.');
  }
  const invalid = new ProposalEnvelopeError('Invalid proposal block');
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    throw invalid;
  }
  let runs: unknown;
  if (Array.isArray(parsed)) {
    runs = parsed;
  } else if (parsed && typeof parsed === 'object' && 'runs' in parsed) {
    if (Object.keys(parsed).length !== 1) throw invalid;
    runs = (parsed as { runs: unknown }).runs;
  } else {
    runs = [parsed];
  }
  if (!Array.isArray(runs) || !runs.every(isProposedRunSpec)) throw invalid;
  return runs;
}

/** The legacy single proposal mirrors the first entry of a multi-run response. */
export function resolveProposalEnvelope(
  structuredRuns: readonly ProposedRunSpecInput[] | undefined,
  structuredSpec: ProposedRunSpecInput | undefined,
  text: string,
  summary?: string,
): ProposedRunSpecInput[] {
  const conflict = new ProposalEnvelopeError('Conflicting proposal envelopes');
  if (structuredRuns && structuredSpec && !isDeepStrictEqual(structuredRuns[0], structuredSpec)) throw conflict;
  let runs = structuredRuns ?? (structuredSpec ? [structuredSpec] : undefined);
  for (const message of new Set([text, summary])) {
    if (!message) continue;
    const block = parseProposalBlock(message);
    if (!block) continue;
    if (runs && !isDeepStrictEqual(runs, block)) throw conflict;
    runs = block;
  }
  return runs ? [...runs] : [];
}

/**
 * Validate in-memory image attachments against MIME allowlist, non-empty byte buffer,
 * declared byte length, and SHA-256 digest before forwarding to any provider.
 */
export function extractValidatedImageAttachments(
  request: Pick<AgentTurnRequest, 'attachments'>,
): AgentTurnAttachment[] {
  const images = (request.attachments ?? []).filter(att => att.kind === 'image');
  for (const att of images) {
    if (
      !SUPPORTED_IMAGE_MIME_TYPES.has(att.mime_type) ||
      !(att.image_bytes instanceof Uint8Array) ||
      att.image_bytes.byteLength === 0 ||
      att.image_bytes.byteLength !== att.size_bytes ||
      createHash('sha256').update(att.image_bytes).digest('hex') !== att.sha256
    ) {
      throw new UnsupportedAttachmentError(
        'Image attachment is missing validated image bytes or failed integrity validation.',
      );
    }
  }
  return images;
}

/**
 * Save turn events as owner-only JSONL when transcript persistence is enabled.
 * Never writes in `discuss` mode or when `transcriptDirOption === null`.
 */
export function saveTurnTranscript(
  worktreeDir: string,
  transcriptDirOption: string | null | undefined,
  turnId: string,
  events: AgentTurnEvent[],
): string | null {
  if (transcriptDirOption === null) return null;
  const targetDir = transcriptDirOption
    ? resolve(transcriptDirOption)
    : existsSync(join(worktreeDir, '.mlstack'))
      ? join(worktreeDir, '.mlstack', 'transcripts')
      : null;
  if (!targetDir) return null;
  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const filePath = join(targetDir, `${turnId}.jsonl`);
    writeFileSync(filePath, `${events.map(e => JSON.stringify(e)).join('\n')}\n`, { mode: 0o600 });
    return relative(worktreeDir, filePath).startsWith('..') ? filePath : relative(worktreeDir, filePath);
  } catch {
    return null;
  }
}
