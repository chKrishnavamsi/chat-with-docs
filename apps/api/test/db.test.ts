import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createDb, migrate, type Db } from '../src/db/db.js';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const DOC = '00000000-0000-4000-8000-0000000000d1';
const CHUNK = '00000000-0000-4000-8000-0000000000c1';
const CONV = '00000000-0000-4000-8000-0000000000e1';
const MSG = '00000000-0000-4000-8000-0000000000f1';

const USER_TABLES = ['documents', 'chunks', 'conversations', 'messages'] as const;
const SYSTEM_TABLES = ['users', 'sessions', 'usage_daily'] as const;
const ALL_TABLES = [...SYSTEM_TABLES, ...USER_TABLES] as const;

let db: Db;

beforeAll(async () => {
  db = await createDb({});
}, 60_000);

afterAll(async () => {
  await db.close();
});

// A owns one row in every table; B exists and owns nothing.
beforeEach(async () => {
  await db.asSystem(async (q) => {
    await q.query('delete from users');
    await q.query(
      `insert into users (id, email, password_hash) values ($1, 'a@example.test', 'x'), ($2, 'b@example.test', 'x')`,
      [A, B],
    );
    await q.query(`insert into sessions (token_hash, user_id, expires_at) values ('t', $1, now())`, [A]);
    await q.query(`insert into usage_daily (user_id, day, questions) values ($1, current_date, 1)`, [A]);
  });
  await db.asUser(A, async (q) => {
    await q.query(
      `insert into documents (id, user_id, name, kind, status, file, size) values ($1, $2, 'a.txt', 'txt', 'ready', $3, 1)`,
      [DOC, A, new Uint8Array([97])],
    );
    await q.query(
      `insert into chunks (id, document_id, user_id, ordinal, char_start, char_end, blocks, text, embedding)
       values ($1, $2, $3, 0, 0, 6, $4, 'secret', $5)`,
      [CHUNK, DOC, A, JSON.stringify(['secret']), JSON.stringify(Array(384).fill(0.1))],
    );
    await q.query(`insert into conversations (id, user_id, title) values ($1, $2, 'mine')`, [CONV, A]);
    await q.query(
      `insert into messages (id, conversation_id, user_id, role, status, content) values ($1, $2, $3, 'assistant', 'answered', 'hi')`,
      [MSG, CONV, A],
    );
  });
});

async function count(table: string): Promise<number> {
  const r = await db.asSystem((q) => q.query<{ n: number }>(`select count(*)::int n from ${table}`));
  return r.rows[0]!.n;
}

describe('identity', () => {
  test('app role is not a superuser', async () => {
    const r = await db.asUser(A, (q) =>
      q.query('select current_user u, (select rolsuper from pg_roles where rolname=current_user) s'),
    );
    expect(r.rows[0]).toEqual({ u: 'app_user', s: false });
  });

  test('app role cannot bypass row-level security or log in', async () => {
    const r = await db.asSystem((q) =>
      q.query(`select rolbypassrls, rolcanlogin from pg_roles where rolname = 'app_user'`),
    );
    expect(r.rows[0]).toEqual({ rolbypassrls: false, rolcanlogin: false });
  });

  test('role and user id do not outlive the transaction', async () => {
    await db.asUser(A, (q) => q.query('select 1'));
    const r = await db.asSystem((q) =>
      q.query(`select current_user u, coalesce(current_setting('app.user_id', true), '') id`),
    );
    expect(r.rows[0]).toEqual({ u: 'postgres', id: '' });
  });

  test('concurrent asUser calls do not leak identity', async () => {
    await db.asUser(B, (q) =>
      q.query(
        `insert into documents (user_id, name, kind, status, file, size) values ($1, 'b.txt', 'txt', 'ready', $2, 1)`,
        [B, new Uint8Array([98])],
      ),
    );
    const owners = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? A : B));
    const seen = await Promise.all(
      owners.map((id) =>
        db.asUser(id, async (q) => {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return (await q.query<{ user_id: string }>('select user_id from documents')).rows;
        }),
      ),
    );
    expect(seen).toEqual(owners.map((id) => [{ user_id: id }]));
  });
});

describe('row-level security', () => {
  test.each(ALL_TABLES)('is enabled and forced on %s', async (table) => {
    const r = await db.asSystem((q) =>
      q.query('select relrowsecurity e, relforcerowsecurity f from pg_class where oid = $1::regclass', [table]),
    );
    expect(r.rows[0]).toEqual({ e: true, f: true });
  });

  test.each(USER_TABLES)('hides other users rows of %s with no WHERE clause', async (table) => {
    const mine = await db.asUser(A, (q) => q.query(`select * from ${table}`));
    const theirs = await db.asUser(B, (q) => q.query(`select * from ${table}`));
    expect(mine.rows).toHaveLength(1);
    expect(theirs.rows).toEqual([]);
  });

  test.each([
    [
      'documents',
      `insert into documents (user_id, name, kind, status, file, size) values ($1, 'x', 'txt', 'ready', ''::bytea, 0)`,
      [A],
    ],
    [
      'chunks',
      `insert into chunks (document_id, user_id, ordinal, char_start, char_end, blocks, text) values ($2, $1, 1, 0, 1, '[]', 'x')`,
      [A, DOC],
    ],
    ['conversations', 'insert into conversations (user_id) values ($1)', [A]],
    [
      'messages',
      `insert into messages (conversation_id, user_id, role, content) values ($2, $1, 'user', 'x')`,
      [A, CONV],
    ],
  ])('cannot insert a %s row for another user', async (table, sql, params) => {
    await expect(db.asUser(B, (q) => q.query(sql, params))).rejects.toThrow(/row-level security/);
    expect(await count(table)).toBe(1);
  });

  test.each(USER_TABLES)('cannot update or delete another users %s', async (table) => {
    const updated = await db.asUser(B, (q) => q.query(`update ${table} set user_id = $1 returning id`, [B]));
    const deleted = await db.asUser(B, (q) => q.query(`delete from ${table} returning id`));
    expect(updated.rows).toEqual([]);
    expect(deleted.rows).toEqual([]);
    expect(await count(table)).toBe(1);
  });

  test.each(USER_TABLES)('cannot give own %s rows to another user', async (table) => {
    await expect(db.asUser(A, (q) => q.query(`update ${table} set user_id = $1`, [B]))).rejects.toThrow(
      /row-level security/,
    );
  });

  // Foreign key checks ignore row-level security, so ownership is part of the key.
  test('cannot attach a chunk or message to another users parent', async () => {
    await expect(
      db.asUser(B, (q) =>
        q.query(
          `insert into chunks (document_id, user_id, ordinal, char_start, char_end, blocks, text) values ($1, $2, 1, 0, 1, '[]', 'x')`,
          [DOC, B],
        ),
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      db.asUser(B, (q) =>
        q.query(`insert into messages (conversation_id, user_id, role, content) values ($1, $2, 'user', 'x')`, [
          CONV,
          B,
        ]),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  test.each(SYSTEM_TABLES)('app role has no access to %s', async (table) => {
    await expect(db.asUser(A, (q) => q.query(`select * from ${table}`))).rejects.toThrow(/permission denied/);
  });

  test.each(SYSTEM_TABLES)('%s has only the owner policy', async (table) => {
    const r = await db.asSystem((q) => q.query('select policyname from pg_policies where tablename = $1', [table]));
    expect(r.rows).toEqual([{ policyname: 'owner_rows' }]);
  });

  // A grant added by mistake, or by a host's default privileges, must still expose nothing.
  test.each(SYSTEM_TABLES)('another database role sees no %s rows even when granted access', async (table) => {
    await expect(
      db.asSystem(async (q) => {
        await q.query('create role other_role nosuperuser nobypassrls');
        await q.query('grant usage on schema public to other_role');
        await q.query(`grant select, delete on ${table} to other_role`);
        await q.query('set local role other_role');
        const seen = (await q.query(`select * from ${table}`)).rows;
        const gone = (await q.query(`delete from ${table} returning *`)).rows;
        // Rolling back also removes the role.
        throw new Error(`seen ${seen.length}, deleted ${gone.length}`);
      }),
    ).rejects.toThrow('seen 0, deleted 0');
    expect(await count(table)).toBe(table === 'users' ? 2 : 1);
  });
});

describe('transactions', () => {
  test.each(['asUser', 'asSystem'] as const)('%s rolls back when the callback throws', async (mode) => {
    const work = async (q: { query(sql: string, params?: unknown[]): Promise<unknown> }) => {
      await q.query('insert into conversations (user_id) values ($1)', [A]);
      throw new Error('boom');
    };
    await expect(mode === 'asUser' ? db.asUser(A, work) : db.asSystem(work)).rejects.toThrow('boom');
    expect(await count('conversations')).toBe(1);
  });
});

describe('schema', () => {
  test('deleting a user cascades to everything', async () => {
    await db.asSystem((q) => q.query('delete from users where id = $1', [A]));
    for (const table of ALL_TABLES) expect(await count(table), table).toBe(table === 'users' ? 1 : 0);
  });

  test('chunks get a full-text vector and cosine distance works', async () => {
    const r = await db.asUser(A, (q) =>
      q.query(
        `select tsv @@ to_tsquery('english', 'secrets') hit, (embedding <=> $1) < 0.001 near from chunks`,
        [JSON.stringify(Array(384).fill(0.1))],
      ),
    );
    expect(r.rows[0]).toEqual({ hit: true, near: true });
  });

  test('migrating an existing database again keeps its data', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cwyd-db-'));
    try {
      const first = await createDb({ dataDir: path.join(dir, 'nested', 'db') });
      await first.asSystem((q) =>
        q.query(`insert into users (id, email, password_hash) values ($1, 'a@example.test', 'x')`, [A]),
      );
      await first.close();
      const second = await createDb({ dataDir: path.join(dir, 'nested', 'db') });
      const r = await second.asSystem((q) => q.query('select id from users'));
      await second.close();
      expect(r.rows).toEqual([{ id: A }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('appDatabaseUrl without databaseUrl is refused', async () => {
    await expect(createDb({ appDatabaseUrl: 'postgres://app@localhost/x' })).rejects.toThrow(/DATABASE_URL/);
  });
});

// Hosted databases: the connection is not a superuser, so row-level security binds the owner too.
describe('migrating without superuser', () => {
  async function ownedBy(attributes: string): Promise<PGlite> {
    const pg = await PGlite.create({ extensions: { vector } });
    await pg.exec(`
      create extension vector;
      create role owner_role nosuperuser nobypassrls ${attributes};
      grant create, usage on schema public to owner_role;
      create role web_role nosuperuser nobypassrls;
      set session authorization owner_role;
    `);
    return pg;
  }

  async function visible(pg: PGlite, role: string, userId: string): Promise<number> {
    return pg.transaction(async (tx) => {
      await tx.exec(`set local role ${role}`);
      await tx.query(`select set_config('app.user_id', $1, true)`, [userId]);
      return (await tx.query('select * from conversations')).rows.length;
    });
  }

  async function seed(pg: PGlite): Promise<void> {
    await pg.query(`insert into users (id, email, password_hash) values ($1, 'a@example.test', 'x')`, [A]);
    await pg.query('insert into conversations (user_id) values ($1)', [A]);
  }

  test('owner keeps full access while app_user stays restricted', async () => {
    const pg = await ownedBy('createrole');
    await pg.transaction((tx) => migrate(tx));
    await pg.transaction((tx) => migrate(tx));
    await seed(pg);
    expect((await pg.query('select * from conversations')).rows).toHaveLength(1);
    expect(await visible(pg, 'app_user', A)).toBe(1);
    expect(await visible(pg, 'app_user', B)).toBe(0);
    expect(await visible(pg, 'app_user', '')).toBe(0);
    await pg.close();
  }, 60_000);

  test('asks for APP_DATABASE_URL when the role cannot be created', async () => {
    const pg = await ownedBy('nocreaterole');
    await expect(pg.transaction((tx) => migrate(tx))).rejects.toThrow(/APP_DATABASE_URL/);
    await pg.close();
  }, 60_000);

  test('applies the policies to a separately supplied role', async () => {
    const pg = await ownedBy('nocreaterole');
    await pg.transaction((tx) => migrate(tx, 'web_role'));
    await seed(pg);
    await pg.exec('set session authorization postgres');
    expect(await visible(pg, 'web_role', A)).toBe(1);
    expect(await visible(pg, 'web_role', B)).toBe(0);
    await pg.close();
  }, 60_000);

  test.each([
    ['a superuser', 'alter role web_role superuser'],
    ['able to bypass RLS', 'alter role web_role bypassrls'],
    ['a member of the owner role', 'grant owner_role to web_role'],
  ])('refuses an app role that is %s', async (_label, sql) => {
    const pg = await ownedBy('nocreaterole');
    await pg.exec(`set session authorization postgres; ${sql}; set session authorization owner_role`);
    await expect(pg.transaction((tx) => migrate(tx, 'web_role'))).rejects.toThrow(/web_role/);
    await pg.close();
  }, 60_000);

  test('refuses the owner connection as the app role', async () => {
    const pg = await ownedBy('nocreaterole');
    await expect(pg.transaction((tx) => migrate(tx, 'owner_role'))).rejects.toThrow(/owner_role/);
    await pg.close();
  }, 60_000);
});
