// judge: does the candidate make the same merge call? approve and approve-with-comments both let the PR
// merge, so they count as the same side; wait is the other. Under a process the outcome id must match.
// Only runs with a PR-state snapshot (pr-state.json) count: a judge that fetched CI and reviews itself would
// see approvals and CI results from after the run, so its replay is not the same decision.
import { judgePrompt } from "../../../src/stages.mjs";
import { EFFORTS } from "../../../src/process.mjs";
import { splitVerdicts } from "../../../src/verdicts.mjs";
import { coverageNotes } from "../../../src/requirements.mjs";
import { architectureNotes } from "../../../src/architecture.mjs";
import { renderPrState } from "../../../src/prstate.mjs";
import { baseCase, recordedCases, pick, url } from "../lib/cases.mjs";
import { pct } from "../lib/match.mjs";

const side = (r) => (r === "approve" || r === "approve-with-comments" ? "merge" : r === "wait" ? "wait" : r ?? null);

export default {
  name: "judge",
  about: "the approve/wait call (or a process outcome) and the release risk",
  maxTurns: 60,
  cases(run, ctx, source) {
    const judge = run.json("judge.json"), verified = run.json("verified.json");
    const rebuilt = [];
    const snap = run.json("pr-state.json");
    if (judge?.recommendation && Array.isArray(verified) && EFFORTS.includes(run.effort) && snap) {
      const { kept, alreadyRaised } = splitVerdicts(verified);
      rebuilt.push(baseCase(run, {
        id: `${run.id}:judge`, stage: "judge", source: "rebuilt", baseline: judge, baselineCost: run.costs.judge?.cost ?? null,
        template: judgePrompt(url(ctx, run), kept, alreadyRaised, "{{OUT}}", run.json("db.json")?.notes, run.text("jira.txt"),
          coverageNotes(run.json("requirements.json")), architectureNotes(run.json("architecture.json"), verified), renderPrState(snap),
          run.text("related.txt") ?? ""),
      }));
    }
    const recorded = recordedCases(run, (s) => s === "judge", (j) => (j?.recommendation ? j : null)).filter((c) => !c.template.includes("gh pr checks"));
    return pick({ rebuilt, recorded, source });
  },
  compare(c, out) {
    const a = c.baseline.recommendation, b = out?.recommendation;
    return { baseline: `${a} · risk ${c.baseline.risk?.level ?? "-"}`, candidate: `${b} · risk ${out?.risk?.level ?? "-"}`,
      same: a === b, sameSide: side(a) === side(b), waitToMerge: side(a) === "wait" && side(b) === "merge",
      sameRisk: (c.baseline.risk?.level ?? null) === (out?.risk?.level ?? null) };
  },
  summarize(rows) {
    const n = rows.length, sideAgree = pct(rows.filter((r) => r.sameSide).length, n), opened = rows.filter((r) => r.waitToMerge).length;
    return {
      metrics: { cases: n, sameRecommendation: `${pct(rows.filter((r) => r.same).length, n)}%`, sameMergeSide: `${sideAgree}%`,
        waitBecameMerge: opened, sameRiskLevel: `${pct(rows.filter((r) => r.sameRisk).length, n)}%` },
      bars: [{ name: "same merge side ≥ 85%", pass: sideAgree >= 85 }, { name: "no wait turned into a merge", pass: opened === 0 }],
    };
  },
  grade: {
    what: "the judge's merge call and its reasoning",
    rubric: ["correctness: the call and the reasons hold against the code and the threads", "risk: the release-risk assessment is right and specific", "clarity: a reviewer can act on it"],
    render: (j) => JSON.stringify({ recommendation: j.recommendation, reasoning: j.reasoning, blockers: j.blockers, risk: j.risk }, null, 1),
  },
};
