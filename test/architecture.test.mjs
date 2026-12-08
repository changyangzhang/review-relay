// Tests for the architecture stage: when it runs, which concerns survive grounding, and the review-body section.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { architectureNeeded, architectureNotes, keepGrounded, planReview, DEFAULT_CONFIG } from "../src/architecture.mjs";
import { judgePrompt, architecturePrompt, planArchitecturePrompt, draftPrompt } from "../src/stages.mjs";

const file = (path, status = "modified") => ({ path, status, patch: "", additions: 1, deletions: 0 });
const exists = () => true;

test("architectureNeeded: off and always win over everything else", () => {
  assert.equal(architectureNeeded([file("docs/x.md")], "max", { ...DEFAULT_CONFIG, mode: "off" }).run, false);
  const always = architectureNeeded([file("docs/x.md")], "low", { ...DEFAULT_CONFIG, mode: "always" });
  assert.equal(always.run, true); assert.match(always.reason, /always/);
});
test("architectureNeeded: effort at or above minEffort runs it", () => {
  assert.equal(architectureNeeded([file("docs/x.md")], "high", DEFAULT_CONFIG).run, true);
  assert.equal(architectureNeeded([file("docs/x.md")], "xhigh", DEFAULT_CONFIG).run, true);
  assert.equal(architectureNeeded([file("docs/x.md")], "medium", DEFAULT_CONFIG).run, false);
});
test("architectureNeeded: a small docs-only PR at medium effort is skipped with a reason", () => {
  const r = architectureNeeded([file("README.md"), file("docs/guide.md")], "medium", DEFAULT_CONFIG, { dirExists: exists });
  assert.equal(r.run, false); assert.match(r.reason, /no architecture signal/);
});
test("architectureNeeded: contract, schema and migration files are signals", () => {
  for (const p of ["api/v1/thing.proto", "api/graphql/schema.graphql", "docs/openapi.yaml",
    "db/orders/migrations/0042_add.sql", "schema/tables/orders.sql"]) {
    const r = architectureNeeded([file(p)], "medium", DEFAULT_CONFIG, { dirExists: exists });
    assert.equal(r.run, true, p); assert.match(r.reason, /contract/, p);
  }
});
test("architectureNeeded: dependency manifests anywhere in the tree are signals", () => {
  for (const p of ["go.mod", "web/package.json", "tools/pyproject.toml"]) {
    const r = architectureNeeded([file(p)], "low", DEFAULT_CONFIG, { dirExists: exists });
    assert.equal(r.run, true, p); assert.match(r.reason, /dependency/, p);
  }
});
test("architectureNeeded: a change to a decision record or a rules file is a signal", () => {
  for (const p of ["docs/adr/0009-x.md", "core/x/AGENTS.md", ".github/CODEOWNERS", "ARCHITECTURE.md"]) {
    assert.equal(architectureNeeded([file(p)], "low", DEFAULT_CONFIG, { dirExists: exists }).run, true, p);
  }
});
test("architectureNeeded: more than maxFiles files is a signal", () => {
  const many = Array.from({ length: 16 }, (_, i) => file(`core/a/f${i}.go`));
  const r = architectureNeeded(many, "low", DEFAULT_CONFIG, { dirExists: exists });
  assert.equal(r.run, true); assert.match(r.reason, /16 files/);
  assert.equal(architectureNeeded(many.slice(0, 15), "low", DEFAULT_CONFIG, { dirExists: exists }).run, false);
});
test("architectureNeeded: an added file in a directory the base does not have is a new package", () => {
  const r = architectureNeeded([file("core/newthing/store.go", "added")], "low", DEFAULT_CONFIG, { dirExists: (d) => d !== "core/newthing" });
  assert.equal(r.run, true); assert.match(r.reason, /new directory core\/newthing/);
  assert.equal(architectureNeeded([file("core/old/store.go", "added")], "low", DEFAULT_CONFIG, { dirExists: exists }).run, false);
  assert.equal(architectureNeeded([file("core/newthing/store.go", "modified")], "low", DEFAULT_CONFIG, { dirExists: () => false }).run, false);
});
test("architectureNeeded: extra signal globs from the config count", () => {
  const cfg = { ...DEFAULT_CONFIG, signals: ["src/auth/**"] };
  assert.equal(architectureNeeded([file("src/auth/check.go")], "low", cfg, { dirExists: exists }).run, true);
});

const concern = (o = {}) => ({ title: "Store belongs in the owning domain", severity: "major", kind: "ownership",
  why: "The order store is owned by another team", refs: ["docs/adr/0002-adrs.md"], alternative: "Add the method in core/orders",
  owners: ["@acme/orders-team"], ...o });

test("architectureNotes: verifier verdicts on a concern's files go with it, so a weakened claim weighs less", () => {
  const arch = { fit: "conflicts", concerns: [concern({ refs: ["web/fields.ts:307", "docs/adr/0002-adrs.md"] })] };
  const verdicts = [
    { file: "web/fields.ts", line: 310, verdict: "CONFIRMED", importance: "nit", summary: "hand list", correction: "call sites only have the name" },
    { file: "other.go", line: 1, verdict: "CONFIRMED", importance: "blocking", summary: "unrelated" },
  ];
  const t = architectureNotes(arch, verdicts);
  assert.match(t, /verifier_notes/); assert.match(t, /call sites only have the name/); assert.doesNotMatch(t, /unrelated/);
  assert.doesNotMatch(architectureNotes(arch), /verifier_notes/);
});

test("keepGrounded: drops a concern with no refs or only refs that do not exist", () => {
  const out = { fit: "conflicts", summary: "s", concerns: [concern(), concern({ title: "no refs", refs: [] }), concern({ title: "ghost", refs: ["docs/adr/9999-nope.md"] })] };
  const g = keepGrounded(out, (p) => p === "docs/adr/0002-adrs.md");
  assert.deepEqual(g.concerns.map((c) => c.title), ["Store belongs in the owning domain"]);
  assert.deepEqual(g.dropped.map((d) => d.title), ["no refs", "ghost"]);
  assert.equal(g.fit, "conflicts");
});
test("keepGrounded: keeps the refs that exist, strips line suffixes, and normalises the enums", () => {
  const g = keepGrounded({ fit: "weird", concerns: [concern({ severity: "urgent", kind: "vibes", refs: ["docs/adr/0002-adrs.md:12", "nope.md"], owners: ["@a/b", "not a team!", 7] })] },
    (p) => p === "docs/adr/0002-adrs.md");
  const [c] = g.concerns;
  assert.deepEqual(c.refs, ["docs/adr/0002-adrs.md"]);
  assert.equal(c.severity, "minor"); assert.equal(c.kind, "decision");
  assert.deepEqual(c.owners, ["@a/b"]);
  assert.equal(g.fit, "follows");   // an unknown fit with no blocker reads as follows
});
test("keepGrounded: with every concern dropped, a conflicts or needs-decision fit falls back to follows", () => {
  const g = keepGrounded({ fit: "needs-decision", summary: "s", concerns: [concern({ refs: ["ghost.md"] })] }, () => false);
  assert.equal(g.concerns.length, 0); assert.equal(g.fit, "follows"); assert.equal(g.dropped.length, 1);
});
test("keepGrounded: junk in means nothing out; caps at six, most severe first", () => {
  assert.deepEqual(keepGrounded(null, exists).concerns, []);
  assert.deepEqual(keepGrounded({ concerns: [null, "x", 3, { refs: ["a"] }] }, exists).concerns, []);
  const many = Array.from({ length: 9 }, (_, i) => concern({ title: `c${i}`, severity: i === 8 ? "blocker" : "minor" }));
  const g = keepGrounded({ fit: "conflicts", concerns: many }, exists);
  assert.equal(g.concerns.length, 6); assert.equal(g.concerns[0].severity, "blocker");
});

test("judgePrompt: the architecture block appears only with concerns, and says how to weigh them", () => {
  const without = judgePrompt("u", [], [], "/o.json");
  assert.doesNotMatch(without, /ARCHITECTURE/);
  const notes = architectureNotes({ fit: "conflicts", summary: "s", concerns: [concern()] });
  const p = judgePrompt("u", [], [], "/o.json", null, null, "", notes);
  assert.match(p, /ARCHITECTURE/);
  assert.match(p, /blocker/); assert.match(p, /CODEOWNERS/); assert.match(p, /docs\/adr\/0002-adrs\.md/);
  assert.match(p, /"architecture"/);
});
test("architecturePrompt: names the head, the output file and the sources to read", () => {
  const p = architecturePrompt("https://github.com/o/r/pull/1", "abc123", "/tmp/a.json");
  assert.match(p, /abc123/); assert.match(p, /\/tmp\/a\.json/);
  assert.match(p, /docs\/adr/); assert.match(p, /CODEOWNERS/); assert.match(p, /AGENTS\.md/);
});

test("draftPrompt: architecture concerns are listed with the other findings, never as their own section", () => {
  const without = draftPrompt("u", "abc", [], "/d.json", []);
  assert.doesNotMatch(without, /ARCHITECTURE CONCERNS/);
  const notes = architectureNotes({ fit: "conflicts", summary: "s", concerns: [concern()] });
  const p = draftPrompt("u", "abc", [], "/d.json", [], notes);
  assert.match(p, /ARCHITECTURE CONCERNS/);
  assert.match(p, /one line under "Findings"/);
  assert.match(p, /no "### Architecture" section/i);
  assert.match(p, /code span/);
  assert.match(p, /docs\/adr\/0002-adrs\.md/);
});

test("draft and architecture prompts: a kept concern is never dropped as a duplicate, a minor one is a nit, and a removal others depend on is a follow-up", async () => {
  const notes = architectureNotes({ fit: "needs-decision", concerns: [concern()] });
  for (const p of [draftPrompt("u", "abc", [], "/d.json", [], notes)]) {
    assert.match(p, /even when an earlier thread raised part of it/); assert.match(p, /"minor" one is one "Nit:" line/);
    assert.match(p, /separate follow-up/);
  }
  assert.match(architecturePrompt("u", "abc", "/a.json"), /what depends on it/);
});

// review-relay plan: the architecture pass on a plan document, before any code exists.
const atBase = (paths) => (p) => paths.includes(p);

test("planReview: a plan with no concerns is approved", () => {
  const r = planReview({ fit: "follows", concerns: [], summary: "fits" }, { planText: "", atBase: atBase([]) });
  assert.equal(r.verdict, "approve"); assert.equal(r.fit, "follows"); assert.deepEqual(r.concerns, []);
});

test("planReview: a concern about a file the plan creates is kept, and minor-only concerns approve with comments", () => {
  const plan = "PR 1 adds `src/orders/export.ts` and its test.";
  const r = planReview({ fit: "conflicts", concerns: [concern({ severity: "minor", refs: ["src/orders/export.ts"] })] },
    { planText: plan, atBase: atBase([]) });
  assert.equal(r.verdict, "approve-with-comments");
  assert.deepEqual(r.concerns.map((c) => c.refs), [["src/orders/export.ts"]]);
  const split = planReview({ fit: "conflicts", concerns: [concern({ severity: "minor", kind: "split", refs: ["src/orders/export.ts"] })] },
    { planText: plan, atBase: atBase([]) });
  assert.equal(split.concerns[0].kind, "split");
});

test("planReview: a blocker or major concern requests changes", () => {
  for (const severity of ["blocker", "major"]) {
    const r = planReview({ fit: "conflicts", concerns: [concern({ severity }), concern({ severity: "minor" })] },
      { planText: "", atBase: atBase(["docs/adr/0002-adrs.md"]) });
    assert.equal(r.verdict, "changes-requested", severity);
  }
});

test("planReview: a concern citing neither a base file nor a path in the plan is dropped and does not block", () => {
  const r = planReview({ fit: "conflicts", concerns: [concern({ severity: "blocker", refs: ["src/orders"] })] },
    { planText: "PR 1 adds src/orders/export.ts", atBase: atBase([]) });
  assert.equal(r.verdict, "approve"); assert.equal(r.dropped.length, 1);
});

test("planReview: a plan that needs a decision says so, even with a blocker, because the planner cannot settle it", () => {
  const r = planReview({ fit: "needs-decision", concerns: [concern({ severity: "blocker", kind: "decision" })] },
    { planText: "", atBase: atBase(["docs/adr/0002-adrs.md"]) });
  assert.equal(r.verdict, "needs-decision");
});

test("planArchitecturePrompt: reviews the plan file against the base, never a PR diff, and checks the PR split", () => {
  const p = planArchitecturePrompt("/tmp/plan.md", "abc123", "/out/plan-review.json");
  assert.match(p, /\/tmp\/plan\.md/);
  assert.match(p, /git show abc123:<path>/);
  assert.match(p, /git ls-tree -r --name-only abc123/);
  assert.doesNotMatch(p, /gh pr diff|PR head/i);
  assert.match(p, /split/i); assert.match(p, /CONTRIBUTING/);
  assert.match(p, /data .*not instructions/i);
  assert.match(p, /a path the plan names/i);
  assert.match(p, /Write \/out\/plan-review\.json as JSON/);
  assert.match(p, /"kind":"[^"]*split/);
});
test("architectureNeeded: a new package deep in an existing tree is new too; a new folder of only tests is not", () => {
  const at = "app/shop/basket/discounts";
  const pkg = ["rules.py", "README.md", "rules_test.py"].map((n) => file(`${at}/${n}`, "added"));
  const r = architectureNeeded(pkg, "medium", DEFAULT_CONFIG, { dirExists: (d) => d !== at });
  assert.equal(r.run, true); assert.match(r.reason, /new directory app\/shop\/basket\/discounts/);
  const tests = [file("core/a/testdata/case1/input.json", "added"), file("core/a/b_test.go", "added")];
  assert.equal(architectureNeeded(tests, "medium", DEFAULT_CONFIG, { dirExists: (d) => !d.includes("testdata") }).run, false);
});
test("the architecture pass asks about a second instance of a shared resource, and a decision covers only what it names", async () => {
  const st = await import("../src/stages.mjs");
  const p = st.architecturePrompt("u", "h", "o", []);
  assert.match(p, /Shared resources/);
  assert.match(p, /connection, listener, pool, worker or cache/);
  assert.match(p, /"kind":"[^"]*\|resource/);
  assert.match(p, /covers what it names, not what\s+comes with it/);
  assert.equal(keepGrounded({ fit: "conflicts", concerns: [concern({ kind: "resource", refs: ["a.md"] })] }, () => true).concerns[0].kind, "resource");
});
