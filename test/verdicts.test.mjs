// Tests for the split of verified findings into what the draft and judge see, and the shared SDK options.
// Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { draftChecked, needsDraft, splitVerdicts, stillPresent } from "../src/verdicts.mjs";
import { draftPrompt } from "../src/stages.mjs";
import { MUTATING, stageOptions } from "../src/sdk-options.mjs";

const v = (verdict, extra = {}) => ({ file: "a.go", line: 1, summary: `${verdict} one`, importance: "nit", verdict, ...extra });

test("splitVerdicts: CONFIRMED and PLAUSIBLE are kept; REFUTED, ERROR and DUPLICATE are not", () => {
  const { kept } = splitVerdicts([v("CONFIRMED"), v("PLAUSIBLE"), v("REFUTED"), v("ERROR"), v("DUPLICATE")]);
  assert.deepEqual(kept.map((x) => x.verdict), ["CONFIRMED", "PLAUSIBLE"]);
});
test("splitVerdicts: a DUPLICATE is already raised, with still_present read from a boolean or the string", () => {
  const { alreadyRaised } = splitVerdicts([v("DUPLICATE", { prior_thread: "t1", prior_outcome: "open", still_present: "true" }), v("DUPLICATE", { prior_thread: "t2", still_present: false })]);
  assert.deepEqual(alreadyRaised.map((x) => [x.prior_thread, x.still_present]), [["t1", true], ["t2", false]]);
  assert.equal(stillPresent({ still_present: true }), true);
  assert.equal(stillPresent({ still_present: "false" }), false);
});
test("needsDraft: a run drafts when something survived or architecture has concerns", () => {
  assert.equal(needsDraft({ trigger: "cli", kept: [v("CONFIRMED")], archNotes: null }), true);
  assert.equal(needsDraft({ trigger: "viewer", kept: [], archNotes: "- one concern" }), true);
  assert.equal(needsDraft({ trigger: "cli", kept: [], archNotes: null }), false);
});
test("needsDraft: a review-loop hook run never drafts, since the loop fixes the code and posts nothing", () => {
  assert.equal(needsDraft({ trigger: "hook", kept: [v("CONFIRMED")], archNotes: "- one concern" }), false);
});
test("draftChecked: what the run checked and found sound, with the ticket key and counts but never its text", () => {
  const t = draftChecked({
    jira: { issues: [{ key: "AB-1" }] },
    reqOut: { coverage: [{ requirement: "secret ticket wording", status: "met" }, { requirement: "x", status: "met" }, { requirement: "y", status: "unmet" }] },
    archOut: { fit: "follows", concerns: [] },
    dbOut: { findings: [] },
  });
  assert.match(t, /AB-1: 2 of 3 requirements met/);
  assert.doesNotMatch(t, /secret ticket wording/);
  assert.match(t, /architecture: follows/);
  assert.match(t, /database pass: no findings/);
});
test("draftChecked: empty when no side stage ran; a database pass with findings is not called sound", () => {
  assert.equal(draftChecked({}), "");
  assert.doesNotMatch(draftChecked({ dbOut: { findings: [{ summary: "lock" }] } }), /database/);
});
test("draftPrompt: a short body, what looks good then one line per finding worth raising, no nits", () => {
  const p = draftPrompt("u", "abc", [v("CONFIRMED")], "/d.json", [], "", "- AB-1: 2 of 2 requirements met");
  assert.match(p, /AB-1: 2 of 2 requirements met/);
  assert.match(p, /\*\*Looks good\*\*/);
  assert.match(p, /\*\*Findings\*\*/);
  assert.match(p, /blocking or worth-raising/);
  assert.match(p, /nit/);
  assert.match(p, /test/);
});
test("stageOptions: the read-only defaults every stage and every eval replay share", () => {
  const o = stageOptions({ cwd: "/repo", model: "m", effort: "high", maxTurns: 7 });
  assert.equal(o.permissionMode, "bypassPermissions");
  assert.equal(o.persistSession, false);
  assert.deepEqual(o.mcpServers, {}); assert.equal(o.strictMcpConfig, true);
  assert.deepEqual(o.settingSources, ["user", "project", "local"]);
  for (const t of ["Bash(gh pr review:*)", "Bash(gh pr merge:*)", "Bash(gh api:*--method POST*)", "Skill(review-relay)"]) assert.ok(o.disallowedTools.includes(t));
  assert.equal(o.disallowedTools, MUTATING);
  assert.deepEqual([o.cwd, o.model, o.effort, o.maxTurns], ["/repo", "m", "high", 7]);
});

test("a true claim that needs a product or design decision is not refuted: it is kept with decision_needed for the judge and the draft", async () => {
  const st = await import("../src/stages.mjs");
  const f = { file: "a.go", line: 1, severity: "medium", summary: "s", failure_scenario: "x" };
  for (const p of [st.verifyPrompt("u", "h", f, "o", "", null), st.verifyPrompt("u", "h", { ...f, process: "p" }, "o", "", null)]) {
    assert.match(p, /TRUE BUT A DECISION/); assert.match(p, /"decision_needed"/); assert.match(p, /not REFUTED/);
  }
  assert.match(st.judgePrompt("u", [], [], "o"), /decision_needed/);
  assert.match(st.draftPrompt("u", "h", [], "o", []), /decision_needed/);
  const { kept } = splitVerdicts([v("CONFIRMED", { decision_needed: "Should old prices expire? pricing team" })]);
  assert.equal(kept.length, 1);
});

test("CI: passing it is required to merge anyway, so no stage reads it and nothing posted mentions it", async () => {
  const st = await import("../src/stages.mjs");
  const proc = { label: "p", checklist: [], focus: [], maxFindings: 5, outcomes: [{ id: "a", label: "A", when: "w" }], outcomeRules: [], reader: "r", approve: true };
  for (const p of [st.judgePrompt("u", [], [], "o"), st.processJudgePrompt({ url: "u", proc, findings: [], alreadyRaised: [], out: "o" }), st.processReviewPrompt("u", "h", proc, "o", "", null)]) {
    assert.doesNotMatch(p, /gh pr checks|"ci":/); assert.match(p, /CI is not part of this review/);
  }
  for (const p of [st.draftPrompt("u", "h", [], "o", []), st.processDraftPrompt({ url: "u", head: "h", proc, outcome: proc.outcomes[0], judgement: {}, findings: [], out: "o" })]) {
    assert.match(p, /Never mention CI/);
  }
});

test("draftChecked: an architecture that does not simply follow, or has a blocker or major concern, is not offered as sound", () => {
  assert.doesNotMatch(draftChecked({ archOut: { fit: "needs-decision", concerns: [] } }), /architecture/);
  assert.doesNotMatch(draftChecked({ archOut: { fit: "conflicts", concerns: [] } }), /architecture/);
  assert.doesNotMatch(draftChecked({ archOut: { fit: "follows", concerns: [{ severity: "major" }] } }), /architecture/);
  assert.match(draftChecked({ archOut: { fit: "follows", concerns: [{ severity: "minor" }] } }), /architecture: follows/);
});

test("the draft asks the author plain questions; a call for anyone else goes to the reviewer, never into the posted text", async () => {
  const st = await import("../src/stages.mjs");
  const p = st.draftPrompt("u", "h", [], "o", []);
  assert.match(p, /posted by the reviewer for the author to read/);
  assert.match(p, /never addressed to a team, a code owner or\s+the reviewer/);
  assert.match(p, /"for_reviewer":\[\{"question"/);
  assert.doesNotMatch(p, /addressed to\s+who decides/);
});

test("a verifier does not let a stated decision swallow a cost the description does not name", async () => {
  const st = await import("../src/stages.mjs");
  const p = st.verifyPrompt("u", "h", { file: "a.go", line: 1, summary: "s" }, "o", "[description] x");
  assert.match(p, /A stated decision covers\s+what it names, not what comes with it/);
  assert.match(p, /that cost is\s+the material addition below, not a DUPLICATE/);
});

test("settleRecommendation: 'with comments' only when the review posts something for the author, and the other way round", async () => {
  const { settleRecommendation } = await import("../src/verdicts.mjs");
  const empty = { body: "Adds a counter.\n\n**Looks good**\n- tests", comments: [] };
  const withFinding = { body: "Adds a counter.\n\n**Findings**\n- **worth-raising** `a.go:3` x", comments: [] };
  const a = settleRecommendation({ recommendation: "approve-with-comments", reasoning: "r" }, { draft: empty, kept: [] });
  assert.equal(a.recommendation, "approve"); assert.match(a.adjusted, /posts nothing/);
  const b = settleRecommendation({ recommendation: "approve", reasoning: "r" }, { draft: withFinding, kept: [] });
  assert.equal(b.recommendation, "approve-with-comments");
  const c = settleRecommendation({ recommendation: "approve-with-comments" }, { draft: { body: "x", comments: [{ path: "a", line: 1, body: "c" }] }, kept: [] });
  assert.equal(c.recommendation, "approve-with-comments"); assert.equal(c.adjusted, undefined);
  // no draft: the kept findings decide; nits alone are no comments
  assert.equal(settleRecommendation({ recommendation: "approve-with-comments" }, { draft: null, kept: [{ importance: "nit" }] }).recommendation, "approve");
  assert.equal(settleRecommendation({ recommendation: "approve-with-comments" }, { draft: null, kept: [{ importance: "worth-raising" }] }).recommendation, "approve-with-comments");
  assert.equal(settleRecommendation({ recommendation: "wait" }, { draft: empty, kept: [] }).recommendation, "wait");
});

test("the judge is told what each recommendation means: nits and accepted items alone are plain approve", async () => {
  const st = await import("../src/stages.mjs");
  const p = st.judgePrompt("u", [], [], "o");
  assert.match(p, /"approve" means the PR can merge and the review posts nothing/);
  assert.match(p, /Nits and items the author already accepted are not comments/);
});
