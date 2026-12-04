import { test } from "node:test";
import assert from "node:assert/strict";
import { sourceOf, withSource, tagDraftSources, postable } from "../src/sources.mjs";

test("sourceOf: an explicit source wins, old runs fall back to the category", () => {
  assert.equal(sourceOf({ source: "db", category: "correctness" }), "db");
  assert.equal(sourceOf({ category: "db" }), "db");
  assert.equal(sourceOf({ category: "requirements" }), "jira");
  assert.equal(sourceOf({ category: "correctness" }), "review");
});

test("withSource keeps a source a finding already has", () => {
  assert.deepEqual(withSource([{ a: 1 }, { source: "x" }], "review").map((f) => f.source), ["review", "x"]);
  assert.deepEqual(withSource(undefined, "db"), []);
});

test("tagDraftSources: by the ids the draft gives, else by file", () => {
  const kept = [{ file: "a.go", source: "review" }, { file: "b.go", source: "db" }, { file: "b.go", source: "jira" }];
  const d = tagDraftSources({ body: "", comments: [
    { path: "a.go", line: 1, body: "x", findings: [1, 2] },
    { path: "b.go", line: 2, body: "y" },
    { path: "c.go", line: 3, body: "z", findings: [9, "1"] },
  ], dropped: [{ summary: "s", why: "w", findings: [3] }] }, kept);
  assert.deepEqual(d.comments.map((c) => c.sources), [["review", "db"], ["db", "jira"], []]);
  assert.deepEqual(d.dropped[0].sources, ["jira"]);
  assert.equal(tagDraftSources(null, kept), null);
});

test("postable sends GitHub only the review comment fields", () => {
  assert.deepEqual(postable({ path: "a", line: 1, body: "b", sources: ["db"], findings: [1] }), { path: "a", line: 1, side: "RIGHT", body: "b" });
});

test("tagDraftSources: each comment carries the highest severity and importance of the findings it covers", () => {
  const kept = [
    { file: "a.go", source: "review", severity: "low", importance: "nit" },
    { file: "a.go", source: "db", severity: "high", importance: "worth-raising" },
    { file: "b.go", source: "jira", severity: "medium", importance: "blocking" },
    { file: "c.go", source: "review" },
  ];
  const d = tagDraftSources({ body: "", comments: [
    { path: "a.go", line: 1, body: "x", findings: [1, 2] },
    { path: "b.go", line: 2, body: "y" },
    { path: "c.go", line: 3, body: "z", findings: [4] },
  ], dropped: [{ summary: "s", why: "w", findings: [1] }] }, kept);
  assert.deepEqual(d.comments.map((c) => [c.severity, c.importance]), [["high", "worth-raising"], ["medium", "blocking"], [null, null]]);
  assert.deepEqual([d.dropped[0].severity, d.dropped[0].importance], ["low", "nit"]);
});
