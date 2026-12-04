// Small pure helpers the browser tools lean on. Kept free of imports so they are easy to unit-test (lib/guards.test.ts).

/** Element names that submit, pay, send, sign, delete or cannot be undone. Matched case-insensitively. */
export const APPROVAL_NAME = /\b(?:(?:re-?)?submit|(?:re-?)?send|pay|(?:e-?)?sign|delete|remove|confirm|place order|purchase|transfer|lodge|file(?=\s+(?:a|an|the|this|new|my)\b))\b/i;

/** True when an element with this accessible name or text needs a person's OK before it is clicked. */
export function needsApproval(label: string | undefined | null): boolean {
  return !!label && APPROVAL_NAME.test(label);
}

/**
 * The action a person approved, the page it was approved on (origin + path, see pageKey), and how many counted actions have
 * happened since. It allows one guarded action, on that page.
 */
export type Approval = { action: string; counted: number; page?: string; emailDigest?: string };

/** The page an approval belongs to: origin + path, so query strings and fragments do not matter. */
export function pageKey(url: string): string {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return url;
  }
}

/** A request_approval that was approved covers the next few counted actions (the click, and a confirm step after it). */
export const APPROVAL_WINDOW = 3;

/** Tools that only fill in or look at the page. They do not use up the approval window, so filling fields between the approval and the click is fine. */
export const NON_COUNTING_TOOLS: ReadonlySet<string> = new Set(["browser_type", "browser_check", "browser_select", "browser_snapshot"]);

/** Count one action of `tool` against an approval. Returns the approval, or undefined once the window has passed. */
export function countAction(approval: Approval | undefined, tool: string): Approval | undefined {
  if (!approval) return undefined;
  if (!NON_COUNTING_TOOLS.has(tool)) approval.counted++;
  return approval.counted > APPROVAL_WINDOW ? undefined : approval;
}

/** Take back a count (a refused action is not an action). */
export function uncountAction(approval: Approval | undefined, tool: string) {
  if (approval && !NON_COUNTING_TOOLS.has(tool) && approval.counted > 0) approval.counted--;
}

/** True when the approved action names this element: its label (any " | " part of it) or the risky word that made it need approval. */
export function approvalCovers(approvedAction: string, label: string): boolean {
  const approved = approvedAction.toLowerCase();
  const parts = label.toLowerCase().split("|").map((p) => p.trim()).filter((p) => p.length >= 3);
  if (parts.some((p) => approved.includes(p))) return true;
  const word = APPROVAL_NAME.exec(label)?.[0].toLowerCase().trim();
  return !!word && approved.includes(word);
}

/**
 * Decide a guarded action (one whose element name needs approval). Allowed when a person approved something that names it, on the
 * same page (`page`, from pageKey), and the window is still open; then the approval is used up, so it covers exactly one guarded
 * action. Returns whether it is allowed and what the approval is afterwards.
 */
export function useApproval(approval: Approval | undefined, label: string, page?: string): { allowed: boolean; approval: Approval | undefined } {
  const samePage = !approval?.page || !page || approval.page === page;
  if (approval && samePage && approval.counted <= APPROVAL_WINDOW && approvalCovers(approval.action, label)) return { allowed: true, approval: undefined };
  return { allowed: false, approval };
}

/** Replace every secret (length >= 3) in `text` with "••••", also when it appears URL-encoded. */
export function redactText(secrets: Iterable<string>, text: string): string {
  let out = text;
  // Longest first, so a secret that contains another one is replaced as a whole.
  const list = [...new Set([...secrets].filter((s) => s.length >= 3))].sort((a, b) => b.length - a.length);
  for (const s of list) {
    out = out.split(s).join("••••");
    const enc = encodeURIComponent(s);
    if (enc !== s) out = out.split(enc).join("••••");
  }
  return out;
}

/** Redact every string inside a JSON-like value. */
export function redactDeep<T>(secrets: Iterable<string>, value: T): T {
  const list = [...secrets];
  if (!list.length) return value;
  const walk = (x: unknown): unknown => {
    if (typeof x === "string") return redactText(list, x);
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, walk(val)]));
    return x;
  };
  return walk(value) as T;
}

export const SNAPSHOT_LIMIT = 25_000;

/** Cut a snapshot to about `limit` characters (on a line boundary) and say so. */
export function truncateSnapshot(snapshot: string, limit = SNAPSHOT_LIMIT): string {
  if (snapshot.length <= limit) return snapshot;
  const cut = snapshot.slice(0, limit);
  const nl = cut.lastIndexOf("\n");
  const kept = nl > limit * 0.8 ? cut.slice(0, nl) : cut;
  return `${kept}\n[snapshot cut: showing ${kept.length} of ${snapshot.length} characters. Scroll or use the page's own navigation to reach the rest.]`;
}

/** Why a page looks like a CAPTCHA or bot check, or undefined. Looks at the URL, the frame URLs and the snapshot text. */
export function captchaSign(url: string, frameUrls: string[], snapshot: string): string | undefined {
  if (/\/sorry\//i.test(url)) return "the URL contains /sorry/";
  if (frameUrls.some((u) => /recaptcha|hcaptcha|turnstile|challenges\.cloudflare\.com/i.test(u))) return "a CAPTCHA frame is on the page";
  if (/unusual traffic|i'?m not a robot|verify (that )?you('| a)re (a )?human|are you a robot|press & hold|captcha/i.test(snapshot)) {
    return "the page text mentions a bot check";
  }
  return undefined;
}

/**
 * True when pressing this key (or chord, like "Control+Enter" or "Meta+Enter") can submit a form, send a message or activate
 * the focused button: its last segment is Enter, NumpadEnter or Space.
 */
export function isSubmitKey(key: string): boolean {
  if (key === " ") return true;
  const last = key.replace(/^.*\+(?=.)/, "").trim();
  return /^(numpad)?enter$/i.test(last) || /^space(bar)?$/i.test(last) || last === " ";
}

/** True for a plain Space press (not Enter): in a text field it only types a space, so it is not guarded there. */
export function isSpaceKey(key: string): boolean {
  const last = key.replace(/^.*\+(?=.)/, "");
  return last === " " || /^space(bar)?$/i.test(last.trim());
}
