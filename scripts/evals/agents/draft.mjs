// draft: does the candidate comment on the same places? Matched by file and line (within 3 lines). The
// wording is for the blind grader (--grade).
import { draftPrompt } from "../../../src/stages.mjs";
import { EFFORTS } from "../../../src/process.mjs";
import { draftChecked, splitVerdicts } from "../../../src/verdicts.mjs";
import { architectureNotes } from "../../../src/architecture.mjs";
import { baseCase, recordedCases, pick, url } from "../lib/cases.mjs";
import { matchByLocation, pct, ratio } from "../lib/match.mjs";

const render = (d) => [d.body ?? "", ...(d.comments ?? []).map((c) => `--- ${c.path}:${c.line}\n${c.body}`)].join("\n\n");

export default {
  name: "draft",
  about: "the review text that would be posted; compares where it comments",
  maxTurns: 60,
  cases(run, ctx, source) {
    const draft = run.json("draft.original.json") ?? run.json("draft.json"), verified = run.json("verified.json");
    const rebuilt = [];
    if (draft && Array.isArray(verified) && EFFORTS.includes(run.effort)) {
      const { kept, alreadyRaised } = splitVerdicts(verified);
      const archNotes = architectureNotes(run.json("architecture.json"), verified);
      if (kept.length || archNotes) rebuilt.push(baseCase(run, {
        id: `${run.id}:draft`, stage: "draft", source: "rebuilt", baseline: draft, baselineCost: run.costs.draft?.cost ?? null,
        template: draftPrompt(url(ctx, run), run.head, kept, "{{OUT}}", alreadyRaised, archNotes,
          draftChecked({ jira: run.json("jira.json"), reqOut: run.json("requirements.json"), archOut: run.json("architecture.json"), dbOut: run.json("db.json") })),
      }));
    }
    const recorded = recordedCases(run, (s) => s === "draft", (j, r) => r.json("draft.original.json") ?? j);
    return pick({ rebuilt, recorded, source });
  },
  compare(c, out) {
    const m = matchByLocation(c.baseline.comments ?? [], out?.comments ?? [], { window: 3, file: (x) => x.path });
    return { baseline: `${(c.baseline.comments ?? []).length} comments`, candidate: `${(out?.comments ?? []).length} comments`,
      matched: m.matched.length, missed: m.missed.length, extra: m.extra.length, bodyRatio: ratio(String(out?.body ?? "").length, String(c.baseline.body ?? "").length),
      missedWhere: m.missed.map((x) => `${x.path}:${x.line}`) };
  },
  summarize(rows) {
    const base = rows.reduce((a, r) => a + r.matched + r.missed, 0), matched = rows.reduce((a, r) => a + r.matched, 0);
    const recall = base ? pct(matched, base) : 100;
    return {
      metrics: { cases: rows.length, baselineComments: base, sameSpot: `${recall}%`, extraComments: rows.reduce((a, r) => a + r.extra, 0),
        bodyLengthRatio: ratio(rows.reduce((a, r) => a + (r.bodyRatio ?? 0), 0), rows.length) },
      bars: [{ name: "comments on ≥ 80% of the baseline's spots", pass: recall >= 80 }],
    };
  },
  grade: {
    what: "a drafted GitHub review (body and inline comments) that a person will post",
    rubric: ["correctness: every claim holds at the head", "actionable: says what to change and where", "tone: plain, short, no repeats of what the PR already discussed"],
    render,
  },
};
