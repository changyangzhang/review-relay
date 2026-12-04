// Tests for scripts/evals: finding past runs and their recorded prompts, building each agent's cases, the
// comparisons and bars, sampling and the cost estimate. No model is called.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRuns, asTemplate, fill } from "../scripts/evals/lib/runs.mjs";
import { matchByLocation, coin } from "../scripts/evals/lib/match.mjs";
import { sample, estimate, gradeBar } from "../scripts/evals/lib/plan.mjs";
import { AGENTS, agentNamed } from "../scripts/evals/agents/index.mjs";
import { approvalProblems } from "../scripts/evals/agents/approval.mjs";
import { lessonProblems } from "../scripts/evals/agents/lesson.mjs";

const ctx = { slug: "o/r", objectExists: () => true, prFiles: () => new Set(["a.go"]), gitShow: () => null };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "rr-evals-"));
  const run = (pr, dir, files, head = "abcdef1234") => {
    const d = join(root, pr, ...dir);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "progress.log"), `#${pr} title\n  someone · ${head} · effort medium · claude-opus-5-5\n`);
    for (const [n, c] of Object.entries(files)) writeFileSync(join(d, n), typeof c === "string" ? c : JSON.stringify(c));
    return d;
  };
  const verified = [
    { file: "a.go", line: 10, summary: "nil deref", verdict: "CONFIRMED", importance: "blocking", reasoning: "r" },
    { file: "b.go", line: 3, summary: "style", verdict: "REFUTED", importance: "nit", reasoning: "r" },
    { file: "c.go", line: 7, summary: "old", verdict: "DUPLICATE", importance: "nit", prior_thread: "t1", still_present: "true" },
  ];
  const judge = { recommendation: "wait", confidence: "high", reasoning: "the nil deref", risk: { level: "medium" } };
  const draft = { body: "Body", comments: [{ path: "a.go", line: 10, body: "nil" }] };
  const approval = { if_posted: "Fine once the comment above is fixed.", if_not_posted: "The change is small and safe." };
  const trace = [{ kind: "stage_end", stage: "judge", ok: true, cost: 0.4 }, { kind: "stage_end", stage: "verify 1/3 a.go", ok: true, cost: 0.3 }].map((e) => JSON.stringify(e)).join("\n");
  const prState = { at: 1, checks: [{ name: "lint", bucket: "fail", state: "FAILURE" }], reviews: [], state: "OPEN", labels: [] };
  run("100", [], { "verified.json": verified, "judge.json": judge, "draft.json": draft, "approval.json": approval, "discussion.txt": "THREADS", "trace.jsonl": trace, "pr-state.json": prState });
  const fetched = { stage: "judge", model: "claude-opus-5-5", effort: "medium", maxTurns: 60, out: "/r/103/judge.json", prompt: "Decide. Gather the rest yourself: gh pr checks URL. Write /r/103/judge.json" };
  run("103", [], { "verified.json": verified, "judge.json": judge, "prompts.jsonl": JSON.stringify(fetched) });
  const rec = { stage: "db", model: "claude-opus-5-5", effort: "medium", maxTurns: 80, out: "/somewhere/runs/101/db.json", prompt: "Review the DATABASE side. Write /somewhere/runs/101/db.json now." };
  run("101", ["archive", "20261101-120000"], { "prompts.jsonl": JSON.stringify(rec) + "\n{torn", "db.json": { findings: [{ file: "m.sql", line: 4, summary: "lock" }] } });
  run("102", [], { "judge.json": judge }, "fedcba9876");      // no verified.json: no judge case
  return root;
}

test("findRuns: top-level and archived runs, with header, recorded prompts (torn lines skipped) and stage costs", () => {
  const runs = findRuns(fixture());
  assert.deepEqual(runs.map((r) => r.id).sort(), ["100/latest", "101/20261101-120000", "102/latest", "103/latest"]);
  const r100 = runs.find((r) => r.pr === "100");
  assert.deepEqual([r100.head, r100.effort, r100.model], ["abcdef1234", "medium", "claude-opus-5-5"]);
  assert.equal(r100.costs.judge.cost, 0.4);
  assert.equal(runs.find((r) => r.pr === "101").prompts.db.stage, "db");
});
test("a recorded prompt becomes a template: its out path is replaced everywhere it appears", () => {
  const t = asTemplate({ out: "/x/db.json", prompt: "write /x/db.json; again /x/db.json" });
  assert.equal(fill(t, "/e/out.json"), "write /e/out.json; again /e/out.json");
});
test("every agent builds cases from the fixture without throwing; each case's template has the output placeholder", () => {
  const runs = findRuns(fixture());
  for (const a of AGENTS) for (const run of runs) for (const c of a.cases(run, ctx, "auto")) {
    assert.ok(c.template.includes("{{OUT}}"), `${a.name} ${c.id}`);
    assert.ok(c.baseline != null && c.pr && c.head, `${a.name} ${c.id}`);
  }
});
test("verify: rebuilt from verified.json with the run's discussion; compares keep/drop and flags a dropped blocking finding", () => {
  const verify = agentNamed("verify");
  const run = findRuns(fixture()).find((r) => r.pr === "100");
  const cs = verify.cases(run, ctx, "auto");
  assert.equal(cs.length, 3);
  assert.ok(cs[0].template.includes("THREADS") && cs[0].template.includes("nil deref"));
  assert.equal(cs[0].baseline.verdict, "CONFIRMED"); assert.equal("verdict" in cs[0].baseline && !cs[0].template.includes("reasoning: r"), true);
  assert.equal(cs[0].baselineCost, 0.3);
  const lost = verify.compare(cs[0], { verdict: "REFUTED", importance: "nit" });
  assert.equal(lost.lostBlocking, true); assert.equal(lost.sameKeep, false);
  const s = verify.summarize([lost, verify.compare(cs[1], { verdict: "REFUTED" }), verify.compare(cs[2], { verdict: "DUPLICATE" })]);
  assert.equal(s.metrics.lostBlocking, 1);
  assert.deepEqual(s.bars.map((b) => b.pass), [false, false]);
});
test("judge: approve and approve-with-comments are the same side; wait turning into a merge fails the bar", () => {
  const judge = agentNamed("judge");
  const [c] = judge.cases(findRuns(fixture()).find((r) => r.pr === "100"), ctx, "auto");
  assert.ok(c.template.includes("nil deref") && !c.template.includes("style"));   // only kept findings reach the judge
  const flipped = judge.compare(c, { recommendation: "approve-with-comments", risk: { level: "medium" } });
  assert.equal(flipped.waitToMerge, true);
  assert.equal(judge.compare({ baseline: { recommendation: "approve" } }, { recommendation: "approve-with-comments" }).sameSide, true);
  assert.equal(judge.summarize([flipped]).bars.find((b) => /wait/.test(b.name)).pass, false);
  assert.equal(judge.cases(findRuns(fixture()).find((r) => r.pr === "102"), ctx, "auto").length, 0);
  assert.match(c.template, /PR STATE \(a snapshot/); assert.doesNotMatch(c.template, /fail\s+lint|gh pr checks/);   // a snapshot with checks is shown without them
  // No snapshot means a judge that fetched CI and reviews itself: neither rebuilt nor its recorded prompt is replayed.
  assert.equal(judge.cases(findRuns(fixture()).find((r) => r.pr === "103"), ctx, "auto").length, 0);
});
test("draft: comments matched by file and line within 3", () => {
  const draft = agentNamed("draft");
  const [c] = draft.cases(findRuns(fixture()).find((r) => r.pr === "100"), ctx, "auto");
  assert.equal(draft.compare(c, { body: "B", comments: [{ path: "a.go", line: 12, body: "x" }] }).matched, 1);
  const far = draft.compare(c, { body: "B", comments: [{ path: "a.go", line: 20, body: "x" }] });
  assert.deepEqual([far.matched, far.missed, far.extra], [0, 1, 1]);
  assert.equal(draft.summarize([far]).bars[0].pass, false);
});
test("approval: the rules checked in code", () => {
  assert.deepEqual(approvalProblems({ if_posted: "Good to merge.", if_not_posted: "The change is small and safe." }), []);
  assert.match(approvalProblems({ if_posted: "CI is green.", if_not_posted: "Safe." }).join(), /CI/);
  assert.match(approvalProblems({ if_posted: "All checks pass.", if_not_posted: "Safe." }).join(), /CI/);
  assert.deepEqual(approvalProblems({ if_posted: "The sort only checks cmp < 0.", if_not_posted: "It runs after the access checks." }), []);
  assert.match(approvalProblems({ if_posted: "Ok.", if_not_posted: "See the comments above." }).join(), /cannot see/);
  assert.match(approvalProblems({ if_posted: "Ok.", if_not_posted: "The remaining points are small." }).join(), /cannot see/);
  assert.deepEqual(approvalProblems({ if_posted: "Ok.", if_not_posted: "The doc comment matches the behaviour." }), []);
  assert.match(approvalProblems({ if_posted: "Ok." }).join(), /if_not_posted missing/);
  assert.match(approvalProblems({ if_posted: "One. Two. Three. Four. Five.", if_not_posted: "Ok." }).join(), /5 sentences/);
});
test("db: recorded prompts only, from an archived run; findings compared by location", () => {
  const db = agentNamed("db");
  const [c] = db.cases(findRuns(fixture()).find((r) => r.pr === "101"));
  assert.equal(c.source, "recorded"); assert.equal(c.template, "Review the DATABASE side. Write {{OUT}} now.");
  assert.equal(db.compare(c, { findings: [{ file: "m.sql", line: 6 }] }).matched, 1);
});
test("lessonProblems: a missing file, a line past the end, and a name the file does not have", () => {
  const files = { "a.go": "package a\nfunc Real() {}\n" };
  const show = (sha, p) => files[p]?.split("\n") ?? null;
  const page = { source: { blobBase: "https://github.com/o/r/blob/abc" }, phases: [{ steps: [{ title: "s", pr: true, where: [
    { path: "a.go", line: 2, text: "a.go:2 Real" }, { path: "a.go", line: 2, text: "a.go:2 inventedFn" }, { path: "a.go", line: 99, text: "x" },
    { path: "gone.go", line: 1, text: "y" }, { code: "BareName" }] }] }] };
  const r = lessonProblems(page, { show, diffFiles: new Set(["a.go"]) });
  assert.equal(r.cites, 4);
  assert.deepEqual(r.problems.map((p) => p.split(" ")[0]), ["a.go:2", "no", "no"]);
});
test("matchByLocation pairs each baseline item once, nearest first", () => {
  const m = matchByLocation([{ file: "a", line: 10 }, { file: "a", line: 12 }], [{ file: "./a", line: 11 }, { file: "a", line: 40 }], { window: 5 });
  assert.equal(m.matched.length, 1); assert.equal(m.missed.length, 1); assert.equal(m.extra.length, 1);
});
test("sample: must-include first, then round-robin across PRs within each stratum", () => {
  const mk = (pr, s, must = false) => ({ id: `${pr}${s}${Math.random()}`, pr, s, must });
  const cases = [mk("1", "X", true), mk("2", "X"), mk("2", "X"), mk("2", "X"), mk("3", "Y"), mk("3", "Y"), mk("4", "Y")];
  const got = sample(cases, 5, { stratum: (c) => c.s, mustInclude: (c) => c.must });
  assert.equal(got[0].must, true);
  assert.equal(got.length, 5);
  assert.deepEqual(got.slice(1).map((c) => c.s), ["X", "Y", "X", "Y"]);
  assert.deepEqual([...new Set(got.filter((c) => c.s === "Y").map((c) => c.pr))].sort(), ["3", "4"]);
});
test("estimate scales each case's recorded cost by the price ratio; gradeBar allows one clear loss in three", () => {
  assert.equal(estimate([{ baselineCost: 1, baselineModel: "claude-opus-5-5" }], "claude-sonnet-5-5"), 0.6);
  assert.equal(estimate([{ baselineCost: null, baselineModel: "claude-opus-5-5" }], "claude-opus-5-5", 2), 1);
  assert.equal(gradeBar([{ prefer: "baseline", margin: "clear" }, { prefer: "tie" }, { prefer: "candidate" }]).pass, true);
  assert.equal(gradeBar([{ prefer: "baseline", margin: "clear" }, { prefer: "baseline", margin: "clear" }, { prefer: "tie" }]).pass, false);
  assert.equal(coin("x"), coin("x"));
});
test("approvalPrompt: a hard sentence limit, and if_not_posted says nothing about what the review found", async () => {
  const { approvalPrompt } = await import("../src/stages.mjs");
  const t = approvalPrompt("URL", { reasoning: "R" }, { body: "B", comments: [], dropped: [] }, "OUT");
  assert.match(t, /at most 4 sentences/);
  assert.match(t, /remaining points/);
  assert.match(t, /nits/);
});
