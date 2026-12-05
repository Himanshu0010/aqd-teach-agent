import assert from "node:assert/strict";
import { test } from "node:test";
import { isOutboundDisabled, setOutboundDisabled } from "../lib/platform/controls";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";

const skip = !testDatabaseUrl();

async function withOutboundEnv<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.AQD_OUTBOUND_DISABLED;
  if (value === undefined) delete process.env.AQD_OUTBOUND_DISABLED;
  else process.env.AQD_OUTBOUND_DISABLED = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.AQD_OUTBOUND_DISABLED;
    else process.env.AQD_OUTBOUND_DISABLED = previous;
  }
}

test("outbound sends are allowed by default and the stop can be turned on and off", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      assert.equal(await isOutboundDisabled(pool), false);
      await setOutboundDisabled(pool, true, "operator:ana");
      assert.equal(await isOutboundDisabled(pool), true);
      await setOutboundDisabled(pool, false, "operator:ana");
      assert.equal(await isOutboundDisabled(pool), false);
    }));
});

test("the environment stop wins even when the database allows sends", { skip }, async () => {
  await withTestSchema(async (pool) => {
    for (const value of ["1", "true"]) {
      assert.equal(await withOutboundEnv(value, () => isOutboundDisabled(pool)), true, value);
    }
    for (const value of ["0", "false", ""]) {
      assert.equal(await withOutboundEnv(value, () => isOutboundDisabled(pool)), false, value);
    }
  });
});

test("a database stop is not lifted by the environment, and an invalid environment value fails closed", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      await setOutboundDisabled(pool, true, "operator");
      assert.equal(await withOutboundEnv("0", () => isOutboundDisabled(pool)), true);
      await assert.rejects(withOutboundEnv("maybe", () => isOutboundDisabled(pool)), /AQD_OUTBOUND_DISABLED/);
    }));
});

test("setOutboundDisabled audits the previous and new value with the actor", { skip }, async () => {
  await withTestSchema(async (pool) => {
    await setOutboundDisabled(pool, true, "operator:ana");
    await setOutboundDisabled(pool, true, "operator:ben");
    await setOutboundDisabled(pool, false, "operator:ana");
    const { rows } = await pool.query("select agent_id, actor, operation, target, detail from audit_events order by created_at, id");
    assert.deepEqual(rows, [
      { agent_id: null, actor: "operator:ana", operation: "controls.outbound_disabled", target: "outbound_disabled", detail: { from: false, to: true } },
      { agent_id: null, actor: "operator:ben", operation: "controls.outbound_disabled", target: "outbound_disabled", detail: { from: true, to: true } },
      { agent_id: null, actor: "operator:ana", operation: "controls.outbound_disabled", target: "outbound_disabled", detail: { from: true, to: false } },
    ]);
  });
});

test("a missing or corrupt control fails closed on read and can be repaired by setting it", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      await pool.query("delete from platform_controls where key = 'outbound_disabled'");
      await assert.rejects(isOutboundDisabled(pool), /missing or not a boolean/);

      await pool.query("insert into platform_controls (key, value) values ('outbound_disabled', '\"yes\"'::jsonb)");
      await assert.rejects(isOutboundDisabled(pool), /missing or not a boolean/);

      await setOutboundDisabled(pool, false, "operator");
      assert.equal(await isOutboundDisabled(pool), false);
      const { rows } = await pool.query("select detail from audit_events");
      assert.deepEqual(rows, [{ detail: { from: null, to: false } }]);
    }));
});

test("setOutboundDisabled recreates a deleted control", { skip }, async () => {
  await withOutboundEnv(undefined, () =>
    withTestSchema(async (pool) => {
      await pool.query("delete from platform_controls where key = 'outbound_disabled'");
      await setOutboundDisabled(pool, true, "operator");
      assert.equal(await isOutboundDisabled(pool), true);
    }));
});
