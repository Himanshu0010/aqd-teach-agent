import assert from "node:assert/strict";
import { test } from "node:test";
import { parseInline, parseMarkdown } from "../app/components/markdown";

test("inline: bold, code, tokens and plain text", () => {
  assert.deepEqual(parseInline("Type **{{email}}** into `Email` now"), [
    { type: "text", text: "Type " },
    { type: "bold", children: [{ type: "token", name: "email" }] },
    { type: "text", text: " into " },
    { type: "code", text: "Email" },
    { type: "text", text: " now" },
  ]);
});

test("inline: unmatched markers stay as text and nothing becomes HTML", () => {
  assert.deepEqual(parseInline("a ** b `c <b>x</b>"), [{ type: "text", text: "a ** b `c <b>x</b>" }]);
  assert.deepEqual(parseInline("{{Bad Name}}"), [{ type: "text", text: "{{Bad Name}}" }]);
});

test("blocks: heading, paragraph, ordered and bulleted lists", () => {
  const blocks = parseMarkdown("## Steps\n\nGo to the site.\nThen log in.\n\n1. Click **Sign in**\n2. Fill {{user}}\n\n- one\n- two");
  assert.deepEqual(
    blocks.map((b) => b.type),
    ["heading", "paragraph", "list", "list"],
  );
  const [h, p, ol, ul] = blocks;
  assert.equal(h.type === "heading" && h.level, 2);
  assert.deepEqual(p.type === "paragraph" && p.inline, [{ type: "text", text: "Go to the site. Then log in." }]);
  assert.ok(ol.type === "list" && ol.ordered && ol.items.length === 2);
  assert.ok(ul.type === "list" && !ul.ordered && ul.items.length === 2);
});

test("blocks: a blank line between numbered items keeps one list", () => {
  const blocks = parseMarkdown("1. a\n\n2. b\n\n3. c");
  assert.equal(blocks.length, 1);
  assert.ok(blocks[0].type === "list" && blocks[0].items.length === 3);
});

test("blocks: nested bullets and indented continuation lines", () => {
  const blocks = parseMarkdown("1. Open the form\n   keep the tab open\n   - if asked, accept\n   - else skip\n2. Submit");
  assert.equal(blocks.length, 1);
  const l = blocks[0];
  assert.ok(l.type === "list" && l.items.length === 2);
  if (l.type === "list") {
    assert.equal(l.items[0].sub?.items.length, 2);
    assert.equal(l.items[0].sub?.ordered, false);
    assert.deepEqual(l.items[0].inline[0], { type: "text", text: "Open the form" });
    assert.ok(l.items[0].inline.some((n) => n.type === "text" && n.text.includes("keep the tab open")));
  }
});

test("blocks: empty input and CRLF", () => {
  assert.deepEqual(parseMarkdown(""), []);
  assert.equal(parseMarkdown("1. a\r\n2. b").length, 1);
});
