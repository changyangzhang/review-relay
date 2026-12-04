// The last run's confirmed findings, carried into the next run of the same PR. A finder can miss on one run what it
// found on the last (the database pass found a schema break once, then not again), so each one that held is
// verified again at the new head instead of being lost. Plain code, no model.
import { isBotSource } from "./sources.mjs";

const VERDICT_FIELDS = ["verdict", "actual_file", "actual_line", "reasoning", "citation", "importance", "correction", "prior_thread",
  "prior_outcome", "still_present", "still_present_citation", "new_information", "decision_needed", "error", "carried", "grouped"];
// What a reused verdict keeps of the verifier's answer.
const HELD = ["verdict", "importance", "reasoning", "citation", "correction", "decision_needed", "actual_file", "actual_line"];
const words = (t) => new Set(String(t ?? "").toLowerCase().match(/[a-z_]{4,}/g) ?? []);
const overlap = (a, b) => {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return 0;
  let n = 0;
  for (const w of x) if (y.has(w)) n++;
  return n / Math.min(x.size, y.size);
};
// Same file, a nearby line, and mostly the same words: the new run already has it.
const sameAs = (a, b) => (a.actual_file || a.file) === b.file && Math.abs((a.actual_line || a.line || 0) - (b.line || 0)) <= 5 &&
  overlap(a.summary, b.summary) >= 0.5;

// runs: the archived runs of this PR, newest first, each { stamp, verified }. A finding counts as it stood in the
// newest run that had it, so one refuted later is not brought back, and one a later run missed still is.
// A review bot's thread is not carried: its threads are read again on every run.
export function carriedFindings(runs, current, max = 8) {
  const seen = [...(current ?? [])], out = [];
  for (const { stamp, head, verified } of runs ?? []) {
    if (!Array.isArray(verified)) continue;
    const fresh = verified.filter((v) => !seen.some((c) => sameAs(v, c)));
    for (const v of fresh) {
      if (isBotSource(v.source)) continue;
      if (!(v.verdict === "CONFIRMED" || v.verdict === "PLAUSIBLE") || !(v.importance === "blocking" || v.importance === "worth-raising")) continue;
      const f = { ...v, file: v.actual_file || v.file, line: v.actual_line || v.line };
      for (const k of VERDICT_FIELDS) delete f[k];
      const held = Object.fromEntries(HELD.filter((k) => v[k] != null && v[k] !== "").map((k) => [k, v[k]]));
      out.push({ ...f, source: "prior-run", carried: { run: v.carried?.run ?? stamp, verdict: v.verdict, importance: v.importance,
        source: v.carried?.source ?? v.source ?? "review", ...(v.correction ? { correction: v.correction } : {}),
        // The head this verdict was made at: a verdict reused unchanged keeps the head it was really checked on.
        verified_at: (v.carried?.reused ? v.carried.verified_at : head) ?? null, held } });
    }
    seen.push(...fresh);
  }
  return out.sort((a, b) => Number(b.carried.importance === "blocking") - Number(a.carried.importance === "blocking")).slice(0, max);
}

// A carried verdict still holds when nothing the new commits changed can bear on it: not its own file, and no file
// its text names (a fix often lands in a caller or a validation layer the verifier cited). A blocking verdict is
// always checked again after new commits, since a stale one asks for changes on a bug that may be fixed. changed(from)
// lists every path changed since that head, or returns null when it cannot tell (the old commit is not in the clone).
export function reusable(c, head, changed) {
  const at = c?.carried?.verified_at;
  if (!at || !c.carried.held?.verdict) return false;
  if (head.startsWith(at) || at.startsWith(head)) return true;
  if (c.carried.held.importance === "blocking") return false;
  const files = changed(at);
  if (!Array.isArray(files)) return false;
  const text = [c.summary, c.failure_scenario, c.carried.held.reasoning, c.carried.held.citation, c.carried.held.correction].join(" ");
  const named = (p) => p === c.file || text.includes(p) || text.includes(p.split("/").pop());
  return !files.some(named);
}

// The blocker and major architecture concerns of earlier runs, newest first, each title once. The architecture pass
// is not verified and varies from run to run (one run warned that turning the flag off breaks saved views, the next
// asked for exactly that), so the next pass checks each again instead of starting from nothing.
export function earlierConcerns(runs, max = 6) {
  const out = [];
  for (const { stamp, architecture } of runs ?? []) {
    for (const c of architecture?.concerns ?? []) {
      if (c.severity !== "blocker" && c.severity !== "major") continue;
      if (out.some((o) => overlap(o.title, c.title) >= 0.6)) continue;
      out.push({ run: stamp, title: c.title, severity: c.severity, why: c.why, alternative: c.alternative, refs: c.refs });
    }
  }
  return out.slice(0, max);
}

// The fix check's answer applied to the judge's blockers: each point it found would break something is replaced by
// its revision. The judge's own list is kept beside it.
export function applyFixCheck(judgement, check) {
  const blockers = judgement?.blockers ?? [];
  const changes = (check?.points ?? []).filter((p) => p.ok === false && p.revised && Number.isInteger(p.point) && p.point >= 1 && p.point <= blockers.length);
  if (!changes.length) return { judgement, revised: 0 };
  const next = [...blockers];
  for (const p of changes) next[p.point - 1] = p.revised;
  return { judgement: { ...judgement, blockers: next, blockers_before_fix_check: blockers }, revised: changes.length };
}
