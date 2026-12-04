// Tests for carrying the last run's confirmed findings into a new run, so one a finder misses this time is still
// checked again at the head. Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { carriedFindings, earlierConcerns, applyFixCheck } from "../src/carry.mjs";

const prev = [
  { file: "a.go", line: 183, summary: "Adding notes breaks the nightly rebuild of every derived lookup table", blocking: true, source: "db",
    verdict: "CONFIRMED", importance: "blocking", reasoning: "r", citation: "c", correction: null, still_present: true },
  { file: "b.go", line: 10, summary: "label missing", verdict: "PLAUSIBLE", importance: "worth-raising", source: "review" },
  { file: "c.go", line: 1, summary: "nit", verdict: "CONFIRMED", importance: "nit" },
  { file: "d.go", line: 1, summary: "wrong", verdict: "REFUTED", importance: "blocking" },
  { file: "e.go", line: 1, summary: "seen", verdict: "DUPLICATE", importance: "blocking" },
  { file: "f.go", line: 5, summary: "old bot thread", verdict: "CONFIRMED", importance: "blocking", source: "pr-bot", thread: "1" },
];

test("carriedFindings: confirmed or plausible, blocking or worth-raising, verdict fields stripped, marked as carried", () => {
  const out = carriedFindings([{ stamp: "20261123-121829", verified: prev }], []);
  assert.deepEqual(out.map((f) => f.file), ["a.go", "b.go"]);
  assert.equal(out[0].source, "prior-run");
  const { held, verified_at, ...rest } = out[0].carried;
  assert.deepEqual(rest, { run: "20261123-121829", verdict: "CONFIRMED", importance: "blocking", source: "db" });
  assert.equal(held.verdict, "CONFIRMED"); assert.equal(verified_at, null);
  for (const k of ["verdict", "importance", "reasoning", "citation", "still_present"]) assert.equal(out[0][k], undefined);
  assert.equal(out[0].summary, prev[0].summary);
});

test("carriedFindings: a finding verified in an earlier run's low-severity group is not marked grouped in this run", () => {
  const out = carriedFindings([{ stamp: "r", verified: [{ ...prev[1], grouped: true }] }], []);
  assert.equal(out[0].grouped, undefined);
});

test("carriedFindings: one the new run already found (same file, nearby line, similar words) is not carried again", () => {
  const now = [{ file: "a.go", line: 181, summary: "notes column breaks the nightly rebuild of the derived lookup table" }];
  assert.deepEqual(carriedFindings([{ stamp: "r", verified: prev }], now).map((f) => f.file), ["b.go"]);
  const other = [{ file: "a.go", line: 183, summary: "the two text columns grow memory for every customer" }];
  assert.deepEqual(carriedFindings([{ stamp: "r", verified: prev }], other).map((f) => f.file), ["a.go", "b.go"]);
});

test("carriedFindings: nothing to carry from a missing or malformed previous run, and at most max", () => {
  assert.deepEqual(carriedFindings(null, []), []);
  assert.deepEqual(carriedFindings([{ stamp: "r", verified: { not: "an array" } }], []), []);
  assert.equal(carriedFindings([{ stamp: "r", verified: prev }], [], 1).length, 1);
});

test("prompts: a carried finding is checked again at the head; a written rule's breach is never a nit; drafts merge and do not over-praise", async () => {
  const st = await import("../src/stages.mjs");
  const f = { file: "a.go", line: 1, summary: "s", source: "prior-run", carried: { run: "r", verdict: "CONFIRMED", importance: "blocking", source: "db" } };
  assert.match(st.verifyPrompt("U", "H", f, "o", "", null), /previous run/);
  assert.doesNotMatch(st.verifyPrompt("U", "H", { ...f, source: "review", carried: undefined }, "o", "", null), /previous run/);
  for (const p of [st.verifyPrompt("U", "H", f, "o", "", null), st.verifyPrompt("U", "H", { ...f, process: "p" }, "o", "", null)])
    assert.match(p, /written repository rule/);
  const proc = { label: "p", checklist: [], focus: [], outcomes: [{ id: "a", label: "A", when: "w" }], outcomeRules: [], maxFindings: 3 };
  for (const p of [st.draftPrompt("U", "H", [], "o", []),
    st.processDraftPrompt({ url: "U", head: "H", proc, outcome: { label: "A" }, judgement: {}, findings: [], out: "o" })]) {
    assert.match(p, /one change fixes/); assert.match(p, /only partly/);
  }
});

test("carriedFindings: reaches back past a run that missed it, but a newer run's refutation wins", () => {
  const join = { file: "a.go", line: 183, summary: "Adding notes breaks the nightly rebuild of every derived lookup table", verdict: "CONFIRMED", importance: "blocking", source: "db" };
  const runs = [{ stamp: "new", verified: [{ file: "z.go", line: 1, summary: "other", verdict: "REFUTED", importance: "nit" }] }, { stamp: "old", verified: [join] }];
  const out = carriedFindings(runs, []);
  assert.equal(out.length, 1); assert.equal(out[0].carried.run, "old");
  const refuted = [{ stamp: "new", verified: [{ ...join, line: 184, verdict: "REFUTED", importance: "nit" }] }, { stamp: "old", verified: [join] }];
  assert.deepEqual(carriedFindings(refuted, []), []);
  const carriedTwice = [{ stamp: "new", verified: [{ ...join, source: "prior-run", carried: { run: "old", source: "db" } }] }, { stamp: "old", verified: [join] }];
  assert.equal(carriedFindings(carriedTwice, []).length, 1);
});

test("carriedFindings: the earlier verifier's correction travels with the finding", () => {
  const out = carriedFindings([{ stamp: "r", verified: [{ file: "a.go", line: 1, summary: "s t u v", verdict: "CONFIRMED", importance: "blocking", correction: "only on Cloud" }] }], []);
  assert.equal(out[0].carried.correction, "only on Cloud");
});

test("earlierConcerns: blocker and major concerns from earlier runs, newest first, each title once", () => {
  const runs = [
    { stamp: "b", architecture: { concerns: [{ title: "Flag off fails saved report views", severity: "major", why: "w", alternative: "a", refs: ["docs/rules/feature-flags.md"] }] } },
    { stamp: "a", architecture: { concerns: [{ title: "Flag off fails saved report views", severity: "major" }, { title: "minor thing", severity: "minor" }, { title: "Labels belong in the backend", severity: "blocker" }] } },
    { stamp: "c", architecture: { skipped: "x" } },
  ];
  const out = earlierConcerns(runs);
  assert.deepEqual(out.map((c) => [c.run, c.title]), [["b", "Flag off fails saved report views"], ["a", "Labels belong in the backend"]]);
  assert.deepEqual(earlierConcerns(null), []);
});

test("applyFixCheck: a point the check found would break something is replaced by its revision; others stay", () => {
  const j = { blockers: ["drop the prefixes", "add a guard", "rename"] };
  const out = applyFixCheck(j, { points: [{ point: 1, ok: false, problem: "callers need them", revised: "keep the prefixes" }, { point: 2, ok: true }, { point: 9, ok: false, revised: "x" }] });
  assert.deepEqual(out.judgement.blockers, ["keep the prefixes", "add a guard", "rename"]);
  assert.deepEqual(out.judgement.blockers_before_fix_check, ["drop the prefixes", "add a guard", "rename"]);
  assert.equal(out.revised, 1);
  assert.equal(applyFixCheck(j, null).revised, 0); assert.equal(applyFixCheck(j, null).judgement, j);
});

test("prompts: architecture re-checks earlier concerns; the fix check reads callers and flag-off behaviour; db reads every deployment branch", async () => {
  const st = await import("../src/stages.mjs");
  const a = st.architecturePrompt("U", "H", "o", [{ run: "r", title: "Flag off fails saved views", severity: "major", why: "w", alternative: "a" }]);
  assert.match(a, /EARLIER RUNS/); assert.match(a, /Flag off fails saved views/);
  assert.doesNotMatch(st.architecturePrompt("U", "H", "o"), /EARLIER RUNS/);
  const fc = st.fixCheckPrompt("U", "H", ["drop the prefixes"], "o", "Flag off fails saved views");
  assert.match(fc, /git grep/); assert.match(fc, /flag is off/); assert.match(fc, /drop the prefixes/); assert.match(fc, /Flag off fails saved views/);
  assert.match(st.dbPrompt("U", "H", { engines: [] }, "o"), /every deployment/);
});

test("verifyPrompt: a carried finding sees this run's own findings, so the same point in other words is a DUPLICATE", async () => {
  const st = await import("../src/stages.mjs");
  const f = { file: "a.go", line: 1, summary: "s", source: "prior-run", carried: { run: "r", verdict: "CONFIRMED", importance: "blocking", others: ["b.go:2 the stack rests on a closed PR"] } };
  const p = st.verifyPrompt("U", "H", f, "o", "", null);
  assert.match(p, /the stack rests on a closed PR/); assert.match(p, /prior_thread "this run"/);
});

test("carriedFindings: keeps the verdict and the head it was made at, so an unchanged file need not be verified again", async () => {
  const { reusable } = await import("../src/carry.mjs");
  const v = { file: "a.go", line: 1, summary: "s t u v", verdict: "CONFIRMED", importance: "blocking", reasoning: "r", citation: "c", correction: "k" };
  const [c] = carriedFindings([{ stamp: "r", head: "abc1234567", verified: [v] }], []);
  assert.equal(c.carried.verified_at, "abc1234567");
  assert.deepEqual(c.carried.held, { verdict: "CONFIRMED", importance: "blocking", reasoning: "r", citation: "c", correction: "k" });
  // A verdict reused (not verified again) in a later run keeps the head it was really made at.
  const again = { ...v, source: "prior-run", carried: { run: "r", verified_at: "abc1234567", reused: true } };
  assert.equal(carriedFindings([{ stamp: "s", head: "def7654321", verified: [again] }], [])[0].carried.verified_at, "abc1234567");
  const fresh = { ...v, source: "prior-run", carried: { run: "r", verified_at: "abc1234567" } };
  assert.equal(carriedFindings([{ stamp: "s", head: "def7654321", verified: [fresh] }], [])[0].carried.verified_at, "def7654321");

  assert.equal(reusable(c, "abc1234567ffff", () => { throw new Error("not called"); }), true);
  // A blocking verdict is checked again whenever the PR has new commits: a fix can land anywhere.
  assert.equal(reusable(c, "fff", () => []), false);
  const w = { ...c, carried: { ...c.carried, held: { ...c.carried.held, importance: "worth-raising" } } };
  assert.equal(reusable(w, "fff", () => []), true);
  assert.equal(reusable(w, "fff", () => ["a.go"]), false);
  assert.equal(reusable(w, "fff", () => null), false);
  assert.equal(reusable({ ...w, carried: { ...w.carried, verified_at: null } }, "fff", () => []), false);
});

test("reusable: a verdict is checked again when the new commits touch a file it names, not only its own file", async () => {
  const { reusable } = await import("../src/carry.mjs");
  const c = { file: "handler.go", line: 40, summary: "nil deref of req.User", failure_scenario: "the router passes a request without a user",
    carried: { verified_at: "abc1234567", held: { verdict: "CONFIRMED", importance: "worth-raising", reasoning: "router.go:12 never checks User", citation: "handler.go:40" } } };
  assert.equal(reusable(c, "fff", () => ["internal/api/router.go"]), false);
  assert.equal(reusable(c, "fff", () => ["docs/README.md"]), true);
});

test("carriedFindings: no cap when asked for every one, so a delta run, which does not look for them again, loses none", () => {
  const many = Array.from({ length: 11 }, (_, i) => ({ file: `f${i}.go`, line: 1, summary: `distinct finding number ${i} about ${"abcdefghijk"[i]}xyz`,
    verdict: "CONFIRMED", importance: "worth-raising" }));
  assert.equal(carriedFindings([{ stamp: "r", head: "h", verified: many }], []).length, 8);
  assert.equal(carriedFindings([{ stamp: "r", head: "h", verified: many }], [], Infinity).length, 11);
});
