// Turning a past run into eval cases. A case is one stage call to replay: its prompt as a template with
// {{OUT}} for the output file, the run's own output as the baseline, and what that call cost.
import { basename } from "node:path";
import { asTemplate, prUrl } from "./runs.mjs";

export const baseCase = (run, extra) => ({ pr: run.pr, head: run.head, effort: run.effort, run: run.id, baselineModel: run.model,
  baselineClaudeCode: Object.entries(run.costs ?? {}).find(([s]) => s === extra.stage || s.startsWith(`${extra.stage}/`))?.[1]?.claudeCode ?? null, ...extra });

// Cases from the prompts a run recorded (prompts.jsonl) for the stages `test` accepts. The baseline is the file
// the stage wrote, read from the same run folder, so it also works for an archived run.
export function recordedCases(run, test, toBaseline = (j) => j) {
  return Object.values(run.prompts ?? {}).filter((p) => test(p.stage)).map((p) => {
    const baseline = toBaseline(run.json(basename(p.out)), run, p);
    return baseline == null ? null : baseCase(run, {
      id: `${run.id}:${p.stage}`, stage: p.stage, source: "recorded", template: asTemplate(p), effort: p.effort, maxTurns: p.maxTurns,
      baseline, baselineCost: run.costs[p.stage]?.cost ?? null, baselineClaudeCode: p.claudeCode ?? run.costs[p.stage]?.claudeCode ?? null,
    });
  }).filter(Boolean);
}

// Rebuilt cases where the agent can, recorded ones where it cannot; `source` forces one kind.
export function pick({ rebuilt, recorded, source }) {
  if (source === "rebuilt") return rebuilt;
  if (source === "recorded") return recorded;
  const have = new Set(rebuilt.map((c) => c.id));
  return [...rebuilt, ...recorded.filter((c) => !have.has(c.id))];
}

export const url = (ctx, run) => prUrl(ctx.slug, run.pr);
