// Blind pairwise grading: a grader sees two outputs for the same input as A and B, in an order fixed per case,
// can read the repository to check claims, and says which it would rather use. It never sees which model wrote which.
import { join } from "node:path";
import { replay } from "./replay.mjs";
import { coin } from "./match.mjs";

export const GRADER = { model: "claude-opus-5-5", effort: "high" };

export function gradePrompt({ what, rubric, context, a, b, out, pr, slug }) {
  return `You are grading two outputs of the same review step for https://github.com/${slug}/pull/${pr}: ${what}.
Both were made from the same input and instructions; you do not know who wrote which and should not guess.
You may read the repository in the current directory (git show <sha>:<path>, gh pr view, gh pr diff) to check claims.
Check at least 3 concrete claims from EACH output and note any that are wrong.

${context ? `THE INPUT (abridged)\n${context}\n\n` : ""}Score each 1-5 on:
${rubric.map((r) => `- ${r}`).join("\n")}
- overall: which you would rather use

OUTPUT A
${a}

OUTPUT B
${b}

Write ${out} as JSON and nothing else:
{"A":{"scores":{"<criterion>":n,"overall":n},"errors":["..."]},"B":{...},"prefer":"A|B|tie","margin":"clear|slight","reason":"2-4 sentences"}
Do not post anything to GitHub.`;
}

// Returns { prefer: "baseline"|"candidate"|"tie", margin, reason, baseline, candidate, cost }.
export async function gradePair({ id, dir, cwd, slug, pr, what, rubric, context, baseline, candidate }) {
  const flip = coin(id) === 1;
  const [a, b] = flip ? [candidate, baseline] : [baseline, candidate];
  const out = join(dir, "grade.json");
  const r = await replay({ prompt: gradePrompt({ what, rubric, context, a, b, out, pr, slug }), out, cwd, ...GRADER, maxTurns: 40 });
  if (!r.output) return { error: r.error, cost: r.cost };
  const g = r.output, baseIs = flip ? "B" : "A";
  const prefer = g.prefer === "tie" ? "tie" : g.prefer === baseIs ? "baseline" : "candidate";
  return { prefer, margin: g.margin, reason: g.reason, baseline: g[baseIs], candidate: g[baseIs === "A" ? "B" : "A"], cost: r.cost };
}
