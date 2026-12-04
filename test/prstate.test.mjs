// Tests for the PR-state snapshot: the review history and the PR's own state (never CI), fetched once at the
// start of a run, so the judge decides on what was true then and a replay sees exactly the same.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { gatherPrState, renderPrState } from "../src/prstate.mjs";

const fakeSh = (answers) => async (cmd, args) => {
  const key = args.slice(0, 2).join(" ");
  const a = answers[key];
  if (a instanceof Error) throw a;
  if (a === undefined) throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
  return { stdout: a };
};

test("gatherPrState: reviews and the PR's state, and no CI: passing CI is required to merge anyway, so the review never reads it", async () => {
  const s = await gatherPrState({ sh: fakeSh({
    "api repos/o/r/pulls/7/reviews": '{"user":"ann","state":"APPROVED","submitted_at":"2026-11-01T10:00:00Z","commit_id":"abcdef1234567"}\n',
    "pr view": JSON.stringify({ state: "OPEN", reviewDecision: "APPROVED", baseRefName: "main", labels: [{ name: "db" }] }),
  }), slug: "o/r", num: 7, now: () => 1 });
  assert.equal(s.checks, undefined);
  assert.deepEqual(s.reviews, [{ user: "ann", state: "APPROVED", submitted_at: "2026-11-01T10:00:00Z", commit: "abcdef1234" }]);
  assert.equal(s.reviewDecision, "APPROVED"); assert.deepEqual(s.labels, ["db"]); assert.equal(s.at, 1);
});
test("gatherPrState: a part that cannot be read is recorded as unknown, never an exception", async () => {
  const s = await gatherPrState({ sh: fakeSh({ "api repos/o/r/pulls/7/reviews": new Error("403"), "pr view": new Error("x") }), slug: "o/r", num: 7 });
  assert.equal(s.reviews, null); assert.equal(s.reviewDecision, null);
  assert.match(renderPrState(s), /reviews: unknown/);
});
test("renderPrState: says it is a snapshot, lists every review with its commit, and never shows CI (not even from an old snapshot)", () => {
  const t = renderPrState({ at: Date.UTC(2026, 10, 19, 9, 0), state: "OPEN", reviewDecision: "REVIEW_REQUIRED", baseRefName: "main", labels: [],
    checks: [{ name: "lint", state: "FAILURE", bucket: "fail", workflow: "ci" }],
    reviews: [{ user: "ann", state: "CHANGES_REQUESTED", submitted_at: "2026-11-18T08:00:00Z", commit: "abcdef1234" }] });
  assert.match(t, /snapshot/i); assert.match(t, /do not fetch/i);
  assert.doesNotMatch(t, /lint|checks/);
  assert.match(t, /ann CHANGES_REQUESTED on abcdef1234/);
  const many = renderPrState({ reviews: [1, 2, 3].map(() => ({ user: "bot", state: "COMMENTED", commit: "c1", submitted_at: "t" })).concat([{ user: "bot", state: "APPROVED", commit: "c2", submitted_at: "t2" }]) });
  assert.match(many, /bot COMMENTED ×3 on c1/); assert.match(many, /bot APPROVED on c2/);
  assert.match(renderPrState({ reviews: [] }), /no reviews/);
});

import { judgePrompt, draftPrompt, processJudgePrompt, processReviewPrompt } from "../src/stages.mjs";
import { compactFinding } from "../src/verdicts.mjs";
import { validateProcess } from "../src/process.mjs";
import { readFileSync } from "node:fs";

const finding = { file: "a.go", line: 3, summary: "S", verdict: "CONFIRMED", actual_file: "a.go", actual_line: 3, reasoning: "R", correction: null,
  prior_thread: null, prior_outcome: null, still_present: null, still_present_citation: null, new_information: null, evidence: "" };
test("compactFinding: drops empty fields and an actual_file or actual_line that only repeats the claim", () => {
  assert.deepEqual(compactFinding(finding), { file: "a.go", line: 3, summary: "S", verdict: "CONFIRMED", reasoning: "R" });
  assert.equal(compactFinding({ ...finding, actual_line: 9 }).actual_line, 9);
  assert.equal(compactFinding({ ...finding, still_present: false }).still_present, false);
});
test("judgePrompt: with a snapshot the judge reads it and fetches no reviews; without one it fetches them; never CI", () => {
  const snap = renderPrState({ reviews: [] });
  const t = judgePrompt("URL", [finding], [], "OUT", null, null, null, null, snap);
  assert.ok(t.includes(snap)); assert.doesNotMatch(t, /gh pr checks|pulls\/\{n\}\/reviews/);
  assert.doesNotMatch(t.slice(0, t.indexOf("ALREADY RAISED")), /actual_file|correction|null/);
  assert.doesNotMatch(judgePrompt("URL", [finding], [], "OUT"), /gh pr checks/); assert.match(judgePrompt("URL", [finding], [], "OUT"), /pulls\/\{n\}\/reviews/);
  assert.doesNotMatch(draftPrompt("URL", "H", [finding], "OUT", []), /actual_file|still_present/);
});
test("process prompts: the snapshot goes to the review stage and the judge, and neither reads CI", () => {
  const proc = validateProcess(JSON.parse(readFileSync(new URL("../config/process.example.json", import.meta.url), "utf8")), "ext");
  const snap = renderPrState({ reviews: [] });
  const j = processJudgePrompt({ url: "URL", proc, findings: [finding], alreadyRaised: [], out: "OUT", checklist: [], prState: snap });
  assert.ok(j.includes(snap)); assert.doesNotMatch(j, /gh pr checks/); assert.doesNotMatch(j, /actual_file/);
  const r = processReviewPrompt("URL", "HEAD", proc, "OUT", null, snap);
  assert.ok(r.includes(snap)); assert.doesNotMatch(r, /gh pr checks/);
  assert.doesNotMatch(processReviewPrompt("URL", "HEAD", proc, "OUT", null), /gh pr checks/);
});
test("gatherPrState and renderPrState: the head commit's date, so a post newer than it is one the author has not had time to answer", async () => {
  const s = await gatherPrState({ sh: fakeSh({
    "api repos/o/r/pulls/7/reviews": "",
    "pr view": JSON.stringify({ state: "OPEN", baseRefName: "main", labels: [], commits: [{ committedDate: "2026-11-01T00:00:00Z" }, { committedDate: "2026-11-20T08:00:00Z" }] }),
  }), slug: "o/r", num: 7 });
  assert.equal(s.headCommittedAt, "2026-11-20T08:00:00Z");
  assert.match(renderPrState(s), /head committed at 2026-11-20T08:00:00Z/);
  assert.doesNotMatch(renderPrState({ reviews: [] }), /head committed/);
});
