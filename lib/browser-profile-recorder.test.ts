import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = (await readFile(new URL("./recorder.js", import.meta.url), "utf8")).replaceAll("__BINDING__", "binding");
function recorder() {
  const handlers: Record<string, (event: any) => void> = {};
  const emitted: any[] = [];
  class Element {
    tagName = "INPUT"; nodeType = 1; parentElement = null; id = ""; name = ""; value = ""; type = "text"; labels: any[] = [];
    attrs: Record<string, string> = {};
    getAttribute(name: string) { return this.attrs[name] ?? null; }
    closest() { return null; }
  }
  class HTMLInputElement extends Element {}
  class HTMLTextAreaElement extends Element {}
  class HTMLSelectElement extends Element {}
  const document = { addEventListener: (name: string, fn: (event: any) => void) => { handlers[name] = fn; }, querySelectorAll: () => [], getElementById: () => null };
  const window: Record<string, any> = { binding: (json: string) => emitted.push(JSON.parse(json)), addEventListener: () => {} };
  vm.runInNewContext(source, { window, document, location: { href: "https://site.test/login?code=secret#token" }, URL, Date, Element, HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement });
  return { handlers, emitted, HTMLInputElement };
}

test("an existing field value is not recorded when teaching starts", () => {
  const r = recorder();
  const prepared = new r.HTMLInputElement();
  prepared.name = "reference";
  prepared.value = "entered before teaching";
  r.handlers.focusout({ target: prepared });
  r.handlers.submit({ target: prepared });
  assert.deepEqual(r.emitted, []);
});

test("recorder redacts common credentials while preserving ordinary text", () => {
  const r = recorder();
  for (const [attrs, value] of [
    [{ type: "password" }, "pass-123"],
    [{ name: "verificationCode" }, "721392"],
    [{ autocomplete: "section-login one-time-code" }, "765432"],
    [{ name: "api_key" }, "abc-secret"],
    [{ autocomplete: "username" }, "person@example.test"],
  ] as const) {
    const el = new r.HTMLInputElement();
    el.attrs = { ...attrs };
    el.name = "name" in attrs ? attrs.name : "";
    el.value = value;
    r.handlers.input({ target: el });
    // Changing the field type after typing must not reveal the buffered value.
    el.attrs = {};
    r.handlers.focusout({ target: el });
    assert.equal(r.emitted.at(-1).value, "{{secret}}");
    assert.equal(r.emitted.at(-1).frameUrl, "https://site.test/login");
  }
  const normal = new r.HTMLInputElement();
  normal.name = "project"; normal.value = "Quarterly report";
  r.handlers.input({ target: normal }); r.handlers.focusout({ target: normal });
  assert.equal(r.emitted.at(-1).value, "Quarterly report");
  assert.doesNotMatch(JSON.stringify(r.emitted), /pass-123|721392|765432|abc-secret|person@example\.test|code=secret/);
});
