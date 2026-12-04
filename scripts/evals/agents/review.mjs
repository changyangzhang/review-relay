// review: the finders. With the default REVIEW_RELAY_COMMAND the prompt is only `/code-review <effort> <url>`
// plus the output format, so this tests Claude Code's /code-review at a model and effort, not a prompt of ours;
// the report shows each side's Claude Code version. With REVIEW_RELAY_COMMAND=inline it tests our own review prompt.
// What matters is whether the candidate still finds what the verifiers kept from the baseline run (recall),
// matched by file and line within 10. A new finding is not wrong, so extras are only counted.
import { reviewPrompt } from "../../../src/stages.mjs";
import { sourceOf } from "../../../src/sources.mjs";
import { baseCase, recordedCases, pick, url } from "../lib/cases.mjs";
import { matchByLocation, pct } from "../lib/match.mjs";

const keptFromReview = (verified) => (Array.isArray(verified) ? verified : []).filter((v) => sourceOf(v) === "review" && (v.verdict === "CONFIRMED" || v.verdict === "PLAUSIBLE"));
const findingsOf = (out) => (Array.isArray(out?.findings) ? out.findings : Array.isArray(out) ? out : []);

export default {
  name: "review",
  about: "Claude Code's /code-review at a model and effort (not our prompt); recall of what verify kept",
  maxTurns: 120,
  cases(run, ctx, source) {
    const verified = run.json("verified.json");
    if (!Array.isArray(verified)) return [];
    const baseline = { kept: keptFromReview(verified), all: verified.filter((v) => sourceOf(v) === "review").length };
    const rebuilt = [baseCase(run, {
      id: `${run.id}:review`, stage: "review", source: "rebuilt", baseline, baselineCost: run.costs.review?.cost ?? null,
      template: reviewPrompt(url(ctx, run), run.effort, "{{OUT}}"),
    })];
    const recorded = recordedCases(run, (s) => s === "review", () => baseline);
    return pick({ rebuilt, recorded, source }).filter((c) => /^(low|medium|high|xhigh|max)$/.test(c.effort));
  },
  compare(c, out) {
    const m = matchByLocation(c.baseline.kept, findingsOf(out), { window: 10 });
    return { baseline: `${c.baseline.all} findings, ${c.baseline.kept.length} kept`, candidate: `${findingsOf(out).length} findings`,
      matched: m.matched.length, missed: m.missed.length, missedWhat: m.missed.map((x) => `${x.file}:${x.line} ${String(x.summary).slice(0, 80)}`) };
  },
  summarize(rows) {
    const base = rows.reduce((a, r) => a + r.matched + r.missed, 0), recall = base ? pct(rows.reduce((a, r) => a + r.matched, 0), base) : 100;
    return { metrics: { cases: rows.length, baselineKeptFindings: base, foundAgain: `${recall}%` },
      bars: [{ name: "finds ≥ 70% of what the baseline's verifiers kept", pass: recall >= 70 }] };
  },
};
