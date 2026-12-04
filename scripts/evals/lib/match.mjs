// Small helpers the agents' comparisons share.

const norm = (p) => String(p ?? "").replace(/^\.?\//, "").trim();

// Pairs each baseline item with at most one candidate item in the same file within `window` lines.
// Returns { matched: [[b, c]], missed: [b], extra: [c] }.
export function matchByLocation(baseline, candidate, { window = 10, file = (x) => x.file ?? x.path, line = (x) => x.line } = {}) {
  const left = [...candidate], matched = [], missed = [];
  for (const b of baseline) {
    const bl = Number(line(b));
    let best = -1, bestD = Infinity;
    left.forEach((c, i) => {
      if (norm(file(c)) !== norm(file(b))) return;
      const cl = Number(line(c));
      const d = Number.isFinite(bl) && Number.isFinite(cl) ? Math.abs(bl - cl) : (Number.isFinite(bl) || Number.isFinite(cl) ? window : 0);
      if (d <= window && d < bestD) { best = i; bestD = d; }
    });
    if (best >= 0) matched.push([b, left.splice(best, 1)[0]]); else missed.push(b);
  }
  return { matched, missed, extra: left };
}

export const pct = (a, b) => (b ? Math.round((100 * a) / b) : null);
export const ratio = (a, b) => (b ? Math.round((100 * a) / b) / 100 : null);

// A stable 0/1 per case, so the blind grader's A/B order is fixed for a case but varies across cases.
export function coin(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 2;
}

export const sentences = (t) => String(t ?? "").split(/(?<=[.!?])\s+(?=[A-Z`"(])/).filter((s) => s.trim()).length;
