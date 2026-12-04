// verify: does the candidate keep and drop the same findings as the baseline? Keeping or dropping is what
// changes the review: a dropped finding is never posted and never reaches the judge.
import { verifyPrompt } from "../../../src/stages.mjs";
import { baseCase, recordedCases, pick, url } from "../lib/cases.mjs";
import { pct } from "../lib/match.mjs";

export const VERDICT_KEYS = ["verdict", "actual_file", "actual_line", "reasoning", "citation", "importance", "correction",
  "prior_thread", "prior_outcome", "still_present", "still_present_citation", "new_information"];
const VERDICTS = ["CONFIRMED", "PLAUSIBLE", "REFUTED", "DUPLICATE"];
const kept = (v) => v === "CONFIRMED" || v === "PLAUSIBLE";

export default {
  name: "verify",
  about: "one verifier per finding; compares keep/drop and the verdict",
  maxTurns: 40,
  stratum: (c) => c.baseline.verdict,
  mustInclude: (c) => c.baseline.importance === "blocking" && kept(c.baseline.verdict),
  cases(run, ctx, source) {
    const verified = run.json("verified.json");
    const rebuilt = (Array.isArray(verified) ? verified : []).map((x, i) => {
      if (!VERDICTS.includes(x.verdict)) return null;
      const finding = Object.fromEntries(Object.entries(x).filter(([k]) => !VERDICT_KEYS.includes(k)));
      return baseCase(run, {
        id: `${run.id}:verify-${i}`, stage: `verify ${i + 1}`, source: "rebuilt",
        template: verifyPrompt(url(ctx, run), run.head, finding, "{{OUT}}", run.text("discussion.txt") ?? "", run.text("jira.txt")),
        baseline: Object.fromEntries(VERDICT_KEYS.map((k) => [k, x[k]])),
        baselineCost: Object.entries(run.costs).find(([s]) => s.startsWith(`verify ${i + 1}/`))?.[1]?.cost ?? null,
        label: x.summary,
      });
    }).filter(Boolean);
    const recorded = recordedCases(run, (s) => s.startsWith("verify "), (j) => (j && VERDICTS.includes(j.verdict) ? j : null));
    return pick({ rebuilt, recorded, source });
  },
  compare(c, out) {
    const a = c.baseline.verdict, b = out?.verdict;
    return { baseline: `${a}/${c.baseline.importance ?? "-"}`, candidate: `${b}/${out?.importance ?? "-"}`, sameVerdict: a === b,
      sameKeep: kept(a) === kept(b), lostBlocking: kept(a) && c.baseline.importance === "blocking" && !kept(b), lost: kept(a) && !kept(b), gained: !kept(a) && kept(b) };
  },
  summarize(rows) {
    const n = rows.length;
    const keep = pct(rows.filter((r) => r.sameKeep).length, n);
    const lostBlocking = rows.filter((r) => r.lostBlocking).length;
    return {
      metrics: { cases: n, sameVerdict: `${pct(rows.filter((r) => r.sameVerdict).length, n)}%`, sameKeepDrop: `${keep}%`,
        droppedThatBaselineKept: rows.filter((r) => r.lost).length, keptThatBaselineDropped: rows.filter((r) => r.gained).length, lostBlocking },
      bars: [{ name: "same keep/drop ≥ 85%", pass: keep >= 85 }, { name: "no blocking finding dropped", pass: lostBlocking === 0 }],
    };
  },
};
