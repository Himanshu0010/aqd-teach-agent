// AQD_TRUSTED_LIST_RELAY_DOMAINS: how it is parsed, and that the ingress route passes it to admission, so a list identity
// can be offered for a configured relay (and only then).
import assert from "node:assert/strict";
import { captureLogs } from "../lib/log";
import { test } from "node:test";
import type pg from "pg";
import { enrollBinding, enrollmentCode, EnrollmentProofError } from "../lib/platform/activations";
import { trustedListRelayDomains } from "../lib/platform/config";
import { closePlatformPool } from "../lib/platform/db";
import { seedOwner } from "./fixtures/research-data";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { inboundMail, ingressBody, ingressRequest, withIngressEnv } from "./helpers/platform-fixtures";

const route = await import("../app/api/platform/ingress/email/route");
const skip = !testDatabaseUrl();

async function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const previous = Object.keys(values).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const RELAYS = "AQD_TRUSTED_LIST_RELAY_DOMAINS";
const ACTOR_OWNER = "owner:test";

// ---------------------------------------------------------------------------------------------------------------
// Parsing

test("the trusted relay domains are empty when unset or blank", async () => {
  await withEnv({ [RELAYS]: undefined }, () => assert.deepEqual(trustedListRelayDomains(), []));
  await withEnv({ [RELAYS]: "   " }, () => assert.deepEqual(trustedListRelayDomains(), []));
  await withEnv({ [RELAYS]: " , ,, " }, () => assert.deepEqual(trustedListRelayDomains(), []));
});

test("the trusted relay domains are comma separated, trimmed, lowercased, without a trailing dot, and listed once", async () => {
  await withEnv({ [RELAYS]: " GoogleGroups.com, lists.Example.ORG. ,googlegroups.com,,example.net" }, () =>
    assert.deepEqual(trustedListRelayDomains(), ["googlegroups.com", "lists.example.org", "example.net"]),
  );
});

test("an entry that is not a domain name is refused, naming the variable and never its value", async () => {
  for (const bad of ["not a domain", "https://googlegroups.com", "localhost", "-bad.example.com", "ok.example.com,@evil"]) {
    await withEnv({ [RELAYS]: bad }, () => {
      assert.throws(
        () => trustedListRelayDomains(),
        (error: Error) => error.message.includes(RELAYS) && !error.message.includes(bad) && /domain/.test(error.message),
        bad,
      );
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// The route

const LIST_ID = "invoices-team.example.org";

/** A test message sent through a list at a trusted relay: DKIM by googlegroups.com, nothing that authenticates its sender. */
function relayedTestMessage(code: string) {
  return inboundMail({
    from: "owner@team.example.org",
    text: `Test message ${code}`,
    headers: [["List-Id", `<${LIST_ID}>`]],
    auth: { dkim: [{ domain: "googlegroups.com" }], spf: null, dmarc: null },
  });
}

/** Runs fn with the route's database pointed at the test schema and the ingress credentials set. */
async function withRoute(fn: (pool: pg.Pool) => Promise<void>, logs: string[] = []): Promise<void> {
  await withIngressEnv(() =>
    withTestSchema(async (pool) => {
      const schema = (await pool.query<{ schema: string }>("select current_schema() as schema")).rows[0]!.schema;
      const url = new URL(testDatabaseUrl()!);
      url.searchParams.set("options", `-c search_path=${schema}`);
      // The warnings and errors the route logs, as the JSON lines it prints.
      const capture = captureLogs();
      try {
        await capture.run(() =>
          withEnv({ AQD_PLATFORM_DATABASE_URL: url.toString() }, async () => {
            try {
              await fn(pool);
            } finally {
              await closePlatformPool();
            }
          }),
        );
      } finally {
        logs.push(...capture.lines.filter((_, index) => capture.records[index]!.severity !== "INFO" && capture.records[index]!.severity !== "DEBUG"));
      }
    }),
  );
}

const post = async (mail: ReturnType<typeof inboundMail>) => {
  const response = await route.POST(await ingressRequest(ingressBody(mail)));
  return { status: response.status, body: (await response.json()) as { status?: string; eventId?: string; error?: string } };
};

test("with the relay configured, a test message through its list is captured under the list's identity and the list can be enrolled", { skip }, async () => {
  await withRoute(async (pool) => {
    await withEnv({ [RELAYS]: "googlegroups.com" }, async () => {
      const owner = await seedOwner(pool);
      const sent = await post(relayedTestMessage(enrollmentCode(owner.agent.id, owner.skill.id)));
      assert.equal(sent.status, 200);
      assert.equal(sent.body.status, "unassigned");
      const event = (await pool.query<{ source_identity: string | null }>("select source_identity from inbound_events where id = $1", [sent.body.eventId])).rows[0]!;
      assert.equal(event.source_identity, `list:${LIST_ID}`);

      const binding = await enrollBinding(pool, { agentId: owner.agent.id, skillId: owner.skill.id, eventId: sent.body.eventId! }, ACTOR_OWNER);
      assert.equal(binding.sourceIdentity, `list:${LIST_ID}`);
      assert.equal(binding.sourceKind, "list");
    });
  });
});

test("without the relay configured, the same message authenticates as nothing and no list can be enrolled from it", { skip }, async () => {
  await withRoute(async (pool) => {
    await withEnv({ [RELAYS]: undefined }, async () => {
      const owner = await seedOwner(pool);
      const sent = await post(relayedTestMessage(enrollmentCode(owner.agent.id, owner.skill.id)));
      assert.equal(sent.status, 200);
      assert.equal(sent.body.status, "unassigned");
      const event = (await pool.query<{ source_identity: string | null }>("select source_identity from inbound_events where id = $1", [sent.body.eventId])).rows[0]!;
      assert.equal(event.source_identity, null, "a DKIM pass for the list's relay is not enough when the relay is not trusted");
      await assert.rejects(() => enrollBinding(pool, { agentId: owner.agent.id, skillId: owner.skill.id, eventId: sent.body.eventId! }, ACTOR_OWNER), EnrollmentProofError);
    });
  });
});

test("a relay that is configured does not trust other signers, so a DKIM pass for another domain offers no list", { skip }, async () => {
  await withRoute(async (pool) => {
    await withEnv({ [RELAYS]: "googlegroups.com" }, async () => {
      const owner = await seedOwner(pool);
      const code = enrollmentCode(owner.agent.id, owner.skill.id);
      const lookalike = inboundMail({
        from: "owner@team.example.org",
        text: `Test message ${code}`,
        headers: [["List-Id", `<${LIST_ID}>`]],
        auth: { dkim: [{ domain: "googlegroups.com.evil.example" }], spf: null, dmarc: null },
      });
      const sent = await post(lookalike);
      const event = (await pool.query<{ source_identity: string | null }>("select source_identity from inbound_events where id = $1", [sent.body.eventId])).rows[0]!;
      assert.equal(event.source_identity, null);
    });
  });
});

test("a malformed relay setting answers 503, so the Worker retries, and the log names the variable but not the value", { skip }, async () => {
  const logs: string[] = [];
  await withRoute(async (pool) => {
    await withEnv({ [RELAYS]: "not a domain at all" }, async () => {
      const owner = await seedOwner(pool);
      const sent = await post(relayedTestMessage(enrollmentCode(owner.agent.id, owner.skill.id)));
      assert.equal(sent.status, 503);
      assert.equal(sent.body.error, "unavailable");
      assert.equal((await pool.query("select 1 from inbound_events")).rowCount, 0, "nothing was stored");
    });
  }, logs);
  assert.ok(logs.some((line) => line.includes(RELAYS)));
  assert.ok(!logs.join("\n").includes("not a domain at all"));
});
