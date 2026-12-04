// The PRs a PR names in its title or description: the PRs a roll-up combines, the one a stack builds on, the
// closed PR some of its code came from. Their labels and discussion are where a migration label, a reviewer's
// objection or an owner's sign-off may live, and a finding on a line one of them wrote belongs to that PR.
// Plain code: gh and git, no model.

const MAX = 8;
const clip = (t, n) => String(t ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export function relatedRefs(title, body, self, max = MAX) {
  const out = [];
  for (const m of `${title ?? ""}\n${body ?? ""}`.matchAll(/(?:\/pull\/|(?<![\w/&])#)(\d{1,7})\b/g)) {
    if (m[1] !== String(self) && !out.includes(m[1])) out.push(m[1]);
  }
  return out.slice(0, max);
}

// One block per related PR, for the judge: state, title, labels, then its newest posts (comments and review bodies),
// dated, with the reviewer's own marked: a question posted this morning is not one the author has failed to answer.
const who = (x, me) => `${x.author}${me && x.author === me ? " (this reviewer)" : ""}${x.at ? ` · ${String(x.at).slice(0, 10)}` : ""}` +
  `${x.path ? ` on ${x.path}${x.line ? `:${x.line}` : ""}` : ""}`;
const isBot = (x) => x.bot || /\[bot\]$|^github-actions$|-bot$/.test(x.author ?? "");
// People's posts first (a reviewer's inline note is easy to lose behind bundle-size and deploy reports), then at most
// two bot posts; each group newest last.
const pick = (posts, n) => {
  const people = posts.filter((x) => !isBot(x)).slice(-n), bots = posts.filter(isBot).slice(-2);
  return [...bots, ...people].sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));
};
export function relatedText(prs, posts = 6, me = null) {
  return prs.map((p) => [
    `[related PR #${p.number}] ${p.state} · ${clip(p.title, 120)}`,
    ...(p.labels?.length ? [`  labels: ${p.labels.join(", ")}`] : []),
    ...pick(p.posts ?? [], posts).map((x) => `  ${who(x, me)}: ${clip(x.body, 300)}`),
  ].join("\n")).join("\n\n");
}

// Tags each finding whose line was last written by a commit of a related PR with `introduced_by: "#n"`.
export async function introducedBy(findings, blame, commitPr) {
  if (!commitPr.size) return findings;
  return Promise.all(findings.map(async (f) => {
    if (!f.file || !Number.isInteger(f.line)) return f;
    const sha = await blame(f.file, f.line).catch(() => null);
    const pr = sha && commitPr.get(sha);
    return pr ? { ...f, introduced_by: pr } : f;
  }));
}

// Fetches the related PRs; a PR that cannot be read is skipped. Bot posts are kept: a CI bot's comment (a migration
// label's explanation, a QA checklist) is often exactly what the judge needs.
export async function gatherRelated({ sh, slug, self, title, body, extra = [], me = null }) {
  const prs = [];
  for (const n of [...new Set([...extra.map(String), ...relatedRefs(title, body, self)])]) {
    try {
      const { stdout } = await sh("gh", ["pr", "view", n, "--repo", slug, "--json", "number,title,state,labels,commits"]);
      const p = JSON.parse(stdout);
      // The posts come from the REST API, which marks an app's account as a Bot; GraphQL gives an app's login with no
      // [bot] suffix, so a deploy or bundle-size app would count as a person and push a reviewer's note out.
      const rest = (path, fields) => sh("gh", ["api", `repos/${slug}/${path}`, "--paginate", "--jq",
        `.[] | {author: .user.login, bot: (.user.type == "Bot"), ${fields}}`])
        .then((r) => r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)), () => []);
      const posts = [...await rest(`issues/${n}/comments`, "at: .created_at, body"), ...await rest(`pulls/${n}/reviews`, "at: .submitted_at, body"),
        // Inline review comments: a reviewer's note on a file lives only there.
        ...await rest(`pulls/${n}/comments`, "at: .created_at, path, line, body")]
        .filter((x) => x.body)
        .sort((a, b) => String(a.at).localeCompare(String(b.at)));
      prs.push({ number: p.number, title: p.title, state: p.state, labels: (p.labels ?? []).map((l) => l.name),
        commits: (p.commits ?? []).map((c) => c.oid), posts });
    } catch { /* not a PR in this repository, or not readable */ }
  }
  const commitPr = new Map(prs.flatMap((p) => p.commits.map((c) => [c, `#${p.number}`])));
  return { prs, text: relatedText(prs, 6, me), commitPr };
}

// The commit that last wrote one line at the head, from `git blame --porcelain`.
export const blameAt = (sh, head) => async (file, line) =>
  (await sh("git", ["blame", "--porcelain", "-L", `${line},${line}`, head, "--", file])).stdout.split(" ")[0];

// A stacked PR's base is another PR's branch. Walks down to the default branch: the PR whose head is each base,
// an open one first. reachesDefault is false when a base belongs to no PR (a local branch, a deleted one).
export async function stackBelow({ sh, slug, base, defaultBranch, max = 10 }) {
  const prs = [];
  while (base !== defaultBranch && prs.length < max) {
    const { stdout } = await sh("gh", ["pr", "list", "--repo", slug, "--head", base, "--state", "all", "--limit", "5",
      "--json", "number,headRefName,baseRefName,state"]);
    const found = JSON.parse(stdout || "[]");
    const pr = found.find((p) => p.state === "OPEN") ?? found[0];
    if (!pr || prs.some((p) => p.number === pr.number)) break;
    prs.push({ number: pr.number, head: pr.headRefName, base: pr.baseRefName, state: pr.state });
    base = pr.baseRefName;
  }
  return { prs, reachesDefault: base === defaultBranch };
}

// The changed files between two commits in the shape GitHub's file list has ({path, patch, additions, deletions,
// status}), so a stack reviewed against the default branch is sized and routed like a single PR.
export function filesFromDiff(numstat, diff) {
  const patches = new Map(), added = new Set(), removed = new Set();
  for (const part of diff.split(/^diff --git /m).slice(1)) {
    const path = /^\+\+\+ b\/(.+)$/m.exec(part)?.[1] ?? /^--- a\/(.+)$/m.exec(part)?.[1];
    if (!path) continue;
    if (/^new file mode/m.test(part)) added.add(path);
    if (/^deleted file mode/m.test(part)) removed.add(path);
    const at = part.indexOf("\n@@");
    patches.set(path, at < 0 ? "" : part.slice(at + 1).replace(/\n$/, ""));
  }
  return numstat.split("\n").filter(Boolean).map((l) => {
    const [a, d, path] = l.split("\t");
    return { path, patch: patches.get(path) ?? "", additions: Number(a) || 0, deletions: Number(d) || 0,
      status: added.has(path) ? "added" : removed.has(path) ? "removed" : "modified" };
  });
}
