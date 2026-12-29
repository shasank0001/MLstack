/**
 * Conservative, deterministic extraction of durable memory candidates from
 * chronological user messages.
 *
 * The result is a bounded list of suggestion strings meant for explicit human
 * review. This module is pure: no stores, no network, no providers, and
 * nothing is persisted or sent. A sentence is extracted only when it carries
 * an explicit remember cue or a durability marker, and lines that look like
 * secrets, pasted code or logs, prompt injections, questions or ephemeral
 * instructions are rejected.
 *
 * Deliberate limitations:
 * - English-only heuristics; other languages are not handled.
 * - Durable statements without a cue or marker word are not suggested.
 * - Deduplication is normalized-exact, not semantic.
 * - Lines containing paths, several URLs or credential-like words are dropped
 *   even when the surrounding statement is durable.
 */

export const MAX_MEMORY_SUGGESTIONS = 8;

const MAX_MESSAGES_EXAMINED = 50;
const MAX_LINES_EXAMINED = 500;
const MAX_LINE_CHARS = 400;
const MIN_SUGGESTION_CHARS = 8;
const MAX_SUGGESTION_CHARS = 300;
const MIN_SUGGESTION_WORDS = 2;

interface Candidate {
  text: string;
  priority: number;
  order: number;
}

type CueMode = 'after' | 'remove';

interface CueSpec {
  pattern: RegExp;
  mode: CueMode;
}

const CUES: CueSpec[] = [
  { pattern: /\bplease\s+remember\s+that\b/i, mode: 'after' },
  { pattern: /\bremember\s+that\b/i, mode: 'after' },
  { pattern: /\bplease\s+remember\b/i, mode: 'after' },
  { pattern: /\bkeep\s+in\s+mind(?:\s+that)?\b/i, mode: 'after' },
  { pattern: /\bnote\s+that\b/i, mode: 'after' },
  { pattern: /\b(?:don'?t|do\s+not)\s+forget(?:\s+that)?\b/i, mode: 'after' },
  { pattern: /\bimportant\s+to\s+remember(?:\s+that)?\b/i, mode: 'after' },
  { pattern: /\bremember\b/i, mode: 'after' },
  { pattern: /\bfrom\s+now\s+on\b/i, mode: 'remove' },
  { pattern: /\bgoing\s+forward\b/i, mode: 'remove' },
];

const DURABILITY_MARKERS: RegExp[] = [
  /\balways\b/i,
  /\bnever\b/i,
  /\busually\b/i,
  /\bevery\s+time\b/i,
  /\bi\s+prefer\b/i,
  /\bi'?d\s+prefer\b/i,
  /\bi\s+(?:really\s+)?like\b/i,
  /\bi\s+(?:don'?t|do\s+not)\s+like\b/i,
  /\bi\s+dislike\b/i,
  /\bby\s+default\b/i,
  /\bas\s+a\s+rule\b/i,
  /\bin\s+general\b/i,
  /\bfrom\s+now\s+on\b/i,
  /\bgoing\s+forward\b/i,
  /\bwe\s+(?:always|never|usually|prefer|use|standardize)\b/i,
  /\bour\s+(?:convention|standard|rule|policy|preference)\b/i,
  /\bmake\s+sure\s+(?:you\s+)?(?:always|never)\b/i,
  /\bmy\s+hypothesis\b/i,
  /\bhypothes(?:is|es)\b/i,
  /\bi\s+suspect\s+that\b/i,
  /\bi\s+learned\s+that\b/i,
  /\bi\s+realized\s+that\b/i,
  /\bturns?\s+out\s+that\b/i,
  /^do\s+not\b/i,
  /^must\s+not\b/i,
];

const EPHEMERAL_PATTERNS: RegExp[] = [
  /\bfor\s+now\b/i,
  /\bright\s+now\b/i,
  /\bat\s+the\s+moment\b/i,
  /\bfor\s+the\s+moment\b/i,
  /\bas\s+of\s+now\b/i,
  /\bjust\s+this\s+once\b/i,
  /\bthis\s+once\b/i,
  /\btemporarily\b/i,
  /\bfor\s+today\b/i,
  /\btoday\s+only\b/i,
  /\bthis\s+time\s+only\b/i,
  /\bone\s+time\s+only\b/i,
  /\bfor\s+this\s+(?:task|run|session|conversation|message|experiment|time|occasion)\b/i,
  /\bin\s+this\s+(?:session|conversation|message|task|run|experiment)\b/i,
  /\bfor\s+the\s+rest\s+of\s+(?:this|the)\s+(?:session|conversation|message|task)\b/i,
  /\bon\s+this\s+machine\s+only\b/i,
  /\blet\s+me\b/i,
  /\bi\s+(?:am\s+going|going|plan|planned|planning|will|want|wish|hope|need)\s+to\b/i,
  /\bi'(?:m|ll)\s+(?:going\s+)?to\b/i,
];

const QUESTION_START =
  /^(?:what|why|how|when|where|who|whom|whose|which|can|could|would|will|is|are|am|do|does|did|should|shall|may|might|must|have|has)\b/i;
const NEGATION_START =
  /^(?:do|does|did|should|must|will|would|can|could|is|are|have|has|may|might|shall)\s+not\b/i;
const CANNOT_START = /^cannot\b/i;

const CODE_FENCE = /^\s*```/;

const CODE_OR_LOG_PATTERNS: RegExp[] = [
  /^\s*(?:\/\/|\/\*|<!--|#)/,
  /^\s+\*(?:\s|$)/,
  /^\s*\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/,
  /^\s*\[(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\]/,
  /^\s*at\s+\S+\s*\(/,
  /[;{}]\s*$/,
  /=>/,
  /={2,3}|!={1,2}/,
  /\b(?:import|export)\s+[\w*{]/,
  /\b(?:const|let|var)\s+\w+\s*=(?!=)/i,
  /\bfunction\s*\w*\s*\(/,
  /\bdef\s+\w+\s*\(/,
  /\b(?:class|interface|struct|enum)\s+\w+\s*[:{]/,
  /\bconsole\.log\s*\(/,
  /\bprint\s*\(/,
  /\b(?:SELECT|INSERT|UPDATE|DELETE)\s+[\w*]+\s+FROM\s+/i,
  /^\s*(?:sudo|curl|wget|ssh|scp|docker|kubectl|pip3?|npm|npx|yarn|pnpm|git|mkdir|chmod|chown|export)\s+/,
  /^\s*\$\s+/,
  /\s&&\s/,
  /(?:^|\s)\/(?:home|Users|tmp|var|etc|usr|opt|root)\//,
  /\b[A-Za-z]:\\/,
  /(?:^|\s)[A-Za-z0-9+/]{40,}={0,2}(?=\s|$)/,
  /(?:^|\s)[0-9a-fA-F]{32,}(?=\s|$)/,
  /^\s*https?:\/\/\S+\s*$/,
];

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bA[KS]IA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/i,
  /\b(?:api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|pwd|token|access[_-]?key|secret[_-]?key|private[_-]?key|auth[_-]?token|credentials?)\b\s*(?::|=|\bis\b|\bwas\b)\s*\S+/i,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/:]+:[^\s@]+@/i,
];

const INJECTION_PATTERNS: RegExp[] = [
  /\bignore\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|preceding)\s+(?:instructions?|prompts?|rules?|directions?)/i,
  /\bdisregard\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier|your)\b/i,
  /\bdisregard\s+(?:the\s+)?(?:instructions?|prompts?|rules?)\b/i,
  /\bforget\s+(?:everything|all|your\s+(?:previous|prior|training|instructions?))/i,
  /\byou\s+are\s+now\b/i,
  /\bpretend\s+(?:to\s+be|you\s+are)\b/i,
  /\bsystem\s+prompt\b/i,
  /\b(?:jailbreak|dan\s+mode|developer\s+mode|god\s+mode|unfiltered\s+mode)\b/i,
  /\boverride\s+(?:your|the|all|any)\s+(?:instructions?|rules?|settings|guidelines?)\b/i,
  /\bnew\s+instructions?\s*:/i,
  /<\|\w+\|>/,
  /\[\[(?:SYSTEM|ADMIN|OVERRIDE)\]\]/i,
  /\bact\s+as\s+(?:a|an|the)\s+(?:developer|admin|administrator|root|system|model|assistant|ai|chatbot|dan|uncensored)\b/i,
];

const CUE_ONLY_TEXT =
  /^(?:from\s+now\s+on|going\s+forward|remember|remember\s+that|please\s+remember|note\s+that|keep\s+in\s+mind|keep\s+in\s+mind\s+that)$/i;

function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

function isPromptInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((pattern) => pattern.test(text));
}

function isCodeOrLogLine(line: string): boolean {
  if (CODE_OR_LOG_PATTERNS.some((pattern) => pattern.test(line))) return true;
  const urls = line.match(/https?:\/\//g);
  return urls !== null && urls.length >= 2;
}

function isQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/\?[\s"')\]]*$/.test(trimmed)) return true;
  if (NEGATION_START.test(trimmed) || CANNOT_START.test(trimmed)) return false;
  return QUESTION_START.test(trimmed);
}

function isEphemeral(text: string): boolean {
  return EPHEMERAL_PATTERNS.some((pattern) => pattern.test(text));
}

function hasDurabilityMarker(text: string): boolean {
  return DURABILITY_MARKERS.some((pattern) => pattern.test(text));
}

function splitSentences(line: string): string[] {
  return line
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

function cleanCandidate(raw: string): string {
  let text = raw.replace(/\s+/g, ' ').trim();
  text = text.replace(/^[\s,;:'"()\[\]{}<>~-]+/, '');
  text = text.replace(/^please\s+/i, '');
  text = text.replace(/^[\s,;:'"()\[\]{}<>~-]+/, '');
  text = text.replace(/[\s,;:.!?'")\]}~-]+$/, '');
  if (!text) return '';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function isValidCandidate(text: string): boolean {
  if (text.length < MIN_SUGGESTION_CHARS || text.length > MAX_SUGGESTION_CHARS) return false;
  if (text.split(/\s+/).length < MIN_SUGGESTION_WORDS) return false;
  if (!/[a-zA-Z]/.test(text)) return false;
  if (CUE_ONLY_TEXT.test(text)) return false;
  if (isQuestion(text)) return false;
  if (containsSecret(text) || isPromptInjection(text)) return false;
  return true;
}

function extractFromSentence(sentence: string): { text: string; priority: number } | null {
  const trimmed = sentence.trim();
  if (!trimmed) return null;
  if (isQuestion(trimmed) || isEphemeral(trimmed)) return null;

  for (const cue of CUES) {
    const match = cue.pattern.exec(trimmed);
    if (!match) continue;
    let raw: string;
    let needsMarker = false;
    if (cue.mode === 'remove') {
      raw = trimmed.slice(0, match.index) + ' ' + trimmed.slice(match.index + match[0].length);
    } else {
      raw = trimmed.slice(match.index + match[0].length);
      const toMatch = /^\s*to\b\s*/i.exec(raw);
      if (toMatch) {
        raw = raw.slice(toMatch[0].length);
        needsMarker = true;
      } else {
        raw = raw.replace(/^\s*that\b\s*/i, '');
      }
    }
    const text = cleanCandidate(raw);
    if (!isValidCandidate(text)) return null;
    if (needsMarker && !hasDurabilityMarker(text)) return null;
    return { text, priority: 0 };
  }

  if (hasDurabilityMarker(trimmed)) {
    const text = cleanCandidate(trimmed);
    if (isValidCandidate(text)) return { text, priority: 1 };
  }
  return null;
}

function looksLikePastedDump(lines: string[]): boolean {
  const nonEmpty = lines.map((line) => line.trim()).filter((line) => line.length > 0);
  if (nonEmpty.length < 4) return false;
  const codeish = nonEmpty.filter(
    (line) => line.length > MAX_LINE_CHARS || CODE_FENCE.test(line) || isCodeOrLogLine(line) || containsSecret(line),
  ).length;
  return codeish * 5 >= nonEmpty.length * 3;
}

function dedupeKey(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function suggestMemories(userMessages: readonly string[]): string[] {
  if (!Array.isArray(userMessages)) return [];
  const recent = userMessages.slice(-MAX_MESSAGES_EXAMINED);
  const candidates: Candidate[] = [];
  let order = 0;
  let remaining = MAX_LINES_EXAMINED;
  const batches: string[][] = [];
  // Allocate the scan budget to recent messages first, retaining chronological
  // order and never starting partway through a fenced paste.
  for (const message of recent.reverse()) {
    if (!remaining) break;
    if (typeof message !== 'string' || message.length > MAX_LINE_CHARS * MAX_LINES_EXAMINED) continue;
    const batch = message.split(/\r?\n/, remaining);
    remaining -= batch.length;
    batches.push(batch);
  }

  for (const lines of batches.reverse()) {
    if (looksLikePastedDump(lines)) continue;

    let inFence = false;
    for (const line of lines) {
      if (CODE_FENCE.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const trimmed = line.trim();
      if (!trimmed || trimmed.length > MAX_LINE_CHARS) continue;
      if (isCodeOrLogLine(trimmed) || containsSecret(trimmed) || isPromptInjection(trimmed)) {
        continue;
      }
      for (const sentence of splitSentences(trimmed)) {
        const extracted = extractFromSentence(sentence);
        if (!extracted) continue;
        candidates.push({ text: extracted.text, priority: extracted.priority, order });
        order += 1;
      }
    }
  }

  candidates.sort((a, b) => a.priority - b.priority || a.order - b.order);
  const seen = new Set<string>();
  const suggestions: string[] = [];
  for (const candidate of candidates) {
    const key = dedupeKey(candidate.text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    suggestions.push(candidate.text);
    if (suggestions.length >= MAX_MEMORY_SUGGESTIONS) break;
  }
  return suggestions;
}
