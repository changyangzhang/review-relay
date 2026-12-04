import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickEffort, keptByFilters, loadEffortConfig, DEFAULT_CONFIG } from "../src/effort.mjs";

const file = (path, additions, deletions = 0, patch = "") => ({ path, additions, deletions, patch });

test("pickEffort maps the size tiers to an effort", () => {
  assert.equal(pickEffort([file("a.go", 6, 4)]).effort, "low");
  assert.equal(pickEffort([file("a.go", 8, 4)]).effort, "medium");
  assert.equal(pickEffort([file("a.go", 200, 100)]).effort, "medium");
  assert.equal(pickEffort([file("a.go", 301)]).effort, "high");
  assert.equal(pickEffort(Array.from({ length: 21 }, (_, i) => file(`f${i}.go`, 1))).effort, "high");
  assert.equal(pickEffort(Array.from({ length: 51 }, (_, i) => file(`f${i}.go`, 0))).tier, "full");
});

test("lockfiles, build output and @generated files are not counted", () => {
  const p = pickEffort([file("a.go", 5), file("go.sum", 900), file("web/pnpm-lock.yaml", 4000), file("x.min.js", 50),
    file("gen.go", 700, 0, "+// Code generated. @generated")]);
  assert.deepEqual([p.effort, p.lines, p.files], ["low", 5, 1]);
  assert.match(p.reason, /4 generated or filtered file/);
});

test("path filters, risk paths and security paths", () => {
  const cfg = { ...DEFAULT_CONFIG, pathFilters: ["**", "!**/__generated__/**"], riskPaths: ["REVIEW.md"], securityPaths: ["src/auth/**"] };
  assert.equal(keptByFilters("web/__generated__/x.ts", cfg.pathFilters), false);
  assert.equal(keptByFilters("core/a.go", cfg.pathFilters), true);
  assert.equal(pickEffort([file("web/__generated__/x.ts", 5000), file("a.go", 3)], cfg).effort, "low");
  const sec = pickEffort([file("src/auth/check.go", 2)], cfg);
  assert.equal(sec.effort, "high");
  assert.match(sec.reason, /security path src\/auth\/check.go/);
  assert.equal(pickEffort([file("REVIEW.md", 1)], { ...cfg, riskEffort: "xhigh" }).effort, "xhigh");
  assert.equal(pickEffort([file("REVIEW.md", 400)], { ...cfg, riskEffort: "medium" }).effort, "high");
});

test("loadEffortConfig merges tiers over the defaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "effort-"));
  await writeFile(join(dir, "c.json"), JSON.stringify({ tiers: { full: "xhigh" } }));
  const cfg = await loadEffortConfig(join(dir, "c.json"));
  assert.deepEqual(cfg.tiers, { trivial: "low", lite: "medium", full: "xhigh" });
  assert.deepEqual(await loadEffortConfig(join(dir, "missing.json")), DEFAULT_CONFIG);
});

test("test files count at half weight, so thorough tests do not push a change up a tier", () => {
  // The shape of a real PR: 136 lines of code and 179 of tests, 315 in all.
  const p = pickEffort([file("core/store/store_base.go", 53, 17), file("core/store/clone_sql.go", 33, 17), file("core/store/models.go", 16, 0),
    file("core/store/store_attr_test.go", 90), file("core/store/clone_sql_test.go", 71, 16), file("core/store/store_test.go", 2)]);
  assert.equal(p.effort, "medium");
  assert.equal(p.lines, 226);
  assert.match(p.reason, /315 lines/);
  assert.match(p.reason, /179 in tests, counted at half/);
});

test("what counts as a test file, across languages", () => {
  const tests = ["a_test.go", "src/a.test.ts", "src/a.spec.tsx", "web/__tests__/x.js", "test/x.mjs", "pkg/tests/y.py", "test_x.py",
    "x_test.py", "src/test/java/FooTest.java", "pkg/testdata/case.json"];
  for (const t of tests) assert.equal(pickEffort([file(t, 400)]).lines, 200, t);
  for (const c of ["contest.go", "src/latest.ts", "attest/x.go"]) assert.equal(pickEffort([file(c, 400)]).lines, 400, c);
});

test("the weight is configurable, and 1 counts tests in full", () => {
  assert.equal(pickEffort([file("a_test.go", 400)], { ...DEFAULT_CONFIG, testWeight: 1 }).lines, 400);
  assert.equal(pickEffort([file("a_test.go", 400)], { ...DEFAULT_CONFIG, testWeight: 0.25 }).lines, 100);
});
