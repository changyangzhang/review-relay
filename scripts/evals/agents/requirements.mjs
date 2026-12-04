// requirements: the ticket's requirements marked met, unmet or unclear, and the findings for the unmet ones.
// Compares the status counts and whether the candidate flags the same places.
import { requirementsPrompt } from "../../../src/stages.mjs";
import { requirementsFindings, requirementsCoverage } from "../../../src/requirements.mjs";
import { baseCase, recordedCases, pick, url } from "../lib/cases.mjs";
import { matchByLocation, pct } from "../lib/match.mjs";

const counts = (cov) => ["met", "unmet", "unclear"].map((s) => cov.filter((c) => c.status === s).length).join("/");

export default {
  name: "requirements",
  about: "the ticket's requirements against the change; compares coverage and findings",
  maxTurns: 40,
  cases(run, ctx, source) {
    const req = run.json("requirements.json"), jira = run.text("jira.txt");
    const rebuilt = req && jira ? [baseCase(run, {
      id: `${run.id}:requirements`, stage: "requirements", source: "rebuilt", baseline: req, baselineCost: run.costs.requirements?.cost ?? null,
      template: requirementsPrompt(url(ctx, run), run.head, jira, run.text("discussion.txt") ?? "", "{{OUT}}"),
    })] : [];
    const recorded = recordedCases(run, (s) => s === "requirements", (j) => (j?.coverage ? j : null));
    return pick({ rebuilt, recorded, source });
  },
  compare(c, out) {
    const bc = requirementsCoverage(c.baseline), cc = requirementsCoverage(out);
    const m = matchByLocation(requirementsFindings(c.baseline), requirementsFindings(out), { window: 10 });
    return { baseline: `met/unmet/unclear ${counts(bc)}`, candidate: `met/unmet/unclear ${counts(cc)}`,
      sameUnmet: bc.filter((x) => x.status === "unmet").length === cc.filter((x) => x.status === "unmet").length,
      matched: m.matched.length, missed: m.missed.length, extra: m.extra.length };
  },
  summarize(rows) {
    const base = rows.reduce((a, r) => a + r.matched + r.missed, 0), recall = base ? pct(rows.reduce((a, r) => a + r.matched, 0), base) : 100;
    const unmet = pct(rows.filter((r) => r.sameUnmet).length, rows.length);
    return { metrics: { cases: rows.length, sameUnmetCount: `${unmet}%`, baselineFindings: base, foundAgain: `${recall}%`, extraFindings: rows.reduce((a, r) => a + r.extra, 0) },
      bars: [{ name: "same number of unmet requirements ≥ 80%", pass: unmet >= 80 }, { name: "finds ≥ 80% of the baseline's findings", pass: recall >= 80 }] };
  },
};
