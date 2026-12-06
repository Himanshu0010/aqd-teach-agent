// The PostgreSQL lane is what proves the hard boundaries of the personal layer (docs/platform/PERSONAL_LAYER.md): memory never decides
// mail, memory only from the owner's own words, a forget gating in-flight writes, an agent reaching only its owner. Those tests are
// guarded by `skip: !testDatabaseUrl()`, so with `AQD_TEST_PLATFORM_DB_URL` unset about nine hundred of them skip and the run still
// reports success. Locally that is the convenience it is meant to be. In a pipeline it would be a green run that proved nothing, so
// when CI says it is CI the lane must be on, and this is the one test that fails when it is not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { testDatabaseUrl } from "./helpers/platform-db";

/** Whether the environment says this is a pipeline (`CI` set to anything but an empty or false-looking value). */
export const inPipeline = (env: Record<string, string | undefined> = process.env): boolean => {
  const value = env.CI?.trim().toLowerCase();
  return value !== undefined && value !== "" && value !== "0" && value !== "false";
};

test("a pipeline runs the PostgreSQL lane: with AQD_TEST_PLATFORM_DB_URL unset the boundary tests all skip and the run would still be green", () => {
  if (!inPipeline()) return; // A developer's machine may run without it; the skipped tests say so.
  assert.ok(
    testDatabaseUrl(),
    "CI is set but AQD_TEST_PLATFORM_DB_URL is not: the hard-boundary tests (memory, forget, own words, notices) would all be skipped and this run would pass without proving them. Set it to the lane's PostgreSQL URL.",
  );
});

test("what counts as a pipeline", () => {
  for (const value of ["1", "true", "TRUE", "yes", "github"]) assert.equal(inPipeline({ CI: value }), true, value);
  for (const value of [undefined, "", "  ", "0", "false", "False"]) assert.equal(inPipeline({ CI: value }), false, String(value));
});
