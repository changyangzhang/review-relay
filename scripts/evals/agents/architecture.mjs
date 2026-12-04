// architecture: the candidate's raw answer goes through the same grounding as a run (keepGrounded: a concern
// citing no file that exists at the head is dropped), then its fit and concerns are compared with the baseline's.
import { architecturePrompt } from "../../../src/stages.mjs";
import { keepGrounded } from "../../../src/architecture.mjs";
import { baseCase, recordedCases, pick, url } from "../lib/cases.mjs";
import { pct } from "../lib/match.mjs";

const refsOf = (a) => new Set((a?.concerns ?? []).flatMap((c) => c.refs ?? []));

export default {
  name: "architecture",
  about: "fit with the repo's decisions and rules; compares the fit and the files concerns cite",
  maxTurns: 60,
  cases(run, ctx, source) {
    const arch = run.json("architecture.json");
    const ok = arch && !arch.skipped && arch.fit;
    const rebuilt = ok ? [baseCase(run, {
      id: `${run.id}:architecture`, stage: "architecture", source: "rebuilt", baseline: arch, baselineCost: run.costs.architecture?.cost ?? null,
      template: architecturePrompt(url(ctx, run), run.head, "{{OUT}}"),
    })] : [];
    const recorded = ok ? recordedCases(run, (s) => s === "architecture", () => arch) : [];
    return pick({ rebuilt, recorded, source });
  },
  compare(c, out, ctx) {
    const cand = keepGrounded(out, (p) => ctx.objectExists(c.head, p));
    const a = refsOf(c.baseline), b = refsOf(cand), both = [...a].filter((x) => b.has(x)).length, union = new Set([...a, ...b]).size;
    return { baseline: `${c.baseline.fit} · ${(c.baseline.concerns ?? []).length} concerns`, candidate: `${cand.fit} · ${cand.concerns.length} concerns`,
      sameFit: c.baseline.fit === cand.fit, refOverlap: union ? pct(both, union) : 100, ungrounded: cand.dropped.length };
  },
  summarize(rows) {
    const fit = pct(rows.filter((r) => r.sameFit).length, rows.length);
    return { metrics: { cases: rows.length, sameFit: `${fit}%`, citedFileOverlap: `${pct(rows.reduce((a, r) => a + r.refOverlap, 0), 100 * rows.length)}%`,
      ungroundedConcernsDropped: rows.reduce((a, r) => a + r.ungrounded, 0) },
      bars: [{ name: "same fit ≥ 80%", pass: fit >= 80 }] };
  },
  grade: {
    what: "an architecture-fit assessment of the change against the repository's decision records, rules and owners",
    rubric: ["correctness: each concern holds and cites the right decision or rule", "relevance: concerns that matter for this change, no padding", "actionable: a clear alternative"],
    render: (a) => JSON.stringify({ fit: a.fit, summary: a.summary, concerns: a.concerns }, null, 1),
  },
};
