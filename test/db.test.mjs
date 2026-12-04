// Tests for the database pass's gate and prompt, and for how performance claims are verified.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { classify, dbSection } from "../src/db.mjs";
import { verifyPrompt, groupVerifyPrompt } from "../src/stages.mjs";

const cfg = {
  engines: [{ name: "clickhouse", paths: ["store/**"], content: ["\\bLastSalesDate\\(", "\\bstore\\.Query\\("], guidance: [], notes: "" }],
  ignore: ["**/*_test.*"],
};
const file = (path, added) => ({ path, patch: `@@ -1 +1 @@\n${added.map((l) => `+${l}`).join("\n")}` });

test("classify: a file under an engine's paths matches by path, a call into the read layer from elsewhere is a caller", () => {
  const { engines } = classify([
    file("store/sales.go", ["func LastSalesDate() {}"]),
    file("service/save.go", ["d, err := s.LastSalesDate(ctx)"]),
    file("service/other.go", ["x := 1"]),
  ], cfg);
  assert.equal(engines.length, 1);
  assert.deepEqual(engines[0].files, ["store/sales.go", "service/save.go"]);
  assert.deepEqual(engines[0].callers, ["service/save.go"]);
});

test("classify: only added lines count, and ignored files are never callers", () => {
  const { engines } = classify([
    { path: "service/a.go", patch: "@@\n-d := s.LastSalesDate(ctx)\n x" },
    file("service/a_test.go", ["s.LastSalesDate(ctx)"]),
  ], cfg);
  assert.deepEqual(engines, []);
});

test("dbSection: the read-path checklist is always there, and callers are named apart from the store files", () => {
  const s = dbSection({ engines: [{ name: "clickhouse", files: ["store/sales.go", "service/save.go"], callers: ["service/save.go"], guidance: [], notes: "" }] });
  assert.match(s, /READ PATH/);
  assert.match(s, /per request|per row/);
  assert.match(s, /sort key|index/);
  assert.match(s, /calls? into the database[\s\S]*service\/save\.go/);
});

test("verifyPrompt: a perf or db finding is judged on frequency and scale, not on reachability alone", () => {
  for (const category of ["perf", "performance", "db"]) {
    const p = verifyPrompt("https://x/pull/7", "abc", { file: "a.go", line: 1, severity: "medium", category, summary: "two queries on every save" }, "/tmp/v.json", "");
    assert.match(p, /FREQUENCY/);
    assert.match(p, /SCALE/);
    assert.match(p, /Unknown scale is not/);
    assert.doesNotMatch(p, /REACHABILITY/);
  }
  const bug = verifyPrompt("https://x/pull/7", "abc", { file: "a.go", line: 1, severity: "medium", category: "correctness", summary: "nil" }, "/tmp/v.json", "");
  assert.match(bug, /REACHABILITY/);
  assert.doesNotMatch(bug, /FREQUENCY/);
});

test("groupVerifyPrompt: a grouped perf claim uses the performance questions too", () => {
  const p = groupVerifyPrompt("https://x/pull/7", "abc", [
    { file: "a.go", line: 1, severity: "low", category: "perf", summary: "query in a loop" },
    { file: "b.go", line: 2, severity: "low", category: "test", summary: "no test" },
  ], "/tmp/v.json", "");
  assert.match(p, /REACHABILITY/);
  assert.match(p, /FREQUENCY/);
  assert.match(p, /category perf, performance or db/);
});
