// A minimal MCP client for Composio Connect (https://connect.composio.dev/mcp), over fetch (docs/platform/ARCHITECTURE.md,
// "Environment": COMPOSIO_API_KEY). It speaks Streamable HTTP: `initialize`, `notifications/initialized`, then
// `tools/call`, reading either plain JSON or a Server-Sent-Events body.
//
// The client exposes exactly two operations and nothing generic. `executeGmail` runs one of four read-only Gmail tools
// through COMPOSIO_MULTI_EXECUTE_TOOL, and `startGmailConnection` asks COMPOSIO_MANAGE_CONNECTIONS for a Gmail link.
// Composio's other tools (proxy, workbench, bash, search) cannot be reached through this class. The API key is sent
// in a header and never appears in an error message.
import { composioApiKey } from "../config";

export const COMPOSIO_MCP_URL = "https://connect.composio.dev/mcp";

/** The only Gmail tools the platform runs: all read-only. */
export const GMAIL_TOOL_ALLOWLIST = [
  "GMAIL_GET_PROFILE",
  "GMAIL_FETCH_EMAILS",
  "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
  "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
] as const;
export type GmailToolSlug = (typeof GMAIL_TOOL_ALLOWLIST)[number];

export const isGmailToolSlug = (value: unknown): value is GmailToolSlug =>
  typeof value === "string" && (GMAIL_TOOL_ALLOWLIST as readonly string[]).includes(value);

/** The two Composio meta-tools this client calls. Anything else is refused before a request is made. */
type MetaTool = "COMPOSIO_MULTI_EXECUTE_TOOL" | "COMPOSIO_MANAGE_CONNECTIONS";
const META_TOOLS: readonly MetaTool[] = ["COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_MANAGE_CONNECTIONS"];

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
const PROTOCOL_VERSION = "2025-03-26";
const MAX_ERROR_TEXT = 300;
const MAX_SSE_BUFFER = 8 * 1024 * 1024;
const NO_CONNECTION = /no active connection|no connected account|not connected|connected account.{0,40}not found|connection.{0,40}(?:expired|revoked|inactive)/i;

export type ComposioErrorCode =
  | "config" // no API key
  | "not_allowed" // a tool outside the allowlist was requested
  | "timeout"
  | "network"
  | "http" // a non-success HTTP status
  | "protocol" // a response that is not the MCP or Composio shape we expect
  | "no_connection" // the Gmail account is not connected (or the grant is gone)
  | "tool"; // the tool reported a failure

export class ComposioError extends Error {
  override name = "ComposioError";
  readonly retryable: boolean;
  constructor(
    readonly code: ComposioErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.retryable = code === "timeout" || code === "network" || (code === "http" && status !== undefined && (status >= 500 || status === 429 || status === 408));
  }
}

/** What the Gmail source needs from a client; the fake in tests implements it too. */
export interface GmailToolExecutor {
  /** Runs one allowlisted Gmail tool and returns the tool's own response object (its `data`). */
  executeGmail(slug: GmailToolSlug, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export type ComposioConnectOptions = {
  /** The consumer key. Default: COMPOSIO_API_KEY (or its alias), read when a request is made. */
  apiKey?: string;
  endpoint?: string;
  fetch?: typeof fetch;
  /** Per HTTP request, for initialize and notifications. */
  timeoutMs?: number;
  /** Per tool call, which may wait on Gmail. */
  toolTimeoutMs?: number;
};

type Session = { id: string | null; protocolVersion: string };
type JsonRpcMessage = { jsonrpc?: string; id?: number | string | null; result?: unknown; error?: { code?: number; message?: string } };

export class ComposioConnectClient implements GmailToolExecutor {
  readonly #apiKey: string | undefined;
  readonly #endpoint: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #toolTimeoutMs: number;
  #session: Promise<Session> | null = null;
  #nextId = 1;

  constructor(options: ComposioConnectOptions = {}) {
    this.#apiKey = options.apiKey;
    this.#endpoint = options.endpoint ?? COMPOSIO_MCP_URL;
    if (new URL(this.#endpoint).protocol !== "https:") throw new ComposioError("config", "The Composio endpoint must be an https URL.");
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  }

  /**
   * Runs one read-only Gmail tool for the connected account. `slug` must be in GMAIL_TOOL_ALLOWLIST. Throws ComposioError:
   * `no_connection` when Composio reports that no Gmail account is connected, `tool` for other tool failures.
   */
  async executeGmail(slug: GmailToolSlug, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!isGmailToolSlug(slug)) throw new ComposioError("not_allowed", `The tool ${JSON.stringify(String(slug)).slice(0, 80)} is not allowed.`);
    const payload = await this.#callTool("COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: slug, arguments: args }],
      sync_response_to_workbench: false,
    });
    const response = unwrapExecution(payload, slug, this.#secret());
    if (!isRecord(response)) throw new ComposioError("protocol", `The ${slug} response was not an object.`);
    return response;
  }

  /**
   * Asks Composio for a link that connects a Gmail account. Returns the https URL the owner must open, or null when
   * Composio gave none (for example the account is already connected).
   */
  async startGmailConnection(): Promise<{ redirectUrl: string | null }> {
    const payload = await this.#callTool("COMPOSIO_MANAGE_CONNECTIONS", { toolkits: ["gmail"] });
    const failure = failureOf(payload);
    if (failure !== null) throw errorFor(failure, this.#secret());
    return { redirectUrl: findRedirectUrl(payload) };
  }

  /** Forgets the MCP session so the next call starts a new one. Makes no request. */
  close(): void {
    this.#session = null;
  }

  // -------------------------------------------------------------------------------------------------------------

  #secret(): string | undefined {
    return this.#apiKey ?? composioApiKey();
  }

  #key(): string {
    const key = this.#secret();
    if (!key) throw new ComposioError("config", "COMPOSIO_API_KEY is not set.");
    return key;
  }

  async #callTool(tool: MetaTool, args: Record<string, unknown>): Promise<unknown> {
    if (!META_TOOLS.includes(tool)) throw new ComposioError("not_allowed", "That Composio tool is not allowed.");
    // A server may drop an idle session; one fresh session is tried before giving up.
    for (let attempt = 0; ; attempt++) {
      const session = await this.#ensureSession();
      try {
        const result = await this.#request(session, "tools/call", { name: tool, arguments: args }, this.#toolTimeoutMs);
        return toolPayload(result, this.#secret());
      } catch (error) {
        if (attempt === 0 && error instanceof ComposioError && error.code === "http" && error.status === 404 && session.id !== null) {
          this.#session = null;
          continue;
        }
        throw error;
      }
    }
  }

  #ensureSession(): Promise<Session> {
    if (this.#session === null) {
      const started = this.#openSession();
      this.#session = started;
      // A failed start must not be cached: the next call tries again.
      started.catch(() => {
        if (this.#session === started) this.#session = null;
      });
    }
    return this.#session;
  }

  async #openSession(): Promise<Session> {
    // The protocol version header names the negotiated version, so the first request carries none.
    const initial: Session = { id: null, protocolVersion: "" };
    const id = this.#nextId++;
    const { message, sessionId } = await this.#exchange(
      initial,
      { jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "aqd-platform", version: "1" } } },
      this.#timeoutMs,
      async (response) => ({ message: await readMessage(response, id, this.#secret()), sessionId: response.headers.get("mcp-session-id") }),
    );
    const negotiated = isRecord(message.result) && typeof message.result.protocolVersion === "string" ? message.result.protocolVersion : PROTOCOL_VERSION;
    const session: Session = { id: sessionId, protocolVersion: negotiated };
    await this.#exchange(session, { jsonrpc: "2.0", method: "notifications/initialized" }, this.#timeoutMs, async (response) => {
      await response.body?.cancel().catch(() => undefined);
    });
    return session;
  }

  async #request(session: Session, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.#nextId++;
    const message = await this.#exchange(session, { jsonrpc: "2.0", id, method, params }, timeoutMs, (response) => readMessage(response, id, this.#secret()));
    if (message.error) throw new ComposioError("protocol", `Composio returned an error: ${text(message.error.message ?? message.error, this.#secret())}`);
    return message.result;
  }

  /**
   * One POST and the reading of its answer, under one deadline that covers both (a stream that stalls halfway times
   * out too). The timer is an ordinary one, so a stuck request is cut off even when nothing else keeps the process alive.
   * A non-success status becomes a ComposioError before `read` runs.
   */
  async #exchange<T>(session: Session, body: Record<string, unknown>, timeoutMs: number, read: (response: Response) => Promise<T>): Promise<T> {
    const key = this.#key();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("The request timed out.", "TimeoutError")), timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.#fetch(this.#endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "x-consumer-api-key": key,
            ...(session.protocolVersion === "" ? {} : { "mcp-protocol-version": session.protocolVersion }),
            ...(session.id === null ? {} : { "mcp-session-id": session.id }),
          },
          body: JSON.stringify(body),
          signal: controller.signal,
          redirect: "error",
        });
      } catch (error) {
        throw transportError(error, key);
      }
      if (!response.ok) {
        const detail = await response.text().then((value) => text(value, key), () => "");
        throw new ComposioError("http", `Composio Connect answered HTTP ${response.status}${detail === "" ? "" : `: ${detail}`}`, response.status);
      }
      return await read(response);
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reading responses

function transportError(error: unknown, secret: string | undefined): ComposioError {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return new ComposioError("timeout", "Composio Connect did not answer in time.");
  const reason = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error);
  return new ComposioError("network", `Could not reach Composio Connect: ${text(reason, secret)}`);
}

/** The JSON-RPC message answering request `id`, from a JSON body or an event stream. */
async function readMessage(response: Response, id: number, secret: string | undefined): Promise<JsonRpcMessage> {
  const type = response.headers.get("content-type") ?? "";
  try {
    if (type.includes("text/event-stream")) return await readEventStream(response, id);
    const raw = await response.text();
    if (raw.trim() === "") throw new ComposioError("protocol", "Composio Connect sent an empty response.");
    const parsed: unknown = JSON.parse(raw);
    const found = (Array.isArray(parsed) ? parsed : [parsed]).find((entry) => isRecord(entry) && entry.id === id);
    if (!isRecord(found)) throw new ComposioError("protocol", "Composio Connect did not answer the request.");
    return found as JsonRpcMessage;
  } catch (error) {
    if (error instanceof ComposioError) throw error;
    throw transportError(error instanceof SyntaxError ? new Error("The response was not valid JSON.") : error, secret);
  }
}

/** Reads server-sent events until the message for `id` arrives, then stops reading. Other events are ignored. */
async function readEventStream(response: Response, id: number): Promise<JsonRpcMessage> {
  if (response.body === null) throw new ComposioError("protocol", "Composio Connect sent an empty event stream.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (buffer.length > MAX_SSE_BUFFER) throw new ComposioError("protocol", "The event stream is too large.");
      const events = buffer.split(/\r\n\r\n|\n\n|\r\r/);
      buffer = done ? "" : events.pop() ?? "";
      for (const event of events) {
        const message = parseEvent(event);
        if (message !== null && message.id === id) return message;
      }
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  throw new ComposioError("protocol", "The event stream ended without an answer.");
}

/** The JSON message of one SSE event (`event: message` or no event name), or null for comments, pings and other events. */
function parseEvent(event: string): JsonRpcMessage | null {
  let name = "message";
  const data: string[] = [];
  for (const line of event.split(/\r\n|\n|\r/)) {
    if (line === "" || line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? "" : line.slice(separator + 1).replace(/^ /, "");
    if (field === "event") name = value;
    else if (field === "data") data.push(value);
  }
  if (name !== "message" || data.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(data.join("\n"));
    return isRecord(parsed) ? (parsed as JsonRpcMessage) : null;
  } catch {
    return null;
  }
}

const COMPOSIO_PAYLOAD_KEYS = ["successful", "data", "data_preview", "results", "error"];

/** The payload a tool call produced: its structured content, or the JSON text of its first text block. */
function toolPayload(result: unknown, secret: string | undefined): unknown {
  if (!isRecord(result)) throw new ComposioError("protocol", "The tool call returned no result.");
  const blocks = Array.isArray(result.content) ? result.content : [];
  const block = blocks.find((entry) => isRecord(entry) && typeof entry.text === "string");
  const blockText = isRecord(block) ? (block.text as string) : "";
  if (result.isError === true) throw errorFor(blockText || "The tool call failed.", secret);
  if (isRecord(result.structuredContent) && COMPOSIO_PAYLOAD_KEYS.some((key) => key in (result.structuredContent as object))) return result.structuredContent;
  if (blockText === "") throw new ComposioError("protocol", "The tool call returned no content.");
  try {
    return JSON.parse(blockText);
  } catch {
    throw new ComposioError("protocol", `The tool call returned text that is not JSON: ${text(blockText, secret)}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Composio payloads

/**
 * One tool's response out of a COMPOSIO_MULTI_EXECUTE_TOOL payload, which looks like
 * `{"successful":true,"data":{"results":[{"response":{...},"tool_slug":"..."}]}}`. The results may sit under `data`,
 * under `data_preview`, or at the top level, and each may carry its own `error`.
 */
function unwrapExecution(payload: unknown, slug: GmailToolSlug, secret: string | undefined): unknown {
  if (!isRecord(payload)) throw new ComposioError("protocol", "The execution result was not an object.");
  const results = [payload.data, payload.data_preview, payload]
    .map((candidate) => (isRecord(candidate) && Array.isArray(candidate.results) ? candidate.results : null))
    .find((candidate): candidate is unknown[] => candidate !== null);

  if (results !== undefined && results.length > 0) {
    const entry = results.find((candidate) => isRecord(candidate) && candidate.tool_slug === slug) ?? results[0];
    if (!isRecord(entry)) throw new ComposioError("protocol", "A result entry was not an object.");
    const failure = failureOf(entry);
    if (failure !== null) throw errorFor(failure, secret);
    const response = entry.response ?? entry.data ?? entry.result;
    if (response === undefined) throw new ComposioError("protocol", `The ${slug} result had no response.`);
    return unwrapToolResponse(response, secret);
  }
  const failure = failureOf(payload);
  if (failure !== null) throw errorFor(failure, secret);
  throw new ComposioError("protocol", `The ${slug} execution returned no results.`);
}

/** A tool's own `{data, successful, error}` wrapper is removed; a response without it is returned as is. */
function unwrapToolResponse(response: unknown, secret: string | undefined): unknown {
  if (!isRecord(response)) return response;
  if (response.successful === false) throw errorFor(failureOf(response) ?? "The tool reported a failure.", secret);
  if (isRecord(response.data) && ("successful" in response || "error" in response)) return response.data;
  return response;
}

/** The failure a payload or entry reports, as text, or null when it reports none. */
function failureOf(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const error = value.error;
  if (typeof error === "string" && error.trim() !== "") return error;
  if (isRecord(error)) return typeof error.message === "string" && error.message !== "" ? error.message : JSON.stringify(error);
  if (value.successful === false) return typeof value.message === "string" ? value.message : "The tool reported a failure.";
  return null;
}

function errorFor(failure: string, secret: string | undefined): ComposioError {
  return new ComposioError(NO_CONNECTION.test(failure) ? "no_connection" : "tool", text(failure, secret));
}

const REDIRECT_KEYS = /^(?:redirect_?url|redirect_?link|connect_?link|connect_?url|auth_?url|authorization_?url|link|url)$/i;

/** The first https link under a redirect-like key, searched breadth first so the shallowest wins. */
function findRedirectUrl(payload: unknown): string | null {
  let level: unknown[] = [payload];
  for (let depth = 0; depth < 7 && level.length > 0; depth++) {
    const next: unknown[] = [];
    for (const node of level) {
      if (Array.isArray(node)) {
        next.push(...node);
      } else if (isRecord(node)) {
        for (const [key, value] of Object.entries(node)) {
          if (typeof value === "string" && REDIRECT_KEYS.test(key)) {
            const url = httpsUrl(value);
            if (url !== null) return url;
          } else if (typeof value === "object" && value !== null) {
            next.push(value);
          }
        }
      }
    }
    level = next;
  }
  return null;
}

function httpsUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Message text for an error: one line, bounded, with the API key removed. */
function text(value: unknown, secret: string | undefined): string {
  let result = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  if (secret) result = result.split(secret).join("[redacted]");
  result = result.replace(/\bck_[A-Za-z0-9_-]{8,}/g, "[redacted]").replace(/\s+/g, " ").trim();
  return result.length > MAX_ERROR_TEXT ? `${result.slice(0, MAX_ERROR_TEXT)}...` : result;
}
