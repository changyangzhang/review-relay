// Tests for the two cost cuts: low-severity findings verified together in one session, and a re-run that reviews
// only the commits since the last run. Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { splitForVerify, mergeGrouped, needsOwnCheck, deltaPlan } from "../src/scope.mjs";
import { groupVerifyPrompt, reviewPrompt, verifyPrompt } from "../src/stages.mjs";

const f = (severity, extra = {}) => ({ file: "a.go", line: 1, severity, summary: `${severity} one`, failure_scenario: "x", ...extra });

test("splitForVerify: high and medium get their own verifier, two or more lows share one", () => {
  const findings = [f("high"), f("low"), f("medium"), f("low"), f("low")];
  assert.deepEqual(splitForVerify(findings, () => null), { each: [0, 2], grouped: [1, 3, 4] });
});

test("splitForVerify: a single low is verified on its own", () => {
  assert.deepEqual(splitForVerify([f("high"), f("low")], () => null), { each: [0, 1], grouped: [] });
});

test("splitForVerify: carried, requirements and process findings, and reused verdicts, are never grouped", () => {
  const findings = [f("low", { carried: { run: "r" } }), f("low", { category: "requirements" }), f("low", { process: "triage" }),
    f("low"), f("low"), f("low")];
  const reused = (i) => (i === 5 ? { verdict: "REFUTED" } : null);
  assert.deepEqual(splitForVerify(findings, reused), { each: [0, 1, 2, 5], grouped: [3, 4] });
});

test("splitForVerify: a finding that is an existing PR thread keeps its own verifier", () => {
  assert.deepEqual(splitForVerify([f("low", { thread: "123" }), f("low"), f("low")], () => null), { each: [0], grouped: [1, 2] });
});

test("splitForVerify: grouping can be turned off", () => {
  assert.deepEqual(splitForVerify([f("low"), f("low")], () => null, { group: false }), { each: [0, 1], grouped: [] });
});

test("mergeGrouped: each verdict goes back to its finding by index; a missing one is an ERROR", () => {
  const findings = [f("high"), f("low", { summary: "one" }), f("low", { summary: "two" })];
  const out = { verdicts: [{ index: 2, verdict: "REFUTED", importance: "nit", reasoning: "r" }, { index: 9, verdict: "CONFIRMED" }] };
  const got = mergeGrouped(findings, [1, 2], out);
  assert.equal(got.get(2).verdict, "REFUTED");
  assert.equal(got.get(2).summary, "two");
  assert.equal(got.get(2).grouped, true);
  assert.equal(got.get(1).verdict, "ERROR");
  assert.match(got.get(1).reasoning, /no verdict/);
  assert.equal(got.size, 2);
});

test("needsOwnCheck: a grouped verdict that turns out blocking is checked again on its own", () => {
  assert.equal(needsOwnCheck({ verdict: "CONFIRMED", importance: "blocking" }), true);
  assert.equal(needsOwnCheck({ verdict: "PLAUSIBLE", importance: "blocking" }), true);
  assert.equal(needsOwnCheck({ verdict: "CONFIRMED", importance: "worth-raising" }), false);
  assert.equal(needsOwnCheck({ verdict: "REFUTED", importance: "blocking" }), false);
});

const base = { lastHead: "aaaa111", head: "bbbb222", isAncestor: true, prLines: 1000, deltaFiles: ["a.go", "b.go"], deltaLines: 120 };

test("deltaPlan: a re-run after new commits reviews only them", () => {
  const p = deltaPlan(base);
  assert.equal(p.run, true);
  assert.equal(p.from, "aaaa111");
  assert.deepEqual(p.files, ["a.go", "b.go"]);
  assert.match(p.reason, /2 files/);
});

test("deltaPlan: a full review when there is no earlier head, the head is the same, or --full is set", () => {
  assert.equal(deltaPlan({ ...base, lastHead: null }).run, false);
  assert.match(deltaPlan({ ...base, head: "aaaa111ffff", lastHead: "aaaa111" }).reason, /same head/);
  assert.match(deltaPlan({ ...base, full: true }).reason, /--full/);
});

test("deltaPlan: a full review after a rebase or force-push, in a stack run, or when the new commits are a big share", () => {
  assert.match(deltaPlan({ ...base, isAncestor: false }).reason, /rebased|force-pushed/);
  assert.match(deltaPlan({ ...base, stack: true }).reason, /stack/);
  assert.match(deltaPlan({ ...base, deltaLines: 500 }).reason, /50%/);
  assert.equal(deltaPlan({ ...base, deltaLines: 400 }).run, true);
  assert.match(deltaPlan({ ...base, deltaFiles: [], deltaLines: 0 }).reason, /no PR file/);
});

test("reviewPrompt: a delta run names the range and keeps the rest of the PR as context only", () => {
  const p = reviewPrompt("https://x/pull/7", "high", "/tmp/f.json", { from: "aaaa111", head: "bbbb222", files: ["a.go", "b.go"] });
  assert.match(p, /git diff aaaa111 bbbb222 -- a\.go b\.go/);
  assert.match(p, /context/i);
  assert.doesNotMatch(reviewPrompt("https://x/pull/7", "high", "/tmp/f.json"), /ONLY THE NEW COMMITS/);
});

test("groupVerifyPrompt: numbers every claim, keeps the verifier's rules, and asks for one verdict per claim", () => {
  const p = groupVerifyPrompt("https://x/pull/7", "bbbb222", [f("low", { summary: "first claim" }), f("low", { summary: "second claim" })], "/tmp/v.json", "(threads)");
  assert.match(p, /CLAIM 1[\s\S]*first claim[\s\S]*CLAIM 2[\s\S]*second claim/);
  assert.match(p, /"verdicts":\[\{"index":1/);
  assert.match(p, /DUPLICATE/);
  assert.match(p, /MECHANISM/);
  assert.match(p, /\(threads\)/);
  assert.match(p, /on its own merits/i);
});

test("verifyPrompt: the shared discussion rules are still in the single verifier", () => {
  const p = verifyPrompt("https://x/pull/7", "bbbb222", f("high"), "/tmp/v.json", "(threads)");
  assert.match(p, /resolved-silently/);
  assert.match(p, /prior_thread "description"/);
});

test("mergeGrouped: an entry with no usable verdict is an ERROR, so the run does not crash on it", () => {
  const findings = [f("low", { summary: "one" }), f("low", { summary: "two" }), f("low", { summary: "three" })];
  const got = mergeGrouped(findings, [0, 1, 2], { verdicts: [{ index: 1, verdict: null }, { index: 2 }, { index: 3, verdict: "MAYBE" }] });
  for (const i of [0, 1, 2]) {
    assert.equal(got.get(i).verdict, "ERROR");
    assert.match(got.get(i).reasoning, /no usable verdict|no verdict/);
  }
});

test("requirementsCarried: a re-run skips the requirements pass only when the run it starts from finished that pass on the same ticket", async () => {
  const { requirementsCarried } = await import("../src/scope.mjs");
  const ok = { delta: { run: true }, ticket: "T", lastTicket: "T", lastRequirements: { findings: [], coverage: [] } };
  assert.equal(requirementsCarried(ok), true);
  assert.equal(requirementsCarried({ ...ok, lastRequirements: null }), false);
  assert.equal(requirementsCarried({ ...ok, lastTicket: "T, edited" }), false);
  assert.equal(requirementsCarried({ ...ok, delta: { run: false } }), false);
  assert.equal(requirementsCarried({ ...ok, ticket: null, lastTicket: null }), false);
});
