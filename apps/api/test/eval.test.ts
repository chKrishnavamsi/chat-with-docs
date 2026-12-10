// The evaluation script's judgement and its sample files, checked without a model or a network.
import { readFile } from 'node:fs/promises';
import type { MessageDto } from '@cwyd/shared';
import { describe, expect, test } from 'vitest';
import { grade, type EvalFile } from '../../../scripts/grade.js';
import { chunk } from '../src/ingest/chunk.js';
import { detectKind, extract } from '../src/ingest/extract.js';

const samples = new URL('../../../samples/', import.meta.url);

const reply = (over: Partial<MessageDto>): MessageDto => ({
  id: 'm',
  role: 'assistant',
  status: 'answered',
  content: 'You get 25 days [1].',
  citations: [
    {
      n: 1,
      documentId: 'd',
      version: 2,
      name: 'leave-policy-v2.md',
      kind: 'md',
      page: null,
      section: 'Annual leave',
      charStart: 0,
      charEnd: 1,
      quote: '25 days',
    },
  ],
  passages: [],
  notice: null,
  superseded: false,
  createdAt: '',
  ...over,
});

describe('grade', () => {
  const wants = { question: 'q', expect: 'answered', mustInclude: ['\\b25\\b'], mustNotInclude: ['\\b20 days'] } as const;

  test('passes a cited answer with the right figure', () => {
    expect(grade(wants, reply({}))).toEqual([]);
  });

  test('fails the wrong figure, the old figure and an answer with no source', () => {
    expect(grade(wants, reply({ content: 'You get 20 days [1].' }))).toHaveLength(2);
    expect(grade(wants, reply({ citations: [] }))).toEqual(['no source cited']);
  });

  test('does not take a citation marker for a figure', () => {
    expect(grade({ question: 'q', expect: 'answered', mustInclude: ['\\b1\\b'] }, reply({}))).toHaveLength(1);
  });

  test('fails the wrong status', () => {
    expect(grade({ question: 'q', expect: 'not_found' }, reply({}))).toEqual(['expected not_found, got answered']);
    expect(grade({ question: 'q', expect: 'not_found' }, reply({ status: 'not_found', content: 'x', citations: [] }))).toEqual([]);
  });

  test('fails a citation of a replaced version', () => {
    const old = reply({});
    old.citations[0]!.version = 1;
    expect(grade({ ...wants, citedVersion: 2 }, old)).toEqual(['cites version 1 of leave-policy-v2.md']);
  });
});

describe('samples', () => {
  const units = async (name: string) => {
    const bytes = new Uint8Array(await readFile(new URL(name, samples)));
    return chunk((await extract(bytes, detectKind(bytes, name), { maxPages: 500 })).units);
  };

  test('every question names files that exist and compiles its patterns', async () => {
    const file: EvalFile = JSON.parse(await readFile(new URL('questions.json', samples), 'utf8'));
    for (const doc of file.documents) {
      await readFile(new URL(doc.file, samples));
      if (doc.newVersion) await readFile(new URL(doc.newVersion, samples));
    }
    for (const q of file.questions) {
      for (const pattern of [...(q.mustInclude ?? []), ...(q.mustNotInclude ?? [])]) new RegExp(pattern, 'i');
    }
  });

  test('price list rows keep their column headings, on both pages', async () => {
    const chunks = await units('price-list.pdf');
    for (const [page, row] of [
      [1, 'Growth | 25 | USD 249'],
      [2, 'Enterprise | 500 | USD 2,900'],
      [2, 'ADD-204'],
    ] as const) {
      const found = chunks.find((c) => c.page === page && c.text.includes(row));
      expect(found?.text, row).toMatch(/\| .*Monthly price/);
    }
  });

  test('the leave policy has enough similar passages that search has to choose', async () => {
    expect((await units('leave-policy-v2.md')).length).toBeGreaterThan(12);
  });
});
