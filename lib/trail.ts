// A compact, deterministic text trail of what the person did in the demo, one numbered line per step.
// The compiler reads it, and the LLM runner gets it as a reference in its prompt.
import type { RecordedStep } from "./types";

const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const q = (s: string) => JSON.stringify(s);

/** Fragment dropped, and very long URLs (tracking parameters) cut short, so a line stays readable. */
const shortUrl = (url: string) => {
  const u = url.split("#")[0];
  return u.length > 120 ? `${u.slice(0, 117)}...` : u;
};
const noHash = (url?: string) => (url ?? "").split("#")[0];

function what(s: RecordedStep): string {
  const t = s.target;
  const el = t ? `${t.role || t.tag || "element"}${t.name ? ` ${q(t.name)}` : ""}` : "element";
  switch (s.kind) {
    case "navigate":
      return `go to ${s.url ? shortUrl(s.url) : "(unknown page)"}`;
    case "new_tab":
      return `open a new tab${s.url && s.url !== "about:blank" ? ` at ${shortUrl(s.url)}` : ""}`;
    case "click":
      return `click ${el}`;
    case "fill":
      return `fill ${el} = ${q(s.value ?? "")}`;
    case "select":
      return `select ${q(s.optionText ?? s.value ?? "")} in ${el}`;
    case "check":
      return `check ${el}`;
    case "uncheck":
      return `uncheck ${el}`;
    case "press":
      return `press ${s.key ?? "a key"}${t ? ` in ${el}` : ""}`;
    case "upload":
      return `upload ${(s.files ?? []).map(q).join(", ") || "a file"} to ${el}`;
  }
}

const sameTarget = (a: RecordedStep, b: RecordedStep) => !!a.target && !!b.target && a.target.css === b.target.css;

/**
 * Numbered lines like `12. [0:41] fill textbox "Username" = "tomsmith"  (https://site/login)`.
 * Noise is merged: repeated navigations to one URL, repeated clicks on one element, a click on a field that is filled next, and repeated
 * fills of the same field (the last value wins). Secrets stay `{{secret}}`.
 * When there are more than `max` lines, the middle is left out and the count is said.
 */
export function formatTrail(steps: RecordedStep[], startedAt: number, max = 150): string {
  const kept: RecordedStep[] = [];
  const repeats: number[] = []; // how many times kept[i] was clicked in a row
  for (const s of steps) {
    const prev = kept.at(-1);
    if (prev) {
      if (s.kind === "navigate" && prev.kind === "navigate" && noHash(s.url) === noHash(prev.url)) continue;
      if (s.kind === "click" && prev.kind === "click" && sameTarget(prev, s) && prev.target?.name === s.target?.name) {
        repeats[kept.length - 1] = (repeats[kept.length - 1] ?? 1) + 1;
        continue;
      }
      if (s.kind === "fill" && prev.kind === "fill" && sameTarget(prev, s)) {
        kept[kept.length - 1] = s;
        continue;
      }
      if (s.kind === "fill" && prev.kind === "click" && sameTarget(prev, s)) {
        kept[kept.length - 1] = s;
        continue;
      }
    }
    kept.push(s);
  }

  // The page URL is shown only when it changes, to keep lines short.
  let page = "";
  const lines = kept.map((s, i) => {
    let where = "";
    if (s.kind === "navigate" && s.url) page = noHash(s.url);
    else if (s.frameUrl && noHash(s.frameUrl) !== page) {
      page = noHash(s.frameUrl);
      where = `  (${shortUrl(s.frameUrl)})`;
    }
    const times = repeats[i] ? ` (x${repeats[i]})` : "";
    const tab = s.tab ? ` [tab ${s.tab}]` : "";
    return `${i + 1}. [${clock((s.ts ?? startedAt) - startedAt)}] ${what(s)}${times}${tab}${where}`;
  });

  if (lines.length <= max) return lines.join("\n");
  const head = Math.ceil(max / 2);
  const tail = max - head;
  const omitted = lines.length - max;
  return [...lines.slice(0, head), `... ${omitted} more step${omitted === 1 ? "" : "s"} left out ...`, ...lines.slice(lines.length - tail)].join("\n");
}
