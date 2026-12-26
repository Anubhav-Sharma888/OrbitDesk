// Pure client-side transcript formatting & punctuation for Voice Dictation.
// Runs entirely on-device with zero external API calls.

export const VOICE_INACTIVITY_TIMEOUT_MS = 10_000;

const SPOKEN_PUNCTUATION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bnew\s+paragraph\b/gi, '\n\n'],
  [/\b(?:new\s+line|newline)\b/gi, '\n'],
  [/\bquestion\s+mark\b/gi, '?'],
  [/\bexclamation\s+(?:mark|point)\b/gi, '!'],
  [/\b(?:full\s+stop|period)\b/gi, '.'],
  [/\b(?:semi\s*-?\s*colon|semicolon)\b/gi, ';'],
  [/\bcolon\b/gi, ':'],
  [/\bcomma\b/gi, ','],
  [/\b(?:ellipsis|dot\s+dot\s+dot)\b/gi, '...'],
];

const QUESTION_START_RE =
  /^(?:who|what|where|when|why|how|which|whose|whom|is|are|was|were|can|could|would|should|do|does|did|will|shall|have|has|had|may)(?:'s|'re|'ll|'t|n't)?\b/i;

const SENTENCE_TERMINATOR_RE = /[.!?,;:\n]$/;

function normalizePronounI(text: string): string {
  return text
    .replace(/\bi\b/g, 'I')
    .replace(/\bi('(?:m|ll|ve|d))\b/gi, (_m, suffix: string) => `I${suffix.toLowerCase()}`);
}

function shouldCapitalizeStart(existingText: string): boolean {
  const trimmed = existingText.trimEnd();
  if (!trimmed) return true;
  return /[.!?\n]$/.test(trimmed);
}

/**
 * Formats a finalized speech transcript chunk:
 * - Converts spoken punctuation ("comma", "full stop", "question mark", "new line", etc.)
 * - Cleans spacing around punctuation marks
 * - Capitalizes sentence starts and standalone pronoun "I"
 * - Adds trailing "?" for clear question starters or "." for multi-word statements
 *   when no explicit ending punctuation is present
 */
export function formatVoiceTranscript(raw: string, existingText = ''): string {
  let text = String(raw ?? '').trim();
  if (!text) return '';

  for (const [pattern, replacement] of SPOKEN_PUNCTUATION_RULES) {
    text = text.replace(pattern, replacement);
  }

  // Collapse horizontal whitespace while keeping intentional newlines.
  text = text
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/ +([.,!?;:])/g, '$1')
    .replace(/([.,!?;:])([^\s.,!?;:\n])/g, '$1 $2')
    .replace(/\. \. \./g, '...')
    .trim();

  if (!text) return '';

  text = normalizePronounI(text);

  // Capitalize first letter after sentence-ending punctuation or newlines.
  text = text.replace(/([.!?]\s+|\n+)([a-z])/g, (_m, prefix: string, ch: string) => `${prefix}${ch.toUpperCase()}`);

  if (shouldCapitalizeStart(existingText)) {
    text = text.replace(/^([a-z])/, (_m, ch: string) => ch.toUpperCase());
  }

  // Add automatic sentence-ending punctuation when none is already present.
  if (!SENTENCE_TERMINATOR_RE.test(text)) {
    const lastSegment = text.split(/(?<=[.!?\n])\s*/).pop()?.trim() ?? text;
    const words = lastSegment.split(/\s+/).filter(Boolean);
    if (words.length >= 2) {
      text += QUESTION_START_RE.test(lastSegment) ? '?' : '.';
    }
  }

  return text;
}

/**
 * Joins a formatted transcript chunk onto existing composer text with clean spacing.
 */
export function appendFormattedTranscript(existing: string, formatted: string): string {
  if (!formatted) return existing;
  if (!existing) return formatted;
  if (/\s$/.test(existing) || /^[.,!?;:\n]/.test(formatted)) {
    return `${existing}${formatted}`;
  }
  return `${existing} ${formatted}`;
}
