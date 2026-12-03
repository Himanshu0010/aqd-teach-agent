import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "../app/components/MarkdownView";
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

test("ordered lists keep their first number", () => {
  const [a] = parseMarkdown("3. three\n4. four");
  assert.ok(a.type === "list" && a.ordered && a.start === 3);
  const [b] = parseMarkdown("1. one\n2. two");
  assert.ok(b.type === "list" && b.start === undefined);
  const [c] = parseMarkdown("- a\n- b");
  assert.ok(c.type === "list" && c.start === undefined);
  const html = renderToStaticMarkup(createElement(Markdown, { source: "5. five\n6. six" }));
  assert.match(html, /<ol start="5">/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(Markdown, { source: "1. one" })), /start=/);
});

test("a nested ordered list keeps its start number", () => {
  const html = renderToStaticMarkup(createElement(Markdown, { source: "1. a\n   2. sub\n   3. sub2" }));
  assert.match(html, /<ol start="2">/);
});

const ALLOWED_TAGS = new Set(["div", "p", "ol", "ul", "li", "strong", "code", "span", "h3", "h4", "h5", "h6"]);

/** Every tag in the markup is one the renderer itself makes, and none carries an event handler, href or src. */
function assertOnlyOwnMarkup(html: string) {
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>/g)) {
    assert.ok(ALLOWED_TAGS.has(m[2].toLowerCase()), `unexpected tag <${m[2]}> in ${html}`);
    assert.doesNotMatch(m[3], /\bon\w+\s*=|href|src/i, `unexpected attribute in <${m[2]}${m[3]}>`);
  }
}

test("hostile input renders as plain text: script, img onerror, javascript: links", () => {
  const hostile = [
    "<script>alert(1)</script>",
    '<img src=x onerror=alert(1)>',
    "[x](javascript:alert(1))",
    "1. <script>alert(1)</script>\n2. <img src=x onerror=alert(1)>",
    "# <script>alert(1)</script>",
    "**<img src=x onerror=alert(1)>** `<script>`",
    '<a href="javascript:alert(1)" onclick="x()">click</a>',
  ];
  for (const src of hostile) {
    const html = renderToStaticMarkup(createElement(Markdown, { source: src }));
    assertOnlyOwnMarkup(html);
    assert.doesNotMatch(html, /<script|<img|<a[\s>]/i, src);
  }
  const html = renderToStaticMarkup(createElement(Markdown, { source: "[x](javascript:alert(1)) <script>alert(1)</script>" }));
  assert.match(html, /\[x\]\(javascript:alert\(1\)\)/, "the link syntax stays as visible text");
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, "the tag is escaped text");
});

test("hostile input never becomes a node other than text, bold, code or token", () => {
  for (const src of ["<script>x</script>", "<img onerror=alert(1)>", "[x](javascript:alert(1))"]) {
    for (const b of parseMarkdown(src)) {
      assert.equal(b.type, "paragraph");
      if (b.type === "paragraph") assert.deepEqual(b.inline, [{ type: "text", text: src }]);
    }
  }
});
