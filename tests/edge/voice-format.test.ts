import { describe, expect, it } from 'vitest';
import {
  VOICE_INACTIVITY_TIMEOUT_MS,
  appendFormattedTranscript,
  formatVoiceTranscript,
} from '../../src/ui/components/voice-format.js';

describe('voice transcript punctuation & spacing formatter', () => {
  it('uses a 10-second inactivity auto-stop timeout', () => {
    expect(VOICE_INACTIVITY_TIMEOUT_MS).toBe(10_000);
  });

  it('adds capitalization, pronoun I normalization, and trailing period to statements', () => {
    expect(formatVoiceTranscript("i'm sending the report tomorrow")).toBe(
      "I'm sending the report tomorrow."
    );
  });

  it('adds a question mark for clear question starters', () => {
    expect(formatVoiceTranscript('what deadlines do i have this week')).toBe(
      'What deadlines do I have this week?'
    );
  });

  it('converts spoken punctuation commands cleanly without stray spaces', () => {
    expect(
      formatVoiceTranscript(
        'hi team comma please check the draft full stop can we meet tomorrow question mark new line thanks exclamation mark'
      )
    ).toBe('Hi team, please check the draft. Can we meet tomorrow?\nThanks!');
  });

  it('joins consecutive chunks seamlessly and respects existing punctuation', () => {
    const first = formatVoiceTranscript('check my latest emails');
    expect(first).toBe('Check my latest emails.');
    const second = formatVoiceTranscript('draft a polite reply', first);
    expect(second).toBe('Draft a polite reply.');
    expect(appendFormattedTranscript(first, second)).toBe(
      'Check my latest emails. Draft a polite reply.'
    );
  });

  it('keeps mid-sentence capitalization lowercase when existing text ends without terminator', () => {
    expect(formatVoiceTranscript('and also review my calendar', 'Summarize inbox,')).toBe(
      'and also review my calendar.'
    );
  });
});
