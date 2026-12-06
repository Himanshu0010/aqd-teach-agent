import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import {
  agentEmailAddress,
  cloudflareEmailCredentials,
  composioApiKey,
  defaultTimezone,
  emailIngressKeyId,
  emailIngressSecret,
  emailSendKeyId,
  emailSendSecret,
  emailSendUrl,
  gmailOwnerPhones,
  mailTransportKind,
  memoryReviewEnabled,
  outboundDisabledByEnv,
  ownerTurnRetentionDays,
  platformDatabaseUrl,
  platformFlueDb,
  platformModels,
} from "../lib/platform/config";
import { RUNS_DIR } from "../lib/store";

/** Runs fn with exactly these variables set (undefined unsets) and restores the previous environment. */
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const previous = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(vars);
  try {
    return fn();
  } finally {
    apply(previous);
  }
}

test("platformDatabaseUrl is undefined when unset or blank and trimmed otherwise", () => {
  assert.equal(withEnv({ AQD_PLATFORM_DATABASE_URL: undefined }, platformDatabaseUrl), undefined);
  assert.equal(withEnv({ AQD_PLATFORM_DATABASE_URL: "  " }, platformDatabaseUrl), undefined);
  assert.equal(withEnv({ AQD_PLATFORM_DATABASE_URL: " postgresql://u@h/db " }, platformDatabaseUrl), "postgresql://u@h/db");
});

test("platformFlueDb defaults under the runs directory, resolves paths, and passes :memory: through", () => {
  assert.equal(withEnv({ PLATFORM_FLUE_DB: undefined }, platformFlueDb), path.join(RUNS_DIR, "platform-flue.db"));
  assert.equal(withEnv({ PLATFORM_FLUE_DB: ":memory:" }, platformFlueDb), ":memory:");
  assert.equal(withEnv({ PLATFORM_FLUE_DB: "relative/flue.db" }, platformFlueDb), path.resolve("relative/flue.db"));
});

test("platformModels defaults, falls back to PLATFORM_MODEL, and honors per-stage overrides", () => {
  const unset = { PLATFORM_MODEL: undefined, PLATFORM_SYNTH_MODEL: undefined, PLATFORM_CLASSIFY_MODEL: undefined, PLATFORM_MEMORY_MODEL: undefined, PLATFORM_SUMMARY_MODEL: undefined };
  const fallback = "anthropic/claude-sonnet-5-5";
  assert.deepEqual(withEnv(unset, platformModels), { default: fallback, synth: fallback, classify: fallback, memory: fallback, summary: fallback });
  assert.deepEqual(withEnv({ ...unset, PLATFORM_MODEL: "faux/base" }, platformModels), {
    default: "faux/base", synth: "faux/base", classify: "faux/base", memory: "faux/base", summary: "faux/base",
  });
  assert.deepEqual(withEnv({ ...unset, PLATFORM_MODEL: "faux/base", PLATFORM_SYNTH_MODEL: "faux/synth", PLATFORM_CLASSIFY_MODEL: " faux/classify " }, platformModels), {
    default: "faux/base", synth: "faux/synth", classify: "faux/classify", memory: "faux/base", summary: "faux/base",
  });
  assert.deepEqual(withEnv({ ...unset, PLATFORM_MODEL: "faux/base", PLATFORM_MEMORY_MODEL: "faux/memory", PLATFORM_SUMMARY_MODEL: "faux/summary" }, platformModels), {
    default: "faux/base", synth: "faux/base", classify: "faux/base", memory: "faux/memory", summary: "faux/summary",
  });
  assert.deepEqual(withEnv({ ...unset, PLATFORM_MODEL: "", PLATFORM_SYNTH_MODEL: "", PLATFORM_MEMORY_MODEL: "" }, platformModels).synth, fallback);
  assert.equal(withEnv({ ...unset, PLATFORM_MODEL: "", PLATFORM_MEMORY_MODEL: "" }, platformModels).memory, fallback);
});

test("defaultTimezone is Asia/Dubai unless AQD_DEFAULT_TIMEZONE names a zone, and an offset or a typo is an error that names the variable", () => {
  assert.equal(withEnv({ AQD_DEFAULT_TIMEZONE: undefined }, defaultTimezone), "Asia/Dubai");
  assert.equal(withEnv({ AQD_DEFAULT_TIMEZONE: "  " }, defaultTimezone), "Asia/Dubai");
  assert.equal(withEnv({ AQD_DEFAULT_TIMEZONE: "Europe/London" }, defaultTimezone), "Europe/London");
  assert.equal(withEnv({ AQD_DEFAULT_TIMEZONE: "UTC" }, defaultTimezone), "UTC");
  for (const bad of ["GMT+4", "+04:00", "Dubayy", "Mars/Olympus", "Asia/Dubai; drop table"]) {
    assert.throws(() => withEnv({ AQD_DEFAULT_TIMEZONE: bad }, defaultTimezone), (error: Error) => /AQD_DEFAULT_TIMEZONE must be an IANA time zone name/.test(error.message) && !error.message.includes(bad), bad);
  }
});

test("defaultTimezone refuses an Etc/GMT offset with a message that names the variable and a city, and never the value", () => {
  for (const bad of ["Etc/GMT-4", "Etc/GMT+4", "etc/gmt-12"]) {
    assert.throws(() => withEnv({ AQD_DEFAULT_TIMEZONE: bad }, defaultTimezone), (error: Error) => /^AQD_DEFAULT_TIMEZONE must be a city zone such as Asia\/Dubai, not an Etc\/GMT offset/.test(error.message) && !error.message.includes(bad), bad);
  }
  assert.equal(withEnv({ AQD_DEFAULT_TIMEZONE: "Etc/UTC" }, defaultTimezone), "Etc/UTC");
});

test("ownerTurnRetentionDays defaults to 180 and takes a whole number of days", () => {
  assert.equal(withEnv({ AQD_OWNER_TURN_RETENTION_DAYS: undefined }, ownerTurnRetentionDays), 180);
  assert.equal(withEnv({ AQD_OWNER_TURN_RETENTION_DAYS: " 30 " }, ownerTurnRetentionDays), 30);
  for (const bad of ["0", "-1", "1.5", "abc", "3651", "1e3"]) {
    assert.throws(() => withEnv({ AQD_OWNER_TURN_RETENTION_DAYS: bad }, ownerTurnRetentionDays), /AQD_OWNER_TURN_RETENTION_DAYS must be a whole number of days/, bad);
  }
});

test("the memory review is on unless AQD_MEMORY_REVIEW is 0", () => {
  assert.equal(withEnv({ AQD_MEMORY_REVIEW: undefined }, memoryReviewEnabled), true);
  assert.equal(withEnv({ AQD_MEMORY_REVIEW: "1" }, memoryReviewEnabled), true);
  assert.equal(withEnv({ AQD_MEMORY_REVIEW: "0" }, memoryReviewEnabled), false);
  assert.equal(withEnv({ AQD_MEMORY_REVIEW: "false" }, memoryReviewEnabled), false);
  assert.throws(() => withEnv({ AQD_MEMORY_REVIEW: "off" }, memoryReviewEnabled), /AQD_MEMORY_REVIEW must be 1 or 0/);
});

test("agentEmailAddress is undefined when unset, lowercased when set, and rejects non-addresses", () => {
  assert.equal(withEnv({ AQD_AGENT_EMAIL_ADDRESS: undefined }, agentEmailAddress), undefined);
  assert.equal(withEnv({ AQD_AGENT_EMAIL_ADDRESS: " Agent@Agents.Example.COM " }, agentEmailAddress), "agent@agents.example.com");
  assert.throws(() => withEnv({ AQD_AGENT_EMAIL_ADDRESS: "not an address" }, agentEmailAddress), /AQD_AGENT_EMAIL_ADDRESS must be an email address/);
  assert.throws(() => withEnv({ AQD_AGENT_EMAIL_ADDRESS: "Agent <agent@example.com>" }, agentEmailAddress), /must be an email address/);
});

test("composioApiKey accepts either spelling and fails only when both are set with different values", () => {
  const unset = { COMPOSIO_API_KEY: undefined, COMPOSION_API_KEY: undefined };
  assert.equal(withEnv(unset, composioApiKey), undefined);
  assert.equal(withEnv({ ...unset, COMPOSIO_API_KEY: "ck_primary" }, composioApiKey), "ck_primary");
  assert.equal(withEnv({ ...unset, COMPOSION_API_KEY: "ck_alias" }, composioApiKey), "ck_alias");
  assert.equal(withEnv({ COMPOSIO_API_KEY: "ck_same", COMPOSION_API_KEY: "ck_same" }, composioApiKey), "ck_same");
  assert.equal(withEnv({ COMPOSIO_API_KEY: "ck_primary", COMPOSION_API_KEY: "  " }, composioApiKey), "ck_primary");
  assert.equal(withEnv({ COMPOSIO_API_KEY: " ck_same ", COMPOSION_API_KEY: "ck_same" }, composioApiKey), "ck_same");
});

test("composioApiKey conflict error names both variables and never prints a key", () => {
  assert.throws(
    () => withEnv({ COMPOSIO_API_KEY: "ck_secret_one", COMPOSION_API_KEY: "ck_secret_two" }, composioApiKey),
    (error: Error) => {
      assert.match(error.message, /COMPOSIO_API_KEY/);
      assert.match(error.message, /COMPOSION_API_KEY/);
      assert.match(error.message, /different values/);
      assert.doesNotMatch(error.message, /secret_one|secret_two/);
      return true;
    },
  );
});

test("mailTransportKind defaults to fake, accepts the three transports, and rejects anything else", () => {
  assert.equal(withEnv({ AQD_MAIL_TRANSPORT: undefined }, mailTransportKind), "fake");
  assert.equal(withEnv({ AQD_MAIL_TRANSPORT: "" }, mailTransportKind), "fake");
  for (const kind of ["fake", "cloudflare-worker", "cloudflare-rest"] as const) {
    assert.equal(withEnv({ AQD_MAIL_TRANSPORT: kind }, mailTransportKind), kind);
  }
  assert.equal(withEnv({ AQD_MAIL_TRANSPORT: " cloudflare-rest " }, mailTransportKind), "cloudflare-rest");
  assert.throws(() => withEnv({ AQD_MAIL_TRANSPORT: "smtp" }, mailTransportKind), /AQD_MAIL_TRANSPORT must be one of fake, cloudflare-worker, cloudflare-rest/);
  assert.throws(() => withEnv({ AQD_MAIL_TRANSPORT: "Fake" }, mailTransportKind), /AQD_MAIL_TRANSPORT must be one of/);
});

test("outboundDisabledByEnv is off by default, on for 1, and refuses ambiguous values", () => {
  assert.equal(withEnv({ AQD_OUTBOUND_DISABLED: undefined }, outboundDisabledByEnv), false);
  assert.equal(withEnv({ AQD_OUTBOUND_DISABLED: "" }, outboundDisabledByEnv), false);
  assert.equal(withEnv({ AQD_OUTBOUND_DISABLED: "0" }, outboundDisabledByEnv), false);
  assert.equal(withEnv({ AQD_OUTBOUND_DISABLED: "false" }, outboundDisabledByEnv), false);
  assert.equal(withEnv({ AQD_OUTBOUND_DISABLED: "1" }, outboundDisabledByEnv), true);
  assert.equal(withEnv({ AQD_OUTBOUND_DISABLED: "true" }, outboundDisabledByEnv), true);
  assert.throws(() => withEnv({ AQD_OUTBOUND_DISABLED: "yes" }, outboundDisabledByEnv), /AQD_OUTBOUND_DISABLED must be 1 or 0/);
});

test("emailIngressSecret requires at least 32 bytes and counts bytes, not characters", () => {
  const secret = (value: string | undefined) => withEnv({ AQD_EMAIL_INGRESS_SECRET: value }, emailIngressSecret);
  assert.throws(() => secret(undefined), /AQD_EMAIL_INGRESS_SECRET is not set/);
  assert.throws(() => secret(""), /not set/);
  assert.throws(() => secret("x".repeat(31)), /at least 32 bytes; it is 31/);
  assert.equal(secret("x".repeat(32)), "x".repeat(32));
  assert.throws(() => secret("é".repeat(15)), /it is 30/);
  assert.equal(secret("é".repeat(16)), "é".repeat(16));
});

test("emailIngressSecret is returned byte for byte, never trimmed, and never echoed in errors", () => {
  const padded = ` ${"s".repeat(32)} `;
  assert.equal(withEnv({ AQD_EMAIL_INGRESS_SECRET: padded }, emailIngressSecret), padded);
  assert.throws(
    () => withEnv({ AQD_EMAIL_INGRESS_SECRET: "short-secret-value" }, emailIngressSecret),
    (error: Error) => !error.message.includes("short-secret-value"),
  );
});

test("key ids are validated header-safe tokens", () => {
  const ingress = (value: string | undefined) => withEnv({ AQD_EMAIL_INGRESS_KEY_ID: value }, emailIngressKeyId);
  const send = (value: string | undefined) => withEnv({ AQD_EMAIL_SEND_KEY_ID: value }, emailSendKeyId);
  assert.throws(() => ingress(undefined), /AQD_EMAIL_INGRESS_KEY_ID is not set/);
  assert.equal(ingress("ingress-2026.01_a"), "ingress-2026.01_a");
  assert.throws(() => ingress("has space"), /AQD_EMAIL_INGRESS_KEY_ID must be 1 to 64 characters/);
  assert.throws(() => ingress("a".repeat(65)), /must be 1 to 64 characters/);
  assert.throws(() => send(undefined), /AQD_EMAIL_SEND_KEY_ID is not set/);
  assert.equal(send("send-1"), "send-1");
  assert.throws(() => send("new\nline"), /AQD_EMAIL_SEND_KEY_ID must be 1 to 64 characters/);
});

test("send credentials are validated separately from ingress credentials", () => {
  const secret = (value: string | undefined) => withEnv({ AQD_EMAIL_SEND_SECRET: value }, emailSendSecret);
  assert.throws(() => secret(undefined), /AQD_EMAIL_SEND_SECRET is not set/);
  assert.throws(() => secret("y".repeat(31)), /AQD_EMAIL_SEND_SECRET must be at least 32 bytes/);
  assert.equal(secret("y".repeat(40)), "y".repeat(40));

  const url = (value: string | undefined) => withEnv({ AQD_EMAIL_SEND_URL: value }, emailSendUrl);
  assert.throws(() => url(undefined), /AQD_EMAIL_SEND_URL is not set/);
  assert.equal(url(" https://mail.example.workers.dev/send "), "https://mail.example.workers.dev/send");
  assert.equal(url("http://127.0.0.1:8787/send"), "http://127.0.0.1:8787/send");
  assert.throws(() => url("mail.example.com/send"), /AQD_EMAIL_SEND_URL must be an http or https URL/);
  assert.throws(() => url("ftp://mail.example.com/send"), /must be an http or https URL/);
});

test("cloudflareEmailCredentials needs both the token and the account id, and names the missing one", () => {
  const credentials = (token: string | undefined, account: string | undefined) =>
    withEnv({ CLOUDFLARE_EMAIL_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account }, cloudflareEmailCredentials);
  assert.deepEqual(credentials(" token ", "acct"), { apiToken: "token", accountId: "acct" });
  assert.throws(() => credentials(undefined, "acct"), /CLOUDFLARE_EMAIL_API_TOKEN is not set/);
  assert.throws(() => credentials("token", undefined), /CLOUDFLARE_ACCOUNT_ID is not set/);
});

test("gmailOwnerPhones is empty unless the operator names people, canonicalizes them, and names the variable when one is malformed", () => {
  assert.deepEqual(withEnv({ AQD_GMAIL_OWNER_PHONES: undefined }, gmailOwnerPhones), []);
  assert.deepEqual(withEnv({ AQD_GMAIL_OWNER_PHONES: "  " }, gmailOwnerPhones), []);
  assert.deepEqual(withEnv({ AQD_GMAIL_OWNER_PHONES: "+1 202 555 0100, +12025550101,+12025550100," }, gmailOwnerPhones), ["+12025550100", "+12025550101"]);
  assert.throws(() => withEnv({ AQD_GMAIL_OWNER_PHONES: "+12025550100, nonsense" }, gmailOwnerPhones), (error: Error) => /AQD_GMAIL_OWNER_PHONES must be/.test(error.message) && !error.message.includes("nonsense"));
});
