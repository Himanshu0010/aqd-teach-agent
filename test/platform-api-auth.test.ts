// The gate in front of every owner route: signed out is 401, a mutation that does not come from the app is 403, an
// unconfigured platform is 503 with a plain message (and the dashboard's status in the body), an unreachable database is
// 503 too, and the operator route refuses everyone else before it reads anything. None of this needs a database.
import { send, signedInUsers, withEnv, type Handler, type Session } from "./helpers/platform-api";
import assert from "node:assert/strict";
import { captureLogs } from "../lib/log";
import { test } from "node:test";
import * as activityRoute from "../app/api/agent/activity/route";
import * as controlsRoute from "../app/api/agent/controls/outbound/route";
import * as connectionRoute from "../app/api/agent/connections/[id]/route";
import * as connectionsRoute from "../app/api/agent/connections/route";
import * as effectRoute from "../app/api/agent/effects/[id]/route";
import * as agentRoute from "../app/api/agent/route";
import * as activationRoute from "../app/api/agent/skills/[id]/activation/route";
import * as answersRoute from "../app/api/agent/skills/[id]/answers/route";
import * as approveRoute from "../app/api/agent/skills/[id]/approve/route";
import * as bindingsRoute from "../app/api/agent/skills/[id]/bindings/route";
import * as importsRoute from "../app/api/agent/skills/[id]/imports/route";
import * as templateRoute from "../app/api/agent/skills/[id]/imports/template/route";
import * as narrationRoute from "../app/api/agent/skills/[id]/narration/route";
import * as researchRoute from "../app/api/agent/skills/[id]/research/route";
import * as skillRoute from "../app/api/agent/skills/[id]/route";
import * as skillsRoute from "../app/api/agent/skills/route";
import * as subagentRoute from "../app/api/agent/subagents/[id]/route";
import * as subagentsRoute from "../app/api/agent/subagents/route";
import { closePlatformPool } from "../lib/platform/db";

const ID = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";

type Route = { name: string; handler: Handler; method: string; path: string; id?: string; operator?: true };
const route = (name: string, handler: Handler, method: string, path: string, id?: string): Route => ({ name, handler, method, path, id });
const skill = (tail: string) => `/api/agent/skills/${ID}${tail}`;

/** Every owner route and method, so a route added without the gate shows up here as a missing row. */
const ROUTES: Route[] = [
  route("profile", agentRoute.GET, "GET", "/api/agent"),
  route("skill list", skillsRoute.GET, "GET", "/api/agent/skills"),
  route("skill create", skillsRoute.POST, "POST", "/api/agent/skills"),
  route("skill detail", skillRoute.GET, "GET", skill(""), ID),
  route("skill edit", skillRoute.PATCH, "PATCH", skill(""), ID),
  route("narration", narrationRoute.POST, "POST", skill("/narration"), ID),
  route("imports", importsRoute.POST, "POST", skill("/imports"), ID),
  route("import template", templateRoute.GET, "GET", skill("/imports/template"), ID),
  route("research", researchRoute.POST, "POST", skill("/research"), ID),
  route("answers", answersRoute.POST, "POST", skill("/answers"), ID),
  route("approve", approveRoute.POST, "POST", skill("/approve"), ID),
  route("activation", activationRoute.POST, "POST", skill("/activation"), ID),
  route("bindings", bindingsRoute.GET, "GET", skill("/bindings"), ID),
  route("enroll", bindingsRoute.POST, "POST", skill("/bindings"), ID),
  route("retire", bindingsRoute.DELETE, "DELETE", skill("/bindings"), ID),
  route("subagents", subagentsRoute.GET, "GET", "/api/agent/subagents"),
  route("attach", subagentsRoute.POST, "POST", "/api/agent/subagents"),
  route("subagent edit", subagentRoute.PATCH, "PATCH", `/api/agent/subagents/${ID}`, ID),
  route("subagent remove", subagentRoute.DELETE, "DELETE", `/api/agent/subagents/${ID}`, ID),
  route("connections", connectionsRoute.GET, "GET", "/api/agent/connections"),
  route("connect", connectionsRoute.POST, "POST", "/api/agent/connections"),
  route("connection refresh", connectionRoute.GET, "GET", `/api/agent/connections/${ID}`, ID),
  route("connection revoke", connectionRoute.DELETE, "DELETE", `/api/agent/connections/${ID}`, ID),
  route("activity", activityRoute.GET, "GET", "/api/agent/activity"),
  route("effect", effectRoute.POST, "POST", `/api/agent/effects/${ID}`, ID),
];
const OPERATOR: Route = { ...route("outbound stop", controlsRoute.POST, "POST", "/api/agent/controls/outbound"), operator: true };
const mutating = (entry: Route) => entry.method !== "GET";

const call = (entry: Route, session: Session | null, options: Parameters<typeof send>[4] = {}) =>
  send(entry.handler, session, entry.method, entry.path, { id: entry.id, ...(mutating(entry) ? { body: {} } : {}), ...options });

test("every owner route turns away a request with no session or a bad one", async () => {
  const { alice } = await signedInUsers();
  for (const entry of [...ROUTES, OPERATOR]) {
    const none = await call(entry, null);
    assert.deepEqual([entry.name, none.status, none.body], [entry.name, 401, { error: "Sign in to continue." }]);
    const forged = await call(entry, { user: alice.user, cookie: `aqd_session=${"a".repeat(43)}` });
    assert.equal(forged.status, 401, `${entry.name}: a session nobody issued`);
    const malformed = await call(entry, { user: alice.user, cookie: "aqd_session=short" });
    assert.equal(malformed.status, 401, `${entry.name}: a token of the wrong shape`);
  }
});

test("every mutation that does not come from the app is refused, signed in or not", async () => {
  const { alice } = await signedInUsers();
  const mutations = [...ROUTES.filter(mutating), OPERATOR];
  assert.ok(mutations.length >= 14);
  for (const entry of mutations) {
    for (const [why, options] of [
      ["another origin", { origin: "https://evil.example" }],
      ["no origin", { origin: null }],
      ["a lookalike origin", { origin: "http://localhost:4310.evil.example" }],
      ["a cross-site fetch", { headers: { "sec-fetch-site": "cross-site" } }],
    ] as const) {
      const reply = await call(entry, alice, options);
      assert.deepEqual([entry.name, why, reply.status, reply.body], [entry.name, why, 403, { error: "This request must come from the app." }]);
    }
    assert.equal((await call(entry, null, { origin: "https://evil.example" })).status, 403, `${entry.name}: refused before anyone is looked up`);
  }
  // Reading is not a mutation: a GET needs no origin (and here reaches the unconfigured platform, not a database).
  await withEnv({ AQD_PLATFORM_DATABASE_URL: undefined }, async () => {
    assert.equal((await call(ROUTES[0]!, alice, { origin: null })).status, 503);
  });
});

test("an unconfigured platform answers 503 with a plain message and what the dashboard needs to show it", async () => {
  const { alice } = await signedInUsers();
  // Gmail is offered to a person only when the operator approved them as well as set a key.
  await withEnv({ AQD_PLATFORM_DATABASE_URL: undefined, AQD_AGENT_EMAIL_ADDRESS: "Agent@Agents.Example.com", COMPOSIO_API_KEY: "ck_present_dddddddd", AQD_GMAIL_OWNER_PHONES: undefined, OPENAI_API_KEY: undefined, AQD_PLATFORM_OPERATOR_PHONES: undefined }, async () => {
    const unapproved = await call(ROUTES[0]!, alice);
    assert.equal(unapproved.body.platform.gmailAvailable, false, "a key alone does not make Gmail available");
  });
  await withEnv({ AQD_PLATFORM_DATABASE_URL: undefined, AQD_AGENT_EMAIL_ADDRESS: "Agent@Agents.Example.com", COMPOSIO_API_KEY: "ck_present_dddddddd", AQD_GMAIL_OWNER_PHONES: alice.user.phone, OPENAI_API_KEY: undefined, AQD_PLATFORM_OPERATOR_PHONES: undefined }, async () => {
    for (const entry of ROUTES) {
      const reply = await call(entry, alice);
      assert.equal(reply.status, 503, entry.name);
      assert.equal(reply.headers.get("cache-control"), "no-store");
      assert.equal(reply.body.code, "platform_not_configured", entry.name);
      assert.match(reply.body.error, /not configured.*AQD_PLATFORM_DATABASE_URL.*Browser skills keep working/);
      assert.deepEqual(reply.body.platform, { configured: false, sharedAddress: "agent@agents.example.com", outboundDisabled: false, gmailAvailable: true, narrationAvailable: false, isOperator: false });
    }
  });
});

test("an unreachable database answers 503, and logs the failure's class and never its message", async () => {
  const { alice } = await signedInUsers();
  const logs = captureLogs();
  await logs.run(() =>
    withEnv({ AQD_PLATFORM_DATABASE_URL: "postgresql://postgres:unused@127.0.0.1:1/none" }, async () => {
      try {
        const reply = await call(ROUTES[0]!, alice);
        assert.deepEqual([reply.status, reply.body.code], [503, "platform_unavailable"]);
        assert.match(reply.body.error, /not reachable right now/);
        assert.ok(!reply.text.includes("127.0.0.1") && !reply.text.includes("unused"), "no connection details are returned");
      } finally {
        await closePlatformPool();
      }
    }),
  );
  const failed = logs.named("api.failed");
  assert.equal(failed.length, 1);
  assert.match(String(failed[0]!.errorName), /^\w*Error$/);
  assert.equal(failed[0]!.errorCode, "ECONNREFUSED");
  assert.ok(!logs.lines.join("\n").includes("unused"), "no connection details are logged");
});

test("the outbound stop is refused to everyone but an operator before anything else is read", async () => {
  const { alice, bob } = await signedInUsers();
  await withEnv({ AQD_PLATFORM_DATABASE_URL: undefined, AQD_PLATFORM_OPERATOR_PHONES: "+12025550101" }, async () => {
    const refused = await call(OPERATOR, alice, { body: { disabled: "not even a boolean" } });
    assert.deepEqual([refused.status, refused.body], [403, { error: "Only a platform operator can do this.", code: "forbidden" }], "403 whatever the body and the configuration");
    const unconfigured = await call(OPERATOR, bob, { body: { disabled: true } });
    assert.deepEqual([unconfigured.status, unconfigured.body.code, unconfigured.body.platform.isOperator], [503, "platform_not_configured", true]);
  });
  await withEnv({ AQD_PLATFORM_DATABASE_URL: undefined, AQD_PLATFORM_OPERATOR_PHONES: undefined }, async () => {
    assert.equal((await call(OPERATOR, bob, { body: { disabled: true } })).status, 403, "with no operators listed nobody is one");
  });
});
