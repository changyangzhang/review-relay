// Where a finding came from (the stage that raised it), carried through verify into each drafted comment.
// Runs made before findings carried a source are read from their category.
export const sourceOf = (f) => f?.source || (f?.category === "db" ? "db" : f?.category === "lifecycle" ? "lifecycle" : f?.category === "requirements" ? "jira" : "review");

// A thread a review bot already left on the PR: any source named <something>-bot. Such a thread is read again on
// every run, so it is never carried, and it is never part of the draft.
export const isBotSource = (s) => /(^|-)bot$/.test(String(s ?? ""));

export const withSource = (findings, source) => (findings ?? []).map((f) => ({ ...f, source: f.source || source }));

// The most serious severity and importance among the findings a comment covers, so the drafter shows how much each one matters.
const SEVERITY = ["high", "medium", "low"], IMPORTANCE = ["blocking", "worth-raising", "nit"];
const top = (fs, key, order) => fs.map((f) => f[key]).filter((v) => order.includes(v)).sort((a, b) => order.indexOf(a) - order.indexOf(b))[0] ?? null;
const rank = (fs) => ({ severity: top(fs, "severity", SEVERITY), importance: top(fs, "importance", IMPORTANCE) });

// The draft names the findings each comment covers by id (1-based, in the order it was given them).
// A comment without valid ids falls back to the findings on the same file.
export function tagDraftSources(draft, kept) {
  if (!draft) return draft;
  const byIds = (ids) => (Array.isArray(ids) ? ids : []).filter((i) => Number.isInteger(i) && i >= 1 && i <= kept.length).map((i) => kept[i - 1]);
  const uniq = (fs) => [...new Set(fs.map(sourceOf))];
  const comments = (draft.comments ?? []).map((c) => {
    let fs = byIds(c.findings);
    if (!fs.length) fs = kept.filter((k) => (k.actual_file || k.file) === c.path);
    return { ...c, sources: uniq(fs), ...rank(fs) };
  });
  const dropped = (draft.dropped ?? []).map((x) => { const fs = byIds(x.findings); return { ...x, sources: uniq(fs), ...rank(fs) }; });
  return { ...draft, comments, dropped };
}

export const postable = (c) => ({ path: c.path, line: c.line, side: c.side ?? "RIGHT", body: c.body });
