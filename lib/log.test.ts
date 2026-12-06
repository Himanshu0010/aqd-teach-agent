// lib/log.ts and lib/redact.ts: the line format, levels, the pretty form, the log context and its isolation across concurrent async
// work, trace ids, redaction at the sink (whatever the caller passed), and that logging never throws.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, test } from "node:test";
import { redact as auditRedact } from "./platform/audit";
import {
  captureLogs,
  configErrorFields,
  createLogger,
  currentLogContext,
  currentTraceId,
  isTraceId,
  log,
  logService,
  newTraceId,
  redactForLog,
  serializeError,
  setLogService,
  TRACE_HEADER,
  traceIdFromHeaders,
  withLogContext,
  withoutLogContext,
  type LogRecord,
} from "./log";
import { isRedactedEntry, keyWords, maskContacts, MAIL_CONTENT_KEYS } from "./redact";

const ENV = ["AQD_LOG_LEVEL", "AQD_LOG_FORMAT"] as const;
const saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
afterEach(() => {
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

/** Runs fn with the lines captured and returns them as records. */
function records(fn: () => void, level?: "debug" | "info" | "warn" | "error"): LogRecord[] {
  const capture = captureLogs(level === undefined ? {} : { level });
  capture.run(fn);
  return capture.records;
}

const one = (fn: () => void): LogRecord => {
  const all = records(fn);
  assert.equal(all.length, 1, JSON.stringify(all));
  return all[0]!;
};

// ---------------------------------------------------------------------------------------------------------------
// Format

test("a line is one JSON object: ts, severity, service and event first, then the context's fields, then the call's own", () => {
  delete process.env.AQD_LOG_FORMAT;
  const capture = captureLogs();
  capture.run(() => withLogContext({ traceId: "trace-1", agentId: "agent-1" }, () => createLogger("worker").info("job.settled", { outcome: "done", durationMs: 41 })));
  assert.equal(capture.lines.length, 1);
  const line = capture.lines[0]!;
  assert.ok(!line.includes("\n"), "one line");
  const parsed = JSON.parse(line) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), ["ts", "severity", "service", "event", "traceId", "agentId", "outcome", "durationMs"]);
  assert.equal(parsed.severity, "INFO");
  assert.equal(parsed.service, "worker");
  assert.equal(parsed.event, "job.settled");
  assert.ok(!Number.isNaN(Date.parse(parsed.ts as string)) && (parsed.ts as string).endsWith("Z"), "an ISO time");
  assert.deepEqual(parsed, { ...capture.records[0] }, "the record the sink gets is the line");
});

test("the four levels are written with Cloud Logging's severity names", () => {
  const all = records(() => {
    log.debug("a.debug");
    log.info("a.info");
    log.warn("a.warn");
    log.error("a.error");
  }, "debug");
  assert.deepEqual(all.map((record) => [record.event, record.severity]), [["a.debug", "DEBUG"], ["a.info", "INFO"], ["a.warn", "WARNING"], ["a.error", "ERROR"]]);
});

test("AQD_LOG_LEVEL filters what is written (default info; an unknown value is info)", () => {
  const writeAll = () => {
    log.debug("l.debug");
    log.info("l.info");
    log.warn("l.warn");
    log.error("l.error");
  };
  const events = () => records(writeAll).map((record) => record.event);
  delete process.env.AQD_LOG_LEVEL;
  assert.deepEqual(events(), ["l.info", "l.warn", "l.error"]);
  process.env.AQD_LOG_LEVEL = "debug";
  assert.deepEqual(events(), ["l.debug", "l.info", "l.warn", "l.error"]);
  process.env.AQD_LOG_LEVEL = "WARN";
  assert.deepEqual(events(), ["l.warn", "l.error"]);
  process.env.AQD_LOG_LEVEL = "error";
  assert.deepEqual(events(), ["l.error"]);
  process.env.AQD_LOG_LEVEL = "loud";
  assert.deepEqual(events(), ["l.info", "l.warn", "l.error"]);
});

test("AQD_LOG_FORMAT=pretty writes one readable line: time, level, service, event, the short trace, then key=value", () => {
  process.env.AQD_LOG_FORMAT = "pretty";
  const capture = captureLogs();
  capture.run(() =>
    withLogContext({ traceId: "3f2a9c1e0b7d4a5f", jobId: "j-1" }, () => createLogger("worker").warn("job.failed", { willRetry: true, errorName: "TimeoutError", note2: "two words" })),
  );
  assert.match(capture.lines[0]!, /^\d{2}:\d{2}:\d{2}\.\d{3} WARNING worker job\.failed \[3f2a9c1e\] jobId=j-1 willRetry=true errorName=TimeoutError note2="two words"$/);
  assert.equal(capture.records[0]!.traceId, "3f2a9c1e0b7d4a5f", "the record keeps the whole trace id");
});

test("the default logger writes as the process's service; createLogger and child loggers add their own", () => {
  const before = logService();
  try {
    setLogService("whatsapp");
    assert.equal(log.service, "whatsapp");
    assert.equal(one(() => log.info("x.y")).service, "whatsapp");
    setLogService("not a service name!");
    assert.equal(logService(), "whatsapp", "a name that is not a short word is ignored");
    const child = createLogger("app", { route: "ingress" }).child({ step: 2 });
    const record = one(() => withLogContext({ traceId: "t-1", step: 1 }, () => child.info("x.z", { extra: true })));
    assert.equal(record.service, "app");
    assert.deepEqual([record.traceId, record.route, record.step, record.extra], ["t-1", "ingress", 2, true], "bound fields come after the context's and before the call's");
  } finally {
    setLogService(before);
  }
});

test("the reserved fields cannot be overwritten and an event that is not a dotted name is replaced", () => {
  const record = one(() => log.info("job.settled", { ts: "yesterday", severity: "DEBUG", service: "evil", event: "other", ok: 1 }));
  assert.equal(record.event, "job.settled");
  assert.equal(record.severity, "INFO");
  assert.notEqual(record.ts, "yesterday");
  assert.notEqual(record.service, "evil");
  assert.equal(record.ok, 1);
  assert.equal(one(() => log.info("Could not send the mail to alice@example.com")).event, "log.invalid_event");
});

// ---------------------------------------------------------------------------------------------------------------
// Context

test("contexts nest and merge, inner over outer, and end with their function", () => {
  assert.deepEqual(currentLogContext(), {});
  assert.equal(currentTraceId(), null);
  withLogContext({ traceId: "outer", agentId: "a-1" }, () => {
    withLogContext({ jobId: "j-1", agentId: "a-2", skipped: undefined }, () => {
      assert.deepEqual(currentLogContext(), { traceId: "outer", agentId: "a-2", jobId: "j-1" });
      const record = one(() => log.info("x.y"));
      assert.deepEqual([record.traceId, record.agentId, record.jobId], ["outer", "a-2", "j-1"]);
    });
    assert.deepEqual(currentLogContext(), { traceId: "outer", agentId: "a-1" });
    // A trace id that is not the safe shape never replaces the one in force.
    withLogContext({ traceId: "has spaces; and more" }, () => assert.equal(currentTraceId(), "outer"));
  });
  assert.deepEqual(currentLogContext(), {});
});

test("withoutLogContext runs with no fields at all, timers it makes included, while a test's capture keeps its lines", async () => {
  const capture = captureLogs({ level: "debug" });
  let timerTrace: string | null | undefined;
  await capture.run(() =>
    withLogContext({ traceId: "message-trace", jobId: "job-A", kind: "mail.decide" }, async () => {
      const inside = withoutLogContext(() => {
        log.info("background.line");
        setTimeout(() => {
          timerTrace = currentTraceId();
        }, 1);
        return currentLogContext();
      });
      assert.deepEqual(inside, {});
      assert.equal(currentTraceId(), "message-trace", "the caller's context is untouched");
      await sleep(10);
    }),
  );
  assert.equal(timerTrace, null, "a timer made inside runs with no trace");
  assert.deepEqual(capture.records.map((record) => [record.event, record.traceId, record.jobId, record.kind]), [["background.line", undefined, undefined, undefined]]);
  assert.equal(withoutLogContext(() => 7), 7, "outside any context it just runs");
});

test("withLogContext returns what its function returns, sync or async, and lets its errors through", async () => {
  assert.equal(withLogContext({ traceId: "t" }, () => 42), 42);
  assert.equal(await withLogContext({ traceId: "t" }, async () => {
    await sleep(1);
    return currentTraceId();
  }), "t");
  assert.throws(() => withLogContext({}, () => {
    throw new RangeError("boom");
  }), RangeError);
});

test("concurrent async work keeps its own context across awaits, timers and promises it starts", async () => {
  const capture = captureLogs();
  const seen = await capture.run(() =>
    Promise.all(
      ["a", "b", "c"].map((name, index) =>
        withLogContext({ traceId: `trace-${name}` }, async () => {
          await sleep(5 * (3 - index));
          log.info("step.one", { name });
          const fromTimer = await new Promise<string | null>((resolve) => setTimeout(() => resolve(currentTraceId()), 3 * index));
          await withLogContext({ jobId: `job-${name}` }, async () => {
            await sleep(index);
            log.info("step.two", { name });
          });
          return fromTimer;
        }),
      ),
    ),
  );
  assert.deepEqual(seen, ["trace-a", "trace-b", "trace-c"]);
  for (const record of capture.records) assert.equal(record.traceId, `trace-${record.name}`, JSON.stringify(record));
  assert.deepEqual(capture.named("step.two").map((record) => [record.name, record.jobId]).sort(), [["a", "job-a"], ["b", "job-b"], ["c", "job-c"]]);
  assert.equal(currentTraceId(), null, "nothing leaks out");
});

test("captures are scoped to their own async work, so two concurrent captures never see each other's lines", async () => {
  const first = captureLogs();
  const second = captureLogs();
  await Promise.all([
    first.run(async () => {
      await sleep(3);
      log.info("first.event");
    }),
    second.run(async () => {
      log.info("second.event");
      await sleep(5);
      log.info("second.again");
    }),
  ]);
  assert.deepEqual(first.records.map((record) => record.event), ["first.event"]);
  assert.deepEqual(second.records.map((record) => record.event), ["second.event", "second.again"]);
});

test("outside any capture a line goes to stdout, newline-terminated", () => {
  const written: string[] = [];
  const original = process.stdout.write;
  process.stdout.write = ((chunk: string) => (written.push(String(chunk)), true)) as typeof process.stdout.write;
  try {
    log.info("stdout.event", { n: 1 });
  } finally {
    process.stdout.write = original;
  }
  assert.equal(written.length, 1);
  assert.ok(written[0]!.endsWith("}\n"));
  assert.equal(JSON.parse(written[0]!).event, "stdout.event");
});

// ---------------------------------------------------------------------------------------------------------------
// Trace ids

test("new trace ids are 32 hex characters, unique, and valid", () => {
  const ids = new Set(Array.from({ length: 200 }, () => newTraceId()));
  assert.equal(ids.size, 200);
  for (const id of ids) {
    assert.match(id, /^[0-9a-f]{32}$/);
    assert.ok(isTraceId(id));
  }
});

test("traceIdFromHeaders accepts only 1 to 64 characters of letters, digits, _ and -, from fetch Headers or a plain record", () => {
  assert.equal(TRACE_HEADER, "x-aqd-trace-id");
  assert.equal(traceIdFromHeaders(new Headers({ "X-AQD-Trace-Id": "abc_DEF-123" })), "abc_DEF-123");
  assert.equal(traceIdFromHeaders(new Headers({ [TRACE_HEADER]: "  padded  " })), "padded");
  assert.equal(traceIdFromHeaders({ "X-Aqd-Trace-Id": "from-node" }), "from-node");
  assert.equal(traceIdFromHeaders({ [TRACE_HEADER]: "a".repeat(64) }), "a".repeat(64));
  for (const bad of ["", "a".repeat(65), "has space", "semi;colon", "dots.are.not.allowed", "new\nline", "émoji", "<script>"]) {
    assert.equal(traceIdFromHeaders(new Headers({ [TRACE_HEADER]: bad.replace("\n", " ") })), null, bad);
    assert.equal(traceIdFromHeaders({ [TRACE_HEADER]: bad }), null, bad);
  }
  const twice = new Headers();
  twice.append(TRACE_HEADER, "one");
  twice.append(TRACE_HEADER, "two");
  assert.equal(traceIdFromHeaders(twice), null, "two values are joined with a comma, which is not a trace id");
  assert.equal(traceIdFromHeaders({ [TRACE_HEADER]: ["one", "two"] }), null);
  assert.equal(traceIdFromHeaders(new Headers()), null);
  assert.equal(traceIdFromHeaders(null), null);
  assert.equal(traceIdFromHeaders(undefined), null);
});

// ---------------------------------------------------------------------------------------------------------------
// Redaction

test("content and secret properties are dropped at any depth, in any letter case, inside arrays too", () => {
  const record = one(() =>
    log.info("mail.ingress.accepted", {
      eventId: "e-1",
      Subject: "Invoice 42",
      TEXT: "the body",
      mail: { text: "x", HTML: "<p>x</p>", raw: "MIME", Snippet: "s", headers: { "list-id": "x" }, from: { address: "a@b.example" }, rawSize: 812, rawSha256: "ab" },
      items: [{ excerpt: "e", ownerText: "mine", reply_text: "theirs", id: "i-1" }, { systemPrompt: "p", completion: "c", summary: "s", reminderNote: "n" }],
      attachments: [{ filename: "invoice.pdf", fileName: "x.pdf", mimeType: "application/pdf", size: 1024 }],
      Authorization: "Bearer abc",
      cookie: "sid=1",
      "Set-Cookie": "sid=2",
      password: "hunter2",
      apiKey: "k",
      "X-Api-Key": "k",
      API_KEY: "k",
      accessToken: "t",
      session_token: "t",
      clientSecret: "s",
      otp: 123456,
      code: 123456,
      verificationCode: "654321",
      enrollmentCode: "aqd-enroll-x",
      memory: "remember this",
      content: "c",
      prompt: "p",
      notes: ["n"],
    }),
  );
  assert.deepEqual(record, {
    ts: record.ts,
    severity: "INFO",
    service: record.service,
    event: "mail.ingress.accepted",
    eventId: "e-1",
    mail: { from: { address: "a…@b.example" }, rawSize: 812, rawSha256: "ab" },
    items: [{ id: "i-1" }, {}],
    attachments: [{ mimeType: "application/pdf", size: 1024 }],
  });
});

test("a count or flag under a content name is kept; counts of tokens, ids and error codes are kept", () => {
  const record = one(() =>
    log.info("retention.owner_purged", {
      pendingMemory: 3, messages: 2, summary: 0, hasSubject: true, textLength: 120, summaryId: "s-1", contentHash: "abc", messageId: "<m@x>",
      inputTokens: 1200, outputTokens: 80, totalTokens: 1280, tokens: 1280, errorCode: "23505", statusCode: 503, exitCode: 1,
    }),
  );
  assert.deepEqual(
    { ...record, ts: undefined, service: undefined },
    {
      ts: undefined, severity: "INFO", service: undefined, event: "retention.owner_purged",
      pendingMemory: 3, messages: 2, summary: 0, hasSubject: true, textLength: 120, summaryId: "s-1", contentHash: "abc", messageId: "<m…@x>",
      inputTokens: 1200, outputTokens: 80, totalTokens: 1280, tokens: 1280, errorCode: "23505", statusCode: 503, exitCode: 1,
    },
  );
});

test("the precise rules: words of a name, message as text, codes, and the mail-content keys shared with audit details", () => {
  assert.deepEqual(keyWords("X-Api-Key"), ["x", "api", "key"]);
  assert.deepEqual(keyWords("APIKey"), ["api", "key"]);
  assert.deepEqual(keyWords("owner_text"), ["owner", "text"]);
  assert.deepEqual(keyWords("rawSha256"), ["raw", "sha256"]);
  // `message` is content whenever it is text, however short (an id goes under messageId); a count is kept.
  assert.ok(isRedactedEntry("message", "abc"));
  assert.ok(isRedactedEntry("errorMessage", "connection reset"));
  assert.ok(isRedactedEntry("message", { text: "x" }));
  assert.ok(!isRedactedEntry("message", 3));
  assert.ok(!isRedactedEntry("messageId", "abc"));
  // A code is a secret unless it says it is an error or status code; whatever its value.
  assert.ok(isRedactedEntry("code", "ECONNRESET"));
  assert.ok(isRedactedEntry("otpCode", 1234));
  assert.ok(!isRedactedEntry("errorCode", "ECONNRESET"));
  assert.ok(!isRedactedEntry("reasonCode", "stale"));
  // Secrets whatever their value, even a number.
  assert.ok(isRedactedEntry("password", 1234));
  assert.ok(isRedactedEntry("refreshToken", null));
  assert.ok(!isRedactedEntry("tokens", 12));
  // The audit details drop exactly the mail-content keys, and so does the log, in any case.
  assert.deepEqual([...MAIL_CONTENT_KEYS].sort(), ["body", "excerpt", "raw", "text"]);
  for (const key of MAIL_CONTENT_KEYS) {
    assert.deepEqual(auditRedact({ [key.toUpperCase()]: "x", keep: 1 }), { keep: 1 }, key);
    assert.ok(isRedactedEntry(key.toUpperCase(), "x"), key);
  }
});

test("email addresses, phone numbers, URL credentials, bearer tokens and secret query parameters are masked in every string", () => {
  const record = one(() =>
    withLogContext({ actor: "owner:h@aqd.law" }, () =>
      log.info("x.y", {
        from: "Harsh <harsh.sharma@aqd.law>",
        phones: ["+91 98765 43321", "+971501234567", "+1 (202) 555-0100"],
        nested: { deep: [{ who: "billing@feed1.vendor.example.com via sender:billing@feed1.vendor.example.com" }] },
        jid: "971501234567@s.whatsapp.net",
        db: "postgresql://postgres:aqd@127.0.0.1:55432/aqd_platform",
        auth: "Bearer abcdefghijklmnop",
        link: "https://x.example/cb?state=1&token=secret-value&code=987654",
        "bob@example.com": "a key that is an address",
        count: "+12",
      }),
    ),
  );
  assert.equal(record.actor, "owner:h…@aqd.law", "context fields are masked too");
  assert.equal(record.from, "Harsh <h…@aqd.law>");
  assert.deepEqual(record.phones, ["+91…3321", "+97…4567", "+12…0100"]);
  assert.deepEqual(record.nested, { deep: [{ who: "b…@feed1.vendor.example.com via sender:b…@feed1.vendor.example.com" }] });
  assert.equal(record.jid, "9…@s.whatsapp.net");
  assert.equal(record.db, "postgresql://…@127.0.0.1:55432/aqd_platform");
  assert.equal(record.auth, "Bearer …");
  assert.equal(record.link, "https://x.example/cb?state=1&token=…&code=…");
  assert.equal(record["b…@example.com"], "a key that is an address");
  assert.equal(record.count, "+12", "a short number is not a phone");
  assert.equal(maskContacts(maskContacts("a@b.example +971501234567")), maskContacts("a@b.example +971501234567"), "masking twice changes nothing");
});

test("strings are cut to 300 characters, and an address cut by the limit is still masked", () => {
  // The address starts at character 296: it is masked before the string is cut, so no part of it survives the cut.
  const record = one(() => log.info("x.y", { long: "x".repeat(1000), edge: `${"y ".repeat(148)}alice@example.com` }));
  assert.equal(record.long, `${"x".repeat(300)}…`);
  assert.equal((record.edge as string).length, 301);
  assert.ok(!(record.edge as string).includes("alice") && !(record.edge as string).includes("lice@"), record.edge as string);
});

test("errors become { name, code, message } with the message kept only when it is one short masked line, quotes that are not identifiers elided", () => {
  const pg = Object.assign(new Error('duplicate key value violates unique constraint "jobs_kind_ref_id_key"'), { code: "23505", detail: "Key (ref_id)=(secret) exists." });
  const vali = Object.assign(new Error('Invalid type: Expected number but received "Dear Sam, the invoice is attached"'), { name: "ValiError" });
  const long = new Error(`Failed: ${"z".repeat(300)}`);
  const multi = new Error("first line\nsecond line with mail text");
  const withAddress = Object.assign(new Error("Could not deliver to sam@client.example"), { code: "EENVELOPE" });
  const weird = Object.assign(new Error("x"), { name: "Not a name!", code: { nested: true } });
  const record = one(() => log.error("job.error", { error: pg, errors: [vali, long, multi, withAddress, weird], thrown: "a string thrown" }));
  assert.deepEqual(record.error, { name: "Error", code: "23505", message: 'duplicate key value violates unique constraint "jobs_kind_ref_id_key"' });
  assert.deepEqual(record.errors, [
    { name: "ValiError", message: 'Invalid type: Expected number but received "…"' },
    { name: "Error" },
    { name: "Error" },
    { name: "Error", code: "EENVELOPE", message: "Could not deliver to s…@client.example" },
    { name: "Error", message: "x" },
  ]);
  assert.equal(record.thrown, "a string thrown");
  assert.deepEqual(serializeError(new TypeError("Cannot read properties of undefined (reading 'id')")), { name: "TypeError", message: 'Cannot read properties of undefined (reading "…")' });
});

test("a message keeps nothing it quotes but one SQL identifier: not the middle of a value with quotes in it, a code, a one-word password or a name", () => {
  const message = (error: Error) => serializeError(error).message;
  // A value that itself contains quotes: pairing left to right would leave its middle outside every pair.
  assert.equal(message(new Error('invalid input syntax for type uuid: "my "salary is 90k" here"')), 'invalid input syntax for type uuid: "…"');
  const vali = Object.assign(new Error('Invalid type: Expected ("a" | "b") but received "Call "Dr Patel" re biopsy"'), { name: "ValiError" });
  assert.equal(message(vali), 'Invalid type: Expected ("…"');
  let parseError: Error | undefined;
  try {
    JSON.parse('Dear "Sam", the merger is off');
  } catch (error) {
    parseError = error as Error;
  }
  for (const leak of ["Sam", "Dear", "merger"]) assert.ok(!(message(parseError!) ?? "").includes(leak), message(parseError!));
  // A short single token is not a name just because it is short: a six-digit code, a one-word password.
  assert.equal(message(new Error('invalid input syntax for type integer: "483920"')), 'invalid input syntax for type integer: "…"');
  assert.equal(message(new Error("bad value 'hunter2'")), 'bad value "…"');
  assert.equal(message(new Error('relation "Patel" does not exist')), 'relation "…" does not exist');
  // What stays: one quoted SQL identifier, which is what a database error names.
  assert.equal(message(new Error('column "trace_id" does not exist')), 'column "trace_id" does not exist');
  assert.equal(message(new Error('relation "public.jobs" does not exist')), 'relation "public.jobs" does not exist');
  assert.equal(message(new Error("no quotes here at all")), "no quotes here at all");
  assert.equal(message(new Error("it can't connect")), "it can't connect", "a lone apostrophe quotes nothing");
});

test("configErrorFields names the variable a configuration error is about and whether it was unset or invalid, never the message or the value", () => {
  assert.deepEqual(configErrorFields(new Error("AQD_PLATFORM_DATABASE_URL is not set; the platform worker needs its PostgreSQL database.")), { errorName: "Error", variable: "AQD_PLATFORM_DATABASE_URL", problem: "not_set" });
  const config = Object.assign(new Error("AQD_MEMORY_REVIEW must be 1 or 0."), { name: "ConfigError" });
  assert.deepEqual(configErrorFields(config), { errorName: "ConfigError", variable: "AQD_MEMORY_REVIEW", problem: "invalid" });
  // Anything else is its class and code alone, whatever its message says.
  const database = Object.assign(new Error('invalid input syntax for type integer: "483920" near SECRET_VALUE is not set'), { code: "22P02" });
  assert.deepEqual(configErrorFields(database), { errorName: "Error", errorCode: "22P02" });
  assert.deepEqual(configErrorFields("a string"), { errorName: "Error" });
  assert.deepEqual(configErrorFields(null), { errorName: "Error" });
});

test("cycles, BigInts, Dates, Buffers and typed arrays, Maps and Sets, URLs, depth and size are all printable", () => {
  const cyclic: Record<string, unknown> = { id: "c-1" };
  cyclic.self = cyclic;
  const shared = { id: "s" };
  const deep = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } };
  const record = one(() =>
    log.info("x.y", {
      cyclic,
      twice: [shared, shared],
      big: BigInt("12345678901234567890"),
      at: new Date("2026-12-06T10:00:00.000Z"),
      invalidDate: new Date("nope"),
      buffer: Buffer.from("raw mime bytes"),
      typed: new Uint8Array(7),
      arrayBuffer: new ArrayBuffer(3),
      map: new Map<string, unknown>([["k", 1], ["body", "dropped"]]),
      set: new Set(["a", "b"]),
      url: new URL("https://user:pass@example.com/path?token=x#frag"),
      deep,
      many: Array.from({ length: 60 }, (_, index) => index),
      nan: Number.NaN,
      fn: () => 1,
      sym: Symbol("s"),
      undef: undefined,
    }),
  );
  assert.deepEqual(record.cyclic, { id: "c-1", self: "[circular]" });
  assert.deepEqual(record.twice, [{ id: "s" }, { id: "s" }], "a shared object that is not a cycle prints twice");
  assert.equal(record.big, "12345678901234567890");
  assert.equal(record.at, "2026-12-06T10:00:00.000Z");
  assert.equal(record.invalidDate, null);
  assert.deepEqual(record.buffer, { bytes: 14 });
  assert.deepEqual(record.typed, { bytes: 7 });
  assert.deepEqual(record.arrayBuffer, { bytes: 3 });
  assert.deepEqual(record.map, { k: 1 });
  assert.deepEqual(record.set, ["a", "b"]);
  assert.equal(record.url, "https://example.com/path");
  assert.deepEqual(record.deep, { a: { b: { c: { d: { e: "[depth]" } } } } });
  assert.equal((record.many as unknown[]).length, 51);
  assert.equal((record.many as unknown[])[50], "[+10 more]");
  assert.equal(record.nan, "NaN");
  assert.ok(!("fn" in record) && !("sym" in record) && !("undef" in record));
  assert.deepEqual(redactForLog({ text: "x", ok: [1, { password: "p" }] }), { ok: [1, {}] });
});

// ---------------------------------------------------------------------------------------------------------------
// Never throws

test("logging never throws: hostile getters, proxies, toJSON, odd arguments, and a sink that throws", () => {
  const hostile = {
    id: "h-1",
    get boom(): string {
      throw new Error("getter");
    },
  };
  const proxy = new Proxy({}, { ownKeys: () => { throw new Error("ownKeys"); } });
  const badJson = { toJSON: () => { throw new Error("toJSON"); } };
  const capture = captureLogs();
  capture.run(() => {
    assert.doesNotThrow(() => log.info("x.hostile", { hostile, proxy, badJson }));
    assert.doesNotThrow(() => log.info("x.args", "a string instead of fields" as never));
    assert.doesNotThrow(() => log.info(undefined as never, null as never));
    assert.doesNotThrow(() => log.info("x.proxy", proxy as never));
    assert.doesNotThrow(() => withLogContext(null as never, () => log.info("x.nullcontext")));
    assert.doesNotThrow(() => withLogContext({ big: BigInt(1), traceId: 5 as never }, () => log.info("x.bigcontext")));
  });
  const [first, args, odd, viaProxy, nullContext, bigContext] = capture.records;
  assert.deepEqual([first!.hostile, first!.proxy, first!.badJson], [{ id: "h-1", boom: "[unreadable]" }, "[unreadable]", "[unreadable]"]);
  assert.equal(args!.event, "x.args");
  assert.equal(odd!.event, "log.invalid_event");
  assert.equal(viaProxy!.event, "x.proxy");
  assert.equal(nullContext!.event, "x.nullcontext");
  assert.equal(bigContext!.big, "1");
  assert.ok(!("traceId" in bigContext!));

  // A sink that throws, or a stdout that does, is ignored.
  const original = process.stdout.write;
  process.stdout.write = (() => {
    throw new Error("EPIPE");
  }) as typeof process.stdout.write;
  try {
    assert.doesNotThrow(() => log.error("x.closed_stdout"));
  } finally {
    process.stdout.write = original;
  }
});
