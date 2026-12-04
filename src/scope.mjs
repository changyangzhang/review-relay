// Two ways a run spends less without losing what matters. Plain code, no model.
//
// 1. Low-severity findings share one verifier. Across real runs, 96% of them ended refuted, duplicate or a nit, and
//    none was blocking, yet one session each made them two thirds of the verify bill. High and medium findings,
//    carried findings, requirements and process findings keep a verifier of their own.
// 2. A re-run after new commits reviews only those commits, with the rest of the PR as context. The findings earlier
//    runs confirmed are carried and verified again at the new head either way (carry.mjs), so a fix commit is
//    still checked against them.

// A finding that is an existing PR thread (x.thread) is checked against its own replies, so it is never grouped either.
const ownCheck = (x) => x.severity !== "low" || x.carried || x.process || x.thread || x.category === "requirements";

// Which findings get a verifier each and which share one. A verdict already held (a resume, a reused carried one)
// stays where it is: decide() takes it as it is. One low alone is not worth a group.
export function splitForVerify(findings, reuse, { group = true } = {}) {
  const each = [], grouped = [];
  findings.forEach((x, i) => (group && !reuse(i) && !ownCheck(x) ? grouped : each).push(i));
  if (grouped.length < 2) return { each: [...each, ...grouped].sort((a, b) => a - b), grouped: [] };
  return { each, grouped };
}

// The grouped verifier's answer, one verdict per finding by its 1-based place in the group. A claim it skipped is an
// ERROR, so it is counted as unverified rather than quietly dropped.
const VERDICTS = ["CONFIRMED", "PLAUSIBLE", "REFUTED", "DUPLICATE", "ERROR"];
export function mergeGrouped(findings, groupIdx, out) {
  const byIndex = new Map((Array.isArray(out?.verdicts) ? out.verdicts : []).map((v) => [Number(v.index), v]));
  return new Map(groupIdx.map((i, k) => {
    let { index: _i, ...v } = byIndex.get(k + 1) ?? { verdict: "ERROR", reasoning: "the grouped verifier gave no verdict for this claim" };
    if (!VERDICTS.includes(v.verdict)) v = { verdict: "ERROR", reasoning: `the grouped verifier gave no usable verdict for this claim (${JSON.stringify(v.verdict ?? null)})` };
    return [i, { ...findings[i], ...v, grouped: true }];
  }));
}

// A grouped check reads several claims at once, so one that comes back blocking is checked again on its own.
export const needsOwnCheck = (v) => (v.verdict === "CONFIRMED" || v.verdict === "PLAUSIBLE") && v.importance === "blocking";

// Whether this run reviews only the commits since the last run. deltaFiles are the PR's files those commits changed;
// deltaLines their added plus deleted lines, prLines the PR's. Past this share the new commits are most of the
// change, and reviewing them alone saves little and sees less.
export const DELTA_MAX_SHARE = 0.4;
export function deltaPlan({ lastHead, head, isAncestor, prLines, deltaFiles, deltaLines, full = false, stack = false }) {
  const no = (reason) => ({ run: false, reason });
  if (full) return no("--full asks for the whole PR");
  if (!lastHead) return no("no earlier run to start from");
  if (head.startsWith(lastHead) || lastHead.startsWith(head)) return no("same head as the last run");
  if (stack) return no("a stack run reviews the whole stack");
  if (!isAncestor) return no(`the PR was rebased or force-pushed since ${lastHead.slice(0, 10)}`);
  if (!deltaFiles?.length) return no(`no PR file changed since ${lastHead.slice(0, 10)}`);
  const share = prLines > 0 ? deltaLines / prLines : 1;
  if (share > DELTA_MAX_SHARE) return no(`the new commits are ${Math.round(share * 100)}% of the PR`);
  return { run: true, from: lastHead, files: deltaFiles,
    reason: `only the commits since ${lastHead.slice(0, 10)}: ${deltaFiles.length} file${deltaFiles.length === 1 ? "" : "s"}, ` +
      `${deltaLines} of ${prLines} lines (--full reviews the whole PR)` };
}

// A re-run that reviews only the new commits skips the requirements pass when the run it starts from already compared
// the same ticket text with the PR, and that pass finished: its confirmed gaps are carried. A pass that failed or was
// stopped confirmed nothing, so it runs again.
export const requirementsCarried = ({ delta, ticket, lastTicket, lastRequirements }) =>
  Boolean(delta?.run && ticket && ticket === lastTicket && lastRequirements && typeof lastRequirements === "object");
