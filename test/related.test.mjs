// Tests for the PRs a PR names (a roll-up, a stack): which ones, what the judge reads of them, and which finding
// came from which of them. Run with: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { filesFromDiff, introducedBy, relatedRefs, relatedText, stackBelow } from "../src/related.mjs";
import { judgePrompt, processJudgePrompt } from "../src/stages.mjs";

test("relatedRefs: #n and pull URLs from the title and description, in order, without the PR itself", () => {
  assert.deepEqual(relatedRefs("Stack overview (#202, #201)", "Builds on https://github.com/o/r/pull/200 and #202. Not #999.", "999"),
    ["202", "201", "200"]);
  assert.deepEqual(relatedRefs("no refs", "", "1"), []);
  assert.equal(relatedRefs(Array.from({ length: 20 }, (_, i) => `#${i + 10}`).join(" "), "", "1").length, 8);
});

test("relatedText: state, labels and the newest comments of each related PR, clipped", () => {
  const t = relatedText([{ number: 200, title: "Add notes column", state: "CLOSED", labels: ["migration-required"],
    posts: [{ author: "alex", body: "the data team adds the columns by hand ".repeat(30) }] }]);
  assert.match(t, /\[related PR #200\] CLOSED · Add notes column/); assert.match(t, /labels: migration-required/);
  assert.match(t, /alex: the data team/); assert.ok(t.length < 900);
  assert.equal(relatedText([]), "");
});

test("introducedBy: a finding whose line was written in a related PR's commit is tagged with that PR", async () => {
  const commitPr = new Map([["aaa", "#200"]]);
  const blame = async (file, line) => (file === "a.go" && line === 3 ? "aaa" : "bbb");
  const out = await introducedBy([{ file: "a.go", line: 3 }, { file: "b.go", line: 1 }, { file: "c.go" }], blame, commitPr);
  assert.deepEqual(out.map((f) => f.introduced_by ?? null), ["#200", null, null]);
  assert.deepEqual(await introducedBy([{ file: "a.go", line: 3 }], blame, new Map()), [{ file: "a.go", line: 3 }]);
});

test("judge prompts: related PRs are read, and facts the stages and people disagree on become open questions", () => {
  const j = judgePrompt("u", [], [], "o", null, null, "", "", null, "[related PR #1] OPEN · x");
  assert.match(j, /RELATED PRS/); assert.match(j, /\[related PR #1\]/); assert.match(j, /open_questions/); assert.match(j, /introduced_by/);
  assert.doesNotMatch(judgePrompt("u", [], [], "o"), /RELATED PRS/);
  assert.match(judgePrompt("u", [], [], "o"), /open_questions/);
});

test("stackBelow: follows each base branch to the PR whose head it is, down to the default branch", async () => {
  const prs = { b1: [{ number: 3, headRefName: "b1", baseRefName: "b2", state: "OPEN" }], b2: [{ number: 2, headRefName: "b2", baseRefName: "main", state: "CLOSED" }] };
  const sh = async (_c, args) => ({ stdout: JSON.stringify(prs[args[args.indexOf("--head") + 1]] ?? []) });
  const s = await stackBelow({ sh, slug: "o/r", base: "b1", defaultBranch: "main" });
  assert.deepEqual(s.prs.map((p) => p.number), [3, 2]); assert.equal(s.reachesDefault, true);
  const broken = await stackBelow({ sh: async () => ({ stdout: "[]" }), slug: "o/r", base: "lost", defaultBranch: "main" });
  assert.deepEqual(broken.prs, []); assert.equal(broken.reachesDefault, false);
  assert.deepEqual((await stackBelow({ sh, slug: "o/r", base: "main", defaultBranch: "main" })).prs, []);
});

test("filesFromDiff: the same shape as GitHub's file list, from git's numstat and unified diff", () => {
  const numstat = "3\t1\ta.go\n-\t-\timg.png\n2\t0\tnew.sql\n";
  const diff = "diff --git a/a.go b/a.go\nindex 1..2 100644\n--- a/a.go\n+++ b/a.go\n@@ -1 +1,3 @@\n-x\n+y\n+z\n+w\n" +
    "diff --git a/new.sql b/new.sql\nnew file mode 100644\n--- /dev/null\n+++ b/new.sql\n@@ -0,0 +1,2 @@\n+a\n+b\n";
  const f = filesFromDiff(numstat, diff);
  assert.deepEqual(f.map((x) => [x.path, x.additions, x.deletions, x.status]), [["a.go", 3, 1, "modified"], ["img.png", 0, 0, "modified"], ["new.sql", 2, 0, "added"]]);
  assert.match(f[0].patch, /^@@ -1 \+1,3 @@/); assert.match(f[2].patch, /\+a\n\+b/);
});

test("setStackScope: every stage that reads the change is told the whole stack is in scope, and the default is unchanged", async () => {
  const st = await import("../src/stages.mjs");
  const proc = { label: "p", checklist: [], focus: [], maxFindings: 5, outcomes: [{ id: "a", label: "A", when: "w" }], outcomeRules: [], reader: "r", approve: true };
  const finding = { file: "a.go", line: 1, summary: "s", severity: "low", failure_scenario: "x" };
  const prompts = () => [
    st.reviewPrompt("U", "high", "o"), st.requirementsPrompt("U", "H", "ticket", "", "o"), st.dbPrompt("U", "H", { engines: [], files: [] }, "o"),
    st.architecturePrompt("U", "H", "o"), st.verifyPrompt("U", "H", finding, "o", "", null), st.draftPrompt("U", "H", [], "o", []),
    st.processReviewPrompt("U", "H", proc, "o", "", null),
  ];
  for (const p of prompts()) assert.doesNotMatch(p, /WHOLE STACK/);
  st.setStackScope({ mergeBase: "mb12345678", head: "hd", defaultBranch: "main", prs: [{ number: 3 }, { number: 2 }], self: "4", files: 52 });
  try {
    for (const p of prompts()) {
      assert.match(p, /WHOLE STACK/); assert.match(p, /#2 ← #3 ← #4/); assert.match(p, /git diff mb12345678 hd/);
      assert.match(p, /52 files/); assert.match(p, /not only #4's own/);
    }
  } finally { st.setStackScope(null); }
  assert.doesNotMatch(st.processReviewPrompt("U", "H", proc, "o", "", null), /WHOLE STACK/);
});

test("relatedText: each post is dated, and the reviewer's own posts are marked so they are not held against the author", () => {
  const t = relatedText([{ number: 1, title: "x", state: "OPEN", labels: [],
    posts: [{ author: "alex", at: "2026-10-02T09:00:00Z", body: "bot finding" }, { author: "me", at: "2026-11-23T10:02:00Z", body: "question" }] }], 6, "me");
  assert.match(t, /alex · 2026-10-02: bot finding/);
  assert.match(t, /me \(this reviewer\) · 2026-11-23: question/);
  assert.match(relatedText([{ number: 1, title: "x", state: "OPEN", posts: [{ author: "a", body: "b" }] }]), /  a: b/);
});

test("judge and review prompts: the reviewer's own and too-new posts do not count against the author", async () => {
  const st = await import("../src/stages.mjs");
  st.setReviewer("me");
  const proc = { label: "p", checklist: [], focus: [], outcomes: [{ id: "a", label: "A", when: "w" }], outcomeRules: [], maxFindings: 3 };
  for (const p of [st.judgePrompt("u", [], [], "o"), st.processJudgePrompt({ url: "u", proc, findings: [], out: "o" }),
    st.processReviewPrompt("U", "H", proc, "o", "", null)]) {
    assert.match(p, /`me`/); assert.match(p, /not had time to answer/);
  }
  st.setReviewer(null);
  assert.doesNotMatch(st.judgePrompt("u", [], [], "o"), /`me`/);
});

test("judge and draft prompts: a removal names the exact entries and keeps what other callers need", async () => {
  const st = await import("../src/stages.mjs");
  const proc = { label: "p", checklist: [], focus: [], outcomes: [{ id: "a", label: "A", when: "w" }], outcomeRules: [], maxFindings: 3 };
  for (const p of [st.judgePrompt("u", [], [], "o"), st.processJudgePrompt({ url: "u", proc, findings: [], out: "o" }),
    st.draftPrompt("U", "H", [], "o", [])]) assert.match(p, /names each file and entry/);
});

test("processJudgePrompt: the outcome follows the author's own work; another team's existing gap is a dependency", async () => {
  const st = await import("../src/stages.mjs");
  const proc = { label: "p", checklist: [], focus: [], outcomes: [{ id: "a", label: "A", when: "w" }], outcomeRules: [], maxFindings: 3 };
  const p = st.processJudgePrompt({ url: "u", proc, findings: [], out: "o" });
  assert.match(p, /Depends on/); assert.match(p, /did not create/);
});

test("relatedText: people's posts come before bot noise, and inline review comments show their file", () => {
  const posts = [
    ...Array.from({ length: 6 }, (_, i) => ({ author: "github-actions", bot: true, at: `2026-10-2${i}`, body: `bundle size ${i}` })),
    { author: "me", at: "2026-11-23", body: "keep the prefixes", path: "web/fields.ts", line: 307 },
  ];
  const t = relatedText([{ number: 1, title: "x", state: "OPEN", posts }], 6, null);
  assert.match(t, /me · 2026-11-23 on web\/fields.ts:307: keep the prefixes/);
  assert.equal((t.match(/bundle size/g) ?? []).length, 2);
});

test("gatherRelated: an app's posts count as a bot's even when its login has no [bot] suffix", async () => {
  const { gatherRelated } = await import("../src/related.mjs");
  const sh = async (_c, args) => {
    const path = args[1] ?? "";
    if (args[0] === "pr") return { stdout: JSON.stringify({ number: 9, title: "t", state: "OPEN", labels: [], commits: [] }) };
    if (/issues\/9\/comments/.test(path)) return { stdout: Array.from({ length: 7 }, (_, i) =>
      JSON.stringify({ author: "vercel", bot: true, at: `2026-12-0${i + 1}`, body: `deploy ${i}` })).join("\n") };
    if (/pulls\/9\/reviews/.test(path)) return { stdout: JSON.stringify({ author: "alice", bot: false, at: "2026-11-30", body: "please keep the old flag" }) };
    if (/pulls\/9\/comments/.test(path)) return { stdout: "" };
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  const { text } = await gatherRelated({ sh, slug: "o/r", self: 1, title: "see #9", body: "" });
  assert.match(text, /alice/);
  assert.equal((text.match(/deploy \d/g) ?? []).length, 2);
});
