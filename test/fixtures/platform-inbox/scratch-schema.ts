// A throwaway, migrated PostgreSQL schema for the scripts that run a whole flow (scripts/platform-e2e.ts and
// scripts/platform-eval.ts): their data never touches the tables of a real worker, and is dropped afterwards.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { migrate } from "../../../lib/platform/db";

/** Runs fn on a pool whose connections resolve names in a fresh, migrated schema, and drops the schema afterwards unless `keep`. */
export async function withScratchSchema<T>(databaseUrl: string, fn: (pool: pg.Pool, schema: string) => Promise<T>, options: { keep?: boolean } = {}): Promise<T> {
  const schema = `e2e_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  let pool: pg.Pool | undefined;
  try {
    await admin.query(`create schema ${schema}`);
    pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
    await migrate(pool);
    return await fn(pool, schema);
  } finally {
    try {
      await pool?.end();
      if (!options.keep) await admin.query(`drop schema if exists ${schema} cascade`);
    } finally {
      await admin.end();
    }
  }
}
