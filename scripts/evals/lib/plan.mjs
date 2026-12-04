// Choosing which cases to run and what they will cost.

// Relative to Opus 5.5. Stage input is mostly cache reads, which cost the same on Opus and Sonnet, so a Sonnet
// stage costs about 0.6 of an Opus one, not 0.5 (measured over the 2026-11 runs).
export const PRICE = { "claude-opus-5-5": 1, "claude-sonnet-5-5": 0.6, "claude-haiku-5-5": 0.05, "claude-fable-5-1": 2.5, "claude-opus-5": 1.25, "claude-opus-4-8": 1.25 };

// Up to n cases: those the agent must include (a blocking finding), then round-robin across PRs within each
// stratum (a verdict), newest PRs first, so one big PR cannot fill the sample.
export function sample(cases, n, agent = {}) {
  const must = cases.filter((c) => agent.mustInclude?.(c));
  const rest = cases.filter((c) => !must.includes(c));
  const strata = {};
  for (const c of rest) (strata[agent.stratum?.(c) ?? "all"] ??= []).push(c);
  const pickFrom = (list, k) => {
    const byPr = {};
    for (const c of list) (byPr[c.pr] ??= []).push(c);
    const prs = Object.keys(byPr).sort((a, b) => b - a), out = [];
    for (let round = 0; out.length < k; round++) {
      let any = false;
      for (const pr of prs) { const c = byPr[pr][round]; if (c && out.length < k) { out.push(c); any = true; } }
      if (!any) break;
    }
    return out;
  };
  // Then one per stratum in turn, so a small stratum keeps its share when n is small.
  const queues = Object.values(strata).map((list) => pickFrom(list, list.length));
  const picked = [...must];
  while (picked.length < n && queues.some((q) => q.length)) for (const q of queues) if (q.length && picked.length < n) picked.push(q.shift());
  return picked;
}

// What the replays should cost: each case's recorded cost scaled by the price ratio, or $0.5 when unknown.
export function estimate(cases, model, runs = 1) {
  const r = (m) => PRICE[m] ?? 1;
  return runs * cases.reduce((a, c) => a + (c.baselineCost ?? 0.5) * (r(model) / r(c.baselineModel)), 0);
}

export function gradeBar(grades) {
  const graded = grades.filter((g) => g.prefer);
  const lost = graded.filter((g) => g.prefer === "baseline" && g.margin === "clear").length;
  return { name: "the grader clearly prefers the baseline in at most 1 of 3 cases", pass: graded.length > 0 && lost * 3 <= graded.length };
}
