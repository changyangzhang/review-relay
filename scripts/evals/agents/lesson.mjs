// lesson: the pr-learn page. Checked in code (every cited path:line exists at the page's commit and names what
// it says), compared on size, and blind-graded with --grade. Pages are built into the eval folder, never the real one.
import { learnPrompt } from "../../../src/stages.mjs";
import { baseCase, recordedCases, pick, url } from "../lib/cases.mjs";
import { readText } from "../lib/runs.mjs";
import { ratio } from "../lib/match.mjs";

export const pageData = (html) => { const m = /<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/.exec(html ?? ""); try { return m ? JSON.parse(m[1]) : null; } catch { return null; } };

// Problems a reader would hit: a link to a file or line that is not there, or a label naming code the file does not have.
export function lessonProblems(d, { show, diffFiles = null }) {
  const sha = String(d?.source?.blobBase ?? "").split("/").pop();
  const out = { steps: 0, cites: 0, changedSteps: 0, words: 0, problems: [] };
  for (const ph of d?.phases ?? []) for (const st of ph.steps ?? []) {
    out.steps++;
    out.words += JSON.stringify(st.blocks ?? []).split(/\s+/).length;
    if (st.pr) { out.changedSteps++; if (diffFiles && !(st.where ?? []).some((w) => diffFiles.has(w.path))) out.problems.push(`marked changed but no cited file is in the PR: ${st.title}`); }
    for (const w of st.where ?? []) {
      if (!w.path) continue;
      out.cites++;
      const lines = show(sha, w.path);
      if (!lines) { out.problems.push(`no file ${w.path}`); continue; }
      if (!(Number(w.line) >= 1 && Number(w.line) <= lines.length)) { out.problems.push(`no line ${w.path}:${w.line}`); continue; }
      const label = String(w.text ?? "").replace(/^\S+:\d+(-\d+)?\s*/, "");
      const names = (label.match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) ?? []).filter((t) => /[A-Z_]/.test(t.slice(1)) && !w.path.includes(t));
      if (names.length && !names.some((t) => lines.includes(t))) out.problems.push(`${w.path}:${w.line} names ${names.join(", ")}, not in the file`);
    }
  }
  return out;
}

export default {
  name: "lesson",
  about: "the pr-learn page; link checks in code, size, and a blind grader",
  maxTurns: 60,
  cases(run, ctx, source) {
    const lesson = run.json("lesson.json"), html = lesson?.page && readText(lesson.page);
    const data = pageData(html);
    if (!data) return [];
    const rebuilt = [baseCase(run, { id: `${run.id}:lesson`, stage: "lesson", source: "rebuilt", effort: "medium", baseline: data,
      baselineCost: run.costs.lesson?.cost ?? null, template: learnPrompt(url(ctx, run), "{{OUT}}") })];
    const recorded = recordedCases(run, (s) => s === "lesson", () => data);
    return pick({ rebuilt, recorded, source });
  },
  env: (dir) => ({ PR_LEARN_PAGES: dir }),
  // The stage writes {page, brief}; the page's own data is what gets compared.
  output: (out) => pageData(readText(out?.page)),
  compare(c, out, ctx) {
    const show = (sha, p) => ctx.gitShow(sha, p)?.split("\n") ?? null;
    const diff = ctx.prFiles(c.pr);
    const b = lessonProblems(c.baseline, { show, diffFiles: diff }), p = lessonProblems(out, { show, diffFiles: diff });
    return { baseline: `${b.steps} steps, ${b.cites} links, ${b.problems.length} problems`, candidate: `${p.steps} steps, ${p.cites} links, ${p.problems.length} problems`,
      baselineProblems: b.problems.length, candidateProblems: p.problems.length, problems: p.problems, stepRatio: ratio(p.steps, b.steps), linkRatio: ratio(p.cites, b.cites) };
  },
  summarize(rows) {
    const bad = rows.reduce((a, r) => a + r.candidateProblems, 0), base = rows.reduce((a, r) => a + r.baselineProblems, 0);
    return { metrics: { cases: rows.length, baselineProblems: base, candidateProblems: bad,
      stepRatio: ratio(rows.reduce((a, r) => a + (r.stepRatio ?? 0), 0), rows.length), linkRatio: ratio(rows.reduce((a, r) => a + (r.linkRatio ?? 0), 0), rows.length) },
      bars: [{ name: "no more broken or invented links than the baseline", pass: bad <= base }] };
  },
  grade: {
    what: "a teaching page that walks one concrete input through the code paths this PR changed, for the reader in ~/.claude/pr-learn/profile.json",
    rubric: ["example: one concrete input followed hop by hop with real values", "correctness: quoted code, values and the review story hold",
      "path: ordered by the path the input takes, diagram matches", "reader: fits the reader's profile (comparisons in their analogy language, plain words when asked, names introduced before use)"],
    render: (d) => JSON.stringify(d),
  },
};
