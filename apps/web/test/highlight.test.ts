import { describe, expect, test } from 'vitest';
import { highlight } from '../lib/highlight';

const marked = (texts: string[], ranges: ReturnType<typeof highlight>) =>
  ranges.map((r) => texts[r.index]!.slice(r.start, r.end));

describe('highlight', () => {
  test('finds a quote spanning blocks', () => {
    const texts = ['Intro. The fee is', 'due within 30 days. After', 'that, interest accrues.'];
    expect(marked(texts, highlight(texts, 'The fee is\ndue within 30 days. After that, interest'))).toEqual([
      'The fee is',
      'due within 30 days. After',
      'that, interest',
    ]);
  });

  test('ignores differences in whitespace inside one block', () => {
    const texts = ['A heading\nRow one | 5\nRow two | 6'];
    expect(marked(texts, highlight(texts, 'Row one | 5 Row two | 6'))).toEqual(['Row one | 5\nRow two | 6']);
  });

  test('prefers the block the citation came from', () => {
    const texts = ['Total: 5', 'other', 'Total: 5'];
    expect(highlight(texts, 'Total: 5', 2)).toEqual([{ index: 2, start: 0, end: 8 }]);
    expect(highlight(texts, 'Total: 5')).toEqual([{ index: 0, start: 0, end: 8 }]);
  });

  test('marks nothing when the quote is not there', () => {
    expect(highlight(['abc'], 'zzz')).toEqual([]);
    expect(highlight(['abc'], '   ')).toEqual([]);
  });
});
