// A sentence with facts or figures and no citation is an unsupported claim, whatever the approver says.
import type { DraftSegment } from '../llm/types.js';

/** "1.", "10)", "a)", "-", "*", "•" at the start of a line, and markdown headings and quotes. */
const MARKER = /^(?:(?:\d{1,3}|[a-z])[.)]|[-*•+>#]+)(?:\s+|$)/i;
const MAX_WORDS = 20;

/**
 * The first line of an uncited segment that contains a digit or more than 20 words, with its list
 * markers removed; null when there is none.
 */
export function findUncited(segments: Pick<DraftSegment, 'text' | 'citations'>[]): string | null {
  for (const segment of segments) {
    if (segment.citations.length > 0) continue;
    for (const raw of segment.text.split('\n')) {
      // A marker may stand alone ("2. ") when the item's text is a cited segment of its own.
      let line = raw.trim();
      for (let before = ''; before !== line; ) {
        before = line;
        line = line.replace(MARKER, '').trim();
      }
      if (/\p{N}/u.test(line) || line.split(/\s+/).length > MAX_WORDS) return line;
    }
  }
  return null;
}
