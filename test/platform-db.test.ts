import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type pg from "pg";
import { closePlatformPool, getPlatformPool, isPlatformConfigured, withTransaction } from "../lib/platform/db";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";

const skip = !testDatabaseUrl();

/** Runs fn with AQD_PLATFORM_DATABASE_URL set (undefined unsets), then restores it and closes the shared pool. */
async function withPlatformUrl<T>(url: string | undefined, fn: () => Promise<T> | T): Promise<T> {
  const previous = process.env.AQD_PLATFORM_DATABASE_URL;
  if (url === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
  else process.env.AQD_PLATFORM_DATABASE_URL = url;
  try {
    return await fn();
  } finally {
    await closePlatformPool();
    if (previous === undefined) delete process.env.AQD_PLATFORM_DATABASE_URL;
    else process.env.AQD_PLATFORM_DATABASE_URL = previous;
  }
}

test("isPlatformConfigured follows AQD_PLATFORM_DATABASE_URL", async () => {
  await withPlatformUrl(undefined, () => assert.equal(isPlatformConfigured(), false));
  await withPlatformUrl("  ", () => assert.equal(isPlatformConfigured(), false));
  await withPlatformUrl("postgresql://user@localhost/db", () => assert.equal(isPlatformConfigured(), true));
});

test("getPlatformPool explains how to configure the platform and never leaks a URL", async () => {
  await withPlatformUrl(undefined, () => {
    assert.throws(() => getPlatformPool(), /AQD_PLATFORM_DATABASE_URL is not set; the personal agent platform is not configured/);
  });
});

test("getPlatformPool returns one lazy pool that closePlatformPool ends", { skip }, async () => {
  await withPlatformUrl(testDatabaseUrl(), async () => {
    const pool = getPlatformPool();
    assert.equal(getPlatformPool(), pool);
    assert.equal((await pool.query("select 1 as one")).rows[0].one, 1);
    await closePlatformPool();
    assert.equal(pool.ended, true);
    const reopened = getPlatformPool();
    assert.notEqual(reopened, pool);
    assert.equal((await reopened.query("select 2 as two")).rows[0].two, 2);
    await closePlatformPool();
    await closePlatformPool();
  });
});

test("getPlatformPool replaces and ends the pool when the configured URL changes", { skip }, async () => {
  const url = new URL(testDatabaseUrl()!);
  await withPlatformUrl(url.href, async () => {
    const first = getPlatformPool();
    await first.query("select 1");
    url.searchParams.set("application_name", "aqd-platform-test");
    process.env.AQD_PLATFORM_DATABASE_URL = url.href;
    const second = getPlatformPool();
    assert.notEqual(second, first);
    assert.equal((await second.query("show application_name")).rows[0].application_name, "aqd-platform-test");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(first.ended, true);
  });
});

test("the pool survives a module reload the way a Next dev hot reload would", { skip }, async () => {
  await withPlatformUrl(testDatabaseUrl(), async () => {
    const pool = getPlatformPool();
    const reloaded = (await import(new URL(`../lib/platform/db.ts?reload=${randomUUID()}`, import.meta.url).href)) as typeof import("../lib/platform/db");
    assert.notEqual(reloaded.getPlatformPool, getPlatformPool, "the query string loads a second copy of the module");
    assert.equal(reloaded.getPlatformPool(), pool);
  });
});

/** A pool double that records the statements run on its single client and the release argument. */
function fakePool(failOn?: RegExp) {
  const log: string[] = [];
  const released: unknown[] = [];
  const client = {
    async query(sql: string) {
      log.push(sql);
      if (failOn?.test(sql)) throw new Error(`${sql} failed`);
      return { rows: [] };
    },
    release(destroy?: unknown) {
      released.push(destroy);
    },
  };
  return { pool: { connect: async () => client } as unknown as pg.Pool, log, released, client };
}

test("withTransaction commits and returns the callback's result", async () => {
  const { pool, log, released, client } = fakePool();
  const result = await withTransaction(pool, async (received) => {
    assert.equal(received, client as unknown);
    await received.query("insert");
    return "done";
  });
  assert.equal(result, "done");
  assert.deepEqual(log, ["BEGIN", "insert", "COMMIT"]);
  assert.deepEqual(released, [false]);
});

test("withTransaction rolls back, rethrows the original error, and releases the client", async () => {
  const { pool, log, released } = fakePool();
  const boom = new Error("boom");
  await assert.rejects(withTransaction(pool, async () => { throw boom; }), (error) => error === boom);
  assert.deepEqual(log, ["BEGIN", "ROLLBACK"]);
  assert.deepEqual(released, [false]);
});

test("withTransaction rolls back when COMMIT itself fails", async () => {
  const { pool, log, released } = fakePool(/^COMMIT$/);
  await assert.rejects(withTransaction(pool, async () => "x"), /COMMIT failed/);
  assert.deepEqual(log, ["BEGIN", "COMMIT", "ROLLBACK"]);
  assert.deepEqual(released, [false]);
});

test("withTransaction destroys a client whose ROLLBACK fails and still surfaces the original error", async () => {
  const { pool, released } = fakePool(/^ROLLBACK$/);
  await assert.rejects(withTransaction(pool, async () => { throw new Error("original"); }), /original/);
  assert.deepEqual(released, [true]);
});

test("withTransaction against PostgreSQL persists on success and discards on failure", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const insert = (client: pg.PoolClient, owner: string) =>
      client.query("insert into personal_agents (owner_id, display_name) values ($1, 'A')", [owner]);
    await withTransaction(pool, (client) => insert(client, "committed"));
    await assert.rejects(
      withTransaction(pool, async (client) => {
        await insert(client, "rolled-back");
        throw new Error("abort");
      }),
      /abort/,
    );
    await assert.rejects(
      withTransaction(pool, async (client) => {
        await insert(client, "duplicate-ok");
        await insert(client, "committed");
      }),
      /duplicate key/,
    );
    const owners = (await pool.query("select owner_id from personal_agents order by 1")).rows.map((row) => row.owner_id);
    assert.deepEqual(owners, ["committed"]);
    assert.equal(pool.idleCount, pool.totalCount, "every client was returned to the pool");
    assert.equal(pool.waitingCount, 0);
  });
});

test("withTransaction isolates concurrent transactions on separate clients", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const results = await Promise.all(
      ["a", "b", "c", "d"].map((owner) =>
        withTransaction(pool, async (client) => {
          await client.query("insert into personal_agents (owner_id, display_name) values ($1, 'A')", [owner]);
          return (await client.query("select count(*)::int as n from personal_agents")).rows[0].n as number;
        }),
      ),
    );
    assert.ok(results.every((count) => count >= 1));
    assert.equal((await pool.query("select count(*)::int as n from personal_agents")).rows[0].n, 4);
  });
});
