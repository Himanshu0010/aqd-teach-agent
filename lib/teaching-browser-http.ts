import { BrowserProfileError } from "./browser-profile";
import { TeachingBrowserError, type TeachingBrowser } from "./teach";

const headers = { "cache-control": "no-store" };

export function browserJson(body: unknown, status = 200) {
  return Response.json(body, { status, headers });
}

export function browserResponse(handle?: TeachingBrowser) {
  if (!handle || handle.status === "closed") return browserJson({ error: "No open browser." }, 404);
  const { id, viewerUrl, status, expiresAt } = handle;
  return browserJson({ id, viewerUrl, status, expiresAt });
}

export function parseBrowserUrl(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("Missing browser address.");
  const url = new URL(value.trim());
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new TypeError("Invalid browser address.");
  return url.href;
}

export const browserUrlError = () => browserJson({ error: "Enter a full http:// or https:// URL without embedded credentials." }, 400);

export function browserFailure(error: unknown, message: string) {
  if (error instanceof BrowserProfileError) return browserJson({ error: error.message }, error.code === "busy" ? 409 : 503);
  if (error instanceof TeachingBrowserError) return browserJson({ error: error.message }, 409);
  return browserJson({ error: message }, 500);
}
