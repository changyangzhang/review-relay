// Tests that the description's own claims are checked, not taken as settled.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { architecturePrompt, requirementsPrompt, verifyPrompt } from "../src/stages.mjs";

const finding = { source: "review", file: "a.go", line: 3, summary: "s", failure_scenario: "f" };

test("architecturePrompt: process claims in the description are checked against the written rules", () => {
  const p = architecturePrompt("U", "H", "o");
  assert.match(p, /which reviews or sign-offs/);
  assert.match(p, /claims to check, not facts/);
  assert.match(p, /git grep -l/);
});

test("verifyPrompt: a known limitation is a DUPLICATE only when the description's reason holds", () => {
  const p = verifyPrompt("U", "H", finding, "o", "", null);
  assert.match(p, /reason holds at the head/);
  assert.match(p, /does not hold/);
});

test("requirementsPrompt: the author's decision stands, but a reason the description gives is checked against the code", () => {
  const p = requirementsPrompt("U", "H", "ticket", "", "o");
  assert.match(p, /decision/i);
  assert.match(p, /is not a finding/);
  assert.match(p, /reason/);
  assert.match(p, /check it against the code/);
  assert.match(p, /does not hold/);
});

test("architecturePrompt: a decision the description settles is not a concern, but its reason about the code is tested", () => {
  const p = architecturePrompt("U", "H", "o");
  assert.match(p, /decision/i);
  assert.match(p, /check it against the code/);
  assert.match(p, /does not hold/);
});
