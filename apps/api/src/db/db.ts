import { mkdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import pg from 'pg';

export interface Queryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Db {
  /** One transaction as the restricted role: row-level security limits it to this user's rows. */
  asUser<T>(userId: string, fn: (q: Queryable) => Promise<T>): Promise<T>;
  /** One transaction as the connection's own role, for system work. Sees every user's rows. */
  asSystem<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** An open transaction that can also run a multi-statement script. */
export interface MigrationTx extends Queryable {
  exec(sql: string): Promise<unknown>;
}

const APP_ROLE = 'app_user';
const NEED_APP_URL =
  `Cannot create or use the ${APP_ROLE} database role. Create a login role without superuser or ` +
  'BYPASSRLS and set APP_DATABASE_URL to its connection string.';

/**
 * Creates or updates the schema inside the given transaction. Without appRole the app_user role
 * is created and used; with it, that existing role (from APP_DATABASE_URL) gets the policies.
 */
export async function migrate(tx: MigrationTx, appRole?: string): Promise<void> {
  const role = appRole ?? APP_ROLE;
  if (!appRole) await createAppUser(tx);
  await assertRestricted(tx, role);
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  const quoted = `"${role.replaceAll('"', '""')}"`;
  await tx.exec(schema.replaceAll('__APP_ROLE__', () => quoted));
}

async function createAppUser(tx: MigrationTx): Promise<void> {
  try {
    const found = await tx.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [APP_ROLE]);
    if (found.rows.length === 0) {
      await tx.query(`CREATE ROLE ${APP_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    }
    // Needed for SET ROLE when the connection is not a superuser.
    await tx.query(`GRANT ${APP_ROLE} TO CURRENT_USER`);
  } catch (cause) {
    throw new Error(NEED_APP_URL, { cause });
  }
}

/** Row-level security is only a guarantee if the app role cannot get around it. */
async function assertRestricted(tx: MigrationTx, role: string): Promise<void> {
  const { rows } = await tx.query<{ unsafe: boolean }>(
    `SELECT rolsuper OR rolbypassrls OR pg_has_role(rolname, current_user, 'MEMBER') AS unsafe
     FROM pg_roles WHERE rolname = $1`,
    [role],
  );
  if (rows[0]?.unsafe !== false) {
    throw new Error(
      `Database role "${role}" must not be a superuser, bypass row-level security, ` +
        'or be (a member of) the owning role.',
    );
  }
}

/** No options: an in-memory PGlite. */
export async function createDb(opts: {
  dataDir?: string;
  databaseUrl?: string;
  appDatabaseUrl?: string;
}): Promise<Db> {
  if (opts.databaseUrl) return createPostgresDb(opts.databaseUrl, opts.appDatabaseUrl);
  if (opts.appDatabaseUrl) throw new Error('APP_DATABASE_URL needs DATABASE_URL as well.');
  return createPgliteDb(opts.dataDir);
}

async function actAs(q: Queryable, userId: string, setRole: boolean): Promise<void> {
  if (setRole) await q.query(`SET LOCAL ROLE ${APP_ROLE}`);
  await q.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
}

async function createPgliteDb(dataDir?: string): Promise<Db> {
  if (dataDir) await mkdir(dataDir, { recursive: true });
  const lite = await PGlite.create({ dataDir, extensions: { vector } });
  try {
    await lite.transaction((tx) => migrate(tx));
  } catch (error) {
    await lite.close();
    throw error;
  }
  // PGlite has one connection; transaction() queues callers, so identities never interleave.
  // Calling asUser/asSystem from inside a callback would therefore deadlock.
  return {
    asUser: (userId, fn) =>
      lite.transaction(async (tx) => {
        await actAs(tx, userId, true);
        return fn(tx);
      }),
    asSystem: (fn) => lite.transaction((tx) => fn(tx)),
    close: () => lite.close(),
  };
}

function openPool(connectionString: string): pg.Pool {
  const pool = new pg.Pool({ connectionString });
  // Without a listener, an error on an idle connection would crash the process.
  pool.on('error', (error) => console.error('database connection error:', error.message));
  return pool;
}

async function inTransaction<T>(pool: pg.Pool, fn: (tx: MigrationTx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let finished = false;
  let broken = false;
  const run = async (sql: string, params?: unknown[]) => {
    // pg runs queries in arrival order, so one issued after the callback settles would run outside
    // the transaction, without the restricted role, or on a client already serving another user.
    if (finished) throw new Error('This transaction has already finished.');
    return client.query(sql, params);
  };
  const tx: MigrationTx = { query: run, exec: (sql) => run(sql) };
  try {
    await client.query('BEGIN');
    // Close q before COMMIT or ROLLBACK is sent, not after it has completed.
    const result = await fn(tx).finally(() => {
      finished = true;
    });
    // COMMIT of a failed transaction reports success but rolls back.
    const commit = await client.query('COMMIT');
    if (commit.command === 'ROLLBACK') throw new Error('Transaction was rolled back.');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw error;
  } finally {
    client.release(broken);
  }
}

async function createPostgresDb(databaseUrl: string, appDatabaseUrl?: string): Promise<Db> {
  const owner = openPool(databaseUrl);
  const app = appDatabaseUrl ? openPool(appDatabaseUrl) : undefined;
  const close = async () => {
    await Promise.all([owner.end(), app?.end()]);
  };
  try {
    const appRole =
      app &&
      (await inTransaction(app, async (tx) => (await tx.query<{ u: string }>('SELECT current_user AS u')).rows[0]!.u));
    await inTransaction(owner, async (tx) => {
      // One migration at a time when several processes start together.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext('schema-migration'))`);
      await migrate(tx, appRole);
    });
  } catch (error) {
    await close();
    throw error;
  }
  return {
    asUser: (userId, fn) =>
      inTransaction(app ?? owner, async (tx) => {
        await actAs(tx, userId, !app);
        return fn(tx);
      }),
    asSystem: (fn) => inTransaction(owner, fn),
    close,
  };
}
