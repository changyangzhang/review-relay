// What the draft and the judge see of the verified findings: the ones that held, and the ones already
// raised on the PR. Shared by the driver and the evals, which rebuild a past run's judge and draft inputs.

import { requirementsCoverage } from "./requirements.mjs";

// The verifier writes still_present as a JSON boolean or, sometimes, the string "true".
export const stillPresent = (v) => v.still_present === true || v.still_present === "true";

export function splitVerdicts(verdicts) {
  const kept = verdicts.filter((v) => v.verdict === "CONFIRMED" || v.verdict === "PLAUSIBLE");
  const alreadyRaised = verdicts.filter((v) => v.verdict === "DUPLICATE")
    .map((v) => ({ summary: v.summary, importance: v.importance, prior_thread: v.prior_thread,
      prior_outcome: v.prior_outcome, still_present: stillPresent(v), still_present_citation: v.still_present_citation }));
  return { kept, alreadyRaised };
}

// Whether a run writes a GitHub review. The review-loop hook does not need one: Claude fixes the verified
// findings in the code and nothing is posted, so the draft (and the approval text built on it) is skipped.
export const needsDraft = ({ trigger, kept, archNotes }) => trigger !== "hook" && Boolean(kept.length || archNotes);

// What the side stages checked and found sound, for the "Looks good" part of the draft. The ticket is named by
// its key with counts only: its text never goes to the drafter, so it cannot reach GitHub.
export function draftChecked({ jira, reqOut, archOut, dbOut } = {}) {
  const lines = [];
  const cov = requirementsCoverage(reqOut);
  if (cov.length) {
    const keys = (jira?.issues ?? []).map((i) => i.key).filter(Boolean).join(", ") || "the ticket";
    lines.push(`- ${keys}: ${cov.filter((c) => c.status === "met").length} of ${cov.length} requirements met`);
  }
  // Only a fit that simply follows is offered as sound: "Looks good" must not praise what a concern says only partly fits.
  const archSound = archOut?.fit === "follows" && !(archOut.concerns ?? []).some((c) => c.severity === "blocker" || c.severity === "major");
  if (archSound && !archOut.skipped) lines.push(`- architecture: ${archOut.fit} (checked against the repository's decision records, rules and CODEOWNERS)`);
  if (dbOut && !(dbOut.findings ?? []).length) lines.push("- database pass: no findings");
  return lines.join("\n");
}

// A finding as the draft and judge read it: no empty fields, and no actual_file or actual_line that only
// repeats where the claim already points. Everything the finder and the verifier said is kept.
export function compactFinding(f) {
  const out = {};
  for (const [k, v] of Object.entries(f ?? {})) {
    if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) continue;
    if (k === "actual_file" && v === f.file) continue;
    if (k === "actual_line" && v === f.line) continue;
    out[k] = v;
  }
  return out;
}

// "approve-with-comments" means the review posts something for the author to read; "approve" means it posts nothing.
// The judge runs beside the draft and never sees it, so its pick is matched here to what the draft really carries
// (a Findings section or an inline comment), or, with no draft, to whether a kept finding is more than a nit. A changed
// pick says why in "adjusted". "wait" and process outcomes are left alone.
export function settleRecommendation(judgement, { draft, kept = [] }) {
  const rec = judgement?.recommendation;
  if (rec !== "approve" && rec !== "approve-with-comments") return judgement;
  const posts = draft
    ? (draft.comments ?? []).length > 0 || /\*\*Findings\*\*/.test(draft.body ?? "")
    : kept.some((f) => f.importance && f.importance !== "nit");
  const want = posts ? "approve-with-comments" : "approve";
  if (want === rec) return judgement;
  return { ...judgement, recommendation: want, adjusted: posts
    ? "approve → approve-with-comments: the review posts findings for the author"
    : "approve-with-comments → approve: the review posts nothing for the author" };
}
