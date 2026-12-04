// approval: the two versions of the approval text. Its rules are checkable in code: both present, 1-4
// sentences, never about CI, and the version used when nothing is posted never points at comments.
import { approvalPrompt } from "../../../src/stages.mjs";
import { baseCase, recordedCases, pick, url } from "../lib/cases.mjs";
import { sentences } from "../lib/match.mjs";

// The rule each text breaks, [] when it keeps them all.
export function approvalProblems(a) {
  const out = [];
  for (const k of ["if_posted", "if_not_posted"]) {
    const t = a?.[k];
    if (typeof t !== "string" || !t.trim()) { out.push(`${k} missing`); continue; }
    const n = sentences(t);
    if (n < 1 || n > 4) out.push(`${k} has ${n} sentences`);
    // CI wording only: "the sort only checks cmp < 0" is about the code.
    if (/\bCI\b|\b(status |required )?checks? (are |is |have |has )?(all )?(green|red|pass(ed|ing)?|fail(ed|ing)?)\b/i.test(t)) out.push(`${k} mentions CI or checks`);
  }
  if (typeof a?.if_not_posted === "string" && /\b(?<!(doc|code|godoc|inline code) )(comments?|notes?|findings?|remaining points)\b/i.test(a.if_not_posted.replace(/\b(doc|code) comments?\b/gi, ""))) out.push("if_not_posted refers to comments the author cannot see");
  return out;
}

export default {
  name: "approval",
  about: "the approval text in its two versions; rule checks in code",
  maxTurns: 5,
  // Everything it needs is in its prompt: it reads no code, so a PR that moved since does not matter.
  selfContained: true,
  cases(run, ctx, source) {
    const approval = run.json("approval.json"), judge = run.json("judge.json"), draft = run.json("draft.original.json") ?? run.json("draft.json");
    const rebuilt = approval && judge && draft ? [baseCase(run, {
      id: `${run.id}:approval`, stage: "approval", source: "rebuilt", effort: "low", baseline: approval, baselineCost: run.costs.approval?.cost ?? null,
      template: approvalPrompt(url(ctx, run), judge, draft, "{{OUT}}"),
    })] : [];
    const recorded = recordedCases(run, (s) => s === "approval", (j) => (j?.if_posted ? j : null));
    return pick({ rebuilt, recorded, source });
  },
  compare(c, out) {
    const b = approvalProblems(c.baseline), p = approvalProblems(out);
    return { baseline: b.length ? b.join("; ") : "ok", candidate: p.length ? p.join("; ") : "ok", baselineBroke: b.length, candidateBroke: p.length };
  },
  summarize(rows) {
    const cand = rows.filter((r) => r.candidateBroke).length, base = rows.filter((r) => r.baselineBroke).length;
    return { metrics: { cases: rows.length, baselineBreaksARule: base, candidateBreaksARule: cand },
      bars: [{ name: "breaks no more rules than the baseline", pass: cand <= base }] };
  },
  grade: {
    what: "the text of an approving GitHub review, in an if_posted and an if_not_posted version",
    rubric: ["faithful: keeps the judge's argument, claims nothing the review does not support", "rules: no CI, no counts that could be wrong, if_not_posted never points at comments", "brevity"],
    render: (a) => JSON.stringify(a, null, 1),
  },
};
