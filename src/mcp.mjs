// A session started with the user's settings loads every MCP server their Claude Code has, and the tool schemas
// alone can fill most of a small model's context before it reads anything. Each session's init message names the
// servers, so the names are remembered here and the small sessions (the inbox poll, the Jira read) deny every
// server but the one they use.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME_DIR } from "./config.mjs";

const MCP_SEEN = join(HOME_DIR, "mcp-servers.json");
const OLD_SEEN = join(HOME_DIR, "inbox-mcp-servers.json");
let seen = null;
export async function seenServers() {
  if (!seen) {
    const read = (f) => readFile(f, "utf8").then(JSON.parse).catch(() => []);
    seen = new Set([...await read(MCP_SEEN), ...await read(OLD_SEEN)]);
  }
  return seen;
}
// Adds the names from an init message; true when one was new (the session that saw it was not yet denied it).
export async function remember(names) {
  const set = await seenServers();
  const fresh = names.filter((n) => !set.has(n));
  if (!fresh.length) return false;
  for (const n of fresh) set.add(n);
  await writeFile(MCP_SEEN, JSON.stringify([...set])).catch(() => {});
  return true;
}
const toolForm = (name) => name.replace(/[^A-Za-z0-9_-]/g, "_");
// `mcp__<server>` for every server whose tools do not start with one of the kept prefixes (mcp__<server>__...).
export function mcpDeny(names, keepPrefixes) {
  const keep = new Set([keepPrefixes].flat().map((p) => p.split("__")[1]));
  return names.map(toolForm).filter((n) => !keep.has(n)).map((n) => `mcp__${n}`);
}
