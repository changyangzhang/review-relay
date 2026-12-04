// Runs one prompt the way stage() does (same SDK options, read-only, no MCP), writing to an eval folder.
import { readFileSync, existsSync } from "node:fs";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { stageOptions } from "../../../src/sdk-options.mjs";

export async function replay({ prompt, out, cwd, model, effort, maxTurns = 60, env }) {
  let cost = 0, turns = 0, models = [], error = null, claudeCode = null;
  const started = Date.now();
  try {
    for await (const m of query({ prompt: prompt.trimStart(), options: stageOptions({ cwd, model, effort, maxTurns, ...(env ? { env: { ...process.env, ...env } } : {}) }) })) {
      if (m.type === "system" && m.subtype === "init") claudeCode = m.claude_code_version ?? null;
      if (m.type !== "result") continue;
      cost = m.total_cost_usd ?? 0; turns = m.num_turns ?? 0; models = Object.keys(m.modelUsage ?? {});
      if (m.subtype !== "success" || m.is_error) error = `${m.subtype}${m.result ? `: ${String(m.result).slice(0, 200)}` : ""}`;
    }
  } catch (e) { error = e.message; }
  let output = null;
  if (existsSync(out)) { try { output = JSON.parse(readFileSync(out, "utf8")); } catch (e) { error ??= `bad JSON: ${e.message}`; } }
  else error ??= "wrote no output";
  return { output, cost, turns, models, error, claudeCode, secs: Math.round((Date.now() - started) / 1000) };
}
