// PostgreSQL access for the personal agent platform: a lazy process-wide pool, transactions, and the migration runner.
import pg from "pg";
import { errorFields, log, withoutLogContext } from "../log";
import { platformDatabaseUrl } from "./config";
import { migrations, type Migration } from "./migrations";

/** Anything that can run a query: the pool, or one client inside a transaction. */
export type Queryable = pg.Pool | pg.PoolClient;

type PoolHolder = { url: string; pool: pg.Pool };

// Kept on globalThis so Next dev hot reloads reuse one pool instead of leaking connections (same pattern as lib/store.ts).
const g = globalThis as typeof globalThis & { __aqdPlatformPool?: PoolHolder };

const MIGRATION_NAME = /^\d{3}_[a-z0-9_]+$/;
const ENSURE_MIGRATIONS_TABLE = "create table if not exists platform_migrations (name text primary key, applied_at timestamptz not null default now())";
// Advisory locks are database-wide, so the key includes the schema: migrators on different schemas never wait on each other.
const MIGRATION_LOCK = "select pg_advisory_xact_lock(hashtextextended('aqd.platform.migrate:' || coalesce(current_schema(), ''), 0))";

export function isPlatformConfigured(): boolean {
  return platformDatabaseUrl() !== undefined;
}

export function getPlatformPool(): pg.Pool {
  const url = platformDatabaseUrl();
  if (!url) throw new Error("AQD_PLATFORM_DATABASE_URL is not set; the personal agent platform is not configured.");
  let holder = g.__aqdPlatformPool;
  if (holder?.url !== url) {
    const previous = holder;
    const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 10_000 });
    // An idle client dropped by the server must not crash the process; the pool replaces it. The class and code only: a database
    // error's message can quote the row it refused. Outside any log context: pg emits this in the context the connection was opened
    // in, so it would otherwise carry the trace and job of whatever request or job first used that connection, hours ago perhaps.
    pool.on("error", (error) => withoutLogContext(() => log.error("db.pool_error", errorFields(error))));
    holder = g.__aqdPlatformPool = { url, pool };
    void previous?.pool.end().catch(() => undefined);
  }
  return holder.pool;
}

/** Ends the shared pool so a script or test process can exit. A later getPlatformPool() opens a fresh one. */
export async function closePlatformPool(): Promise<void> {
  const holder = g.__aqdPlatformPool;
  g.__aqdPlatformPool = undefined;
  await holder?.pool.end();
}

/** Runs fn inside BEGIN/COMMIT on one client; any throw rolls back, and the client is always released. */
export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      broken = true; // Do not return a connection in an unknown state to the pool.
    }
    throw error;
  } finally {
    client.release(broken);
  }
}

/**
 * Runs fn atomically. Given a pool it opens a transaction (see withTransaction); given a client it joins the caller's
 * transaction, which stays the caller's to commit or roll back (after a throw the caller must roll back).
 */
export function inTransaction<T>(db: Queryable, fn: (tx: Queryable) => Promise<T>): Promise<T> {
  return db instanceof pg.Pool ? withTransaction(db, fn) : fn(db);
}

/**
 * Applies pending migrations in order, each in its own transaction, and records their names in platform_migrations.
 * An advisory lock serializes concurrent migrators, so every migration runs exactly once.
 * Returns the names this call applied.
 */
export async function migrate(pool: pg.Pool, pending: readonly Migration[] = migrations): Promise<string[]> {
  assertOrdered(pending);
  const applied: string[] = [];
  for (const migration of pending) {
    try {
      const ran = await withTransaction(pool, async (client) => {
        await client.query(MIGRATION_LOCK);
        await client.query(ENSURE_MIGRATIONS_TABLE);
        const done = await client.query("select 1 from platform_migrations where name = $1", [migration.name]);
        if (done.rowCount) return false;
        await client.query(migration.sql);
        await client.query("insert into platform_migrations (name) values ($1)", [migration.name]);
        return true;
      });
      if (ran) applied.push(migration.name);
    } catch (error) {
      throw new Error(`Platform migration ${migration.name} failed: ${(error as Error).message}`, { cause: error });
    }
  }
  return applied;
}

function assertOrdered(list: readonly Migration[]): void {
  list.forEach((migration, index) => {
    if (!MIGRATION_NAME.test(migration.name)) throw new Error(`Invalid platform migration name "${migration.name}"; expected NNN_snake_case.`);
    if (index > 0 && list[index - 1]!.name >= migration.name) {
      throw new Error(`Platform migrations must be in strictly ascending order; "${migration.name}" follows "${list[index - 1]!.name}".`);
    }
  });
}
