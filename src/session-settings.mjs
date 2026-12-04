// Settings overlay for sessions this tool starts. Memory plugins like claude-mem hook every
// session, so each stage call would show up as a session of its own; they are switched off here.
// REVIEW_RELAY_DISABLE_PLUGINS adds more plugin ids (comma separated).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

let cached;

export function sessionSettings() {
  if (cached) return cached;
  const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  let enabled = {};
  try { enabled = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).enabledPlugins ?? {}; } catch { /* no user settings */ }
  const extra = (process.env.REVIEW_RELAY_DISABLE_PLUGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const off = Object.keys(enabled).filter((id) => /^claude-mem@/.test(id) || extra.includes(id));
  for (const id of extra) if (!off.includes(id)) off.push(id);
  cached = { enabledPlugins: Object.fromEntries(off.map((id) => [id, false])) };
  return cached;
}
