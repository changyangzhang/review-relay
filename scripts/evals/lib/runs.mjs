// Finding past runs to replay: every run folder and every archived run inside it, with its header, its files,
// the prompts it recorded (prompts.jsonl) and what each stage cost.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// "  <author> · <head> · effort <effort> · <model>", the second line of progress.log.
const HEADER = /^ {2}.+? · (\w{6,}) · effort ([\w-]+) · (.+)$/;

export const readJSON = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
export const readText = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };

// One entry per finished run: { id, pr, dir, head, effort, model, file(name), json(name), text(name), prompts, costs }.
export function findRuns(runsDir) {
  const out = [];
  let prs = [];
  try { prs = readdirSync(runsDir).filter((n) => /^\d+$/.test(n)); } catch { return out; }
  for (const pr of prs) {
    const top = join(runsDir, pr);
    const dirs = [top];
    try { for (const a of readdirSync(join(top, "archive"))) dirs.push(join(top, "archive", a)); } catch { /* no archive */ }
    for (const dir of dirs) {
      if (!statSync(dir).isDirectory()) continue;
      const log = readText(join(dir, "progress.log"));
      const m = log && HEADER.exec(log.split("\n")[1] ?? "");
      if (!m) continue;
      const run = {
        id: `${pr}/${dir === top ? "latest" : dir.split("/").pop()}`, pr, dir, head: m[1], effort: m[2], model: m[3].trim(),
        file: (n) => join(dir, n), json: (n) => readJSON(join(dir, n)), text: (n) => readText(join(dir, n)),
      };
      run.prompts = recordedPrompts(run);
      run.costs = stageCosts(run);
      out.push(run);
    }
  }
  return out.sort((a, b) => b.pr - a.pr || (a.id < b.id ? 1 : -1));
}

// The last recorded prompt per stage; a resumed stage records again and the later one wins.
export function recordedPrompts(run) {
  const byStage = {};
  for (const line of (run.text("prompts.jsonl") ?? "").split("\n")) {
    if (!line.trim()) continue;
    try { const p = JSON.parse(line); byStage[p.stage] = p; } catch { /* a torn line */ }
  }
  return byStage;
}

// What each stage cost and which models it used, from the trace.
export function stageCosts(run) {
  const by = {};
  for (const line of (run.text("trace.jsonl") ?? "").split("\n")) {
    if (!line.includes('"stage_end"')) continue;
    try { const e = JSON.parse(line); if (e.kind === "stage_end" && e.ok) by[e.stage] = { cost: e.cost ?? 0, models: e.models ?? [], claudeCode: e.claudeCode ?? null }; } catch { /* skip */ }
  }
  return by;
}

// A recorded prompt as a template: the out path it wrote to becomes {{OUT}}.
export const asTemplate = (rec) => rec.prompt.split(rec.out).join("{{OUT}}");
export const fill = (template, out) => template.split("{{OUT}}").join(out);
export const prUrl = (slug, pr) => `https://github.com/${slug}/pull/${pr}`;
export const exists = existsSync;
