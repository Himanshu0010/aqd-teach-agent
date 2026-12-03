import test from "node:test";
import assert from "node:assert/strict";
import { captchaSign, isSpaceKey, isSubmitKey, needsApproval, redactDeep, redactText, truncateSnapshot } from "./guards";

test("needsApproval matches risky names", () => {
  for (const n of ["Submit application", "Send", "Pay now", "Sign in", "Delete account", "Remove item", "Confirm", "Place order", "Purchase", "Transfer funds", "Lodge complaint", "File a claim", "SUBMIT", "aria: send-message"]) {
    assert.equal(needsApproval(n), true, n);
  }
});

test("needsApproval lets harmless names through", () => {
  for (const n of ["Login", "Search", "Next", "Images", "Google Search", "Accept all", "Open menu", "", undefined, null]) {
    assert.equal(needsApproval(n), false, String(n));
  }
});

test("redactText replaces secrets of length >= 3 and ignores shorter ones", () => {
  assert.equal(redactText(["hunter2"], "pw=hunter2 and again hunter2"), "pw=•••• and again ••••");
  assert.equal(redactText(["ab"], "ab ab"), "ab ab");
  assert.equal(redactText(["p@ss word"], "q=p%40ss%20word"), "q=••••");
  assert.equal(redactText(["abc", "abcdef"], "abcdef abc"), "•••• ••••");
});

test("redactDeep walks objects and arrays", () => {
  assert.deepEqual(redactDeep(["secret1"], { a: "x secret1", b: ["secret1", 3], c: { d: "ok" } }), { a: "x ••••", b: ["••••", 3], c: { d: "ok" } });
});

test("truncateSnapshot leaves short text and notes a cut", () => {
  assert.equal(truncateSnapshot("short"), "short");
  const long = Array.from({ length: 2000 }, (_, i) => `- line ${i}`).join("\n");
  const cut = truncateSnapshot(long, 1000);
  assert.ok(cut.length < 1300);
  assert.match(cut, /snapshot cut/);
});

test("captchaSign spots bot checks", () => {
  assert.ok(captchaSign("https://www.google.com/sorry/index?continue=x", [], ""));
  assert.ok(captchaSign("https://a.com", ["https://www.google.com/recaptcha/api2/anchor"], ""));
  assert.ok(captchaSign("https://a.com", [], "- text: Our systems have detected unusual traffic"));
  assert.ok(captchaSign("https://a.com", [], "- checkbox \"I'm not a robot\""));
  assert.equal(captchaSign("https://a.com", [], "- heading Welcome"), undefined);
});

test("isSubmitKey covers Enter, chords ending in Enter, and Space", () => {
  for (const k of ["Enter", "enter", "NumpadEnter", "Control+Enter", "Meta+Enter", "Shift+Enter", "Control+Shift+NumpadEnter", "Space", " ", "Shift+Space"]) {
    assert.equal(isSubmitKey(k), true, k);
  }
  for (const k of ["Tab", "Escape", "ArrowDown", "Control+A", "Shift+Tab", "a", "+", "Control++", "Enterprise"]) {
    assert.equal(isSubmitKey(k), false, k);
  }
  assert.equal(isSpaceKey("Space"), true);
  assert.equal(isSpaceKey("Enter"), false);
});
