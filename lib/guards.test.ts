import test from "node:test";
import assert from "node:assert/strict";
import { APPROVAL_WINDOW, approvalCovers, pageKey, captchaSign, countAction, isSpaceKey, isSubmitKey, needsApproval, redactDeep, redactText, truncateSnapshot, uncountAction, useApproval, type Approval } from "./guards";

test("needsApproval matches risky names", () => {
  for (const n of ["Submit application", "Send", "Pay now", "Sign in", "Delete account", "Remove item", "Confirm", "Place order", "Purchase", "Transfer funds", "Lodge complaint", "File a claim", "SUBMIT", "aria: send-message"]) {
    assert.equal(needsApproval(n), true, n);
  }
});

test("needsApproval lets harmless names through", () => {
  for (const n of ["Login", "Search", "Next", "Images", "Google Search", "Accept all", "Open menu", "Open profile", "Payment history", "Download file", "", undefined, null]) {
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

test("approvalCovers: the approved action must name the element", () => {
  assert.equal(approvalCovers("Click the 'Submit order' button", "Submit order"), true);
  assert.equal(approvalCovers("Press Submit order", "Submit order | submit"), true);
  assert.equal(approvalCovers("Submit the pizza order form", "Submit order"), true); // the risky word matches
  assert.equal(approvalCovers("Click Place order", "Delete account"), false);
  assert.equal(approvalCovers("Click Send", "Pay now"), false);
});

test("an approval lets exactly one guarded action through", () => {
  let approval: Approval | undefined = { action: "Click 'Submit order'", counted: 0 };
  const first = useApproval(approval, "Submit order");
  assert.equal(first.allowed, true);
  approval = first.approval;
  assert.equal(approval, undefined, "used up by the first guarded action");
  assert.equal(useApproval(approval, "Submit order").allowed, false, "a second guarded action needs a new approval");
});

test("an approval for one thing does not cover another", () => {
  const approval: Approval = { action: "Click Place order", counted: 0 };
  const r = useApproval(approval, "Delete account");
  assert.equal(r.allowed, false);
  assert.equal(r.approval, approval, "a mismatch does not use it up");
});

test("typing, checking, selecting and snapshots do not use up the window; clicks do", () => {
  const approval: Approval = { action: "Click Submit order", counted: 0 };
  for (const tool of ["browser_type", "browser_type", "browser_check", "browser_select", "browser_snapshot", "browser_type"]) {
    assert.ok(countAction(approval, tool), tool);
  }
  assert.equal(approval.counted, 0);
  for (let i = 0; i < APPROVAL_WINDOW; i++) assert.ok(countAction(approval, "browser_click"), `click ${i + 1}`);
  assert.equal(countAction(approval, "browser_click"), undefined, "the next counted action is past the window");
  assert.equal(useApproval(approval, "Submit order").allowed, false, "an expired approval allows nothing");
});

test("a refused action is given back to the window", () => {
  const approval: Approval = { action: "Click Submit order", counted: 0 };
  countAction(approval, "browser_click");
  uncountAction(approval, "browser_click");
  uncountAction(approval, "browser_type"); // never counted
  assert.equal(approval.counted, 0);
});

test("an approval only counts on the page it was given on", () => {
  const page = pageKey("https://httpbin.org/forms/post?x=1#top");
  assert.equal(page, "https://httpbin.org/forms/post");
  const approval: Approval = { action: "Click 'Submit order'", counted: 0, page };
  assert.equal(useApproval(approval, "Submit payment", "https://shop.example.com/checkout").allowed, false, "another page needs its own approval");
  assert.equal(useApproval(approval, "Submit order", pageKey("https://httpbin.org/forms/post")).allowed, true);
});
