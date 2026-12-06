// The shared plumbing in lib/platform/api.ts: how every repository error is answered, how bodies and uploads are read
// and limited, who is an operator, and the Composio client's availability. Plus the operator list in config.
import { apiRequest, formOf, seedProcedure, testDatabaseUrl, withApi, withEnv } from "./helpers/platform-api";
import assert from "node:assert/strict";
import { test } from "node:test";
import * as v from "valibot";
import { captureLogs } from "../lib/log";
import { ActivationError, BindingNotFoundError, EnrollmentProofError, FeedAlreadyEnrolledError } from "../lib/platform/activations";
import { AgentNotFoundError } from "../lib/platform/agents";
import {
  ApiError,
  composioClient,
  composioConfigured,
  errorResponse,
  isPlatformOperator,
  json,
  JSON_BODY_LIMIT,
  readJsonBody,
  readUpload,
  requireEmailSkill,
  uploadedFiles,
  withOperator,
  withOwner,
} from "../lib/platform/api";
import { platformOperatorPhones } from "../lib/platform/config";
import { ConnectionNotFoundError, ConnectionStateError } from "../lib/platform/connections";
import { OutboxEffectNotFoundError, OutboxStateError } from "../lib/platform/outbox";
import { ResearchAnswerError, ResearchScopeError, ResearchStateError } from "../lib/platform/research";
import { AuthoringTransitionError, InvalidProposalError, ResearchRunNotFoundError, SkillNotFoundError, StaleApprovalError } from "../lib/platform/skills";
import { ComposioConnectClient, ComposioError } from "../lib/platform/sources/composio-connect";
import { CsvFormatError } from "../lib/platform/sources/csv";
import { GmailConnectionError } from "../lib/platform/sources/gmail";
import { ImportError } from "../lib/platform/sources/import";
import { AttachmentNotFoundError, SubagentConflictError, SubagentValidationError } from "../lib/platform/subagents";
import { createEmailSkill } from "../lib/platform/skills";

const skip = !testDatabaseUrl();

/**
 * Runs fn and returns the warnings and errors it logged (the request lines aside), each as `event reason variable errorName errorCode`
 * (the fields it has), and the raw lines, which must never carry what the error quoted.
 */
async function logging<T>(fn: () => Promise<T> | T): Promise<{ result: T; logged: string[]; lines: string[] }> {
  const logs = captureLogs();
  const result = await logs.run(fn);
  const logged = logs.records
    .filter((record) => (record.severity === "ERROR" || record.severity === "WARNING") && record.event !== "http.request")
    .map((record) => [record.event, record.reason, record.variable, record.errorName, record.errorCode].filter((part) => part !== undefined).join(" "));
  return { result, logged, lines: logs.lines };
}

const answer = async (error: unknown) => {
  const response = errorResponse(error);
  return { status: response.status, body: (await response.json()) as { error: string; code: string }, cache: response.headers.get("cache-control") };
};

// ---------------------------------------------------------------------------------------------------------------
// Answers

test("json is never cached and carries the status", async () => {
  const response = json({ ok: true }, 201);
  assert.deepEqual([response.status, response.headers.get("cache-control"), await response.json()], [201, "no-store", { ok: true }]);
  assert.equal(json([]).status, 200);
});

test("each repository error is answered with its status and code, in the owner's words", async () => {
  const table: [Error, number, string][] = [
    [new SkillNotFoundError(), 404, "not_found"],
    [new ResearchRunNotFoundError(), 404, "not_found"],
    [new AttachmentNotFoundError(), 404, "not_found"],
    [new BindingNotFoundError(), 404, "not_found"],
    [new ConnectionNotFoundError(), 404, "not_found"],
    [new OutboxEffectNotFoundError(), 404, "not_found"],
    [new AgentNotFoundError(), 404, "not_found"],
    [new EnrollmentProofError("No captured test message carries this skill's enrollment code."), 404, "not_found"],
    [new GmailConnectionError("not_found", "That Gmail connection was not found."), 404, "not_found"],
    [new AuthoringTransitionError("draft", "approved"), 409, "conflict"],
    [new StaleApprovalError("The manual changed."), 409, "stale_approval"],
    [new InvalidProposalError("Rule x forwards nowhere."), 409, "invalid_proposal"],
    [new ResearchStateError("The run is failed."), 409, "invalid_state"],
    [new SubagentConflictError("Already attached."), 409, "conflict"],
    [new FeedAlreadyEnrolledError(), 409, "feed_already_enrolled"],
    [new ConnectionStateError("Revoked."), 409, "conflict"],
    [new OutboxStateError("Not unknown."), 409, "conflict"],
    [new GmailConnectionError("single_user_key", "One account at a time."), 409, "connection_unavailable"],
    [new GmailConnectionError("revoked", "Revoked."), 409, "connection_unavailable"],
    [new ResearchScopeError("Import first."), 400, "invalid_request"],
    [new ResearchAnswerError("No such question."), 400, "invalid_request"],
    [new ActivationError("Going live requires recipients."), 400, "invalid_request"],
    [new SubagentValidationError("Unknown template."), 400, "invalid_request"],
    [new CsvFormatError("Quotes never close."), 400, "invalid_request"],
    [new ImportError("no_files", "Choose a file."), 400, "invalid_request"],
    [new ImportError("too_many_files", "Too many."), 400, "invalid_request"],
    [new ImportError("too_large", "Over 10 MiB."), 413, "too_large"],
  ];
  for (const [error, status, code] of table) {
    const reply = await answer(error);
    assert.deepEqual([error.name, reply.status, reply.body.code, reply.body.error, reply.cache], [error.name, status, code, error.message, "no-store"]);
  }
});

test("an ApiError is answered as it says, and invalid input says which field and which rule", async () => {
  assert.deepEqual((await answer(new ApiError(418, "teapot", "Short and stout."))).body, { error: "Short and stout.", code: "teapot" });
  const issues = v.safeParse(v.strictObject({ title: v.pipe(v.string(), v.maxLength(3)), n: v.number() }), { title: "long", n: "x", extra: 1 });
  assert.ok(!issues.success);
  const reply = await answer(new v.ValiError(issues.issues));
  assert.equal(reply.status, 400);
  assert.equal(reply.body.code, "invalid_request");
  assert.match(reply.body.error, /^The request is not valid\. title: .*<=3.* n: .* extra: /);
  const many = v.safeParse(v.strictObject({}), Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`k${index}`, 1])));
  assert.ok(!many.success);
  assert.ok(((await answer(new v.ValiError(many.issues))).body.error.match(/k\d/g) ?? []).length <= 3, "at most three problems are listed");
});

test("Composio failures say to import instead or to try again, and never carry the provider's words", async () => {
  const missing = await answer(new ComposioError("config", "COMPOSIO_API_KEY is not set."));
  assert.deepEqual([missing.status, missing.body.code], [503, "composio_not_configured"]);
  assert.match(missing.body.error, /no Composio key.*Import example messages instead/);
  const { result, logged } = await logging(() => answer(new ComposioError("http", "Composio Connect answered HTTP 500: key ck_abcdef12345 rejected", 500)));
  assert.deepEqual([result.status, result.body.code], [502, "composio_unavailable"]);
  assert.ok(!result.body.error.includes("ck_") && !result.body.error.includes("rejected"));
  assert.deepEqual(logged, ["api.composio_failed http"]);
});

test("an unexpected failure is a 500 that logs only its class and database code, never its message", async () => {
  const secret = "duplicate key value violates unique constraint: (Please find invoice INV-1001)";
  const { result, logged, lines } = await logging(async () => [
    await answer(new Error(secret)),
    await answer(Object.assign(new Error(secret), { code: "23505" })),
    await answer("a thrown string"),
    await answer(null),
  ]);
  for (const reply of result) assert.deepEqual([reply.status, reply.body.code, reply.body.error], [500, "internal", "Something went wrong on our side. Try again."]);
  assert.deepEqual(logged, ["api.failed Error", "api.failed Error 23505", "api.failed Error", "api.failed Error"]);
  assert.ok(!lines.join("\n").includes("INV-1001"));
});

test("a value the database cannot take (SQLSTATE class 22) is a 400 that still logs only its class and code, and a constraint failure is still a 500", async () => {
  const secret = "invalid byte sequence for encoding UTF8: 0x00 in (Please find invoice INV-1001)";
  const { result, logged, lines } = await logging(async () => [
    await answer(Object.assign(new Error(secret), { code: "22021" })),
    await answer(Object.assign(new Error(secret), { code: "22008" })),
    await answer(Object.assign(new Error(secret), { code: "22P02" })),
    await answer(Object.assign(new Error(secret), { code: "23505" })),
    await answer(Object.assign(new Error(secret), { code: "220" })),
  ]);
  for (const reply of result.slice(0, 3)) assert.deepEqual([reply.status, reply.body.code], [400, "invalid_request"]);
  assert.ok(!result[0]!.body.error.includes("INV-1001"));
  assert.deepEqual(result.slice(3).map((reply) => reply.status), [500, 500], "a unique violation and a malformed code are not data exceptions");
  assert.deepEqual(logged.slice(0, 3), ["api.failed Error 22021", "api.failed Error 22008", "api.failed Error 22P02"]);
  assert.ok(!lines.join("\n").includes("INV-1001"));
});

test("a database that cannot be reached is a 503, however the driver says so", async () => {
  const { result } = await logging(async () => [
    await answer(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" })),
    await answer(Object.assign(new Error("the database system is shutting down"), { code: "57P01" })),
    await answer(Object.assign(new Error("sorry, too many clients already"), { code: "53300" })),
    await answer(new Error("timeout exceeded when trying to connect")),
    await answer(new Error("Connection terminated unexpectedly")),
  ]);
  for (const reply of result) assert.deepEqual([reply.status, reply.body.code], [503, "platform_unavailable"]);
  assert.ok(result.every((reply) => !/127\.0\.0\.1|shutting down|clients/.test(reply.body.error)));
});

// ---------------------------------------------------------------------------------------------------------------
// Reading requests

test("readJsonBody validates strictly and refuses what is too large, not JSON, or not the shape", async () => {
  const schema = v.strictObject({ name: v.pipe(v.string(), v.trim(), v.minLength(1)) });
  const read = (body: unknown) => readJsonBody(apiRequest(null, "POST", "/x", { body }), schema);
  assert.deepEqual(await read({ name: "  Ada  " }), { name: "Ada" }, "the validated, normalized value is returned");
  await assert.rejects(read({ name: "" }), v.ValiError);
  await assert.rejects(read({ name: "a", more: 1 }), v.ValiError);
  await assert.rejects(read({}), v.ValiError);
  await assert.rejects(readJsonBody(apiRequest(null, "POST", "/x"), schema), v.ValiError, "no body is not a valid object");
  await assert.rejects(read("{ nope"), (error: unknown) => error instanceof ApiError && error.status === 400 && error.code === "invalid_request" && /not valid JSON/.test(error.message));
  await assert.rejects(read(JSON.stringify({ name: "a".repeat(JSON_BODY_LIMIT) })), (error: unknown) => error instanceof ApiError && error.status === 413 && error.code === "too_large");
  assert.deepEqual(await readJsonBody(apiRequest(null, "POST", "/x"), v.optional(v.string(), "default")), "default");
});

test("readUpload refuses what is not multipart, what is over the limit however it is sent, and what cannot be read", async () => {
  const status = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      assert.ok(error instanceof ApiError);
      return [error.status, error.code];
    }
    return "accepted";
  };
  assert.deepEqual(await status(readUpload(apiRequest(null, "POST", "/x", { body: { a: 1 } }), 1000)), [415, "unsupported_media_type"]);

  const ok = await readUpload(apiRequest(null, "POST", "/x", { form: formOf([{ name: "a.txt", content: "hello" }]) }), 10_000);
  assert.deepEqual(uploadedFiles(ok).map((file) => [file.name, file.size]), [["a.txt", 5]]);

  // Over the limit: by what the sender claims, and by what actually arrives with no claim at all.
  assert.deepEqual(await status(readUpload(apiRequest(null, "POST", "/x", { form: formOf([{ name: "a.bin", content: new Uint8Array(2000) }]) }), 1000)), [413, "too_large"]);
  const claimed = apiRequest(null, "POST", "/x", { form: formOf([{ name: "a.txt", content: "tiny" }]), headers: { "content-length": "999999" } });
  assert.deepEqual(await status(readUpload(claimed, 1000)), [413, "too_large"]);
  const boundary = "----cut-off";
  const chunks = [new TextEncoder().encode(`--${boundary}\r\n`), new Uint8Array(600).fill(65), new Uint8Array(600).fill(66)];
  const streamed = new Request("http://localhost:4310/x", {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    body: new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } }),
    duplex: "half",
  } as RequestInit);
  assert.equal(streamed.headers.get("content-length"), null);
  assert.deepEqual(await status(readUpload(streamed, 1000)), [413, "too_large"]);

  const garbage = new Request("http://localhost:4310/x", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=zzz" }, body: "this is not multipart" });
  assert.deepEqual(await status(readUpload(garbage, 1000)), [400, "invalid_request"]);
});

test("uploadedFiles returns the files in order, in whatever field, and skips text fields", () => {
  const form = new FormData();
  form.append("note", "hello");
  form.append("files", new File(["1"], "one.eml"));
  form.append("other", new File(["22"], "two.eml"));
  form.append("files", new File(["333"], "three.eml"));
  assert.deepEqual(uploadedFiles(form).map((file) => file.name), ["one.eml", "two.eml", "three.eml"]);
  assert.deepEqual(uploadedFiles(new FormData()), []);
});

// ---------------------------------------------------------------------------------------------------------------
// Operators and Composio

test("an operator is a phone in AQD_PLATFORM_OPERATOR_PHONES, compared in canonical form, and a broken list fails closed", async () => {
  await withEnv({ AQD_PLATFORM_OPERATOR_PHONES: undefined }, async () => assert.equal(isPlatformOperator("+12025550100"), false));
  await withEnv({ AQD_PLATFORM_OPERATOR_PHONES: " +12025550100 , +1 202 555 0101" }, async () => {
    assert.deepEqual([isPlatformOperator("+12025550100"), isPlatformOperator("+12025550101"), isPlatformOperator("+12025550102")], [true, true, false]);
  });
  const { result, logged } = await logging(() => withEnv({ AQD_PLATFORM_OPERATOR_PHONES: "+12025550100, nonsense" }, async () => isPlatformOperator("+12025550100")));
  assert.equal(result, false);
  assert.deepEqual(logged, ["config.invalid AQD_PLATFORM_OPERATOR_PHONES"]);
});

test("platformOperatorPhones reads a comma list in international format and refuses a bad entry without echoing it", async () => {
  const read = (value: string | undefined) => withEnv({ AQD_PLATFORM_OPERATOR_PHONES: value }, async () => platformOperatorPhones());
  await Promise.all([
    read(undefined).then((phones) => assert.deepEqual(phones, [])),
    read("").then((phones) => assert.deepEqual(phones, [])),
    read("  ").then((phones) => assert.deepEqual(phones, [])),
    read("+12025550100").then((phones) => assert.deepEqual(phones, ["+12025550100"])),
    read(" +1 202 555 0100 ,, +12025550101 , +12025550100 ").then((phones) => assert.deepEqual(phones, ["+12025550100", "+12025550101"])),
    assert.rejects(read("+12025550100, 2025550101"), (error: Error) => /AQD_PLATFORM_OPERATOR_PHONES must be a comma-separated list/.test(error.message) && !error.message.includes("2025550101")),
    assert.rejects(read("+1-202-555-0100"), /international format/),
  ]);
});

test("Composio is configured by a key under either spelling, and the client is built with it or refuses with a config error", async () => {
  const unset = { COMPOSIO_API_KEY: undefined, COMPOSION_API_KEY: undefined };
  await withEnv(unset, async () => {
    assert.equal(composioConfigured(), false);
    assert.throws(() => composioClient(), (error: unknown) => error instanceof ComposioError && error.code === "config");
  });
  await withEnv({ ...unset, COMPOSIO_API_KEY: "ck_primary_eeeeeeee" }, async () => {
    assert.equal(composioConfigured(), true);
    assert.ok(composioClient() instanceof ComposioConnectClient);
  });
  await withEnv({ ...unset, COMPOSION_API_KEY: "ck_alias_ffffffff" }, async () => assert.equal(composioConfigured(), true));
  await withEnv({ COMPOSIO_API_KEY: "ck_one_gggggggg", COMPOSION_API_KEY: "ck_two_hhhhhhhh" }, async () => {
    assert.equal(composioConfigured(), false, "two spellings that disagree are not a key");
    assert.throws(() => composioClient(), (error: unknown) => error instanceof ComposioError && error.code === "config");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Running a route

test("withOwner and withOperator run the handler for the right person and turn what it throws into an answer", { skip }, async () => {
  await withApi(
    async (api) => {
      const { pool, alice, bob } = api;
      const run = (session: typeof alice | null, handler: Parameters<typeof withOwner>[1], options?: Parameters<typeof withOwner>[2], method = "GET") =>
        withOwner(apiRequest(session, method, "/x"), handler, options);

      // The handler gets the caller's own agent, provisioned on first use, and who is acting.
      const seen = await run(alice, async (ctx) => json({ agent: ctx.agent.ownerId, actor: ctx.actor, user: ctx.user.id, isOperator: ctx.isOperator, procedures: ctx.browserProcedures.size }));
      assert.deepEqual(await seen.json(), { agent: alice.user.id, actor: `owner:${alice.user.id}`, user: alice.user.id, isOperator: false, procedures: 0 });
      const other = await run(bob, async (ctx) => json({ agent: ctx.agent.ownerId, isOperator: ctx.isOperator }));
      assert.deepEqual(await other.json(), { agent: bob.user.id, isOperator: true });
      assert.equal((await pool.query("select count(*)::int as n from personal_agents")).rows[0].n, 2);

      // What the handler throws becomes the API's answer; a handler that does not run for a signed-out caller never does.
      assert.equal((await run(alice, async () => { throw new SkillNotFoundError(); })).status, 404);
      assert.equal((await run(alice, async () => { throw new StaleApprovalError("moved"); })).status, 409);
      let ran = false;
      assert.equal((await run(null, async () => { ran = true; return json({}); })).status, 401);
      assert.equal((await run(alice, async () => { ran = true; return json({}); }, undefined, "POST")).status, 200, "a mutation from the app runs");
      assert.equal((await withOwner(apiRequest(alice, "POST", "/x", { origin: "https://evil.example" }), async () => { ran = true; return json({}); })).status, 403);
      assert.equal(ran, true);
      const { logged } = await logging(async () => assert.equal((await run(alice, async () => { throw new Error("quoted mail text"); })).status, 500));
      assert.deepEqual(logged, ["api.failed Error"]);

      // Mirroring browser procedures is on request only.
      await seedProcedure(alice.user.id, "session-helper-proc-1");
      assert.equal(await (await run(alice, async (ctx) => json({ n: ctx.browserProcedures.size }))).json().then((body: { n: number }) => body.n), 0);
      assert.equal(await (await run(alice, async (ctx) => json({ n: ctx.browserProcedures.size }), { syncBrowserSkills: true })).json().then((body: { n: number }) => body.n), 1);
      assert.equal((await pool.query("select count(*)::int as n from skills where kind = 'browser_legacy'")).rows[0].n, 1);

      // The operator wrapper checks the phone first and provisions no agent.
      const operator = (session: typeof alice | null) => withOperator(apiRequest(session, "POST", "/x"), async (ctx) => json({ actor: ctx.actor }));
      assert.equal((await operator(alice)).status, 403);
      assert.deepEqual(await (await operator(bob)).json(), { actor: `operator:${bob.user.id}` });
      assert.equal((await operator(null)).status, 401);
      assert.equal((await pool.query("select count(*)::int as n from personal_agents")).rows[0].n, 2);
    },
    { env: { AQD_PLATFORM_OPERATOR_PHONES: "+12025550101" } },
  );
});

test("requireEmailSkill finds the agent's email skill and nothing else", { skip }, async () => {
  await withApi(async (api) => {
    const { pool, alice, bob } = api;
    const aliceAgent = await api.agentOf(alice);
    const bobAgent = await api.agentOf(bob);
    const skill = await createEmailSkill(pool, aliceAgent.id, { title: "Triage", goal: "Triage mail." }, "owner:test");
    assert.equal((await requireEmailSkill(pool, aliceAgent.id, skill.id)).id, skill.id);
    await assert.rejects(requireEmailSkill(pool, bobAgent.id, skill.id), SkillNotFoundError);
    await assert.rejects(requireEmailSkill(pool, aliceAgent.id, "not-an-id"), SkillNotFoundError);
    await pool.query("insert into skills (agent_id, kind, title, goal, legacy_procedure_id) values ($1, 'browser_legacy', 'Browser', '', 'session-browser-1')", [aliceAgent.id]);
    const { rows } = await pool.query<{ id: string }>("select id from skills where kind = 'browser_legacy'");
    await assert.rejects(requireEmailSkill(pool, aliceAgent.id, rows[0]!.id), SkillNotFoundError, "a browser skill is not an email skill");
  });
});
