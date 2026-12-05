// A scripted Composio Connect MCP server behind a fake fetch, for the client and Gmail source tests. It answers the
// Streamable HTTP handshake and tool calls, as server-sent events or plain JSON, and records every request.
export type RecordedRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** The parsed JSON body, or null. */
  body: { id?: number; method?: string; params?: { name?: string; arguments?: Record<string, any> } } | null;
};

export const TEST_KEY = "ck_test_1234567890abcdef";

/** One server-sent event carrying a JSON-RPC message. */
export const sseEvent = (message: unknown, name: string | null = "message") => `${name === null ? "" : `event: ${name}\n`}data: ${JSON.stringify(message)}\n\n`;

export const sseResponse = (body: string, headers: Record<string, string> = {}, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/event-stream", ...headers } });

export const jsonResponse = (body: unknown, headers: Record<string, string> = {}, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** The tool-call result Composio wraps around a payload: one text block holding the JSON. */
export const toolResult = (payload: unknown, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) });

/** What COMPOSIO_MULTI_EXECUTE_TOOL returns for one successful tool. */
export const executed = (slug: string, response: unknown, wrapper: "data" | "data_preview" = "data") => ({
  successful: true,
  [wrapper]: { results: [{ response: { successful: true, data: response, error: null }, tool_slug: slug, index: 0 }] },
});

export type ServerOptions = {
  /** `sse` (default) answers as an event stream, `json` as a JSON body. */
  mode?: "sse" | "json";
  /** Send an `mcp-session-id`. Default true. */
  session?: boolean;
  /** The payload for a tools/call of COMPOSIO_MULTI_EXECUTE_TOOL. Return what goes inside the text block. */
  execute?: (slug: string, args: Record<string, any>, request: RecordedRequest) => unknown;
  /** The payload for any other tools/call (COMPOSIO_MANAGE_CONNECTIONS). */
  other?: (name: string, args: Record<string, any>, request: RecordedRequest) => unknown;
  /** Reply to every request with this instead (an HTTP failure, say). */
  override?: (request: RecordedRequest) => Response | undefined | Promise<Response | undefined>;
};

export function composioServer(options: ServerOptions = {}) {
  const requests: RecordedRequest[] = [];
  let sessionCounter = 0;
  const mode = options.mode ?? "sse";
  const reply = (message: unknown, headers: Record<string, string> = {}) =>
    mode === "sse" ? sseResponse(`: keep-alive\n\n${sseEvent({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}${sseEvent(message)}`, headers) : jsonResponse(message, headers);

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value]));
    const request: RecordedRequest = { url: String(input), method: init?.method ?? "GET", headers, body: init?.body ? JSON.parse(String(init.body)) : null };
    requests.push(request);
    const overridden = await options.override?.(request);
    if (overridden) return overridden;

    const body = request.body!;
    if (body.method === "initialize") {
      const id: Record<string, string> = options.session === false ? {} : { "mcp-session-id": `sess-${++sessionCounter}` };
      return reply({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "composio", version: "1" } } }, id);
    }
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "tools/call") {
      const name = body.params!.name!;
      const args = body.params!.arguments ?? {};
      if (name === "COMPOSIO_MULTI_EXECUTE_TOOL") {
        const slug = args.tools[0].tool_slug as string;
        const payload = options.execute ? options.execute(slug, args.tools[0].arguments, request) : executed(slug, {});
        return reply({ jsonrpc: "2.0", id: body.id, result: payload && typeof payload === "object" && "content" in payload ? payload : toolResult(payload) });
      }
      const payload = options.other ? options.other(name, args, request) : {};
      return reply({ jsonrpc: "2.0", id: body.id, result: payload && typeof payload === "object" && "content" in payload ? payload : toolResult(payload) });
    }
    return new Response("unexpected", { status: 400 });
  };

  return { fetch: fetchImpl as typeof fetch, requests };
}

/** The tools/call requests the client made, by tool name and the Gmail slug inside. */
export const toolCalls = (requests: readonly RecordedRequest[]) =>
  requests.filter((request) => request.body?.method === "tools/call").map((request) => ({ name: request.body!.params!.name!, args: request.body!.params!.arguments!, request }));
