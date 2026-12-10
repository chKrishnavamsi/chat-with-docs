import { expect, test } from 'vitest';
import { latestOnly } from '../lib/latest';

test('a response that arrives after a newer one is dropped', async () => {
  const take = latestOnly();
  const shown: string[] = [];
  const load = async (response: Promise<string>) => {
    const isLatest = take();
    const value = await response;
    if (isLatest()) shown.push(value);
  };
  let arrive!: (value: string) => void;
  const slow = load(new Promise((resolve) => (arrive = resolve)));
  await load(Promise.resolve('question and answer'));
  arrive('question only');
  await slow;
  expect(shown).toEqual(['question and answer']);
});
