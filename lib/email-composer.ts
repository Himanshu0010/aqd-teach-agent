import type { Locator } from "playwright-core";
import { createHash } from "node:crypto";

export type Composer = { address: string; subject: string; body: string };

export function emailDraftDigest(url: string, draft: Pick<Composer, "address" | "subject" | "body">) {
  return createHash("sha256").update(JSON.stringify([url, draft.address, draft.subject, draft.body])).digest("hex");
}

/** undefined for unrelated controls, or an empty result when a composer cannot be reviewed in full. */
export async function readEmailComposer(control: Locator): Promise<{ draft?: Composer } | undefined> {
  return control.evaluate((node) => {
    const emailRE = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
    // Playwright serializes this callback. Array elements avoid transpiler-generated function-name helpers.
    const [visible, name, value] = [
      (el: HTMLElement) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden",
      (el: HTMLElement) => [
        el.getAttribute("name"), el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("data-placeholder"),
        (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" "),
        Array.from((el as HTMLInputElement).labels ?? []).map((label) => label.textContent).join(" "),
      ].filter(Boolean).join(" "),
      (el: HTMLElement) => (el as HTMLInputElement).value ?? el.innerText ?? "",
    ] as const;
    const subject = /(?:^|[\s:_-])(?:subject|subjectbox)(?:$|[\s:_-])/i;
    const message = /message|body|compose|content/i;
    const recipients = /(?:^|[\s:_-])(?:to|recipients?)(?:$|[\s:_-])/i;
    const copies = /(?:^|[\s:_-])(?:bcc|cc)(?:$|[\s:_-])/i;
    const emailTokens = "[email],[data-email],[data-address],[data-hovercard-id],[title*='@'],[aria-label*='@']";
    let container: HTMLElement | null = (node as HTMLElement).parentElement;
    for (let level = 0; container && level < 14; level++, container = container.parentElement) {
      if (container === document.body || container === document.documentElement) break;
      const fields = Array.from(container.querySelectorAll<HTMLElement>("input, textarea, [contenteditable='true'], [role='textbox']")).filter(visible);
      const subjectField = fields.find((el) => subject.test(name(el)));
      if (!subjectField) continue;
      const bodyField = fields.find((el) => (el.tagName === "TEXTAREA" || el.isContentEditable || message.test(name(el)))
        && !subject.test(name(el)) && !recipients.test(name(el)) && !copies.test(name(el)));
      if (!bodyField) continue;

      const to = fields.filter((el) => recipients.test(name(el)) && !copies.test(name(el)));
      if (!to.length) continue;
      if (!value(subjectField).trim() || !value(bodyField).trim() || fields.some((el) => copies.test(name(el)) && value(el).trim())) return {};
      const details = to.map((el) => value(el));
      for (const el of container.querySelectorAll<HTMLElement>(emailTokens)) {
        if (!visible(el) || el.closest("[contenteditable='true']")) continue;
        if (el.matches("[email],[data-email],[data-address],[data-hovercard-id]") || to.some((field) => field.parentElement?.parentElement?.contains(el))) {
          details.push(...["email", "data-email", "data-address", "data-hovercard-id", "title", "aria-label"].map((attribute) => el.getAttribute(attribute) ?? ""), el.innerText ?? "");
        }
      }
      const addresses = [...new Set(details.flatMap((text) => (text.match(emailRE) ?? []).map((address) => address.toLowerCase())))];
      if (addresses.length !== 1 || Array.from(container.querySelectorAll<HTMLInputElement>("input[type=file]")).some((input) => input.files?.length)) return {};
      return { draft: { address: addresses[0], subject: value(subjectField), body: value(bodyField) } };
    }
    return undefined;
  }, undefined, { timeout: 3500 });
}
