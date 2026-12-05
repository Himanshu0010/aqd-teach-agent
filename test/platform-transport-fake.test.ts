import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256Hex } from "../lib/platform/digest";
import { FakeTransport } from "../lib/platform/transport/fake";
import { describeError, describeRequestFailure, parseJson, type MailMessage } from "../lib/platform/transport/types";

const message = (overrides: Partial<MailMessage> = {}): MailMessage => ({
  effectKey: sha256Hex("effect"),
  from: "agent@agents.example.com",
  to: "finance@example.com",
  subject: "Fwd: Invoice 42",
  text: "Please find the invoice.",
  ...overrides,
});

const signal = () => new AbortController().signal;

test("FakeTransport accepts by default and records the call", async () => {
  const transport = new FakeTransport();
  assert.equal(transport.kind, "fake");
  const outcome = await transport.send(message(), signal());
  assert.deepEqual(outcome, { status: "accepted", providerMessageId: "fake-1" });
  assert.equal(transport.calls.length, 1);
  assert.deepEqual(transport.calls[0]!.message, message());
  assert.deepEqual(transport.accepted, [message()]);
  const second = await transport.send(message({ to: "audit@example.com" }), signal());
  assert.deepEqual(second, { status: "accepted", providerMessageId: "fake-2" });
});

test("FakeTransport records a copy of the message, so later changes to the caller's object do not alter the record", async () => {
  const transport = new FakeTransport();
  const sent = message();
  await transport.send(sent, signal());
  sent.subject = "changed";
  assert.equal(transport.calls[0]!.message.subject, "Fwd: Invoice 42");
});

test("FakeTransport plays scripted outcomes in order, then the default", async () => {
  const transport = new FakeTransport().script(
    { kind: "reject", permanent: true, error: "bad address" },
    { kind: "reject", permanent: false },
    { kind: "unknown", error: "lost reply" },
    { kind: "accept", providerMessageId: null },
    { kind: "reject", permanent: true, acceptedByProvider: true, error: "bounced" },
  );
  assert.deepEqual(await transport.send(message(), signal()), { status: "rejected", permanent: true, error: "bad address" });
  assert.deepEqual(await transport.send(message(), signal()), { status: "rejected", permanent: false, error: "rejected by the fake transport" });
  assert.deepEqual(await transport.send(message(), signal()), { status: "unknown", error: "lost reply" });
  assert.deepEqual(await transport.send(message(), signal()), { status: "accepted", providerMessageId: null });
  assert.deepEqual(await transport.send(message(), signal()), { status: "rejected", permanent: true, acceptedByProvider: true, error: "bounced" });
  assert.deepEqual(await transport.send(message(), signal()), { status: "accepted", providerMessageId: "fake-1" });
  assert.equal(transport.calls.length, 6);
  assert.equal(transport.accepted.length, 2, "only accepted sends count as delivered");
});

test("FakeTransport setDefault changes what happens once the script runs out", async () => {
  const transport = new FakeTransport().setDefault({ kind: "unknown" });
  assert.deepEqual(await transport.send(message(), signal()), { status: "unknown", error: "outcome unknown in the fake transport" });
  assert.deepEqual(transport.accepted, []);
});

test("FakeTransport throw behavior rejects the call and records the error", async () => {
  const boom = new Error("socket hang up");
  const transport = new FakeTransport().script({ kind: "throw", error: boom }, { kind: "throw" });
  await assert.rejects(transport.send(message(), signal()), (error) => error === boom);
  await assert.rejects(transport.send(message(), signal()), /the fake transport threw/);
  assert.equal(transport.calls.length, 2);
  assert.equal(transport.calls[0]!.thrown, boom);
  assert.equal(transport.calls[0]!.outcome, undefined);
});

test("FakeTransport delay waits, then plays the next behavior, and the call is recorded while in flight", async () => {
  const transport = new FakeTransport().script({ kind: "delay", ms: 40, then: { kind: "reject", permanent: false, error: "later" } }, { kind: "delay", ms: 10 });
  const started = Date.now();
  const pending = transport.send(message(), signal());
  assert.equal(transport.calls.length, 1, "recorded as soon as the call starts");
  assert.equal(transport.calls[0]!.outcome, undefined);
  assert.deepEqual(await pending, { status: "rejected", permanent: false, error: "later" });
  assert.ok(Date.now() - started >= 30);
  assert.deepEqual(await transport.send(message(), signal()), { status: "accepted", providerMessageId: "fake-1" });
});

test("FakeTransport delay reports unknown when the caller's signal aborts first", async () => {
  const transport = new FakeTransport().script({ kind: "delay", ms: 5_000 });
  const controller = new AbortController();
  const pending = transport.send(message(), controller.signal);
  controller.abort();
  assert.deepEqual(await pending, { status: "unknown", error: "the send was aborted while waiting" });

  const already = new AbortController();
  already.abort();
  transport.script({ kind: "delay", ms: 5_000 });
  assert.equal((await transport.send(message(), already.signal)).status, "unknown");
});

test("describeError gives one short line and never throws on odd values", () => {
  assert.equal(describeError(new TypeError("fetch failed")), "TypeError: fetch failed");
  assert.equal(describeError("plain\ntext   here"), "plain text here");
  assert.equal(describeError(42), "42");
  assert.equal(describeError(""), "Unknown error");
  assert.equal(describeError(new Error("x".repeat(1000))).length, 300);
});

test("describeRequestFailure names the timeout, the caller's abort, or the network", () => {
  const live = new AbortController().signal;
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(describeRequestFailure(new Error("x"), aborted.signal, live), "the request timed out");
  assert.equal(describeRequestFailure(new Error("x"), live, aborted.signal), "the request was aborted by the caller");
  assert.equal(describeRequestFailure(new TypeError("fetch failed"), live, live), "network error: TypeError: fetch failed");
});

test("parseJson returns undefined for text that is not JSON", () => {
  assert.deepEqual(parseJson('{"a":1}'), { a: 1 });
  assert.equal(parseJson("<html>"), undefined);
  assert.equal(parseJson(""), undefined);
});
