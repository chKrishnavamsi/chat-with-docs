// The node-postgres path, with `pg` replaced by a pool backed by one PGlite (no server needed).
import { beforeAll, describe, expect, test, vi } from 'vitest';
import { createDb } from '../src/db/db.js';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

const log = vi.hoisted(() => [] as string[]);
// Called while COMMIT or ROLLBACK is in flight.
const onEnd = vi.hoisted(() => ({ run: () => {} }));

vi.mock('pg', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { vector } = await import('@electric-sql/pglite-pgvector');
  const server = await PGlite.create({ extensions: { vector } });
  await server.exec('create role web_role nosuperuser nobypassrls');
  // One session for all clients: take turns, and take on the connection's role while holding it.
  let queue = Promise.resolve();
  class Pool {
    private role: string;
    constructor({ connectionString }: { connectionString: string }) {
      this.role = new URL(connectionString).username;
    }
    on() {}
    async end() {}
    async connect() {
      const turn = queue;
      let done!: () => void;
      queue = new Promise((resolve) => (done = resolve));
      await turn;
      await server.exec(`set session authorization ${this.role === 'owner' ? 'postgres' : this.role}`);
      return {
        query: async (sql: string, params?: unknown[]) => {
          log.push(`${this.role}: ${sql.slice(0, 40)}`);
          if (sql === 'COMMIT' || sql === 'ROLLBACK') onEnd.run();
          if (params) return server.query(sql, params);
          const results = await server.exec(sql);
          return results.at(-1) ?? { rows: [] };
        },
        release: done,
      };
    }
  }
  return { default: { Pool } };
});

const urls = {
  databaseUrl: 'postgres://owner@localhost/x',
  appDatabaseUrl: 'postgres://web_role@localhost/x',
};

describe.each([
  ['DATABASE_URL only', { databaseUrl: urls.databaseUrl }, 'app_user'],
  ['with APP_DATABASE_URL', urls, 'web_role'],
])('postgres, %s', (_label, options, role) => {
  beforeAll(async () => {
    const db = await createDb(options);
    await db.asSystem(async (q) => {
      await q.query('delete from users');
      await q.query(
        `insert into users (id, email, password_hash) values ($1, 'a@example.test', 'x'), ($2, 'b@example.test', 'x')`,
        [A, B],
      );
    });
    await db.asUser(A, (q) => q.query('insert into conversations (user_id) values ($1)', [A]));
    await db.close();
  }, 60_000);

  test('asUser runs as the restricted role and sees only its own rows', async () => {
    const db = await createDb(options);
    const who = await db.asUser(A, (q) => q.query('select current_user u'));
    expect(who.rows[0]).toEqual({ u: role });
    expect((await db.asUser(A, (q) => q.query('select * from conversations'))).rows).toHaveLength(1);
    expect((await db.asUser(B, (q) => q.query('select * from conversations'))).rows).toEqual([]);
    await db.close();
  });

  test('commits on success, rolls back on error, and q dies with the transaction', async () => {
    const db = await createDb(options);
    let leaked: { query(sql: string): Promise<unknown> } | undefined;
    await expect(
      db.asUser(A, async (q) => {
        leaked = q;
        await q.query('insert into conversations (user_id) values ($1)', [A]);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(leaked!.query('select 1')).rejects.toThrow(/finished/);
    expect(log.at(-1)).toMatch(/ROLLBACK/);
    expect((await db.asUser(A, (q) => q.query('select * from conversations'))).rows).toHaveLength(1);
    await db.close();
  });

  // A branch left behind by Promise.all or a timeout must not run after the identity is dropped.
  test.each(['returns', 'throws'])('a branch still querying after the callback %s is refused', async (outcome) => {
    const db = await createDb(options);
    let ending!: () => void;
    const endStarted = new Promise<void>((resolve) => (ending = resolve));
    let branch!: Promise<unknown>;
    const work = db.asUser(A, async (q) => {
      onEnd.run = ending;
      branch = endStarted.then(() => q.query('select * from conversations'));
      branch.catch(() => {});
      if (outcome === 'throws') throw new Error('boom');
    });
    if (outcome === 'throws') await expect(work).rejects.toThrow('boom');
    else await work;
    onEnd.run = () => {};
    await expect(branch).rejects.toThrow(/finished/);
    await db.close();
  });
});
