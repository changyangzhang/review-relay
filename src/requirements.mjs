// The requirements stage compares a PR with the Jira issue it links. Its output is untrusted model
// text on its way into the findings list, the judge's prompt and the viewer, so it is checked and
// clipped here, and nothing downstream has to cope with a malformed entry.
const SEVERITIES = ["high", "medium", "low"];
const STATUSES = ["met", "unmet", "unclear"];
const clip = (t, n) => String(t ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, n);

// Findings in the same shape the review produces, always with category "requirements". An entry with
// no file or no summary is dropped; at most eight are kept, most severe first.
export function requirementsFindings(out) {
  const rank = (s) => SEVERITIES.indexOf(s);
  return (Array.isArray(out?.findings) ? out.findings : [])
    .filter((f) => f && typeof f === "object" && clip(f.file, 300) && clip(f.summary, 400))
    .map((f) => ({
      file: clip(f.file, 300),
      line: Number.isInteger(f.line) && f.line > 0 ? f.line : null,
      severity: SEVERITIES.includes(f.severity) ? f.severity : "medium",
      category: "requirements",
      summary: clip(f.summary, 400),
      failure_scenario: clip(f.failure_scenario, 800),
      evidence: clip(f.evidence, 300),
    }))
    .sort((a, b) => rank(a.severity) - rank(b.severity))
    .slice(0, 8);
}

// The requirement-by-requirement list (met, unmet or unclear), for the judge and the viewer.
export function requirementsCoverage(out) {
  return (Array.isArray(out?.coverage) ? out.coverage : [])
    .filter((c) => c && typeof c === "object" && clip(c.requirement, 300))
    .map((c) => ({ requirement: clip(c.requirement, 300), status: STATUSES.includes(c.status) ? c.status : "unclear", evidence: clip(c.evidence, 300) }))
    .slice(0, 20);
}

// The coverage as text for the judge's prompt; "" when there is none.
export function coverageNotes(out) {
  return requirementsCoverage(out).map((c) => `- [${c.status}] ${c.requirement}${c.evidence ? ` (${c.evidence})` : ""}`).join("\n");
}
