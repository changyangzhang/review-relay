// db: the database pass. Its prompt is built from a gate over the diff, so only runs that recorded it
// (prompts.jsonl) can be replayed. Compares the findings by file and line within 10.
import { recordedCases } from "../lib/cases.mjs";
import { matchByLocation, pct } from "../lib/match.mjs";

const findingsOf = (o) => (Array.isArray(o?.findings) ? o.findings : []);

export default {
  name: "db",
  about: "the database pass (recorded prompts only); compares its findings",
  maxTurns: 80,
  cases(run) { return recordedCases(run, (s) => s === "db", (j) => (j ? j : null)); },
  compare(c, out) {
    const m = matchByLocation(findingsOf(c.baseline), findingsOf(out), { window: 10 });
    return { baseline: `${findingsOf(c.baseline).length} findings`, candidate: `${findingsOf(out).length} findings`, matched: m.matched.length, missed: m.missed.length, extra: m.extra.length };
  },
  summarize(rows) {
    const base = rows.reduce((a, r) => a + r.matched + r.missed, 0), recall = base ? pct(rows.reduce((a, r) => a + r.matched, 0), base) : 100;
    return { metrics: { cases: rows.length, baselineFindings: base, foundAgain: `${recall}%`, extraFindings: rows.reduce((a, r) => a + r.extra, 0) },
      bars: [{ name: "finds ≥ 70% of the baseline's findings", pass: recall >= 70 }] };
  },
};
