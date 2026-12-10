import { describe, expect, test } from 'vitest';
import { findUncited } from '../src/answer/uncited.js';

const cited = (text: string) => ({ text, citations: [{ sourceIndex: 0, startBlock: 0, endBlock: 1, quote: 'q' }] });
const plain = (text: string) => ({ text, citations: [] });

describe('findUncited', () => {
  test('everything cited passes', () => {
    expect(findUncited([cited('The notice period is 30 days.'), cited('Fees are 4%.')])).toBeNull();
  });

  test('short connecting text without figures passes', () => {
    expect(findUncited([plain('According to the policy, '), cited('refunds take 14 days.'), plain('\n')])).toBeNull();
  });

  test('an uncited figure is found', () => {
    expect(findUncited([cited('Refunds are accepted.'), plain(' They cost 40 dollars.')])).toBe('They cost 40 dollars.');
  });

  test('list markers are not figures', () => {
    expect(findUncited([plain('1. '), cited('First step.'), plain('\n2. '), cited('Second step.'), plain('\n- ')])).toBeNull();
    expect(findUncited([plain('a) '), cited('x'), plain('\n10) '), cited('y')])).toBeNull();
  });

  test('a list item with a figure after its marker is found', () => {
    expect(findUncited([plain('1. It costs 5 euros.')])).toBe('It costs 5 euros.');
  });

  test('an uncited sentence over 20 words is found', () => {
    const long = 'This is a long claim that goes on and on with many words but no number in it at all so far really.';
    expect(long.split(' ').length).toBeGreaterThan(20);
    expect(findUncited([plain(long)])).toBe(long);
  });

  test('20 words or fewer without a digit passes', () => {
    expect(findUncited([plain('Here is what your documents say about refunds and returns for orders placed online.')])).toBeNull();
  });

  test('each line of an uncited segment is checked', () => {
    expect(findUncited([plain('In short:\n* The fee is 3%.')])).toBe('The fee is 3%.');
  });
});
