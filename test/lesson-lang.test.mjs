// Tests for how a lesson's pages in other languages are named and found, and the language the ask chat answers in.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { englishPage, otherPages, answerIn } from "../src/lesson-lang.mjs";

test("englishPage: any second-language page maps back to the English one", () => {
  assert.equal(englishPage("2026-12-03-pr-123.de.html"), "2026-12-03-pr-123.html");
  assert.equal(englishPage("/x/2026-12-03-pr-123.pt-BR.html"), "2026-12-03-pr-123.html");
  assert.equal(englishPage("2026-12-03-pr-123.html"), "2026-12-03-pr-123.html");
});

test("otherPages: the pages beside the English one, with their language", () => {
  const files = ["2026-12-03-pr-123.html", "2026-12-03-pr-123.ja.html", "2026-12-03-pr-123.key.json", "2026-12-03-pr-1234.de.html", "2026-12-03-pr-123.fr.html"];
  assert.deepEqual(otherPages("2026-12-03-pr-123.html", files), [{ file: "2026-12-03-pr-123.fr.html", lang: "fr" }, { file: "2026-12-03-pr-123.ja.html", lang: "ja" }]);
});

test("answerIn: English by default, otherwise the page's language by name, code kept in English", () => {
  assert.match(answerIn(undefined), /^Answer in English/);
  assert.match(answerIn("en"), /^Answer in English/);
  const de = answerIn("de");
  assert.match(de, /^Answer in German/);
  assert.match(de, /identifiers and code in English/);
  assert.match(answerIn("xx-unknown-tag"), /^Answer in English/);
});
