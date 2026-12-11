// Trace recorder for review-relay. Every stage's tool calls (its own and its subagents'),
// assistant text and final result land in runs/<pr>/trace.jsonl, one JSON object per line.
// The viewer (trace-ui.mjs) reads that file; nothing here changes what a stage does.
//
// Hooks return {} and swallow their own errors, so recording can never fail a review.

import { appendFileSync } from "node:fs";

let FILE = null;
export function setTraceFile(path) { FILE = path; }

const clip = (v, n = 4000) => {
  let s;
  try { s = typeof v === "string" ? v : JSON.stringify(v); } catch { s = String(v); }
  if (s == null) return "";
  return s.length > n ? `${s.slice(0, n)}… [+${s.length - n} chars]` : s;
};

export function emit(event) {
  if (!FILE) return;
  try { appendFileSync(FILE, JSON.stringify({ t: Date.now(), ...event }) + "\n"); } catch { /* tracing is best effort */ }
}

const hook = (fn) => [{ hooks: [async (input) => { try { fn(input); } catch { /* best effort */ } return {}; }] }];
const who = (i) => ({ agent: i.agent_id ?? "main", agentType: i.agent_type });

// Hook set for one stage. agent_id is absent on the stage's own tool calls and present on a
// subagent's, so "main" versus an id is how the viewer draws the tree.
export function hooksFor(stage) {
  return {
    PreToolUse: hook((i) => emit({ stage, kind: "tool_start", ...who(i), id: i.tool_use_id, tool: i.tool_name, input: clip(i.tool_input) })),
    PostToolUse: hook((i) => emit({ stage, kind: "tool_end", ...who(i), id: i.tool_use_id, tool: i.tool_name,
      input: clip(i.tool_input), output: clip(i.tool_response), ms: i.duration_ms })),
    PostToolUseFailure: hook((i) => emit({ stage, kind: "tool_end", ...who(i), id: i.tool_use_id, tool: i.tool_name,
      input: clip(i.tool_input), error: clip(i.error), ms: i.duration_ms })),
    SubagentStart: hook((i) => emit({ stage, kind: "subagent_start", agent: i.agent_id, agentType: i.agent_type })),
    SubagentStop: hook((i) => emit({ stage, kind: "subagent_end", agent: i.agent_id, agentType: i.agent_type,
      last: clip(i.last_assistant_message, 1500), transcript: i.agent_transcript_path })),
  };
}

// The stream carries what hooks do not: what the model said between tool calls, and the
// closing totals. Thinking blocks are skipped on purpose.
export function recordMessage(stage, msg) {
  // What the session itself reports at its start: where its credential came from, its model and the CLI version.
  if (msg.type === "system" && msg.subtype === "init") emit({ stage, kind: "session", apiKeySource: msg.apiKeySource ?? null, model: msg.model ?? null, claudeCode: msg.claude_code_version ?? null });
  else if (msg.type === "assistant") {
    const parent = msg.parent_tool_use_id ?? null;
    for (const block of Array.isArray(msg.message?.content) ? msg.message.content : []) {
      if (block.type === "text" && block.text?.trim()) emit({ stage, kind: "text", parent, text: clip(block.text, 1500) });
    }
  } else if (msg.type === "result") {
    emit({ stage, kind: "result", subtype: msg.subtype, error: Boolean(msg.is_error), turns: msg.num_turns,
      cost: msg.total_cost_usd, ms: msg.duration_ms, models: Object.keys(msg.modelUsage ?? {}),
      usage: msg.usage ? { in: msg.usage.input_tokens, out: msg.usage.output_tokens,
        cacheRead: msg.usage.cache_read_input_tokens, cacheWrite: msg.usage.cache_creation_input_tokens } : undefined });
  }
}
