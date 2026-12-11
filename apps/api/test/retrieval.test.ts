import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createDb, type Db } from '../src/db/db.js';
import { createDocument, newVersion } from '../src/documents/service.js';
import type { Embedder } from '../src/ingest/embedder.js';
import { createWorker } from '../src/ingest/worker.js';
import { search, type Source } from '../src/retrieval/search.js';
import { fakeEmbedder } from './fakes.js';

let db: Db;
let alice: string;
let bob: string;

beforeAll(async () => {
  db = await createDb({});
}, 60_000);
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.asSystem((q) => q.query('delete from users'));
  [alice, bob] = [await user('alice@example.test'), await user('bob@example.test')];
});

const user = (email: string) =>
  db.asSystem(async (q) => {
    const r = await q.query<{ id: string }>(
      `INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id`,
      [email],
    );
    return r.rows[0]!.id;
  });

/** A unit vector at this angle from the query vector: the larger the angle, the further away. */
const at = (angle: number) => {
  const v = new Array<number>(384).fill(0);
  v[0] = Math.cos(angle);
  v[1] = Math.sin(angle);
  return v;
};
/** Puts every query at angle 0, so tests choose the vector ranking exactly. */
const fixed: Embedder = { embed: async (texts) => texts.map(() => at(0)), embedQuery: async () => at(0) };

type Passage = { text: string; angle: number };
const passages = (n: number, angle: (i: number) => number, word = 'filler'): Passage[] =>
  Array.from({ length: n }, (_, i) => ({ text: `${word} ${i}`, angle: angle(i) }));

async function add(userId: string, name: string, chunks: Passage[], status = 'ready'): Promise<string> {
  return db.asUser(userId, async (q) => {
    const doc = await q.query<{ id: string }>(
      `INSERT INTO documents (user_id, name, kind, file, size, status) VALUES ($1, $2, 'txt', ''::bytea, 0, $3)
       RETURNING id`,
      [userId, name, status],
    );
    const id = doc.rows[0]!.id;
    for (const [i, c] of chunks.entries()) {
      await q.query(
        `INSERT INTO chunks (document_id, user_id, ordinal, section, char_start, char_end, blocks, text, embedding)
         VALUES ($1, $2, $3, NULL, $4, $5, $6::jsonb, $7, $8::vector)`,
        [id, userId, i, i * 100, i * 100 + c.text.length, JSON.stringify([c.text]), c.text, JSON.stringify(at(c.angle))],
      );
    }
    return id;
  });
}

const texts = (found: Source[]) => found.map((s) => s.blocks.join('\n'));

describe('search', () => {
  test('results come in reading order, each with its rank, best first', async () => {
    await add(alice, 'a.txt', [
      { text: 'alpha zero', angle: 0.5 },
      { text: 'alpha one', angle: 0.1 },
      { text: 'alpha two', angle: 0.3 },
    ]);
    const found = await search(db, fixed, alice, 'nothing in common');
    expect(found.map((s) => [s.blocks[0], s.rank])).toEqual([
      ['alpha zero', 3],
      ['alpha one', 1],
      ['alpha two', 2],
    ]);
  });

  test('returns what is needed to cite a passage', async () => {
    const id = await add(alice, 'Vertrag_Müller_契約.txt', [{ text: 'The notice period is 30 days.', angle: 0 }]);
    const found = await search(db, fixed, alice, 'notice period');
    expect(found).toEqual([
      {
        chunkId: expect.any(String),
        documentId: id,
        version: 1,
        name: 'Vertrag_Müller_契約.txt',
        kind: 'txt',
        page: null,
        section: null,
        charStart: 0,
        charEnd: 29,
        blocks: ['The notice period is 30 days.'],
        rank: 1,
      },
    ]);
  });

  test('finds an exact identifier by keyword when the vectors miss it', async () => {
    await add(alice, 'a.txt', [
      ...passages(30, (i) => i * 0.01),
      { text: 'Invoice INV-20931 totals 400 euros.', angle: 3 },
    ]);
    const found = await search(db, fixed, alice, 'How much is due on INV-20931, and when?');
    expect(texts(found)).toContain('Invoice INV-20931 totals 400 euros.');
  });

  test.each(['-INV-20931', '"INV-20931', '(INV-20931)?!', 'INV-20931 or', 'refund,-INV-20931', 'x<->INV-20931', 'a!-INV-20931'])(
    'punctuation never negates or breaks the keyword search: %s',
    async (query) => {
      await add(alice, 'a.txt', [...passages(30, (i) => i * 0.01), { text: 'Ref INV-20931.', angle: 3 }]);
      expect(texts(await search(db, fixed, alice, query))).toContain('Ref INV-20931.');
    },
  );

  /** Thirty passages that share the question's words and sit nearer the query than the one wanted. */
  const crowded = (target: string) => [
    ...passages(30, (i) => i * 0.01, 'invoice due, payment due, due date of invoice'),
    { text: target, angle: 3 },
  ];

  test.each([
    'When is INV-20931 due?',
    'When is INV 20931 due?',
    'When is invoice 20931 due?',
    'When is inv20931 due?',
    'Is invoice #20931 due',
  ])('returns the passage with the identifier from a crowded library: %s', async (query) => {
    await add(alice, 'a.txt', crowded('Ref INV-20931: settle by 4 March.'));
    expect(texts(await search(db, fixed, alice, query))).toContain('Ref INV-20931: settle by 4 March.');
  });

  test.each(['INV 20931', 'INV20931', 'INV–20931'])('matches a document that writes it as %s', async (spelling) => {
    const target = `Ref ${spelling}: settle by 4 March.`;
    await add(alice, 'a.txt', crowded(target));
    expect(texts(await search(db, fixed, alice, 'When is INV-20931 due?'))).toContain(target);
  });

  test('wants every identifier of the question in the same passage', async () => {
    await add(alice, 'a.txt', [
      ...passages(30, (i) => i * 0.01, 'invoice 20931 due, invoice due'),
      { text: 'Ref 20931 under contract C-77.', angle: 3 },
    ]);
    const found = await search(db, fixed, alice, 'Is invoice 20931 of contract C-77 due?');
    expect(texts(found)).toContain('Ref 20931 under contract C-77.');
  });

  test('finds a section number, not other numbers with the same digits', async () => {
    await add(alice, 'a.txt', [
      ...passages(30, (i) => i * 0.01, 'section 14.2 and 42 and 4 | 2 of the section'),
      { text: '4-2 Termination.', angle: 3 },
    ]);
    const found = await search(db, fixed, alice, 'What does section §4.2 say?');
    expect(texts(found)).toContain('4-2 Termination.');
  });

  test('always keeps the best keyword match and the best vector match', async () => {
    await add(alice, 'a.txt', [
      { text: 'Nearest by meaning.', angle: 0 },
      ...passages(19, (i) => 0.01 + i * 0.01, 'warranty'),
      { text: 'warranty period, warranty period, warranty period', angle: 3 },
    ]);
    const found = texts(await search(db, fixed, alice, 'warranty period'));
    expect(found).toContain('Nearest by meaning.');
    expect(found).toContain('warranty period, warranty period, warranty period');
  });

  test.each([0, -3])('returns at least one source for limit %i', async (limit) => {
    await add(alice, 'a.txt', passages(3, (i) => i * 0.1));
    expect(await search(db, fixed, alice, 'filler', { limit })).toHaveLength(1);
  });

  test('ranks a passage found both ways above one found one way', async () => {
    await add(alice, 'a.txt', [...passages(12, (i) => i * 0.01), { text: 'warranty terms', angle: 0.115 }]);
    const found = await search(db, fixed, alice, 'warranty', { limit: 1 });
    expect(texts(found)).toEqual(['warranty terms']);
  });

  test('never returns another user’s passages for the identical query', async () => {
    await add(alice, 'a.txt', [{ text: 'Alice salary is 90000.', angle: 0 }]);
    expect(await search(db, fixed, alice, 'Alice salary')).toHaveLength(1);
    expect(await search(db, fixed, bob, 'Alice salary')).toEqual([]);
  });

  test('leaves out documents that are processing or failed', async () => {
    await add(alice, 'p.txt', [{ text: 'budget processing', angle: 0 }], 'processing');
    await add(alice, 'f.txt', [{ text: 'budget failed', angle: 0 }], 'failed');
    await add(alice, 'r.txt', [{ text: 'budget ready', angle: 1 }]);
    expect(texts(await search(db, fixed, alice, 'budget'))).toEqual(['budget ready']);
  });

  test('searches only the chosen document when one is named', async () => {
    await add(alice, 'a.txt', [{ text: 'budget from a', angle: 0 }]);
    const b = await add(alice, 'b.txt', [{ text: 'budget from b', angle: 1 }]);
    expect(texts(await search(db, fixed, alice, 'budget', { documentId: b }))).toEqual(['budget from b']);
    // Naming another user's document finds nothing.
    expect(await search(db, fixed, bob, 'budget', { documentId: b })).toEqual([]);
  });

  test('after a replacement only the new text is returned', async () => {
    const embedder = fakeEmbedder();
    const config = loadConfig({});
    const worker = createWorker({ db, config, embedder });
    const upload = (text: string) => ({ name: 'policy.txt', bytes: Buffer.from(text) });
    const { document } = await createDocument(db, config, alice, upload('The deadline is Monday.'), undefined);
    worker.enqueue(alice, document.id, 1);
    await worker.idle();
    expect(texts(await search(db, embedder, alice, 'deadline'))).toEqual(['The deadline is Monday.']);

    await newVersion(db, alice, document.id, upload('The deadline is Friday.'));
    expect(await search(db, embedder, alice, 'deadline Monday')).toEqual([]);
    worker.enqueue(alice, document.id, 2);
    await worker.idle();
    const found = await search(db, embedder, alice, 'deadline Monday');
    expect(texts(found)).toEqual(['The deadline is Friday.']);
    expect(found[0]!.version).toBe(2);
  });

  test('adds the neighbours of the top 3 only, without duplicates, in reading order', async () => {
    // Ranked: 10, 11, 20 (the top 3), then 0, 5, 15, 25, 27 (the rest of the best 8).
    const ranked = [10, 11, 20, 0, 5, 15, 25, 27];
    const chunks = passages(30, (i) => (ranked.includes(i) ? ranked.indexOf(i) * 0.01 : 1 + i * 0.01));
    await add(alice, 'a.txt', chunks);
    const found = await search(db, fixed, alice, 'unmatched', { limit: 20 });
    // Neighbours 9, 12, 19 and 21; 10 and 11 are each other's neighbour and appear once.
    const expected = [0, 5, 9, 10, 11, 12, 15, 19, 20, 21, 25, 27];
    expect(texts(found)).toEqual(expected.map((i) => `filler ${i}`));
  });

  test('keeps the best 8 and stops at 12', async () => {
    const ranked = [1, 5, 9, 13, 17, 21, 25, 29];
    await add(
      alice,
      'a.txt',
      passages(31, (i) => (ranked.includes(i) ? ranked.indexOf(i) * 0.01 : 1 + i * 0.01)),
    );
    const found = await search(db, fixed, alice, 'unmatched');
    // Six neighbours for four places: those of the better ranked passages come first.
    const expected = [0, 1, 2, 4, 5, 6, 9, 13, 17, 21, 25, 29];
    expect(texts(found)).toEqual(expected.map((i) => `filler ${i}`));
  });

  test('takes neighbours from the same document only and groups by document', async () => {
    await add(alice, 'first.txt', passages(2, (i) => 0.5 + i, 'first'));
    await add(alice, 'second.txt', passages(2, (i) => i * 0.1, 'second'));
    const found = await search(db, fixed, alice, 'unmatched');
    expect(texts(found)).toEqual(['first 0', 'first 1', 'second 0', 'second 1']);
  });

  test('returns nothing for an empty library', async () => {
    expect(await search(db, fixed, alice, 'anything')).toEqual([]);
  });

  test.each(['a & | ! (\'', '', '   ', '""', '-', ':* <-> \\', 'x,-y !z:*', 'nul\u0000byte', "'; DROP TABLE chunks; --"])(
    'does not throw on %j',
    async (query) => {
      await add(alice, 'a.txt', [{ text: 'plain text', angle: 0 }]);
      await expect(search(db, fixed, alice, query)).resolves.toHaveLength(1);
    },
  );

  test('embeds the query outside the database transaction', async () => {
    // PGlite has one connection: this would deadlock inside a transaction.
    const embedder: Embedder = {
      ...fixed,
      embedQuery: async () => {
        await db.asSystem((q) => q.query('select 1'));
        return at(0);
      },
    };
    expect(await search(db, embedder, alice, 'anything')).toEqual([]);
  });
});
