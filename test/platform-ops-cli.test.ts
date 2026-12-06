// `npm run platform:ops` (scripts/platform-ops.ts): argument parsing, the human tables, the logs reader (lib/log-view.ts), reading a deployed
// instance with --url, and the commands run end to end against a seeded schema.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import pg from "pg";
import { captureLogs, errorFields, formatPrettyLine, log, newTraceId, withLogContext } from "../lib/log";
import { matchesLogFilter, parseLogLine, parseSince, renderLogLine } from "../lib/log-view";
import type { OpsStatus } from "../lib/platform/ops";
import { duration, formatStatus, parseOpsArgs, runOps, table, USAGE, when, type OpsCommand } from "../scripts/platform-ops";
import { testDatabaseUrl, withTestSchema } from "./helpers/platform-db";
import { seedJob, seedMailStory } from "./helpers/platform-ops";
import { seedLiveSkill } from "./platform-outbox-fixtures";

const skip = !testDatabaseUrl();
const NOW = new Date("2026-12-06T10:00:00.000Z");
const JOB = "3f2a9c1e-1111-4222-8333-444455556666";

// ---------------------------------------------------------------------------------------------------------------
// Arguments

test("parseOpsArgs reads every command and its options", () => {
  const cases: [string[], OpsCommand][] = [
    [[], { name: "help" }],
    [["--help"], { name: "help" }],
    [["status"], { name: "status", json: false }],
    [["status", "--json"], { name: "status", json: true }],
    [["status", "--url", "https://agent.example.com/anything"], { name: "status", json: false, url: "https://agent.example.com" }],
    [["trace", "abc123", "--json"], { name: "trace", id: "abc123", json: true }],
    [["agents"], { name: "agents", json: false }],
    [["agent", JOB, "--url", "http://127.0.0.1:4310"], { name: "agent", id: JOB, json: false, url: "http://127.0.0.1:4310" }],
    [["jobs", "--status", "dead", "--kind", "mail.decide", "--agent", JOB.toUpperCase(), "--limit", "20"], { name: "jobs", filter: { status: "dead", kind: "mail.decide", agentId: JOB, limit: 20 }, json: false }],
    [["jobs"], { name: "jobs", filter: {}, json: false }],
    [["retry", JOB], { name: "retry", jobId: JOB, json: false }],
    [["schedule-now", JOB, "--json"], { name: "schedule-now", scheduleId: JOB, json: true }],
    [["logs", "--trace", "9b1c2d3e", "--service", "worker", "--level", "WARNING", "--since", "30m", "--file", "/tmp/x.log"], {
      name: "logs", filter: { traceId: "9b1c2d3e", service: "worker", level: "warn", since: new Date(NOW.getTime() - 30 * 60_000) }, json: false, file: "/tmp/x.log",
    }],
    [["tail", "--level", "error", "--json"], { name: "tail", filter: { level: "error" }, json: true }],
  ];
  for (const [argv, expected] of cases) assert.deepEqual(parseOpsArgs(argv, NOW), expected, argv.join(" "));
});

test("parseOpsArgs refuses what it cannot run, saying what was wrong", () => {
  const refusals: [string[], RegExp][] = [
    [["frobnicate"], /Unknown command "frobnicate"/],
    [["trace"], /exactly one id/],
    [["trace", "a", "b"], /exactly one id/],
    [["status", "extra"], /takes no argument/],
    [["agents", "--url", "https://x.example.com"], /does not take --url/],
    [["retry", JOB, "--url", "https://x.example.com"], /does not take --url/],
    [["jobs", "--status", "running"], /--status must be one of/],
    [["jobs", "--kind", "mail.send"], /--kind must be one of/],
    [["jobs", "--agent", "bob"], /--agent must be an agent id/],
    [["jobs", "--limit", "0"], /--limit must be a whole number/],
    [["jobs", "--limit", "9999"], /--limit must be a whole number/],
    [["jobs", "--limit"], /--limit needs a value/],
    [["logs", "--level", "loud"], /--level must be one of/],
    [["logs", "--since", "yesterday"], /--since must be an age/],
    [["logs", "--trace", "has space"], /--trace must be a trace id/],
    [["tail", "--file", "x.log"], /does not take --file/],
    [["status", "--url", "http://agent.example.com"], /must be https/],
    [["status", "--url", "https://user:pw@agent.example.com"], /must not carry credentials/],
    [["status", "--url", "not a url"], /must be an origin/],
  ];
  for (const [argv, pattern] of refusals) assert.throws(() => parseOpsArgs(argv, NOW), pattern, argv.join(" "));
});

// ---------------------------------------------------------------------------------------------------------------
// Formatting

test("duration, when and table make compact aligned output", () => {
  assert.deepEqual([duration(41), duration(3200), duration(42_000), duration(252_000), duration(7_500_000), duration(3 * 86_400_000 + 4 * 3_600_000), duration(-2000), duration(null)], ["41ms", "3.2s", "42s", "4m12s", "2h05m", "3d4h", "-2.0s", "-"]);
  assert.equal(when("2026-12-06T10:04:05.120Z"), "12-06 10:04:05");
  assert.equal(when(null), "-");
  assert.equal(table(["KIND", "N", "NOTE"], [["mail.decide", 12, "a"], ["x", 3, null]]), "KIND         N   NOTE\nmail.decide  12  a\nx             3  -");
});

test("formatStatus prints the health line, the job table and one line per area", () => {
  const status: OpsStatus = {
    at: "2026-12-06T10:04:05.000Z",
    health: { queued: 3, oldestQueuedAgeMs: 2000, unknownEffects: 0, unknownNotices: 0, failedJobs: 1, inFlight: 1, overdueSchedules: 0, stalledJobs: 0, deadJobs: 0, alerts: ["1 job(s) failed for good in the last 24 hours"] },
    jobs: {
      byKind: { "mail.decide": { queued: 1, done: 12, failed: 1 }, "outbox.send": { done: 4 } },
      running: [{ id: JOB, kind: "mail.decide", agentId: JOB, attempt: 1, maxAttempts: 5, leaseOwner: "platform-worker:812:a1b2c3", ageMs: 4000, leaseExpiresInMs: 56_000, traceId: null }],
      stalled: [],
      failed: [{ id: JOB, kind: "replay.fresh", agentId: JOB, state: "failed", attempts: 5, maxAttempts: 5, error: "DatabaseError 23505", at: "2026-12-06T09:30:00.000Z", traceId: null }],
    },
    effects: { sent: 4 },
    notices: { sent: 10, queued: 1 },
    schedules: { active: 12, paused: 1, due: 0, overdue: 0, overdueList: [] },
    agents: 3,
    skills: { byKind: { email_triage: 4 }, byState: { approved: 3, draft: 1 }, byMode: { live: 1, shadow: 2 } },
    inbound: { lastReceivedAt: "2026-12-06T09:58:05.000Z", last24h: { admitted: 12, unassigned: 3 } },
    migrations: { applied: [{ name: "007_trace_ids", appliedAt: "2026-12-05T00:00:00.000Z" }], pending: [] },
  };
  const text = formatStatus(status);
  assert.match(text, /^Platform status, 2026-12-06 10:04:05 UTC$/m);
  assert.match(text, /^Health {6}queued 3 · oldest due 2\.0s · in flight 1 · unknown sends 0 · unknown notices \(24h\) 0 · failed jobs \(24h\) 1$/m);
  assert.match(text, /^KIND {9}QUEUED {2}LEASED {2}DONE {2}FAILED {2}CANCELLED$/m);
  assert.match(text, /^mail\.decide {7}1 {7}0 {4}12 {7}1 {10}0$/m, "numbers right-aligned under their headers");
  assert.match(text, /platform-worker:812:a1b2c3 {2}4\.0s {2}56s/);
  assert.match(text, /replay\.fresh {2}failed {2}5\/5 +DatabaseError 23505 {2}12-06 09:30:00/);
  assert.match(text, /^Inbound {5}last 12-06 09:58:05 UTC \(6m00s ago\); last 24 h: admitted 12 · unassigned 3$/m);
  assert.match(text, /^Migrations {2}1 applied \(last 007_trace_ids\); pending none$/m);
});

// ---------------------------------------------------------------------------------------------------------------
// Logs

const line = (fields: Record<string, unknown>) => JSON.stringify({ ts: "2026-12-06T09:59:00.000Z", severity: "INFO", service: "worker", event: "job.settled", ...fields });

test("the logs reader filters JSON log lines, prints them readably after redacting them again, and passes other lines through", () => {
  const trace = newTraceId();
  assert.deepEqual(parseLogLine("Dec 06 10:04:05 vm node[812]: " + line({ traceId: trace })), { ts: "2026-12-06T09:59:00.000Z", severity: "INFO", service: "worker", event: "job.settled", traceId: trace }, "a journald prefix is skipped");
  assert.equal(parseLogLine("▲ Next.js 16.4.6"), null);
  assert.equal(parseLogLine('{"not":"a log record"}'), null);

  assert.equal(renderLogLine("plain text line", {}), "plain text line", "a line that is not a log record passes through unchanged when nothing is filtered");
  assert.equal(
    renderLogLine(line({ traceId: trace, kind: "mail.decide", outcome: "done", durationMs: 41 }), {}),
    `09:59:00.000 INFO    worker job.settled [${trace.slice(0, 8)}] kind=mail.decide outcome=done durationMs=41`,
  );
  const leaky = renderLogLine(line({ body: "the mail body", to: "bob@example.com", authorization: "Bearer abcdefghijklmnop" }), {}, { json: true })!;
  assert.deepEqual(JSON.parse(leaky), { ts: "2026-12-06T09:59:00.000Z", severity: "INFO", service: "worker", event: "job.settled", to: "b…@example.com" });

  const record = parseLogLine(line({ traceId: trace, severity: "WARNING" }))!;
  assert.ok(matchesLogFilter(record, { traceId: trace.slice(0, 8) }), "a prefix of 8 matches");
  assert.ok(!matchesLogFilter(record, { traceId: trace.slice(0, 7) }), "a shorter prefix does not");
  assert.ok(matchesLogFilter(record, { level: "warn", service: "worker" }));
  assert.ok(!matchesLogFilter(record, { level: "error" }));
  assert.ok(!matchesLogFilter(record, { service: "app" }));
  assert.ok(matchesLogFilter(record, { since: new Date("2026-12-06T09:58:00.000Z") }));
  assert.ok(!matchesLogFilter(record, { since: new Date("2026-12-06T09:59:30.000Z") }));
  assert.equal(renderLogLine(line({ service: "app" }), { service: "worker" }), null);

  assert.deepEqual(parseSince("90s", NOW), new Date(NOW.getTime() - 90_000));
  assert.deepEqual(parseSince("2h", NOW), new Date(NOW.getTime() - 7_200_000));
  assert.deepEqual(parseSince("2026-12-06T08:00:00Z", NOW), new Date("2026-12-06T08:00:00Z"));
  assert.equal(parseSince("soon", NOW), null);
});

test("the logs reader reads back exactly what lib/log.ts writes: each record whole after redacting it again, errors and masked contacts included", () => {
  const trace = newTraceId();
  const capture = captureLogs({ level: "debug" });
  const format = process.env.AQD_LOG_FORMAT;
  delete process.env.AQD_LOG_FORMAT; // production's JSON lines, whatever the shell running the tests set
  try {
    capture.run(() =>
      withLogContext({ traceId: trace, jobId: JOB, kind: "mail.decide", agentId: JOB, attempt: 2 }, () => {
        log.info("job.started", { waitMs: 12 });
        log.warn("job.failed", { willRetry: true, reason: "transient", error: Object.assign(new Error('relation "jobs" could not be locked'), { code: "55P03" }), ...errorFields(new TypeError("x")) });
        log.error("db.pool_error", { error: Object.assign(new Error(""), { code: "ECONNRESET" }), causes: [new RangeError("out of range")] });
        log.info("mail.ingress.routed", { outcome: "matched", from: "bob@example.com", phone: "+919876543321", counts: { messages: 3 }, at: new Date(0), name: "binding" });
        log.debug("whatsapp.message_ignored", { mediaType: "image", body: "never written" });
      }),
    );
  } finally {
    if (format !== undefined) process.env.AQD_LOG_FORMAT = format;
  }
  assert.equal(capture.lines.length, 5);
  for (const [index, written] of capture.lines.entries()) {
    const record = capture.records[index]!;
    assert.deepEqual(parseLogLine(written), record, record.event);
    assert.deepEqual(JSON.parse(renderLogLine(written, { traceId: trace.slice(0, 8) }, { json: true })!), record, `${record.event}: redacting again changes nothing`);
    assert.equal(renderLogLine(`Dec 06 10:04:05 vm node[812]: ${written}`, {}), formatPrettyLine(record), `${record.event}: the line AQD_LOG_FORMAT=pretty writes`);
  }
  assert.deepEqual(capture.records[1]!.error, { name: "Error", code: "55P03", message: 'relation "…" could not be locked' });
  assert.deepEqual(capture.records[2]!.error, { name: "Error", code: "ECONNRESET" });
  assert.deepEqual([capture.records[3]!.from, capture.records[3]!.phone], ["b…@example.com", "+91…3321"]);
  assert.equal(renderLogLine(capture.lines[0]!, { traceId: newTraceId() }), null);
  // A line some other writer produced is still redacted: an error-shaped object only keeps what serializeError would.
  const foreign = JSON.parse(renderLogLine(line({ error: { name: "Error", message: "first line\nsecond line" }, detail: { code: "123456" } }), {}, { json: true })!);
  assert.deepEqual([foreign.error, foreign.detail], [{ name: "Error" }, {}]);
});

test("logs reads a file or stdin and tail follows stdin, printing what passes the filters", async () => {
  const trace = newTraceId();
  const input = [line({ traceId: trace, event: "job.started" }), "not json", line({ traceId: newTraceId(), event: "job.started" }), line({ traceId: trace, event: "job.settled", severity: "WARNING" })].join("\n");
  const run = async (command: OpsCommand, stdin?: string) => {
    const out: string[] = [];
    const code = await runOps(command, { write: (text) => out.push(text), ...(stdin === undefined ? {} : { stdin: Readable.from([stdin]) }) });
    return { code, out };
  };
  const tailed = await run(parseOpsArgs(["tail", "--trace", trace]), input);
  assert.equal(tailed.code, 0);
  assert.deepEqual(tailed.out.map((text) => /^\S+ \S+ +\S+ (\S+)/.exec(text)?.[1] ?? text), ["job.started", "job.settled"], "a line that is not a record cannot match a filter");
  assert.deepEqual((await run(parseOpsArgs(["tail"]), input)).out.length, 4, "with no filter every line passes");

  const dir = await mkdtemp(path.join(tmpdir(), "aqd-ops-logs-"));
  try {
    const file = path.join(dir, "worker.log");
    await writeFile(file, input);
    const filed = await run(parseOpsArgs(["logs", "--file", file, "--level", "warn", "--json"]));
    assert.deepEqual(filed.out.map((text) => JSON.parse(text).event), ["job.settled"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const missing = await run(parseOpsArgs(["logs", "--file", path.join(tmpdir(), `no-such-${newTraceId()}.log`)]));
  assert.equal(missing.code, 2);
  assert.match(missing.out.join("\n"), /cannot be read \(ENOENT\)/);
  assert.deepEqual(await run({ name: "help" }), { code: 0, out: [USAGE] });
});

// ---------------------------------------------------------------------------------------------------------------
// Reading a deployed instance

test("--url reads status, trace and agent from the ops routes with the token from AQD_OPS_TOKEN, and says why when it cannot", async () => {
  const token = "t".repeat(40);
  const calls: { url: string; authorization: string | null }[] = [];
  const answer = (status: number, body: unknown) => async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
    return Response.json(body, { status });
  };
  const run = async (argv: string[], fetchImpl: typeof fetch, env: Record<string, string | undefined> = { AQD_OPS_TOKEN: token }) => {
    const out: string[] = [];
    const code = await runOps(parseOpsArgs(argv), { write: (text) => out.push(text), fetch: fetchImpl, env });
    return { code, text: out.join("\n") };
  };

  const trace = { kind: "trace", query: "abc", matched: [], traceIds: ["abc"], entries: [{ at: "2026-12-06T09:59:00.000Z", source: "jobs", id: JOB, label: "mail.decide", status: "done", detail: "attempt 1/5 · to bob@example.com", traceId: "abc", agentId: JOB }], truncated: false };
  const found = await run(["trace", "a b/c", "--url", "https://agent.example.com"], answer(200, trace) as typeof fetch);
  assert.equal(found.code, 0);
  assert.deepEqual(calls.at(-1), { url: "https://agent.example.com/api/ops/trace/a%20b%2Fc", authorization: `Bearer ${token}` });
  assert.match(found.text, /mail\.decide {2}done +attempt 1\/5 · to b…@example\.com/, "what comes back is redacted again before it prints");
  assert.ok(!found.text.includes(token), "the token is never printed");

  const missing = await run(["trace", "zzz", "--url", "https://agent.example.com"], answer(404, { error: "nothing_found" }) as typeof fetch);
  assert.deepEqual(missing, { code: 1, text: "Nothing found for zzz." });
  const off = await run(["status", "--url", "https://agent.example.com"], answer(404, { error: "not_found" }) as typeof fetch);
  assert.equal(off.code, 1);
  assert.match(off.text, /they are off on that instance/);
  const refused = await run(["agent", JOB, "--url", "https://agent.example.com"], answer(401, { error: "unauthorized" }) as typeof fetch);
  assert.equal(refused.code, 1);
  assert.match(refused.text, /refused the token/);
  const noToken = await run(["status", "--url", "https://agent.example.com"], answer(200, {}) as typeof fetch, {});
  assert.equal(noToken.code, 2);
  assert.match(noToken.text, /needs the instance's ops token in AQD_OPS_TOKEN/);
  const bare = await run(["status", "--url", "https://agent.example.com"], (async () => new Response(null, { status: 404 })) as typeof fetch);
  assert.match(bare.text, /they are off on that instance/, "what the routes answer while off: a bare 404");
});

test("--url and database failures say what failed: an instance that cannot be reached, a page that is not the ops routes, an unconfigured instance, the database's problem by its code", async () => {
  const token = "t".repeat(40);
  const run = async (argv: string[], io: Partial<Parameters<typeof runOps>[1]>) => {
    const out: string[] = [];
    const code = await runOps(parseOpsArgs(argv), { write: (text) => out.push(text), env: { AQD_OPS_TOKEN: token }, ...io });
    return { code, text: out.join("\n") };
  };
  const refusedConnection = (async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:55498"), { code: "ECONNREFUSED" }) });
  }) as typeof fetch;
  assert.deepEqual(await run(["status", "--url", "http://127.0.0.1:55498"], { fetch: refusedConnection }), { code: 1, text: "Could not reach http://127.0.0.1:55498: ECONNREFUSED." });
  const timedOut = (async () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  }) as typeof fetch;
  assert.match((await run(["trace", "abc", "--url", "https://agent.example.com"], { fetch: timedOut })).text, /^Could not reach https:\/\/agent\.example\.com: TimeoutError\.$/);

  const accessPage = (async () => new Response("<html>Sign in with Cloudflare Access</html>", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
  const page = await run(["status", "--url", "https://agent.example.com"], { fetch: accessPage });
  assert.equal(page.code, 1);
  assert.match(page.text, /answered 200 with something that is not the ops routes \(an Access or WAF page in front of them, or another app\?\)/);
  assert.ok(!page.text.includes("Sign in"), "the page itself is not printed");
  const unconfigured = (async () => Response.json({ error: "not_configured" }, { status: 503 })) as typeof fetch;
  assert.match((await run(["status", "--url", "https://agent.example.com"], { fetch: unconfigured })).text, /503 not_configured: the instance has no platform database/);
  const asJson = await run(["status", "--url", "http://127.0.0.1:55498", "--json"], { fetch: refusedConnection });
  assert.deepEqual(JSON.parse(asJson.text), { error: "remote", reason: "Could not reach http://127.0.0.1:55498: ECONNREFUSED." }, "--json output stays JSON");

  // The database's problem, by its code: never the error's message, which can quote a row.
  const failing = (code: string) => ({ query: async () => { throw Object.assign(new pg.DatabaseError(`password authentication failed for user "SECRET-USER"`, 0, "error"), { code }); } }) as unknown as pg.Pool;
  const wrongPassword = await run(["status"], { pool: failing("28P01") });
  assert.deepEqual(wrongPassword, { code: 1, text: "database: the user or password was refused (28P01). Check AQD_PLATFORM_DATABASE_URL." });
  assert.match((await run(["jobs"], { pool: failing("3D000") })).text, /^database: that database does not exist \(3D000\)/);
  assert.match((await run(["agents"], { pool: failing("42P01") })).text, /^database: the schema is behind this code \(42P01.*Run npm run platform:migrate/);
  const unreachable = { query: async () => { throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }); } } as unknown as pg.Pool;
  assert.match((await run(["status"], { pool: unreachable })).text, /^database: could not connect \(ECONNREFUSED\)\. Is PostgreSQL running/);
  assert.deepEqual(JSON.parse((await run(["status", "--json"], { pool: failing("28P01") })).text).error, "database");
});

test("logs and tail --json are JSON Lines: a line that is not a log record is wrapped as {raw}, masked; --since without a zone is UTC", () => {
  const trace = newTraceId();
  const lines = [line({ traceId: trace }), "  at Object.<anonymous> (/opt/app/x.js:1:1) sam@client.example", "▲ Next.js 16.4.6"];
  const out = lines.map((text) => renderLogLine(text, {}, { json: true })!);
  for (const text of out) assert.doesNotThrow(() => JSON.parse(text), text);
  assert.deepEqual(JSON.parse(out[1]!), { raw: "  at Object.<anonymous> (/opt/app/x.js:1:1) s…@client.example" });
  assert.equal(renderLogLine(lines[1]!, { since: new Date(0) }, { json: true }), null, "with a filter set, a line with no time or level cannot pass it");

  const zone = process.env.TZ;
  process.env.TZ = "Asia/Kolkata";
  try {
    assert.deepEqual(parseSince("2026-12-06T10:00", NOW), new Date("2026-12-06T10:00:00Z"), "the time a pretty line shows, read back as UTC");
    assert.deepEqual(parseSince("2026-12-06 10:00:30", NOW), new Date("2026-12-06T10:00:30Z"));
    assert.deepEqual(parseSince("2026-12-06T10:00:00.5", NOW), new Date("2026-12-06T10:00:00.500Z"));
    assert.deepEqual(parseSince("2026-12-06", NOW), new Date("2026-12-06T00:00:00Z"));
    assert.deepEqual(parseSince("2026-12-06T10:00+05:30", NOW), new Date("2026-12-06T04:30:00Z"), "an offset given is kept");
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test("logs piped into a reader that stops early (| head) ends quietly with exit 0, not an EPIPE stack trace", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "aqd-ops-epipe-"));
  try {
    const file = path.join(dir, "big.log");
    await writeFile(file, Array.from({ length: 40_000 }, (_, i) => line({ traceId: newTraceId(), durationMs: i })).join("\n"));
    const child = spawn(process.execPath, ["--import", "tsx", path.join(process.cwd(), "scripts/platform-ops.ts"), "logs", "--file", file], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NODE_NO_WARNINGS: "1" } });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    // Read the first lines, then close the pipe as `head -2` does.
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    child.stdout.destroy();
    assert.equal(await exited, 0, stderr);
    assert.doesNotMatch(stderr, /EPIPE|Unhandled 'error' event/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the runbook and the tool name the units the pilot VM runs, and say its logs are journald only", async () => {
  const runbook = await readFile(path.join(process.cwd(), "docs/platform/PILOT_RUNBOOK.md"), "utf8");
  const cli = await readFile(path.join(process.cwd(), "scripts/platform-ops.ts"), "utf8");
  const architecture = await readFile(path.join(process.cwd(), "docs/platform/ARCHITECTURE.md"), "utf8");
  for (const [name, text] of [["PILOT_RUNBOOK.md", runbook], ["scripts/platform-ops.ts", cli], ["ARCHITECTURE.md", architecture]] as const) {
    assert.doesNotMatch(text, /-u aqd-(worker|app)\b/, `${name} names a unit the VM does not have`);
  }
  assert.match(runbook, /-u aqd-platform-worker/);
  assert.match(runbook, /journald only/);
  assert.match(architecture, /journald only/);
  assert.doesNotMatch(architecture, /Cloud Logging reads/);
});

// ---------------------------------------------------------------------------------------------------------------
// End to end against a schema

test("runOps runs each database command against the platform database, prints tables or JSON, and exits 1 when refused or nothing is found", { skip }, async () => {
  await withTestSchema(async (pool) => {
    const seed = await seedLiveSkill(pool);
    const trace = newTraceId();
    const story = await seedMailStory(pool, seed, { traceId: trace, base: new Date(Date.now() - 60_000) });
    const failed = await seedJob(pool, seed.agent.id, { status: "failed", attempts: 5, lastError: "ValiError" });
    const run = async (argv: string[]) => {
      const out: string[] = [];
      const code = await runOps(parseOpsArgs(argv), { write: (text) => out.push(text), pool });
      return { code, text: out.join("\n") };
    };

    const status = await run(["status"]);
    assert.equal(status.code, 0);
    assert.match(status.text, /^Failed or dead in the last 24 h \(1\)$/m);
    assert.match(status.text, new RegExp(`${failed} {2}mail\\.decide {2}failed {2}5/5 +ValiError`));
    const statusJson = JSON.parse((await run(["status", "--json"])).text);
    assert.equal(statusJson.health.failedJobs, 1);

    const timeline = await run(["trace", story.eventId]);
    assert.equal(timeline.code, 0);
    assert.match(timeline.text, new RegExp(`^Trace for ${story.eventId}: 8 row\\(s\\), trace ${trace}$`, "m"));
    assert.match(timeline.text, new RegExp(`decisions +${story.decisionId} +${trace.slice(0, 8)} +decision +forward +mode live · rule invoice-to-finance · reason matched:invoice-to-finance · to f…@example\\.com`));
    assert.deepEqual(JSON.parse((await run(["trace", trace, "--json"])).text).entries.length, 8);
    assert.deepEqual(await run(["trace", "no-such-thing"]), { code: 1, text: "Nothing found for no-such-thing." });

    assert.match((await run(["agents"])).text, new RegExp(`^${seed.agent.id} {2}${seed.agent.ownerId.slice(0, 8)}…`, "m"));
    const agent = await run(["agent", seed.agent.id]);
    assert.match(agent.text, /^Skills \(1\)$/m);
    assert.match(agent.text, /email_triage {2}approved {2}live {2}\s*1/);
    assert.deepEqual(await run(["agent", "nobody"]), { code: 1, text: "No agent has the id or owner id nobody." });
    assert.match((await run(["jobs", "--status", "failed"])).text, new RegExp(`^${failed} {2}mail\\.decide {2}failed`, "m"));

    const retried = await run(["retry", failed]);
    assert.equal(retried.code, 0);
    assert.match(retried.text, /^Re-queued mail\.decide job .* \(it was failed\): due now, attempt 6 of at most 6\. Audited as ops\.job_retry/);
    const again = await run(["retry", failed, "--json"]);
    assert.equal(again.code, 1);
    assert.deepEqual(JSON.parse(again.text).error, "not_retryable");
    assert.deepEqual(await run(["retry", story.sendJobId]), { code: 1, text: "Refused: A outbox.send job is not retried: a forward is never re-run from the ops tool; settle an unknown send from its effect (the owner's Activity tab, or resolveUnknownEffect)." });
    assert.match((await run(["schedule-now", story.eventId])).text, /^Refused: No schedule has that id\.$/);
  });
});
