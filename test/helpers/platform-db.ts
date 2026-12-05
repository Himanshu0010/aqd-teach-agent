// PostgreSQL lane for platform tests. Each caller gets a throwaway schema with every migration applied.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { migrate } from "../../lib/platform/db";

/** The test database URL, or undefined when the PostgreSQL lane is off (tests then skip). */
export function testDatabaseUrl(): string | undefined {
  return process.env.AQD_TEST_PLATFORM_DB_URL?.trim() || undefined;
}

/**
 * Runs fn against a pool whose connections resolve unqualified names in a fresh random schema
 * (`t_<random>`) already migrated. The pool is ended and the schema dropped afterwards, even when fn throws.
 */
export async function withTestSchema(fn: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const url = testDatabaseUrl();
  if (!url) throw new Error("AQD_TEST_PLATFORM_DB_URL is not set; guard PostgreSQL tests with skip: !testDatabaseUrl().");
  const schema = `t_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  let pool: pg.Pool | undefined;
  try {
    await admin.query(`create schema ${schema}`);
    pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await migrate(pool);
    await fn(pool);
  } finally {
    try {
      await pool?.end();
      await admin.query(`drop schema if exists ${schema} cascade`);
    } finally {
      await admin.end();
    }
  }
}
