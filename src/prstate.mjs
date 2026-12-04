// The PR's state when a run starts: the review history and the PR's own state. Fetched once by the
// driver and written to pr-state.json, so the judge decides on what was true at that point and a later replay
// (resume, the evals) sees the same thing instead of approvals or CI results that came after.

const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };

// `sh(cmd, args)` resolves to { stdout }. CI is not read: passing it is required to merge anyway, so it is never a
// point in the review.
export async function gatherPrState({ sh, slug, num, now = Date.now }) {
  const out = async (args) => { try { return (await sh("gh", args)).stdout; } catch (e) { return e.stdout || null; } };
  const reviewLines = await out(["api", `repos/${slug}/pulls/${num}/reviews`, "--paginate", "--jq", ".[] | {user: .user.login, state, submitted_at, commit_id}"]);
  const view = parse(await out(["pr", "view", String(num), "--json", "state,reviewDecision,baseRefName,labels,commits"]));
  const reviews = reviewLines == null ? null : reviewLines.split("\n").filter(Boolean).map(parse).filter(Boolean)
    .map((r) => ({ user: r.user, state: r.state, submitted_at: r.submitted_at, commit: String(r.commit_id ?? "").slice(0, 10) }));
  return {
    at: now(),
    reviews,
    state: view?.state ?? null, reviewDecision: view?.reviewDecision || null, baseRefName: view?.baseRefName ?? null,
    labels: Array.isArray(view?.labels) ? view.labels.map((l) => l.name) : [],
    headCommittedAt: Array.isArray(view?.commits) ? view.commits.at(-1)?.committedDate ?? null : null,
  };
}

export function renderPrState(s) {
  const when = s?.at ? new Date(s.at).toISOString().replace(/\.\d+Z$/, "Z") : "the start of the run";
  const lines = [`PR STATE (a snapshot taken at ${when}, when this review started; use it and do not fetch the reviews again)`];
  lines.push(`  state: ${s?.state ?? "unknown"} · review decision: ${s?.reviewDecision ?? "none"} · base: ${s?.baseRefName ?? "unknown"}${s?.labels?.length ? ` · labels: ${s.labels.join(", ")}` : ""}`);
  if (s?.headCommittedAt) lines.push(`  head committed at ${s.headCommittedAt}`);
  if (s?.reviews == null) lines.push("  reviews: unknown (could not be read)");
  else if (!s.reviews.length) lines.push("  no reviews");
  else {
    // Each inline comment is a COMMENTED review of its own; those are counted per person and commit.
    const groups = [];
    for (const r of s.reviews) {
      const last = groups.at(-1);
      if (r.state === "COMMENTED" && last?.state === "COMMENTED" && last.user === r.user && last.commit === r.commit) { last.n++; continue; }
      groups.push({ ...r, n: 1 });
    }
    for (const g of groups) lines.push(`  review: ${g.user} ${g.state}${g.n > 1 ? ` ×${g.n}` : ""} on ${g.commit || "?"} at ${g.submitted_at ?? "?"}`);
  }
  return lines.join("\n");
}
