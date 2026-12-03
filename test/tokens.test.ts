import assert from "node:assert/strict";
import { test } from "node:test";
import { tokenIssues, tokensIn } from "../app/components/tokens";

test("tokensIn lists each {{token}} once, in order", () => {
  assert.deepEqual(tokensIn("Type {{name}} then {{ phone }} then {{name}} again; {{Bad Name}} too."), ["name", "phone", "Bad Name"]);
  assert.deepEqual(tokensIn("no tokens {here}"), []);
});

test("tokenIssues finds tokens with no input and inputs never used", () => {
  assert.deepEqual(tokenIssues("1. Type {{name}}\n2. Type {{phone}}", ["name", "email"]), { unknown: ["phone"], unused: ["email"] });
  assert.deepEqual(tokenIssues("Type {{name}}", ["name"]), { unknown: [], unused: [] });
  assert.deepEqual(tokenIssues("Type {{name}}", ["", "  "]), { unknown: ["name"], unused: [] });
});

test("a renamed input leaves the old token unknown", () => {
  assert.deepEqual(tokenIssues("Type {{company}}", ["company_name"]), { unknown: ["company"], unused: ["company_name"] });
});
