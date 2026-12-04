// process: the stage named after a process (--effort <name>): its checklist answers and its findings.
// Recorded prompts only. Compares each checklist item's status and the blocking findings.
import { EFFORTS } from "../../../src/process.mjs";
import { recordedCases } from "../lib/cases.mjs";
import { matchByLocation, pct } from "../lib/match.mjs";

const isProcessStage = (run) => (s) => s === run.effort && !EFFORTS.includes(run.effort) && run.effort !== "auto";
const blocking = (o) => (Array.isArray(o?.findings) ? o.findings : []).filter((f) => f.blocking);

export default {
  name: "process",
  about: "a process stage's checklist and findings (recorded prompts only)",
  maxTurns: 80,
  cases(run) {
    // A prompt from before the PR-state snapshot fetched CI itself, which a replay would see as it is now.
    return recordedCases(run, isProcessStage(run), (j, r) => (j ? { ...j, checklist: r.json("checklist.json") ?? j.checklist ?? [] } : null))
      .filter((c) => !/CI checks \(`gh pr checks`\)/.test(c.template));
  },
  compare(c, out) {
    const status = new Map((c.baseline.checklist ?? []).map((x) => [x.id, x.status]));
    const cand = Array.isArray(out?.checklist) ? out.checklist : [];
    const same = cand.filter((x) => status.get(x.id) === x.status).length;
    const m = matchByLocation(blocking(c.baseline), blocking(out), { window: 10 });
    return { baseline: `${status.size} items, ${blocking(c.baseline).length} blocking`, candidate: `${cand.length} items, ${blocking(out).length} blocking`,
      sameStatus: same, items: status.size, matched: m.matched.length, missed: m.missed.length };
  },
  summarize(rows) {
    const items = rows.reduce((a, r) => a + r.items, 0), same = pct(rows.reduce((a, r) => a + r.sameStatus, 0), items);
    const base = rows.reduce((a, r) => a + r.matched + r.missed, 0), recall = base ? pct(rows.reduce((a, r) => a + r.matched, 0), base) : 100;
    return { metrics: { cases: rows.length, sameChecklistStatus: `${same}%`, baselineBlocking: base, blockingFoundAgain: `${recall}%` },
      bars: [{ name: "same checklist status ≥ 80%", pass: same >= 80 }, { name: "finds ≥ 80% of the blocking findings", pass: recall >= 80 }] };
  },
};
