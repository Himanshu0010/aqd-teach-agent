// The dashboard's one way to call the owner APIs under /api/agent. Every failure becomes an AgentApiError whose message is
// already written for the owner (the routes answer `{ error, code }`), so components show `errorMessage(error)` and never
// have to know about status codes. No React here: it can be tested with a fake fetch (test/agent-ui-client.test.ts).
import type { PlatformStatus } from "@/lib/platform/views";

export class AgentApiError extends Error {
  override name = "AgentApiError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Present on 503 platform_not_configured: what the deployment can do without the platform database. */
    readonly platform?: PlatformStatus,
  ) {
    super(message);
  }
}

export type RequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  /** A JSON body. */
  json?: unknown;
  /** A multipart body (uploads and narration). */
  form?: FormData;
  signal?: AbortSignal;
  /** Give up after this long (default 30 s). Uploads and transcription pass longer. */
  timeoutMs?: number;
};

const STATUS_TEXT: Record<number, string> = {
  401: "Sign in to continue.",
  403: "This request must come from the app. Reload the page and try again.",
  404: "That could not be found. It may have been removed.",
  413: "That is too large to send.",
  415: "That kind of file cannot be sent here.",
};

function fallbackMessage(status: number): string {
  return STATUS_TEXT[status] ?? (status >= 500 ? "Something went wrong on our side. Try again." : "The request failed. Try again.");
}

export const isAbort = (error: unknown): boolean => error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError");

/** Calls an owner API and returns its JSON body (undefined for an empty one). Throws AgentApiError for any failure. */
export async function request<T>(path: string, options: RequestOptions = {}, fetcher: typeof fetch = fetch): Promise<T> {
  const { method = "GET", json, form, signal, timeoutMs = 30_000 } = options;
  const timeout = AbortSignal.timeout(timeoutMs);
  const limit = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetcher(path, {
      method,
      cache: "no-store",
      headers: json === undefined ? undefined : { "content-type": "application/json" },
      body: form ?? (json === undefined ? undefined : JSON.stringify(json)),
      signal: limit,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isAbort(error)) throw new AgentApiError(0, "timeout", "That took too long. Check your connection and try again.");
    throw new AgentApiError(0, "network", "Could not reach the server. Check your connection and try again.");
  }

  const text = await response.text().catch(() => "");
  let body: unknown;
  if (text !== "") {
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
  }
  const record = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;

  if (!response.ok) {
    const message = typeof record?.error === "string" && record.error !== "" ? record.error : fallbackMessage(response.status);
    const code = typeof record?.code === "string" ? record.code : response.status === 401 ? "signed_out" : "http_error";
    const platform = record?.platform && typeof record.platform === "object" ? (record.platform as PlatformStatus) : undefined;
    throw new AgentApiError(response.status, code, message, platform);
  }
  if (text !== "" && body === undefined) throw new AgentApiError(response.status, "bad_response", "The server sent something unexpected. Try again.");
  return body as T;
}

/** The sentence to show for anything a call threw. */
export function errorMessage(error: unknown, fallback = "Something went wrong. Try again."): string {
  return error instanceof AgentApiError ? error.message : fallback;
}

/** An error the owner can fix by reloading what they were looking at: a manual that changed under them, or a state that moved on. */
export const isStale = (error: unknown): boolean => error instanceof AgentApiError && error.status === 409 && (error.code === "stale_approval" || error.code === "invalid_state" || error.code === "conflict");

export const skillPath = (skillId: string, tail = ""): string => `/api/agent/skills/${encodeURIComponent(skillId)}${tail}`;
