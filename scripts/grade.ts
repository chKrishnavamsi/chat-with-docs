// What the evaluation script expects of each answer, apart from the script so that it can be tested.
import type { MessageDto, MessageStatus } from '@cwyd/shared';

export type Question = {
  question: string;
  /** What this question is there to show. */
  why?: string;
  expect: Extract<MessageStatus, 'answered' | 'not_found'>;
  /** Regular expressions, matched without regard to case against the answer's text. */
  mustInclude?: readonly string[];
  mustNotInclude?: readonly string[];
  /** Every citation of a replaced document must be of this version. */
  citedVersion?: number;
  /** Asked in the same conversation as the question before it. */
  followUp?: boolean;
};

export type EvalFile = {
  documents: { file: string; newVersion?: string }[];
  questions: Question[];
};

/** What is wrong with an answer; empty when it passes. */
export function grade(wanted: Question, got: MessageDto): string[] {
  if (got.status !== wanted.expect) return [`expected ${wanted.expect}, got ${got.status}`];
  const failures: string[] = [];
  // Without the [n] marks, which are not figures from a document.
  const text = got.content.replace(/\s*\[\d+\]/g, '');
  const found = (pattern: string) => new RegExp(pattern, 'i').test(text);
  for (const pattern of wanted.mustInclude ?? []) if (!found(pattern)) failures.push(`missing /${pattern}/`);
  for (const pattern of wanted.mustNotInclude ?? []) if (found(pattern)) failures.push(`contains /${pattern}/`);
  if (wanted.expect === 'answered' && !got.citations.length) failures.push('no source cited');
  if (wanted.citedVersion !== undefined) {
    const old = got.citations.find((c) => c.version !== wanted.citedVersion);
    if (old) failures.push(`cites version ${old.version} of ${old.name}`);
  }
  return failures;
}
