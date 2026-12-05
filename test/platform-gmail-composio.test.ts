import assert from "node:assert/strict";
import { test } from "node:test";
import {
  COMPOSIO_MCP_URL,
  ComposioConnectClient,
  ComposioError,
  GMAIL_TOOL_ALLOWLIST,
  isGmailToolSlug,
} from "../lib/platform/sources/composio-connect";
import { ComposioGmailSource, GmailAccessError, GmailMessageNotFoundError, parseGmailMessage } from "../lib/platform/sources/gmail";
import { composioServer, executed, jsonResponse, sseResponse, TEST_KEY, toolCalls, toolResult } from "./fixtures/research-composio";

const client = (server: ReturnType<typeof composioServer>, options: ConstructorParameters<typeof ComposioConnectClient>[0] = {}) =>
  new ComposioConnectClient({ apiKey: TEST_KEY, fetch: server.fetch, ...options });

const rejection = async (promise: Promise<unknown>): Promise<ComposioError> => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ComposioError, `expected a ComposioError, got ${String(error)}`);
    return error;
  }
  throw new assert.AssertionError({ message: "expected the call to reject" });
};

// ---------------------------------------------------------------------------------------------------------------
// The handshake and a tool call

test("the client initializes, acknowledges, and then calls the tool with the session and key headers", async () => {
  const server = composioServer({ execute: (slug) => executed(slug, { emailAddress: "owner@example.com", messagesTotal: 12 }) });
  const result = await client(server).executeGmail("GMAIL_GET_PROFILE", {});
  assert.deepEqual(result, { emailAddress: "owner@example.com", messagesTotal: 12 }, "the tool's own data is returned");

  assert.deepEqual(server.requests.map((request) => request.body!.method), ["initialize", "notifications/initialized", "tools/call"]);
  for (const request of server.requests) {
    assert.equal(request.url, COMPOSIO_MCP_URL);
    assert.equal(request.method, "POST");
    assert.equal(request.headers["x-consumer-api-key"], TEST_KEY);
    assert.match(request.headers.accept!, /application\/json/);
    assert.match(request.headers.accept!, /text\/event-stream/);
  }
  const [initialize, initialized, call] = server.requests;
  assert.equal(initialize!.headers["mcp-session-id"], undefined, "the first request has no session yet");
  assert.equal(initialize!.headers["mcp-protocol-version"], undefined);
  assert.equal(initialized!.headers["mcp-session-id"], "sess-1");
  assert.equal(call!.headers["mcp-session-id"], "sess-1");
  assert.equal(call!.headers["mcp-protocol-version"], "2025-03-26");
  assert.equal(initialize!.body!.id, 1);
  assert.equal(initialized!.body!.id, undefined, "a notification has no id");
});

test("executeGmail runs the tool through COMPOSIO_MULTI_EXECUTE_TOOL without syncing to the workbench", async () => {
  const server = composioServer({ execute: (slug) => executed(slug, { messages: [] }) });
  await client(server).executeGmail("GMAIL_FETCH_EMAILS", { query: "label:inbox", max_results: 5, ids_only: true });
  const [call] = toolCalls(server.requests);
  assert.equal(call!.name, "COMPOSIO_MULTI_EXECUTE_TOOL");
  assert.deepEqual(call!.args, {
    tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "label:inbox", max_results: 5, ids_only: true } }],
    sync_response_to_workbench: false,
  });
});

test("the session is opened once, shared by concurrent calls, and reused", async () => {
  const server = composioServer({ execute: (slug, args) => executed(slug, { echo: args }) });
  const gmail = client(server);
  const results = await Promise.all([1, 2, 3].map((n) => gmail.executeGmail("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", { message_id: `m${n}` })));
  assert.deepEqual(results.map((result) => (result.echo as { message_id: string }).message_id), ["m1", "m2", "m3"]);
  await gmail.executeGmail("GMAIL_GET_PROFILE", {});
  assert.equal(server.requests.filter((request) => request.body!.method === "initialize").length, 1);
  assert.equal(server.requests.filter((request) => request.body!.method === "tools/call").length, 4);

  gmail.close();
  await gmail.executeGmail("GMAIL_GET_PROFILE", {});
  assert.equal(server.requests.filter((request) => request.body!.method === "initialize").length, 2, "close() starts a fresh session");
});

test("a server without session ids works, and a plain JSON body is read like an event stream", async () => {
  const server = composioServer({ mode: "json", session: false, execute: (slug) => executed(slug, { ok: true }) });
  assert.deepEqual(await client(server).executeGmail("GMAIL_GET_PROFILE", {}), { ok: true });
  assert.ok(server.requests.every((request) => request.headers["mcp-session-id"] === undefined));
});

test("event streams are read across chunk boundaries, with comments, pings, CRLF, and unrelated messages ahead of the answer", async () => {
  const answer = { jsonrpc: "2.0", id: 2, result: toolResult(executed("GMAIL_GET_PROFILE", { emailAddress: "owner@example.com" })) };
  const frames = [
    ": keep-alive\r\n\r\n",
    "event: ping\r\ndata: {}\r\n\r\n",
    `event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: {} })}\r\n\r\n`,
    `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 99, result: {} })}\n\n`,
    `event: message\n`,
    `data: ${JSON.stringify(answer).slice(0, 40)}`,
    `${JSON.stringify(answer).slice(40)}\n\n`,
  ];
  let calls = 0;
  const server = composioServer({
    override: (request) => {
      if (request.body?.method !== "tools/call") return undefined;
      calls++;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
          controller.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  assert.deepEqual(await client(server).executeGmail("GMAIL_GET_PROFILE", {}), { emailAddress: "owner@example.com" });
  assert.equal(calls, 1);
});

test("a data line without an event name is a message, several data lines join, and an event that ends the stream is still read", async () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 2, result: toolResult(executed("GMAIL_GET_PROFILE", { emailAddress: "owner@example.com" })) });
  const half = body.indexOf(",", 20) + 1;
  const server = composioServer({
    override: (request) =>
      request.body?.method === "tools/call" ? sseResponse(`data: ${body.slice(0, half)}\ndata: ${body.slice(half)}`) : undefined,
  });
  assert.deepEqual(await client(server).executeGmail("GMAIL_GET_PROFILE", {}), { emailAddress: "owner@example.com" });
});

// ---------------------------------------------------------------------------------------------------------------
// Payload shapes

test("results are found under data_preview and a bare data payload is returned as it is", async () => {
  const preview = composioServer({ execute: (slug) => executed(slug, { from: "preview" }, "data_preview") });
  assert.deepEqual(await client(preview).executeGmail("GMAIL_GET_PROFILE", {}), { from: "preview" });

  const bare = composioServer({ execute: (slug) => ({ successful: true, data: { results: [{ tool_slug: slug, response: { messages: [{ id: "a" }] } }] } }) });
  assert.deepEqual(await client(bare).executeGmail("GMAIL_FETCH_EMAILS", {}), { messages: [{ id: "a" }] }, "a response without the tool wrapper is returned as is");

  const topLevel = composioServer({ execute: (slug) => ({ results: [{ tool_slug: slug, response: { data: { ok: 1 }, successful: true } }] }) });
  assert.deepEqual(await client(topLevel).executeGmail("GMAIL_GET_PROFILE", {}), { ok: 1 });

  const structured = composioServer({ execute: (slug) => ({ content: [], structuredContent: executed(slug, { via: "structured" }) }) });
  assert.deepEqual(await client(structured).executeGmail("GMAIL_GET_PROFILE", {}), { via: "structured" });
});

test("the result for the requested slug is chosen when several come back", async () => {
  const server = composioServer({
    execute: () => ({
      successful: true,
      data: { results: [{ tool_slug: "GMAIL_GET_PROFILE", response: { data: { n: "other" }, successful: true } }, { tool_slug: "GMAIL_FETCH_EMAILS", response: { data: { n: "wanted" }, successful: true } }] },
    }),
  });
  assert.deepEqual(await client(server).executeGmail("GMAIL_FETCH_EMAILS", {}), { n: "wanted" });
});

test("a missing Gmail connection is reported as no_connection, however Composio words it", async () => {
  const perResult = composioServer({
    execute: (slug) => ({ successful: false, data: { results: [{ tool_slug: slug, error: "No active connection found for toolkit(s) gmail", response: null }] } }),
  });
  const first = await rejection(client(perResult).executeGmail("GMAIL_GET_PROFILE", {}));
  assert.equal(first.code, "no_connection");
  assert.equal(first.retryable, false);
  assert.match(first.message, /No active connection found for toolkit/);

  const asToolError = composioServer({ execute: () => toolResult({ error: "No active connection found for toolkit(s) gmail" }, true) });
  assert.equal((await rejection(client(asToolError).executeGmail("GMAIL_GET_PROFILE", {}))).code, "no_connection");

  const nested = composioServer({ execute: (slug) => ({ successful: true, data: { results: [{ tool_slug: slug, response: { successful: false, error: { message: "Connected account not found" } } }] } }) });
  assert.equal((await rejection(client(nested).executeGmail("GMAIL_GET_PROFILE", {}))).code, "no_connection");
});

test("other tool failures and malformed payloads are tool and protocol errors", async () => {
  const failing = composioServer({ execute: (slug) => ({ successful: true, data: { results: [{ tool_slug: slug, response: { successful: false, error: "Quota exceeded" } }] } }) });
  const tool = await rejection(client(failing).executeGmail("GMAIL_FETCH_EMAILS", {}));
  assert.deepEqual([tool.code, tool.message], ["tool", "Quota exceeded"]);

  const noResults = composioServer({ execute: () => ({ successful: true, data: {} }) });
  assert.equal((await rejection(client(noResults).executeGmail("GMAIL_FETCH_EMAILS", {}))).code, "protocol");

  const notJson = composioServer({ execute: () => ({ content: [{ type: "text", text: "plain words" }] }) });
  assert.equal((await rejection(client(notJson).executeGmail("GMAIL_FETCH_EMAILS", {}))).code, "protocol");

  const notObject = composioServer({ execute: (slug) => ({ successful: true, data: { results: [{ tool_slug: slug, response: "text" }] } }) });
  assert.equal((await rejection(client(notObject).executeGmail("GMAIL_FETCH_EMAILS", {}))).code, "protocol");

  const rpcError = composioServer({
    override: (request) => (request.body?.method === "tools/call" ? jsonResponse({ jsonrpc: "2.0", id: request.body.id, error: { code: -32602, message: "Invalid params" } }) : undefined),
  });
  const rpc = await rejection(client(rpcError).executeGmail("GMAIL_FETCH_EMAILS", {}));
  assert.deepEqual([rpc.code, rpc.message], ["protocol", "Composio returned an error: Invalid params"]);
});

// ---------------------------------------------------------------------------------------------------------------
// The allowlist

test("only the four read-only Gmail tools can be executed, and a refusal makes no request", async () => {
  assert.deepEqual([...GMAIL_TOOL_ALLOWLIST], ["GMAIL_GET_PROFILE", "GMAIL_FETCH_EMAILS", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "GMAIL_FETCH_MESSAGE_BY_THREAD_ID"]);
  const server = composioServer();
  const gmail = client(server);
  for (const slug of [
    "COMPOSIO_PROXY_EXECUTE", "COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_REMOTE_BASH_TOOL", "COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MULTI_EXECUTE_TOOL",
    "GMAIL_SEND_EMAIL", "GMAIL_DELETE_MESSAGE", "GMAIL_CREATE_EMAIL_DRAFT", "gmail_get_profile", "", " GMAIL_GET_PROFILE",
  ]) {
    const error = await rejection(gmail.executeGmail(slug as never, {}));
    assert.equal(error.code, "not_allowed", slug);
    assert.equal(isGmailToolSlug(slug), false);
  }
  assert.equal(server.requests.length, 0, "nothing reached the network");
  for (const slug of GMAIL_TOOL_ALLOWLIST) assert.ok(isGmailToolSlug(slug));
});

test("the client exposes no way to call arbitrary tools", () => {
  const methods = Object.getOwnPropertyNames(ComposioConnectClient.prototype).filter((name) => name !== "constructor").sort();
  assert.deepEqual(methods, ["close", "executeGmail", "startGmailConnection"]);
});

// ---------------------------------------------------------------------------------------------------------------
// Connecting an account

test("startGmailConnection asks COMPOSIO_MANAGE_CONNECTIONS for gmail and returns the https link", async () => {
  const server = composioServer({ other: () => ({ successful: true, data: { results: { gmail: { status: "initiated", redirect_url: "https://connect.composio.dev/link/lk_abc123" } } } }) });
  assert.deepEqual(await client(server).startGmailConnection(), { redirectUrl: "https://connect.composio.dev/link/lk_abc123" });
  const [call] = toolCalls(server.requests);
  assert.equal(call!.name, "COMPOSIO_MANAGE_CONNECTIONS");
  assert.deepEqual(call!.args, { toolkits: ["gmail"] });
});

test("startGmailConnection finds the link wherever it nests, ignores non-https links, and returns null without one", async () => {
  const nested = composioServer({ other: () => ({ successful: true, data: { connections: [{ toolkit: "gmail", connectLink: "https://connect.composio.dev/link/x" }] } }) });
  assert.equal((await client(nested).startGmailConnection()).redirectUrl, "https://connect.composio.dev/link/x");
  const insecure = composioServer({ other: () => ({ successful: true, data: { redirect_url: "http://evil.example.net/x", url: "javascript:alert(1)" } }) });
  assert.equal((await client(insecure).startGmailConnection()).redirectUrl, null);
  const none = composioServer({ other: () => ({ successful: true, data: { results: { gmail: { status: "ACTIVE" } } } }) });
  assert.deepEqual(await client(none).startGmailConnection(), { redirectUrl: null });
  const failed = composioServer({ other: () => ({ successful: false, error: "Toolkit unavailable" }) });
  assert.equal((await rejection(client(failed).startGmailConnection())).code, "tool");
});

// ---------------------------------------------------------------------------------------------------------------
// Failures, timeouts, and the key

test("HTTP failures are errors that never contain the API key, even when the server echoes it", async () => {
  const echoing = composioServer({ override: () => new Response(JSON.stringify({ error: `Invalid key ${TEST_KEY} for consumer ck_other_abcdefgh12345` }), { status: 401 }) });
  const error = await rejection(client(echoing).executeGmail("GMAIL_GET_PROFILE", {}));
  assert.equal(error.code, "http");
  assert.equal(error.status, 401);
  assert.equal(error.retryable, false);
  assert.ok(!error.message.includes(TEST_KEY) && !error.message.includes("ck_other"), error.message);
  assert.match(error.message, /\[redacted\]/);
  assert.ok(!JSON.stringify(error, Object.getOwnPropertyNames(error)).includes(TEST_KEY));

  const down = composioServer({ override: () => new Response("upstream down", { status: 503 }) });
  const unavailable = await rejection(client(down).executeGmail("GMAIL_GET_PROFILE", {}));
  assert.deepEqual([unavailable.code, unavailable.status, unavailable.retryable], ["http", 503, true]);
  const limited = await rejection(client(composioServer({ override: () => new Response("slow down", { status: 429 }) })).executeGmail("GMAIL_GET_PROFILE", {}));
  assert.equal(limited.retryable, true);
});

test("network failures are retryable errors that do not carry the key", async () => {
  const gmail = new ComposioConnectClient({
    apiKey: TEST_KEY,
    fetch: async () => {
      throw new TypeError("fetch failed", { cause: new Error(`connect ECONNREFUSED while sending ${TEST_KEY}`) });
    },
  });
  const error = await rejection(gmail.executeGmail("GMAIL_GET_PROFILE", {}));
  assert.equal(error.code, "network");
  assert.equal(error.retryable, true);
  assert.ok(!error.message.includes(TEST_KEY));
});

test("a request that never answers times out", async () => {
  const hanging: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    });
  const gmail = new ComposioConnectClient({ apiKey: TEST_KEY, fetch: hanging, timeoutMs: 20, toolTimeoutMs: 20 });
  const started = Date.now();
  const error = await rejection(gmail.executeGmail("GMAIL_GET_PROFILE", {}));
  assert.equal(error.code, "timeout");
  assert.equal(error.retryable, true);
  assert.ok(Date.now() - started < 2000);
  // A failed start is not cached: a working server is reached on the next call.
  const server = composioServer({ execute: (slug) => executed(slug, { ok: true }) });
  const again = new ComposioConnectClient({ apiKey: TEST_KEY, fetch: async (input, init) => (calls++ === 0 ? hanging(input, init) : server.fetch(input, init)), timeoutMs: 20 });
  let calls = 0;
  await rejection(again.executeGmail("GMAIL_GET_PROFILE", {}));
  assert.deepEqual(await again.executeGmail("GMAIL_GET_PROFILE", {}), { ok: true });
});

test("a session the server dropped is replaced once", async () => {
  let dropped = false;
  const server = composioServer({
    execute: (slug) => executed(slug, { ok: true }),
    override: (request) => {
      if (request.body?.method === "tools/call" && request.headers["mcp-session-id"] === "sess-1" && !dropped) {
        dropped = true;
        return new Response("session not found", { status: 404 });
      }
      return undefined;
    },
  });
  assert.deepEqual(await client(server).executeGmail("GMAIL_GET_PROFILE", {}), { ok: true });
  assert.equal(server.requests.filter((request) => request.body?.method === "initialize").length, 2);
  assert.equal(server.requests.at(-1)!.headers["mcp-session-id"], "sess-2");
});

test("without an API key a call fails before any request, and the key is read when the call is made", async () => {
  const saved = { primary: process.env.COMPOSIO_API_KEY, alias: process.env.COMPOSION_API_KEY };
  delete process.env.COMPOSIO_API_KEY;
  delete process.env.COMPOSION_API_KEY;
  try {
    const server = composioServer({ execute: (slug) => executed(slug, { ok: true }) });
    const gmail = new ComposioConnectClient({ fetch: server.fetch });
    const error = await rejection(gmail.executeGmail("GMAIL_GET_PROFILE", {}));
    assert.deepEqual([error.code, error.message], ["config", "COMPOSIO_API_KEY is not set."]);
    assert.equal(server.requests.length, 0);

    process.env.COMPOSION_API_KEY = TEST_KEY;
    assert.deepEqual(await gmail.executeGmail("GMAIL_GET_PROFILE", {}), { ok: true });
    assert.equal(server.requests[0]!.headers["x-consumer-api-key"], TEST_KEY, "the alias is accepted");
  } finally {
    for (const [name, value] of [["COMPOSIO_API_KEY", saved.primary], ["COMPOSION_API_KEY", saved.alias]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("the endpoint must be https", () => {
  assert.throws(() => new ComposioConnectClient({ apiKey: TEST_KEY, endpoint: "http://connect.composio.dev/mcp" }), /https/);
});

// ---------------------------------------------------------------------------------------------------------------
// ComposioGmailSource

type Call = { slug: string; args: Record<string, unknown> };
function scripted(respond: (call: Call) => Record<string, unknown> | Error) {
  const calls: Call[] = [];
  return {
    calls,
    executeGmail: async (slug: Call["slug"], args: Call["args"]) => {
      calls.push({ slug, args });
      const result = respond({ slug, args });
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

test("ComposioGmailSource.profile reads the mailbox address", async () => {
  const tools = scripted(() => ({ emailAddress: "Owner@Example.com", messagesTotal: 4 }));
  assert.deepEqual(await new ComposioGmailSource(tools as never).profile(), { emailAddress: "owner@example.com" });
  assert.equal(tools.calls[0]!.slug, "GMAIL_GET_PROFILE");
  await assert.rejects(new ComposioGmailSource(scripted(() => ({ nothing: true })) as never).profile(), GmailAccessError);
});

test("listMessageIds pages through ids only, with the window folded into the search", async () => {
  const tools = scripted(() => ({ messages: [{ messageId: "m1", threadId: "t1" }, { message_id: "m2", thread_id: "t2" }, { id: "m3" }, {}], nextPageToken: "page-2" }));
  const source = new ComposioGmailSource(tools as never);
  const page = await source.listMessageIds({ query: "list:finance-team.example.org", after: "2026-01-01", before: "2026-03-01", maxResults: 50 });
  assert.deepEqual(page, { ids: [{ id: "m1", threadId: "t1" }, { id: "m2", threadId: "t2" }, { id: "m3", threadId: "m3" }], nextPageToken: "page-2" });
  assert.deepEqual(tools.calls[0], {
    slug: "GMAIL_FETCH_EMAILS",
    args: { query: "list:finance-team.example.org after:2026/01/01 before:2026/03/01", max_results: 50, ids_only: true, include_payload: false, include_spam_trash: false, verbose: false },
  });
  await source.listMessageIds({ query: "q", maxResults: 10, pageToken: "page-2" });
  assert.equal(tools.calls[1]!.args.page_token, "page-2");
  assert.equal(tools.calls[1]!.args.query, "q");

  const last = new ComposioGmailSource(scripted(() => ({ messages: [], nextPageToken: "" })) as never);
  assert.deepEqual(await last.listMessageIds({ query: "q", maxResults: 10 }), { ids: [], nextPageToken: null });
  await assert.rejects(source.listMessageIds({ query: "q", after: "2026-01-01 OR in:sent", maxResults: 1 }), RangeError);
});

test("fetchMessage reads Composio's message shape", async () => {
  const tools = scripted(() => ({
    messageId: "m1",
    threadId: "t1",
    subject: "Invoice INV-1",
    sender: "Vendor Billing <Billing@Vendor.example.com>",
    to: "Finance <finance-team@example.org>, audit@example.org",
    messageTimestamp: "2026-03-02T09:15:00Z",
    messageText: "Please find the invoice.\n\n> quoted\n",
    labelIds: ["INBOX", "IMPORTANT"],
    attachmentList: [{ filename: "inv.pdf" }],
    payload: { headers: [{ name: "List-Id", value: "<finance-team.example.org>" }, { name: "Precedence", value: "list" }, { name: "X-Secret", value: "dropped" }] },
  }));
  const message = await new ComposioGmailSource(tools as never).fetchMessage("m1");
  assert.deepEqual(message, {
    id: "m1",
    threadId: "t1",
    receivedAt: "2026-03-02T09:15:00.000Z",
    from: "billing@vendor.example.com",
    to: ["finance-team@example.org", "audit@example.org"],
    subject: "Invoice INV-1",
    text: "Please find the invoice.\n\n> quoted",
    labelIds: ["INBOX", "IMPORTANT"],
    hasAttachments: true,
    headers: { "list-id": "<finance-team.example.org>", precedence: "list" },
  });
  assert.deepEqual(tools.calls[0], { slug: "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", args: { message_id: "m1", format: "full" } });
});

test("parseGmailMessage copes with Gmail's raw payload, epoch times, and sparse responses", () => {
  const body = (text: string) => ({ data: Buffer.from(text).toString("base64url") });
  const message = parseGmailMessage(
    {
      message: {
        id: "abc",
        internalDate: "1772442900000",
        labelIds: ["SENT"],
        snippet: "snippet text",
        payload: {
          headers: [{ name: "From", value: "a@x.io" }, { name: "To", value: "b@x.io" }, { name: "Subject", value: "Hello" }],
          mimeType: "multipart/alternative",
          parts: [
            { mimeType: "text/html", body: body("<p>HTML <b>body</b></p>") },
            { mimeType: "text/plain", body: body("Plain body") },
            { mimeType: "application/pdf", filename: "doc.pdf", body: {} },
          ],
        },
      },
    },
    "fallback",
  );
  assert.equal(message.id, "abc");
  assert.equal(message.threadId, "abc");
  assert.equal(message.receivedAt, "2026-03-02T09:15:00.000Z");
  assert.equal(message.from, "a@x.io");
  assert.deepEqual(message.to, ["b@x.io"]);
  assert.equal(message.subject, "Hello");
  assert.equal(message.text, "Plain body");
  assert.equal(message.hasAttachments, true);
  assert.deepEqual(message.labelIds, ["SENT"]);

  const htmlOnly = parseGmailMessage({ payload: { mimeType: "text/html", body: body("<p>Only <i>html</i></p>") } }, "m9");
  assert.equal(htmlOnly.text, "Only html");
  assert.equal(htmlOnly.id, "m9", "the requested id stands in when the response has none");
  const sparse = parseGmailMessage({ snippet: "just a snippet", date: "garbage", sender: "no address here" }, "m10");
  assert.deepEqual([sparse.text, sparse.receivedAt, sparse.from, sparse.to, sparse.hasAttachments], ["just a snippet", null, "", [], false]);
  const clipped = parseGmailMessage({ messageText: "x".repeat(30_000), subject: "s".repeat(900) }, "m11");
  assert.equal(clipped.text.length, 20_000);
  assert.equal(clipped.subject.length, 500);
});

test("ComposioGmailSource maps a missing connection to GmailAccessError and a gone message to not found", async () => {
  const lost = new ComposioGmailSource(scripted(() => new ComposioError("no_connection", "No active connection found for toolkit(s) gmail")) as never);
  await assert.rejects(lost.profile(), GmailAccessError);
  await assert.rejects(lost.listMessageIds({ query: "q", maxResults: 1 }), GmailAccessError);
  await assert.rejects(lost.fetchMessage("m1"), GmailAccessError);

  const gone = new ComposioGmailSource(scripted(() => new ComposioError("tool", "Requested entity was not found.")) as never);
  await assert.rejects(gone.fetchMessage("m1"), (error: unknown) => error instanceof GmailMessageNotFoundError && error.messageId === "m1");
  await assert.rejects(gone.profile(), ComposioError, "only a fetch by id maps 'not found' to a gone message");

  const flaky = new ComposioGmailSource(scripted(() => new ComposioError("timeout", "slow")) as never);
  await assert.rejects(flaky.fetchMessage("m1"), (error: unknown) => error instanceof ComposioError && error.retryable);
});

test("an end to end read through the mocked server", async () => {
  const server = composioServer({
    execute: (slug, args) => {
      if (slug === "GMAIL_GET_PROFILE") return executed(slug, { emailAddress: "owner@example.com" });
      if (slug === "GMAIL_FETCH_EMAILS") return executed(slug, { messages: [{ messageId: "m1", threadId: "t1" }], nextPageToken: null });
      return executed(slug, { messageId: args.message_id, threadId: "t1", subject: "Hi", sender: "a@x.io", to: "b@x.io", messageTimestamp: "2026-03-02T09:15:00Z", messageText: "Body" });
    },
  });
  const source = new ComposioGmailSource(client(server));
  assert.equal((await source.profile()).emailAddress, "owner@example.com");
  const page = await source.listMessageIds({ query: "q", maxResults: 5 });
  assert.equal((await source.fetchMessage(page.ids[0]!.id)).subject, "Hi");
  assert.deepEqual(toolCalls(server.requests).map((call) => call.args.tools[0].tool_slug), ["GMAIL_GET_PROFILE", "GMAIL_FETCH_EMAILS", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID"]);
});
