import assert from "node:assert/strict";
import { test } from "node:test";
import { legacyStepText } from "../lib/legacy";

test("legacy step keeps a {{placeholder}} or URL value the text does not mention", () => {
  assert.equal(legacyStepText({ instruction: "Enter the username.", value: "{{username}}" }), "Enter the username. (value: {{username}})");
  assert.equal(legacyStepText({ instruction: "Open the login page.", value: "https://steel.dev/practice/login" }), "Open the login page. (value: https://steel.dev/practice/login)");
});

test("legacy step leaves the text alone when the value is already in it, is a plain literal, or is empty", () => {
  assert.equal(legacyStepText({ instruction: "Type {{username}} in Username.", value: "{{username}}" }), "Type {{username}} in Username.");
  assert.equal(legacyStepText({ instruction: "Open https://a.com/x now.", value: "https://a.com/x" }), "Open https://a.com/x now.");
  assert.equal(legacyStepText({ instruction: "Choose Medium.", value: "medium" }), "Choose Medium.");
  assert.equal(legacyStepText({ instruction: "Click Login.", value: "" }), "Click Login.");
  assert.equal(legacyStepText({ instruction: "Click Login." }), "Click Login.");
});
