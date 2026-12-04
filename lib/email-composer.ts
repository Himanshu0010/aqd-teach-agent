import type { Locator } from "playwright-core";

export type Composer = { address: string; display: string };

export async function readEmailComposer(button: Locator): Promise<Composer | undefined> {
  return button.evaluate((node) => {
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
      if (!fields.some((el) => subject.test(name(el)) && value(el).trim())) continue;
      if (!fields.some((el) => (el.tagName === "TEXTAREA" || el.isContentEditable || message.test(name(el))) && !subject.test(name(el)) && !recipients.test(name(el)) && value(el).trim())) continue;

      const to = fields.filter((el) => recipients.test(name(el)) && !copies.test(name(el)));
      if (!to.length || fields.some((el) => copies.test(name(el)) && value(el).trim())) return undefined;
      const details = to.map((el) => value(el));
      for (const el of container.querySelectorAll<HTMLElement>(emailTokens)) {
        if (!visible(el) || el.closest("[contenteditable='true']")) continue;
        if (el.matches("[email],[data-email],[data-address],[data-hovercard-id]") || to.some((field) => field.parentElement?.parentElement?.contains(el))) {
          details.push(...["email", "data-email", "data-address", "data-hovercard-id", "title", "aria-label"].map((attribute) => el.getAttribute(attribute) ?? ""), el.innerText ?? "");
        }
      }
      const addresses = [...new Set(details.flatMap((text) => (text.match(emailRE) ?? []).map((address) => address.toLowerCase())))];
      return addresses.length === 1 ? { address: addresses[0], display: details.join(" ").slice(0, 2000) } : undefined;
    }
    return undefined;
  }, undefined, { timeout: 3500 }).catch(() => undefined);
}
